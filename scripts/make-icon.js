// Draws the app icon and writes PNG + ICO files (no image tools needed).
// Usage: node scripts/make-icon.js [design]   -> build/icon.png, build/icon.ico, build/tray.png
// Designs live in scripts/icon-designs.js; preview them all with scripts/preview-icons.js.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { designs } from './icon-designs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'build');
export const DEFAULT_DESIGN = 'blitzSegments';

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Render a shade(u, v) design to an RGBA buffer, 4x4 supersampled for smooth edges. */
export function renderRgba(shade, size) {
  const SS = 4;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = shade((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a += 1; }
        }
      }
      const i = (y * size + x) * 4;
      if (a) {
        buf[i] = Math.round((r / a) * 255);
        buf[i + 1] = Math.round((g / a) * 255);
        buf[i + 2] = Math.round((b / a) * 255);
        buf[i + 3] = Math.round((a / (SS * SS)) * 255);
      }
    }
  }
  return buf;
}

function encodeIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(([size, png], i) => {
    const e = i * 16;
    dir[e] = size >= 256 ? 0 : size;
    dir[e + 1] = size >= 256 ? 0 : size;
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(png.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...pngs.map(([, p]) => p)]);
}

export function makeIcons(design = DEFAULT_DESIGN) {
  const shade = designs[design];
  if (!shade) throw new Error(`Unknown design "${design}". Options: ${Object.keys(designs).join(', ')}`);
  const png = (s) => encodePng(s, s, renderRgba(shade, s));
  mkdirSync(OUT, { recursive: true });
  const sizes = [16, 24, 32, 48, 64, 128, 256].map((s) => [s, png(s)]);
  writeFileSync(path.join(OUT, 'icon.png'), sizes.at(-1)[1]);
  writeFileSync(path.join(OUT, 'tray.png'), png(32));
  writeFileSync(path.join(OUT, 'icon.ico'), encodeIco(sizes));
  writeFileSync(path.join(ROOT, 'public', 'icon.png'), png(64)); // favicon / UI logo
  console.log(`Icons (${design}) written to ${OUT}`);
  return OUT;
}

// Run directly: build the icons. Copy to the extension only when asked, so a
// loaded extension isn't changed under the user's feet.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  makeIcons(process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : DEFAULT_DESIGN);
  if (process.argv.includes('--extension')) copyFileSync(path.join(OUT, 'icon.png'), path.join(ROOT, 'extension', 'icon.png'));
}
