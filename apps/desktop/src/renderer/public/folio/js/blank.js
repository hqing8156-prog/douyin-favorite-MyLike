// Where on a page there is room: a note by hand that stood in an empty place finds one again when its book is set anew
// (textmarks.js). The page is drawn small, and every spot that isn't plain paper is taken: letters, rules, pictures alike.

import { renderPageToCanvas } from './pdfdoc.js';

const CELL = 3; // points
const FINE = 2; // dots drawn to a cell, each way
const OTHER = 30; // so much (of 255) lighter or darker than the paper is something

/** A page's plan: { free(x, y, hw, hh) → is there next to nothing within, take(…), find(…) }, all in points from its upper left. */
export async function planOf(doc, n, W, H) {
  const cols = Math.max(8, Math.round(W / CELL));
  const rows = Math.max(8, Math.round(H / CELL));
  const w = cols * FINE;
  const h = rows * FINE;
  const c = await renderPageToCanvas(doc, n, w, h);
  const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  c.width = c.height = 1;
  const lum = new Uint8Array(w * h);
  const often = new Uint32Array(256);
  for (let i = 0; i < lum.length; i++) often[(lum[i] = 0.3 * px[i * 4] + 0.59 * px[i * 4 + 1] + 0.11 * px[i * 4 + 2])]++;
  const paper = often.indexOf(Math.max(...often));
  const dark = new Uint8Array(cols * rows);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.abs(lum[y * w + x] - paper) > OTHER) dark[Math.floor(y / FINE) * cols + Math.floor(x / FINE)] = 1;
  return new Plan(dark, cols, rows, W, H);
}

class Plan {
  constructor(dark, cols, rows, W, H) {
    Object.assign(this, { dark, cols, rows, W, H });
    this.count();
  }

  /** How much is taken above and left of each spot, so that any piece is counted at once. */
  count() {
    const { cols, rows, dark } = this;
    const S = (this.S = new Uint32Array((cols + 1) * (rows + 1)));
    for (let y = 0; y < rows; y++) for (let x = 0, line = 0; x < cols; x++) S[(y + 1) * (cols + 1) + x + 1] = S[y * (cols + 1) + x + 1] + (line += dark[y * cols + x]);
  }

  cells(x, y, hw, hh) {
    const c = (v, k, most) => Math.max(0, Math.min(most, Math.round((v / k) * most)));
    const { W, H, cols, rows } = this;
    return [c(x - hw, W, cols), c(y - hh, H, rows), c(x + hw, W, cols), c(y + hh, H, rows)];
  }

  /** How much of the piece round (x, y) is taken: 0 … 1. */
  taken(x, y, hw, hh) {
    const [a, b, c, d] = this.cells(x, y, hw, hh);
    const { S } = this;
    const k = this.cols + 1;
    return (S[d * k + c] - S[b * k + c] - S[d * k + a] + S[b * k + a]) / Math.max(1, (c - a) * (d - b));
  }
  free(x, y, hw, hh) {
    return this.taken(x, y, hw, hh) < 0.03;
  }

  take(x, y, hw, hh) {
    const [a, b, c, d] = this.cells(x, y, hw, hh);
    for (let j = b; j < d; j++) this.dark.fill(1, j * this.cols + a, j * this.cols + c);
    this.count();
  }

  /** The nearest empty place for something of that size, smaller if need be: { x, y, k (its size, 1 as it is) }, or null. */
  find(x, y, hw, hh) {
    let best = null;
    for (const k of [1, 0.85, 0.7, 0.55]) {
      const [w, h] = [k * hw, k * hh];
      const price = 170 * (1 - k); // (points it would rather go than be made that small)
      for (let v = h + 6; v <= this.H - h - 6; v += CELL)
        for (let u = w + 6; u <= this.W - w - 6; u += 2 * CELL) {
          const cost = price + Math.abs(v - y) + 0.6 * Math.abs(u - x);
          if (!(best && best.cost <= cost) && this.taken(u, v, w + 2, h + 2) === 0) best = { x: u, y: v, k, cost };
        }
    }
    return best;
  }
}
