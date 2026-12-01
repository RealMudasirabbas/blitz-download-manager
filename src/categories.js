import path from 'node:path';

/** IDM-style file categories. Each also names the sub-folder its files are saved into. */
export const CATEGORIES = {
  Video: ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mpg', 'mpeg', '3gp', 'ts', 'm2ts', 'vob', 'ogv'],
  Music: ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma', 'aiff', 'mid', 'midi'],
  Documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'txt', 'rtf', 'csv', 'epub', 'mobi', 'md'],
  Compressed: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'cab', 'iso', 'img'],
  Programs: ['exe', 'msi', 'msix', 'appx', 'bat', 'apk', 'xapk', 'dmg', 'pkg', 'deb', 'rpm', 'appimage', 'jar'],
  Images: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'tif', 'tiff', 'heic', 'avif', 'ico', 'psd', 'raw'],
};
export const OTHER = 'Other';

const BY_EXT = new Map(Object.entries(CATEGORIES).flatMap(([cat, exts]) => exts.map((e) => [e, cat])));

/** Category for a file name (or URL), e.g. "movie.mkv" -> "Video". */
export function categoryOf(name) {
  if (!name) return OTHER;
  let p = String(name);
  try {
    if (/^https?:/i.test(p)) p = decodeURIComponent(new URL(p).pathname);
  } catch {}
  const ext = path.extname(p).slice(1).toLowerCase();
  return BY_EXT.get(ext) ?? OTHER;
}
