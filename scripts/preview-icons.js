// Renders every candidate design side by side (at 256 px and tray size 32 px) into build/icon-options.png
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { designs } from './icon-designs.js';
import { renderRgba, encodePng } from './make-icon.js';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'build');
// Pass design names to preview only those, e.g. `node scripts/preview-icons.js blitzSegments blitzGradient`
const picked = process.argv.slice(2);
const names = picked.length ? picked : Object.keys(designs);
const BIG = 256, SMALL = 32, PAD = 24;
const W = names.length * (BIG + PAD) + PAD;
const H = BIG + SMALL + PAD * 3;
const canvas = Buffer.alloc(W * H * 4);
for (let i = 0; i < W * H; i++) canvas.set([236, 239, 244, 255], i * 4); // light grey backdrop

function blit(src, size, ox, oy) {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4, d = ((oy + y) * W + ox + x) * 4;
      const a = src[s + 3] / 255;
      for (let c = 0; c < 3; c++) canvas[d + c] = Math.round(src[s + c] * a + canvas[d + c] * (1 - a));
    }
  }
}
names.forEach((n, i) => {
  const ox = PAD + i * (BIG + PAD);
  blit(renderRgba(designs[n], BIG), BIG, ox, PAD);
  blit(renderRgba(designs[n], SMALL), SMALL, ox + (BIG - SMALL) / 2, BIG + PAD * 2);
});
mkdirSync(OUT, { recursive: true });
writeFileSync(path.join(OUT, 'icon-options.png'), encodePng(W, H, canvas));
console.log('Options:', names.join(', '), '->', path.join(OUT, 'icon-options.png'));
