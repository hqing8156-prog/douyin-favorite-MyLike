// Chinese in columns, from right to left. Three ways it was done: a print from wooden blocks of the Song (a rule between the
// columns, the sheet's folded middle with its fishtail at the outer edge, remarks in two small rows, red dots by a reader); a
// sutra written in gold on blue; a book in lead type of the 1930s.
//
// Such a book is read from what is the back of ours. Its pages stand in the PDF in the order in which they lie in a bound
// volume, the first one last, so every page has its right place opposite the right one; the app begins at the end (`rtl`).

import { isHan, LNUM } from './faces.js';
import { Pdf } from './pdf.js';

const MM = 72 / 25.4;
const DIGITS = '〇一二三四五六七八九';
/** 128 → 一百二十八 */
export function count(n) {
  if (n >= 1000) return String(n).replace(/\d/g, (d) => DIGITS[+d]);
  const [h, t, o] = [Math.floor(n / 100), Math.floor(n / 10) % 10, n % 10];
  return ((h ? DIGITS[h] + '百' : '') + (t ? (t === 1 && !h ? '' : DIGITS[t]) + '十' : h && o ? '〇' : '') + (o ? DIGITS[o] : '')) || '〇';
}

const RED = [0.72, 0.16, 0.12];
const BLACK = [0.1, 0.09, 0.08];
const BLUE = [0.13, 0.17, 0.32];
const FORMS = {
  song: { page: [164, 234], frame: [122, 178], at: [21, 34], cols: 10, rows: 20, size: 0.93, rules: 0.35, box: [1.7, 0.45], fold: 7, dots: true, ink: BLACK, sink: 2 },
  sutra: { page: [132, 240], frame: [114, 186], at: [9, 25], cols: 6, rows: 17, size: 0.86, rules: 0.4, lines: [0.5, 1.1], ink: [0.87, 0.7, 0.36], sink: 2, skin: 'indigo', none: true },
  shanghai: { page: [130, 190], frame: [100, 144], at: [13, 22], cols: 13, rows: 36, size: 0.985, box: [0.5], stops: true, ink: BLACK, indent: 2, side: true, sink: 4, big: 1.5, front: true },
};
const PAUSE = /[，、；：,;:]/;
const STOP = /[。．？！?!.]/;
const MARK = /[，、；：。．？！,;:?!.“”‘’「」『』《》〈〉（）()〔〕【】…—·\-–]/;
const NOT_FIRST = /[，。、；：？！）」』】》〉〕”’…—·]/;
const NOT_LAST = /[（「『【《〈〔“‘]/;
const UPRIGHT = { '“': '「', '”': '」', '‘': '『', '’': '』', ',': '，', '.': '。', ';': '；', ':': '：', '?': '？', '!': '！', '(': '（', ')': '）' };

export class Columns {
  constructor(story, look, type) {
    this.story = story;
    this.type = type;
    const f = (this.f = { ...FORMS[look.columnar] });
    this.look = look;
    const k = look.k.size;
    f.cols = Math.max(4, Math.round(f.cols / (k * (look.k.lead > 1 ? 1 + (look.k.lead - 1) * 0.6 : look.k.lead))));
    f.rows = Math.max(8, Math.round(f.rows / k));
    if (look.k.wide < 1) f.frame = [f.frame[0] * 0.93, f.frame[1] * 0.95];
    // “easier to read”: the stops stand in the columns, as they do now
    if (look.easy) (f.dots = f.none = false), (f.stops = true);
    this.W = f.page[0] * MM;
    this.H = f.page[1] * MM;
    this.fw = f.frame[0] * MM;
    this.fh = f.frame[1] * MM;
    this.cw = (this.fw - (f.fold || 0) * MM) / f.cols; // a column
    this.ch = this.fh / f.rows; // a sign's place in it
    this.S = Math.min(this.ch * f.size, this.cw * 0.86);
  }

  chance() {
    this.seed = (Math.imul((this.seed || 7) ^ 0x9e3779b9, 0x85ebca6b) + 0x6d2b79f5) | 0;
    const t = Math.imul(this.seed ^ (this.seed >>> 15), this.seed | 1);
    return ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1;
  }

  /** What a piece of text takes in a column: [{ c, at }] signs, { stop }, { note: [signs] }, { word } lying on its side. */
  cells(runs, notes = true, from = 0) {
    const { f, story } = this;
    const out = [];
    let at = from;
    let small = null;
    for (const r of runs) {
      if (r.n) {
        if (!notes) continue;
        const t = (story.notes.get(r.n) || []).flatMap((b) => b.runs || []).map((x) => x.t || '').join('');
        out.push({ note: this.cells([{ t }], false).filter((x) => x.c), at, far: 1 });
        continue;
      }
      if (!r.t) continue;
      if (r.im) {
        const im = story.images.get(r.im);
        if (im) (small || out).push({ im, at });
        at += r.t.length;
        continue;
      }
      if (r.sec) {
        at += r.t.length;
        continue;
      }
      for (const m of r.t.matchAll(/[A-Za-z\u00c0-\u024f\u0370-\u03ff\u1f00-\u1fff][A-Za-z\u00c0-\u024f\u0370-\u03ff\u1f00-\u1fff'’.-]*(?: (?=[A-Za-z\u00c0-\u024f]))?|\d+|[\s\S]/gu)) {
        const t = m[0];
        const here = at + m.index;
        const to = small || out;
        if (/^\s$/.test(t)) continue;
        if (/^\d+$/.test(t)) {
          // (copied and searched, the number is as it was)
          [...(t.length === 4 || t.length > 7 ? t.replace(/\d/g, (d) => DIGITS[+d]) : count(+t))].forEach((c, k) => to.push({ c, at: here, says: k ? '' : t }));
          continue;
        }
        if (t.length > 1 || /[A-Za-z\u00c0-\u024f\u0370-\u03ff\u1f00-\u1fff]/.test(t)) {
          to.push({ word: t.trim(), at: here });
          continue;
        }
        if (!f.stops) {
          // remarks in brackets become small rows; a reader set a ring where a sentence ends, a dot where one breathes
          if (/[（(]/.test(t) && !small && notes) {
            small = [];
            continue;
          }
          if (/[）)]/.test(t) && small) {
            out.push({ note: small, at: here });
            small = null;
            continue;
          }
          const last = to[to.length - 1];
          if (STOP.test(t) && last && f.dots) last.stop = 2;
          else if (PAUSE.test(t) && last && f.dots) last.stop = 1;
          if (MARK.test(t)) continue;
        }
        to.push({ c: UPRIGHT[t] || t, at: here });
      }
      at += r.t.length;
    }
    if (small) out.push({ note: small, at });
    return out;
  }

  /** Everything into columns: [{ rows: [{ …cell, y }], i, at }], a sign's place its unit. */
  columns() {
    const { f, story } = this;
    const cols = [];
    let col = null;
    const next = (i, y = 0, more) => cols.push((col = { put: [], i, at: 0, y, top: y, ...more }));
    const lay = (cells, i, first, rest, big = 1) => {
      next(i, first, { big });
      const room = f.rows / big;
      cells.forEach((c, n) => {
        const h = c.im ? Math.max(1, Math.ceil((Math.min(1.7, c.im.h * 0.045) * this.S * c.im.w) / c.im.h / this.ch)) : c.word ? Math.max(1, Math.ceil((this.type.width(c.word, 0) * this.S * 0.92) / this.ch)) : 1;
        if (c.gap) {
          col.y += 1;
          return;
        }
        if (c.note) {
          // two rows of small signs beside each other, as far down as it takes
          const p = 0.62;
          let q = 0;
          while (q < c.note.length) {
            let free = Math.floor((room - col.y) / p + 0.01);
            if (free < 1) {
              next(i, rest, { big });
              col.at = c.at;
              free = Math.floor((room - col.y) / p);
            }
            const part = c.note.slice(q, q + free * 2);
            const half = Math.ceil(part.length / 2);
            part.forEach((x, m) => col.put.push({ ...x, small: 1, side: m < half ? 1 : -1, y: col.y + (m < half ? m : m - half) * p + p / 2, at: c.far ? null : x.at }));
            col.y += Math.ceil(half * p - 0.02);
            q += part.length;
          }
          return;
        }
        if (f.stops && c.c && NOT_FIRST.test(c.c) && col.y + 1 > room + 0.01 && col.y < room + 1.1) {
          // (a stop that would head the next column is let in at the foot of this one, in half a place)
          const last = col.put[col.put.length - 1];
          if (last && !last.small) last.y -= 0.18;
          col.put.push({ ...c, y: col.y - 0.02 + (last && MARK.test(last.c || '') ? 0.2 : 0) });
          col.y += 0.01;
          return;
        }
        if (col.y + h > room + 0.01 || (f.stops && c.c && NOT_LAST.test(c.c) && col.y + 2 > room + 0.01 && n < cells.length - 1)) {
          next(i, rest, { big });
          col.at = c.at;
        }
        if (!col.put.length) col.at = c.at;
        col.put.push({ ...c, y: col.y + h / 2, h });
        col.y += h;
      });
    };
    const title = this.cells([{ t: story.title }]);
    if (!f.front) {
      lay(title, -1, 0, 0);
      cols[cols.length - 1].i = -1;
      if (story.author) {
        const a = this.cells([{ t: story.author }]);
        lay(a, -1, Math.max(1, f.rows - a.length - 2), 0);
      }
    }
    story.blocks.forEach((b, i) => {
      if (b.k === 'h') {
        if (b.open && !b.join && f.front && cols.length) next(i, 0, { fresh: 1, empty: 1 });
        const big = f.big && !b.join && b.open ? f.big : 1;
        if (big > 1) next(i, 0, { empty: 1 });
        const from = cols.length;
        lay(this.cells(b.runs), i, f.sink / big, f.sink / big, big);
        cols[from].head = b;
        if (big > 1) next(i, 0, { empty: 1 });
      } else if (b.k === 'p' && b.runs) {
        const cells = this.cells(b.runs);
        if (!cells.length) return;
        const q = b.cls === 'quote' || b.cls === 'verse' ? 2 : 0;
        const end = b.align === 'right' ? Math.max(0, f.rows - cells.length - 2) : 0;
        lay(cells, i, end || q + (b.cls === 'verse' ? 0 : f.indent || 0), end || q);
      } else if (b.k === 'hr') next(i, 0, { empty: 1 });
      else if (b.k === 'table') {
        // a row to a column; what stands beside each other in it, one under the other
        next(i, 0, { empty: 1 });
        for (const row of b.rows) {
          const cells = [];
          for (const c of row) {
            const own = this.cells(c.runs || []).map((x) => ({ ...x, at: 0 }));
            if (own.length && cells.length) cells.push({ gap: 1, at: 0 });
            cells.push(...own);
          }
          if (cells.length) lay(cells, i, 1, 3);
        }
        next(i, 0, { empty: 1 });
      } else if (b.k === 'img') {
        const im = story.images.get(b.key);
        if (im) {
          const most = f.cols * this.cw;
          const w = Math.min(most, Math.max(im.w * 0.42 * (b.small ? 0.8 : 1), im.w > 380 ? 0.6 * most : 0), (this.fh * 0.96 * im.w) / im.h);
          next(i, 0, { im, w, h: (w * im.h) / im.w, wide: Math.min(f.cols, Math.ceil(w / this.cw + 0.3)) });
        }
        if (b.cap) lay(this.cells(b.cap.runs || b.cap), i, 2, 2);
        else if (b.alt && !im) lay(this.cells([{ t: b.alt }]), i, 2, 2);
      }
    });
    return cols;
  }

  make({ only = 0 } = {}) {
    const { f, story, W, H, S, cw, ch, fw, fh, type } = this;
    const cols = this.columns();
    // columns into pages
    const pages = [];
    let p = null;
    const fits = f.cols;
    for (const c of cols) {
      const w = c.wide || (c.big > 1 ? 2 : 1);
      if (!p || p.n + w > fits || (c.fresh && p.n)) pages.push((p = { cols: [], n: 0 }));
      if (c.fresh || (c.empty && !p.n)) continue;
      c.col = p.n;
      c.wide = w;
      p.cols.push(c);
      p.n += w;
    }
    const front = f.front && !only ? 2 : 0;
    for (let k = 0; k < front; k++) pages.unshift({ front: front - k, cols: [] });
    if (only) pages.length = Math.min(pages.length, only);
    while (pages.length % 2) pages.push({ cols: [], blank: 1 });
    const pdf = new Pdf({ w: W, h: H, title: story.title, author: story.author, lang: story.lang });
    const N = pages.length;
    const places = [];
    const spots = [];
    const contents = [];
    let chapter = '';
    const names = pages.map((q) => {
      for (const c of q.cols) if (c.head) {
        if (c.head.open || !chapter) chapter = c.head.runs.map((r) => r.t || '').join('');
        contents.push({ title: c.head.runs.map((r) => r.t || '').join(''), depth: c.head.depth || 0, n: pages.indexOf(q), i: c.i, inner: !c.head.open });
      }
      return chapter;
    });
    const say = (text, x, y, size, step = 1.08) => {
      // a few signs one under another, the middle of the column at x
      const gs = [];
      for (const ch0 of text) {
        const cp = ch0.codePointAt(0);
        const face = type.faceFor(cp, 0);
        const [f2, g] = face ? [face, face.map.get(cp)] : type.stand(cp);
        if (f2) gs.push([f2, g, ch0]);
      }
      gs.forEach(([face, g, t], n) => pdf.column(face, size, x, [face.vert.get(g) ?? g], [y + n * size * step], [t]));
      return gs.length * size * step;
    };
    // the last page of the text is the PDF's first
    for (let k = N - 1; k >= 0; k--) {
      const q = pages[k];
      // (k = 0 lies on the left, against the spine at its right)
      const left = k % 2 === 0;
      pdf.page();
      // (gold can only be written on something dark, wherever this PDF is looked at; js/paper.js knows this blue)
      if (f.skin === 'indigo') pdf.ink(BLUE), pdf.rect(0, 0, W, H);
      const line = f.ink;
      const outer = f.at[0] * MM; // paper at the outer edge
      const x0 = f.side || f.lines ? (W - fw) / 2 : left ? outer : W - outer - fw;
      const y0 = f.at[1] * MM;
      const fold = (f.fold || 0) * MM;
      const tx = x0 + (left ? fold : 0); // the text's left edge
      const spot = [];
      if (q.front) {
        if (q.front === 1) this.titlePage(pdf, x0, y0, say);
        places.push([-1, 0]);
        spots.push(spot);
        continue;
      }
      if (!q.blank || f.rules) this.frame(pdf, { x0, y0, tx, fold, left, line, k, name: names[k], say });
      pdf.ink(f.ink);
      pdf.textBegin();
      const red = [];
      for (const c of q.cols) {
        if (c.im) {
          const x = tx + (fw - fold) - (c.col + c.wide / 2) * cw - c.w / 2;
          pdf.textEnd();
          pdf.image(c.im, x, y0 + (fh - c.h) / 2, c.w, c.h);
          pdf.textBegin();
          spot.push([c.i, 0, x, x + c.w, y0]);
          continue;
        }
        const big = c.big || 1;
        const xc = tx + (fw - fold) - (c.col + (c.wide || 1) / 2) * cw;
        const rows = new Map();
        for (const it of c.put) {
          const y = y0 + it.y * ch * big;
          if (it.im) {
            // (a sign upright, a word on its side)
            const h = Math.min(1.7, it.im.h * 0.045) * S;
            const long = (h * it.im.w) / it.im.h;
            const k = Math.min(1, (0.94 * cw) / ((h * it.im.w) / it.im.h));
            pdf.textEnd();
            if (long > 1.3 * S) pdf.imageDown(it.im, xc - h / 2, y - long / 2, long, h);
            else pdf.image(it.im, xc - (k * long) / 2, y - (k * h) / 2, k * long, k * h);
            pdf.textBegin();
            continue;
          }
          if (it.word) {
            const sh = type.shape(it.word, LNUM);
            pdf.turned(S * 0.92, xc - 0.28 * S, y - (sh.w * S * 0.92) / 2, sh);
            continue;
          }
          const cp = it.c.codePointAt(0);
          let face = type.faceFor(cp, 0);
          let g0 = face && face.map.get(cp);
          if (!face) [face, g0] = type.stand(cp);
          if (!face) continue;
          const size = S * big * (it.small ? 0.56 : 1);
          const x = xc + (it.small ? it.side * 0.235 * cw : 0);
          const g = face.vert.get(g0) ?? g0;
          const key = face.name + '|' + size.toFixed(2) + '|' + x.toFixed(2);
          let r = rows.get(key);
          if (!r) rows.set(key, (r = { face, size, x, g: [], y: [], t: [] }));
          r.g.push(g);
          r.y.push(y - size / 2);
          r.t.push(it.says ?? it.c);
          if (it.stop) red.push([x + (it.small ? 0.3 : 0.5) * S, y + (it.small ? 0.26 : 0.42) * S, it.stop, it.small]);
        }
        for (const r of rows.values()) pdf.column(r.face, r.size, r.x, r.g, r.y, r.t);
        // where its words went: the column, and from each remark on, the row it stands in and what goes on after it
        let was = null;
        for (const it of c.put) {
          const row = it.small ? it.side : 0;
          if (it.at != null && (was === null || row !== was)) {
            const x = xc + row * 0.235 * cw;
            const half = row ? 0.235 * cw : cw / 2;
            spot.push([c.i, it.at, x - half, x + half, y0 + (it.y - (it.small ? 0.31 : (it.h || 1) / 2)) * ch * big]);
          }
          was = it.at == null ? null : row;
        }
      }
      pdf.textEnd();
      if (red.length) this.dots(pdf, red);
      places.push(q.cols.length ? [q.cols[0].i, q.cols[0].at] : [story.blocks.length, 0]);
      spots.push(spot);
    }
    for (const c of contents) c.page = N - 1 - c.n;
    pdf.outline = contents.filter((c) => c.depth < 3).slice(0, 2000).map((c) => ({ title: c.title.slice(0, 200), page: c.page, depth: c.depth }));
    let d = -1;
    for (const o of pdf.outline) d = o.depth = Math.min(o.depth, d + 1);
    for (let k = 0; k < N; k++) pdf.labels.push({ from: k, style: 'D', start: Math.max(1, N - k - front) });
    return { pdf, places, spots, contents, front, pages: N, rtl: true };
  }

  dots(pdf, red) {
    const { S } = this;
    pdf.ink(RED);
    const K = 0.5523;
    for (const [x, y, kind, small] of red) {
      const r = (kind === 2 ? 0.095 : 0.05) * S * (small ? 0.62 : 1) * (1 + 0.12 * this.chance());
      const round = [['M', x + r, y], ['C', x + r, y + K * r, x + K * r, y + r, x, y + r], ['C', x - K * r, y + r, x - r, y + K * r, x - r, y], ['C', x - r, y - K * r, x - K * r, y - r, x, y - r], ['C', x + K * r, y - r, x + r, y - K * r, x + r, y], ['Z']];
      if (kind === 1) pdf.shape(round);
      else {
        const pts = [];
        for (let a = 0; a <= 12; a++) pts.push([x + r * Math.cos((a * Math.PI) / 6), y + r * Math.sin((a * Math.PI) / 6)]);
        pdf.line(pts, 0.032 * S);
      }
    }
  }

  /** Rules, the folded middle, what stands beside the text. */
  frame(pdf, { x0, y0, tx, fold, left, line, k, name, say }) {
    const { f, fw, fh, cw, S, story } = this;
    const pad = f.box ? (f.box.length > 1 ? 1.6 : 1.2) * MM : 0;
    // (cut in wood, no line is quite straight)
    const w = () => (f.fold ? this.chance() * 0.5 : 0);
    const rule = (xa, ya, xb, yb, t) => pdf.line([[xa + w(), ya + w()], [(xa + xb) / 2 + w(), (ya + yb) / 2 + w()], [xb + w(), yb + w()]], t * (1 + (f.fold ? 0.15 * this.chance() : 0)));
    pdf.ink(line);
    const [a, b, c, d] = [x0 - pad, y0 - pad, x0 + fw + pad, y0 + fh + pad];
    if (f.box) {
      const g = 1 * MM;
      f.box.forEach((t, n) => {
        const o = n ? g : 0;
        rule(a + (left && fold ? 0 : o), b + o, c - (!left && fold ? 0 : o), b + o, t);
        rule(a + (left && fold ? 0 : o), d - o, c - (!left && fold ? 0 : o), d - o, t);
        // (no line where the sheet is folded)
        if (!(left && fold)) rule(a + o, b + o, a + o, d - o, t);
        if (!(!left && fold)) rule(c - o, b + o, c - o, d - o, t);
      });
    }
    if (f.lines) for (const y of [y0 - 3.4 * MM, y0 + fh + 3.4 * MM]) f.lines.forEach((t, n) => pdf.line([[0, y + (n ? (y < y0 ? 1 : -1) * 1.5 * MM : 0)], [this.W, y + (n ? (y < y0 ? 1 : -1) * 1.5 * MM : 0)]], t));
    const top = f.box ? b + (f.box.length > 1 ? 1 * MM : 0) : y0 - 1.9 * MM;
    const low = f.box ? d - (f.box.length > 1 ? 1 * MM : 0) : y0 + fh + 1.9 * MM;
    if (f.rules) for (let n = fold ? 0 : 1; n <= f.cols - (fold ? 0 : 1); n++) {
      const x = tx + n * cw;
      if (fold && n === (left ? f.cols : 0)) continue;
      rule(x, top, x, low, f.rules);
    }
    if (fold) {
      // half of the sheet's middle: a fishtail, the title, the leaf's number, another fishtail
      const m = left ? x0 : x0 + fw; // the fold
      const e = left ? 1 : -1;
      const r = fold * 0.98;
      const tail = (y, up) => pdf.shape([['M', m, y], ['L', m + e * r, y], ['L', m + e * r, y + up * 5.4 * MM], ['L', m, y + up * 3 * MM], ['Z']]);
      tail(b + 0.23 * fh, 1);
      tail(d - 0.2 * fh, -1);
      pdf.rect(Math.min(m, m + e * 0.9 * MM), b, 0.9 * MM, 0.16 * fh);
      pdf.rect(Math.min(m, m + e * 0.9 * MM), d - 0.1 * fh, 0.9 * MM, 0.1 * fh);
      pdf.textBegin();
      const s = fold * 0.62;
      say([...story.title].slice(0, 8).join(''), m + e * fold * 0.52, b + 0.23 * fh + 8 * MM, s);
      say(count((k >> 1) + 1), m + e * fold * 0.52, d - 0.2 * fh + 3 * MM, s);
      pdf.textEnd();
    }
    if (f.side) {
      pdf.textBegin();
      const s = S * 0.86;
      const x = left ? x0 - pad - 1.1 * s : x0 + fw + pad + 1.1 * s;
      say([...(left ? name || story.title : story.title)].slice(0, 16).join(''), x, y0 + S, s, 1.12);
      const n = count(k - 1);
      say(n, x, y0 + fh - n.length * s * 1.12, s, 1.12);
      pdf.textEnd();
    }
  }

  titlePage(pdf, x0, y0, say) {
    const { fw, fh, S, story, f } = this;
    pdf.ink(f.ink);
    const [a, b, c, d] = [x0 + 0.08 * fw, y0, x0 + 0.92 * fw, y0 + fh];
    for (const [o, t] of [[0, 1.4], [1.1 * MM, 0.4]]) pdf.line([[a + o, b + o], [c - o, b + o], [c - o, d - o], [a + o, d - o], [a + o, b + o]], t);
    const [l, r] = [a + (c - a) * 0.3, a + (c - a) * 0.7];
    for (const x of [l, r]) pdf.line([[x, b + 1.1 * MM], [x, d - 1.1 * MM]], 0.4);
    pdf.textBegin();
    const t = [...story.title].filter((q) => isHan(q.codePointAt(0)) && !MARK.test(q)).slice(0, 14);
    const size = Math.min((r - l) * 0.66, (fh * 0.8) / Math.max(1, t.length) / 1.12);
    say(t.join(''), (l + r) / 2, b + (fh - t.length * size * 1.12) / 2, size, 1.12);
    if (story.author) say(story.author.replace(/\s+/g, ''), (r + c) / 2, b + 0.1 * fh, S * 1.7, 1.2);
    pdf.textEnd();
  }
}
