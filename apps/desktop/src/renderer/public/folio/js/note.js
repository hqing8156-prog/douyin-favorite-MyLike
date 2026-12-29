// Notes from the keyboard, in handwriting: with the pen or the pencil in hand, a tap on the paper sets a caret there, and what
// you type is written as you type it, in that pen's ink. No box, nothing to drag: the lines are as long as there is empty
// paper. What is written are strokes like any others (hand.js); the first of them remembers the words, so that a tap on them
// with the pen lets you write on.

import { clamp } from './anim.js';
import { LEAD, longest, pressures, write } from './hand.js';
import { TOOL_KIND, inkSettings, makeStroke, pointFactors } from './ink.js';

const UNIT = 0.00098; // of a page's height: a tenth of a small letter's (they are about 2 mm high)
const field = () => document.getElementById('note-in');
const round = (x) => +x.toFixed(5);

export class Notes {
  /** The tool in hand writes with the keyboard too. (Not once the Pencil is there: whoever has that writes by hand.) */
  get writes() {
    const kind = TOOL_KIND[this.tool];
    return !this.app.penSeen && (kind === 'pen' || kind === 'pencil');
  }

  /** A tap at (u, v) of a page: a caret there; or in the note that stands there. */
  openNote({ page, u, v }) {
    this.endNote();
    const { aspect } = this.ink;
    const old = this.ink.noteAt(page, u, v);
    let n;
    if (old) {
      const { txt, pts } = old[0];
      n = { page, x: pts[0] - txt.x, y: pts[1] - txt.y, wide: txt.wide, unit: txt.unit, was: old, as: old[0] };
      field().value = txt.t;
      this.ink.lift(page, old);
    } else {
      n = { page, y: v, was: [], as: makeStroke(this.tool), ...this.roomAt(page, u) };
      n.y += 4 * n.unit;
      field().value = '';
    }
    n.aspect = aspect;
    this.note = n;
    const f = field();
    f.hidden = document.getElementById('caret').hidden = false;
    document.getElementById('caret').style.background = `rgb(${n.as.c.join(',')})`;
    this.layNote();
    f.focus({ preventScroll: true });
    f.setSelectionRange(f.value.length, f.value.length);
    this.app.ui.writing();
  }

  /** How long the lines can be that begin at u: as far as the paper is empty, beside the text or as wide as it. */
  roomAt(page, u) {
    const t = this.text && this.text.words(page);
    const at = (list, k) => list.sort((a, b) => a - b)[Math.floor(k * (list.length - 1))];
    const lines = (t && t.lines) || [];
    const l = lines.length > 3 ? at(lines.map((q) => q.x0), 0.1) : 0.12;
    const r = lines.length > 3 ? at(lines.map((q) => q.x1), 0.9) : 0.9;
    let from = 0.02;
    let to = 0.992;
    if (u > r - 0.01) from = r + 0.01;
    else if (u < l + 0.005) to = l - 0.012;
    else to = Math.max(r, u + 0.1);
    // (a tap close to where the paper ends: the line begins further in)
    const x = clamp(u, from, Math.max(from, to - Math.min(0.11, to - from)));
    const u1 = UNIT / this.ink.aspect;
    const unit = UNIT * clamp((to - x) / u1 / 100, 0.84, 1);
    return { x, wide: ((to - x) * this.ink.aspect) / unit, unit };
  }

  /** What stands in the field, as strokes on the page. */
  layNote() {
    const n = this.note;
    const { aspect } = n;
    const text = field().value;
    // (a word a little longer than the line: all of it is written smaller, though not so small that the pen would fill it)
    const small = clamp(n.wide / longest(text), 0.86, 1);
    const unit = n.unit * small;
    const w = write(text, n.wide / small);
    // (at the foot of a page it grows upward)
    const foot = 0.988 - ((w.lines - 1) * LEAD + 8) * unit;
    n.top = Math.max(0.02, Math.min(n.y, foot));
    n.at = w.at;
    n.now = unit;
    const { w: thick, tool, ...as } = n.as;
    const sens = inkSettings.get(tool).pressure;
    n.strokes = w.ways.map((P) => {
      const f = pressures(P).map((p) => pointFactors(tool, p, sens));
      const s = { tool, c: as.c, a: as.a, w: thick, tip: 'round', pts: P.flatMap(([x, y]) => [round(n.x + (x * unit) / aspect), round(n.top - y * unit)]), wf: f.map((q) => +q.wf.toFixed(2)) };
      if (as.g) s.g = as.g;
      if (f[0].gf != null) s.gf = f.map((q) => +q.gf.toFixed(2));
      return s;
    });
    this.ink.setOver(n.strokes.length ? { page: n.page, strokes: n.strokes } : null);
    this.placeCaret();
    this.app.invalidate();
  }

  placeCaret() {
    const n = this.note;
    if (!n) return;
    const f = field();
    const unit = n.now;
    const [x, line] = n.at[Math.min(f.selectionStart ?? 0, n.at.length - 1)] || [0, 0];
    const u = n.x + ((x + 0.6) * unit) / n.aspect;
    const v = n.top + line * LEAD * unit;
    const a = this.pagePx(n.page, u + (16 * 0.17 * unit) / n.aspect, v - 16 * unit);
    const b = this.pagePx(n.page, u - (4 * 0.17 * unit) / n.aspect, v + 4 * unit);
    const c = document.getElementById('caret');
    if (!a || !b) return;
    const h = Math.hypot(b[0] - a[0], b[1] - a[1]);
    for (const el of [c, f]) {
      el.style.left = `${a[0]}px`;
      el.style.top = `${a[1]}px`;
    }
    c.style.height = `${h}px`;
    c.style.transform = `rotate(${Math.atan2(a[0] - b[0], b[1] - a[1])}rad)`;
    // (it doesn't blink while you type)
    c.style.animation = 'none';
    c.offsetWidth;
    c.style.animation = '';
  }

  /** Done: it is ink now. One thing to undo, however long it was. True if there was anything to it. */
  endNote() {
    const n = this.note;
    if (!n) return false;
    this.note = null;
    const f = field();
    const text = f.value.replace(/\s+$/, '');
    f.hidden = document.getElementById('caret').hidden = true;
    f.blur();
    this.ink.setOver(null);
    const id = Date.now().toString(36);
    const [first] = n.strokes;
    if (text && first) {
      for (const s of n.strokes) s.n = id;
      first.txt = { t: text, x: round(first.pts[0] - n.x), y: round(first.pts[1] - n.top), wide: Math.round(n.wide), unit: +n.unit.toPrecision(4) };
    }
    const same = n.was.length && n.was[0].txt.t === text;
    this.ink.lay(n.page, n.was, same ? n.was : text ? n.strokes : []);
    this.updateBar();
    this.app.invalidate();
    return !!text;
  }

  initNotes() {
    const f = field();
    // (after a finger's tap a browser says “mouse down” there as well, which would take the keyboard away again)
    this.app.canvas.addEventListener('mousedown', (e) => this.note && e.preventDefault());
    f.addEventListener('input', () => this.note && this.layNote());
    f.addEventListener('blur', () => {
      if (this.endNote()) this.noteDone = performance.now();
    });
    f.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') this.endNote();
    });
    document.addEventListener('selectionchange', () => this.note && document.activeElement === f && this.placeCaret());
  }
}
