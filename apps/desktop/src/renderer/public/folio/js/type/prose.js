// Prose as libraries keep it: cut at every place it is quoted by (book, chapter, section, the page of an old edition, even each
// of its lines), and each piece with its number. In a book the text runs on, and the numbers stand where they belong: a book
// opens a page, a chapter's number begins its paragraph, all smaller ones go to the margin and cut nothing.
//
// pieces: [{ path: [{ k: kind or '', n: '12', t: its name, if it has one }], t or runs, who (speaks), go (true: it goes on in the
//   paragraph before, false: it begins one, else what stands there tells), cls }]

import { B, I, LNUM, SUP, WIDE } from './faces.js';
import { greekNumber } from './letters.js';
import { capitals, flat, rolesOf, speakersIn, wordsOf } from './plays.js';

const roman = (n) => ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX'][n % 10].replace(/^/, ['', 'X', 'XX', 'XXX', 'XL', 'L'][Math.floor(n / 10)] || '');
const WORD = { la: { book: 'Liber', letter: 'Epistula', chapter: 'Caput', speech: 'Oratio', poem: 'Carmen' } };
/** What a division with a number is called over it. Greek books go by their letters: Α … Ω in Homer, Αʹ, Βʹ, … elsewhere. */
export const bookName = (story) => (n, kind = 'book') => {
  const x = String(n);
  if (x === 'pr.' || x === 'hyp.') return story.lang === 'grc' ? (x === 'pr.' ? 'Προοίμιον' : 'Ὑπόθεσις') : x === 'pr.' ? 'Preface' : 'Argument';
  if (!/^\d+$/.test(x)) return /\p{L}{3}/u.test(x) ? x[0].toUpperCase() + x.slice(1) : x;
  if (story.lang === 'grc') return +x < 25 && /ὅμηρος|homer/i.test(story.author) ? 'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ'[+x - 1] : +x > 0 && +x < 1000 ? greekNumber(+x).toUpperCase().replace(/[ʹ´'’]?$/, 'ʹ') : x;
  const word = (WORD[story.lang] || {})[kind] || (kind ? kind[0].toUpperCase() + kind.slice(1) : 'Book');
  return `${word} ${/^(?:book|part|act|)$/.test(kind) && +x < 60 ? roman(+x) : x}`;
};

// ------------------------------------------------------------------ what a reference says
/** What nearly all of them begin with (“Apol 17 a”, “in Cael 7 368”, “3b,457,T 5c”) says nothing. */
export function lead(refs) {
  const own = refs.filter((r) => /\d/.test(r));
  if (own.length < 3) return '';
  const count = new Map();
  for (const r of own) {
    const m = r.match(/^(?:\d+[a-z]?,\d+,(?=[TF] ))|^\D*?(?=\d)/);
    const k = m ? m[0] : '';
    count.set(k, (count.get(k) || 0) + 1);
  }
  const [k, n] = [...count].sort((a, b) => b[1] - a[1])[0];
  return k && n > 0.8 * own.length ? k : '';
}
const KIND = { book: 'book', fr: 'fragment', frag: 'fragment', col: 'column', epist: 'letter', ep: 'letter', page: 'page', p: 'page' };
/** “17 a”, “9.1.12”, “S199”, “9 (t)”, “T 5c”, “(50)” → [{ k, n }] */
export function pathOf(ref, before = '') {
  const own = (before && ref.startsWith(before) ? ref.slice(before.length) : ref).replace(/(?<=^|[.\s])Pin\.?(?=[\dt])/, '').replace(/(?<=[\d.,\s]|^)t$/, '(t)');
  const kind = KIND[before.replace(/[^a-z]/gi, '').toLowerCase()] || '';
  const out = [];
  let title = false;
  for (const [, inner, word, num, let1, bare] of own.matchAll(/\(([^()]*)\)|([TFS])\s?(?=\d)|(\d+)\s?[.\s]?([a-eA-F])?(?![\p{L}\d])|(\d+|\p{L}+\d*[*?]*)/gu)) {
    if (inner !== undefined) {
      if (/t$/.test(inner)) title = true;
      else if (/^\d+$/.test(inner)) out.push({ k: 'line', n: inner });
      continue;
    }
    if (word) out.push({ k: 'fragment', n: word, part: 1 });
    else if (num) out.push(out.length && out[out.length - 1].part ? { k: 'fragment', n: `${out.pop().n} ${num}${let1 || ''}` } : { k: let1 ? 'stephanus' : '', n: num + (let1 || '').toLowerCase() });
    else if (/^p+\d+$/.test(bare || '')) out.push({ k: 'page', n: bare.replace(/^p+/, '') });
    else if (bare) out.push({ k: '', n: { pro: 'pr.', hyp: 'hyp.' }[bare] || bare });
  }
  if (out.length && kind) out[0] = { ...out[0], k: out[0].k || kind };
  return Object.assign(out, { title });
}

// ------------------------------------------------------------------ what each level is
// h: it has a heading; p: its number begins a paragraph; m: its number goes to the margin; l: a line of the printed page; 0: nothing
const ROLE = {
  book: 'h', part: 'h', tetralogy: 'h', letter: 'h', oration: 'h', speech: 'h', poem: 'h', ode: 'h', hymn: 'h', homily: 'h', work: 'h', play: 'h', oath: 'h', treatise: 'h', act: 'h',
  chapter: 'p', fragment: 'p', epigram: 'p', aphorism: 'p', entry: 'p', problem: 'p', psalm: 'h',
  section: 'm', subsection: 'm', subchapter: 'm', verse: 'm', paragraph: 'm', page: 'm', column: 'm', stephanus: 'm', bekker: 'm', card: '0', volume: '0', edition: '0', 'dfhg-source': '0',
  line: 'l', 'level-z': 'l', 'level-y': 'm', 'level-r': 'm', 'level-x': '0', 'level-w': '0', 'level-v': '0',
};

/** Which part each level of the paths plays, from what it is called or else from how it counts and how much stands in it. */
function rolesFor(pieces) {
  const deep = Math.max(...pieces.map((x) => x.path.length), 0);
  const long = (x) => (x.t !== undefined ? x.t : wordsOf(x.runs)).length;
  const roles = [];
  let above = 'h';
  for (let k = 0; k < deep; k++) {
    const kinds = new Map();
    for (const x of pieces) if (x.path[k]) kinds.set(x.path[k].k, (kinds.get(x.path[k].k) || 0) + 1);
    const [kind] = [...kinds].sort((a, b) => b[1] - a[1])[0] || [''];
    // (its units: how many, how long, and whether they begin anew where the one above changes)
    let units = 0;
    let steps = 0;
    let letters = 0;
    let turns = 0;
    let anew = 0;
    let last = null;
    let up = null;
    for (const x of pieces) {
      const p = x.path[k];
      const u = x.path.slice(0, k).map((q) => q.n).join('|');
      letters += long(x);
      if (!p) continue;
      if (up !== null && u !== up) {
        turns++;
        if (last !== null && parseInt(p.n, 10) <= Math.min(2, parseInt(last, 10) - 1)) anew++;
      }
      if (last === null || p.n !== last || u !== up) units++, (steps += +p.n === (last === null || u !== up ? 1 : +last + 1) ? 1 : 0);
      [last, up] = [p.n, u];
    }
    const size = letters / Math.max(1, units);
    let role = ROLE[kind];
    // (one and the same all through: the number of the volume, or of the work among its author's)
    if (units === 1 && letters > 0 && deep > k + 1 && !pieces.some((x) => x.path[k] && x.path[k].t)) role = '0';
    if (pieces.lemmas && role === 'm' && k === deep - 1) role = 'p';
    // (a word to every piece: a lexicon; a line of its own over each would be a list of headings)
    const titled = pieces.filter((x) => x.path[k] && x.path[k].t);
    if (titled.length > 40 && size < 900 && titled.reduce((n, x) => n + x.path[k].t.length, 0) / titled.length < 30) role = 'p';
    if (!role) {
      const counts = k > 0 && turns > 0 && anew < 0.5 * turns; // (it keeps counting: a page)
      const finest = k === deep - 1 || pieces.filter((x) => x.path[k + 1]).length < 0.1 * pieces.length;
      if (counts) {
        role = 'm';
        // (what stood above it was its volume)
        if (roles.length) roles[roles.length - 1] = '0';
      } else if (finest && k > 0) role = size > 7000 ? 'h' : size > 1400 ? 'p' : 'm';
      else if (finest) role = size > 9000 ? 'h' : pieces.lemmas || size > 1400 ? 'p' : 'm';
      else role = size > 5000 && above === 'h' ? 'h' : 'p';
    }
    // (a few pieces with a few numbers are no chapters)
    if (role === 'h' && !kind && steps < 0.8 * units) role = 'm';
    // (a book of three lines is none: scraps, epigrams)
    if (role === 'h' && size < 900 && units > 1) role = 'p';
    // (a novel's: each with its name over it)
    const under = above === 'h' || (k > 0 && pieces.filter((x) => x.path[k - 1] && x.path[k - 1].t).length > 0.6 * pieces.length);
    if (role === 'p' && kind === 'chapter' && under && titled.length > 0.6 * pieces.length) {
      const names = new Set(titled.map((x) => x.path[k].t));
      const called = [...names].filter((t) => /^\W*(?:chap(?:ter|\.)|kapitel|capitel|chapitre|cap[ií]t|book|part|scene|act|letter|brief|lettre)\b|^\W*\p{L}+ (?:kapitel|capitel|buch|brief)\b/iu.test(t)).length;
      if (size > (called > 0.7 * names.size ? 500 : 900) && (called > 0.7 * names.size || [...names].reduce((n, t) => n + t.length, 0) / names.size < 60)) role = above = 'h';
    }
    if (role === 'h' && above !== 'h') role = 'p';
    if (role === 'p' && size > 14000 && above === 'h') role = 'h';
    // (what stands in a unit is whole, and short: a maxim, a fragment; the pages of a book end anywhere)
    if (role === 'm' && /^level-/.test(kind) && units > 4 && (size < 260 || pieces.scraps)) {
      let [ends, all, was, now] = [0, 0, null, ''];
      for (const x of [...pieces, null]) {
        const u = x && x.path[k] ? x.path.slice(0, k + 1).map((q) => q.n).join('|') : null;
        if (was !== null && u !== was) (all++, (ends += ended(now) ? 1 : 0));
        if (x) now = x.t !== undefined ? x.t : wordsOf(x.runs);
        was = u;
      }
      if (ends > 0.85 * all) role = 'p';
    }
    // (Lucian's: each little dialogue is named after those who speak in it, its sections stand under that)
    if (k === 0 && k < deep - 1 && units > 1 && titled.length > 0.9 * pieces.length && pieces.some((x) => x.who)) {
      role = 'h';
      if (size < 4000) roles.short = true;
    }
    if (role !== '0') above = role;
    roles.push(role);
  }
  return roles;
}

// ------------------------------------------------------------------ the text, whole again
const said = (runs) => runs.filter((r) => r.t !== undefined && !r.sec).map((r) => r.t).join('');
/** Has a sentence ended here? */
const ended = (t) => /[.!?;·:…]["”»’')\]〉⟩]*\s*$/.test(t) || /["”»]\s*$/.test(t) || !t.trim();
const mark = (n) => [{ t: String(n), s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 }];
const UNDER = /(?:[^\s\u0332]\p{M}*\u0332\p{M}*|\s\u0332)+/gu;

/** As many quotations closed as begun? */
const even = (t) => (t.match(/[“«„]/g) || []).length <= (t.match(/[”»]/g) || []).length;
/** Words a scanner left cut in two (“πολε- μικόν”). In Greek nothing else is written so. */
const whole = (runs, lang, known) => {
  // (cut, and a note or a number in the gap)
  if (/^(?:grc|el|la)$/.test(lang)) for (let i = 0; i < runs.length - 1; i++) {
    if (!runs[i].t || runs[i].sec || !/\p{Ll}\p{M}*[-‐‑]\s*$/u.test(runs[i].t)) continue;
    let k = i + 1;
    while (k < runs.length && (runs[k].t === undefined || runs[k].sec || !runs[k].t.trim())) k++;
    const m = runs[k] && runs[k].t && runs[k].t.match(/^\s*(\p{Ll}[\p{L}\p{M}]*)/u);
    if (!m) continue;
    runs[i] = { ...runs[i], t: runs[i].t.replace(/[-‐‑]\s*$/, m[1]) };
    runs[k] = { ...runs[k], t: runs[k].t.slice(m[0].length) };
  }
  return runs.map((r) => {
    if (!r.t || !/\p{Ll}\p{M}*[-‐‑] \p{Ll}/u.test(r.t)) return r;
    // (in Greek and Latin nothing else is written so; elsewhere, if the text has the word whole in another place)
    if (/^(?:grc|el|la)$/.test(lang)) return { ...r, t: r.t.replace(/(\p{Ll}\p{M}*)[-‐‑] (?=\p{Ll})/gu, '$1') };
    return { ...r, t: r.t.replace(/(\p{L}+)[-‐‑] (\p{Ll}+)/gu, (m, a, b) => (known().has((a + b).toLowerCase()) ? a + b : m)) };
  });
};

/** What is to be spaced out, between two signs no text has: as runs that are. */
export const SPACED = ['\ue010', '\ue011'];
export const spaced = (runs) => (runs.some((r) => r.t && /[\ue010\ue011]/.test(r.t)) ? runs.flatMap((r) => {
  if (!r.t || !/[\ue010\ue011]/.test(r.t)) return [r];
  return r.t.split(/(\ue010[^\ue011]*\ue011?)/).map((t) => ({ ...r, t: t.replace(/[\ue010\ue011]/g, ''), ...(t[0] === SPACED[0] && { s: (r.s || 0) | WIDE }) })).filter((x) => x.t);
}) : runs);

/** Letters with a line under each (how some write what was printed wide, or slanted) as slanted ones. */
export function underlined(runs) {
  if (!runs.some((r) => r.t && r.t.includes('\u0332'))) return runs;
  return runs.flatMap((r) => {
    if (!r.t || !r.t.includes('\u0332')) return [r];
    const out = [];
    let at = 0;
    for (const m of r.t.normalize('NFD').matchAll(UNDER)) {
      const t = r.t.normalize('NFD');
      if (m.index > at) out.push({ ...r, t: t.slice(at, m.index).replace(/\u0332/g, '').normalize('NFC') });
      out.push({ ...r, t: m[0].replace(/\u0332/g, '').normalize('NFC'), s: (r.s || 0) | I });
      at = m.index + m[0].length;
    }
    const rest = r.t.normalize('NFD').slice(at);
    if (rest) out.push({ ...r, t: rest.replace(/\u0332/g, '').normalize('NFC') });
    return out;
  });
}

/** b goes on where a stopped: a word cut at a line's end is whole again. */
function join(a, b, hard = true) {
  let k = b.findIndex((r) => r.t !== undefined && !r.sec && r.t.trim());
  if (k < 0) return void a.push(...b);
  let q = a.length - 1;
  while (q >= 0 && (a[q].t === undefined || a[q].sec || !a[q].t.trim())) q--;
  const first = b[k].t.trimStart();
  if (q >= 0) {
    const t = a[q].t.trimEnd();
    const cut = hard && /\p{L}[-‐‑\u00ad¬]$/u.test(t) && /^[\p{Ll}\p{M}]/u.test(first);
    a[q] = { ...a[q], t: cut ? t.slice(0, -1) : t + ' ' };
    if (cut) {
      // (the number of the new line stands before the word, not in it)
      const marks = b.slice(0, k).filter((r) => r.sec);
      const at = a[q].t.search(/\S+$/);
      if (marks.length && at > 0) {
        const word = a[q].t.slice(at);
        a[q] = { ...a[q], t: a[q].t.slice(0, at) };
        a.splice(q + 1, 0, ...marks, { ...a[q], t: word });
      } else a.splice(q + 1, 0, ...marks);
      b = b.slice(k);
      k = 0;
    }
  }
  b[k] = { ...b[k], t: first };
  a.push(...b);
}

/** Notes on a text, by those who have read it: never verse, though each is short and ends with a stop. */
export const isNotes = (story) => /\bscholi|\bgloss(?:ae|es\b|ary)|\blexic|σχόλια|γλῶσσαι/iu.test(`${story.title} ${story.subtitle || ''} ${story.author || ''}`);

/**
 * Verse, or prose cut into the lines of a printed page? Its lines end where a clause does far more often, and cut no words.
 * poet: what the library itself says of the author (true: a poet, false: he wrote prose, null: nothing).
 */
export function isVerse(lines, lang, poet = null) {
  if (!lines.length) return false;
  const some = lines.filter((_, i) => i % Math.ceil(lines.length / 600) === 0);
  const cut = lines.filter((l) => /\p{L}\p{M}*[-‐]\s*$/u.test(l)).length / lines.length;
  const lens = lines.map((l) => l.trim().length).sort((a, b) => a - b);
  const most = lens[Math.floor(lens.length * 0.9)];
  // (no Greek verse is longer: nine lines in ten of any poet have less than 55 letters)
  if (most > (/^(?:grc|el)$/.test(lang) && !poet ? 62 : 78)) return false;
  // (editors divide lyric poems within words, but into lines of every length; a printed page's are all as long)
  if (cut > 0.04) return !!poet && cut < 0.2 && (cut < 0.08 || most > 1.2 * lens[lens.length >> 1]);
  if (poet) return true;
  if (cut > 0.015) return false;
  const stops = some.filter((l) => /[.,;:·!?]["”»’')\]]*\s*$/.test(l)).length / some.length;
  return poet === false ? stops > 0.4 : stops > 0.3 || capitals(lines.slice(0, 800), lang) > 12;
}

/** pieces → blocks. say(t) → runs. */
export function flow(pieces, say, story) {
  const list = pieces.filter((x) => (x.t !== undefined ? x.t.trim() : x.runs && x.runs.length) || x.path.some((p) => p.t));
  // (scholia, a lexicon, definitions: every piece is about a word that stands before it)
  const text = (x) => (x.t !== undefined ? x.t.replace(/[\ue010\ue011]/g, '') : wordsOf(x.runs));
  // (lines of a printed page are pieces of nothing)
  list.lemmas = !list.some((x) => x.path.some((p) => ROLE[p.k] === 'l')) && (story.entries || /schol|lexic|glossar|definition|ὅροι|σχόλια|λέξ|λεξικ/i.test(`${story.title} ${story.subtitle || ''}`) || list.filter((x) => /^[^.]{1,60}(?:\]|\s:\s|·\s)/.test(text(x))).length > 0.6 * list.length);
  list.scraps = /fragment|testimoni|sentent|gnom|proverb|apophth|γνῶμαι|ἀποσπάσμα/iu.test(`${story.title} ${story.subtitle || ''}`);
  const roles = rolesFor(list);
  // (some editions begin a sentence with a capital, some only a paragraph)
  let [great, small] = [0, 0];
  for (const x of list) for (const m of text(x).matchAll(/\p{L}{2}\.\s+(\p{L})/gu)) m[1] === m[1].toLowerCase() ? small++ : great++;
  const line = roles.indexOf('l');
  const poet = story.poet ?? null;
  const verse = line >= 0 && !isNotes(story) && list.length > (poet ? 1 : 7) && isVerse(list.filter((x) => !x.title).map(text), story.lang, poet);
  const sizes = list.reduce((n, x) => n + text(x).length, 0) / Math.max(1, list.length);
  // (does the source itself say where paragraphs begin? then nothing is guessed)
  const told = list.some((x) => x.go === true || x.go === false);
  const out = [];
  let was = [];
  let par = null; // the paragraph that is being filled
  let count = 0;
  let words = null;
  const known = () => (words ||= new Set(list.flatMap((x) => text(x).toLowerCase().match(/\p{L}{4,}/gu) || [])));
  let who = '';
  const begin = (b) => (out.push((par = b)), par);
  for (const x of list) {
    let runs = whole(spaced(underlined(x.runs || say(x.t.replace(/\s+/g, ' ')))), story.lang, known);
    // (his name again at the top of the next page: he is still speaking)
    let on = false;
    if (x.who && x.who === who && par) on = true;
    if (x.who) who = x.who;
    if (x.block) {
      out.push(x.block);
      par = null;
      continue;
    }
    const marks = [];
    let fresh = false;
    let num = '';
    for (let k = 0; k < Math.max(was.length, x.path.length); k++) {
      const p = x.path[k];
      if (was[k] && p && was[k].n === p.n && was[k].t === p.t) continue;
      // (everything under it is new too)
      was = was.slice(0, k);
      if (!p) break;
      const role = roles[k];
      if (role === 'h' || (p.t && role !== 'p')) {
        const deep = roles.slice(0, k).filter((r) => r === 'h').length;
        const name = p.t || (deep && !p.k ? p.n : (story.bookName || bookName(story))(p.n, p.k || 'book'));
        const top = deep === 0 && role === 'h' && !roles.short;
        out.push({ k: 'h', lvl: top ? 0 : 1, lvl0: deep + 1, depth: deep, open: top, runs: say(name) });
        par = null;
      } else if (role === 'p') {
        fresh = true;
        num = p.t || p.n;
      } else if (role === 'm' && !(story.pages && p.k === 'section')) marks.push(...mark(p.n));
      else if (role === 'l' && !verse && +p.n % 5 === 0) marks.push(...mark(p.n));
      was[k] = p;
    }
    was = x.path.slice();
    // (a title and what stands under it, in one: “ΠΕΡΙ ΖΥΘΩΝ ΠΟΙΗΣΕΩΣ Λαβὼν κριθὴν …”, “Εὐαγρίῳ ῥήτορι. Συγκτησείδιον μικρὸν …”)
    const all = said(runs).trim();
    const caps = x.who ? 0 : ((all.match(/^(?:\p{Lu}[\p{Lu}\p{M}’'-]*[.,·:]?\s+){1,24}(?=\p{Lu}?\p{M}*\p{Ll}|[“"«])/u) || [''])[0].replace(/\s+\p{Lu}\p{M}*\s+$/u, '').length);
    const words = caps ? all.slice(0, caps).trim().split(/\s+/).length : 0;
    if (x.title || (caps > 8 && all.length > caps + 60 && (words > 1 || !out.length) && /\p{Lu}{4}/u.test(all.slice(0, caps)))) {
      const cut = !x.title ? caps : all.length < 130 ? all.length : caps > 5 ? caps : (all.match(/^[^,·;]{3,48}\.(?=\s+\S)/u) || [''])[0].length;
      if (cut) out.push({ k: 'h', ...(x.top ? { lvl: 0, lvl0: 1, depth: 0, open: true } : { lvl: 1, lvl0: 2, depth: 1, open: false }), runs: cut === all.length ? runs : say(all.slice(0, cut)) });
      par = null;
      if (cut === all.length) continue;
      if (cut) runs = say(all.slice(cut).trim());
    }
    // (“12. Ἢν ἡ γονὴ …” in chapter 12: once is enough)
    const own = x.path.length && said(runs).match(/^\s*[§(]?\s*(\d{1,4})[.)]?\s+(?=\S)/);
    if (own && x.path.some((p) => p.n === own[1])) {
      const q = runs.findIndex((r) => r.t !== undefined && !r.sec && r.t.trim());
      runs[q] = { ...runs[q], t: runs[q].t.replace(/^\s*[§(]?\s*\d{1,4}[.)]?\s+/, '') };
    }
    if (!said(runs).trim()) {
      if (marks.length && par) par.runs.push(...marks);
      continue;
    }
    if (verse) {
      const n = x.path[line] ? x.path[line].n : '';
      out.push({ k: 'p', cls: 'verse', in: 0, runs, ...(+n % 5 === 0 && +n && { no: n }), ...(x.who && !on && { who: x.who }) });
      par = null;
      continue;
    }
    // (the first section of a chapter needn't be counted; a space after a number is none of the text's)
    if (num && marks.length === 2 && marks[0].t === '1') marks.length = 0;
    for (let q = 1; q < runs.length; q++) if (runs[q].t && !runs[q].sec && runs[q - 1].sec) runs[q] = { ...runs[q], t: runs[q].t.replace(/^ +/, '') };
    if (num) runs = [{ t: num, s: B | LNUM, sec: 2 }, { t: '\u00a0', s: 0, sec: 2 }, ...marks, ...runs];
    else runs = [...marks, ...runs];
    // (the mark that closes a quotation stands with the next piece)
    const shut = par && !x.who && said(runs).match(/^\s*([”’»]+)\s+/);
    if (shut && !/^\s*[”’»]+\s*$/.test(said(runs))) {
      const q = runs.findIndex((r) => r.t !== undefined && !r.sec && r.t.trim());
      runs[q] = { ...runs[q], t: runs[q].t.replace(/^\s*[”’»]+\s+/, '') };
      const z = par.runs.findLastIndex((r) => r.t !== undefined && !r.sec && r.t.trim());
      if (z >= 0) par.runs[z] = { ...par.runs[z], t: par.runs[z].t.trimEnd() + shut[1] };
    }
    const open = par && !ended(said(par.runs));
    // A new paragraph? Where the source begins one; where somebody speaks; else where a sentence has ended and enough stands there.
    let go = x.who && !on ? false : on ? true : x.go !== undefined ? x.go : fresh ? open : open || (told ? false : list.lemmas ? false : count < (sizes > 320 ? 260 : 700));
    // (a page ended in the middle of a sentence, and with it the paragraph of whoever typed it)
    if (!go && !x.who && x.go === false && open && !x.item && /^\s*[\p{Ll}]/u.test(said(runs))) go = true;
    // (where it is only guessed, none begins with a small letter)
    const low = great > small && !told && !x.who && par && !x.item && x.go === undefined && /^[\s“"‘«(—–-]*\p{Ll}/u.test(said(runs));
    if (low) go = true;
    // (nobody says where: then a long one ends with the next sentence that ends where the edition divides, unless it is somebody's words)
    if (go && !open && !low && par && count > (story.paras ? 4200 : 2200) && (count > 6000 || even(said(par.runs)))) go = false;
    if (par && go && !x.cls && !par.cls) {
      join(par.runs, runs, line >= 0 || /^(?:grc|el)$/.test(story.lang));
      count += said(runs).length;
      continue;
    }
    begin({ k: 'p', runs, ...(x.cls && { cls: x.cls }), ...(x.who && !on && { who: x.who }), ...(x.who && { play: 1 }), ...(x.flat && { flat: 1 }), ...(list.lemmas && !x.who && { cls: 'entry' }) });
    count = said(runs).length;
  }
  braced(out, say);
  parted(out);
  counted(out);
  if (out.some((b) => b.who)) {
    story.play = true;
    for (const b of out) if (b.k === 'p' && !b.cls) b.play = 1;
    rolesOf(out, story, story.forms);
  }
  // (“Προοίμιον”, and the text's own “ΠΡΟΟΙΜΙΟΝ” under it)
  const bare = (b) => (b && b.k === 'h' ? wordsOf(b.runs).normalize('NFD').replace(/[^\p{L}]/gu, '').toLowerCase() : '');
  return out.filter((b, i) => !(i && !b.open && bare(b) && bare(b) === bare(out[i - 1])));
}

/** Paragraphs that begin with their number (“12. Ἢν ἡ γονὴ …”, “II. Being and …”), one after the other: it stands out. */
export function counted(out) {
  const ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100 };
  const value = (t) => (/^\d/.test(t) ? +t : [...t.toLowerCase().replace(/ι/g, 'i').replace(/χ/g, 'x')].reduce((n, c, i, a) => n + (ROMAN[c] < (ROMAN[a[i + 1]] || 0) ? -ROMAN[c] : ROMAN[c] || 0), 0));
  const hits = [];
  for (const b of out) {
    const r = b.k === 'p' && !b.who && b.runs.find((x) => x.t !== undefined && !x.sec);
    const m = r && r.t.match(/^\s*[§(]?\s*(\d{1,3}|[IVXLCΙΧ]{1,7})[.)]\s+(?=[^\s\d])/u);
    if (m && value(m[1])) hits.push({ b, r, m, n: value(m[1]) });
  }
  const steps = hits.filter((h, i) => (i ? h.n - hits[i - 1].n === 1 || h.n <= 2 : h.n < 3)).length;
  if (hits.length < 4 || steps < 0.7 * hits.length) return;
  for (const { b, r, m } of hits) {
    const at = b.runs.indexOf(r);
    b.runs = [...b.runs.slice(0, at), { t: m[1].replace(/Ι/g, 'I').replace(/Χ/g, 'X') + (/^\d/.test(m[1]) ? '' : '.'), s: B | LNUM, sec: 2 }, { t: '\u00a0', s: 0, sec: 2 }, { ...r, t: r.t.slice(m[0].length) }, ...b.runs.slice(at + 1)];
  }
}

/** A whole book in one paragraph, and nothing in it says where to stop: it ends with a sentence, every page or so. */
export function parted(out) {
  for (let i = 0; i < out.length; i++) {
    const b = out[i];
    if (b.k !== 'p' || (b.cls && b.cls !== 'entry') || said(b.runs).length < 6500) continue;
    const list = [];
    let now = [];
    let n = 0;
    let text = '';
    for (const r of b.runs) {
      if (r.t === undefined || r.sec) {
        now.push(r);
        continue;
      }
      let t = r.t;
      while (n + t.length > 1700) {
        const from = Math.max(0, 1700 - n);
        let cut = -1;
        for (const m of t.slice(from).matchAll(/[.;·!?…]["”»’)\]]*\s+(?=[^\s\p{Pe}\p{Pf}])/gu)) {
          const at = from + m.index + m[0].length;
          if (/[.;!?…]/.test(m[0][0]) ? even(text + t.slice(0, at)) || at + n > 5200 : at + n > 4200) {
            cut = at;
            break;
          }
        }
        if (cut < 0) break;
        now.push({ ...r, t: t.slice(0, cut).trimEnd() });
        list.push(now);
        [now, n, text] = [[], 0, ''];
        t = t.slice(cut);
      }
      if (t) now.push({ ...r, t });
      n += t.length;
      text += t;
    }
    if (now.length) list.push(now);
    if (list.length < 2) continue;
    // (a last line or two stay with what they end)
    if (said(list[list.length - 1]).length < 300) list[list.length - 2].push({ t: ' ', s: 0 }, ...list.pop());
    out.splice(i, 1, ...list.map((runs, k) => (k ? { k: 'p', runs, ...(b.play && { play: 1 }) } : { ...b, runs })));
    i += list.length - 1;
  }
}

/** “{Σχόλια εἰς τὸ Προγνωστικόν} Τὰ εἰωθότα …”: braces round a title. */
export function braced(out, say) {
  for (let i = 0; i < out.length; i++) {
    const b = out[i];
    const m = b.k === 'p' && b.runs[0] && said(b.runs).match(/^\s*\{(?!\s*\p{Ll})([^{}]{3,400})\}\s*/u);
    if (!m) continue;
    let cut = m[0].length;
    const rest = [];
    for (const r of b.runs) {
      if (r.t === undefined || r.sec) {
        rest.push(r);
        continue;
      }
      const t = r.t.slice(cut);
      cut = Math.max(0, cut - r.t.length);
      if (t) rest.push({ ...r, t });
    }
    const head = { k: 'h', lvl: 1, lvl0: 2, depth: 1, open: false, runs: say(m[1].trim()) };
    out.splice(i, 1, head, ...(said(rest).trim() ? [{ ...b, runs: rest }] : []));
  }
}

/** Rows of an edition kept line by line, “reference⇥text” → blocks. */
export function fromReferences(rows, say, story) {
  const before = lead(rows.map((r) => r.ref));
  const speaks = speakersIn(rows.map((r) => r.t), story);
  const pieces = [];
  let path = [];
  for (const { ref, t } of rows) {
    if (ref) path = pathOf(ref, before);
    const parts = speaks ? speaks(t) : [{ t }];
    parts.forEach((p, i) => pieces.push({ path: path.slice(), t: p.t, ...(p.who && { who: p.who }), ...(path.title && !i && { title: true }) }));
  }
  return flow(pieces, say, story);
}
