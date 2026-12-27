// A book in the base format of the Deutsches Textarchiv (TEI, page by page as it was printed): Idealism Edition's volumes, and the
// archive's own. Every line and page of the print is marked in it, what is spaced out, slanted or set in another type, notes that run
// on over the page. Here it becomes a book again: lines and pages closed up, the page's number in the margin.

import { B, I, LNUM, SC, SUB, SUP, WIDE } from './faces.js';
import { all, one, textOf } from './markup.js';
import { asPlay, longNames, nameOf, namesIn, rolesOf } from './plays.js';
import { bookName, parted } from './prose.js';
import { open, quoted, tongue } from './txt.js';

const line = (s) => s.replace(/\s+/g, ' ').trim();
const said = (runs) => runs.map((r) => (r.t === undefined || r.sec ? '' : r.t)).join('');
export const isDta = (s) => /deutschestextarchiv|basisformat/i.test(s.slice(0, 9000)) || (/<hi rendition="#/.test(s) && /<pb [^>]*facs="#/.test(s));

/** “#et #smaller” → its words. */
const looks = (a) => (a.rendition || '').split(/\s+/).map((x) => x.replace(/^#/, ''));
const STYLE = { g: WIDE, i: I, b: B, k: SC, sup: SUP, sub: SUB, fr: I };
const styled = (k, s) => {
  for (const x of looks(k.a)) s |= x === 'aq' ? (/\p{L}{2}/u.test(textOf(k)) ? I : 0) : STYLE[x] || 0;
  return s;
};
// what is the page's, not the book's
const QUIET = new Set(['fw', 'cb', 'figure', 'graphic', 'anchor', 'teiheader', 'titlepage', 'titlepart', 'doctitle', 'docimprint', 'docauthor', 'gap-note', 'index']);
const BLOCK = new Set(['div', 'p', 'lg', 'l', 'sp', 'list', 'table', 'head', 'quote', 'cit', 'epigraph', 'argument', 'opener', 'closer', 'postscript', 'trailer', 'floatingtext', 'castlist', 'stage']);
const LINE = '\u0003'; // (where a printed line ends)
const TIED = '\u0004'; // (… in the middle of a word, and its hyphen is gone already)
const PAGE = '\u0005';
const page = (n) => [{ t: n, s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 }];

export function readDta(root, story, name = '') {
  const head = one(root, 'teiheader');
  const text = one(root, 'text') || root;
  header(head, story, name);
  const t = tongue(line(textOf(text)).slice(0, 400000));
  const own = { deu: 'de', ger: 'de', de: 'de', lat: 'la', la: 'la', eng: 'en', en: 'en', fra: 'fr', fr: 'fr' }[(((head && one(head, 'language')) || { a: {} }).a.ident || text.a['xml:lang'] || root.a['xml:lang'] || '').toLowerCase()];
  if (own && own !== t.lang && !(own === 'de' && /^de/.test(t.lang))) t.lang = own;
  Object.assign(story, { lang: t.lang, greek: t.greek, han: !!t.han });
  story.bookName = bookName(story);

  // notes: called where they stand or by their name, and going on under another one
  const byId = new Map(all(text, 'note').filter((n) => n.a['xml:id']).map((n) => ['#' + n.a['xml:id'], n]));
  const called = new Map();
  for (const r of all(text, 'ref')) if (byId.has(r.a.target) && !called.has(r.a.target)) called.set(r.a.target, r);
  let count = 0;
  const noteOf = (n) => {
    const seen = new Set();
    let runs = [];
    for (let k = n; k && !seen.has(k); k = byId.get(k.a.next)) {
      seen.add(k);
      runs.push(...(runs.length ? [{ t: LINE, s: 0 }] : []), ...raw({ kids: k.kids }, 0, true));
    }
    runs = close(runs, t.lang);
    // (its mark once more: “∗) Den gewöhnlichen …”)
    const first = runs.find((r) => r.t);
    if (first) first.t = first.t.replace(/^\s*\(?(?:[*∗†‡⁎§]+|[¹²³⁰-⁹]+|\d{1,3}(?=\)))\s*\)?\s*/u, '');
    if (!said(runs).trim()) return null;
    const id = 'n' + ++count;
    story.notes.set(id, [{ k: 'p', runs }]);
    return id;
  };

  let pend = ''; // (a page begins, and nothing stands on it yet)
  /** What stands in a paragraph, a verse, a note: as it comes, its lines' ends still in it. */
  function raw(node, s = 0, inNote = false) {
    const out = [];
    const go = (n, s) => {
      for (const k of n.kids) {
        if (k.t !== undefined) {
          const x = k.t.replace(/\s+/g, ' ');
          if (x) out.push({ t: x, s });
          continue;
        }
        const { tag, a } = k;
        if (tag === 'pb') {
          const p = paged(a.n);
          if (!inNote && p) out.push({ t: PAGE, s: 0, page: p });
        } else if (QUIET.has(tag)) continue;
        else if (tag === 'lb') out.push({ t: a.break === 'no' ? TIED : LINE, s: 0 });
        else if (tag === 'pc') {
          // (a hyphen the print needed and the word doesn't)
          if (!a.force) go(k, s);
        } else if (tag === 'note') {
          if (a.prev || aside(k)) continue;
          if (a['xml:id'] && called.has('#' + a['xml:id'])) continue;
          const id = noteOf(k);
          if (id) out.push({ n: id, s: 0 });
        } else if (tag === 'ref' && byId.has(a.target)) {
          const id = called.get(a.target) === k ? noteOf(byId.get(a.target)) : null;
          if (id) out.push({ n: id, s: 0 });
        } else if (tag === 'seg' && a.type === 'marke') continue;
        else if (tag === 'choice') {
          const best = ['corr', 'reg', 'expan'].map((x) => k.kids.find((q) => q.tag === x)).find(Boolean) || k.kids.find((x) => x.tag);
          if (best) go(best, s);
        } else if (tag === 'space') out.push({ t: a.dim === 'vertical' ? LINE : ' ', s });
        else if (tag === 'gap') out.push({ t: '[…]', s });
        else if (tag === 'supplied') out.push({ t: '[', s }), go(k, s), out.push({ t: ']', s });
        else if (tag === 'milestone') continue;
        else if (tag === 'foreign') go(k, styled(k, s) | (/^(?:grc|el|he|ar)/.test(a['xml:lang'] || '') || !a['xml:lang'] ? 0 : I));
        else go(k, styled(k, s));
      }
    };
    go(node, s);
    return out;
  }
  const paged = (n) => {
    const p = (n || '').replace(/^\[(.*)\]$/, '$1').trim();
    return /^(?:\d{1,4}[a-z*]?|[ivxlcdm]{1,8})$/i.test(p) ? p : '';
  };
  /** The numbers a print has at its edge: every fifth line, the pages of an older one. */
  const aside = (k) => /^(?:left|right|margin)$/.test(k.a.place || '') && !/\p{L}{2}/u.test(textOf(k));
  const inline = (node, s = 0) => close(raw(node, s), t.lang);

  const { blocks } = story;
  const last = () => blocks[blocks.length - 1];
  const put = (b) => {
    if (b.runs && !b.runs.some((r) => r.n || (r.t && r.t.trim() && !r.sec))) return null;
    // (a page's number waits for the first word on it)
    if (pend && b.k === 'p') b.runs.unshift(...page(pend));
    if (pend && b.k === 'p') pend = '';
    blocks.push(b);
    return b;
  };
  let small = 0; // (inside what is about the text: variants)
  let torn = false; // a page has ended since the last block
  let who = '';
  const speeches = all(text, 'sp').length;
  const verses = all(text, 'l').length;
  const spoken = all(text, 'sp').reduce((n, x) => n + all(x, 'l').length + all(x, 'p').length, 0);
  const play = speeches > 12 && spoken > 0.45 * (verses + all(text, 'p').length);

  const paragraph = (k, more = {}) => {
    // verse, a list, a table in it: piece by piece
    if (k.kids.some((x) => x.tag && BLOCK.has(x.tag))) {
      let run = [];
      const flush = () => (run.some((x) => x.tag || (x.t || '').trim()) && paragraph({ tag: 'p', a: k.a, kids: run }, { ...more, flat: 1 }), (run = []));
      for (const x of k.kids) x.tag && BLOCK.has(x.tag) ? (flush(), walk({ kids: [x] })) : run.push(x);
      return flush();
    }
    const runs = inline(k);
    const is = looks(k.a);
    const b = { k: 'p', runs, ...(is.includes('c') && { align: 'center' }), ...(is.includes('right') && { align: 'right' }), ...((is.includes('smaller') || small) && { cls: 'small' }), ...more };
    // (its first half stood on the page before)
    const p = last();
    const words = said(runs).trim();
    if (torn && p && p.k === 'p' && !p.align && !b.align && (p.cls || '') === (b.cls || '') && !b.who && words) {
      const before = said(p.runs).trim();
      if (!/[.!?:;…»“”"’)\]]\s*[—–-]?$/u.test(before) || /^[^\p{L}]*\p{Ll}/u.test(words)) {
        const mark = pend ? page(pend) : [];
        pend = '';
        p.runs = close([...p.runs, { t: LINE, s: 0 }, ...mark, ...runs], t.lang);
        torn = false;
        return;
      }
    }
    if (who && b.runs.length) (b.who = who), (who = '');
    if (play && !b.cls && !b.align) b.play = 1;
    if (put(b)) torn = false;
  };

  /** A poem, its stanzas: every fifth line counted as the print counts them. */
  const poem = (k) => {
    const list = [];
    const go = (n) => {
      let first = true;
      n.kids.forEach((x, i) => {
        if (x.tag === 'l') {
          const next = n.kids.slice(i + 1).find((q) => q.tag);
          list.push({ l: x, stanza: first, no: next && next.tag === 'lb' && /^\d+$/.test(next.a.n || '') ? +next.a.n : 0 });
          first = false;
        } else if (x.tag === 'pb') list.push({ page: paged(x.a.n) });
        else if (x.tag === 'head') list.push({ title: x });
        else if (x.tag === 'lg') go(x);
        else if (x.tag === 'note' && !x.a.prev && !aside(x)) list.push({ note: x });
        else if (x.tag && !QUIET.has(x.tag) && x.tag !== 'lb' && x.tag !== 'space' && x.tag !== 'milestone') list.push({ other: x });
      });
    };
    go(k);
    const indented = (x) => looks(x.a).some((r) => /^et\d?$/.test(r));
    let begun = false;
    // (how many lines each of its stanzas has)
    list.forEach((x, i) => {
      if (!x.stanza) return;
      let n = 1;
      while (list[i + n] && list[i + n].l && !list[i + n].stanza) n++;
      x.lines = n;
      x.whole = !!(list[i + n] && list[i + n].stanza);
    });
    for (const x of list) {
      if (x.page !== undefined) {
        pend = x.page || pend;
        torn = true;
        continue;
      }
      if (x.title) {
        titled(x.title, 2);
        begun = false;
        continue;
      }
      if (x.note) {
        const id = x.note.a['xml:id'] && called.has('#' + x.note.a['xml:id']) ? null : noteOf(x.note);
        if (id && last() && last().runs) last().runs.push({ n: id, s: 0 });
        continue;
      }
      if (x.other) {
        walk({ kids: [x.other] });
        continue;
      }
      const runs = inline(x.l);
      const deep = looks(x.l.a).map((r) => (/^et(\d?)$/.exec(r) || [])[1]).find((r) => r !== undefined);
      const b = { k: 'p', cls: 'verse', in: deep === undefined ? 0 : Math.min(4, +deep || 1), runs };
      const p = last();
      // (the page ended in the middle of a stanza? one like the others in this poem has so many lines, begins further in, ends with a stop)
      let goesOn = false;
      if (x.stanza && torn && p && p.cls === 'verse' && !begun) {
        const usual = mode(stanzas.filter((q) => q.whole).map((q) => q.lines).concat(list.filter((q) => q.whole).map((q) => q.lines)));
        const had = stanzas.length ? stanzas[stanzas.length - 1].lines : 0;
        const ins = [...stanzas.slice(0, -1), ...stanzas.slice(-1).filter((q) => !q.half)];
        if (usual && had && had !== usual && had + x.lines === usual) goesOn = true;
        else if (usual && had === usual) goesOn = false;
        else if (ins.length && ins.every((q) => q.in) && !indented(x.l)) goesOn = true;
        else goesOn = !/[.!?:;…»“”"’—–-]\s*$/u.test(said(p.runs));
      }
      if (x.stanza) {
        if (goesOn) Object.assign(stanzas[stanzas.length - 1] || {}, { lines: (stanzas.length ? stanzas[stanzas.length - 1].lines : 0) + x.lines, whole: x.whole });
        else stanzas.push({ lines: x.lines, whole: x.whole, in: indented(x.l) });
      }
      if (x.stanza && p && p.cls === 'verse' && !goesOn) b.gap = true;
      if (x.no && x.no % 5 === 0) b.no = String(x.no);
      if (who) (b.who = who), (who = '');
      if (looks(x.l.a).includes('smaller') || small) b.cls = 'verse';
      if (put(b)) torn = false;
      begun = true;
    }
  };
  let stanzas = []; // (since the last heading)
  const mode = (l) => {
    const n = new Map();
    for (const x of l) n.set(x, (n.get(x) || 0) + 1);
    const [best] = [...n].sort((a, b) => b[1] - a[1]);
    return best && best[1] > 1 && best[1] > 0.6 * l.length ? best[0] : 0;
  };

  const titled = (h, depth) => {
    const runs = inline(h).map((r) => (r.t === undefined || r.sec ? r : { ...r, s: r.s & ~(WIDE | B | SUP | SUB) })).filter((r) => !r.sec);
    if (!said(runs).trim()) return null;
    const b = { k: 'h', lvl: Math.min(3, depth), lvl0: depth + 1, depth, open: depth === 0, runs };
    // (a rule or three stars before it have done their work)
    if (last() && last().k === 'hr') blocks.pop();
    blocks.push(b);
    torn = false;
    stanzas = [];
    return b;
  };
  /** The print's own list of what is in it: its page numbers are another book's here, and Folio makes one. */
  const isContents = (k, front) => {
    if (/^(?:inhalt|contents|toc)/i.test(k.a.type || '')) return true;
    const h = k.kids.find((x) => x.tag === 'head');
    // (Fichte tells in his what each lecture says: that is his text)
    const parts = [...all(k, 'p'), ...all(k, 'item')].map((x) => line(textOf(x))).filter((x) => !/\.{4,}|(?:\. ){3,}|…{2}/.test(x));
    if (parts.filter((x) => x.length > 160 && !/(?:\d|[IVXLC]{2,})\W*$/.test(x)).length > 1 || (parts.length > 3 && parts.reduce((n, x) => n + x.length, 0) / parts.length > 110)) return false;
    // (it goes on under the names of its parts: lines that end with a page)
    if (front) {
      const rows = [...all(k, 'row').map((r) => all(r, 'cell').pop()).filter(Boolean), ...all(k, 'item')].map((x) => line(textOf(x)));
      if (rows.length > 2 && rows.filter((x) => /(?:^|[\s.…])(?:\d{1,4}|[IVXLC]+)\.?$/.test(x)).length > 0.6 * rows.length && !all(k, 'p').some((p) => textOf(p).length > 300)) return true;
    }
    return !!h && /^\W*(?:Inhalt(?:s-?\s?(?:verzeichni[sß]|übersicht|anzeige))?|Innhalt)(?: des \p{L}+ (?:Bandes|Theils|Teils|Buchs))?\W*$/iu.test(said(inline(h)));
  };

  const walk = (n, depth = 0, front = false) => {
    for (const k of n.kids) {
      if (k.t !== undefined) {
        if (/\p{L}{2}/u.test(k.t)) paragraph({ tag: 'p', a: {}, kids: [k] });
        continue;
      }
      const { tag, a } = k;
      if (tag === 'pb') {
        pend = paged(a.n) || pend;
        torn = true;
      } else if (tag === 'div') {
        if (isContents(k, front)) continue;
        const level = Math.max(depth, /^\d$/.test(a.n || '') ? +a.n - 1 : depth);
        const h = k.kids.find((x) => x.tag === 'head');
        const about = /^\W*Lesarten\b/i.test(h ? line(textOf(h)) : '');
        small += about ? 1 : 0;
        const had = blocks.length;
        walk(k, h ? level + 1 : level, front);
        small -= about ? 1 : 0;
        // (nothing came of it but its name)
        if (blocks.length === had + 1 && blocks[had] && blocks[had].k === 'h' && !k.kids.some((x) => x.tag === 'div')) blocks[had].open = false;
      } else if (tag === 'head') titled(k, Math.max(0, depth - 1));
      else if (tag === 'lg') poem(k);
      else if (tag === 'l') poem({ kids: [k] });
      else if (tag === 'p' || tag === 'ab' || tag === 'item' || tag === 'castitem') paragraph(k, tag === 'item' || tag === 'castitem' ? { flat: 1 } : {});
      else if (tag === 'signed' || tag === 'closer' || tag === 'dateline') paragraph(k, { align: 'right' });
      else if (tag === 'sp') {
        const s = k.kids.find((x) => x.tag === 'speaker');
        const w = s ? line(said(inline(s))).replace(/[.:]$/, '') : '';
        if (w && play) who = nameOf(w);
        else if (w) put({ k: 'p', cls: 'label', runs: [{ t: w + '.', s: 0 }] });
        walk({ kids: k.kids.filter((x) => x !== s) }, depth);
        who = '';
      } else if (tag === 'stage') put({ k: 'p', cls: 'stage', runs: inline(k, I) });
      else if (tag === 'table') {
        const rows = all(k, 'row').map((r) => r.kids.filter((c) => c.tag === 'cell').map((c) => ({ runs: inline(c) })));
        const wide = Math.max(0, ...rows.map((r) => r.length));
        for (const r of rows) while (r.length < wide) r.push({ runs: [] });
        if (wide > 1) blocks.push({ k: 'table', rows, bare: true });
        else for (const r of rows) if (r[0]) put({ k: 'p', runs: r[0].runs, flat: 1 });
      } else if (tag === 'milestone') {
        if (looks(a).includes('hr') && last() && last().k === 'p') blocks.push({ k: 'hr' });
      } else if (tag === 'note') {
        if (a.prev || aside(k) || (a['xml:id'] && called.has('#' + a['xml:id']))) continue;
        const id = noteOf(k);
        const p = [...blocks].reverse().find((b) => b.k === 'p');
        if (id && p) p.runs.push({ n: id, s: 0 });
        else if (id) put({ k: 'p', runs: story.notes.get(id)[0].runs }), story.notes.delete(id);
      } else if (tag === 'space') {
        if (last() && last().cls === 'verse') torn = false;
      } else if (QUIET.has(tag) || tag === 'lb') continue;
      else if (k.kids.some((x) => x.tag && BLOCK.has(x.tag))) walk(k, depth);
      else paragraph(k, tag === 'epigraph' ? { cls: 'small' } : {});
    }
  };
  for (const k of text.kids) if (k.tag === 'front' || k.tag === 'body' || k.tag === 'back' || k.tag === 'group' || k.tag === 'div') walk(k.tag === 'div' ? { kids: [k] } : k, 0, k.tag === 'front');
  untitle(story);
  while (blocks.length && blocks[blocks.length - 1].k === 'hr') blocks.pop();

  ranked(blocks);
  // (a note called in a heading: at the end of what it stands over)
  blocks.forEach((b, i) => {
    if (b.k !== 'h' || !b.runs.some((r) => r.n)) return;
    const p = blocks.slice(i + 1).find((x) => x.k === 'p');
    if (!p) return;
    p.runs.push(...b.runs.filter((r) => r.n));
    b.runs = b.runs.filter((r) => !r.n);
  });
  // (headings that start at the second or third level start at the first)
  const least = Math.min(...blocks.filter((b) => b.k === 'h' && b.toc !== false).map((b) => b.depth), 9);
  if (least && least < 9) for (const b of blocks) if (b.k === 'h') Object.assign(b, { depth: b.depth - least, lvl: Math.max(0, b.lvl - least), lvl0: b.lvl0 - least, open: b.depth - least === 0 });
  const every = [...blocks, ...[...story.notes.values()].flat()];
  if (every.some((b) => b.runs && b.runs.some((r) => r.t && r.t.includes('"')))) for (const b of every) for (const r of b.runs || []) if (r.t) r.t = quoted(r.t, story.lang);
  if (play && blocks.some((b) => b.who)) {
    story.play = true;
    // (“Meph.” is Mephistopheles)
    const count = new Map();
    for (const b of blocks) if (b.who) count.set(b.who, (count.get(b.who) || 0) + 1);
    const long = longNames([...count].filter(([n]) => n.length > 5).map(([n, c]) => ({ n, count: c })));
    for (const b of blocks) if (b.who && b.who.length < 6 && count.get(b.who) < 40) b.who = long(b.who);
    rolesOf(blocks, story, null);
  } else if (!speeches || speeches < 0.02 * blocks.length) {
    // (“Moser. Wehe dem, …”: nobody marked who speaks)
    // (a page's number may stand before the name)
    for (const b of blocks) {
      if (b.k !== 'p' || !b.runs[0] || !b.runs[0].sec) continue;
      const n = b.runs.findIndex((r) => !r.sec);
      if (n > 0) b.first0 = b.runs.splice(0, n);
    }
    namesIn(story);
    asPlay(story);
    for (const b of story.blocks) if (b.first0) (b.runs = [...b.first0, ...b.runs]), delete b.first0;
  }
  parted(story.blocks);
  open(story);
  return story;
}

/** The print's own title page, before anything is said: Folio sets one. What isn't of it (a dedication, a motto) stays. */
function untitle(story) {
  const { blocks } = story;
  // (its contents, in paragraphs: each ends with a page)
  const entry = (b) => b && b.k === 'p' && b.cls !== 'verse' && ((t) => t.length < 220 && /(?:\.{2,}|…|—|–|Seite|\s)\s*(?:\d{1,4}|[IVXLC]+)\.?$/.test(t))(said(b.runs).trim());
  const list = blocks.slice(0, 14).findIndex((b, i) => b.k === 'h' && /^\W*Inn?halt/i.test(said(b.runs)) && blocks.slice(i + 1, i + 7).filter(entry).length > 2);
  if (list >= 0) {
    let z = list + 1;
    const brief = (b) => b && b.k === 'p' && b.cls !== 'verse' && said(b.runs).length < 120;
    while (entry(blocks[z]) || (brief(blocks[z]) && (entry(blocks[z + 1]) || (brief(blocks[z + 1]) && entry(blocks[z + 2]))))) z++;
    blocks.splice(list, z - list);
  }
  const own = new Set(`${story.title} ${story.subtitle} ${story.author}`.toLowerCase().match(/\p{L}{3,}/gu) || []);
  const isTitle = (b) => {
    if (b.k === 'hr') return true;
    if ((b.k !== 'h' && b.k !== 'p') || b.cls === 'verse' || b.align === 'right') return false;
    const t = said(b.runs).trim();
    if (t.length > 330) return false;
    if (!/[\p{L}\p{N}]/u.test(t) || /^1[5-9]\d\d\.?$/.test(t)) return true;
    // (a line of its contents: “Zueignung an … Seite VII”)
    if (/(?:\.{3,}|…|—|\bSeite)\s*(?:\d{1,4}|[IVXLC]+)\.?$/.test(t)) return true;
    const words = t.toLowerCase().match(/\p{L}{3,}/gu) || [];
    return OF_TITLE.test(t) || (blocks.length > 1 && words.length > 1 && words.every((w) => own.has(w) || /^(?:von|der|die|das|des|und|nach|dem)$/.test(w)));
  };
  let to = 0;
  for (let i = 0; i < Math.min(blocks.length, 14); i++) {
    const b = blocks[i];
    if (isTitle(b)) to = i + 1;
    else if (b.cls === 'verse' || b.k === 'table' || (b.k === 'p' && said(b.runs || []).length > 140)) break;
  }
  // (what a chapter begins with is its name, whatever words are in it)
  while (to > 0 && blocks[to] && blocks[to].k !== 'h' && blocks[to - 1].k === 'h' && said(blocks[to - 1].runs).length < 60 && !/\b(?:Werke|Band|Verlag|[Hh]erausgegeben)\b/u.test(said(blocks[to - 1].runs))) to--;
  const kept = blocks.slice(0, to).filter((b) => !isTitle(b));
  blocks.splice(0, to, ...kept);
}
const OF_TITLE = /(?<!\p{L})(?:(?:[Ss]ämm?t(?:l|h?l)iche|SÄMM?TLICHE|[Gg]esammelte|Nachgelassene) (?:Werke|WERKE)|Werke\.|(?:\d+\.|[Ee]rster|[Zz]we[iy]ter|[Dd]ritter|[Vv]ierter|[Ff]ünfter|[Ss]echster|[Ss]iebenter|[Aa]chter) Band|[Hh]erausgegeben (?:von|und)|HERAUSGEGEBEN|Verlags?(?:-?[Aa]nstalt)?|Buchhandlung|Buchdrucker\p{L}*|Druck (?:von|der)|[Gg]edruckt|be[iy] (?:\p{Lu}[\p{L}.]+ ){1,4}\p{Lu}\p{L}+,? 1[5-9]\d\d|Marmorbüste|nach dem Gemälde|(?:Leipzig|Berlin|Stuttgart|Weimar|Jena|Tübingen|Wien|Hamburg|Riga|Prag)[^.]{0,60}\b1[5-9]\d\d\.?$|Professor der)(?!\p{L})/u;

const ROMAN = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
const NTH = ['erst', 'zwe[iy]t', 'dritt', 'viert', 'fünft', 'sechst', 'sieb(?:en)?t', 'acht', 'neunt', 'zehnt', 'e[iy]?lft', 'zwölft'].map((x) => new RegExp(`^${x}e`, 'iu'));
const PART = /^[^\p{L}\p{N}§]*(?:der |die |das )?(\p{L}+te[rsnm]?) (the?il|abthe?ilung|abschnitt|buch|band|[kc]apitel|hauptstück|act|aufzug|stück|sammlung|heft)(?!\p{L})/iu;
/** “III.”, “B.”, “b)”, “4.”, “§. 20.”, “α)” at the head of a heading: [[what kind of number, which]] (C. may be either). */
function numbers(t) {
  const p = t.match(PART);
  const nth = p ? NTH.findIndex((r) => r.test(p[1])) : -1;
  if (nth >= 0) return [[p[2].toLowerCase().replace('th', 't').replace(/^c/, 'k'), nth + 1]];
  const m = t.match(/^[^\p{L}\p{N}§]*(§{1,2}\.?\s*)?([IVXLCDM]+|[A-Z]|[a-z]|\d{1,3}|[α-ω])\s*(?:[.):]|$)/u);
  if (!m) return [];
  const [, sign, x] = m;
  if (sign) return [['§', +x || 0]];
  if (/\d/.test(x)) return [['1', +x]];
  if (/[α-ω]/u.test(x)) return [['α', 'αβγδεζηθικλμν'.indexOf(x) + 1]];
  const out = [];
  if (/^(?:[IVXLCDM]{2,}|[IVX])$/.test(x)) out.push(['I', [...x.toLowerCase()].reduce((n, c, i, a) => n + (ROMAN[c] < (ROMAN[a[i + 1]] || 0) ? -ROMAN[c] : ROMAN[c]), 0)]);
  if (x.length === 1) out.push([x === x.toUpperCase() ? 'A' : 'a', x.toLowerCase().charCodeAt(0) - 96]);
  return out;
}
/**
 * Headings all of one rank, though “I.” stands over “A.” and that over “a.”: put in order by their numbers. A number by itself belongs
 * to the name under it. Paragraphs (§) are no chapters.
 */
function ranked(blocks) {
  const alone = (t) => /^\W*(?:[IVXLCDM]+|[A-Za-z]|\d{1,3}|[α-ω])\s*[.):]?\W*$/u.test(t);
  for (let i = 0; i < blocks.length - 1; i++) {
    const [a, b] = [blocks[i], blocks[i + 1]];
    if (a.k !== 'h' || b.k !== 'h' || numbers(said(b.runs)).length) continue;
    // (“DER WAHRE GEIST,” “DIE SITTLICHKEIT.”)
    const [t, u] = [said(a.runs).trim(), said(b.runs).trim()];
    // (“ERSTER THEIL.” “DIE WISSENSCHAFT DER LOGIK”; “VORREDE” “zur zweiten Ausgabe”)
    if (!alone(t) && !(PART.test(t) && numbers(t).length && t.replace(PART, '').replace(/^ (?:der|des) \p{L}+/u, '').replace(/\P{L}/gu, '').length < 2) && !(/^\p{Ll}/u.test(u) && t.length < 60) && !/[,:]$|\b(?:der|die|das|des|von|und|oder|zu|in)$/iu.test(t)) continue;
    a.runs = [...a.runs, { t: ' ', s: 0 }, ...b.runs];
    blocks.splice(i + 1, 1);
    i--;
  }
  for (const b of blocks) if (b.k === 'h' && (numbers(said(b.runs))[0] || [])[0] === '§' && said(b.runs).length < 14) Object.assign(b, { toc: false, depth: Math.max(2, b.depth), lvl: Math.max(2, b.lvl), lvl0: 3, open: false });
  // (“1.”, “2.”, and no name to any of them: nothing to look up)
  const bare = blocks.filter((b) => b.k === 'h' && b.toc !== false && /^\W*(?:\d{1,3}|[IVXLC]+)\W*$/.test(said(b.runs)));
  if (bare.length > 6) for (const b of bare) b.toc = false;
  const heads = blocks.filter((b) => b.k === 'h' && b.toc !== false);
  const flat = new Map();
  for (const b of heads) flat.set(b.depth, (flat.get(b.depth) || 0) + 1);
  const [rank, many] = [...flat].sort((a, b) => b[1] - a[1])[0] || [0, 0];
  const mine = blocks.filter((b) => b.k === 'h' && b.depth === rank && b.toc !== false);
  if (many < 0.8 * heads.length || mine.filter((b) => numbers(said(b.runs)).length).length < 6) return;
  let stack = [];
  const seen = new Map();
  const nums = mine.map((b) => numbers(said(b.runs)));
  mine.forEach((b, i) => {
    const n = nums[i];
    let at = 0;
    // (what stands before a book or after it has nothing under it; another name has)
    if (!n.length) stack = /^\W*(?:vorr?ede|vorwort|vorerinnerung|vorbericht|einleitung|ankündigung|zueignung|widmung|be[iy]lagen?|anhang|nachschrift|nachwort|schlu[sß]|zus[aä]tze?|anmerkung)/iu.test(said(b.runs)) ? [] : [{ k: '', v: 0 }];
    else {
      let hit = null;
      for (let q = stack.length - 1; q >= 0 && !hit; q--) for (const [k, v] of n) if (stack[q].k === k && v === stack[q].v + 1) hit = { q, k, v };
      // (“C.” for the “c.” that comes after “b.”: the letter above isn't as far yet, or comes to its own “C.” next)
      const cap = n.find(([k]) => k === 'A');
      const low = stack.length && stack[stack.length - 1];
      if (cap && low && low.k === 'a' && cap[1] === low.v + 1) {
        const later = nums.slice(i + 1).find((q) => q.some(([k]) => k === 'A'));
        if (!hit || (later && later.some(([k, v]) => k === 'A' && v === cap[1]))) hit = { q: stack.length - 1, k: 'a', v: cap[1] };
      }
      if (!hit) {
        const one1 = n.find(([, v]) => v === 1);
        const old = n.find(([k]) => seen.has(k));
        const [k, v] = one1 || old || n[0];
        // (a new count begins under the one it stands in; or it is taken up again where it was)
        hit = { q: one1 ? stack.length : Math.min(seen.get(k) ?? stack.length, stack.length), k, v };
      }
      stack = [...stack.slice(0, hit.q), { k: hit.k, v: hit.v }];
      seen.set(hit.k, hit.q);
      at = hit.q;
    }
    if (at) Object.assign(b, { depth: rank + at, lvl: Math.min(3, rank + at), lvl0: rank + at + 1, open: false });
  });
}

/** Lines closed up: a word cut at a line's end is whole again; one space between words; a page's number before the word it begins with. */
function close(list, lang) {
  const out = [];
  let gap = false;
  const lastText = () => {
    for (let i = out.length - 1; i >= 0; i--) if (out[i].t !== undefined && !out[i].sec) return out[i];
    return null;
  };
  let tie = false;
  let waits = [];
  for (const r of list) {
    if (r.n !== undefined) {
      out.push(r);
      continue;
    }
    if (r.sec) {
      waits.push(r);
      gap = gap || !tie;
      continue;
    }
    if (r.page) {
      waits.push(...page(r.page));
      continue;
    }
    if (r.t === LINE) {
      if (!tie) gap = true;
      continue;
    }
    if (r.t === TIED) {
      tie = true;
      gap = false;
      continue;
    }
    let x = r.t;
    const p = lastText();
    if (gap || tie || waits.length) {
      const bare = x.trimStart();
      if (!bare) continue;
      if (tie) x = bare;
      else if (gap) {
        x = bare;
        // (“unter-|schieden”; but “Vor-|und”, “Goethe-|Jahrbuch”)
        const cut = p && /\p{L}\p{M}*[-‐¬⸗]\s*$/u.test(p.t);
        const low = /^\p{Ll}/u.test(bare) && !/^(?:und|oder|bzw|bis|sowie|noch|als|wie)(?!\p{L})/u.test(bare);
        if (cut && low) p.t = p.t.replace(/[-‐¬⸗]\s*$/u, '');
        else if (cut && /^\p{Lu}/u.test(bare)) p.t = p.t.trimEnd();
        else if (p && !/\s$/.test(p.t)) p.t += ' ';
      }
      if (waits.length) {
        // (in the middle of a word: before it)
        out.push(...waits);
        waits = [];
      }
      gap = tie = false;
    }
    if (p && /\s$/.test(p.t) && /^\s/.test(x)) x = x.trimStart();
    if (!x) continue;
    const q = out[out.length - 1];
    if (q && q.t !== undefined && !q.sec && q.s === r.s) q.t += x;
    else out.push({ t: x, s: r.s });
  }
  // (a page's number that fell into a word)
  for (let i = 1; i < out.length - 2; i++) {
    if (!out[i].sec || out[i - 1].sec || out[i - 1].t === undefined || !/\p{L}$/u.test(out[i - 1].t)) continue;
    let z = i;
    while (out[z] && out[z].sec) z++;
    if (!out[z] || out[z].t === undefined || !/^\p{L}/u.test(out[z].t)) continue;
    const at = out[i - 1].t.search(/\S+$/);
    const word = out[i - 1].t.slice(at);
    const { s } = out[i - 1];
    out[i - 1] = { ...out[i - 1], t: out[i - 1].t.slice(0, at) };
    if (out[z].s === s) out[z] = { ...out[z], t: word + out[z].t };
    else out.splice(z, 0, { t: word, s });
  }
  const f = out.find((r) => r.t !== undefined && !r.sec);
  if (f) f.t = f.t.trimStart();
  const l = lastText();
  if (l) l.t = l.t.trimEnd();
  return out.filter((r) => r.n !== undefined || r.t);
}

/** Title, author, whose work it is, under what terms. */
function header(head, story, name) {
  if (!head) return;
  const t0 = one(head, 'titlestmt') || head;
  const titles = t0.kids.filter((x) => x.tag === 'title');
  const main = titles.find((x) => x.a.type === 'main') || titles[0];
  let title = main ? line(textOf(main)) : '';
  const volume = titles.find((x) => x.a.type === 'volume');
  // (“Goethes Werke. I. Abtheilung: Werke. 6. Band. West-östlicher Divan”: the volume's own name, the edition's under it)
  const m = title.match(/^(.*?\bWerke\b.*?(?:\b\d+\. Band|\bBand \d+|\bBd\. \d+)(?:[,.] ?\d+\. Abth?eilung)?)\.?\s*(.*)$/);
  if (m) {
    // (the name it was fetched under says it better, if that is a name)
    const given = name.replace(/\.xml$/i, '').trim();
    const words = (x) => x.toLowerCase().match(/\p{L}{4,}|\d{4}/gu) || [];
    const rest = m[2].replace(/^[\s,.;:]+/, '');
    const fits = words(given).length > 0 && ((/\s/.test(given) && /\p{Ll}{3}/u.test(given)) || /^\p{Lu}\p{Ll}{3,}$/u.test(given)) && (!rest || words(given).filter((w) => words(title).some((q) => q.startsWith(w.slice(0, 5)))).length >= 0.6 * words(given).length);
    title = fits ? given : rest || m[1];
    if (title !== m[1]) story.subtitle = m[1];
  } else if (volume) story.subtitle = line(textOf(volume));
  story.title = title;
  const person = (p) => {
    const n = one(p, 'persname') || p;
    const [f, s] = ['forename', 'surname'].map((x) => all(n, x).map((q) => line(textOf(q))).join(' '));
    const link = one(n, 'namelink');
    if (s) return [f, link && !f.endsWith(line(textOf(link))) ? line(textOf(link)) : '', s].filter(Boolean).join(' ');
    return line(textOf(n)).replace(/^([^,]+), (.+)$/, '$2 $1');
  };
  story.author = t0.kids.filter((x) => x.tag === 'author').map(person).filter(Boolean).join(', ');
  if (!story.author) story.author = t0.kids.filter((x) => x.tag === 'editor').map(person).filter(Boolean).join(', ');
  const src = one(head, 'sourcedesc');
  if (src) {
    const b = one(src, 'bibl');
    if (b) story.rights.push(line(textOf(b)));
    const d = all(src, 'date').map((x) => (textOf(x).match(/1[4-9]\d\d/) || [])[0]).find(Boolean) || (b && (textOf(b).match(/\b1[4-9]\d\d\b/) || [])[0]);
    if (d) story.year = +d;
    for (const e of all(src, 'editor')) {
      const p = person(e);
      if (p && !story.others.includes(p)) story.others.push(p);
    }
  }
  const lic = one(head, 'licence') || one(head, 'availability');
  if (lic) {
    const x = line(textOf(lic));
    // (who is to be named must not be cut off)
    story.rights.push(x.length > 700 ? x.slice(0, 700).replace(/\s\S*$/, ' …') : x);
    if (lic.a.target && !x.includes(lic.a.target)) story.rights.push(lic.a.target);
  }
}
