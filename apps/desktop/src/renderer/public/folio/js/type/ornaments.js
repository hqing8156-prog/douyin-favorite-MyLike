// Rules and ornaments, cut as shapes: a rule that swells in the middle, stars, a small device for the title page.

const K = 0.5523;

export function rule(pdf, x, y, w, thick = 0.4) {
  // (a rule laid in type is never quite even)
  const t = thick / 2;
  pdf.textEnd();
  pdf.shape([['M', x, y - t], ['C', x + w * 0.3, y - t * 1.12, x + w * 0.7, y - t * 0.92, x + w, y - t], ['L', x + w, y + t], ['C', x + w * 0.7, y + t * 1.1, x + w * 0.3, y + t * 0.94, x, y + t], ['Z']]);
  pdf.textBegin();
}

/** A heavy bar. */
export function bar(pdf, x, y, w, h) {
  pdf.textEnd();
  pdf.rect(x, y, w, h);
  pdf.textBegin();
}

function swelled(pdf, cx, cy, w, h) {
  pdf.shape([['M', cx - w / 2, cy], ['C', cx - w * 0.2, cy - h * 0.12, cx - w * 0.12, cy - h / 2, cx, cy - h / 2], ['C', cx + w * 0.12, cy - h / 2, cx + w * 0.2, cy - h * 0.12, cx + w / 2, cy], ['C', cx + w * 0.2, cy + h * 0.12, cx + w * 0.12, cy + h / 2, cx, cy + h / 2], ['C', cx - w * 0.12, cy + h / 2, cx - w * 0.2, cy + h * 0.12, cx - w / 2, cy], ['Z']]);
}

function lozenge(pdf, cx, cy, w, h) {
  pdf.shape([['M', cx - w / 2, cy], ['C', cx - w * 0.2, cy - h * 0.12, cx - w * 0.1, cy - h * 0.25, cx, cy - h / 2], ['C', cx + w * 0.1, cy - h * 0.25, cx + w * 0.2, cy - h * 0.12, cx + w / 2, cy], ['C', cx + w * 0.2, cy + h * 0.12, cx + w * 0.1, cy + h * 0.25, cx, cy + h / 2], ['C', cx - w * 0.1, cy + h * 0.25, cx - w * 0.2, cy + h * 0.12, cx - w / 2, cy], ['Z']]);
}

function star(pdf, cx, cy, r, points = 6, waist = 0.24, turn = -Math.PI / 2) {
  const c = [];
  for (let i = 0; i < points; i++) {
    const a = turn + (i * 2 * Math.PI) / points;
    const b = a + Math.PI / points;
    const p = [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    const q = [cx + r * waist * Math.cos(b), cy + r * waist * Math.sin(b)];
    c.push([i ? 'L' : 'M', ...p], ['L', ...q]);
  }
  c.push(['Z']);
  pdf.shape(c);
}

function dot(pdf, cx, cy, r) {
  const k = r * K;
  pdf.shape([['M', cx + r, cy], ['C', cx + r, cy + k, cx + k, cy + r, cx, cy + r], ['C', cx - k, cy + r, cx - r, cy + k, cx - r, cy], ['C', cx - r, cy - k, cx - k, cy - r, cx, cy - r], ['C', cx + k, cy - r, cx + r, cy - k, cx + r, cy], ['Z']]);
}

/** A leaf from (x, y) along angle a. */
function leaf(pdf, x, y, len, fat, a) {
  const co = Math.cos(a);
  const si = Math.sin(a);
  const p = (u, v) => [x + u * co - v * si, y + u * si + v * co];
  pdf.shape([['M', ...p(0, 0)], ['C', ...p(len * 0.25, -fat), ...p(len * 0.7, -fat * 0.8), ...p(len, 0)], ['C', ...p(len * 0.62, fat * 0.16), ...p(len * 0.3, fat * 0.5), ...p(0, 0)], ['Z']]);
}

/** kind: 'stars' | 'star' | 'swelled' | 'short' | 'lozenge' | 'fleuron' | 'palmette', in the middle of (x, y); s: the size of the type */
export function ornament(pdf, kind, x, y, s) {
  if (!kind || kind === 'none') return;
  pdf.textEnd();
  if (kind === 'stars') for (const d of [-1.7, 0, 1.7]) star(pdf, x + d * s, y, 0.27 * s);
  else if (kind === 'star') star(pdf, x, y, 0.34 * s, 6, 0.26);
  else if (kind === 'swelled') swelled(pdf, x, y, 6.4 * s, 0.2 * s);
  else if (kind === 'short') swelled(pdf, x, y, 3.6 * s, 0.05 * s);
  else if (kind === 'lozenge') {
    lozenge(pdf, x, y, 0.62 * s, 0.62 * s);
    swelled(pdf, x - 2.1 * s, y, 3 * s, 0.09 * s);
    swelled(pdf, x + 2.1 * s, y, 3 * s, 0.09 * s);
  } else if (kind === 'fleuron') {
    for (const m of [-1, 1]) {
      const at = (a) => (m > 0 ? a : Math.PI - a);
      leaf(pdf, x + m * 0.1 * s, y, 1.05 * s, m * 0.34 * s, at(-0.42));
      leaf(pdf, x + m * 0.1 * s, y, 0.85 * s, m * 0.26 * s, at(0.42));
      leaf(pdf, x + m * 0.55 * s, y - 0.02 * s, 1.3 * s, m * 0.2 * s, at(-0.04));
      dot(pdf, x + m * 2.05 * s, y - 0.04 * s, 0.075 * s);
    }
    lozenge(pdf, x, y, 0.34 * s, 0.5 * s);
  } else if (kind === 'palmette') {
    for (let i = -3; i <= 3; i++) leaf(pdf, x + i * 0.05 * s, y + 0.55 * s, (1.5 - 0.13 * Math.abs(i)) * s, (i < 0 ? -1 : 1) * 0.2 * s, -Math.PI / 2 + i * 0.37);
    for (const m of [-1, 1]) leaf(pdf, x, y + 0.66 * s, 1.5 * s, m * 0.2 * s, m > 0 ? -0.1 : Math.PI + 0.1);
    dot(pdf, x, y + 0.8 * s, 0.1 * s);
  }
  pdf.textBegin();
}
