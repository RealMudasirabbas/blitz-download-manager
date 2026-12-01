import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const BY_LENGTH = { 32: 'md5', 40: 'sha1', 64: 'sha256', 128: 'sha512' };
const NAMES = { md5: 'md5', sha1: 'sha1', 'sha-1': 'sha1', sha256: 'sha256', 'sha-256': 'sha256', sha512: 'sha512', 'sha-512': 'sha512' };

/**
 * Read a checksum the way websites publish it: "abc123…", "sha256:abc123…",
 * "SHA-256: ABC123…" or "abc123…  file.zip". The algorithm comes from the prefix or the length.
 * Returns { algo, value } or throws if it isn't a checksum.
 */
export function parseChecksum(input) {
  let s = String(input ?? '').trim();
  if (!s) return null;
  let algo = null;
  const pre = /^(md5|sha-?1|sha-?256|sha-?512)\s*[:=]?\s*/i.exec(s);
  if (pre) {
    algo = NAMES[pre[1].toLowerCase()];
    s = s.slice(pre[0].length);
  }
  const hex = /^[0-9a-f]+/i.exec(s)?.[0] ?? '';
  const byLen = BY_LENGTH[hex.length];
  if (!byLen || (algo && algo !== byLen)) throw new Error('That does not look like an MD5, SHA-1, SHA-256 or SHA-512 checksum');
  return { algo: byLen, value: hex.toLowerCase() };
}

/** Hash a file without loading it into memory. */
export function hashFile(file, algo, signal) {
  return new Promise((resolve, reject) => {
    const h = createHash(algo);
    const stream = createReadStream(file, { highWaterMark: 1 << 20, signal });
    stream.on('data', (c) => h.update(c));
    stream.on('error', reject);
    stream.on('end', () => resolve(h.digest('hex')));
  });
}
