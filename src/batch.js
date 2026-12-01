/**
 * Batch download patterns, IDM-style:
 *   https://site.com/photo[001-120].jpg   -> photo001.jpg ... photo120.jpg (zero-padding kept)
 *   https://site.com/ep[1-10:2].mp4      -> ep1, ep3, ep5, ep7, ep9 (step 2)
 *   https://site.com/part-[a-e].zip      -> part-a ... part-e
 * Several patterns in one link multiply. Only these exact forms are expanded, so ordinary
 * brackets (IPv6 addresses like [::1], query strings like a[]=1) are left alone.
 */
export const MAX_BATCH = 5000;
const PATTERN = /\[(?:(\d+)-(\d+)(?::(\d+))?|([a-zA-Z])-([a-zA-Z]))\]/;

export const hasPattern = (url) => PATTERN.test(url);

function expandOne(token) {
  const m = PATTERN.exec(token);
  if (m[1] !== undefined) {
    const [from, to, step] = [Number(m[1]), Number(m[2]), Math.max(1, Number(m[3] || 1))];
    const width = m[1].length > 1 && m[1].startsWith('0') ? m[1].length : 0; // [001-120] keeps 3 digits
    const out = [];
    const dir = from <= to ? 1 : -1;
    for (let n = from; dir > 0 ? n <= to : n >= to; n += step * dir) {
      out.push(String(n).padStart(width, '0'));
      if (out.length > MAX_BATCH) break;
    }
    return out;
  }
  const [a, b] = [m[4].charCodeAt(0), m[5].charCodeAt(0)];
  const out = [];
  for (let c = Math.min(a, b); c <= Math.max(a, b); c++) out.push(String.fromCharCode(c));
  return out;
}

/** Expand every pattern in a link. Returns the list of links (just [url] when there is no pattern). */
export function expandPattern(url) {
  const m = PATTERN.exec(url);
  if (!m) return [url];
  const head = url.slice(0, m.index);
  const tail = url.slice(m.index + m[0].length);
  const rest = expandPattern(tail); // later patterns
  const out = [];
  for (const v of expandOne(m[0])) {
    for (const r of rest) {
      out.push(head + v + r);
      if (out.length > MAX_BATCH) throw new Error(`That pattern makes more than ${MAX_BATCH} links. Use a smaller range.`);
    }
  }
  return out;
}
