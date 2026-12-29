// The words on the open pages: what a search finds is marked on the paper and gone to, a word you hold is picked up (drag
// for more; copy it, look for it, highlight it), and a highlighter set down on a line of text runs along the lines, as
// far as you draw it. Mixed into Reader (reader.js); the words come from text.js.
import * as THREE from '../vendor/three/three.module.min.js';
import { LV, NR } from './airleaf.js';
import { clamp } from './anim.js';
import { NARC, STATIONS } from './block.js';
import { MARKER_COLORS, TOOL_KIND, inkSettings, makeStroke } from './ink.js';
import { firstInside, realPage } from './leaves.js';
import { NUMS, pdfNames, plain, printedNumbers, BookText, Numbers, boxes, letterAt, wordAt } from './text.js';
import * as store from './store.js';

const HOLD = 420; // ms: held this long on a word, a finger picks it up
const STILL = 9; // px it may wander meanwhile
const GRIP = 34; // px round an end of what is picked up, where it can be taken hold of
const NIB = 0.951; // how high a chisel tip stands, held as it is (ink.js: NIB_ANGLE)

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/** How high a highlighter's stroke stands on a line, of the page's height. */
export const markHigh = (line) => Math.min(1.24 * line.h, 0.985 * line.pitch);

/** A highlighter's stroke along part of a line, drawn as a careful hand draws it: nearly straight, not quite. */
export function alongLine(t, box, tool) {
  const s = makeStroke(tool);
  const { line } = box;
  if (line.down) return downLine(t, box, s);
  const size = clamp(inkSettings.get(tool).size, 0.4, 1.25);
  const high = markHigh(line) * size;
  s.w = high / t.place / (s.tip === 'chisel' ? NIB : 1);
  const mid = line.base - 0.29 * line.h;
  const n = clamp(Math.round((box.x1 - box.x0) / 0.055), 2, 14);
  const seed = line.a * 1.7 + line.base * 40;
  const lean = 0.05 * Math.sin(seed * 2.3);
  for (let i = 0; i <= n; i++) {
    const k = i / n;
    s.pts.push(+(box.x0 + (box.x1 - box.x0) * k).toFixed(4), +(mid + line.h * (lean * (k - 0.5) + 0.022 * Math.sin(seed + i * 1.9))).toFixed(5));
    s.wf.push(+(1 + 0.02 * Math.sin(seed * 1.3 + i * 2.6)).toFixed(3));
  }
  s.t = plain(t.str.slice(box.a, box.b));
  return s;
}

/** … and down a column of Chinese, the broad edge held across it. */
function downLine(t, { line, a, b, x0, x1, y0, y1 }, s) {
  const size = clamp(inkSettings.get(s.tool).size, 0.4, 1.25);
  const across = s.tip !== 'round';
  if (across) s.tip = 'across';
  s.w = (markHigh(line) * size) / t.place / (across ? NIB : 1);
  const mid = (x0 + x1) / 2;
  const n = clamp(Math.round((y1 - y0) / 0.055), 2, 14);
  const seed = line.a * 1.7 + mid * 40;
  for (let i = 0; i <= n; i++) {
    s.pts.push(+(mid + (line.h / t.place) * 0.03 * Math.sin(seed + i * 1.9)).toFixed(5), +(y0 + ((y1 - y0) * i) / n).toFixed(4));
    s.wf.push(+(1 + 0.02 * Math.sin(seed * 1.3 + i * 2.6)).toFixed(3));
  }
  s.t = plain(t.str.slice(a, b));
  return s;
}

/** The words a highlighter's stroke lies on (one drawn free, or before strokes kept their words). */
export function wordsUnder(t, s) {
  if (s.t) return s.t;
  let x0 = 1;
  let x1 = 0;
  let y0 = 1;
  let y1 = 0;
  for (let i = 0; i < s.pts.length; i += 2) {
    x0 = Math.min(x0, s.pts[i]);
    x1 = Math.max(x1, s.pts[i]);
    y0 = Math.min(y0, s.pts[i + 1]);
    y1 = Math.max(y1, s.pts[i + 1]);
  }
  const out = [];
  for (const l of t.lines) {
    const mid = l.down ? (l.x0 + l.x1) / 2 : l.base - 0.25 * l.h;
    const near = (0.45 * l.h) / (l.down ? t.place : 1);
    if (l.down ? mid < x0 - near || mid > x1 + near : mid < y0 - near || mid > y1 + near) continue;
    let a = -1;
    let b = -1;
    for (let i = l.a; i < l.b; i++) {
      const c = l.down ? (t.ys[i] + t.ye[i]) / 2 : (t.xs[i] + t.xe[i]) / 2;
      if (l.down ? c < y0 || c > y1 : c < x0 || c > x1) continue;
      if (a < 0) a = i;
      b = i + 1;
    }
    if (a >= 0) out.push(t.str.slice(a, b));
  }
  return plain(out.join('\n'));
}

/** Where a page's own text begins and ends (letters of it): without a running head, a page number or a note's far foot. */
function bodyOf(t) {
  const all = t.lines.filter((l) => l.b > l.a);
  if (!all.length) return [0, 0];
  // (by where they stand: in the file a page number may well come first)
  let ls = all.slice().sort((a, b) => a.base - b.base);
  if (ls.length >= 6 && !ls[0].down) {
    const gap = (i) => ls[i + 1].base - ls[i].base;
    const gaps = ls.slice(1).map((_, i) => gap(i)).filter((g) => g > 0.2 * ls[0].h);
    const usual = gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 3)] || 0;
    const last = ls.length - 1;
    const foot = gap(last - 1) > 1.5 * usual && ls[last].x1 - ls[last].x0 < 0.3;
    ls = ls.slice(gap(0) > 1.5 * usual ? 1 : 0, foot ? last : last + 1);
  }
  return [Math.min(...ls.map((l) => l.a)), Math.max(...ls.map((l) => l.b))];
}

export class Words {
  // =============================================================== the book's text
  openText() {
    this.text = new BookText(this.meta, this.d.Wp / this.d.Hp);
    this.nums = new Numbers(this.meta);
    this.search = null; // { q, hits, at }
    this.picked = null; // { page, t, a, b }
    this.follow = null;
    this.text.onRead(() => this.textRead());
  }

  /** The PDF is there: its words are read in the background. */
  readText(doc) {
    this.text.start(doc);
  }

  /** More of it has been read. */
  textRead() {
    if (this.search) this.lookFor(this.search.q, true);
    if (this.text.ready && !(this.meta.nums && this.meta.nums.v === NUMS)) this.readNumbers();
    this.app.ui.onText();
  }

  /** What the pages are called: the PDF may say it, or the numbers printed on them do. */
  async readNumbers() {
    const { visit, meta, text } = this;
    const labels = await pdfNames(this.doc.real || this.doc);
    if (this.visit !== visit) return;
    // (in the order the PDF has them)
    const all = meta.turned ? Array.from({ length: meta.turned }, (_, i) => text.pages[realPage(meta, i + 1) - 1] || '') : text.pages;
    const runs = labels ? null : printedNumbers(all);
    meta.nums = { v: NUMS, ...(labels ? { labels } : runs && runs.length ? { runs } : {}) };
    store.putBook(meta).catch(() => {});
    this.syncFlags();
    this.updateBar();
    this.app.ui.onNumbers();
  }

  /** What the page is called: the number printed on it, where that is known. */
  pageName(n) {
    return this.nums ? this.nums.name(n) : String(n);
  }

  /** `v` is printed on page n (null: forget what was said about it): the pages after it count on from there. */
  numberPage(n, v) {
    this.nums.set(n, v);
    store.putBook(this.meta).catch(() => {});
    this.syncFlags();
    this.updateBar();
  }

  closeText() {
    clearTimeout(this.holdT);
    this.dropPicked();
    if (this.text) this.text.close();
    this.search = this.follow = null;
  }

  // =============================================================== where they are on the screen
  /** A spot of a page (u, v) as the screen shows it: [x, y], or null while its leaf isn't lying there. */
  pagePx(page, u, v) {
    const leaf = this.leafOf.get(this.leafWith(page));
    if (!leaf || !leaf.resting) return null;
    const x = clamp(this.sideWith(page) ? u : 1 - u, 0, 1);
    const y = clamp(1 - v, 0, 1);
    let i = 0;
    while (i < NARC - 1 && STATIONS[i + 1] < x) i++;
    let j = 0;
    while (j < NR - 2 && LV[j + 1] < y) j++;
    const fx = (x - STATIONS[i]) / (STATIONS[i + 1] - STATIONS[i]);
    const fy = (y - LV[j]) / (LV[j + 1] - LV[j]);
    const { P } = leaf;
    const at = (jj, ii, out) => out.fromArray(P, 3 * (jj * (NARC + 1) + ii));
    _a.set(0, 0, 0);
    for (const [jj, ii, w] of [[j, i, (1 - fx) * (1 - fy)], [j, i + 1, fx * (1 - fy)], [j + 1, i, (1 - fx) * fy], [j + 1, i + 1, fx * fy]]) _a.addScaledVector(at(jj, ii, _b), w);
    leaf.mesh.updateWorldMatrix(true, false);
    this.app.camera.updateMatrixWorld(); // (as the next frame will show it, not the last one)
    _a.applyMatrix4(leaf.mesh.matrixWorld).project(this.app.camera);
    return [((_a.x + 1) / 2) * this.app.width, ((1 - _a.y) / 2) * this.app.height];
  }

  /** The spot of `page` under the pointer, also beside the page or while its leaf is coming down: [u, v]. */
  spotOn(page, x, y) {
    const hit = this.hitPage(x, y);
    if (hit && hit.page === page) return [hit.u, hit.v];
    const bp = this.bookPoint(x, y);
    if (!bp) return null;
    return [this.sideWith(page) ? bp.x / this.d.Wp : 1 + bp.x / this.d.Wp, 0.5 - bp.y / this.d.Hp];
  }

  // =============================================================== looking for words
  /** Look for `q` in the book. How many there are; they're marked on the pages you see. */
  lookFor(q, again = false) {
    this.text.hurry();
    const was = again && this.search && this.search.at >= 0 ? this.search.hits[this.search.at] : null;
    const hits = this.text.find(q).filter((h) => h.n >= firstInside(this.d.from));
    if (this.meta.rtl) hits.sort((a, b) => b.n - a.n || a.a - b.a);
    let at = -1;
    if (was) at = hits.findIndex((h) => h.n === was.n && h.a === was.a);
    this.search = { q, hits, at };
    this.markFinds();
    return hits.length;
  }

  endSearch() {
    if (!this.search) return;
    this.search = null;
    this.markFinds();
    this.app.ui.syncFinder();
  }

  /** The first find on the pages you're at, or after them (back at the start, if there is none). */
  findHere() {
    const { hits } = this.search;
    const page = this.pageHere();
    const i = hits.findIndex((h) => (this.meta.rtl ? h.n <= page + 1 : h.n >= page));
    return i < 0 ? 0 : i;
  }

  /** Go to find i; it's marked more strongly than the others. */
  goToFind(i) {
    const f = this.search;
    if (!f || !f.hits.length || !this.canTurn()) return;
    f.at = ((i % f.hits.length) + f.hits.length) % f.hits.length;
    const { n } = f.hits[f.at];
    for (const x of [n, this.sideWith(n) ? n - 1 : n + 1]) this.text.words(x, () => this.markFinds()); // (before the pages' pictures are asked for: those take longer)
    this.goToPage(n);
    this.markFinds();
    this.app.ui.syncFinder();
    if (this.zoomed) this.showFind();
  }

  nextFind(by) {
    const f = this.search;
    if (!f || !f.hits.length) return;
    this.goToFind(f.at < 0 ? this.findHere() : f.at + by);
  }

  /** Zoomed in: the find comes to the middle. */
  showFind() {
    const f = this.search;
    const hit = f && f.hits[f.at];
    if (!hit) return;
    const see = (t) => {
      const box = boxes(t, hit.a, hit.b)[0];
      if (box && this.search === f && f.hits[f.at] === hit) this.lookAt(hit.n, (box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2);
    };
    const t = this.text.words(hit.n, see);
    if (t) see(t);
  }

  /** A highlighter in hand follows the lines: the words of the open pages are got ready. */
  readyWords() {
    if (!this.text || (!this.search && !this.zoomed && TOOL_KIND[this.tool] !== 'marker')) return;
    const l = 2 * this.s + this.d.from - 1;
    for (let n = l - 1; n <= l + 2; n++) this.text.words(n);
  }

  /** The finds on the pages about, on their paper. */
  markFinds() {
    if (!this.ink) return;
    const out = new Map();
    const f = this.search;
    if (f) {
      const s = this.fan ? this.fan.s1 : this.s;
      const lo = 2 * s + this.d.from - 4;
      const hi = lo + 7;
      f.hits.forEach((h, i) => {
        if (h.n < lo || h.n > hi) return;
        const t = this.text.words(h.n, () => this.markFinds());
        if (!t) return;
        if (!out.has(h.n)) out.set(h.n, []);
        for (const b of boxes(t, h.a, h.b)) out.get(h.n).push({ x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, on: i === f.at });
      });
    }
    this.ink.setFinds(out);
    this.app.invalidate();
  }

  // =============================================================== picking words up
  /** A finger (or the mouse) went down on a page: held still on a word, it picks that up. */
  armHold(hit, p) {
    clearTimeout(this.holdT);
    if (!hit || this.tool || this.fan || !this.text) return;
    this.text.words(hit.page); // (have its words ready by then)
    this.holdT = setTimeout(() => {
      if (!this.active || this.phase !== 'reading' || this.pointers.size !== 1 || !this.pointers.has(p.id) || Math.hypot(p.x - p.x0, p.y - p.y0) > STILL) return;
      const t = this.text.words(hit.page);
      const at = letterAt(t, hit.u, hit.v, 0.5);
      const w = at && wordAt(t, at.i);
      if (!w) return;
      if (this.gesture && this.gesture.mode === 'turn') this.releaseDrag(true); // (the edge it had lifted lies down)
      this.gesture = { mode: 'pick', word: w };
      this.pick(hit.page, t, w[0], w[1]);
    }, HOLD);
  }

  pick(page, t, a, b) {
    this.picked = { page, t, a, b };
    this.showPicked();
  }

  showPicked() {
    const { page, t, a, b } = this.picked;
    const wash = boxes(t, a, b);
    if (!wash.length) return this.dropPicked();
    const last = wash[wash.length - 1];
    this.picked.wash = wash;
    this.ink.setOver({ page, wash, ends: last.line.down ? [{ y: wash[0].y0, x0: wash[0].x0, x1: wash[0].x1 }, { y: last.y1, x0: last.x0, x1: last.x1 }] : [{ x: wash[0].x0, y0: wash[0].y0, y1: wash[0].y1 }, { x: last.x1, y0: last.y0, y1: last.y1 }] });
    this.app.ui.hidePicked();
    this.app.invalidate();
  }

  /** The finger moves on: as far as the word under it. */
  dragPicked(g, x, y) {
    const P = this.picked;
    const at = P && this.spotOn(P.page, x, y - (g.lift || 0));
    const l = at && letterAt(P.t, at[0], at[1], Infinity, g.line);
    if (!l) return;
    g.line = l.line;
    const w = wordAt(P.t, l.i) || [l.i, l.i + 1];
    const a = Math.min(g.word[0], w[0]);
    const b = Math.max(g.word[1], w[1]);
    if (a === P.a && b === P.b) return;
    P.a = a;
    P.b = b;
    this.showPicked();
  }

  /** On one of the ends of what is picked up? Then it can be drawn out or in from there. */
  gripPicked(x, y) {
    const P = this.picked;
    if (!P) return null;
    const { wash } = P;
    const last = wash[wash.length - 1];
    let best = null;
    let far = GRIP;
    const { down } = last.line;
    [[down ? wash[0].x1 : wash[0].x0, wash[0].y0], [down ? last.x0 : last.x1, last.y1]].forEach(([u, v], k) => {
      const q = this.pagePx(P.page, u, v);
      const d = q ? Math.hypot(q[0] - x, q[1] - y) : Infinity;
      if (d >= far) return;
      far = d;
      // (the other end stays: its word, and the line's height that the finger is above or below the text it moves)
      const mid = this.pagePx(P.page, u, k ? (last.y0 + last.y1) / 2 : (wash[0].y0 + wash[0].y1) / 2);
      const stay = k ? wordAt(P.t, P.a) || [P.a, P.a + 1] : wordAt(P.t, P.b - 1) || [P.b - 1, P.b];
      best = { mode: 'pick', word: stay, lift: down ? y - q[1] : y - mid[1] };
    });
    return best;
  }

  /** Let go: what can be done with it is shown beside it. */
  offerPicked() {
    if (this.picked) this.app.ui.showPicked();
  }

  /** What is picked up as the screen shows it: { l, r, t, b }, or null. */
  pickedBox() {
    const P = this.picked || this.lit;
    if (!P) return null;
    const out = { l: Infinity, r: -Infinity, t: Infinity, b: -Infinity };
    for (const w of P.wash)
      for (const [u, v] of [[w.x0, w.y0], [w.x1, w.y0], [w.x0, w.y1], [w.x1, w.y1]]) {
        const q = this.pagePx(P.page, u, v);
        if (!q) return null;
        out.l = Math.min(out.l, q[0]);
        out.r = Math.max(out.r, q[0]);
        out.t = Math.min(out.t, q[1]);
        out.b = Math.max(out.b, q[1]);
      }
    if (P === this.lit) {
      // which margin, and where the text ends there
      const t = this.text.words(P.page);
      const right = this.sideWith(P.page) === 1;
      const text = t ? t.lines.map((l) => (right ? l.x1 : l.x0)).sort((a, b) => a - b) : [];
      const u = text.length ? text[right ? text.length - 1 : 0] : right ? 0.88 : 0.12;
      const q = this.pagePx(P.page, u, (P.wash[0].y0 + P.wash[0].y1) / 2);
      if (q) Object.assign(out, { side: right ? 1 : -1, edge: q[0] });
    }
    return out;
  }

  pickedText() {
    const P = this.picked;
    return P ? plain(P.t.str.slice(P.a, P.b)) : '';
  }

  /** Highlight what is picked up. */
  markPicked(tool) {
    const P = this.picked;
    if (!P) return;
    this.ink.addStrokes(P.page, boxes(P.t, P.a, P.b).map((b) => alongLine(P.t, b, tool)));
    this.dropPicked();
    this.updateBar();
  }

  // =============================================================== a highlight, tapped
  /** Is there one under (x, y)? Then what can be done with it stands over it. */
  tapLit(x, y) {
    const hit = !this.tool && this.ink && this.hitPage(x, y);
    const note = hit && this.ink.litAt(hit.page, hit.u, hit.v);
    if (!note) return false;
    this.text.words(hit.page);
    const dye = MARKER_COLORS.find((c) => c.rgb.join() === (note.color || []).join()) || MARKER_COLORS[0];
    this.lit = { page: hit.page, strokes: note.strokes, dye, wash: [note] };
    this.app.ui.showPicked();
    return true;
  }

  litText() {
    const t = this.lit && this.text.words(this.lit.page);
    return t ? plain(this.lit.strokes.map((s) => (s.t != null ? s.t : wordsUnder(t, s))).filter(Boolean).join(' ')) : '';
  }

  /** Another colour for it (null: it goes). However many it went through: one thing to undo. */
  dye(color) {
    const L = this.lit;
    if (!L) return;
    if (!color) this.dropPicked();
    const as = color && L.strokes.map((s) => ({ ...s, c: color.rgb, a: color.a * (s.a / L.dye.a || 1) }));
    this.ink.swapStrokes(L.page, L.strokes, as);
    if (color) {
      Object.assign(L, { strokes: as, dye: color });
      this.app.ui.showPicked();
    }
    this.updateBar();
  }

  dropPicked() {
    if (this.note) this.endNote();
    if (this.lit) {
      this.lit = null;
      this.app.ui.hidePicked();
    }
    if (!this.picked) return;
    this.picked = null;
    if (this.ink) this.ink.setOver(null);
    this.app.ui.hidePicked();
    this.app.invalidate();
  }

  // =============================================================== a highlighter along the lines
  /** Set down on a line of text, it follows the text; anywhere else it draws as you move. */
  followFrom(hit) {
    if (TOOL_KIND[this.tool] !== 'marker' || inkSettings.get(this.tool).lines === false) return false;
    const t = this.text && this.text.words(hit.page);
    const at = letterAt(t, hit.u, hit.v, 0.3);
    if (!at) return false;
    this.follow = { page: hit.page, t, i: at.i, word: wordAt(t, at.i) || [at.i, at.i + 1], line: at.line, x: hit.u, y: hit.v };
    this.followTo(hit.u, hit.v);
    return true;
  }

  /** page: the one the pointer is on; on the other one of the two, the highlight goes on there, as one reads. */
  followTo(u, v, page = this.follow.page) {
    const F = this.follow;
    if (page !== F.page) return this.followOver(u, v, page);
    this.ink.setOver(null, 'beside');
    F.also = null;
    const at = letterAt(F.t, u, v, Infinity, F.line);
    if (!at) return;
    F.line = at.line;
    let [a, b] = F.word;
    if (at.i < a || at.i >= b) {
      const w = wordAt(F.t, at.i) || [at.i, at.i + 1];
      a = Math.min(a, w[0]);
      b = Math.max(b, w[1]);
    } else {
      // within one word: that word, unless it's plainly only a part of it that you draw over
      const from = Math.min(F.i, at.i);
      const to = Math.max(F.i, at.i) + 1;
      const part = (F.line.down ? Math.abs(v - F.y) : Math.abs(u - F.x) * F.t.place) > 0.5 * F.line.h && to - from >= 2 && (to - from) / (b - a) < 0.6;
      if (part) [a, b] = [from, to];
    }
    F.strokes = boxes(F.t, a, b).map((x) => alongLine(F.t, x, this.tool));
    this.ink.setOver({ page: F.page, strokes: F.strokes });
    this.app.invalidate();
  }

  followOver(u, v, page) {
    const F = this.follow;
    const t = this.text && this.text.words(page);
    const at = t && letterAt(t, u, v, Infinity, F.beside === page ? F.line2 : null);
    if (!at) return;
    F.beside = page;
    F.line2 = at.line;
    const w = wordAt(t, at.i) || [at.i, at.i + 1];
    const { left, right } = this.spreadPages();
    const on = F.page === (this.meta.rtl ? right : left); // (it began on the one that's read first)
    const [a0, b0] = bodyOf(F.t);
    const [a1, b1] = bodyOf(t);
    const strokes = (T, a, b) => (b > a ? boxes(T, a, b).map((x) => alongLine(T, x, this.tool)) : []);
    F.strokes = on ? strokes(F.t, F.word[0], Math.max(F.word[1], b0)) : strokes(F.t, Math.min(F.word[0], a0), F.word[1]);
    F.also = { page, strokes: on ? strokes(t, Math.min(a1, w[0]), w[1]) : strokes(t, w[0], Math.max(b1, w[1])) };
    this.ink.setOver({ page: F.page, strokes: F.strokes });
    this.ink.setOver(F.also.strokes.length ? { ...F.also } : null, 'beside');
    this.app.invalidate();
  }

  /** Lifted: the strokes stay. */
  followEnd(keep = true) {
    const F = this.follow;
    this.follow = null;
    this.ink.setOver(null);
    this.ink.setOver(null, 'beside');
    if (F && keep) this.ink.addStrokes(F.page, F.strokes, F.also);
  }
}
