// The compositor: a book's text (txt.js, epub.js) and how it is to look (styles.js) become pages.
//
// A page is a grid of lines, all the same height, so that lines stand level across the opening and back each other on the
// two sides of a leaf. Whatever is between them (headings, breaks, pictures) takes whole lines. Pages come out full: where
// one would end in a paragraph's first line, or begin with its last, a paragraph on it is set a line longer or shorter, as
// a compositor would, and only if none can be the page stays a line short. Notes stand at the foot, in smaller type, and
// go on over the page if they are long.

import { I, B, SC, UP, SUP, LNUM, WIDE, DISP, INIT, ANTIQUA, isHan } from './faces.js';
import { grounds, frame } from './grounds.js';
import { nice } from './txt.js';
import { greekHead, greekNames } from './greeknames.js';
import { longS, typed, unquoted, greekNumber, calmed, letterNumber, lowQuotes } from './letters.js';
import { breakLines, fill, FORCED, NEVER } from './lines.js';
import { Pdf } from './pdf.js';
import { RTL, goesRight, leftward } from './rtl.js';
import { bar, ornament, rule } from './ornaments.js';

const MM = 72 / 25.4;
const HAN = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]|[\ud840-\ud888][\udc00-\udfff]/;
// what may not begin a line of Chinese, and what may not end one
const NOT_FIRST = /[，。、；：？！）」』】》〉〕”’…—～·%,.;:?!)\]}々ー]/;
const NOT_LAST = /[（「『【《〈〔“‘(\[{]/;
const isGreek = (s) => /[\u0370-\u03ff\u1f00-\u1fff]/.test(s);
const END = /[.?!…][)\]’”"'»«“]*$/;
const SHORT = /^(?:[(\[„“‘"»«]*)(?:\p{L}|[IVXLCDM]+|Mr|Mrs|Dr|St|Prof|Rev|Hon|Capt|Col|Gen|Messrs|No|Nos|vol|vols|p|pp|ch|chap|cf|Cf|e\.g|i\.e|viz|ed|sc|sq|seq|al|fr|frag|Fr|Bd|Nr|Hr|Hrn|bzw|usw|vgl|Vgl|z\.B|d\.h|u\.a|S|Abs|Kap|Anm|M|Mme|Mlle|MM)\.$/u;

const plainOf = (runs) => runs.map((r) => (r.n ? '' : r.t)).join('').replace(/\s+/g, ' ').trim();
export { plainOf };

/** Numbers as a book counts its front matter. */
export function roman(n, big = false) {
  let s = '';
  for (const [v, t] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']])
    while (n >= v) {
      s += t;
      n -= v;
    }
  return big ? s.toUpperCase() : s;
}

const NUMBER = /^[\s§]*(?:[ivxlcdm]+|\d+)\s*[.)]?\s*$/i;

const SIGLUM = /^[\p{L}\p{M}’']{1,5}\.?(?: [\p{L}ʹ]{1,4}\.?)?$/u; // ΣΩ., ΙΩΝ, ΧΟ. αʹ
const NAME = 0.82; // how large the names of those who speak are

export class Book {
  /** story, look (an edition with the reader's own changes), type: Case, hyphens: (lang) => Hyphens|null */
  constructor(story, look, type, hyphens) {
    this.fixed = new Map(); // (notes whose number is the same everywhere)
    story = dashed(story);
    this.story = { ...story, blocks: this.arrange(story, look) };
    this.look = look;
    this.type = type;
    type.noCaps = !!look.noCaps;
    this.hyphens = hyphens;
    this.tongue = (story.lang || 'en').split('-')[0];
    // read from the right: the whole book is set as if it were not, and printed the other way round (pdf.js, `turnRound`)
    this.fromRight = /^(?:he|ar|fa|ur|yi)$/.test(this.tongue);
    type.fromRight = this.fromRight;
    // (its letters have no capitals, and hang together: nothing to make large, or small, at a chapter's beginning)
    if (this.fromRight) this.look = look = { ...look, initial: 0, leadCaps: false };
    const S = (this.S = look.size);
    this.L = S * look.lead;
    this.W = look.page[0] * MM;
    this.H = look.page[1] * MM;
    this.F = look.measure * MM; // the type's width; M: a column's
    this.cols = look.columns || 1;
    this.gutter = (look.gutter || 6) * MM;
    this.M = (this.F - this.gutter * (this.cols - 1)) / this.cols;
    this.N = Math.max(8, Math.floor((look.depth * MM) / this.L + 0.02)); // lines on a page
    const free = this.W - this.F;
    this.inner = free * look.inner;
    this.outer = free - this.inner;
    const headH = 2.05 * 12; // (the running head and the space under it)
    this.top = look.top * MM + (look.head === 'none' ? 0 : headH);
    this.headY = look.top * MM + 7;
    this.nS = S * look.noteSize;
    this.nL = this.nS * (look.noteLead || 1.2);
    this.noteM = this.M;
    this.rows = new Map(); // block → its rows as they are set now
    this.alt = new Map(); // block → a line more or fewer
    this.memo = new Map();
  }

  /** The blocks as they stand in this book: its title first, if it has no title page; the notes after their chapter, if not below. */
  arrange(story, look) {
    const out = [];
    // A note called a second time stands at the foot of that page too: a short one whole, of a long one its first words.
    const met = new Set();
    this.words = story.notes; // (the notes as this book has them)
    const again = (runs) => {
      if (!runs || !runs.some((r) => r.n)) return runs;
      return runs.map((r) => {
        if (!r.n || !story.notes.has(r.n)) return r;
        if (!met.has(r.n)) {
          met.add(r.n);
          return r;
        }
        if (this.words === story.notes) this.words = new Map(story.notes);
        const id = r.n + '·' + (this.words.size + 1);
        const was = story.notes.get(r.n);
        const t = was.map((b) => plainOf(b.runs)).join(' ');
        this.words.set(id, t.length < 420 ? was.map((b) => ({ ...b, runs: b.runs.filter((x) => !x.n) })) : [{ k: 'p', runs: [{ t: t.slice(0, 90).replace(/\s+\S*$/, '') + ' …', s: 0 }] }]);
        return { ...r, n: id };
      });
    };
    const all = story.blocks.map((b) => {
      if (![b.runs, b.cap].some((q) => q && q.some((r) => r.n)) && !b.rows) return b;
      return { ...b, runs: again(b.runs), ...(b.cap && { cap: again(b.cap) }), ...(b.rows && { rows: b.rows.map((r) => r.map((c) => ({ ...c, runs: again(c.runs) }))) }) };
    });
    if (look.front === 'none') out.push({ k: 'h', lvl: 0, lvl0: 1, depth: 0, open: true, top: 1, extra: 1, src: 0, runs: [{ t: story.title }] });
    let ids = [];
    const close = (src) => {
      if (!ids.length) return;
      const tongue = (story.lang || 'en').split('-')[0];
      const word = { de: 'Anmerkungen', it: 'Note', es: 'Notas', la: 'Adnotationes', grc: 'Σχόλια', el: 'Σημειώσεις', zh: '註' }[tongue] || 'Notes';
      out.push({ k: 'h', lvl: 1, depth: 1, extra: 1, src, runs: [{ t: word }] });
      for (const id of ids) {
        const n = this.fixed.get(id);
        const lead = this.mute(id) ? '' : look.numerals === 'greek' ? greekNumber(n) + ' ' : (look.numerals === 'letters' ? letterNumber(n) : n) + '. ';
        this.words.get(id).forEach((b, q) => out.push({ ...b, cls: b.cls === 'verse' ? 'verse' : 'small', flat: 1, extra: 1, src, noteOf: [id, q, q ? 0 : lead.length], runs: q || !lead ? b.runs.filter((x) => !x.n) : [{ t: lead, s: LNUM }, ...b.runs.filter((x) => !x.n)] }));
      }
      ids = [];
    };
    all.forEach((b, i) => {
      if (b.k === 'h' && b.open && !b.join) close(i - 1);
      out.push({ ...b, src: i });
      const called = [...(b.runs || []), ...(b.cap || []), ...(b.rows || []).flat().flatMap((c) => c.runs)];
      if (look.notes === 'end') for (let q = 0; q < called.length; q++) {
        const id = called[q].n;
        if (!id || this.fixed.has(id) || !this.words.has(id)) continue;
        ids.push(id);
        this.fixed.set(id, ids.length);
        called.push(...this.words.get(id).flatMap((x) => x.runs.filter((y) => y.n))); // (a note that calls another)
      }
    });
    close(all.length - 1);
    return out;
  }

  /** Letters that make no words in capitals: a SHOUTED heading in ordinary ones. */
  calm(t) {
    return this.look.lower && /\p{Lu}{3}/u.test(t) && !/\p{Ll}{2}/u.test(t) ? nice(t) : t;
  }

  /** A note's number as this book writes it. */
  numeral(n) {
    return this.look.numerals === 'greek' ? greekNumber(n) : this.look.numerals === 'letters' ? letterNumber(n) : String(n);
  }

  /** A letter's or a line's own small difference, where a hand wrote it: −1 … 1. */
  chance() {
    this.seed = (Math.imul((this.seed || 9) ^ 0x9e3779b9, 0x85ebca6b) + 0x6d2b79f5) | 0;
    const t = Math.imul(this.seed ^ (this.seed >>> 15), this.seed | 1);
    return ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1;
  }

  /** An edition of a Greek text names it in Greek: { title, author } (greeknames.js), or null. */
  get inGreek() {
    if (this.named === undefined) this.named = this.look.greekNames && (this.story.greek || 0) > 0.5 ? greekNames(this.story) : null;
    return this.named;
  }

  /** The text in the letters of its time. */
  dress(t, lang) {
    const { look } = this;
    if (look.typed) return typed(t);
    if (look.unquoted) t = unquoted(t, look.unquoted);
    if (look.noCaps) t = calmed(t);
    if (look.lowQuotes) t = lowQuotes(t);
    if (!look.longs) return t;
    const pat = this.hyphens(lang || this.story.lang);
    return longS(t, lang || this.story.lang, pat && ((w) => pat.points(w)));
  }

  /** Another page, with whatever is on it before a word is written. */
  page(pdf) {
    pdf.page();
    pdf.at.touch = [];
    const g = grounds[this.look.ground];
    if (g) g(pdf, this, pdf.pages.length - 1);
    pdf.ink(this.look.ink);
  }

  // ---------------------------------------------------------------- words into items
  /** The runs of a paragraph as items for the line breaker. size: em (points), used for nothing but notes' marks. */
  items(runs, { lead = 0, justify = true, hyph = true } = {}) {
    const { type, look } = this;
    const out = [];
    const sp = look.space;
    let at = 0;
    let spaceNext = false;
    let word = '';
    let sentence = false;
    const space = (big, roomy = false) => {
      if (!out.length || out[out.length - 1].s) return;
      // (only Greek was written without: Latin words keep their spaces)
      if (look.nospace && !roomy) return void out.push({ s: 1, w: 0, y: justify ? 0.05 : 0.02, z: 0, at, gap: 1 });
      const k = big ? look.stop : 1;
      out.push(justify ? { s: 1, w: sp * k, y: sp * 0.62 * k, z: sp * 0.3, at } : { s: 1, w: sp * k, y: 0.04, z: 0, at });
    };
    for (const run of runs) {
      if (run.n && this.mute(run.n)) {
        // (called by its line's number, not by a mark)
        if (out.length) out.push({ w: 0, note: run.n, mute: 1, at, hr: 0 });
        continue;
      }
      if (run.n) {
        const fixed = this.fixed.get(run.n);
        const w = type.width(this.numeral(fixed || 1), SUP | LNUM);
        if (out.length && out[out.length - 1].s) out.pop();
        out.push({ w: w + 0.03, note: run.n, at, hr: 0 });
        spaceNext = false;
        continue;
      }
      if (run.im) {
        // (a letter that was drawn: as large as those about it)
        const im = this.story.images.get(run.im);
        if (im) {
          if (spaceNext) space(false);
          const tall = Math.min(1.7, Math.max(0.7, im.h * 0.045), (0.9 * this.M * im.h) / (im.w * this.S));
          out.push({ w: (tall * im.w) / im.h, im, tall, at, hl: 0, hr: 0 });
          spaceNext = false;
          word = 'x';
        }
        at += run.t.length;
        continue;
      }
      if (run.gap) {
        // (the space after a speaker's name: always the same)
        out.push({ p: NEVER }, { s: 1, w: run.gap, y: 0.04, z: 0.04, at });
        spaceNext = false;
        word = '';
        continue;
      }
      if (run.br) {
        out.push({ s: 1, w: 0, y: 0, z: 0, f: 1, at }, { p: FORCED });
        word = '';
        continue;
      }
      // (where this stands in the edition it is quoted by: in the margin, beside the line; see margin())
      if (run.sec === 1 && run.s & SUP) {
        if (spaceNext && out.length && !out[out.length - 1].s) space(false), (spaceNext = false), (word = '');
        out.push({ w: 0, margin: run.t, at, hr: 0 });
        at += run.t.length;
        continue;
      }
      if (run.sec === 1 && run.t === '\u2009') {
        at += 1;
        continue;
      }
      const abroad = type.antiqua && !isGreek(run.t) && (run.s & ANTIQUA || (run.l && !/^(?:de|gmh|goh|nds)/.test(run.l)));
      const how = abroad ? ((run.s || 0) & ~(I | B)) | ANTIQUA : look.emph === 'wide' && run.s & (I | B) ? (run.s & ~(I | B)) | WIDE : run.s || 0;
      const parts = (run.sec && look.unquoted ? '\u2060'.repeat(run.t.length) : abroad ? run.t : this.dress(run.t, run.l)).split(/([ \t\n\r]+)/);
      for (const part of parts) {
        if (!part) continue;
        if (/^[ \t\n\r]+$/.test(part)) {
          spaceNext = true;
          at += part.length;
          continue;
        }
        if (spaceNext && type.han && HAN.test(part[0]) && HAN.test(word.slice(-1))) spaceNext = false; // (a line of Chinese cut by a typist)
        if (spaceNext) {
          sentence = END.test(word) && !SHORT.test(word) && /^[„“‘"'»«(\[—–]*[\p{Lu}\p{Lt}\d]/u.test(part);
          if (isGreek(word)) sentence = /[.;]$/.test(word);
          if (/^[–—]$/.test(part) && out.length && !out[out.length - 1].s) out.push({ p: NEVER }); // (no line begins with a dash)
          space(sentence, look.nospace && !isGreek(word) && !isGreek(part) && /[\p{L}\p{N}]/u.test(word + part));
          spaceNext = false;
          word = '';
        }
        word += part;
        this.word(out, part, how, run.l, at, hyph);
        if (!run.out) at += part.length;
      }
    }
    while (out.length && out[out.length - 1].s) out.pop();
    out.push({ p: NEVER }, { s: 1, w: 0, y: 0, z: 0, f: 1, at }, { p: FORCED });
    out.end = at;
    return out;
  }

  word(out, text, style, lang, at, hyph) {
    const { type, look } = this;
    if (type.han && HAN.test(text)) return this.signs(out, text, style, lang, at, hyph);
    // (; : ! ? stand a little off, as they were set)
    const off = look.thin && !(style & SUP) && text.match(/^(.*[\p{L}\p{N})’”»*])([;:!?]+[^\p{L}\p{N}]*)$/u);
    if (off && !isGreek(text)) {
      this.word(out, off[1], style, lang, at, hyph);
      out.push({ p: NEVER }, { w: look.thin, at: at + off[1].length, thin: 1 });
      this.word(out, off[2], style, lang, at + off[1].length, false);
      return;
    }
    // (an address, or anything else without an end: it may be cut after its own signs, or, if there are none, anywhere)
    if (text.length > 30 && !HAN.test(text) && (/[/._=&?%#@:-]\S*[/._=&?%#@:-]/.test(text) || !/[-–—]/.test(text)) && type.width(text, style) * this.S > 0.6 * this.M) {
      let from = 0;
      for (const m of text.matchAll(/[^/._=&?%#@:-]{1,14}[/._=&?%#@:-]{0,3}|[/._=&?%#@:-]{1,14}/g)) {
        if (from) out.push({ p: /[/._=&?%#@:-]$/.test(text.slice(0, m.index)) ? 80 : 900, w: 0 });
        out.push({ w: type.width(m[0], style), t: m[0], from: 0, to: m[0].length, style, at: at + m.index, hl: 0, hr: 0 });
        from = m.index + m[0].length;
      }
      return;
    }
    // pieces that may stand alone at the end of a line: after a dash or a hyphen of its own
    const bits = text.split(/(?<=[\p{L}\p{N}][-–—/]+)(?=[\p{L}\p{N}(„“‘"])|(?<=—)(?=\S)/u);
    let pos = 0;
    for (let b = 0; b < bits.length; b++) {
      const bit = bits[b];
      if (b) out.push({ p: 45, w: 0 });
      const cut = [];
      if (hyph && !(style & (SUP | UP))) {
        for (const m of bit.matchAll(/[\p{L}\p{M}’ſ]+/gu)) {
          const w = m[0];
          if (w.length < 5) continue;
          const pat = this.hyphens(isGreek(w) ? 'grc' : lang || this.story.lang);
          if (pat) for (const k of pat.points(w)) cut.push(m.index + k);
        }
        let k = -1;
        while ((k = bit.indexOf('\u00ad', k + 1)) >= 0) cut.push(k + 1);
      }
      let a = 0;
      let done = 0;
      cut.sort((x, y) => x - y);
      for (const c of [...cut, bit.length]) {
        if (c <= a) continue;
        const w = type.width(bit.slice(0, c), style);
        if (look.nospace && a) out.push({ s: 1, w: 0, y: 0.05, z: 0, at: at + pos + a });
        out.push({ w: w - done, t: bit, from: a, to: c, style, at: at + pos + a, hl: a ? 0 : this.hangL(bit, style), hr: c === bit.length ? this.hangR(bit, style) : 0 });
        if (c < bit.length && !look.nospace) {
          const h = look.noHyphen ? 0 : isGreek(bit) ? type.width('α-', style & ~UP) - type.width('α', style & ~UP) : type.width('-', style & ~UP);
          out.push({ p: look.hyphenCost, w: h, h: 1, hr: look.hang * 0.6 * h });
        }
        done = w;
        a = c;
      }
      pos += bit.length;
    }
  }

  /** Chinese: a line may end after any sign, but for some. */
  signs(out, text, style, lang, at, hyph) {
    const { type } = this;
    for (const m of text.matchAll(/[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]|[\ud840-\ud888][\udc00-\udfff]|[“”‘’…—·]+|[^\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\ud840-\ud888“”‘’…—·]+/gu)) {
      const t = m[0];
      const last = out[out.length - 1];
      const own = isHan(t.codePointAt(0)) || /[“”‘’…—·]/.test(t);
      if (last && !last.s && last.p === undefined) {
        if (NOT_FIRST.test(t[0]) || last.shut) out.push({ p: NEVER });
        else out.push(own && last.sign ? { s: 1, w: 0, y: 0.05, z: 0, at: at + m.index } : { s: 1, w: 0.2, y: 0.1, z: 0.06, at: at + m.index });
      }
      if (!own) {
        this.word(out, t, style, lang, at + m.index, hyph);
        continue;
      }
      const w = type.width(t, style);
      const half = w >= 0.9 ? 0.5 : 0;
      out.push({ w, t, from: 0, to: t.length, style, at: at + m.index, sign: 1, shut: NOT_LAST.test(t[0]), hl: /[（「『【《〈〔“‘]/.test(t[0]) ? half : 0, hr: /[，。、；：）」』】》〉〕”’]$/.test(t) ? half : 0 });
    }
  }

  hangL(t, style) {
    if (!this.look.hang) return 0;
    const c = t[0];
    return this.look.hang * (/[„“‘"'’”»«(]/.test(c) ? 0.6 * this.type.width(c, style) : /[TVWYA]/.test(c) ? 0.05 : 0);
  }
  hangR(t, style) {
    if (!this.look.hang) return 0;
    const c = t[t.length - 1];
    return this.look.hang * (/[.,·’'“”"»«-]/.test(c) ? 0.6 * this.type.width(c, style) : /[;:–—!?]/.test(c) ? 0.25 * this.type.width(c, style) : 0);
  }

  // ---------------------------------------------------------------- blocks into rows
  /** How a block is set: size, indents, how its lines end. */
  manner(b, i) {
    const { S, M, look } = this;
    const m = { size: S, left: 0, right: 0, first: look.indent * S, justify: look.justify, hyph: look.hyphens, center: false, end: false, hang: 0 };
    const prev = this.story.blocks[i - 1];
    if (!prev || prev.k !== 'p' || b.gap || (prev.cls || '') !== (b.cls || '')) if (!(look.indentAll && prev && prev.k !== 'h' && !b.lead) || b.lead) if (!look.indentFirst) m.first = 0;
    if (b.flat || look.apart) m.first = 0;
    if (b.cls === 'quote') {
      m.size = S * 0.92;
      m.left = m.right = look.indent * S;
      if (m.first) m.first = 0.9 * look.indent * S;
    } else if (b.cls === 'verse') {
      const sc = this.scene();
      m.size = sc.size;
      m.left = sc.left + (b.in || 0) * S * 1.1;
      // (only a line that has a number makes room for it)
      m.right = b.no ? sc.count : 0;
      m.first = 0;
      m.hang = 2 * S;
      m.justify = m.hyph = false;
      // (it goes on where the line before it left off, if there is room; else as far in as it can)
      const over = b.shift && this.story.blocks[i - 1];
      if (over && over.cls === 'verse') {
        const p = this.manner(over, i - 1);
        const end = p.left + this.type.width(plainOf(over.runs), 0) * p.size + 0.45 * S;
        const own = this.type.width(plainOf(b.runs), (b.runs[0] || {}).s & I) * m.size;
        m.left = Math.max(sc.left + 1.5 * S, Math.min(end, M - m.right - own - 0.1 * S));
      }
    } else if (b.cls === 'item') {
      m.left = (1.2 + 1.4 * (b.in || 0)) * S + look.indent * 0.4 * S;
      m.first = 0;
    } else if (b.cls === 'stage') {
      // (what is done stands under what is said, as far in)
      m.size = S * 0.94;
      m.left = this.scene().left;
      m.right = this.scene().count;
      m.first = 0;
      m.justify = m.hyph = false;
    } else if (b.cls === 'strophe') {
      m.size = S * 0.84;
      m.left = this.scene().left;
      m.first = 0;
      m.justify = m.hyph = false;
    } else if (b.cls === 'cast') {
      m.left = 2 * S;
      m.hang = 1.4 * S;
      m.first = 0;
      m.justify = m.hyph = false;
    } else if (b.play && this.scene().beside) {
      m.size = this.scene().size;
      m.left = this.scene().left;
      m.first = b.who ? 0 : m.first;
    } else if (b.play && this.story.play) {
      // a dialogue in prose: every speech a paragraph like any other, who speaks its first word (as Plato is printed)
      m.first = look.apart ? 0 : (look.indent || 1.3) * S;
    } else if (b.cls === 'small') m.size = S * 0.86;
    if (b.k === 'p' && b.runs) {
      const t = plainOf(b.runs);
      // (a paragraph of Hebrew or Arabic ends its lines at the left)
      if (this.fromRight) {
        // (one in Latin letters, in a book read from the right, ends its lines where those do)
        if (goesRight(t)) Object.assign(m, { end: true, justify: false, first: 0 });
      } else if (RTL.test(t) && (t.match(/[\u0590-\u08ff]/g) || []).length > 0.6 * (t.match(/\p{L}/gu) || []).length) Object.assign(m, { end: true, justify: false, hyph: false, first: 0 });
    }
    if (b.align === 'center') {
      m.center = true;
      m.justify = m.hyph = false;
      m.first = 0;
    } else if (b.align === 'right') {
      m.end = true;
      m.justify = m.hyph = false;
      m.first = 0;
      m.right = Math.max(m.right, look.indent * S);
    }
    return m;
  }

  /**
   * How verse and plays stand, decided once for the whole book: { left (where verse begins), size, count (the room its numbers
   * take at the right edge), beside (names in a column of their own) or above (names over what is said) }.
   */
  scene() {
    if (this.sc) return this.sc;
    const { S, M, look, type, story } = this;
    const size = S * (look.verse || 0.96);
    const all = story.blocks.filter((b) => b.cls === 'verse' && b.k === 'p' && !b.shift);
    const some = all.filter((_, i) => i % Math.ceil(all.length / 900) === 0);
    const w = some.map((b) => type.width(plainOf(b.runs), (b.runs[0] || {}).s & I) * size + (b.in || 0) * S * 1.1).sort((a, b) => a - b);
    const at = (q) => w[Math.min(w.length - 1, Math.floor(w.length * q))] || 0;
    const count = all.some((b) => b.no) ? type.width('0000', 0) * S * 0.8 + 0.5 * S : 0;
    if (story.play) {
      const names = new Map(); // how wide each name is → how often it stands there
      for (const b of story.blocks) {
        if (!b.who || b.who === '—' || b.first) continue;
        const n = b.sig || b.who;
        if (!names.has(n)) names.set(n, { w: 0, n: 0 });
        names.get(n).n++;
      }
      for (const [n, x] of names) x.w = ((l) => l.w * l.size)(this.whoLine(n));
      const every = [...names.values()].sort((a, b) => a.w - b.w);
      const verse = all.length > 0.3 * story.blocks.filter((b) => b.k === 'p').length;
      // The narrower their column, the more verses stand in one line, but the more names need a line of their own over what is
      // said: as wide as makes the fewest lines of both.
      let best = null;
      for (const x of [{ w: 0 }, ...every]) {
        const col = Math.max(1.6 * S, x.w) + 0.7 * S;
        if (col > 7.4 * S && best) break;
        const room = M - col;
        // (the tetrameters of a comedy are long: a little smaller, they stand in one line)
        const by = Math.min(1, Math.max(0.92, room / (at(0.97) || 1)));
        const over = (w.filter((q) => q * by > room).length / (w.length || 1)) * all.length;
        const out = every.filter((q) => q.w > col - 0.4 * S).reduce((n, q) => n + q.n, 0);
        const cost = over + 1.2 * out;
        if (!best || cost < best.cost) best = { cost, over, out, col, by };
      }
      const speeches = every.reduce((n, q) => n + q.n, 0);
      if (verse && best.over < 0.2 * all.length && best.out < 0.4 * speeches) return (this.sc = { beside: true, left: best.col, size: size * best.by, count });
      return (this.sc = { above: verse, left: verse ? Math.min(1.4 * S, Math.max(0, M - count - at(0.96))) : 0, size, count });
    }
    const most = Math.max(look.indent * S, 0.13 * M);
    // (nearly all of its lines would stand in one: a little smaller, they all do)
    const by = Math.min(1, Math.max(0.92, (M - count - 0.1 * S) / (at(0.985) || 1)));
    this.sc = { left: Math.min(most, Math.max(0, Math.min(most, count ? 0 : 0.9 * S, M - count - at(0.985) * by - 0.1 * S), M - count - at(0.985) * by - 0.3 * S)), size: size * by, count };
    return this.sc;
  }

  /** Who speaks, as a line of small capitals. */
  whoLine(who) {
    const { look } = this;
    const plain = look.lower || look.noSmall;
    // (Greek has no small capitals: ΣΩ. stands in capitals as large as the text's, a whole name in small ones)
    const greek = isGreek(who);
    const sign = greek && SIGLUM.test(who) && (/\.$/.test(who) || who.length < 4); // (ΧΟΡΟΣ is a name)
    const size = this.S * (plain ? 0.86 : sign ? 0.96 * (look.sigla || 0.9) : greek ? 0.68 : NAME);
    return this.tracked([{ t: look.typed !== undefined && look.noSmall ? who.toUpperCase() : who, s: plain ? 0 : greek ? UP : SC }], size, 1e6, plain || sign ? 0 : greek ? 0.05 : 0.03)[0] || { w: 0, words: [], size, gap: 0, track: 0 };
  }

  /** … and as the first word of what he says, with a broad space after it. (It is not part of the text: out.) */
  whoRuns(who) {
    const { look } = this;
    const plain = look.lower || look.noSmall;
    const t = /[.!?…:]$/.test(who) ? who : who + '.';
    return [{ t, s: plain ? 0 : isGreek(who) && SIGLUM.test(who) ? UP : SC, out: 1 }, { gap: plain || look.fixed ? look.space * 2 : 0.7, t: '', s: 0, out: 1 }];
  }

  /** A paragraph's lines: { a, b, items, m, dem }. */
  lines(i, loose = 0) {
    const key = i * 4 + loose + 1;
    if (this.memo.has(key)) return this.memo.get(key);
    const b = this.story.blocks[i];
    const m = this.manner(b, i);
    let runs = b.runs;
    let cap = null;
    const lead = !(this.story.play && (b.cls || b.play)) && (b.lead || (this.look.ekthesis && !b.cls && !b.align));
    const said = b.first || !b.sig ? b.who : b.sig;
    if (b.who && b.play && !this.scene().beside) runs = [...this.whoRuns(said), ...runs];
    if (lead) ({ runs, cap } = this.leadIn(runs, m));
    if (cap && cap.out) m.first = 0;
    const items = b.items0 && b.items0.of === this && !lead ? b.items0.v : this.items(runs, { justify: m.justify, hyph: m.hyph });
    if (!lead) b.items0 = { of: this, v: items };
    const all = (this.M - m.left - m.right) / m.size;
    const ind = m.first / m.size;
    const widthOf = (n) => all - (cap && !cap.out && n < cap.lines ? cap.w / m.size + (n ? 0 : 0) : n ? m.hang / m.size : ind);
    widthOf.steady = !cap && !m.hang && !ind;
    let ls;
    if (m.justify) {
      ls = breakLines(items, widthOf, { hyphen: this.look.hyphenCost, loose, last: Math.max(2.2, this.look.indent * 1.4), give: this.look.give });
      if (!ls) {
        this.memo.set(key, null);
        return null;
      }
    } else ls = loose ? null : m.center ? this.balanced(items, all) : fill(items, widthOf);
    const out = ls && { ls, items, m, cap, widthOf, dem: ls.dem || 0 };
    this.memo.set(key, out);
    return out;
  }

  /** Centred lines, none much shorter than the others. */
  balanced(items, all) {
    let ls = fill(items, () => all);
    const n = ls.length;
    if (n < 2) return ls;
    let lo = all * 0.4;
    let hi = all;
    for (let k = 0; k < 9; k++) {
      const mid = (lo + hi) / 2;
      const t = fill(items, () => mid);
      if (t.length <= n) {
        hi = mid;
        ls = t;
      } else lo = mid;
    }
    return ls;
  }

  /** How a chapter's first paragraph begins: a large initial, or its first words in small capitals. */
  leadIn(runs, m) {
    const { look, type, S, L } = this;
    // (a section's number before the first word makes way for the initial)
    const lead0 = runs.findIndex((r) => !r.n && !r.sec && r.t && r.t.trim());
    const first = runs[lead0];
    if (!first || first.s & ~I || lead0 > 2) return { runs, cap: null };
    const before = runs.slice(0, lead0);
    const hidden = before.map((r) => ({ ...r, t: '\u2060'.repeat((r.t || '').length) }));
    const full = first.t.replace(/^[\s\u2060\u2009]+/, '');
    const long = plainOf(runs).length;
    const word = full.match(/^([„“‘"'»«(\[]*)(\p{L})([\p{L}\p{M}’'-]*)/u);
    if (!word) return { runs, cap: null };
    const rest = runs.slice(runs.indexOf(first) + 1);
    let cap = null;
    let head = [];
    let after = full.slice(word[0].length);
    const caps = look.leadCaps && !isGreek(word[0]);
    if (look.ekthesis) {
      // (the first letter out in the margin, large, as scribes marked where something begins)
      const t = upperFirst(word[2]);
      const size = S * look.ekthesis;
      return { runs: [...hidden, { t: word[3], s: first.s || 0, l: first.l }, { ...first, t: after }, ...rest], cap: { t, on: /^\p{L}/u.test(word[3]), lines: 1, size, w: 0, out: (type.width(t, INIT) + 0.12) * size } };
    }
    if (look.initial > 1 && long > 180) {
      const n = look.initial;
      const big = initialOf(word[2], (c) => type.faceFor(c.codePointAt(0), INIT)?.has(c.codePointAt(0)));
      const face = type.faceFor(big.codePointAt(0), INIT) || type.r;
      const size = ((n - 1) * L + face.cap * S) / face.cap;
      const g = type.shape(big, INIT);
      const thinner = word[2] === 'L' || word[2] === 'A' ? 0.04 : 0.09;
      cap = { t: big, lines: n, size, w: g.w * size + thinner * S * n, at: word[1].length, on: /^\p{L}/u.test(full.slice(word[1].length + word[2].length)) };
      head = [{ t: word[3], s: (first.s || 0) | (caps ? SC : 0), l: first.l }];
      if (!word[3]) head = [];
    } else {
      // the first word, and the second if the first is short: “IT IS a truth…”
      let lead = word[0];
      if (caps && word[3].length < 3) {
        const more = after.match(/^ \p{L}[\p{L}\p{M}’'-]*/u);
        if (more) {
          lead += more[0];
          after = after.slice(more[0].length);
        }
      }
      head = [{ t: lead, s: (first.s || 0) | (caps ? SC : 0), l: first.l }];
    }
    return { runs: [...(cap ? hidden : before), ...head, { ...first, t: after }, ...rest], cap };
  }

  // ---------------------------------------------------------------- pages
  /** What block i takes, in lines of the grid: an array of rows. */
  rowsOf(i) {
    let r = this.rows.get(i);
    if (r) return r;
    const b = this.story.blocks[i];
    const { look } = this;
    r = [];
    if (b.k === 'p') {
      const set = this.lines(i, this.alt.get(i) || 0) || this.lines(i);
      const prev = this.story.blocks[i - 1];
      const apart = b.gap || (prev && prev.k === 'p' && (prev.cls || '') !== (b.cls || '') && (b.cls === 'quote' || b.cls === 'verse' || prev.cls === 'quote' || prev.cls === 'verse') && !/^(?:stage|strophe)$/.test(b.cls || '') && !/^(?:stage|strophe)$/.test(prev.cls || '') && !this.story.play);
      if (apart && prev && prev.k !== 'h') r.push({ gap: 1, i });
      else if (look.apart && prev && prev.k === 'p' && !(b.cls === 'verse' || b.cls === 'item' || b.cls === 'stage' || b.cls === 'cast' || b.cls === 'strophe') && !(this.story.play && this.scene().beside)) r.push({ gap: 1, i, tall: look.apart });
      if (b.cls === 'strophe' && prev && prev.k !== 'h' && !apart) r.push({ gap: 1, i });
      // (names over what is said, where there is no room for them beside it)
      const over = b.who && b.who !== '—' && b.cls && this.scene().above;
      let led = null;
      if (over) {
        if (prev && prev.k !== 'h' && !apart) r.push({ gap: 1, i });
        // (“FAUST allein.”: what he does while he speaks stands after his name, if there is room)
        const name = b.first || !b.sig ? b.who : b.sig;
        const wide = ((l) => l.w * l.size)(this.whoLine(name)) + 0.5 * this.S;
        if (b.cls === 'stage' && set.ls.length === 1 && wide + this.scene().left + this.type.width(plainOf(b.runs), I) * set.m.size < this.M) led = { led: name, by: wide };
        else r.push({ i, name, keep: 1 });
      }
      // (his full name, once, or one too long for the column: over his words, from the edge of the names on)
      const long = (n) => ((l) => l.w * l.size)(this.whoLine(n)) > this.scene().left - 0.3 * this.S;
      const enter = !over && this.scene().beside && b.who && b.who !== '—' && ((b.first && b.sig) || long(b.sig || b.who));
      if (enter) r.push({ i, name: b.first || !b.sig ? b.who : b.sig, enter: 1, keep: 1 });
      set.ls.forEach((ln, k) => {
        const notes = [];
        for (let q = ln.a; q <= ln.b; q++) if (set.items[q].note && !this.fixed.has(set.items[q].note)) notes.push(set.items[q].note);
        r.push({ i, k, n: set.ls.length, set, notes: notes.length ? notes : null, ...(!k && b.who && !enter && this.scene().beside && { who: b.sig || b.who }), ...(led && { ...led, keep: 1 }), ...(b.cls === 'strophe' && { keep: 1 }) });
      });
    } else if (b.k === 'h') {
      const hs = this.heading(b, i);
      for (let k = 0; k < hs.before; k++) r.push({ gap: 1, i });
      const calls = b.runs.filter((x) => x.n && !this.fixed.has(x.n)).map((x) => x.n);
      hs.lines.forEach((ln, k) => r.push({ i, head: ln, k, n: hs.lines.length, keep: 1, ...(calls.length && k === hs.lines.length - 1 && { notes: calls }) }));
      const next = this.story.blocks[i + 1];
      if (!(next && next.k === 'h' && next.join)) for (let k = 0; k < hs.after; k++) r.push({ gap: 1, i, keep: 1 });
    } else if (b.k === 'hr') {
      if (look.breakMark === 'none') r.push({ gap: 1, i });
      else r.push({ gap: 1, i, keep: 1 }, { i, mark: 1, keep: 1 }, { gap: 1, i });
    } else if (b.k === 'img') {
      const im = this.story.images.get(b.key);
      if (im) {
        const cap = b.cap ? this.caption(b) : null;
        const capL = cap ? cap.length : 0;
        const natural = im.w * 0.42 * (b.small ? 0.8 : 1); // (170 dots to the inch: they were made for screens)
        let w = Math.min(this.M, Math.max(natural, im.w > 380 ? 0.62 * this.M : 0));
        let h = (w * im.h) / im.w;
        // (among the text it takes half a page at the most; one that was made for a page of its own has it)
        const most = Math.min(this.N - capL - 1, b.full ? Infinity : 0.52 * this.N) * this.L;
        if (h > most) {
          w *= most / h;
          h = most;
        }
        const n = Math.max(1, Math.ceil(h / this.L + 0.35));
        r.push({ gap: 1, i });
        r.push({ i, im, w, h, tall: n, cap });
        const calls = (b.cap || []).filter((x) => x.n && !this.fixed.has(x.n)).map((x) => x.n);
        for (let k = 0; k < capL; k++) r.push({ i, capLine: cap[k], keep: k < capL - 1 ? 1 : 0, glued: 1, ...(calls.length && k === capL - 1 && { notes: calls }) });
        r.push({ gap: 1, i });
      }
    } else if (b.k === 'table') this.table(b, i, r);
    this.rows.set(i, r);
    return r;
  }

  /** Small centred or run-on text outside the grid's own paragraphs: [{ items, ln, len, center }]. */
  set(runs, { size, width, center = true, hyph = false, justify = !center }) {
    const items = this.items(runs, { justify, hyph });
    const all = width / size;
    const ls = center ? this.balanced(items, all) : justify ? breakLines(items, () => all, { hyphen: this.look.hyphenCost, give: this.look.give }) : fill(items, () => all);
    return ls.map((ln, k) => ({ items, ln, size, len: all, center, last: k === ls.length - 1, justify }));
  }
  caption(b) {
    return this.set(b.cap, { size: this.S * 0.86, width: this.M * 0.86 });
  }

  /** Is a heading typed in capitals, in a style (h) that has none? */
  loud(runs, h) {
    if (h.up || h.d || h.sc || this.look.lower || this.look.fixed) return false;
    const words = plainOf(runs);
    return (words.match(/\p{Lu}/gu) || []).length > 3 && !/\p{Ll}{2}/u.test(words);
  }

  /** A heading inside a chapter. */
  heading(b) {
    const { look } = this;
    const h = b.speaker && look.lower ? { size: 1, left: 1, before: 1, after: 0 } : b.speaker && look.noSmall ? { size: 1, up: look.typed !== undefined ? 1 : 0, d: look.heading ? 1 : 0, left: 1, before: 1, after: 0 } : b.speaker ? { size: 0.9, sc: 1, track: 0.05, left: (look.heads[1] || {}).left, before: 1, after: 0 } : b.top ? { ...look.opening.title, before: 0, after: look.opening.after ?? 1 } : { ...look.heads[Math.max(1, Math.min(look.running ? 1 + (b.lvl || b.depth || 0) : b.lvl || 0, look.heads.length - 1))] }; // (never the first: that is a chapter's own)
    // (typed in capitals: small ones that stand upright, for italics or bold would shout)
    if (!b.top && this.loud(b.runs, h)) Object.assign(h, { size: h.size * 0.84, i: 0, b: 0, up: 1, track: 0.07 });
    const size = this.S * h.size;
    // (what all of it is in the file, italic or bold, is not said by it: only what differs in it)
    const all = b.runs.reduce((a, r) => (r.t && r.t.trim() ? a & (r.s || 0) : a), I | B);
    const runs = b.runs.map((r) => (r.n ? r : { ...r, t: !h.up && look.lower ? this.calm(r.t) : h.up ? r.t.toUpperCase() : r.t, s: ((r.s || 0) & ~B & ~all) ^ (h.i ? I : 0) | (h.sc ? SC : 0) | (h.b ? B : 0) | (h.d ? DISP | LNUM : 0) | (h.up ? LNUM : 0) }));
    if (h.up) for (const r of runs) if (!r.n) r.s |= UP;
    const lines = this.set(runs, { size, width: this.M * (h.left ? 1 : 0.86), center: !h.left, justify: false });
    for (const l of lines) l.track = h.track || 0;
    if (h.track) {
      const again = this.tracked(runs, size, this.M * 0.9, h.track, !h.left);
      return { lines: again, before: b.join ? 0 : h.before, after: h.after };
    }
    return { lines, before: b.join ? 0 : h.before, after: h.after };
  }

  /** Letter-spaced lines: words measured as they'll stand. */
  tracked(runs, size, width, track = 0, center = true) {
    const { type } = this;
    const words = [];
    for (const r of runs) {
      if (r.n && this.mute(r.n)) continue;
      if (r.n) {
        words.push({ note: r.n, w: type.width('1', SUP | LNUM), glue: 1 });
        continue;
      }
      if (r.t == null) {
        // (a line ended here by hand: a space is enough, the lines are made anew)
        if (words.length) words[words.length - 1].sp = 1;
        continue;
      }
      const parts = this.dress(this.calm(r.t), r.l).split(/(\s+)/);
      for (const p of parts) {
        if (!p) continue;
        if (/^\s+$/.test(p)) {
          if (words.length) words[words.length - 1].sp = 1;
          continue;
        }
        // (Chinese may be cut anywhere)
        if (HAN.test(p)) {
          for (const c of p) words.push({ t: c, s: r.s || 0, w: type.width(c, r.s || 0, 0), cut: !NOT_FIRST.test(c) });
          continue;
        }
        words.push({ t: p, s: r.s || 0, w: type.width(p, r.s || 0, track) });
      }
    }
    const gap = this.look.space + 1.6 * track;
    const all = width / size;
    const pack = (most) => {
      const out = [];
      let ln = null;
      for (const w of words) {
        const need = ln ? (ln.last.sp ? gap : w.cut !== undefined ? 0 : track) + w.w : w.w;
        if (!ln || ((ln.last.sp || w.cut) && ln.w + need > most)) out.push((ln = { words: [w], w: w.w, last: w }));
        else {
          ln.words.push(w);
          ln.w += need;
          ln.last = w;
        }
      }
      return out;
    };
    let ls = pack(all);
    if (ls.length > 1) {
      let lo = all * 0.4;
      let hi = all;
      for (let k = 0; k < 9; k++) {
        const mid = (lo + hi) / 2;
        const t = pack(mid);
        if (t.length <= ls.length) {
          hi = mid;
          if (t.length === ls.length) ls = t;
        } else lo = mid;
      }
    }
    return ls.map((l) => ({ words: l.words, w: l.w, size, track, gap, center, len: all }));
  }

  /** A table: columns as wide as what is in them, small type, a rule above and below. */
  table(b, i, r) {
    const cols = Math.max(...b.rows.map((x) => x.length));
    if (!cols) return;
    const size = this.S * (cols > 4 ? 0.74 : 0.84);
    const want = Array(cols).fill(1);
    const least = Array(cols).fill(1);
    for (const row of b.rows)
      row.forEach((c, k) => {
        const t = plainOf(c.runs);
        want[k] = Math.max(want[k], this.type.width(t, 0) + 0.2);
        for (const w of t.split(' ')) least[k] = Math.max(least[k], this.type.width(w, 0) + 0.2);
      });
    const gap = 1.1;
    const room = this.M / size - gap * (cols - 1);
    let sum = want.reduce((x, y) => x + y, 0);
    let w = want;
    if (sum > room) {
      const lo = least.reduce((x, y) => x + y, 0);
      const k = lo < room ? (room - lo) / (sum - lo) : 0;
      w = lo < room ? want.map((v, q) => least[q] + (v - least[q]) * k) : least.map((v) => (v * room) / lo);
      sum = w.reduce((x, y) => x + y, 0);
    }
    const total = (sum + gap * (cols - 1)) * size;
    const x0 = (this.M - total) / 2;
    r.push({ gap: 1, i });
    b.rows.forEach((row, n) => {
      let x = x0;
      const cells = row.map((c, k) => {
        const num = /^[\s\d.,:–—%()/+-]+$/.test(plainOf(c.runs)) && plainOf(c.runs);
        const ls = c.runs.length ? this.set(c.head ? c.runs.map((q) => ({ ...q, s: (q.s || 0) | I })) : c.runs, { size, width: w[k] * size + 0.02, center: false, justify: false }) : [];
        const o = { x, w: w[k] * size, ls, end: !!num };
        x += (w[k] + gap) * size;
        return o;
      });
      const tall = Math.max(1, ...cells.map((c) => c.ls.length));
      const calls = row.flatMap((c) => c.runs.filter((q) => q.n && !this.fixed.has(q.n)).map((q) => q.n));
      for (let k = 0; k < tall; k++) r.push({ i, ...(calls.length && !k && { notes: calls }), cells: cells.map((c) => ({ ...c, l: c.ls[k] })), rule: b.bare ? 0 : (n === 0 && k === 0 ? 1 : 0) | (n === b.rows.length - 1 && k === tall - 1 ? 2 : 0) | (row[0] && row[0].head && k === tall - 1 && b.rows.length > 1 ? 2 : 0), x0, total, keep: n === 0 || k < tall - 1 ? 1 : 0 });
    });
    r.push({ gap: 1, i });
  }

  /** A note that begins with the number of its line: nothing calls it. */
  mute(id) {
    const b = this.words && this.words.get(id);
    return !!(b && b[0] && b[0].mute);
  }

  noteRows(id) {
    let r = this.notes.get(id);
    if (r) return r;
    r = [];
    const blocks = this.words.get(id) || [];
    const all = this.noteM / this.nS;
    this.notes.set(id, r);
    const inner = [];
    blocks.forEach((b, q) => {
      if (b.k !== 'p') return;
      const verse = b.cls === 'verse';
      const items = this.items(b.runs, { justify: this.look.justify && !verse, hyph: this.look.hyphens && !verse });
      for (const x of b.runs) if (x.n && !this.fixed.has(x.n) && !this.notes.has(x.n)) inner.push(x.n);
      const ind = b.mute ? 0 : verse ? 3 : 1.3 + (q ? 0 : 0.7);
      const hang = verse ? 3 : b.mute ? 1.3 : 0;
      const widthOf = (n) => all - (n ? hang : ind);
      const ls = this.look.justify && !verse ? breakLines(items, widthOf, { hyphen: this.look.hyphenCost, give: this.look.give }) : fill(items, widthOf);
      ls.forEach((ln, k) => r.push({ items, ln, x: (k ? hang : ind) * this.nS, len: widthOf(k), last: k === ls.length - 1, id, q, first: !q && !k, justify: this.look.justify && !verse }));
    });
    // (a note called in a note follows it)
    for (const q of inner) r.push(...this.noteRows(q));
    return r;
  }

  /**
   * One page from (i, k) on: { rows, foot (rows of notes), next: [i, k], carry (notes that go on), full }.
   * `most`: lines it may have; end: a block at which the page must end (the next chapter). held: pictures there was no room for
   * on the page before: the text went on, and they stand at the head of this one.
   */
  fillPage(i, k, carry, most, end, held = []) {
    const { L, nL } = this;
    const rows = [];
    const foot = [];
    const H = most * L;
    let y = 0;
    let noteH = 0;
    const gapN = 1.15 * L;
    const room = (extra) => H - extra - (noteH ? noteH + gapN : 0);
    for (const c of carry) {
      if (foot.length * nL + nL > 0.72 * H) break;
      foot.push(c);
      noteH += nL;
    }
    let left = carry.slice(foot.length);
    let shut = left.length > 0;
    let lastFit = null;
    const tallOf = (list) => list.reduce((s, r) => s + (r.tall || 1), 0) * L;
    held = held.slice();
    while (held.length && y + tallOf(held[0].rows) <= room(0) + 0.01) {
      for (const row of held.shift().rows) {
        rows.push(row);
        y += (row.tall || 1) * L;
        for (const id of row.notes || []) left = left.concat(this.noteRows(id));
      }
    }
    if (left.length) shut = true;
    if (rows.length && !held.length && i < end) {
      rows.push({ gap: 1, i: rows[rows.length - 1].i });
      y += L;
    }
    while (i < end) {
      const R = this.rowsOf(i);
      const { blocks } = this.story;
      // (a picture it was held for doesn't go past the next heading, nor past another picture)
      if (held.length && !k && blocks[i].k !== 'p') break;
      if (!k && blocks[i].k === 'img' && R.length && i + 1 < end && blocks[i + 1].k === 'p' && rows.some((r) => r.set)) {
        const own = R.filter((r) => !r.gap);
        const need = tallOf(R.slice(0, R.length - 1));
        if (y + need > room(0) + 0.01 && room(0) - y > 1.9 * L && tallOf(own) <= this.N * L) {
          held.push({ i, rows: own });
          i++;
          continue;
        }
      }
      if (k >= R.length) {
        i++;
        k = 0;
        continue;
      }
      const row = R[k];
      if (row.gap && !rows.length) {
        k++;
        continue; // (no empty lines at the head of a page)
      }
      const h = (row.tall || 1) * L;
      let add = 0;
      let fresh = null;
      if (row.notes && !shut) {
        fresh = [];
        for (const id of row.notes) fresh.push(...this.noteRows(id));
        add = fresh.length * nL + (noteH ? 0 : gapN);
      }
      if (y + h > room(0) + 0.01) break;
      if (add && y + h > room(add) + 0.01) {
        // the note doesn't fit whole: at least two of its lines, and the rest over the page
        const can = Math.floor((room(noteH ? 0 : gapN) - y - h + 0.01) / nL);
        const need = row.notes.length > 1 ? fresh.length - this.noteRows(row.notes[row.notes.length - 1]).length + 2 : Math.min(2, fresh.length);
        if (can < need || fresh.length - can < 1) break;
        foot.push(...fresh.slice(0, can));
        noteH += can * nL;
        left = left.concat(fresh.slice(can));
        rows.push(row);
        y += h;
        k++;
        shut = true;
        lastFit = [i, k];
        break;
      }
      if (fresh && !shut) {
        foot.push(...fresh);
        noteH += fresh.length * nL;
      } else if (row.notes && shut) {
        for (const id of row.notes) left = left.concat(this.noteRows(id));
      }
      rows.push(row);
      y += h;
      k++;
      lastFit = [i, k];
    }
    while (i < end && k >= this.rowsOf(i).length) {
      i++;
      k = 0;
    }
    return { rows, foot, carry: left, next: [i, k], done: i >= end && !held.length, y, H, shut, held };
  }

  /** How bad it is to end a page here, and what would have to go over instead: { bad, back (rows to take back) }. */
  verdict(p) {
    let { rows, next } = p;
    let bad = 0;
    let back = 0;
    // (what is taken back may leave something else at the foot that can't stand there: a heading over a first line)
    while (!p.done && rows.length) {
      const v = this.ending(rows, next);
      if (!v.back) break;
      bad += back ? 30 * v.back : v.bad;
      back += v.back;
      const cut = rows[rows.length - v.back];
      if (!cut) break;
      next = [cut.i, this.rowsOf(cut.i).indexOf(cut)];
      rows = rows.slice(0, -v.back);
    }
    return { bad, back };
  }

  ending(rows, [i, k]) {
    const last = rows[rows.length - 1];
    const nx = this.rowsOf(i)[k];
    // a heading, or a line that must have company, at the foot
    let back = 0;
    // (also when there was still room for the empty line after it, but not for the picture)
    let bare = 0;
    while (bare < rows.length && rows[rows.length - 1 - bare].gap) bare++;
    if (bare && bare < rows.length && rows[rows.length - 1 - bare].keep) back = bare;
    for (let q = rows.length - 1 - back; q >= 0 && (rows[q].keep || (back && rows[q].gap)); q--) back++;
    if (back) {
      let q = rows.length - 1 - back;
      while (q >= 0 && rows[q].gap) {
        q--;
        back++;
      }
      return { bad: 100 * back, back };
    }
    if (nx && nx.glued) return { bad: 400, back: 1 };
    if (nx && nx.set && nx.k === nx.n - 1 && nx.n > 1) {
      const m = nx.set.m;
      if (m.justify || nx.n > 2) return { bad: nx.n === 2 ? 60 : 90, back: 1 }; // its last line alone over the page
    }
    if (last.set && last.k === 0 && last.n > 2) return { bad: 34, back: 1 }; // its first line alone at the foot
    return { bad: 0, back: 0 };
  }

  /** The pages of a chapter, blocks from … end. first: lines its first page has. */
  chapter(from, end, first, push, calls = []) {
    let at = [from, 0];
    let carry = calls.filter((id) => !this.fixed.has(id)).flatMap((id) => this.noteRows(id)); // (notes to its heading)
    let n = 0;
    let held = [];
    while (at[0] < end || carry.length || held.length) {
      const most = n ? this.N : first;
      const go = () => this.fillPage(at[0], at[1], carry, most, end, held);
      let p = go();
      let v = this.verdict(p);
      // the chapter's last page with a line or two: better on the one before
      const tail = () => {
        if (p.done || !p.rows.length) return 0;
        const q = this.fillPage(p.next[0], p.next[1], p.carry, this.N, end, p.held);
        return q.done && q.rows.length < 4 && !q.foot.length ? 70 - 15 * q.rows.length : 0;
      };
      let cost = v.bad + tail();
      if (cost > 20) {
        // set one of its paragraphs a line longer or shorter
        const here = [];
        for (const r of p.rows) if (r.set && r.k === 0 && r.n > 2 && r.set.m.justify && !here.includes(r.i)) here.push(r.i);
        if (at[1] === 0 && p.next[0] < end && !here.includes(p.next[0]) && this.story.blocks[p.next[0]].k === 'p' && p.next[1] > 0) here.push(p.next[0]);
        let best = null;
        for (const i of here) {
          const was = this.lines(i);
          for (const d of [-1, 1]) {
            const s = this.lines(i, d);
            if (!s) continue;
            const strain = Math.max(0, (s.dem - was.dem) / s.ls.length) / 420 + Math.max(...s.ls.map((x) => Math.abs(x.r))) * 5;
            if (strain > cost) continue;
            const kept = this.rows.get(i);
            this.alt.set(i, d);
            this.rows.delete(i);
            const was2 = p;
            p = go();
            const c = this.verdict(p).bad + tail() + strain;
            if (c < cost - 4 && (!best || c < best.c)) best = { i, d, c };
            p = was2;
            this.alt.delete(i);
            this.rows.set(i, kept);
          }
        }
        if (best) {
          this.alt.set(best.i, best.d);
          this.rows.delete(best.i);
          p = go();
          v = this.verdict(p);
        }
      }
      if (v.back && v.back < p.rows.length) {
        // it can't be helped: the page ends sooner
        const cut = p.rows[p.rows.length - v.back];
        const R = this.rowsOf(cut.i);
        const lines = p.rows.slice(0, p.rows.length - v.back);
        const tall = lines.reduce((s, r) => s + (r.tall || 1), 0);
        if (!p.foot.length || !p.rows.slice(-v.back).some((r) => r.notes)) {
          p.rows = lines;
          p.next = [cut.i, R.indexOf(cut)];
          p.held = p.held.filter((x) => x.i < cut.i); // (the others are met again)
          p.done = false;
          p.y = tall * this.L;
        }
      }
      if (!p.rows.length && !p.foot.length) {
        // (something higher than a page)
        if (p.next[0] >= end) break;
        const R = this.rowsOf(p.next[0]);
        const row = R[p.next[1]];
        p.rows = [row];
        p.next = [p.next[0], p.next[1] + 1];
        // (its notes begin under it and go on over the next pages)
        const rest = [...(p.carry || []), ...(row.notes || []).flatMap((id) => this.noteRows(id))];
        const can = Math.max(0, Math.floor((this.N * this.L - (row.tall || 1) * this.L) / this.nL) - 2);
        p.foot = rest.slice(0, can);
        p.carry = rest.slice(can);
        p.done = false;
      }
      if (push(p, n)) return n;
      at = p.next;
      carry = p.carry;
      held = p.held || [];
      n++;
    }
    // (nothing under its heading: that has a page all the same)
    if (!n && first < this.N) push({ rows: [], foot: [], carry: [], next: [end, 0], done: true, y: 0, H: first * this.L }, n++);
    return n;
  }

  // ---------------------------------------------------------------- printing
  /** One line of items, justified or not, from x on. note(id): its number on this page. */
  putLine(pdf, { items, ln, size, len, x, y, justify, last, center, end, note }) {
    const { type, look } = this;
    const parts = []; // { shape, sp }
    const under = [];
    let rtl = false;
    let rise = 0;
    let tilt = 0;
    if (look.hand) {
      y += this.chance() * 0.035 * size;
      tilt = this.chance() * 0.0035 - 0.0015;
    }
    let T = 0;
    let Sp = 0;
    let Y = 0;
    let Z = 0;
    let a = ln.a;
    let b = ln.b;
    const stop = items[b];
    for (let q = a; q < b || (q === b && !(stop.s || stop.p !== undefined)); q++) {
      const it = items[q];
      if (it.p !== undefined || it.f) continue;
      if (it.s) {
        parts.push({ sp: it.w, y: it.y, z: it.z, gap: it.gap });
        Sp += it.w;
        Y += it.y;
        Z += it.z;
      } else if (it.mute || it.margin) continue;
      else if (it.note) {
        const sh = type.shape(this.numeral(note ? note(it.note) : 1), SUP | LNUM);
        parts.push({ sh, w: sh.w + 0.03, dx: 0.02 });
        T += sh.w + 0.03;
      } else if (it.im) {
        parts.push({ im: it.im, tall: it.tall, w: it.w });
        T += it.w;
      } else if (it.thin) {
        parts.push({ sp: it.w, y: 0, z: 0 });
        Sp += it.w;
      } else {
        // (the pieces of one word go together again)
        let to = it.to;
        while (q + 1 < b && ((items[q + 1].h && items[q + 2] && items[q + 2].t === it.t && items[q + 2].from === to) || (items[q + 1].t === it.t && items[q + 1].from === to && items[q + 1].from))) {
          if (items[q + 1].h) q++;
          q++;
          to = items[q].to;
        }
        const broken = q + 1 === b && stop.h;
        const says = it.t.slice(it.from, to) + (broken && !look.noHyphen ? '-' : '');
        const sh = type.shape(says, it.style);
        const far = RTL.test(it.t);
        rtl ||= far;
        parts.push({ says, style: it.style, rtl: far, bare: !/\p{L}/u.test(it.t), sh, w: sh.w, u: look.under && it.style & (I | B), cap: look.touch && !it.from && /^\p{Lu}/u.test(it.t) });
        T += sh.w;
        if (broken) break;
      }
    }
    while (parts.length && parts[parts.length - 1].sp !== undefined) {
      const p = parts.pop();
      Sp -= p.sp;
      Y -= p.y;
      Z -= p.z;
    }
    // (words read from the right stand from right to left, also several of them in a line)
    if (this.fromRight) {
      parts.forEach((p, q) => (p.o = q));
      const shaped = (p, way) => ((p.sh = type.shape(p.says, p.style, 0, way)), (p.w = p.sh.w), p);
      leftward(parts, (p) => p.says || '', shaped, (p, n) => [shaped({ ...p, says: p.says.slice(0, n) }), shaped({ ...p, says: p.says.slice(n), o: p.o + 0.5 })]);
    }
    else if (rtl) {
      for (let q = 0; q < parts.length; q++) {
        if (!parts[q].rtl) continue;
        let e = q;
        for (let z = q + 1; z < parts.length && (parts[z].sp !== undefined || parts[z].rtl || parts[z].bare); z++) if (parts[z].rtl) e = z;
        parts.splice(q, e - q + 1, ...parts.slice(q, e + 1).reverse());
        q = e;
      }
    }
    let scale = 1;
    let k = 0;
    let X = x;
    let each = 0;
    const diff = len + (justify && !last ? (items[a].hl || 0) + (stop.h ? stop.hr || 0 : (items[b - 1] && items[b - 1].hr) || 0) : 0) - T - Sp;
    if (justify && (!last || diff < 0)) {
      const give = look.give;
      const r = diff >= 0 ? diff / (Y + give * T || 1) : diff / (Z + give * T || 1);
      scale = 1 + Math.max(-1, Math.min(1, r)) * give;
      const rest = diff - T * (scale - 1);
      k = diff >= 0 ? (Y ? rest / Y : 0) : Z ? rest / Z : 0;
    }
    if (look.nospace && justify && !last) {
      // (a scribe without word spaces gives a little to every letter)
      const n = parts.reduce((m, p) => m + (p.sh ? p.sh.runs.reduce((q, r) => q + r.g.length, 0) : 0), 0);
      each = Math.max(-0.05, Math.min(0.09, (len - T) / Math.max(1, n - 1)));
      k = 0;
      scale = 1;
    }
    // (a word broken without a hyphen: whoever copies or searches is told that it goes on)
    if ((stop.h && look.noHyphen) || (look.nospace && stop.s && !stop.gap && !stop.f)) {
      const p = parts[parts.length - 1];
      const r = p && p.sh && p.sh.runs[p.sh.runs.length - 1];
      if (r) {
        const t = r.t.slice();
        t[t.length - 1] = '\u00ad' + (t[t.length - 1] || ''); // (in front: what ends with one is passed over by pdf.js)
        p.sh = { ...p.sh, runs: [...p.sh.runs.slice(0, -1), { ...r, t }] };
      }
    }
    if (justify) X -= (items[a].hl || 0) * size;
    if (center) X += ((len - T - Sp) / 2) * size;
    else if (end) X += (len - T - Sp) * size;
    const x0 = X;
    // sorts of one face run on, spaces and all
    let run = null;
    const later = []; // (a line from the right: its words, written down in the order they are read in)
    let seen = 0;
    const flush = () => {
      if (run) pdf.run(run.face, run.size, 0, y - run.rise + rise + tilt * (run.x[0] - x0), run.g, run.x, run.t, scale, false, run.up);
      run = null;
    };
    for (const p of parts) {
      if (p.sp !== undefined) {
        const w = (p.sp + (diff >= 0 ? p.y : p.z) * k) * size;
        // (a space that takes no room is said along with the letter before it)
        if (run && p.gap) run.t[run.t.length - 1] = (run.t[run.t.length - 1] || '\u2060') + ' ';
        else if (this.fromRight && p.sp > 0.16) {
          const at = X;
          const f = type.r;
          later.push([p.o, () => ((pdf.box = [at, at + w]), pdf.run(f, size, at, y, [f.map.get(32)], [0], [' '], scale))]);
        } else if (run && p.sp > 0.16) {
          const g = run.face.map.get(32);
          if (g !== undefined) {
            run.g.push(g);
            run.x.push(X);
            run.t.push(' ');
          }
        }
        X += w;
        continue;
      }
      if (p.im) {
        flush();
        pdf.textEnd();
        pdf.image(p.im, X, y - (0.34 + 0.5 * p.tall) * size, p.w * size * scale, p.tall * size);
        pdf.textBegin();
        X += p.w * size * scale;
        continue;
      }
      if (look.hand) {
        flush();
        rise = rise * 0.6 + this.chance() * 0.022 * size;
      }
      if (look.touch && p.cap) pdf.at.touch.push([X + 0.12 * size, y]);
      if (p.dx) X += p.dx * size;
      if (p.u) {
        const u = under[under.length - 1];
        if (u && u.open) u[1] = X + p.w * size;
        else under.push(Object.assign([X, X + p.w * size], { open: 1 }));
      } else if (under.length) under[under.length - 1].open = 0;
      if (this.fromRight) {
        const at = X;
        const wide = p.sh.w * size * scale;
        for (const r of p.sh.runs) later.push([p.o, () => ((pdf.box = [at, at + wide]), pdf.run(r.face, r.size * size, at, y - r.rise * size, r.g, r.x.map((v) => v * size * scale), r.t, scale, false, r.up))]);
        X += (p.w - (p.dx || 0)) * size * scale;
        continue;
      }
      for (const r of p.sh.runs) {
        const sz = r.size * size;
        const rise = r.rise * size;
        if (!run || run.face !== r.face || Math.abs(run.size - sz) > 0.001 || run.rise !== rise) {
          flush();
          run = { face: r.face, size: sz, rise, g: [], x: [], t: [] };
        }
        for (let q = 0; q < r.g.length; q++) {
          const other = r.face.alt.size && r.face.alt.get(r.g[q]);
          run.g.push(other ? other[Math.floor((this.chance() + 1) * 0.49999 * other.length)] : r.g[q]);
          run.x.push(each * size * seen++ + X + r.x[q] * size * scale);
          run.t.push(r.t[q]);
          if (r.up && r.up[q]) (run.up ||= [])[run.g.length - 1] = r.up[q];
        }
      }
      X += (p.w - (p.dx || 0)) * size * scale + each * size * seen;
      seen = 0;
    }
    flush();
    later.sort((p, q) => p[0] - q[0]).forEach(([, print]) => print());
    pdf.box = null;
    if (under.length) {
      pdf.textEnd();
      const d = y + (look.hand ? 0.3 : 0.19) * size;
      for (const [a, b] of under) pdf.line(look.hand ? [[a - 0.1 * size, d + this.chance()], [(a + b) / 2, d + this.chance() * 0.6], [b + 0.1 * size, d + this.chance()]] : [[a, d], [b, d]], look.hand ? 0.6 : 0.055 * size);
      pdf.textBegin();
    }
    return [x0, X];
  }

  /** A speaker's name, from x on; it must be done where his words begin (left). '—': somebody else, nobody says who. */
  putWho(pdf, who, x, left, y) {
    const { S, look } = this;
    const l = who === '—' ? this.one('—', 0, S * 0.9) : this.whoLine(who);
    const room = left ? left - 0.45 * S : Infinity;
    const w = l.w * l.size;
    if (look.red) pdf.ink(look.red);
    if (who === '—') this.putWords(pdf, l, x + room, y, 'r');
    else {
      const k = Math.min(1, room / w);
      this.putWords(pdf, k < 1 ? { ...l, size: l.size * Math.max(0.7, k) } : l, x, y, 'l');
    }
    if (look.red) pdf.ink(look.ink);
  }

  /** A line of spaced words (headings, running heads, the title page). at: 'c' centred on x, 'l' from it, 'r' up to it. */
  putWords(pdf, l, x, y, at = 'c', note = null) {
    if (!l) return [x, x]; // (nothing to say: a name that is only blanks)
    let X = at === 'c' ? x - (l.w * l.size) / 2 : at === 'r' ? x - l.w * l.size : x;
    const x0 = X;
    if (this.fromRight) {
      const parts = l.words.flatMap((w) => [{ w, says: w.note ? '' : w.t, sh: w.note ? this.type.shape(this.numeral(note ? note(w.note) : 1), SUP | LNUM) : this.type.shape(w.t, w.s, l.track) }, { gap: w.sp ? l.gap : l.track }]);
      parts.pop();
      parts.forEach((p, q) => (p.o = q));
      const shaped = (p, way) => ((p.sh = this.type.shape(p.says, p.w.s, l.track, way)), p);
      leftward(parts, (p) => p.says || '', shaped, (p, n) => [shaped({ ...p, says: p.says.slice(0, n) }), shaped({ ...p, says: p.says.slice(n), o: p.o + 0.5 })]);
      for (const p of parts) {
        p.x = X;
        X += (p.sh ? p.sh.w : p.gap) * l.size;
      }
      for (const p of parts.sort((a, b) => a.o - b.o)) {
        if (!p.sh) continue;
        pdf.box = [p.x, p.x + p.sh.w * l.size];
        for (const r of p.sh.runs) pdf.run(r.face, r.size * l.size, p.x, y - r.rise * l.size, r.g, r.x.map((v) => v * l.size), r.t, 1, false, r.up);
      }
      pdf.box = null;
      return [x0, X];
    }
    for (const w of l.words) {
      const sh = w.note ? this.type.shape(this.numeral(note ? note(w.note) : 1), SUP | LNUM) : this.type.shape(w.t, w.s, l.track);
      for (const r of sh.runs) pdf.run(r.face, r.size * l.size, X, y - r.rise * l.size, r.face.alt.size ? r.g.map((g) => (r.face.alt.has(g) ? r.face.alt.get(g)[Math.floor((this.chance() + 1) * 0.49999 * r.face.alt.get(g).length)] : g)) : r.g, r.x.map((v) => v * l.size), r.t);
      X += (w.w + (w.sp ? l.gap : w.cut !== undefined ? 0 : l.track)) * l.size;
    }
    return [x0, X];
  }

  one(text, style, size, track = 0) {
    return this.tracked([{ t: text, s: style }], size, 1e6, track)[0];
  }

  /** Where the type begins on page n of the pdf (0: a right-hand page). */
  leftOf(n) {
    return n % 2 ? this.outer : this.inner;
  }

  printRows(pdf, p, x, top) {
    const { L, S, M, look } = this;
    const order = new Map();
    for (const f of p.foot) if (!order.has(f.id)) order.set(f.id, order.size + 1);
    // (a note begun on the page before keeps no number here)
    const begun = new Set(p.foot.filter((f) => f.first).map((f) => f.id));
    let num = 0;
    const nums = new Map();
    for (const id of order.keys()) if (begun.has(id) && !this.mute(id)) nums.set(id, ++num);
    for (const r of p.rows) for (const id of r.notes || []) if (!nums.has(id) && !this.mute(id)) nums.set(id, ++num);
    const note = (id) => {
      if (this.fixed.has(id)) return this.fixed.get(id);
      if (!nums.has(id)) nums.set(id, ++num);
      return nums.get(id);
    };
    const spots = [];
    const red = (yes) => look.red && pdf.ink(yes ? look.red : look.ink);
    let line = 0;
    const edge = new Map(); // (y → the numbers in the margin there)
    const base = top + 0.74 * S + (L - S) * 0.2;
    for (const r of p.rows) {
      const y = base + line * L;
      if (r.set) {
        const { m, items, cap, widthOf } = r.set;
        const ln = r.set.ls[r.k];
        const capHere = cap && r.k < cap.lines;
        const X = x + m.left + (capHere ? cap.w : r.k ? m.hang : m.first) + (r.by || 0);
        if (r.led) this.putWho(pdf, r.led, x + this.scene().left, 0, y);
        if (cap && r.k === 0) {
          const g = this.type.shape(cap.t, INIT);
          const yy = y + (cap.lines - 1) * L;
          red(1);
          for (const q of g.runs) pdf.run(q.face, cap.size, x + m.left - (cap.out || 0), yy, q.g, q.x.map((v) => v * cap.size), cap.on ? q.t.map((v, n) => (n === q.t.length - 1 ? '\u00ad' + v : v)) : q.t);
          red(0);
        }
        if (look.paragraphos && !r.k && r.i && this.story.blocks[r.i - 1] && this.story.blocks[r.i].k === 'p' && line) {
          // (a short stroke under the line where another begins to speak)
          const who = (q) => q && (q.speaker || q.says);
          if (who(this.story.blocks[r.i - 1])) {
            pdf.textEnd();
            pdf.line([[x - 0.25 * S, y - 0.98 * L], [x + 0.75 * S, y - 1.0 * L]], 0.055 * S);
            pdf.textBegin();
          }
        }
        // (his name first, also in what is read out of the page: a word may go on in the next line)
        if (r.who) this.putWho(pdf, r.who, x, m.left, y);
        for (let q = ln.a; q <= ln.b; q++) if (items[q].margin) edge.set(y, [...(edge.get(y) || []), items[q].margin]);
        const [a, b] = this.putLine(pdf, { items, ln, size: m.size, len: widthOf(r.k), x: X, y, justify: m.justify, last: r.k === r.n - 1 || items[ln.b].p === FORCED, center: m.center, end: m.end, note });
        spots.push([r.i, items[ln.a] && items[ln.a].at !== undefined ? items[ln.a].at : 0, a, b, y]);
        // the count of the lines, beside the verse
        const { no } = this.story.blocks[r.i];
        if (no && !r.k) this.putWords(pdf, this.one(no, 0, S * 0.8), x + M, y, 'r');
      } else if (r.name) this.putWho(pdf, r.name, r.enter ? x : x + this.scene().left, 0, y);
      else if (r.head) {
        const h = r.head;
        red(1);
        if (h.words) this.putWords(pdf, h, h.center ? x + M / 2 : x, y, h.center ? 'c' : 'l', note);
        else this.putLine(pdf, { ...h, x: h.center ? x + (M - h.len * h.size) / 2 : x, y, last: true, justify: false, note });
        red(0);
        spots.push([r.i, 0, x, x + M, y]);
      } else if (r.mark) {
        ornament(pdf, look.breakMark, x + M / 2, y - 0.25 * S, S, this);
        spots.push([r.i, 0, x, x + M, y]);
      } else if (r.im) {
        const H = r.tall * L;
        pdf.textEnd();
        pdf.image(r.im, x + (M - r.w) / 2, top + line * L + (H - r.h) * 0.4, r.w, r.h);
        pdf.textBegin();
        spots.push([r.i, 0, x, x + M, y + H - L]);
      } else if (r.capLine) this.putLine(pdf, { ...r.capLine, x: x + (M - r.capLine.len * r.capLine.size) / 2, y, last: true, justify: false, note });
      else if (r.cells) {
        for (const c of r.cells) if (c.l) this.putLine(pdf, { ...c.l, x: x + c.x, y, last: true, justify: false, end: c.end, len: c.w / c.l.size, note });
        if (r.rule & 1) rule(pdf, x + r.x0, y - 0.95 * S, r.total, 0.45);
        if (r.rule & 2) rule(pdf, x + r.x0, y + 0.36 * S, r.total, 0.45);
        spots.push([r.i, 0, x, x + M, y]);
      }
      line += r.tall || 1;
    }
    this.margin(pdf, edge, x);
    if (p.foot.length) {
      const { nS, nL } = this;
      const bottom = top + p.H;
      let y = bottom - (p.foot.length - 1) * nL - 0.2 * nS;
      // (on a short last page the notes come up under the text)
      if (p.done) y = Math.min(y, base + line * L + 0.75 * L + nL * 0.4);
      const ry = y - nL * 1.05;
      if (look.noteRule === 'full') rule(pdf, x, ry, M, 0.4);
      else if (look.noteRule === 'short') rule(pdf, x, ry, 0.18 * M, 0.4);
      else if (look.noteRule === 'bar') bar(pdf, x, ry - 0.12 * S, 2 * S, 0.2 * S);
      for (const f of p.foot) {
        if (f.first && !this.mute(f.id)) {
          const sh = this.type.shape(this.numeral(note(f.id)), SUP | LNUM);
          for (const r of sh.runs) pdf.run(r.face, r.size * nS, x + f.x - (sh.w + 0.22) * nS, y - r.rise * nS, r.g, r.x.map((v) => v * nS), r.t);
        }
        const [a, b] = this.putLine(pdf, { items: f.items, ln: f.ln, size: nS, len: f.len, x: x + f.x, y, justify: f.justify, last: f.last, note });
        this.noteSpot(spots, f, a, b, y);
        y += nL;
      }
    }
    return spots;
  }

  /**
   * The numbers an edition is quoted by, in the outer margin: small, each beside its line (two of them in one line one after the
   * other). They are written when the page's lines are all there, so that nothing stands between two of them.
   */
  margin(pdf, edge, x) {
    if (!edge.size) return;
    let page = '';
    const { S, look } = this;
    const right = (pdf.pages.length - 1) % 2 === 0;
    const all = this.F;
    // (in a page of two columns: beside each)
    const left = this.cols > 1 ? x < this.leftOf(pdf.pages.length - 1) + 1 : !right;
    const X = left ? x - 0.8 * S : (this.cols > 1 ? x + this.M : x + all) + 0.8 * S;
    if (look.margin) pdf.ink(look.margin);
    for (const [y, list] of edge) {
      let t = [...new Set(list)].join(' ');
      const how = look.secs ? B : LNUM;
      // (43c, then only d, e: until the next page of the edition begins)
      const at = look.secs && t.match(/^(\d+)([a-e])$/);
      if (at) t = at[1] === page ? at[2] : `${at[1]}\u2009${at[2]}`;
      if (at) page = at[1];
      this.putWords(pdf, this.one(look.numerals === 'greek' && /^\d+$/.test(t) ? this.numeral(+t) : t, how, S * (look.secs || 0.68)), X, y - (look.secs ? 0 : 0.06 * S), left ? 'r' : 'l');
    }
    if (look.margin) pdf.ink(look.ink);
  }

  /** Where a line of a note went (a note has a number of its own among the blocks: worker.js, mapOf). */
  noteSpot(spots, f, a, b, y) {
    const n = this.noteNumber(f.id, f.q);
    if (n) spots.push([n, (f.items[f.ln.a] && f.items[f.ln.a].at) || 0, a, b, y]);
  }
  noteNumber(id, q) {
    if (!this.noteAt) this.noteAt = new Map([...this.story.notes.keys()].map((k, n) => [k, n]));
    return this.noteAt.has(id) ? -(1000 * (this.noteAt.get(id) + 1) + q) : 0;
  }

  /** The first word over the page, for the reader who turns it. */
  firstWord(p) {
    const r = p && (p.first ? null : (p.rows || []).find((q) => q.set));
    if (p && p.first && p.first.parts[0]) return p.first.parts[0].l.words[0].t || '';
    if (!r) return '';
    const it = r.set.items.slice(r.set.ls[r.k].a, r.set.ls[r.k].b).filter((q) => q.t);
    return it.length ? (it[0].from ? it[0].t.slice(it[0].from) : it[0].t) : '';
  }

  /** A title as a running head: { t, size, track }; too long, it is set closer, then cut where it can end. */
  runningTitle(s, most, style, size, track) {
    let k = 1;
    const w = (t) => this.one(t, style, size * k, track * k * k).w * size * k;
    const t = s.replace(/\s+/g, ' ').trim();
    const as = (q) => ({ t: q, size: size * k, track: track * k * k });
    for (k = 1; k > 0.87; k -= 0.06) if (w(t) <= most) return as(t);
    k = 1;
    const cut = t.match(/^(.{8,}?)\s*(?:[.:;,(]|\s[–—-]\s|—)/);
    if (cut && w(cut[1]) <= most) return as(cut[1]);
    const words = t.split(' ');
    while (words.length > 1 && (w(words.join(' ')) > most || /^(?:a|an|the|and|or|of|to|in|on|at|by|for|with|from|as|mit|auf|aus|bei|nach|über|unter|für|als|wie|sich|an|am|der|die|das|des|dem|den|und|oder|von|vom|zu|zur|zum|im|in|ein|eine|einer|et|de|du|des|la|le|les|à|au|e|di|del|della|il|y|el|los|las|\p{P}+)$/iu.test(words[words.length - 1]))) words.pop();
    return as(words.join(' ').replace(/[\s,;:.–—’'"“”„»«-]+$/, ''));
  }

  runningHead(pdf, n, folio, left, right) {
    const { look } = this;
    const M = this.F;
    const h = look.headStyle;
    if (look.head === 'none') {
      if (look.numbers) this.putWords(pdf, this.one(look.numbers === 'dash' ? `- ${folio} -` : folio, LNUM, this.S), this.leftOf(n) + M / 2, this.top - 1.6 * this.S, 'c');
      return;
    }
    if (look.head === 'folio') return this.footFolio(pdf, n, folio);
    const x = this.leftOf(n);
    const size = this.S * h.size;
    const y = this.headY;
    const odd = n % 2 === 0; // (a right-hand page)
    const style = (h.sc ? SC : 0) | (h.i ? I : 0) | (h.up ? UP | LNUM : 0) | (h.d ? DISP : 0);
    const raw = odd ? right : left;
    if (raw) {
      const q = this.runningTitle(raw, h.foot ? M : M - 5.5 * this.S, style, size, h.track || 0);
      const t = this.one(q.t, style, q.size, q.track);
      // (centred between the margins, or at the outer edge with the number beside it or at the foot)
      if (h.side) this.putWords(pdf, t, odd ? x + M - (h.foot ? 0 : 2.6 * this.S) : x + (h.foot ? 0 : 2.6 * this.S), y, odd ? 'r' : 'l');
      else this.putWords(pdf, t, x + M / 2, y, 'c');
    }
    if (h.foot) return this.footFolio(pdf, n, folio);
    const f = this.one(folio, (look.folioLining ? LNUM : 0) | (h.d ? DISP : 0), this.S * (h.folio || 0.96));
    this.putWords(pdf, f, odd ? x + M : x, y, odd ? 'r' : 'l');
    if (h.rule) rule(pdf, x, y + 0.42 * this.S, M, 0.4);
    if (h.bar) bar(pdf, x, y - 1.7 * this.S, M, 0.42 * this.S);
  }

  footFolio(pdf, n, folio) {
    const h = this.look.headStyle;
    if (this.look.head === 'none') return;
    const f = this.one(folio, (this.look.folioLining ? LNUM : 0) | (h.d ? DISP : 0), this.S * (h.d ? 0.84 : 0.92));
    if (h.side) return this.putWords(pdf, f, this.leftOf(n) + (n % 2 ? 0 : this.F), this.top + this.N * this.L + 1.5 * this.L, n % 2 ? 'l' : 'r');
    this.putWords(pdf, f, this.leftOf(n) + this.F / 2, this.top + this.N * this.L + 1.5 * this.L, 'c');
  }

  // ---------------------------------------------------------------- the whole book
  /** Everything set: { pdf (Pdf), places, spots, contents, front } */
  make({ only = 0, step = null } = {}) {
    const { story, look } = this;
    const pdf = new Pdf({ w: this.W, h: this.H, title: story.title, author: story.author, lang: story.lang });
    pdf.mirror = this.fromRight;
    this.notes = new Map();
    const blocks = story.blocks;
    // chapters: from one heading that opens a page to the next
    const starts = [];
    blocks.forEach((b, i) => {
      if (b.k === 'h' && b.open && !look.running) starts.push(i);
      if (look.running && b.k === 'p' && !b.cls && !b.align && i && blocks[i - 1].k === 'h') b.lead = true;
    });
    if (!starts.length || starts[0] > 0) starts.unshift(0);
    if (only) {
      // (a sample: from the first chapter that has a page to show)
      const long = (c) => {
        let n = 0;
        for (let i = starts[c]; i < (starts[c + 1] ?? blocks.length) && n < 1500; i++) if (blocks[i].runs && blocks[i].k !== 'h') n += plainOf(blocks[i].runs).length;
        return n >= 1500;
      };
      starts.splice(0, Math.max(0, starts.findIndex((_, c) => long(c))));
    }
    const pages = []; // the body: { rows…, chapter, first }
    const chapters = [];
    for (let c = 0; c < starts.length; c++) {
      const from = starts[c];
      const end = starts[c + 1] ?? blocks.length;
      const heads = [];
      let i = from;
      while (!look.running && i < end && blocks[i].k === 'h' && !blocks[i].speaker && (i === from || blocks[i].join)) heads.push(blocks[i++]);
      const title = heads.map((h) => plainOf(h.runs)).filter(Boolean).join('. ').replace(/([.:;,?!–—-])\. /g, '$1 ');
      // (a text that simply begins: its name stands over its first page;
      //  MyLike: a 'title' front already prints it on the title page, so the
      //  body opens straight into the text instead of repeating it)
      const name = !heads.length && c === 0 && from === 0 && !look.running && !only && look.front !== 'title' && this.nameOver(end);
      const opening = heads.length ? this.opening(heads) : name ? this.opening([{ k: 'h', runs: [{ t: name }] }]) : null;
      if (blocks[i] && blocks[i].k === 'p' && !blocks[i].cls && !blocks[i].align) {
        blocks[i].lead = heads.length > 0 || c === 0;
      }
      if (look.recto && heads.length && pages.length % 2) pages.push({ blank: 1 });
      const told = heads.filter((h) => !/^\s*(?:translated|edited|introduc\p{L}*|übersetzt|herausgegeben|traduit)\s+(?:by|von|par|and|to)\b/iu.test(plainOf(h.runs)));
      const ch = { title, heads, page: pages.length, from, short: told.length && told.length < heads.length ? plainOf(told[told.length - 1].runs) : heads.length ? plainOf(heads[heads.length - 1].lvl0 === 3 ? heads[0].runs : heads[heads.length - 1].runs) || title : '' };
      // (“VII” says nothing over a page: the part it belongs to does, or the book)
      if (NUMBER.test(ch.short)) {
        const own = heads.map((h) => plainOf(h.runs)).filter((t) => t && !NUMBER.test(t)).pop();
        const up = own ? null : chapters.findLast((c) => c.short && !NUMBER.test(c.short) && c.heads[0] && (c.heads[0].depth || 0) < (heads[0].depth || 0));
        ch.short = own || (up ? up.short : '');
      }
      chapters.push(ch);
      const first = opening ? Math.max(4, this.N - opening.lines) : this.N;
      this.chapter(i, end, first, (p, n) => {
        p.chapter = c;
        p.first = n === 0 ? opening : null;
        p.from = n === 0 ? from : p.rows[0] ? p.rows[0].i : i;
        pages.push(p);
        return only && pages.length >= only * this.cols;
      }, opening ? opening.notes : []);
      if (step) step(c / starts.length);
      if (only && pages.length >= only * this.cols) break;
    }
    if (this.cols > 1) {
      // (columns side by side)
      const all = pages.splice(0);
      for (let q = 0; q < all.length; q += this.cols) pages.push({ side: all.slice(q, q + this.cols), chapter: 0, from: all[q].from, rows: all.slice(q, q + this.cols).flatMap((c) => c.rows) });
    }
    if (only) pages.length = Math.min(pages.length, only);
    this.pages = pages;
    // headings inside the chapters, for the contents
    const inner = [];
    pages.forEach((p, n) => {
      for (const r of p.rows || []) if (r.head && r.k === 0 && !blocks[r.i].top && !blocks[r.i].speaker && !blocks[r.i].join) inner.push({ i: r.i, lvl: blocks[r.i].lvl, title: plainOf(blocks[r.i].runs), page: n, hide: blocks[r.i].extra || blocks[r.i].quiet });
    });
    const contents = [];
    chapters.forEach((ch, c) => {
      if (ch.title && !ch.heads.every((h) => h.extra)) contents.push({ title: ch.title, heads: ch.heads.map((h) => plainOf(h.runs)), depth: ch.heads[0].depth || 0, page: ch.page, i: ch.from });
      for (const h of inner) if (h.i > ch.from && !h.hide && h.i < (starts[c + 1] ?? blocks.length)) contents.push({ title: h.title, depth: (ch.heads[0] ? (ch.heads[0].depth || 0) + 1 : 0), page: h.page, i: h.i, inner: 1 });
    });
    const front = only || look.front === 'none' ? 0 : this.front(pdf, contents, look);
    const spots = [];
    const places = [];
    for (let n = 0; n < front; n++) {
      spots.push([]);
      places.push([-1, n]);
    }
    pages.forEach((p, n) => {
      this.page(pdf);
      const at = pdf.pages.length - 1;
      if (p.blank) {
        spots.push([]);
        places.push([(places[places.length - 1] || [0])[0], 0]);
        return;
      }
      pdf.textBegin();
      const x = this.leftOf(at);
      let top = this.top;
      const folio = String(n + 1);
      if (p.first) {
        this.printOpening(pdf, p.first, x, top);
        top += p.first.lines * this.L;
        if (!look.quietOpening) this.footFolio(pdf, at, folio);
      } else {
        const ch = chapters[p.chapter];
        const G = this.inGreek;
        const right = G && greekHead(G.title, ch.short === story.title ? '' : ch.short, (n) => greekNumber(n).replace(/ʹ$/, ''));
        this.runningHead(pdf, at, folio, (G && (G.author || right)) || (look.headLeft === 'author' ? story.author || story.title : story.short || story.title), right || ch.short || story.title);
      }
      const s = p.side ? p.side.flatMap((c, q) => this.printRows(pdf, c, x + q * (this.M + this.gutter), top)) : this.printRows(pdf, p, x, top);
      if (look.catchword) {
        const w = this.firstWord(pages[n + 1]);
        if (w) this.putWords(pdf, this.one(w, 0, this.S), x + this.F, this.top + (this.N + 0.86) * this.L, 'r');
      }
      pdf.textEnd();
      if (pdf.at.touch.length) {
        // (a rubricator went over the page with a red pen)
        pdf.ink(look.red);
        for (const [a, y] of pdf.at.touch) pdf.line([[a, y - 0.66 * this.S], [a + 0.05 * this.S, y - 0.08 * this.S]], 0.06 * this.S);
      }
      spots.push(s);
      places.push(s.length ? [p.first ? p.from : s[0][0], p.first ? 0 : s[0][1]] : [p.from, 0]);
    });
    if (!only && pdf.pages.length % 2) {
      this.page(pdf);
      spots.push([]);
      places.push([blocks.length, 0]);
    }
    if (front) pdf.labels.push({ from: 0, style: 'r', start: 1 });
    pdf.labels.push({ from: front, style: 'D', start: 1 });
    pdf.outline = contents.filter((c) => c.depth < 3).slice(0, 2000).map((c) => ({ title: c.title.slice(0, 200), page: c.page + front, depth: c.depth }));
    // (no step of the tree may be left out)
    let d = -1;
    for (const o of pdf.outline) d = o.depth = Math.min(o.depth, d + 1);
    // (all places are told by the story's own count of its blocks)
    // (a book of its front matter alone, with no body yet, has no blocks to count)
    const src = (i) => (i < 0 ? i : blocks[i] ? blocks[i].src : (story.blocks[story.blocks.length - 1]?.src ?? -1) + 1);
    for (const q of places) {
      if (blocks[q[0]] && blocks[q[0]].extra) q[1] = blocks[q[0]].top ? 0 : 1e9;
      q[0] = src(q[0]);
    }
    const noted = ([i, at, ...w]) => {
      const [id, q, lead] = blocks[i].noteOf;
      return [this.noteNumber(id, q), Math.max(0, at - lead), ...w];
    };
    spots.forEach((q, n) => (spots[n] = q.filter((w) => !blocks[w[0]] || !blocks[w[0]].extra || (blocks[w[0]].noteOf && this.noteNumber(...blocks[w[0]].noteOf))).map((w) => (blocks[w[0]] && blocks[w[0]].noteOf ? noted(w) : [src(w[0]), ...w.slice(1)]))));
    for (const c of contents) c.i = src(c.i);
    if (this.fromRight) this.turnRound(pdf, places, spots, contents, front);
    return { pdf, places, spots, contents, front, pages: pdf.pages.length, rtl: this.fromRight };
  }

  /** A book read from the right: its pages, printed mirrored (Pdf.mirror), in the order they lie in from the left, the first
   *  one last (as columns.js has them, and the app). */
  turnRound(pdf, places, spots, contents, front) {
    const N = pdf.pages.length;
    pdf.pages.reverse();
    places.reverse();
    spots.reverse();
    for (const q of spots) for (const w of q) [w[2], w[3]] = [this.W - w[3], this.W - w[2]];
    for (const o of pdf.outline) o.page = N - 1 - o.page;
    for (const c of contents) c.page = N - 1 - (c.page + front);
    pdf.labels = pdf.pages.map((_, k) => (N - k <= front ? { from: k, style: 'r', start: N - k } : { from: k, style: 'D', start: N - k - front }));
  }

  /** What to call a text that begins without a heading: its title, unless what comes first is only a dedication or the like. */
  nameOver(end) {
    const { story } = this;
    const { blocks } = story;
    const G = this.inGreek;
    const name = ((G && G.title) || story.title || '').trim();
    let n = 0;
    for (let i = 0; i < end && n < 1500; i++) if (blocks[i].runs) n += plainOf(blocks[i].runs).length;
    if (!name || name.length > 90 || (end < blocks.length && n < 1500)) return '';
    const said = plainOf((blocks[0] && blocks[0].runs) || []).trim().toLowerCase();
    return said === name.toLowerCase() ? '' : name;
  }

  /** A chapter's heading, at the head of its first page: { lines (of the grid), parts }. */
  opening(heads) {
    const { look, S, L, M } = this;
    const o = look.opening;
    const parts = [];
    let y = o.sink * L;
    heads.forEach((h, q) => {
      const text = plainOf(h.runs);
      if (!text) return;
      // “CHAPTER IV” over the chapter's name
      const number = /^(?:(?:chapter|book|part|section|kapitel|buch|teil|theil|abschnitt|chapitre|livre|partie|capitolo|libro|parte|liber|caput)\s+)?(?:[ivxlcdm]+|\d+|[a-z]+)\.?$/i.test(text) && text.length < 26 && (heads.length > 1 || /^(chapter|book|part|kapitel|buch|\d|[ivxlcdm]+\.?$)/i.test(text));
      let st = number && heads.length > 1 && q < heads.length - 1 ? o.number : o.title;
      if (this.loud(h.runs, st)) st = { ...st, size: Math.max(0.95, st.size * 0.7), i: 0, b: 0, up: 1, track: 0.08 };
      // (a large 1 is a fine thing; “CHAPTER I” that large would outshout the title)
      if (number && q < heads.length - 1 && o.number.size > 2 && text.length > 4) st = { ...st, size: Math.min(st.size, 1.05), after: 0.5 };
      const long = text.length > 70 ? 0.8 : text.length > 34 ? 0.9 : 1;
      const size = S * st.size * long;
      const flags = (st.up ? UP | LNUM : 0) | (st.sc ? SC : 0) | (st.i ? I : 0) | (st.b ? B : 0) | (st.d ? DISP | LNUM : 0);
      const runs = h.runs.map((r) => (r.n ? r : { ...r, s: ((r.s || 0) & I ? (st.i ? 0 : st.up ? 0 : I) : 0) | flags }));
      const ls = this.tracked(runs, size, M * (o.left ? 1 : 0.88), st.track || 0, !o.left);
      const lead = Math.max(L, size * 1.22);
      for (const l of ls) {
        y += lead;
        parts.push({ l, y });
      }
      y += (q < heads.length - 1 ? st.after ?? 0.8 : 0) * L;
    });
    let mark = null;
    if (o.rule) {
      y += 0.95 * L;
      mark = { kind: o.rule, y };
    }
    y += o.after * L;
    return { lines: Math.min(this.N - 4, Math.ceil(y / L - 0.15)), parts, mark, notes: heads.flatMap((h) => h.runs.filter((r) => r.n).map((r) => r.n)) };
  }

  printOpening(pdf, o, x, top) {
    pdf.ink(this.look.red || this.look.ink);
    for (const { l, y } of o.parts) this.putWords(pdf, l, this.look.opening.left ? x : x + this.M / 2, top + y, this.look.opening.left ? 'l' : 'c');
    pdf.ink(this.look.ink);
    if (o.mark && o.mark.kind === 'full') pdf.textEnd(), pdf.line([[x, top + o.mark.y - 0.3 * this.S], [x + this.M, top + o.mark.y - 0.3 * this.S]], 0.5), pdf.textBegin();
    else if (o.mark && o.mark.kind === 'bar') bar(pdf, x, top + o.mark.y - 0.4 * this.S, 3.4 * this.S, 0.42 * this.S);
    else if (o.mark) ornament(pdf, o.mark.kind, this.look.opening.left ? x + 0.1 * this.M : x + this.M / 2, top + o.mark.y - 0.3 * this.S, this.S, this);
  }

  // ---------------------------------------------------------------- the first leaves
  /** Half-title, title page, what the book says of itself, contents. Returns how many pages. */
  front(pdf, contents) {
    const { look, S, L } = this;
    const G = this.inGreek;
    const story = G && G.title ? { ...this.story, title: G.title, short: G.title, subtitle: this.story.title === G.title ? this.story.subtitle : this.story.title, author: G.author || this.story.author } : this.story;
    const M = this.F;
    // MyLike articles: the title page stands centred on the paper, title, byline and cover alike
    const t = story.coverIm ? { ...look.title, left: 0 } : look.title;
    // MyLike articles: the title (and its cover) may stand on a broader block than the text's measure
    const MW = story.coverIm ? Math.max(M, this.W - 16 * MM) : M;
    const dx = t.left ? -(MW - M) / 2 : 0;
    const mid = (n) => this.leftOf(n) + (t.left ? 0 : M / 2);
    const how = t.left ? 'l' : 'c';
    const face = (t.d ? DISP | LNUM : 0) | (t.b ? B : 0);
    const whole = look.front !== 'title';
    const say = (text, style, size, track, y, most = 0.96, lead = 1.3, width = M, off = 0) => {
      if (look.fixed) [size, lead] = [S, look.lead];
      const n = pdf.pages.length - 1;
      const ls = this.tracked([{ t: text, s: style }], size, width * most, track, !t.left);
      for (const l of ls) {
        this.putWords(pdf, l, mid(n) + off, y, how);
        y += size * lead;
      }
      return y - size * lead;
    };
    const caps = t.up ? UP | LNUM : 0;
    // half-title
    if (whole) {
      this.page(pdf);
      pdf.textBegin();
      say(story.short || story.title, caps | face, S * 1.12, t.track || 0, this.top + this.N * L * 0.24, 0.8);
      pdf.textEnd();
      this.page(pdf);
    }
    // the title page: every line in its own size, as long as it is important
    this.page(pdf);
    if (look.frame) frame(pdf, this, pdf.pages.length - 1);
    pdf.textBegin();
    const H = this.N * L;
    const top = this.top - 0.8 * L;
    const long = story.title.length;
    const big = S * t.size * (long > 90 ? 0.62 : long > 55 ? 0.72 : long > 30 ? 0.84 : long < 12 ? 1.18 : 1) * (story.coverIm ? 0.8 : 1);
    // MyLike: the work's date follows the author's name on the same line
    const byline = [story.author, story.dateText].filter(Boolean).join(' · ');
    let y = top + H * t.at;
    // MyLike: a title page with its cover sits in the middle of the paper, the margins above and below alike
    if (story.coverIm && story.coverIm.w > 0 && story.coverIm.h > 0 && !t.authorFirst && !story.subtitle) {
      const bt = big * 1.32;
      const bL = S * 1.32 * 1.3;
      const nT = this.tracked([{ t: story.title, s: caps | face }], big, MW, t.track || 0, true).length || 1;
      const nB = byline ? this.tracked([{ t: byline, s: caps }], S * 1.32, M * 0.96, (t.track || 0) * 1.1, true).length : 0;
      const coverH = (M * story.coverIm.h) / story.coverIm.w;
      const contentH = (nT - 1) * bt + (byline ? 1.8 * L : 0) + (nB ? (nB - 1) * bL : 0) + 1.4 * L + coverH;
      y = Math.max(6 * MM + 0.8 * big, (this.H - contentH) / 2 + 0.4 * big);
    }
    if (story.author && t.authorFirst) {
      y = say(byline, caps, S * 1.25, (t.track || 0) * 1.2, y);
      y += 2.6 * L + big * 0.5;
    }
    if (t.bar) bar(pdf, mid(2), y - big * 1.9, M, S * 0.8);
    y = say(story.title, caps | face, big, t.track || 0, y, 1, t.left ? 1.16 : 1.32, MW, dx);
    if (story.subtitle) {
      y += 0.6 * big + 1.5 * L;
      y = say(story.subtitle, t.subI ? I : caps, S * (t.subI ? 1.22 : 1.02), t.subI ? 0.01 : (t.track || 0) * 0.8, y, 0.82, 1.4, MW, dx);
    }
    if (story.author && !t.authorFirst) {
      y += (story.coverIm ? 1.8 : 2.4) * L;
      if (t.by && t.by[this.tongue]) y = say(t.by[this.tongue], SC, S * 0.86, 0.06, y) + 1.5 * L;
      y = say(byline, caps, S * 1.32, (t.track || 0) * 1.1, y);
    }
    for (const o of story.others || []) {
      y += 1.7 * L;
      y = say(o, I, S * 1.02, 0.01, y, 0.8);
    }
    const foot = top + H * 0.985;
    const imprint = [story.place, story.publisher].filter(Boolean);
    // MyLike: the article's own cover picture, under the title and its author
    const cover = story.coverIm;
    if (cover && cover.w > 0 && cover.h > 0) {
      const iy = y + 1.4 * L;
      // MyLike: the cover stands as wide as the text's measure and may run down to the foot of the sheet
      const low = story.year || imprint.length ? foot - 5 * L : this.H - 6 * MM;
      const room = low - iy;
      if (room > 20 * L) {
        const wMax = M;
        const hMax = room;
        const k = Math.min(wMax / cover.w, hMax / cover.h);
        const pw = cover.w * k;
        const ph = cover.h * k;
        const n0 = pdf.pages.length - 1;
        const px = t.left ? mid(n0) + dx : mid(n0) - pw / 2;
        pdf.textEnd();
        pdf.image(cover, px, iy, pw, ph);
        pdf.textBegin();
        y = iy + ph;
      }
    }
    if (foot - y > 7 * L && !t.left) ornament(pdf, t.device, mid(2), y + (foot - y) * 0.46, S * 1.5, this);
    let fy = foot;
    if (story.year) {
      say(String(story.year), LNUM, S * 1.02, 0.06, fy);
      fy -= 1.45 * L;
    }
    if (imprint.length) say(imprint.join(' · '), caps || SC, S * 0.88, 0.09, fy);
    pdf.textEnd();
    // its back: what it was set from
    this.page(pdf);
    pdf.textBegin();
    const small = look.fixed ? S : S * 0.8;
    const lines = [];
    // (a line or two stand in the middle; more is read, and set for it)
    for (const p of story.rights || []) lines.push(...this.set([{ t: p }], { size: small, width: M * 0.8, center: p.length < 240, hyph: p.length >= 240 }), null);
    lines.push(...this.set([{ t: this.colophon() }], { size: small, width: M * 0.7, center: true }));
    const most = Math.floor(H / (small * 1.28));
    while (lines.length) {
      // (more than a page has room for goes on over the next)
      const part = lines.splice(0, lines.length > most ? most : lines.length);
      while (part.length && !part[0]) part.shift();
      let ly = lines.length ? this.top : this.top + H - (part.length - 1) * small * 1.28;
      for (const l of part) {
        if (l) this.putLine(pdf, { ...l, x: this.leftOf(pdf.pages.length - 1) + (M - l.len * l.size) / 2, y: ly, last: l.center || l.last, justify: !l.center });
        ly += small * 1.28;
      }
      pdf.textEnd();
      if (lines.length) {
        this.page(pdf);
        pdf.textBegin();
      }
    }
    // contents
    // (what stands before the text has no place in them, nor they in themselves)
    const list = contents.filter((c) => c.title && !/^\W*(?:(?:table of )?contents|inhalt(?:sverzeichnis|sübersicht)?|sommaire|table des matières|indice|índice|(?:half[- ]?)?title(?:[- ]?page)?|(?:haupt|schmutz)?titel(?:seite|blatt)?|copyright(?: page| notice)?|impressum|cover|umschlag|colophon|landmarks|扉页|版权页?|插页|封面|目录|目錄)\W*$/iu.test(c.title) && c.title.trim().toLowerCase() !== story.title.split(/[:—]/)[0].trim().toLowerCase());
    const chapters = list.filter((c) => !c.inner);
    const shown = list.length <= 160 ? list : chapters;
    // (“The Religious Life. 108”: the number of its first section is only said if the next one is listed too)
    shown.forEach((c, k) => {
      const next = shown[k + 1];
      if (!c.heads || c.heads.length < 2 || !NUMBER.test(c.heads[c.heads.length - 1]) || c.heads.every((t) => NUMBER.test(t))) return;
      if (!next || !(next.heads || [next.title]).some((t) => NUMBER.test(t)) || (next.heads || []).length > 1) c.title = c.title.replace(/[.\s]+[^\s.]+[.\s]*$/, '');
    });
    if (whole && (chapters.length > 1 || list.length > 3)) this.contentsPages(pdf, shown);
    if (pdf.pages.length % 2) this.page(pdf);
    return pdf.pages.length;
  }

  colophon() {
    const { story, look } = this;
    if (this.fromRight) return ''; // (its letters are not those the style is named for)
    const names = { en: 'Set in', de: 'Gesetzt aus der', fr: 'Composé en', it: 'Composto in', es: 'Compuesto en' };
    const a = names[this.tongue] || names.en;
    if (typeof look.typeName === 'object') return look.typeName[this.tongue] || look.typeName.en;
    return look.typeName && !look.han ? `${a} ${look.typeName}` : '';
  }

  contentsPages(pdf, list) {
    const { look, S, L } = this;
    const M = this.F;
    const words = { de: 'Inhalt', en: 'Contents', fr: 'Table des matières', it: 'Indice', es: 'Índice', la: 'Index capitum', grc: 'Περιεχόμενα', el: 'Περιεχόμενα', zh: '目錄', he: 'תוכן העניינים', ar: 'المحتويات', fa: 'فهرست', ur: 'فہرست', yi: 'אינהאַלט' };
    const word = words[this.tongue] || 'Contents';
    const o = look.opening;
    const flat = Math.min(...list.map((c) => c.depth));
    const rows = [];
    const numW = this.type.width('000', 0) * S + 0.6 * S;
    for (const c of list) {
      const d = Math.min(3, c.depth - flat);
      const size = S * (c.inner ? 0.92 : 0.98) * (/\p{Ll}{2}/u.test(c.title) || !/\p{Lu}{4}/u.test(c.title) || look.noCaps ? 1 : 0.87);
      const x = d * 1.5 * S;
      const top = !d && list.some((q) => q.depth > flat);
      const items = this.items([{ t: c.title, s: top && !isGreek(c.title) && !look.lower && !look.noSmall ? SC : 0 }], { justify: false, hyph: false });
      const len = (M - x - numW - 1.4 * S) / size;
      const ls = fill(items, (k) => len - (k ? 1.4 : 0));
      ls.forEach((ln, k) => rows.push({ items, ln, size, x: x + (k ? 1.4 * size : 0), len: len - (k ? 1.4 : 0), page: k === ls.length - 1 ? c.page + 1 : null, keep: k < ls.length - 1, gap: top && k === 0 && rows.length ? 0.45 : 0 }));
    }
    let k = 0;
    let first = true;
    // (a line or two too many are brought in, rather than carried over to a page of their own)
    const room = this.N - 5.6;
    const tall = rows.reduce((h, r) => h + 1 + r.gap, 0);
    const pace = tall > room && tall < 1.12 * room ? room / tall : 1;
    while (k < rows.length) {
      const n = pdf.pages.length;
      this.page(pdf);
      pdf.textBegin();
      const x = this.leftOf(n);
      let y = this.top;
      if (first) {
        const st = { ...o.title, size: Math.min(o.title.size, 1.3) };
        const l = this.tracked([{ t: word, s: (st.up ? UP | LNUM : 0) | (st.sc ? SC : 0) | (st.i ? I : 0) | (st.d ? DISP : 0) }], S * st.size, M, st.track || (o.left ? 0 : 0.04))[0];
        y += 3 * L;
        this.putWords(pdf, l, o.left ? x : x + M / 2, y, o.left ? 'l' : 'c');
        y += 2.6 * L;
      } else {
        this.runningHead(pdf, n, roman(n + 1), word, word);
        y += 0.8 * L;
      }
      const end = this.top + this.N * L;
      while (k < rows.length && y < end + 1) {
        const r = rows[k++];
        y += r.gap * L * pace;
        const [, b] = this.putLine(pdf, { ...r, x: x + r.x, y, last: true, justify: false });
        if (r.page) {
          const f = this.one(String(r.page), look.folioLining ? LNUM : 0, S * 0.98);
          this.putWords(pdf, f, x + M, y, 'r');
          if (look.leaders) {
            const dot = this.type.shape('.', 0).runs[0];
            const step = 0.78 * S;
            const to = x + M - f.w * f.size - 0.7 * S;
            const g = [];
            const xs = [];
            for (let q = Math.floor(to / step) * step; q > b + 0.6 * S; q -= step) xs.unshift(q);
            for (const q of xs) g.push(dot.g[0]);
            if (g.length > 1) pdf.run(dot.face, S * 0.9, 0, y, g, xs, xs.map(() => ''));
          }
        }
        y += L * pace;
      }
      if (first) this.footFolio(pdf, n, roman(n + 1));
      pdf.textEnd();
      first = false;
    }
  }
}

/** Dashes two and three ems long (“the late Dean of ⸻”), which hardly any typeface has: made of single ones. */
function dashed(story) {
  const LONG = /[\u2e3a\u2e3b]/;
  const runs = (rs) => (rs && rs.some((r) => r.t && LONG.test(r.t)) ? rs.map((r) => (r.t ? { ...r, t: r.t.replace(/\u2e3a/g, '\u2014\u2014').replace(/\u2e3b/g, '\u2014\u2014\u2014') } : r)) : rs);
  const block = (b) => ({ ...b, ...(b.runs && { runs: runs(b.runs) }), ...(b.cap && { cap: runs(b.cap) }), ...(b.rows && { rows: b.rows.map((r) => r.map((c) => ({ ...c, runs: runs(c.runs) }))) }) });
  const said = (b) => [b.runs, b.cap, ...(b.rows || []).flat().map((c) => c.runs)].some((rs) => rs && rs.some((r) => r.t && LONG.test(r.t)));
  const all = [...story.blocks, ...[...(story.notes || new Map()).values()].flat()];
  if (!all.some(said)) return story;
  return { ...story, blocks: story.blocks.map(block), notes: new Map([...story.notes].map(([id, bs]) => [id, bs.map(block)])) };
}

/** A chapter's large first letter: a Greek one keeps its breathing and its accent (Ὅτι). */
const initialOf = (c, has) => {
  const full = isGreek(c) ? c.normalize('NFD').replace(/[\u0308\u0345]/g, '').normalize('NFC').toUpperCase() : '';
  return [...full].length === 1 && has(full) ? full : upperFirst(c);
};
const upperFirst = (c) => (isGreek(c) ? c.normalize('NFD').replace(/[\u0300\u0301\u0342\u0308\u0345]/g, '').normalize('NFC').toUpperCase() : c.toUpperCase());
export { WIDE };
