import { access } from 'node:fs/promises';
import path from 'node:path';

export const PART_EXT = '.blitzpart';

export function sanitizeFilename(name) {
  let n = String(name ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  if (!n) n = 'download';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  if (n.length > 200) {
    const ext = path.extname(n).slice(0, 20);
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Work out a file name from Content-Disposition, falling back to the URL path. */
export function filenameFromResponse(headers, url) {
  const cd = headers.get('content-disposition');
  if (cd) {
    let m = cd.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
    if (m) return sanitizeFilename(safeDecode(m[2].trim().replace(/^"|"$/g, '')));
    m = cd.match(/filename\s*=\s*"([^"]+)"/i) || cd.match(/filename\s*=\s*([^;]+)/i);
    if (m) return sanitizeFilename(m[1].trim());
  }
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    if (last) return sanitizeFilename(safeDecode(last));
  } catch {}
  return 'download';
}

export async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Returns a path in `dir` that is not on disk and not reserved by another download. */
export async function uniquePath(dir, name, reserved = new Set()) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const candidate = path.join(dir, i ? `${base} (${i})${ext}` : name);
    if (reserved.has(candidate.toLowerCase())) continue;
    if (await exists(candidate)) continue;
    if (await exists(candidate + PART_EXT)) continue;
    return candidate;
  }
}

export function formatBytes(n) {
  if (n == null || !Number.isFinite(n)) return '?';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? 2 : 1)} ${units[i]}`;
}

export function formatDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '--:--';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
