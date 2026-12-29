// A case of type: a face file (tools/type/fonts.py) opened, and words set from it. A word is a row of sorts, each with its
// place: ligatures made, pairs kerned, small capitals and old-style figures taken where they are asked for. (That ink
// spreads on paper, and no two letters are alike, is seen to when a page is drawn, as for any PDF: press.js.)

import { greekNumber } from './letters.js';
import { OURS, RTL, goesRight, seen } from './rtl.js';
const dec = new TextDecoder();

export async function inflate(bytes, how = 'gzip') {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(how))).arrayBuffer());
}

/** What the words are to look like (added up). */
export const I = 1; // italic
export const B = 2; // bold
export const SC = 4; // small capitals for small letters
export const UP = 8; // capitals
export const SUP = 16; // superior
export const SUB = 32;
export const LNUM = 64; // figures as high as capitals
export const WIDE = 128; // spaced out
export const DISP = 256; // the face for headings, where a book has one of its own
export const INIT = 512; // … and for its initials
export const ANTIQUA = 1024; // a foreign word among blackletter: in roman type

const num = (o) => new Map(Object.entries(o || {}).map(([k, v]) => [+k, v]));

export class Face {
  constructor(name, meta, ttf) {
    this.name = name;
    this.ttf = ttf;
    this.upem = meta.upem;
    this.asc = meta.asc / meta.upem;
    this.desc = meta.desc / meta.upem;
    this.xh = meta.xh / meta.upem;
    this.cap = meta.cap / meta.upem;
    this.map = num(meta.map);
    this.adv = meta.adv;
    this.sc = num(meta.sc);
    this.os = num(meta.os);
    this.sup = num(meta.sup);
    this.liga = new Map();
    for (const [k, g] of Object.entries(meta.liga)) {
      const p = k.split(' ').map(Number);
      let t = this.liga.get(p[0]);
      if (!t) this.liga.set(p[0], (t = []));
      t.push([p, g]);
    }
    for (const t of this.liga.values()) t.sort((a, b) => b[0].length - a[0].length);
    // a face that was written: other ways a letter was made; the stroke into a word, which letters take it, which run on by
    // themselves; how a letter ends a line; signs for lines that run downwards
    this.alt = num(meta.alt);
    this.lead = meta.lead;
    this.into = meta.into && new Set(meta.into);
    this.out = new Set(meta.out);
    this.fina = num(meta.fina);
    this.vert = num(meta.vert);
    this.kernTables = meta.kern;
    this.marks = meta.marks || null; // (vowel signs: { letter: { sign: [x, y] } })
    this.kerns = new Map();
  }

  has(cp) {
    return this.map.has(cp);
  }

  kern(a, b) {
    const key = a * 65536 + b;
    let v = this.kerns.get(key);
    if (v !== undefined) return v;
    v = 0;
    for (const look of this.kernTables) {
      for (const s of look) {
        if (s.p) {
          const x = s.p[a + ' ' + b];
          if (x === undefined) continue;
          v += x;
          break;
        }
        const c = s.a[a];
        if (c === undefined) continue;
        v += s.v[c]?.[s.b[b] || 0] || 0;
        break;
      }
    }
    this.kerns.set(key, v);
    return v;
  }
}

const opened = new Map();
/** The face `name`, fetched once. `read(name)` gives the file's bytes. */
export function openFace(name, read) {
  let p = opened.get(name);
  if (!p) {
    p = (async () => {
      const b = await inflate(await read(name));
      const n = new DataView(b.buffer, b.byteOffset).getUint32(0, true);
      return new Face(name, JSON.parse(dec.decode(b.subarray(4, 4 + n))), b.slice(4 + n));
    })();
    opened.set(name, p);
    p.catch(() => opened.delete(name));
  }
  return p;
}

/** The same word by another sign, where a face has only that. */
export const OTHER = new Map([...'爲為顔顏讬託昬昏飈飆麏麇釒金絶絕衆眾羣群峯峰逈迥裏裡床牀啓啟强強说說秘祕叙敘减減决決凉涼净淨况況鉤鈎卻却厩廄'.matchAll(/(.)(.)/gu)].flatMap(([, a, b]) => [[a.codePointAt(0), b.codePointAt(0)], [b.codePointAt(0), a.codePointAt(0)]]));
/** Chinese signs, and what stands among them. */
export const isHan = (c) => (c >= 0x2e80 && c < 0xa000) || (c >= 0xf900 && c < 0xfb00) || (c >= 0xfe30 && c < 0xfe50) || (c >= 0xff00 && c < 0xfff0) || (c >= 0x20000 && c < 0x32000);
/** Chinese signs in a book that isn't: brackets an editor put round a word, a wide hyphen. */
export const LATIN = new Map([[0x3008, 0x27e8], [0x3009, 0x27e9], [0x2329, 0x27e8], [0x232a, 0x27e9], [0xff0d, 0x2d]]);
const isGreek = (c) => (c >= 0x370 && c < 0x400) || (c >= 0x1f00 && c < 0x2000);
// small capitals of a face without them: capitals, a little smaller
const SMALL = 0.78;
const STOPS = new Set(Array.from('.,;·’-–—', (c) => c.codePointAt(0)));
const RAISE = { sup: 0.36, size: 0.62 };

/**
 * The faces an edition is set in: roman, italic, bold, a Greek of its own, and what stands in where a sign is missing.
 */
export class Case {
  constructor({ r, antiqua = null, typed = false, i, b, d = null, db = null, greek = null, greekScale = 1, spare = [], han = null, kai = null, init = null, plain = false, holes = '', roman = false, mono = false, chinese = false }) {
    this.chinese = chinese;
    this.r = r;
    this.antiqua = antiqua;
    this.typed = typed; // (one size, and capitals for small ones)
    this.i = i || r;
    this.b = b || r;
    this.d = d;
    this.db = db || d;
    this.greek = greek;
    this.greekScale = greekScale;
    this.spare = spare;
    this.init = init;
    this.plain = plain; // (no letters joined)
    this.han = han; // (sign → the pack it is in)
    this.kai = kai || han;
    this.words = new Map();
    this.missing = new Map();
    this.holes = new Set([...holes].map((c) => c.codePointAt(0))); // (signs the face has only a black box for)
    this.mono = mono; // (Greek with one kind of accent)
    this.roman = roman; // (its figures are letters: numbers are written xiiij)
  }

  faceFor(cp, style) {
    if (style & INIT && this.init && this.init.has(cp)) return this.init;
    if (this.han && (isHan(cp) || this.hanToo)) {
      const f = (style & I ? this.kai : this.han).get(cp) || this.han.get(cp);
      if (f) return f;
    }
    if (style & ANTIQUA && this.antiqua && this.antiqua.has(cp)) return this.antiqua;
    const own = style & DISP && this.d ? (style & B ? this.db : this.d) : style & B ? this.b : style & I ? this.i : this.r;
    if ((isGreek(cp) || (this.porson && STOPS.has(cp))) && this.greek && !(style & B) && this.greek.has(cp)) return this.greek;
    const has = (f) => f.has(cp) && !this.holes.has(cp);
    if (has(own)) return own;
    if (has(this.r)) return this.r;
    if (this.greek && this.greek.has(cp)) return this.greek; // (no bold of its own: it is set a little wider, below)
    const spare = this.spare.filter((f) => f.has(cp));
    return spare.find((f) => style & B && /-b$/.test(f.name)) || spare.find((f) => !/^(?:hebrew|arabic)-b$/.test(f.name)) || spare[0] || null;
  }

  /**
   * A piece of a word: { runs: [{ face, size (of the text's), rise, g: [sort…], x: [where it starts, em], t: [what it says] }], w }.
   * Kept, for the same word comes again and again.
   */
  shape(text, style, track = 0, way = '') {
    if (this.typed && style & SC) style = (style & ~SC) | UP;
    if (this.noCaps) style &= ~(UP | SC); // (nobody can read blackletter in capitals, and nobody set it so)
    const key = way + (track ? track + '|' : '') + style + '\u0000' + text;
    let s = this.words.get(key);
    if (s) return s;
    s = this.make(text, style, track, way);
    if (this.words.size > 60000) this.words.clear();
    this.words.set(key, s);
    return s;
  }

  // (way, in a book read from the right: 'l', this stands among Latin words, 'r', among the others. Case.fromRight)
  make(text, style, track, way) {
    const runs = [];
    let run = null;
    let w = 0;
    let prev = -1;
    if (style & WIDE) track += 0.11;
    this.porson = this.greek && this.greek.name === 'porson-r' && !(style & B) && /[\u0370-\u03ff\u1f00-\u1fff]/.test(text); // (its own stops after its own letters)
    if (this.fromRight) style |= LNUM; // (figures as high as the letters around them)
    const put = (face, g, size, rise, says, more = 0) => {
      if (!run || run.face !== face || run.size !== size || run.rise !== rise) {
        run = { face, size, rise, g: [], x: [], t: [] };
        runs.push(run);
        prev = -1;
      }
      if (face.into && face.into.has(g) && !face.out.has(prev)) {
        run.g.push(face.lead);
        run.x.push(w);
        run.t.push('');
        w += (face.adv[face.lead] / face.upem) * size;
        prev = -1;
      }
      if (prev >= 0) w += (face.kern(prev, g) / face.upem) * size;
      run.g.push(g);
      run.x.push(w);
      run.t.push(says);
      w += ((face.adv[g] || 0) / face.upem) * size + track + more;
      prev = g;
    };
    if (RTL.test(text) || way === 'r' || (this.fromRight && way !== 'l' && !goesRight(text) && /[^\p{N}]/u.test(text))) {
      // (each sign says its letter, one that stands for two the second first: whoever reads the page turns all of it back)
      track = 0; // (its letters hang together)
      let kind = '';
      seen(text.normalize('NFC')).forEach((u) => {
        const cp = u.c.codePointAt(0);
        const f = this.faceFor(cp, style) || this.faceFor(0x25a1, style);
        if (!f) return;
        const g = f.map.get(f.map.has(cp) ? cp : 0x25a1);
        // (stops, brackets and figures by themselves: each piece is read in its own way)
        const now = OURS.test(u.c) ? 'r' : /[\p{L}\p{N}]/u.test(u.c) ? 'n' : '';
        if (this.fromRight && (!now || now !== kind)) run = null;
        kind = now;
        put(f, g, 1, 0, Array.from(u.says).filter((c) => !(u.marks || []).includes(c)).reverse().join(''));
        // (its vowel signs: each where the letter, or the sign put there before, has a place for it)
        const x = run.x[run.x.length - 1];
        let on = [g, 0, 0];
        let signs = 0;
        // (what doubles a letter stands next to it, its vowel over that)
        for (const c of (u.marks || []).sort((a, b) => (b === '\u0651') - (a === '\u0651'))) {
          const m = f.map.get(c.codePointAt(0));
          if (m === undefined || !f.marks) continue;
          const over = f.marks[on[0]] && f.marks[on[0]][m];
          const at = on[0] !== g && over ? [on[1] + over[0], on[2] + over[1]] : (f.marks[g] && f.marks[g][m]) || [(f.adv[g] - f.adv[m]) / 2, 0];
          // (written down before the letter, the last first: turned back, they come after it)
          run.up ||= [];
          const n = run.g.length - 1 - signs++;
          for (const [k, v] of [['g', m], ['x', x + at[0] / f.upem], ['t', c]]) run[k].splice(n, 0, v);
          for (let q = run.up.length; q < n; q++) run.up.push(0);
          run.up.splice(n, 0, at[1] / f.upem);
          if (over || on[0] === g) on = [m, at[0], at[1]];
        }
      });
      return { runs: this.fromRight ? runs.reverse() : runs, w }; // (written down in the order they are read in)
    }
    const said = Array.from(text.normalize('NFC'));
    const chars = this.mono && /[\u0370-\u03ff\u1f00-\u1fff]/.test(text) ? oneAccent(said) : said;
    for (let k = 0; k < chars.length; k++) {
      if (this.roman && /\d/.test(chars[k])) {
        let e = k;
        while (e < chars.length && /\d/.test(chars[e])) e++;
        const n = chars.slice(k, e).join('');
        const greek = this.roman === 'greek';
        const letters = +n > 0 && +n < (greek ? 10000 : 4000) && n[0] !== '0' ? (greek ? greekNumber(+n) : romanJ(+n)) : '';
        const f = letters ? this.r : this.spare.find((x) => x.has(0x30)) || this.r;
        // (what it says is still the number)
        if (letters) [...letters].forEach((c, q) => {
          put(f, f.map.get(c.codePointAt(0)), 1, 0, q ? '' : n);
          if (greek) put(f, f.map.get(0x305), 1, 0, ''); // (the line over a number)
        });
        else for (const c of n) put(f, f.map.get(c.codePointAt(0)), 1, 0, c);
        k = e - 1;
        continue;
      }
      let ch = chars[k];
      const says = ch === 'ſ' ? 's' : said[k];
      let cp = ch.codePointAt(0);
      if (cp === 0xad || cp === 0x200b || cp === 0x2060 || cp === 0xfeff || (cp >= 0xfe00 && cp < 0xfe10)) continue;
      if (!this.chinese && LATIN.has(cp)) cp = LATIN.get(cp);
      if (cp === 0x2009 || cp === 0x200a) {
        w += 0.16;
        continue;
      }
      if (cp === 0xa0 || cp === 0x202f) cp = 0x20;
      let size = 1;
      let rise = 0;
      if (style & UP) {
        const up = upper(ch);
        if (up !== ch) {
          for (const c of up) this.one(c.codePointAt(0), style, put, 1, 0, up.length > 1 ? c.toLowerCase() : says); // (ß: s, s)
          continue;
        }
      }
      if (style & SC) {
        const up = upper(ch);
        if (up !== ch) {
          const f = this.faceFor(cp, style);
          const g = f && f.map.get(cp);
          const small = f && f.sc.get(g);
          if (small !== undefined && small !== null) {
            put(f, small, 1, 0, says);
            continue;
          }
          for (const c of up) this.one(c.codePointAt(0), style, put, SMALL, 0, up.length > 1 ? c.toLowerCase() : says);
          continue;
        }
      }
      if (style & (SUP | SUB)) {
        const f = this.faceFor(cp, style);
        const g = f && f.map.get(cp);
        const own = style & SUP && f && !/^basker/.test(f.name) ? f.sup.get(g) : undefined; // (Baskerville's own are too small to read)
        if (own !== undefined) {
          put(f, own, 1, 0, says);
          continue;
        }
        size = this.typed ? 1 : RAISE.size;
        rise = style & SUP ? RAISE.sup : -0.13;
      }
      this.one(cp, style, put, size, rise, says);
    }
    if (!track && !this.plain) for (const r of runs) this.join(r);
    // (ligatures shorten a run: the runs after it move up)
    let shift = 0;
    for (const r of runs) {
      if (shift) for (let k = 0; k < r.x.length; k++) r.x[k] += shift;
      shift += r.dx || 0;
    }
    return { runs, w: w + shift - (w ? track : 0) };
  }

  /** For a sign there is no type for, never nothing: another way to write it, or what a printer puts there. [face, sort] */
  stand(cp, style = 0) {
    this.missing.set(cp, (this.missing.get(cp) || 0) + 1);
    for (const c of [OTHER.get(cp), isHan(cp) ? 0x3013 : 0, 0x25a1, 0x3013, 0x2a, 0x3f]) {
      const f = c && c !== cp && this.faceFor(c, style);
      if (f) return [f, f.map.get(c)];
    }
    return [null, 0];
  }

  one(cp, style, put, size, rise, says) {
    let face = this.faceFor(cp, style);
    if (!face) {
      // put together from a letter and its accent; or left out, and counted
      const apart = String.fromCodePoint(cp).normalize('NFD');
      if ([...apart].length > 1 && this.faceFor(apart.codePointAt(0), style)) {
        let first = true;
        for (const c of apart) {
          if (this.faceFor(c.codePointAt(0), style)) this.one(c.codePointAt(0), style, put, size, rise, first ? says : '');
          first = false;
        }
        return;
      }
      const [f, g] = this.stand(cp, style);
      if (f) put(f, g, size, rise, says);
      return;
    }
    let g = face.map.get(cp);
    if (cp >= 0x30 && cp <= 0x39 && !(style & (LNUM | UP))) g = face.os.get(g) ?? g;
    if (face === this.greek) size *= this.greekScale;
    // (Greek has no bold here: it is set wider, as it always was)
    put(face, g, size, rise, says, style & B && face !== this.b && isGreek(cp) ? 0.09 : 0);
  }

  /** f and i cast on one body. */
  join(run) {
    const { face, g, x, t } = run;
    if (!face.liga.size) return;
    let shift = 0;
    for (let k = 0; k < g.length; k++) {
      x[k] += shift;
      const list = face.liga.get(g[k]);
      if (!list) continue;
      for (const [p, lig] of list) {
        if (p.length > g.length - k || p.some((q, m) => g[k + m] !== q)) continue;
        const before = k + p.length < g.length ? x[k + p.length] + shift - x[k] : null;
        const own = ((face.adv[lig] || 0) / face.upem) * run.size;
        if (before === null) {
          const last = k + p.length - 1;
          const was = x[last] + (last > k ? shift : 0) + ((face.adv[g[last]] || 0) / face.upem) * run.size - x[k];
          shift += own - was;
        } else {
          const next = g[k + p.length];
          shift += own + (face.kern(lig, next) / face.upem) * run.size - before;
        }
        g.splice(k, p.length, lig);
        t.splice(k, p.length, t.slice(k, k + p.length).join(''));
        x.splice(k + 1, p.length - 1);
        break;
      }
    }
    run.dx = shift;
  }

  width(text, style, track = 0) {
    return this.shape(text, style, track).w;
  }
}

/** 14 → xiiij, the last of several i drawn down. */
/** Greek with one accent and no breathings, and none on a word of one syllable; sign for sign. */
function oneAccent(chars) {
  const bare = chars.map((c) => c.normalize('NFD'));
  const vowels = bare.filter((c, k) => /^[αεηιουω]/i.test(c) && !(/^[ιυ]/i.test(c) && !/\u0308/.test(c) && k && /^[αεοηυ]/i.test(bare[k - 1]) && !/[\u0300\u0301\u0342]/.test(bare[k - 1]))).length;
  return bare.map((c, k) => (c.length < 2 ? chars[k] : c.replace(/[\u0313\u0314]/g, '').replace(/[\u0300\u0301\u0342]/g, vowels > 1 ? '\u0301' : '').normalize('NFC')));
}

export function romanJ(n) {
  let t = '';
  for (const [v, s] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iiii'], [1, 'i']]) while (n >= v) (t += s), (n -= v);
  return t.replace(/ii$/, 'ij');
}

/** Capitals: Greek ones without accents, as they were set. */
export function upper(ch) {
  const c = ch.codePointAt(0);
  if (isGreek(c)) {
    const iota = /[\u1f80-\u1faf\u1fb2-\u1fb4\u1fb7\u1fbc\u1fc2-\u1fc4\u1fc7\u1fcc\u1ff2-\u1ff4\u1ff7\u1ffc]/.test(ch);
    return ch.normalize('NFD').replace(/[\u0300-\u0307\u0309-\u0345]/g, '').normalize('NFC').toUpperCase() + (iota ? 'Ι' : '');
  }
  return ch === 'ß' ? 'SS' : ch === 'ſ' ? 'S' : ch.toUpperCase();
}
