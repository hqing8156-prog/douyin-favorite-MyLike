// The words of a book: read once, page by page, from the PDF (a scan has them if it was put through text recognition),
// kept, and searched the way a reader of old books looks for a word: Greek without its accents and breathings, ς as σ, v
// as u and j as i, a word broken at the line's end as the whole word. For the pages you can see, also where every letter
// stands, so that words can be marked, picked up and highlighted (words.js). And from the numbers printed at the heads
// and feet of the pages, which page is called what.

import { realPage } from './leaves.js';
import { Util } from '../vendor/pdfjs/pdf.min.mjs';
import * as notes from './textstore.js';

// ------------------------------------------------------------------ the way words are compared
const LIKE = { ς: 'σ', v: 'u', j: 'i', ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ı: 'i', ى: 'ي', ی: 'ي', ک: 'ك', ة: 'ه', ۀ: 'ه', ہ: 'ه' };
const GONE = /[\u0640\u05be\u05f3\u05f4\p{M}\p{Sk}\p{Cf}\u00ad\u2010\u2011¬\-'’‘ʼʹ′`´"“”„«»]/u;
const folded = new Map();
/** One character as it is compared: '' for what doesn't count. */
function foldChar(c) {
  let f = folded.get(c);
  if (f !== undefined) return f;
  f = '';
  for (const p of c.normalize('NFKD').toLowerCase()) {
    if (/\s/.test(p)) f += ' ';
    else if (!GONE.test(p)) f += LIKE[p] ?? p;
  }
  // (an accent that stands alone comes apart into a space and the accent)
  if (!f.trim() && !/\s/.test(c)) f = '';
  folded.set(c, f);
  return f;
}

// (Chinese runs on from line to line without a space)
const LONG = /([\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uff60]) *\n *(?=[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uff60])/g;
const HAN = /[\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uff60]/;
/** A text as it is compared, and for each of its characters where it came from: { f, at }. */
export function fold(s) {
  let f = '';
  const at = [];
  let gap = true; // (no space at the start)
  let broken = false; // the last thing was a hyphen
  for (let i = 0; i < s.length; ) {
    const c = String.fromCodePoint(s.codePointAt(i));
    if (c === '\n' && (broken || (HAN.test(s[i - 1] || '') && HAN.test(s[i + 1] || '')))) {
      i += 1; // a word broken at the line's end goes on, and so does Chinese
      continue;
    }
    const x = foldChar(c);
    if (x === ' ') {
      if (!gap) {
        f += ' ';
        at.push(i);
      }
      gap = true;
    } else if (x) {
      for (let k = 0; k < x.length; k++) at.push(i);
      f += x;
      gap = false;
    }
    broken = /[-\u2010\u2011¬\u00ad]/.test(c);
    i += c.length;
  }
  return { f, at };
}
export const foldQuery = (q) => fold(q).f.trimEnd();

/** Text as it is copied: a word broken at a line's end whole again, the lines run on. */
export const plain = (s) => s.replace(/(\p{L})[-\u2010\u00ad¬]\n(?=\p{Ll})/gu, '$1').replace(/\u00ad\n/g, '').replace(/[\u00ad\u2060]/g, '').replace(LONG, '$1').replace(/\s*\n\s*/g, ' ').replace(/ {2,}/g, ' ').trim();

// ------------------------------------------------------------------ a page's words
let ruler = null;
const FACE = 100;
/** How far each letter of a run reaches (0 … 1 of the run), measured in a type like its own. */
function reach(str, family) {
  ruler ||= document.createElement('canvas').getContext('2d');
  const font = `${FACE}px ${/mono/.test(family) ? 'monospace' : /sans/.test(family) ? 'sans-serif' : "'Folio Serif', serif"}`;
  if (ruler.font !== font) ruler.font = font;
  const all = ruler.measureText(str).width || 1;
  const out = new Float32Array(str.length + 1);
  for (let i = 1; i < str.length; i++) out[i] = ruler.measureText(str.slice(0, i)).width / all;
  out[str.length] = 1;
  return out;
}

/**
 * A page's text, its lines ending in '\n'. With `place` (the page box's width against its height) also where it stands:
 * for every letter its left and right (xs, xe), and the lines: { a, b (from which letter to which), x0, x1, y0, y1, base,
 * h (the size of its type), pitch (to the next line) }. All in the page box: u from its left edge, v from its head, both
 * 0 … 1, as marks are kept.
 */
export async function readPage(doc, n, place = 0) {
  const page = await doc.getPage(n);
  const { items, styles } = await page.getTextContent();
  const vp = page.getViewport({ scale: 1 });
  let down = 0;
  let all = 0;
  for (const it of items) {
    const k = it.str.trim().length;
    all += k;
    if (styles[it.fontName] && styles[it.fontName].vertical) down += k;
  }
  if (down > 0.5 * all) {
    page.cleanup();
    return readColumns(items, styles, vp, place);
  }
  let sx = 1 / vp.width;
  let sy = 1 / vp.height;
  let ox = 0;
  let oy = 0;
  if (place) {
    // (the page lies in the box as renderPageToCanvas puts it there)
    const own = vp.width / vp.height;
    if (own > place) {
      sy *= place / own;
      oy = (1 - place / own) / 2;
    } else {
      sx *= own / place;
      ox = (1 - own / place) / 2;
    }
  }
  let str = '';
  const xs = [];
  const xe = [];
  const lines = [];
  let L = null;
  let big = null;
  const add = (s, a, b) => {
    for (let i = 0; i < s.length; i++) {
      xs.push(a);
      xe.push(b);
    }
    str += s;
  };
  const close = () => {
    if (!L) return;
    L.b = str.length;
    if (str.slice(L.a).trim()) lines.push(L);
    // (a large initial begins the word that goes on beside it)
    big = L.b - L.a < 3 && /^\p{Lu}\u00ad?$/u.test(str.slice(L.a)) ? L : null;
    add('\n', L.x1, L.x1);
    L = null;
  };
  let ours = 0;
  for (const it of items) if (OURS.test(it.str)) ours += it.str.trim().length;
  const fromRight = ours > 0.5 * all;
  let sign = ''; // (Hebrew, Arabic: the vowel of a word's last letter, which comes by itself before the word)
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    if (!it.width && /^\s*\p{M}+$/u.test(it.str) && OURS.test((items.slice(k + 1).find((o) => o.str.trim()) || { str: '' }).str)) {
      sign = it.str.trim();
      continue;
    }
    if (sign && it.str.trim()) {
      it.str += sign;
      sign = '';
    }
    // (type/compose.js: a soft hyphen before the last letter says that the word goes on in the next line)
    if (/\u00ad.$/u.test(it.str)) it.str = it.str.replace(/\u00ad(.)$/u, '$1\u00ad');
    if (!it.str) {
      if (it.hasEOL) close();
      continue;
    }
    const m = Util.transform(vp.transform, it.transform);
    const h = Math.hypot(m[2], m[3]) || 1;
    const turned = Math.abs(m[1]) > 0.2 * Math.abs(m[0]);
    const x0 = m[4];
    const x1 = turned ? x0 + h : x0 + it.width;
    const base = m[5];
    const left = !turned && OURS.test(it.str); // (Hebrew, Arabic: read from the right)
    if (L) {
      const level = Math.abs(base - L.by) < 0.5 * Math.max(h, L.hy) && !turned && !L.turned;
      // (a line from the right goes on at its left; a few Latin words in it begin further on, and come back)
      const back = level && (left || L.left) && x1 < L.qx + 0.6 * L.hy;
      if (back || (level && L.left && x0 > L.wx - 0.6 * L.hy && x1 < L.px)) {
        if ((back ? L.qx - x1 : x0 - L.wx) > 0.16 * Math.min(h, L.hy)) if (!/[\s\u00ad]$/.test(str) && !/^\s/.test(it.str)) add(' ', ox + x1 * sx, ox + Math.max(x1, L.qx) * sx);
      } else if (!level || x0 <= L.px - 0.6 * L.hy || x0 >= L.px + 2.6 * Math.max(h, L.hy)) close();
      else if (x0 - L.px > 0.16 * Math.min(h, L.hy) && !/[\s\u00ad]$/.test(str) && !/^\s/.test(it.str)) add(' ', ox + L.px * sx, ox + x0 * sx);
    }
    if (!it.str.trim()) {
      if (L && !/\u00ad$/.test(str)) add(it.str, ox + x0 * sx, ox + x1 * sx);
      if (it.hasEOL) close();
      continue;
    }
    if (!L && big && big.hy > 1.7 * h && x0 - big.px < 1.2 * h && x0 > big.px - 0.3 * big.hy && /^\p{L}/u.test(it.str)) {
      str = str.slice(0, -1);
      xs.pop();
      xe.pop();
    }
    big = L ? big : null;
    if (!L) L = { a: str.length, b: 0, x0: Infinity, x1: 0, y0: Infinity, y1: 0, base: 0, h: 0, by: base, hy: h, px: x1, qx: x0, wx: x1, left: fromRight, turned };
    const st = styles[it.fontName] || {};
    const up = Math.min(0.95, Math.max(0.68, st.ascent || 0.8));
    const down = Math.min(0.34, Math.max(0.16, -(st.descent || -0.2)));
    if (h > L.hy) {
      L.by = base;
      L.hy = h;
    }
    L.left ||= left;
    L.px = Math.max(L.px, x1);
    L.qx = Math.min(L.qx, x0);
    L.wx = x1; // (where the last word ends)
    L.x0 = Math.min(L.x0, ox + x0 * sx);
    L.x1 = Math.max(L.x1, ox + x1 * sx);
    L.y0 = Math.min(L.y0, oy + (base - up * h) * sy);
    L.y1 = Math.max(L.y1, oy + (base + down * h) * sy);
    L.base = oy + L.by * sy;
    L.h = L.hy * sy;
    if (place && !turned && it.str.length > 1) {
      const r = reach(it.str, st.fontFamily || '');
      for (let i = 0; i < it.str.length; i++) {
        const [a, b] = left ? [1 - r[i + 1], 1 - r[i]] : [r[i], r[i + 1]];
        xs.push(ox + (x0 + a * it.width) * sx);
        xe.push(ox + (x0 + b * it.width) * sx);
      }
      str += it.str;
    } else add(it.str, ox + x0 * sx, ox + x1 * sx);
    if (it.hasEOL) close();
  }
  close();
  page.cleanup();
  if (!place) return { str };
  // from each line to the one under it
  for (const l of lines) {
    let d = Infinity;
    for (const o of lines) if (o !== l && Math.min(o.x1, l.x1) > Math.max(o.x0, l.x0)) d = Math.min(d, Math.abs(o.base - l.base) || Infinity);
    l.pitch = Number.isFinite(d) ? Math.max(d, 0.7 * l.h) : 1.3 * l.h;
  }
  return { str, xs, xe, lines, place };
}

/**
 * A page of Chinese in columns, from the right to the left, its small remarks in two rows. The signs come in any order (a
 * column's signs are of several faces): they are put together by where they stand. As readPage gives it, but that a line
 * runs down (`down`), and ys, ye say how far each letter reaches there.
 */
function readColumns(items, styles, vp, place) {
  const W = vp.width;
  const H = vp.height;
  let [kx, ky, ox, oy] = [1 / W, 1 / H, 0, 0];
  if (place) {
    const own = W / H;
    if (own > place) (ky *= place / own), (oy = (1 - place / own) / 2);
    else (kx *= own / place), (ox = (1 - own / place) / 2);
  }
  const bits = []; // { s, x (its middle), y0, y1, h (its size) }
  for (const it of items) {
    if (!it.str.trim()) continue;
    const m = Util.transform(vp.transform, it.transform);
    const h = Math.hypot(m[2], m[3]) || 1;
    if (styles[it.fontName] && styles[it.fontName].vertical) bits.push({ s: it.str, x: m[4], y0: m[5], y1: m[5] + it.height, h });
    else if (Math.abs(m[1]) > 0.2 * Math.abs(m[0])) bits.push({ s: it.str, x: m[4] + 0.28 * h, y0: m[5], y1: m[5] + it.width, h: h / 0.92, word: 1 });
    else bits.push({ s: it.str, x: m[4] + it.width / 2, y0: m[5] - 0.88 * h, y1: m[5] + 0.12 * h, h });
  }
  // the size most of it has; what is much smaller is a remark
  const sizes = new Map();
  for (const b of bits) if (!b.word) sizes.set(Math.round(b.h * 4), (sizes.get(Math.round(b.h * 4)) || 0) + b.s.length);
  const most = [...sizes].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
  let S = most ? most[0] / 4 : 12;
  const larger = [...sizes].filter(([h, n]) => h / 4 > 1.4 * S && h / 4 < 2.1 * S && n > 0.06 * most[1]); // (a page that is mostly remarks)
  if (larger.length) S = larger.sort((a, b) => b[1] - a[1])[0][0] / 4;
  bits.sort((a, b) => b.x - a.x || a.y0 - b.y0);
  const cols = []; // { x, h, bits }
  for (const b of bits) {
    const c = cols.find((q) => Math.abs(q.x - b.x) < 0.17 * Math.max(b.h, q.h) && (b.word || q.word || Math.abs(q.h - b.h) < 0.12 * q.h));
    if (c) c.bits.push(b), b.word || (c.word = 0);
    else cols.push({ x: b.x, h: b.h, bits: [b], word: b.word });
  }
  const main = cols.filter((c) => c.h > 0.72 * S);
  const small = cols.filter((c) => c.h <= 0.72 * S);
  const xs0 = main.map((c) => c.x).sort((a, b) => a - b);
  const gaps = xs0.slice(1).map((x, i) => x - xs0[i]).filter((g) => g > 0.6 * S).sort((a, b) => a - b);
  const cw = gaps.length ? gaps[gaps.length >> 1] : 1.5 * S;
  for (const c of cols) c.rows = [];
  const alone = [];
  for (const c of small) {
    const to = main.reduce((q, k) => (Math.abs(k.x - c.x) < 0.45 * cw && (!q || Math.abs(k.x - c.x) < Math.abs(q.x - c.x)) ? k : q), null);
    if (to) to.rows.push(c);
    else alone.push(c);
  }
  let str = '';
  const [xs, xe, ys, ye] = [[], [], [], []];
  const lines = [];
  const put = (list, x, h) => {
    const L = { a: str.length, b: 0, x0: ox + (x - 0.56 * h) * kx, x1: ox + (x + 0.56 * h) * kx, y0: 1, y1: 0, base: 0, h: h * ky, pitch: (h > 0.72 * S ? cw : 0.47 * cw) * ky, down: true };
    let last = null;
    const add = (c, y0, y1) => {
      for (let k = 0; k < c.length; k++) {
        xs.push(L.x0);
        xe.push(L.x1);
        ys.push(oy + y0 * ky);
        ye.push(oy + y1 * ky);
      }
      str += c;
    };
    for (const b of list) {
      if (last && last.word && b.word) add(' ', last.y1, b.y0);
      const cs = [...b.s];
      const each = (b.y1 - b.y0) / cs.length;
      cs.forEach((c, k) => add(c, b.y0 + k * each, b.y0 + (k + 1) * each));
      last = b;
    }
    L.b = str.length;
    L.y0 = ys[L.a];
    L.y1 = ye[L.b - 1];
    L.base = L.y1;
    lines.push(L);
    add('\n', last.y1, last.y1);
  };
  for (const c of [...main, ...alone].sort((a, b) => b.x - a.x)) {
    put(c.bits.sort((a, b) => a.y0 - b.y0), c.x, c.h);
    // its remarks, from the top: of each the right row, then the left one
    const notes = [];
    for (const r of c.rows) {
      let part = null;
      for (const b of r.bits.sort((p, q) => p.y0 - q.y0)) {
        if (!part || b.y0 - part.y1 > 0.7 * r.h) notes.push((part = { x: r.x, h: r.h, y0: b.y0, y1: b.y1, bits: [] }));
        part.bits.push(b);
        part.y1 = b.y1;
      }
    }
    notes.sort((a, b) => (Math.abs(a.y0 - b.y0) < 0.5 * a.h ? b.x - a.x : a.y0 - b.y0));
    for (const n of notes) put(n.bits, n.x, n.h);
  }
  return place ? { str, xs, xe, ys, ye, lines, place, down: true } : { str };
}

const OURS = /[\p{Script=Hebrew}\p{Script=Arabic}]/u;
const LETTER = /[\p{L}\p{M}\p{N}\p{Sk}'’ʼ\u00ad]/u;
const ONE = /[\u3400-\u9fff\uf900-\ufaff\ud840-\udfff]/;
let words = null; // (which Chinese signs make a word, where the browser knows)

/** The letter at a spot of the page: { line, i } (i between a line's a and b), or null further from any line than `slack` line heights. */
export function letterAt(t, u, v, slack = Infinity, keep = null) {
  if (!t || !t.lines.length) return null;
  let best = null;
  let far = Infinity;
  for (const l of t.lines) {
    if (l.turned) continue;
    if (l.down) {
      const dx = (Math.max(0, Math.abs(u - (l.x0 + l.x1) / 2) - (l === keep ? 0.72 : 0.5) * (l.pitch / t.place)) * t.place) / l.h;
      const d = dx * 3 + Math.max(0, l.y0 - v, v - l.y1) / l.h;
      if (d < far) [far, best] = [d, l];
      continue;
    }
    const mid = (l.y0 + l.y1) / 2;
    const half = (l.y1 - l.y0) / 2;
    const dy = Math.max(0, Math.abs(v - mid) - (l === keep ? 0.72 * l.pitch : Math.min(half, 0.5 * l.pitch))) / l.h;
    const dx = (Math.max(0, l.x0 - u, u - l.x1) * t.place) / l.h;
    const d = dy * 3 + dx;
    if (d < far) {
      far = d;
      best = l;
    }
  }
  if (!best || far > slack) return null;
  let i = best.a;
  if (best.left) {
    // (its letters come in no order from left to right: the nearest one)
    let near = Infinity;
    for (let k = best.a; k < best.b; k++) {
      const d = Math.max(0, t.xs[k] - u, u - t.xe[k]) + (/\s/.test(t.str[k]) ? 1e-4 : 0);
      if (d < near) [near, i] = [d, k];
    }
    return { line: best, i };
  }
  while (i < best.b - 1 && (best.down ? t.ye[i] < v : t.xe[i] < u)) i++;
  return { line: best, i };
}

/** The word around letter i: [from, to), or null between words. */
export function wordAt(t, i) {
  if (!LETTER.test(t.str[i] || '')) {
    if (i > 0 && LETTER.test(t.str[i - 1])) i--;
    else return null;
  }
  let a = i;
  let b = i + 1;
  while (a > 0 && LETTER.test(t.str[a - 1])) a--;
  while (b < t.str.length && LETTER.test(t.str[b])) b++;
  if (ONE.test(t.str[i]) && b - a > 1) {
    // (Chinese has no spaces between its words)
    const from = Math.max(a, i - 24);
    try {
      words ||= new Intl.Segmenter('zh', { granularity: 'word' });
      for (const w of words.segment(t.str.slice(from, Math.min(b, i + 24)))) if (from + w.index <= i && from + w.index + w.segment.length > i) return [from + w.index, from + w.index + w.segment.length];
    } catch {
      return [i, i + String.fromCodePoint(t.str.codePointAt(i)).length];
    }
  }
  return [a, b];
}

/** Where letters a … b stand: one box a line, { line, x0, x1, y0, y1, a, b }. */
export function boxes(t, a, b) {
  const out = [];
  for (const line of t.lines) {
    let i = Math.max(a, line.a);
    let j = Math.min(b, line.b);
    while (i < j && /\s/.test(t.str[i])) i++;
    while (j > i && /\s/.test(t.str[j - 1])) j--;
    if (i >= j) continue;
    if (line.left) {
      let [x0, x1] = [Infinity, -Infinity];
      for (let k = i; k < j; k++) [x0, x1] = [Math.min(x0, t.xs[k]), Math.max(x1, t.xe[k])];
      out.push({ line, x0, x1, y0: line.y0, y1: line.y1, a: i, b: j });
      continue;
    }
    out.push(line.down ? { line, x0: line.x0, x1: line.x1, y0: t.ys[i], y1: t.ye[j - 1], a: i, b: j } : { line, x0: t.xs[i], x1: t.xe[j - 1], y0: line.y0, y1: line.y1, a: i, b: j });
  }
  return out;
}

// ------------------------------------------------------------------ the whole book
export class BookText {
  constructor(meta, place) {
    this.meta = meta;
    this.place = place;
    this.pages = null; // every page's text, once read
    this.folds = [];
    this.near = new Map(); // page → its words with their places
    this.asked = new Map();
    this.doc = null;
    this.done = 0; // how many pages have been read
    this.fast = false;
    this.listeners = new Set();
  }

  /** The PDF is open: read on (at once if it was read another time). */
  async start(doc) {
    this.doc = doc;
    const kept = await notes.getText(this.meta.id);
    if (this.over) return;
    if (kept && kept.length === this.meta.pages) {
      this.pages = kept;
      this.done = kept.length;
      this.tell();
      return;
    }
    this.pages = new Array(this.meta.pages);
    for (let n = 1; n <= this.meta.pages; n++) {
      if (!this.fast) await new Promise((r) => setTimeout(r, n === 1 ? 2500 : 25)); // (in the background: what you see comes first)
      if (this.over) return;
      try {
        this.pages[n - 1] = (await readPage(doc, n)).str;
      } catch {
        this.pages[n - 1] = '';
      }
      if (this.over) return;
      this.done = n;
      if (n % 20 === 0) this.tell();
    }
    notes.putText(this.meta.id, this.pages);
    this.tell();
  }

  /** Someone is waiting: read as fast as it goes. */
  hurry() {
    this.fast = true;
  }
  get ready() {
    return !!this.pages && this.done >= this.meta.pages;
  }
  /** Are there words at all? (Known once some pages have been read.) */
  get empty() {
    if (!this.pages || this.done < Math.min(12, this.meta.pages)) return false;
    let n = 0;
    for (const p of this.pages) if (p) n += p.length;
    return n < 12 * this.done;
  }

  onRead(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  tell() {
    for (const f of this.listeners) f(this);
  }

  /** A page's words with their places, if they are at hand; else they are fetched, and `then` called. */
  words(n, then = null) {
    const t = this.near.get(n);
    if (t || !this.doc || n < 1 || n > this.meta.pages) return t || null;
    if (!this.asked.has(n)) {
      this.asked.set(
        n,
        readPage(this.doc, n, this.place)
          .then((p) => {
            this.near.set(n, p);
            if (this.near.size > 24) this.near.delete(this.near.keys().next().value);
            return p;
          })
          .catch(() => null)
          .finally(() => this.asked.delete(n)),
      );
    }
    if (then) this.asked.get(n).then((p) => p && !this.over && then(p));
    return null;
  }

  folded(n) {
    const s = this.pages && this.pages[n - 1];
    if (s == null) return null;
    return (this.folds[n - 1] ||= fold(s));
  }

  /** Every place a word (or several, one after another) stands, page by page: { n, a, b }. */
  find(q, most = 2000) {
    const f = foldQuery(q);
    const out = [];
    if (!f || !this.pages) return out;
    for (let n = 1; n <= this.done && out.length < most; n++) {
      const p = this.folded(n);
      if (!p) continue;
      for (let i = p.f.indexOf(f); i >= 0; i = p.f.indexOf(f, i + f.length)) {
        const last = p.at[i + f.length - 1];
        const s = this.pages[n - 1];
        let b = last + String.fromCodePoint(s.codePointAt(last)).length;
        while (b < s.length && /\p{M}/u.test(s[b])) b++; // (its accent, where that is a letter of its own)
        out.push({ n, a: p.at[i], b });
      }
    }
    return out;
  }

  /** The words round a find: [before, itself, after]. */
  around(hit, room = 46) {
    const s = this.pages[hit.n - 1];
    let a = Math.max(0, hit.a - Math.round(room * 0.6));
    let b = Math.min(s.length, hit.b + room);
    if (a > 0) while (a < hit.a && !/\s/.test(s[a - 1])) a++;
    if (b < s.length) while (b > hit.b && !/\s/.test(s[b])) b--;
    const run = (x, y) => s.slice(x, y).replace(/[-\u00ad¬]\n(?=\p{Ll})/gu, '').replace(/\u00ad\n|[\u00ad\u2060]/g, '').replace(LONG, '$1').replace(/\s+/g, ' ');
    return [run(a, hit.a).trimStart(), run(hit.a, hit.b), run(hit.b, b).trimEnd()];
  }

  close() {
    this.over = true;
    this.listeners.clear();
  }
}

// ------------------------------------------------------------------ which page is called what
/**
 * The page numbers printed in the book, from the numbers that stand at the pages' heads and feet: where they run on evenly
 * (the PDF's page 60 is 46, its 61 is 47 …), that is the numbering; plates bound in shift it, and a preface has none.
 * → [[from page, that many pages ahead of the printed number], …] (null: no number), or null when they can't be told.
 */
export function printedNumbers(pages) {
  const N = pages.length;
  const seen = pages.map((s) => {
    const l = (s || '').split('\n').map((x) => x.trim()).filter(Boolean);
    const out = new Set();
    const take = (x) => {
      const v = parseInt(x, 10);
      if (v > 0 && v < 5000) out.add(v);
    };
    l.forEach((x, i) => {
      if (i > 1 && i < l.length - 2) return; // (further in stand the numbers of chapters, lines and notes)
      if (/^[[(—–\-\s]*\d{1,4}[\])—–\-\s.]*$/.test(x)) take(x.replace(/\D/g, ''));
      else {
        const a = x.match(/^(\d{1,4})(?=\s|$)/);
        const b = x.match(/(?:^|\s)(\d{1,4})$/);
        if (a) take(a[1]);
        if (b) take(b[1]);
      }
    });
    return out;
  });
  const votes = new Map();
  seen.forEach((set, i) => {
    for (const v of set) votes.set(i + 1 - v, (votes.get(i + 1 - v) || 0) + 1);
  });
  const cand = [...votes].filter(([, c]) => c >= 4).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([o]) => o);
  const spoken = seen.filter((s) => s.size).length;
  if (!cand.length || spoken < 5) return null;
  // the numbering that fits the pages best, changing seldom
  const states = [null, ...cand];
  const CHANGE = 6; // (a chapter or a line number that happens to fit a few pages is not a new numbering)
  let score = states.map(() => 0);
  const back = [];
  for (let n = 1; n <= N; n++) {
    const set = seen[n - 1];
    const best = score.indexOf(Math.max(...score));
    const from = [];
    score = states.map((o, k) => {
      const stay = score[k];
      const come = score[best] - CHANGE;
      from[k] = come > stay ? best : k;
      const base = Math.max(stay, come);
      if (o == null) return base;
      if (n - o < 1) return -1e9;
      return base + (set.has(n - o) ? 1 : set.size ? -0.35 : 0.001);
    });
    back.push(from);
  }
  let k = score.indexOf(Math.max(...score));
  const way = new Array(N);
  for (let n = N; n >= 1; n--) {
    way[n - 1] = states[k];
    k = back[n - 1][k];
  }
  const runs = [];
  way.forEach((o, i) => (!runs.length || runs[runs.length - 1][1] !== o) && runs.push([i + 1, o]));
  // a numbering stands on most of its pages: where it fits only now and then, it was chance
  let fits = 0;
  for (let i = 0; i < runs.length; i++) {
    const [from, o] = runs[i];
    if (o == null) continue;
    const to = i + 1 < runs.length ? runs[i + 1][0] : N + 1;
    let is = 0;
    let could = 0;
    for (let n = from; n < to; n++) {
      if (seen[n - 1].size) could++;
      if (seen[n - 1].has(n - o)) is++;
    }
    if (is < 5 || is < 0.2 * (to - from) || is < (is < 25 ? 0.5 : 0.3) * could) return null; // (text recognition misreads many)
    fits += is;
  }
  if (!fits) return null;
  return runs.length === 1 && runs[0][1] === 0 ? [] : runs;
}

/** A book's names for its pages. meta.nums: { runs } from the print, { labels } from the PDF; meta.own: set by hand. */
export class Numbers {
  constructor(meta) {
    this.meta = meta;
    this.N = meta.pages;
  }
  /** (all of it is told by the PDF's own pages: a book read from right to left is counted from its other end) */
  off(n) {
    n = realPage(this.meta, n);
    const { own, nums } = this.meta;
    let o;
    for (const [from, x] of own || []) if (from <= n) o = x;
    if (o !== undefined) return o;
    o = 0;
    for (const [from, x] of (nums && nums.runs) || []) if (from <= n) o = x;
    return o;
  }
  /** What page n is called. One without a number of its own: the PDF's, in brackets. */
  name(n) {
    const { own, nums } = this.meta;
    const r = realPage(this.meta, n);
    if (nums && nums.labels && !(own && own.some(([from]) => from <= r))) return nums.labels[r - 1] || `(${r})`;
    const o = this.off(n);
    return o == null || r - o < 1 ? `(${r})` : String(r - o);
  }
  get plain() {
    return this.name(1) === '1' && this.name(this.N) === String(this.N);
  }
  /** The page called that, nearest to `at` if there are several; null when there is none. */
  page(name, at = 1) {
    const s = String(name).trim().toLowerCase();
    let best = null;
    for (let n = 1; n <= this.N; n++) if (this.name(n).toLowerCase() === s && (best == null || Math.abs(n - at) < Math.abs(best - at))) best = n;
    if (best != null) return best;
    const bare = s.match(/^\(?(\d+)\)?$/);
    if (!bare) return null;
    if (s.startsWith('(')) return Math.min(this.N, Math.max(1, realPage(this.meta, +bare[1])));
    // (a number past the last, or one that isn't printed: the nearest there is)
    let far = Infinity;
    for (let n = 1; n <= this.N; n++) {
      const v = parseInt(this.name(n), 10);
      if (Number.isFinite(v) && Math.abs(v - +bare[1]) < far) {
        far = Math.abs(v - +bare[1]);
        best = n;
      }
    }
    return best ?? Math.min(this.N, Math.max(1, realPage(this.meta, +bare[1])));
  }
  /** Page n is printed `v`: from there on they count from that. null: as it was. */
  set(n, v) {
    n = realPage(this.meta, n);
    const own = (this.meta.own || []).filter(([from]) => from !== n);
    if (v != null) own.push([n, n - v]);
    own.sort((a, b) => a[0] - b[0]);
    // (one that says what holds there anyway is not needed)
    this.meta.own = own.length ? own : undefined;
  }
}

export const NUMS = 1; // the way page numbers are read (printedNumbers): a book done by another is done again

/** The PDF's own names for its pages, when they say more than 1, 2, 3 … */
export async function pdfNames(doc) {
  try {
    const l = await doc.getPageLabels();
    if (!l || l.length !== doc.numPages) return null;
    if (l.every((x, i) => x === String(i + 1)) || l.filter(Boolean).length < l.length / 2) return null;
    return l;
  } catch {
    return null;
  }
}
