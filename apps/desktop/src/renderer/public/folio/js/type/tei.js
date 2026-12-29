// A text in TEI, the XML scholars keep their editions in (Perseus, the First Thousand Years of Greek, and many more), and the
// reading files of The Greek Library: who speaks, which line it is, what the editor added or struck out, is all said there.
// Plays and poems go through plays.js, so that they look like the same from anywhere else.

import { B, I, LNUM, SUP } from './faces.js';
import { parse, one, all, textOf } from './markup.js';
import { isDta, readDta } from './dta.js';
import { flat, longNames, nameOf, settle, speakersIn } from './plays.js';
import { bookName, braced, flow, isVerse, parted, spaced, SPACED } from './prose.js';
export { bookName };
import { open, quoted, tongue } from './txt.js';

const line = (s) => s.replace(/\s+/g, ' ').trim();
const empty = () => ({ title: '', subtitle: '', author: '', lang: '', year: 0, publisher: '', others: [], rights: [], blocks: [], notes: new Map(), images: new Map() });

export const isTei = (s) => /<TEI(?:\.2)?[\s>]/.test(s.slice(0, 6000));

// Greek typed in Latin letters, as it was before there was another way: “oi(=o/s pe/r te”.
const BETA = /^[a-z*()\/\\=|+&.,;:'’\s\d-]+$/i;
const LETTER = { a: 'α', b: 'β', c: 'ξ', d: 'δ', e: 'ε', f: 'φ', g: 'γ', h: 'η', i: 'ι', k: 'κ', l: 'λ', m: 'μ', n: 'ν', o: 'ο', p: 'π', q: 'θ', r: 'ρ', s: 'σ', t: 'τ', u: 'υ', v: 'ϝ', w: 'ω', x: 'χ', y: 'ψ', z: 'ζ' };
const SIGN = { ')': '\u0313', '(': '\u0314', '/': '\u0301', '\\': '\u0300', '=': '\u0342', '|': '\u0345', '+': '\u0308' };
const greekOf = (t) =>
  t
    .replace(/\*([()\/\\=|+]*)([a-z])/gi, (m, a, l) => (LETTER[l.toLowerCase()] || l).toUpperCase() + [...a].map((c) => SIGN[c]).join(''))
    .replace(/([a-z])([()\/\\=|+]*)/gi, (m, l, a) => (LETTER[l.toLowerCase()] || l) + [...a].map((c) => SIGN[c]).join(''))
    .replace(/σ(?![\p{L}\p{M}'’])/gu, 'ς')
    .replace(/:/g, '·')
    .normalize('NFC');
const headText = (h) => line(textOf({ kids: (function open(ks) { return ks.map((x) => (x.tag === 'lb' ? { t: ' ' } : x.tag === 'note' ? { t: '' } : x.kids ? { ...x, kids: open(x.kids) } : x)); })(h.kids) }));
const LINE = '\u0003'; // (where a line of the printed page ends)
const QUIET = new Set(['teiheader', 'pb', 'cb', 'fw', 'figure', 'graphic', 'anchor', 'addspan', 'delspan', 'app-note', 'bibl-note']);
/** What stands in a line, a speech, a paragraph: → runs. on.note(node) is given its notes. */
function inline(node, on, s = 0) {
  const out = [];
  const add = (t, s) => {
    const p = out[out.length - 1];
    if (!t) return;
    if (p && p.t !== undefined && p.s === s && !p.sec) p.t += t;
    else out.push({ t, s });
  };
  const go = (n, s) => {
    for (const k of n.kids) {
      if (k.t !== undefined) {
        const t = k.t.replace(/\s+/g, ' ');
        add(n.tag === 'foreign' && BETA.test(t) && /[)(\/\\=|]/.test(t) ? greekOf(t) : t, s);
        continue;
      }
      const { tag, a } = k;
      if (QUIET.has(tag)) continue;
      // (<name><reg>Bodrum [27.466,37.5] (inhabited place)</reg> Halicarnassus</name>: a gazetteer's, not the author's)
      if (tag === 'reg' && /name$|^(?:rs|date|orig|w)$/i.test(n.tag) && n.kids.some((x) => x !== k && textOf(x.t !== undefined ? { kids: [x] } : x).trim())) continue;
      // (where a quotation is from: at the foot, not in the sentence)
      if (tag === 'note' && on.mark && /marg/i.test(a.type || a.place || '') && /^\W*[\w .]{0,14}\d+\w?\W*$/.test(line(textOf(k)))) {
        out.push({ t: line(textOf(k)), s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 });
        continue;
      }
      if (tag === 'note' || (tag === 'bibl' && on.mark && n.tag === 'cit')) {
        const id = on.note(k);
        if (id) out.push({ n: id, s });
      } else if (tag === 'milestone') {
        const m = a.n && (on.mark ? on.mark(a) : a.unit === 'line' && on.prose ? a.n : '');
        if (m) out.push({ t: m, s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 });
      } else if ((tag === 'ref' || tag === 'ptr') && on.far && on.far(k, true)) {
        const id = on.far(k);
        if (id) out.push({ n: id, s });
      } else if (tag === 'lb') add(LINE, s);
      else if (tag === 'label' && on.mark && n.tag === 'said') continue;
      else if (tag === 'gap') add(a.reason === 'lost' || a.rend ? '[…]' : '…', s);
      else if (tag === 'del' || tag === 'surplus') add('[', s), go(k, s), add(']', s);
      else if (tag === 'add' || tag === 'supplied') add('⟨', s), go(k, s), add('⟩', s);
      else if (tag === 'sic') add('†', s), go(k, s), add('†', s);
      else if (tag === 'choice') {
        const best = ['corr', 'reg', 'expan', 'lem'].map((x) => one(k, x)).find(Boolean) || k.kids.find((x) => x.tag);
        if (best) go(best, s);
      } else if (tag === 'app') {
        const best = one(k, 'lem') || k.kids.find((x) => x.tag);
        if (best) go(best, s);
      } else if (tag === 'said' && on.mark) go(k, s);
      else if (tag === 'q' || tag === 'quote' || tag === 'said') {
        // (a quotation begun in one verse and ended in another is written there as it goes on)
        const t = textOf(k).trim();
        const own = /^[“‘"«]/.test(t);
        if (!own && a.part !== 'M' && a.part !== 'F') add('“', s);
        go(k, s);
        if (!own && a.part !== 'M' && a.part !== 'I') add('”', s);
      } else if (tag === 'emph' || tag === 'hi' || tag === 'title' || tag === 'foreign' || tag === 'term' || tag === 'mentioned' || tag === 'stage')
        go(k, tag === 'foreign' && /grc|greek/i.test(a['xml:lang'] || a.lang || '') ? s : tag === 'term' && !a.rend ? s : tag === 'hi' && /bold/.test(a.rend || '') ? s | B : tag === 'hi' && !/ital/.test(a.rend || 'italic') ? s : s ^ I);
      else go(k, s);
    }
  };
  go(node, s);
  // (a word cut at a line's end is whole again; the file's own lines and columns are none of the text's)
  for (let i = 0; i < out.length; i++) {
    const r = out[i];
    if (!r.t || !r.t.includes(LINE)) continue;
    r.t = r.t.replace(/(\p{L}\p{M}*)[-‐\u00ad]\s*\u0003\s*(?=\p{Ll})/gu, '$1').replace(/\s*\u0003\s*/g, ' ');
  }
  const all = out.filter((r) => r.n || r.t);
  // (what is marked up on lines of its own has spaces about it that nobody meant)
  let open = false;
  for (const r of all) {
    if (r.t === undefined || r.sec) continue;
    r.t = r.t.replace(/ +(?=[,.;·)\]])/g, '');
    if (open && r.t[0] === ' ') r.t = r.t.trimStart();
    open = r.t ? / $/.test(r.t) : open;
  }
  for (let i = 1; i < all.length; i++) if (all[i].t && /^[,.;·)\]]/.test(all[i].t) && all[i - 1].t && !all[i - 1].sec) all[i - 1].t = all[i - 1].t.trimEnd();
  while (all[0] && all[0].t !== undefined && !all[0].sec && !(all[0].t = all[0].t.trimStart())) all.shift();
  while (all.length && all[all.length - 1].t !== undefined && !(all[all.length - 1].t = all[all.length - 1].t.trimEnd())) all.pop();
  return all;
}

export function readTei(src, name = '') {
  const story = empty();
  const root = parse(src);
  if (isDta(src)) return readDta(root, story, name);
  const head = one(root, 'teiheader');
  const t0 = head && one(head, 'titlestmt');
  // (a library's own numbers and codes, and what it calls its edition, are no part of a name)
  const bare = (n) => line(textOf({ kids: (function clean(k) { return k.filter((x) => x.tag !== 'idno').map((x) => (x.kids ? { ...x, kids: clean(x.kids) } : x)); })(n.kids) })).replace(/\s*:\s*(?:ELTeC|TEI|electronic|digital|XML)\s+(?:edition|version).*$/i, '');
  if (t0) {
    const titles = all(t0, 'title').filter((x) => !/^(?:sub|machine)$/.test(x.a.type || ''));
    story.title = bare(titles[0] || t0).replace(/\s*[(.:]?\s*(?:Machine readable text|\(Greek\)\.?|\(English\)\.?|Greek|English)\s*\)?\s*$/i, '').replace(/(?<=\S)\s*\[.*\]$/, '').replace(/^\[(.*)\]\.?$/, '$1');
    const by = one(t0, 'author');
    // (“Tupper, Martin Farquhar (1810–1889)”)
    if (by) story.author = bare(by).replace(/\s*\(?\b1\d{3}\??\s*[-–]\s*(?:1\d{3}\??)?\)?\.?$/, '').replace(/,\s*$/, '').replace(/^([\p{L}’' -]+), (\p{Lu}[\p{L}.’' -]+?)\.?$/u, '$2 $1');
    for (const e of all(t0, 'editor')) if (!/perseus|general/i.test(e.a.role || '')) story.others.push(line(textOf(e)));
  }
  const lic = head && (one(head, 'licence') || one(head, 'availability'));
  if (lic) story.rights.push(line(textOf(lic)).slice(0, 700));
  // (before and after the text itself: a preface, a dedication, who appears, an appendix; not a title page)
  const text0 = one(root, 'text');
  const extra = (tag) => (text0 ? text0.kids.filter((k) => k.tag === tag) : []).flatMap((k) => k.kids).filter((k) => k.tag && !/^(?:titlepage|doc\w+|pb|lb|milestone|divgen|listbibl)$/.test(k.tag) && !/contents|toc|titlepage|imprint|colophon|liminal|index|notes?$/i.test(`${k.a.type || ''} ${k.a['xml:id'] || ''}`) && !(k.kids || []).every((x) => x.tag === 'note' || x.tag === 'head' || !textOf(x.t !== undefined ? { kids: [x] } : x).trim()));
  const own0 = one(root, 'body') || root;
  const body = own0 === root || /perseus/i.test(src.slice(0, 5000)) ? own0 : { ...own0, kids: [...extra('front'), ...own0.kids, ...extra('back')] };
  // (notes gathered at the end, and called from the text by their name)
  const far = new Map(all(root, 'note').filter((n) => n.a['xml:id'] || n.a.id).map((n) => ['#' + (n.a['xml:id'] || n.a.id), n]));
  const calls = new Set(all(body, 'ref').concat(all(body, 'ptr')).map((r) => r.a.target).filter((t) => far.has(t)));
  const main = all(body, 'div').find((d) => /^(?:edition|translation)$/.test(d.a.type || '')) || body;
  const sample = line(textOf(main)).slice(0, 400000);
  const t = tongue(sample);
  // (its own word for it, if it has one)
  const own = { eng: 'en', en: 'en', lat: 'la', la: 'la', grc: 'grc', greek: 'grc', deu: 'de', ger: 'de', de: 'de', fra: 'fr', fre: 'fr', fr: 'fr', ita: 'it', it: 'it', spa: 'es' }[(main.a['xml:lang'] || main.a.lang || '').toLowerCase()];
  if (own && own !== t.lang && !(own === 'de' && /^de/.test(t.lang)) && !(own === 'en' && t.greek > 0.5)) t.lang = own;
  Object.assign(story, { lang: t.lang, greek: t.greek, han: !!t.han });
  story.bookName = bookName(story);

  let count = 0;
  const on = {
    far: (k, ask) => calls.has(k.a.target) && (ask || on.note(far.get(k.a.target), true)),
    note(n, called = false) {
      if (!called && calls.has('#' + (n.a['xml:id'] || n.a.id))) return null;
      const text = inline(n, { note: () => null });
      if (!text.some((r) => r.t && r.t.trim()) || /^(?:crux)$/.test(n.a.type || '')) return null;
      const id = 'n' + ++count;
      story.notes.set(id, [{ k: 'p', runs: text }]);
      return id;
    },
    prose: true,
  };
  const named = longNames([], story);
  const raw = [];
  let book;
  let gap = false;
  // (a translation in prose, written down line by line of the Greek: paragraphs, with the lines' numbers in them)
  const ls = all(main, 'l').map((l) => textOf(l).trim().length).filter(Boolean);
  const share = ls.reduce((a, b) => a + b, 0) / Math.max(1, textOf(main).replace(/\s+/g, ' ').length);
  const long = ls.length > 5 && share > 0.35 && ls.reduce((a, b) => a + b, 0) / ls.length > 88;
  const prose = !ls.length || long;
  /** A line's number: “739b” belongs to 739; what has none is counted. */
  const lineOf = (l) => {
    const m = (l.a.n || '').match(/^(\d+)([a-z]?)/i);
    const runs = inline(l, on);
    const half = l.a.part === 'M' || l.a.part === 'F';
    if (!runs.length) return;
    if (long) {
      const mark = m && +m[1] > 1 && !m[2] ? [{ t: m[1], s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 }] : [];
      const last = raw[raw.length - 1];
      if (last && last.prose) last.runs.push({ t: ' ', s: 0 }, ...mark, ...runs);
      else raw.push({ runs: [...mark, ...runs], prose: true, book });
      return;
    }
    raw.push({ runs, sure: m && !m[2] ? +m[1] : 0, half, book, gap });
    gap = false;
  };
  // Prose, also a dialogue: pieces with their place in the edition (prose.js)
  if (prose ? !long : share < 0.35) {
    story.blocks = flow(pieces(main, story, on), (x) => [{ t: x, s: 0 }], story);
    tidyUp(story);
    return story;
  }
  const walk = (n, who) => {
    for (const k of n.kids) {
      if (k.t !== undefined) {
        const x = line(k.t);
        // (words between the lines, in no element of their own)
        if (x.length > 2 && /\p{L}{2}/u.test(x)) raw.push({ runs: [{ t: x, s: 0 }], prose: true, book });
        continue;
      }
      const { tag, a } = k;
      if (tag === 'div' || /^div\d$/.test(tag)) {
        const sub = (a.subtype || a.type || '').toLowerCase();
        const was = book;
        const own = one(k, 'head');
        if (/^(?:book|canto|liber|rhapsody|chapter|poem|fragment|epigram|hymn|letter|speech)$/.test(sub) && a.n) {
          if (one(k, 'l') && /^(?:book|canto|liber|rhapsody)$/.test(sub)) book = a.n;
          else if (!own || own.up !== k) raw.push({ head: { k: 'h', lvl: 0, lvl0: 1, depth: sub === 'chapter' ? 1 : 0, open: sub !== 'chapter', ...(sub === 'chapter' && { lvl: 1 }), runs: [{ t: sub === 'book' ? story.bookName(a.n) : a.n, s: 0 }] } });
        } else if (raw.length) gap = !!one(k, 'l') && /choral|strophe|antistrophe|epode|parodos|stasimon|lyric/.test(sub);
        walk(k, who);
        book = was;
      } else if (tag === 'head') {
        const x = inline(k, on);
        if (book === undefined && x.length) raw.push({ head: { k: 'h', lvl: 0, lvl0: 1, depth: 0, open: true, runs: x } });
      } else if (tag === 'sp') {
        const s = k.kids.find((x) => x.tag === 'speaker');
        const w = s ? nameOf(line(textOf(s))) : nameOf((a.who || a.n || '').replace(/^#/, ''));
        if (w) raw.push({ enter: named(w) });
        walk({ kids: k.kids.filter((x) => x !== s) }, w);
      } else if (tag === 'l') lineOf(k);
      else if (tag === 'lg') {
        gap = raw.length > 0;
        walk(k, who);
      } else if (tag === 'stage') raw.push({ runs: inline(k, on), stage: true });
      else if (tag === 'castlist' || tag === 'listperson' || (tag === 'note' && /πρόσωπα|persons? (?:of|represented)|dramatis/i.test(textOf(k)))) cast(k);
      else if (tag === 'note') {
        // (in a Greek play: what editors read; else a note that is called)
        if (story.lang === 'grc' && !prose) {
          const x = inline(k, { note: () => null });
          if (x.length && raw.some((r) => r.runs)) raw.push({ app: x });
          continue;
        }
        const id = on.note(k);
        const last = [...raw].reverse().find((r) => r.runs);
        if (id && last) last.runs.push({ n: id, s: 0 });
        // (before the first line of all: a word on the translation, the story so far)
        else if (id) raw.push({ runs: story.notes.get(id)[0].runs, prose: true }), story.notes.delete(id);
      } else if (tag === 'p' || tag === 'ab' || tag === 'item' || tag === 'label' || tag === 'closer' || tag === 'opener' || tag === 'salute') {
        if (one(k, 'l') && !prose) walk(k, who);
        else {
          const runs = inline(k, on);
          // (cut in the middle of a sentence, where a line of the Greek ends)
          const last = raw[raw.length - 1];
          const said = (r) => r.filter((x) => x.t !== undefined && !x.sec).map((x) => x.t).join('').trim();
          if (runs.length && last && last.prose && last.book === book && /^\p{Ll}/u.test(said(runs)) && /[^.!?:;”"’»—]$/u.test(said(last.runs))) last.runs.push({ t: ' ', s: 0 }, ...runs);
          else if (runs.length) raw.push({ runs, prose: true, book });
        }
      } else if (tag === 'q' || tag === 'quote' || tag === 'cit' || tag === 'del' || tag === 'add' || tag === 'said' || tag === 'seg') {
        // (several lines in it: what it means stands before the first and after the last)
        const ls = all(k, 'l');
        if (!ls.length && !all(k, 'sp').length) {
          const runs = inline({ kids: [k] }, on);
          if (runs.length) raw.push({ runs, prose: true, book });
          continue;
        }
        const from = raw.length;
        walk(k, who);
        const mine = raw.slice(from).filter((r) => r.runs);
        const [x, z] = tag === 'del' ? ['[', ']'] : tag === 'add' ? ['⟨', '⟩'] : tag === 'q' || tag === 'quote' || tag === 'said' ? ['“', '”'] : ['', ''];
        if (x && mine.length && !new RegExp('^[“‘"«' + (x === '[' ? '\\[' : '') + ']').test(mine[0].runs.map((r) => r.t || '').join(''))) mine[0].runs.unshift({ t: x, s: 0 }), mine[mine.length - 1].runs.push({ t: z, s: 0 });
      } else if (tag !== 'milestone' && !QUIET.has(tag)) walk(k, who);
    }
  };
  /** Those who come on: a list before the first word. */
  const cast = (n) => {
    const list = all(n, 'castitem').concat(all(n, 'persname'), all(n, 'p')).map((x) => line(textOf(x))).filter((x) => x && !/πρόσωπα|persons? (?:of|represented)|dramatis/i.test(x));
    if (!list.length) return;
    raw.push({ head: { k: 'h', lvl: 0, lvl0: 1, depth: 0, open: true, quiet: true, runs: [{ t: story.lang === 'grc' ? 'Τὰ τοῦ δράματος πρόσωπα' : 'Persons of the Play', s: 0 }] } }, ...[...new Set(list)].map((x) => ({ head: { k: 'p', cls: 'cast', runs: [{ t: x, s: 0 }] } })));
    raw.push({ head: { k: 'h', lvl: 0, lvl0: 1, depth: 0, open: true, runs: [{ t: story.title, s: 0 }] } });
  };
  walk(main, '');
  story.blocks = settle(raw, (x) => [{ t: x, s: 0 }], story);
  if (prose) parted(story.blocks);
  if (prose) for (const b of story.blocks) if (b.play && !b.who) delete b.play;
  tidyUp(story);
  return story;
}

// What is counted by: Stephanus' pages and letters, sections; not the pages of three other editions beside them.
const SHOWN = /^(?:section|stephpage|bekker\w*|verse)$/i;
const NODIV = /^(?:edition|translation|textpart|commentary|)$/;
/** A body of prose → pieces (prose.js: flow). */
function pieces(main, story, on) {
  const out = [];
  const path = [];
  const forms = (story.forms = new Map());
  const divs = all(main, 'div').map((d) => (d.a.subtype || d.a.type || '').toLowerCase());
  const miles = all(main, 'milestone');
  const letters = miles.some((m) => m.a.unit === 'section' && /^\d+[a-e]$/.test(m.a.n || ''));
  const paras = (story.paras = miles.filter((m) => /^para$/i.test(m.a.unit || '')).length > 3);
  // (chapters that are only marked, in a text without other divisions)
  const chapters = !divs.some((d) => /chapter|section/.test(d)) && miles.some((m) => m.a.unit === 'chapter');
  on.mark = (a) => (a.unit === 'chapter' && chapters ? a.n : SHOWN.test(a.unit || '') && !(a.unit === 'section' && !letters && divs.includes('section')) ? a.n.replace(/^0+(?=\d)/, '') : '');
  if (letters) story.pages = true;
  let fresh = 0; // how many paragraphs stand in this division already
  let last = null;
  const put = (runs, more = {}) => {
    if (!runs.some((r) => r.n || (r.t && r.t.trim()))) return;
    out.push((last = { path: path.slice(), runs, ...more }));
    fresh++;
  };
  /** Who says it, written out; how this book cuts him short. */
  const speaker = (label, who) => {
    const short = nameOf(line(label));
    // (“#mrs_venn”: a name for machines)
    const full = who && /^#?\p{Lu}/u.test(who) && (story.lang !== 'grc' || /\p{Script=Greek}/u.test(who)) ? line(who.replace(/^#/, '').replace(/[_#].*$/, '')) : '';
    const name = full && flat(full)[0] === flat(short)[0] ? full : short;
    if (!forms.has(name)) forms.set(name, new Map());
    forms.get(name).set(short, (forms.get(name).get(short) || 0) + 1);
    return name;
  };
  const isPara = (k) => {
    const first = all(k, 'milestone').find((m) => /^para$/i.test(m.a.unit || ''));
    return !!first && textOf(k).trimStart().slice(0, 12) === tail(k, first).trimStart().slice(0, 12);
  };
  const tail = (k, m) => {
    let on2 = false;
    let t = '';
    const go = (n) => {
      for (const x of n.kids) {
        if (x === m) on2 = true;
        else if (x.t !== undefined) on2 && (t += x.t);
        else go(x);
        if (t.length > 40) return;
      }
    };
    go(k);
    return t;
  };
  const NODE = new Set(['l', 'lg', 'p', 'sp', 'list', 'table', 'div', 'ab']);
  const blocky = (k) => k.kids.some((x) => x.tag && (NODE.has(x.tag) || (x.tag !== 'note' && blocky(x))));
  const paragraph = (k, more) => {
    // several speak in it, or verse is quoted: piece by piece
    let run = [];
    let next = more;
    const flush = () => {
      if (run.length) put(inline({ kids: run }, on), next), (next = { go: next.go === false && !run.some((x) => x.tag || (x.t || '').trim()) ? false : undefined, flat: 1 });
      run = [];
    };
    for (const x of k.kids) {
      if (x.tag === 'said' && one(x, 'label') && x.kids.some((q) => q.tag === 'label')) {
        flush();
        const label = x.kids.find((q) => q.tag === 'label');
        const merge = x.a.rend === 'merge';
        const at = out.length;
        if (blocky(x)) paragraph({ kids: x.kids.filter((q) => q !== label) }, {});
        else put(inline(x, on), {});
        const name = speaker(textOf(label), x.a.who);
        if (out[at]) merge ? (out[at].go = true) : (out[at].who = name);
      } else if (x.tag && x.tag !== 'note' && (NODE.has(x.tag) || blocky(x))) {
        flush();
        walk({ kids: NODE.has(x.tag) ? [x] : x.kids });
      } else run.push(x);
    }
    flush();
  };
  const walk = (n) => {
    for (const k of n.kids) {
      if (k.t !== undefined) {
        const x = line(k.t);
        if (/\p{L}{2}/u.test(x)) put([{ t: x + ' ', s: 0 }]);
        continue;
      }
      const { tag, a } = k;
      if (tag === 'div' || /^div\d$/.test(tag)) {
        const kind = (a.subtype || a.type || '').toLowerCase();
        // (“CHAPTER II.”, and in a second one its name)
        const hs = k.kids.filter((x) => x.tag === 'head');
        const h = hs[0];
        const title = hs.map(headText).filter(Boolean).join(' ').replace(/(?<=^\W*\p{L}+ (?:\d+|[IVXLC]+)) (?=\p{Lu})/u, '. ');
        const n = (a.n || '').replace(/^urn:.*[:.]/, '');
        const own = !NODIV.test(kind) || (a.type === 'textpart' && n) || title;
        if (own) path.push({ k: kind === 'textpart' ? '' : kind, n: n || title || String(out.length), ...(title && /\p{L}{2}/u.test(title) && { t: /^\d+$/.test(n) && !/^\W*(?:\d|[IVXLC]+\b)/.test(title) && kind !== 'book' && title.length > 3 ? `${n}. ${title}` : title }) });
        fresh = 0;
        walk({ kids: k.kids.filter((x) => !hs.includes(x)) });
        if (own) path.pop();
        fresh = 0;
      } else if (tag === 'head') put(inline(k, on), { title: true });
      else if (tag === 'p' || tag === 'ab' || tag === 'item' || tag === 'opener' || tag === 'closer' || tag === 'salute' || tag === 'signed' || tag === 'argument' || tag === 'epigraph')
        paragraph(k, { go: paras ? !isPara(k) : fresh ? false : undefined, ...(tag === 'item' && { item: true }) });
      else if (tag === 'said') paragraph({ kids: [k] }, {});
      else if (tag === 'sp') {
        const s = k.kids.find((x) => x.tag === 'speaker');
        const at = out.length;
        walk({ kids: k.kids.filter((x) => x !== s) });
        if (s && out[at]) out[at].who = speaker(textOf(s), a.who);
      } else if (tag === 'l') put(inline(k, on), { cls: 'verse' });
      else if (tag === 'stage') put(inline(k, on), { cls: 'stage' });
      else if (tag === 'list' || tag === 'castlist' || tag === 'castgroup') walk(k);
      else if (tag === 'castitem') paragraph(k, { go: false });
      else if (tag === 'table') {
        const rows = all(k, 'row').map((r) => r.kids.filter((c) => c.tag === 'cell').map((c) => ({ runs: inline(c, on) })));
        const wide = Math.max(0, ...rows.map((r) => r.length));
        for (const r of rows) while (r.length < wide) r.push({ runs: [] });
        if (wide > 1) out.push((last = { path: path.slice(), runs: [{ t: 'x', s: 0 }], block: { k: 'table', rows } }));
        else for (const r of rows) if (r[0]) put(r[0].runs, { go: false });
      }
      else if (tag === 'label') {
        const t = line(textOf(k));
        if (/\p{L}{2}/u.test(t)) put([{ t, s: 0 }], { go: false, cls: 'label' });
      } else if (tag === 'note' || (tag === 'bibl' && last)) {
        const id = on.note(k);
        if (!id) continue;
        if (last) last.runs.push({ n: id, s: 0 });
        else put(story.notes.get(id)[0].runs, { go: false }), story.notes.delete(id);
      } else if (tag === 'milestone') {
        const m = a.n && on.mark(a);
        if (m) (out.marks ||= []).push(m);
      } else if (QUIET.has(tag)) continue;
      else if (blocky(k)) walk(k);
      else paragraph({ kids: [k] }, {});
      // (a number that stands between two paragraphs belongs to the next)
      if (out.marks && out[out.length - 1] === last && last && last.marked !== out.marks && tag !== 'milestone' && tag !== 'div') {
        for (const m of out.marks.splice(0)) last.runs.unshift({ t: m, s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 });
        out.marks = null;
      }
    }
  };
  walk(main);
  return out;
}

/** Quotation marks as the language has them; what stands before the first heading is no chapter. */
function tidyUp(story) {
  const every = [...story.blocks, ...[...story.notes.values()].flat()];
  const typed = every.some((b) => b.runs && b.runs.some((r) => r.t && r.t.includes('"')));
  if (typed) for (const b of every) for (const r of b.runs || []) if (r.t) r.t = quoted(r.t, story.lang);
  open(story);
}

// ------------------------------------------------------------------ The Greek Library
const NOTHING = /^(?:edition|dfhg-source|volume|local-\w+)\b/i;
/** “Book 1”, “Section 17”, “Level-Z 55” → what it is and its number; anything else is a name. */
function labelled(label, title) {
  const l = (label || '').normalize('NFD').replace(/\u0332/g, '').normalize('NFC').trim();
  if (!l || NOTHING.test(l) || /^Level-[A-Z]$/.test(l)) return null;
  const m = l.match(/^([A-Za-zÀ-ÿ]+(?:-[A-Za-z])?) (\d+[a-z*]?(?:[.,-]\d+[a-z]?)*|[a-z]|[ivxlc]+|tit|t|verso|recto)$/);
  const name = title && title !== l && !/^\d+$/.test(title) ? title : '';
  // (“Level-Y tit2”, “Level-Z 1t”, “Level-Z 1094B,14”: words of the file's own, never of the book)
  const level = l.match(/^(Level-[A-Z])\s+(.+)$/);
  if (level) return { k: level[1].toLowerCase(), n: level[2].replace(/\s/g, ''), ...(name && !/^Level-/.test(name) && { t: name }), ...(/^(?:t(?:it)?[\s\d.,-]*|\d+t)$/.test(level[2]) && { head: true }) };
  const page = l.match(/^\p{Lu}\p{L}+ (Page|Section|Line) (\d+[a-e]?)$/u);
  if (page) return { k: page[1].toLowerCase(), n: page[2] };
  const fr = l.match(/^Fr(?:ag)?\.? (\d+[a-z]?)$/);
  if (fr) return { k: 'fragment', n: fr[1] };
  if (m) return { k: m[1].toLowerCase(), n: m[2], ...(name && { t: name }), ...(/^t(?:it)?$/.test(m[2]) && { head: true }) };
  if (/^(?:[IVXLC]+|\d+)\.?$/.test(l)) return { k: '', n: l.replace(/\.$/, ''), ...(name && { t: name }) };
  return { k: '', n: l, t: name || l };
}
/**
 * Its EPUB, which its reader makes of the same file: a heading over every division (“Section 17”), a line's number before it. As
 * the file again: docs: [{ href, body }] → d, or null if it is another one's EPUB.
 */
export function libraryOf(docs) {
  const front = docs.find((x) => /(?:^|\/)garde\.xhtml$/.test(x.href));
  if (!front || !/The Greek Library/.test(textOf(front.body))) return null;
  const by = (c) => all(front.body, 'p').filter((p) => p.a.class === c).map((p) => line(textOf(p)));
  const h1 = one(front.body, 'h1');
  const d = { title: h1 ? line(textOf(h1)) : '', titleGreek: by('grec')[0], author: by('auteur')[0], sourceCitation: by('source').find((t) => !/^urn:|The Greek Library/.test(t)), license: by('droits')[0], sections: [] };
  for (const x of docs) {
    if (x === front || all(x.body, 'nav').length) continue;
    const stack = [];
    for (const k of x.body.kids) {
      const deep = /^h([1-6])$/.exec(k.tag || '');
      const t = k.tag ? line(textOf(k)) : '';
      if (deep) {
        const a = +deep[1];
        const top = stack[stack.length - 1];
        // (a second one of the file's first rank is a title in the text)
        if (stack.length && a <= stack[0].a) (top.s.blocks ||= []).push({ type: 'head', text: t });
        else {
          while (stack.length && stack[stack.length - 1].a >= a) stack.pop();
          const s = { label: t, blocks: [], children: [] };
          (stack.length ? stack[stack.length - 1].s.children : d.sections).push(s);
          stack.push({ a, s });
        }
        continue;
      }
      if (k.tag !== 'p' || !t) continue;
      if (!stack.length) d.sections.push((stack[0] = { a: 2, s: { label: '', blocks: [], children: [] } }).s);
      const ref = k.kids.find((q) => q.tag === 'span' && q.a.class === 'ref');
      const type = /^(?:speaker|stage|line)$/.test(k.a.class || '') ? k.a.class : 'paragraph';
      stack[stack.length - 1].s.blocks.push({ type, text: ref ? line(textOf({ kids: k.kids.filter((q) => q !== ref) })) : t, ...(ref && { ref: line(textOf(ref)) }) });
    }
  }
  return d.sections.length ? d : null;
}

// what the library calls its authors: “PROCLUS Phil.”, “CORINNA Lyr.”
const POET = /\b(?:Trag|Comic|Lyr|Epic|Eleg|Epigr|Iambogr|Iamb|Mimogr|Bucol|Parod|Hymnogr|Poet)\.|\b(?:Poeta|(?:Lyrica|Tragica|Comica|Epica|Iambica) Adespota|Anthologia\p{L}* Graec\p{L}*)\b/u;
const PROSE = /\b(?:Phil|Hist|Med|Rhet|Gramm|Theol|Eccl|Orat|Math|Geogr|Astrol|Astron|Soph|Tact|Mech|Geom|Biogr|Apol|Doxogr|Mus|Paradox)\.|^(?:schol|glossae|lexic|etymolog|comment|vitae?\b|acta\b|evangel|testament|septuag|sententiae|prolegom)/iu;
const poetOf = (author, title) => {
  const verses = POET.test(author) || /epigramm|hymn|carmin|cantic|poem|iambi|elegi|ἐπιγράμματ|ὕμν/iu.test(title);
  return verses === PROSE.test(author) ? null : verses;
};
const BRACE = /\{([^{}]*)\}/g;
// (Βιβλίον βʹ, ΛΟΓΟΣ ΤΡΙΤΟΣ, Πρᾶξις σὺν θεῷ γʹ: the parts of a work)
const isBook = (t) => /(?:βιβλι(?:ον|ων)|λογοσ|τομοσ|πραξισ|ομιλια)(?!\p{L})/u.test(plain(t)) && /(?:πρωτ|δευτερ|τριτ|τεταρτ|πεμπτ|εκτ|εβδομ|ογδο|ε?νατ|δεκατ)\p{L}{1,3}(?!\p{L})|(?<!\p{L})[α-ωϛϟϡ]{1,3}[ʹ'΄´]/u.test(plain(t));
const plain = (t) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ς/g, 'σ');
/**
 * Braces in these files: who speaks ({ΒΑΣ.} Τοῦτο …), a title over what follows, a dash where another one speaks, where a lexicon has
 * it from ({Epim.}). What an editor struck out ({τὸ}) stands in them too, and keeps them. rows → rows, with who and title said.
 */
function unbrace(rows, story) {
  if (!rows.some((r) => r.t && r.t.includes('{'))) return rows;
  const seen = new Map();
  for (const r of rows) for (const m of (r.t || '').matchAll(/\{([^{}]{1,24})\}(\s*[^\s{])?/g)) {
    const n = m[1].trim();
    if (!/^[〈<([]?\p{Lu}/u.test(n) || n.split(/\s+/).length > 2) continue;
    if (!seen.has(n)) seen.set(n, { n: 0, on: 0 });
    seen.get(n).n++;
    if (m[2]) seen.get(n).on++;
  }
  const again = [...seen].filter(([n, x]) => x.n > 1 && x.on > 0.7 * x.n);
  const total = again.reduce((n, [, x]) => n + x.n, 0);
  const notes = again.filter(([n]) => story.lang === 'grc' && !/\p{Script=Greek}/u.test(n)).map(([n]) => n);
  // (ΒΑΣ., ΕΥΝ.; written small, they are those a catena quotes, unless they go on and on)
  const loud = again.filter(([n]) => !/\p{Ll}{2}/u.test(n)).reduce((n, [, x]) => n + x.n, 0) > 0.6 * total || total > 40;
  const speak = loud && again.length > 1 && total > 5 && !notes.length && !again.some(([, x]) => x.n > 0.93 * total) ? new Set([...seen].filter(([, x]) => x.on > 0.7 * x.n).map(([n]) => n)) : new Set();
  const long = speak.size ? longNames([...speak].filter((n) => flat(n).length > 4).map((n) => ({ n: nameOf(n), count: seen.get(n).n })), story) : null;
  const out = [];
  const title = (r, t) => {
    t = t.replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(t)) return;
    const last = out[out.length - 1];
    // (ΠΡΟΚΛΟΥ · ΠΛΑΤΩΝΙΚΟΥ ΦΙΛΟΣΟΦΟΥ · ΒΙΒΛΙΟΝ ΠΡΩΤΟΝ, a line each; a number, and what it is the number of)
    const one = last && last.brace && last.t.length + t.length < 150 && ((!/\p{Ll}{2}/u.test(last.t) && !/\p{Ll}{2}/u.test(t) && /\p{Lu}{2}/u.test(last.t) && /\p{Lu}{2}/u.test(t) && !isBook(last.t)) || /^[〈<([]?(?:\p{L}{1,4}[ʹ΄'´]|\d+)\.?[〉>)\]]?\.?$/u.test(last.t));
    if (one) last.t += (/[.·,]$/.test(last.t) || /\p{Ll}/u.test(t) ? ' ' : ' ') + t;
    else out.push({ path: r.path, t, title: true, brace: true });
  };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r.t || !/[{}]/.test(r.t)) {
      out.push(r);
      continue;
    }
    let t = r.t;
    // (one that is closed some lines further on)
    if ((t.match(/\{/g) || []).length > (t.match(/\}/g) || []).length) {
      let k = i + 1;
      let s = t;
      while (k < rows.length && k < i + 9 && rows[k].t && !/[{}]/.test(rows[k].t)) s = s.replace(/(\p{Ll}\p{M}*)[-‐]$/u, '$1\u0001') + ' ' + rows[k++].t;
      const end = k < rows.length && k < i + 9 && rows[k].t ? rows[k].t.indexOf('}') : -1;
      if (end >= 0 && !/\{/.test(rows[k].t.slice(0, end))) {
        if (/^\s*\{/.test(t)) {
          s = (s.replace(/(\p{Ll}\p{M}*)[-‐]$/u, '$1\u0001') + ' ' + rows[k].t.slice(0, end + 1)).replace(/\u0001 /g, '');
          const rest = rows[k].t.slice(end + 1).replace(/^[\s.]+/, '');
          s = s.replace(/[{}]/g, '');
          // (two sentences, or the middle of one: verses that are quoted)
          const before = out[out.length - 1];
          if ((/\p{L}{4}[.;·]\s+\p{Lu}/u.test(s) && /\p{Ll}{4}/u.test(s)) || (/\p{Ll}{2}/u.test(s) && before && before.t && !before.title && !/[.;:·—!»”][\s>〉]*$/.test(before.t))) out.push({ path: r.path, t: s });
          else title(r, s);
          rows = [...rows.slice(0, k), { ...rows[k], t: rest }, ...rows.slice(k + 1)];
          i = rest ? k - 1 : k;
          continue;
        }
        // (inside a text: what was struck out)
      } else t = t.replace(/\{(?=[^{}]*$)/, '');
    }
    // (a table of contents and the first chapter in one piece: “… πολυημέρου. {Κεφάλαια τοῦ δευτέρου λόγου.} αʹ Περὶ …”)
    const inner = t.search(/(?<=[.·;:—–]\s*)\{\p{Lu}[^{}]{5,160}\}/u);
    if (inner > 0 && !speak.has(t.slice(inner + 1, t.indexOf('}', inner)).trim())) {
      rows = [...rows.slice(0, i), { ...r, t: t.slice(0, inner).trim() }, { ...r, t: t.slice(inner) }, ...rows.slice(i + 1)];
      i--;
      continue;
    }
    // (critical signs at the edge of a papyrus)
    t = t.replace(/\{([^{}\p{L}\p{N}]*)\}\s*/gu, (m, x) => (/[-–—]/.test(x) ? '— ' : ''));
    const lead = t.match(/^\s*\{([^{}]*)\}[\s.]*/);
    if (lead && !speak.has(lead[1].trim()) && !(lead[1].length < 24 && !/\p{Lu}|[ʹ΄'´\d]/u.test(lead[1]) && t.length > lead[0].length)) {
      if (notes.includes(lead[1].trim())) t = `(${lead[1].trim()}) ${t.slice(lead[0].length)}`;
      else {
        title(r, lead[1]);
        t = t.slice(lead[0].length);
      }
    }
    if (!speak.size) {
      if (t.trim()) out.push({ ...r, t: t.trim() });
      continue;
    }
    let who = '';
    let from = 0;
    for (const m of t.matchAll(BRACE)) {
      if (!speak.has(m[1].trim())) continue;
      const before = t.slice(from, m.index).trim();
      if (before) out.push({ ...r, t: before, ...(who && { who }) });
      who = long(m[1].trim().replace(/[〈〉<>()[\]]/g, '').replace(/\.$/, ''));
      from = m.index + m[0].length;
    }
    if (t.slice(from).trim()) out.push({ ...r, t: t.slice(from).trim(), ...(who && { who }) });
  }
  // (the first title is that of the first book, if the others are books)
  const heads = out.filter((r) => r.brace);
  for (const r of heads) if (isBook(r.t)) r.top = true;
  if (heads.some((r) => r.top) && out[0] === heads[0]) heads[0].top = true;
  return out;
}

/**
 * “<Πλατωνικοῦ Τιμαίου>”: what these editions print with its letters spaced out, often over many lines. Text by text, in their order:
 * each with SPACED[0] … SPACED[1] around what is. (Other libraries write so what an editor added: 〈ὅτι〉.)
 */
function spacer(d, texts) {
  const all = texts.join('\n');
  const [a, b] = [(all.match(/</g) || []).length, (all.match(/>/g) || []).length];
  if (!a && !b) return (t) => t;
  const ours = /^Corpus local/.test(d.publisher || '') || (!d.publisher && /〈/.test(all));
  if (!ours) return (t) => t.replace(/<([^<>]{1,90})>/g, '〈$1〉');
  const on = Math.abs(a - b) < 0.03 * a; // (as many closed as opened)
  let open = 0;
  return (t) => {
    let out = open ? SPACED[0] : '';
    for (const c of t) {
      if (c === '<') open ||= ((out += SPACED[0]), 1);
      else if (c === '>') open &&= ((out += SPACED[1]), 0);
      else out += c;
    }
    if (open) (out += SPACED[1]), (open += t.length);
    if (!on || open > 4000) open = 0;
    return out;
  };
}

function readProse(d, story, named = (n) => n) {
  let rows = [];
  const path = [];
  let who = '';
  const go = (s) => {
    const p = labelled(s.label, s.title);
    // (what holds a title is no division of the text)
    const div = p && !(p.head && !p.t);
    if (div) path.push(p);
    let k = 0;
    for (const b of s.blocks || []) {
      let t = (b.text || '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      if (b.type === 'speaker') {
        who = /[\p{L}]/u.test(t) ? named(nameOf(t)) : '—';
        continue;
      }
      if (b.type === 'note') t = t.replace(/(\p{Ll}\p{M}*)[-‐] (?=\p{Ll})/gu, '$1').replace(/<([^<>]{1,90})>/g, '〈$1〉');
      const more = b.ref ? [{ k: 'line', n: String(b.ref) }] : [];
      if (b.type === 'note') {
        const last = rows[rows.length - 1];
        // (“St. III p. 411”: a page of the old edition)
        if (/^(?:St|Steph|p|pp|pag|fol)\b\.?.{0,24}\d+\w?\.?$/.test(t)) rows.push({ path: path.slice(), runs: [{ t: t, s: SUP | LNUM, sec: 1 }] });
        else if (last && !/^\W*\p{Script=Greek}/u.test(t)) {
          const id = 'n' + (story.notes.size + 1);
          story.notes.set(id, [{ k: 'p', runs: [{ t, s: 0 }] }]);
          last.note = [...(last.note || []), id];
        } else rows.push({ path: path.slice(), t, go: false });
      } else if (b.type === 'head') rows.push({ path: path.slice(), t, title: true });
      else rows.push({ path: [...path, ...more], t, ...(p && p.head && { title: true }), ...(b.type === 'stage' && { cls: 'stage' }), ...(who && b.type !== 'stage' && { who }), ...(k++ && b.type === 'paragraph' && !who && { second: true }) }), (who = b.type === 'stage' ? who : '');
    }
    for (const c of s.children || []) if (typeof c === 'object') go(c);
    if (div) path.pop();
  };
  for (const s of d.sections) go(s);
  rows = unbrace(rows, story);
  const speaks = rows.some((r) => r.who) ? null : speakersIn(rows.filter((r) => r.t).map((r) => r.t), story);
  const list = [];
  // (several paragraphs in one division are paragraphs, unless each is one line of the printed page)
  const lens = rows.filter((r) => r.second).map((r) => r.t.length);
  const lined = lens.length > 20 && lens.filter((n) => n < 90).length > 0.85 * lens.length;
  for (const r of rows) {
    const parts = speaks && r.t && !r.title ? speaks(r.t) : [{ t: r.t }];
    parts.forEach((p, i) => list.push({ path: r.path, ...(r.runs ? { runs: r.runs } : { t: p.t }), ...(r.cls && { cls: r.cls }), ...(r.title && { title: true, ...(r.top && { top: true }) }), ...(p.who || (r.who && !i) ? { who: p.who || r.who } : r.go === false || (r.second && !lined && !i) ? { go: false } : {}), ...(r.note && i === parts.length - 1 && { runs: [{ t: p.t, s: 0 }, ...r.note.map((n) => ({ n, s: 0 }))] }) }));
  }
  const mark = spacer(d, list.map((x) => x.t || ''));
  for (const x of list) if (x.t) x.t = x.title ? x.t.replace(/[<>]/g, '') : mark(x.t);
  story.blocks = flow(list, (t) => [{ t, s: 0 }], story);
  tidyUp(story);
  return story;
}

export const isReadingFile = (s) => /^\s*\{/.test(s) && /"sections"\s*:/.test(s) && /"(?:urn|schemaVersion)"\s*:/.test(s);

/** Its reading files: { title, author, sections: [{ label, title, blocks: [{ type, text, ref }] }] }. */
export const readReadingFile = (src) => fromLibrary(JSON.parse(src));
export function fromLibrary(d) {
  const story = empty();
  const caps = (s) => (s && !/\p{Ll}{2}/u.test(s.replace(/\b(?:Trag|Comic|Epic|Phil|Hist)\.?$/, '')) ? nameOf(s.replace(/\s+(?:Trag|Comic|Epic|Phil|Hist|Lyr|Eleg|Med|Rhet|Scr\. Eccl)\.?$/, '')) : s || '');
  story.title = d.titleGreek || d.title || '';
  if (d.titleGreek && d.title && d.title !== d.titleGreek) story.subtitle = d.title;
  story.greekTitle = d.titleGreek || '';
  story.author = caps(d.author || d.authorityName || '');
  story.year = +(String(d.date || '').match(/\d{4}/) || [0])[0];
  for (const e of d.editors || []) story.others.push(typeof e === 'string' ? e : e.name || '');
  story.others = story.others.filter(Boolean);
  for (const x of [d.sourceCitation || d.sourceCitationShort, d.sourceUrl, d.license || d.availability]) if (typeof x === 'string' && x) story.rights.push(x);
  const texts = [];
  const each = (s, f) => {
    f(s);
    for (const c of s.children || []) if (typeof c === 'object') each(c, f);
  };
  for (const s of d.sections) each(s, (x) => (x.blocks || []).forEach((b) => texts.push(b.text || '')));
  const t = tongue(texts.join('\n').slice(0, 300000));
  Object.assign(story, { lang: t.lang, greek: t.greek, han: !!t.han, poet: poetOf(`${d.author || ''} ${d.authorityName || ''}`.trim(), `${d.title || ''} ${d.titleGreek || ''}`) });
  story.bookName = bookName(story);

  // {Τρ.} δράσω: a speaker cut short; who that is, is known from the first of his lines, if he is written out anywhere
  const full = [];
  const brief = new Set();
  let i = 0;
  for (const s of d.sections) each(s, (x) => (x.blocks || []).forEach((b) => {
    i++;
    if (b.type === 'speaker' && !/^\P{Ll}{1,4}\.$/u.test(b.text.trim())) full.push({ n: nameOf(b.text), at: i });
    const m = (b.text || '').match(/^\{([^{}]{1,40})\}/);
    if (m) (/[.]$/.test(m[1].trim()) ? brief.add(flat(m[1])) : full.push({ n: nameOf(m[1]), at: i }));
  }));
  const kinds = (story.kinds = new Map());
  for (const s of d.sections) each(s, (x) => (x.blocks || []).forEach((b) => kinds.set(b.type, (kinds.get(b.type) || 0) + 1)));
  const blocks = [...kinds.values()].reduce((a, b) => a + b, 0);
  const long = longNames(full, story);
  // (a prose author's letter whose lines are said to be verse)
  const lines = [];
  if (story.poet === false) for (const s of d.sections) each(s, (x) => (x.blocks || []).forEach((b) => b.type === 'line' && b.text && lines.push(b.text)));
  if ((kinds.get('line') || 0) < 0.3 * (blocks - (kinds.get('speaker') || 0)) || (lines.length > 7 && !kinds.get('speaker') && !isVerse(lines, story.lang, null))) {
    if (!kinds.get('speaker') && !brief.size && full.length < 4) return readProse(d, story);
    // (who speaks stands in braces, in verse; a title does too, in anything)
    const said = [];
    const names = new Map();
    let on = 0;
    for (const s of d.sections) each(s, (x) => (x.blocks || []).forEach((b) => {
      const m = (b.text || '').trim().match(/^\{([^{}]{1,40})\}\s*(\S?)/);
      if (m) names.set(m[1], (names.get(m[1]) || 0) + 1), (on += m[2] ? 1 : 0);
      if (b.type === 'paragraph' && (b.text || '').replace(BRACE, '').trim()) said.push(b.text.replace(BRACE, ''));
    }));
    const all = [...names.values()].reduce((a, n) => a + n, 0);
    const again = [...names.values()].reduce((a, n) => a + (n > 1 ? n : 0), 0);
    // (Lucian's people speak in prose)
    if (!isVerse(said, story.lang, story.poet) || (!kinds.get('speaker') && Math.max(on, again) < 0.5 * all)) return readProse(d, story, long);
  }
  const raw = [];
  let begun = false;
  let verses = 0;
  for (const s of d.sections) each(s, (x) => (x.blocks || []).forEach((b) => (verses += b.type === 'line' ? 1 : 0)));
  let book;
  const PART = { strophe: 'στρ.', antistrophe: 'ἀντ.', epode: 'ἐπῳδ.', mesode: 'μεσῳδ.' };
  // (“ΠΑΙΣ (ἔσωθεν)”: who, and where from)
  const enter = (t) => {
    const m = t.match(/^(.*?)\s*\(([^()]*)\)[.:]?$/);
    raw.push({ enter: long(nameOf(m ? m[1] : t)) });
    if (m) raw.push({ runs: say(m[2]), stage: true });
  };
  const spread = (s) => {
    const m = String(s.label || '').match(/^(.*?)\s*(\d+)([a-z]?)$/i);
    const kind = m ? m[1].toLowerCase() : '';
    const n = m ? +m[2] : 0;
    // “Section 110”, “Level-Z 184”: the number of its first line
    let sure = /^(?:section|level-z|line|verse)$/.test(kind) ? n : 0;
    const was = book;
    if (/^(?:book|rhapsody)$/.test(kind)) book = m[2];
    else if (/^(?:epigram|poem|fragment|column)$/.test(kind) && (s.blocks || []).length < 15 && !s.title) raw.push({ enter: String(n) });
    else if (/^(?:epigram|poem|fragment|hymn|column)$/.test(kind)) raw.push({ head: { k: 'h', lvl: 1, lvl0: 2, depth: 1, open: false, runs: [{ t: s.title || String(n), s: 0 }] } });
    const titled = / (?:t|tit)$/.test(s.label || '');
    let gap = !!PART[kind] || /^(?:choral|lyric|parodos|stasimon|kommos)$/.test(kind);
    if (PART[kind] && (s.blocks || []).length) raw.push({ strophe: PART[kind] });
    for (const b of s.blocks || []) {
      let t = (b.text || '').trim();
      if (!t) continue;
      if (b.type === 'speaker') {
        enter(/^\(?[-–—]\)?$/.test(t) ? '—' : t);
        continue;
      }
      if (b.type === 'line') begun = true;
      if (b.type === 'stage') {
        raw.push({ runs: say(t), stage: true });
        continue;
      }
      if (b.type === 'note') {
        if (/πρόσωπα/.test(t)) raw.unshift({ head: { k: 'p', cls: 'cast', runs: say(t) } });
        // (what editors read, in Latin; what is lost, and what happens, stand where they are)
        else if (begun && verses && !/\b(?:lines?|ll?\.|missing|lost)\b/.test(t) && (/\p{Script=Latin}{2}|:/u.test(t))) raw.push({ app: say(t) });
        else raw.push({ runs: say(t), stage: true });
        continue;
      }
      // (among verse: those who come on; the head of a printed page; what is noted at its foot)
      if (b.type === 'paragraph' && verses) {
        if (/^\d{0,3}\s*\p{Script=Latin}*\p{Lu}{4,}[\p{Lu} .]*\d{0,3}$/u.test(t) && !/\p{Script=Greek}/u.test(t)) continue;
        if (begun) raw.push({ app: say(t) });
        else raw.push({ head: { k: 'p', cls: 'cast', runs: say(t) } });
        continue;
      }
      const m = t.match(/^\{([^{}]{1,40})\}\s*/);
      if (m) t = t.slice(m[0].length);
      // (“Level-Z tit”: the name of a play its fragments are of)
      if (m && titled && !t) {
        raw.push({ head: { k: 'h', lvl: 1, lvl0: 2, depth: 1, open: false, runs: say(m[1]) } });
        continue;
      }
      if (m) enter(m[1]);
      if (!t) continue;
      const r = String(b.ref || '').match(/^(\d+)([a-z]?)$/i);
      // ({Αλ.} in the middle of a line: the other half is his)
      const halves = t.split(/\s*\{([^{}]{1,40})\}\s*/);
      raw.push({ runs: say(halves[0]), sure: r ? (r[2] ? 0 : +r[1]) : sure, book, gap, half: !!r && /[b-z]/i.test(r[2]) });
      for (let q = 1; q < halves.length; q += 2) if (halves[q + 1]) enter(halves[q]), raw.push({ runs: say(halves[q + 1]), half: true, book });
      sure = 0;
      gap = false;
    }
    for (const c of s.children || []) if (typeof c === 'object') spread(c);
    book = was;
  };
  const mark = spacer(d, texts);
  const say = (t) => spaced([{ t: mark(t.replace(/\s+/g, ' ')), s: 0 }]);
  for (const s of d.sections) spread(s);
  story.blocks = settle(raw, say, story);
  braced(story.blocks, say);
  tidyUp(story);
  return story;
}
