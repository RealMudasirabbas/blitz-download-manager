// Removes junk from MPEG-TS video data. Some streaming sites put a fake image header (often a
// 1x1 PNG) in front of every video piece so it can be stored on image hosting; their player cuts
// it off before playing. MPEG-TS is made of 188-byte packets that each start with the byte 0x47,
// so real video can be told apart from anything wrapped around it.
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rename, unlink, stat } from 'node:fs/promises';
import { once } from 'node:events';

const SYNC = 0x47;
const PACKET = 188;

/** True if the bytes look like the start of an MPEG-TS stream (three packets in a row). */
export function isCleanTs(buf) {
  return buf.length >= PACKET * 3 ? buf[0] === SYNC && buf[PACKET] === SYNC && buf[PACKET * 2] === SYNC : buf[0] === SYNC;
}

/** True if MPEG-TS video is in there somewhere (possibly behind junk). */
export function containsTs(buf, limit = 65536) {
  for (let i = 0; i + PACKET * 2 < Math.min(buf.length, limit); i++) {
    if (buf[i] === SYNC && buf[i + PACKET] === SYNC && buf[i + PACKET * 2] === SYNC) return true;
  }
  return false;
}

/**
 * Streaming filter: push() bytes in, get only whole, valid TS packets out. Once in step with the
 * packets it keeps them; when something else appears (a fake header between pieces) it skips
 * ahead until three packets in a row line up again.
 */
export class TsCleaner {
  constructor() {
    this.carry = Buffer.alloc(0);
    this.inSync = false;
    this.dropped = 0;
  }

  push(chunk) {
    const buf = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    const out = [];
    let pos = 0;
    while (pos + PACKET <= buf.length) {
      if (this.inSync && buf[pos] === SYNC) {
        out.push(buf.subarray(pos, pos + PACKET));
        pos += PACKET;
        continue;
      }
      // Need to (re)find the packets: three sync bytes 188 apart.
      if (pos + PACKET * 2 >= buf.length) break; // not enough bytes yet to be sure
      if (buf[pos] === SYNC && buf[pos + PACKET] === SYNC && buf[pos + PACKET * 2] === SYNC) {
        this.inSync = true;
        continue;
      }
      this.inSync = false;
      this.dropped++;
      pos++;
    }
    this.carry = Buffer.from(buf.subarray(pos));
    return out.length ? Buffer.concat(out) : Buffer.alloc(0);
  }

  end() {
    const rest = this.carry;
    this.carry = Buffer.alloc(0);
    return this.inSync && rest.length === PACKET && rest[0] === SYNC ? rest : Buffer.alloc(0);
  }
}

/** Clean one downloaded piece (fast path: already clean pieces are returned unchanged). */
export function cleanTsPiece(buf) {
  if (isCleanTs(buf)) return buf;
  if (!containsTs(buf)) return stripImageHeader(buf);
  const c = new TsCleaner();
  return Buffer.concat([c.push(buf), c.end()]);
}

const IMAGE_MAGIC = [
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF8
];

/**
 * Audio-only pieces (AAC) behind a fake image header: cut everything before the real audio,
 * which starts with an ID3 tag or an AAC frame header (0xFFF…) followed by another frame.
 */
export function stripImageHeader(buf) {
  if (!IMAGE_MAGIC.some((m) => m.every((b, i) => buf[i] === b))) return buf;
  for (let i = 4; i < Math.min(buf.length - 10, 65536); i++) {
    if (buf[i] === 0x49 && buf[i + 1] === 0x44 && buf[i + 2] === 0x33 && buf[i + 3] < 0x05) return buf.subarray(i); // "ID3"
    if (buf[i] === 0xff && (buf[i + 1] & 0xf6) === 0xf0) {
      const len = ((buf[i + 3] & 0x03) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5); // ADTS frame length
      if (len > 7 && (i + len >= buf.length || (buf[i + len] === 0xff && (buf[i + len + 1] & 0xf6) === 0xf0))) return buf.subarray(i);
    }
  }
  return buf;
}

/**
 * Clean a whole TS file in place (for files downloaded before cleaning existed). Returns the new
 * size, or null if the file isn't MPEG-TS (left untouched).
 */
export async function cleanTsFile(file) {
  const fh = await open(file, 'r');
  const head = Buffer.alloc(65536);
  const { bytesRead } = await fh.read(head, 0, head.length, 0);
  await fh.close();
  const start = head.subarray(0, bytesRead);
  if (isCleanTs(start) || !containsTs(start)) return null; // already clean, or not MPEG-TS at all

  const tmp = file + '.clean';
  const cleaner = new TsCleaner();
  const out = createWriteStream(tmp);
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) {
      const good = cleaner.push(chunk);
      if (good.length && !out.write(good)) await once(out, 'drain');
    }
    const tail = cleaner.end();
    if (tail.length) out.write(tail);
    out.end();
    await once(out, 'finish');
  } catch (e) {
    out.destroy();
    await unlink(tmp).catch(() => {});
    throw e;
  }
  if (cleaner.dropped === 0) {
    await unlink(tmp); // nothing to remove: keep the original
    return (await stat(file)).size;
  }
  await rename(tmp, file);
  return (await stat(file)).size;
}
