// Candidate icon designs. Each is a shade(u, v) -> [r,g,b,a] | null function on the unit square.
// The idea behind all of them: several parallel streams (connections) merging into one arrow.

const hex = (h) => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * Math.min(1, Math.max(0, t)));

export function inRoundRect(u, v, x0, y0, x1, y1, r) {
  if (u < x0 || u > x1 || v < y0 || v > y1) return false;
  const cx = Math.min(Math.max(u, x0 + r), x1 - r);
  const cy = Math.min(Math.max(v, y0 + r), y1 - r);
  return (u - cx) ** 2 + (v - cy) ** 2 <= r * r;
}
function inTriangle(u, v, [ax, ay], [bx, by], [cx, cy]) {
  const s = (px, py, qx, qy, rx, ry) => (px - rx) * (qy - ry) - (qx - rx) * (py - ry);
  const d1 = s(u, v, ax, ay, bx, by), d2 = s(u, v, bx, by, cx, cy), d3 = s(u, v, cx, cy, ax, ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}
// superellipse ("squircle") tile, like modern app icons
const inSquircle = (u, v, m = 0.04, n = 5) => {
  const x = Math.abs((u - 0.5) / (0.5 - m));
  const y = Math.abs((v - 0.5) / (0.5 - m));
  return x ** n + y ** n <= 1;
};
// distance from point to segment
function segDist(u, v, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((u - x1) * dx + (v - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(u - (x1 + t * dx), v - (y1 + t * dy));
}

/** A: "Merge": three streams curving inward from the top and joining into one arrow. Violet to cyan. */
function merge(u, v) {
  if (!inSquircle(u, v)) return null;
  const bg = mix(hex('#7b2ff7'), hex('#00c6ff'), (u + v) / 2);
  const W = 0.055;
  // three strokes converging to (0.5, 0.56)
  const strokes = [
    [0.27, 0.16, 0.5, 0.56],
    [0.5, 0.13, 0.5, 0.56],
    [0.73, 0.16, 0.5, 0.56],
  ];
  // outer streams bend: piecewise (straight down, then diagonal) for a "merging lanes" look
  const lanes = [
    [[0.27, 0.15, 0.27, 0.33], [0.27, 0.33, 0.47, 0.6]],
    [[0.5, 0.12, 0.5, 0.6]],
    [[0.73, 0.15, 0.73, 0.33], [0.73, 0.33, 0.53, 0.6]],
  ];
  void strokes;
  for (const parts of lanes) for (const [a, b, c, d] of parts) if (segDist(u, v, a, b, c, d) < W) return [1, 1, 1, 1];
  if (inTriangle(u, v, [0.28, 0.56], [0.72, 0.56], [0.5, 0.82])) return [1, 1, 1, 1];
  return [...bg, 1];
}

/** B: "Split bar": a download bar cut into coloured segments (connections) with an arrow notch. Dark tile. */
function splitBar(u, v) {
  if (!inSquircle(u, v)) return null;
  const bg = mix(hex('#1b1f3a'), hex('#0d1022'), v);
  const cols = ['#ff5f6d', '#ffc371', '#3ee6a8', '#38b6ff'].map(hex);
  // arrow made of 4 vertical bars of decreasing top, pointing down
  const bars = 4;
  const x0 = 0.2, x1 = 0.8, gap = 0.025;
  const bw = (x1 - x0 - gap * (bars - 1)) / bars;
  for (let i = 0; i < bars; i++) {
    const bx = x0 + i * (bw + gap);
    if (u >= bx && u <= bx + bw && v >= 0.18 && v <= 0.52 && inRoundRect(u, v, bx, 0.18, bx + bw, 0.52, 0.02)) return [...cols[i], 1];
  }
  // arrow head below, gradient across the 4 colours
  if (inTriangle(u, v, [0.2, 0.55], [0.8, 0.55], [0.5, 0.84])) {
    const t = (u - 0.2) / 0.6;
    const k = Math.min(2.999, t * 3);
    return [...mix(cols[Math.floor(k)], cols[Math.floor(k) + 1], k % 1), 1];
  }
  return [...bg, 1];
}

/** C: "Bolt arrow": a down arrow whose shaft is a lightning bolt. Orange to pink. */
function boltArrow(u, v) {
  if (!inSquircle(u, v)) return null;
  const bg = mix(hex('#ff8a00'), hex('#e52e71'), (u * 0.4 + v * 0.6));
  const white = [1, 1, 1, 1];
  // lightning-bolt shaft: two parallelograms offset
  const inPoly = (pts) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > v) !== (yj > v) && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const bolt = [[0.5, 0.12], [0.62, 0.12], [0.55, 0.34], [0.64, 0.34], [0.47, 0.58], [0.52, 0.4], [0.42, 0.4]];
  if (inPoly(bolt)) return white;
  if (inTriangle(u, v, [0.27, 0.56], [0.73, 0.56], [0.5, 0.8])) return white;
  if (inRoundRect(u, v, 0.27, 0.83, 0.73, 0.88, 0.025)) return white;
  return [...bg, 1];
}

// ---- Blitz designs: a lightning bolt, split into coloured segments like parallel connections ----
function inPolygon(u, v, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > v) !== (yj > v) && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const BOLT = [[0.57, 0.09], [0.25, 0.55], [0.47, 0.55], [0.38, 0.92], [0.77, 0.41], [0.55, 0.41], [0.71, 0.09]];
const SEG_COLS = ['#ff5f6d', '#ffc371', '#3ee6a8', '#38b6ff'].map(hex);

/** Blitz A: the bolt cut into four coloured segments (the connections), on the dark tile. */
function blitzSegments(u, v) {
  if (!inSquircle(u, v)) return null;
  const bg = mix(hex('#1b1f3a'), hex('#0d1022'), v);
  if (inPolygon(u, v, BOLT)) {
    const t = (v - 0.09) / 0.83; // 0 at the top of the bolt, 1 at the tip
    const k = t * 4;
    if (k % 1 < 0.06 && k > 0.5) return [...bg, 1]; // thin gap between segments
    return [...SEG_COLS[Math.min(3, Math.floor(k))], 1];
  }
  return [...bg, 1];
}

/** Blitz B: the same bolt with a smooth four-colour gradient, on the dark tile. */
function blitzGradient(u, v) {
  if (!inSquircle(u, v)) return null;
  const bg = mix(hex('#1b1f3a'), hex('#0d1022'), v);
  if (inPolygon(u, v, BOLT)) {
    const k = Math.min(2.999, Math.max(0, ((v - 0.09) / 0.83) * 3));
    return [...mix(SEG_COLS[Math.floor(k)], SEG_COLS[Math.floor(k) + 1], k % 1), 1];
  }
  return [...bg, 1];
}

/** Blitz C: a white bolt on an electric yellow-to-orange tile, with four "connection" streaks. */
function blitzElectric(u, v) {
  if (!inSquircle(u, v)) return null;
  const bg = mix(hex('#ffcf1a'), hex('#ff5a1f'), u * 0.35 + v * 0.65);
  if (inPolygon(u, v, BOLT)) return [1, 1, 1, 1];
  // speed streaks to the left of the bolt
  const streaks = [[0.13, 0.3, 0.33], [0.1, 0.4, 0.27], [0.12, 0.5, 0.21]];
  for (const [x0, y, x1] of streaks) if (segDist(u, v, x0, y, x1, y) < 0.022) return [1, 1, 1, 0.85];
  return [...bg, 1];
}

export const designs = { merge, splitBar, boltArrow, blitzSegments, blitzGradient, blitzElectric };
