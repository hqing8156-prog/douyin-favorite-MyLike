// An EPUB as a book: its files in their order, chapters where its contents say they are, notes brought from wherever they
// stand to the page they belong to, verse, quotations, lists, tables and pictures as such; what only a screen needs (its own
// contents list, page numbers of another edition, Project Gutenberg's small print) left out. The result is a story, as from
// txt.js.

import { I, B, SC, SUP, SUB, WIDE, ANTIQUA } from './faces.js';
import { unzip, parse, parseCss, Styles, one, all, walk, textOf } from './markup.js';
import { free, isChapter, open, quoted, tongue, declared, NAMES } from './txt.js';
import { asPlay, asStage, namesIn } from './plays.js';
import { counted } from './prose.js';
import { fromLibrary, libraryOf } from './tei.js';
import { closeUp, dropEmptyHeads, emphasised, gatherNotes, listedHeads, noEnd, noSmallPrint, noTitleTwice, oldPages, ownContents, printed, slanted, talkers, TYPED_BY } from './gather.js';

const BLOCK = new Set('p div section article aside header footer main blockquote h1 h2 h3 h4 h5 h6 ul ol li dl dt dd table figure figcaption hr pre center nav form address tr td th tbody thead caption body details summary'.split(' '));
const SKIP = new Set('head script style title meta link nav audio video iframe object input button template noscript rp'.split(' '));
const NOTE = /^[\s[({]*(\d{1,4}|[*†‡§¶]{1,3}|[a-z]|[ivxlc]{1,6})[\s\])}.:]*$/i;
const BREAK = /^\s*(?:(?:[*•·—–=~#_⁂❦❧☙✻✽◆◇-]\s*){1,99})\s*$/;

const dir = (p) => p.replace(/[^/]*$/, '');
const DRAWN = new Set('path rect circle ellipse line polyline polygon use'.split(' '));
/** Names SVG writes with capitals inside, which the reader of the pages makes small. */
const CASED = Object.fromEntries('viewBox preserveAspectRatio linearGradient radialGradient clipPath textPath gradientUnits gradientTransform patternUnits patternTransform patternContentUnits clipPathUnits markerWidth markerHeight markerUnits refX refY spreadMethod startOffset pathLength textLength lengthAdjust foreignObject'.split(' ').map((k) => [k.toLowerCase(), k]));
const roman = (n) => [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']].reduce((t, [v, s]) => { while (n >= v) (t += s), (n -= v); return t; }, '');
function join(base, href) {
  const [path, id = ''] = href.split('#');
  if (!path) return [base, decode(id)];
  const parts = (dir(base) + decode(path)).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return [out.join('/'), decode(id)];
}
function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
const em = (v) => {
  if (!v) return 0;
  const n = parseFloat(v);
  return !n ? 0 : /%$/.test(v) ? n / 6 : /px$/.test(v) ? n / 16 : /pt$/.test(v) ? n / 12 : /(em|rem|ex)$/.test(v) ? n : 0;
};
const flat = (s) => s.toLowerCase().normalize('NFD').replace(/[^\p{L}\p{N}]+/gu, '');

/** What an EPUB says of itself, and its cover: enough for the shelf. */
export async function readEpubMeta(bytes) {
  return (await openEpub(bytes)).meta;
}

async function openEpub(bytes) {
  const zip = unzip(bytes);
  const box = await zip.text('META-INF/container.xml');
  if (await zip.read('META-INF/encryption.xml').then((b) => b && /EncryptedData[\s\S]*?(?:adept|fairplay|lcp|Algorithm="http:\/\/www\.w3\.org\/2001\/04\/xmlenc#aes)/i.test(new TextDecoder().decode(b)))) throw new Error('locked');
  const root = box ? one(parse(box), 'rootfile') : null;
  const opfAt = root ? decode(root.a['full-path']) : zip.names.find((n) => /\.opf$/i.test(n));
  const src = opfAt && (await zip.text(opfAt));
  if (!src) throw new Error('no book in it');
  const opf = parse(src);
  const md = one(opf, 'metadata') || opf;
  const get = (t) => all(md, t).map((n) => ({ ...n, text: textOf(n).replace(/\s+/g, ' ').trim() })).filter((n) => n.text);
  const refine = (id, prop) => {
    const m = all(md, 'meta').find((x) => x.a.refines === '#' + id && x.a.property === prop);
    return m ? textOf(m).trim() : '';
  };
  const role = (n) => n.a['opf:role'] || n.a.role || (n.a.id && refine(n.a.id, 'role')) || '';
  const titles = get('title');
  const main = titles.find((t) => t.a.id && refine(t.a.id, 'title-type') === 'main') || titles[0];
  const sub = titles.find((t) => t.a.id && refine(t.a.id, 'title-type') === 'subtitle');
  const people = get('creator');
  const authors = people.filter((n) => !role(n) || role(n) === 'aut').map((n) => name(n.text, n.a['opf:file-as'] || (n.a.id && refine(n.a.id, 'file-as')) || ''));
  const more = [...people.filter((n) => role(n) && role(n) !== 'aut'), ...get('contributor')].filter((n) => /^(trl|edt)$/.test(role(n)));
  const date = get('date').find((d) => !/modif/i.test(d.a['opf:event'] || '')) || { text: '' };
  const items = new Map(all(one(opf, 'manifest') || opf, 'item').map((n) => [n.a.id, { href: join(opfAt, n.a.href || '')[0], type: n.a['media-type'] || '', props: n.a.properties || '' }]));
  const byHref = [...items.values()];
  const cov = all(md, 'meta').find((m) => m.a.name === 'cover');
  const cover = byHref.find((x) => /cover-image/.test(x.props)) || (cov && items.get(cov.a.content)) || byHref.find((x) => /^image\//.test(x.type) && /cover/i.test(x.href)) || null;
  const [title, after] = split(main ? main.text : '');
  const meta = {
    title: quoted(title),
    subtitle: quoted(sub ? sub.text : after),
    author: authors.join(', '),
    others: more.map((n) => [role(n), name(n.text)]),
    lang: (get('language')[0] || { text: '' }).text.toLowerCase(),
    year: +(date.text.match(/\b(1[4-9]\d\d|20\d\d)\b/) || [0])[0],
    publisher: (get('publisher')[0] || { text: '' }).text,
    gutenberg: /gutenberg/i.test(textOf(md)) || /gutenberg/i.test(src.slice(0, 6000)),
    cover: cover && /^image\//.test(cover.type) ? { href: cover.href, type: cover.type, bytes: await zip.read(cover.href) } : null,
  };
  return { zip, opf, opfAt, items, meta };
}
/** “Title: what it is about” */
function split(t) {
  t = t.replace(/\s*[;:,/]+$/, '').replace(/^\[[^\]]{2,60}\]\s*[•·:–-]*\s*(?=.{4})/, '');
  // (the series, the edition, who translated it)
  const p = t.match(/^(.{2,120}?)\s*[(（]([^()（）]{6,})[)）]$/);
  if (p) return [p[1], p[2]];
  const m = t.match(/^(.{6,80}?)\s*(?::|;| — | – )\s+(.{6,})$/);
  // (which volume it is belongs to its title, or they would all be called the same on the shelf)
  return m && !/^(?:vol|volume|band|bd|teil|part|tome|tomo|buch|book)\b/i.test(m[2]) ? [m[1], m[2]] : [t, ''];
}
/** “Eliot, George” the right way round, but “Lucian, of Samosata” as it is; as: how he is filed, if that is known. */
function person(s, as) {
  const cut = (t) => t.replace(/,?\s*\(?\d{3,4}\??\s*[-–]\s*(?:\d{3,4}\??)?\)?\s*$/, '').trim();
  const from = /^(?:of|the|aus|von|de|da|d’|d'|di|du)\s/; // (not a first name)
  const f = cut(as).match(/^([^,;]+),\s*([^,;]+)$/);
  if (f && from.test(f[2]) && s === `${f[2]} ${f[1]}`) return `${f[1]} ${f[2]}`;
  const t = cut(s);
  const m = t.match(/^([^,]+),\s*([^,]+)$/);
  if (!m || /\b(?:jr|sr|ii|iii|inc|ltd|co)\b/i.test(m[2])) return t;
  return from.test(m[2]) ? `${m[1]} ${m[2]}` : `${m[2]} ${m[1]}`;
}
/** How large a picture is, from the head of its file: { w, h }, or null. */
function sizeOf(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) return { w: v.getUint32(16), h: v.getUint32(20) };
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49) return { w: v.getUint16(6, true), h: v.getUint16(8, true) };
  if (b[0] === 0xff && b[1] === 0xd8)
    for (let i = 2; i + 9 < b.length && b[i] === 0xff; i += 2 + v.getUint16(i + 2)) if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2) return { w: v.getUint16(i + 7), h: v.getUint16(i + 5) };
  return null;
}
const name = (s, as = '') => s.split(/\s*;\s*/).filter(Boolean).map((x) => person(x, as)).join(', ');

/** The whole book. size(bytes, type) → { w, h, … } for a picture, or null (pictures.js). */
export async function readEpub(bytes, { picture = async () => null, step = null } = {}) {
  const { zip, opf, opfAt, items, meta } = await openEpub(bytes);
  const story = { ...meta, blocks: [], notes: new Map(), images: new Map(), rights: [] };
  story.others = meta.others.map(([, n]) => n);
  if (meta.gutenberg) story.year = story.publisher = '';

  // its files in the order they are read, each parsed, its ids noted
  const docs = [];
  const ids = new Map();
  const css = new Map();
  const spine = all(one(opf, 'spine') || opf, 'itemref').filter((r) => r.a.linear !== 'no').map((r) => items.get(r.a.idref)).filter((x) => x && /html|xml/.test(x.type));
  const aside = [...items.values()].filter((x) => /xhtml|html/.test(x.type) && !spine.includes(x));
  for (const it of [...spine, ...aside]) {
    const src = await zip.text(it.href);
    if (!src) continue;
    const tree = parse(src);
    const body = one(tree, 'body') || tree;
    const st = new Styles();
    for (const l of all(tree, 'link')) {
      if (!/stylesheet/.test(l.a.rel || '') || !l.a.href) continue;
      const [at] = join(it.href, l.a.href);
      if (!css.has(at)) css.set(at, parseCss((await zip.text(at)) || ''));
      st.add(css.get(at));
    }
    for (const s of all(tree, 'style')) st.add(parseCss(textOf(s)));
    const d = { href: it.href, body, st, read: spine.includes(it), nav: /\bnav\b/.test(it.props) };
    ids.set(it.href + '#', body);
    for (const n of walk(body)) {
      n.d = d;
      if (n.a.id) ids.set(it.href + '#' + n.a.id, n);
      if (n.tag === 'a' && n.a.name && !ids.has(it.href + '#' + n.a.name)) ids.set(it.href + '#' + n.a.name, n);
    }
    body.d = d;
    docs.push(d);
  }

  // (made by The Greek Library from a file of its own: read as that)
  const own = libraryOf(docs.filter((d) => !d.nav));
  if (own) {
    const s = fromLibrary(own);
    return { ...story, ...s, title: s.title || story.title, author: s.author || story.author, year: story.year || s.year, others: story.others.length ? story.others : s.others };
  }

  // its contents: { title, depth, node }
  const toc = await contents(zip, opf, opfAt, items, docs, ids);
  const starts = new Map();
  for (const t of toc) if (!starts.has(t.node)) starts.set(t.node, t);
  // (a file “not in the order of reading” that the contents lead to is read all the same)
  for (const t of toc) if (t.node.d && !t.node.d.read && !t.node.d.nav) t.node.d.read = true;

  // (letters a book had no type for, and had drawn: they stand in the line like the others)
  story.tiny = new Set();
  for (const n of zip.names) {
    if (!/\.(jpe?g|png|gif)$/i.test(n) || zip.size(n) > 9000) continue;
    const d = sizeOf((await zip.read(n)) || new Uint8Array());
    if (d && d.h <= 40 && d.w <= 420 && d.h >= 5) story.tiny.add(n);
  }

  const taken = findNotes(docs, ids, starts);
  const cut = new Cutter(story, starts, taken, ids);
  cut.typed = typedWidth(docs.filter((d) => d.read && !d.nav));
  let k = 0;
  for (const d of docs) {
    if (!d.read || d.nav) continue;
    if (isList(d, ids) || isCover(d, meta, docs) || isMakers(d, docs)) continue;
    if (!story.rights.length && docs.indexOf(d) < 9 && isRights(d)) {
      const c = new Cutter({ ...story, blocks: [] }, new Map(), { nodes: new Set(), refs: new Map(), notes: new Map(), marks: new Set() }, ids);
      c.doc(d);
      story.rights = c.story.blocks.filter((b) => b.k === 'p').map((b) => b.runs.map((r) => (r.br ? ' ' : r.t || '')).join('').replace(/\s+/g, ' ').trim()).filter(Boolean);
      continue;
    }
    cut.doc(d);
    if (step && ++k % 8 === 0) step(k / docs.length);
  }
  for (const [id, nodes] of taken.notes) {
    const c = new Cutter({ ...story, blocks: [] }, new Map(), { nodes: new Set(), refs: taken.refs, notes: new Map(), marks: taken.marks }, ids);
    for (const n of nodes) c.note(n);
    story.notes.set(id, c.story.blocks.filter((b) => b.k === 'p'));
    if (!story.notes.get(id).length) story.notes.delete(id);
  }
  const whole = (runs) => runs.map((r) => (r.n && !story.notes.has(r.n) ? { t: r.was || '', s: r.s || 0 } : r)).filter((r) => r.n || r.br || r.img || r.t !== '');
  for (const b of story.blocks) {
    if (b.runs) b.runs = whole(b.runs);
    if (b.cap) b.cap = whole(b.cap);
    for (const row of b.rows || []) for (const c of row) c.runs = whole(c.runs);
  }
  for (const list of story.notes.values()) for (const b of list) if (b.runs) b.runs = whole(b.runs);

  // pictures, once each
  const drawn = new Set([...story.blocks, ...[...story.notes.values()].flat()].flatMap((b) => [...(b.runs || []), ...(b.rows || []).flat().flatMap((x) => x.runs)]).filter((r) => r.im).map((r) => (delete r.node, r.im)));
  for (const b of [...story.blocks, ...[...drawn].map((key) => ({ k: 'img', key, letter: 1 }))]) {
    if (b.k !== 'img' || story.images.has(b.key)) continue;
    const it = [...items.values()].find((x) => x.href === b.key);
    const own = story.drawings && story.drawings.get(b.key);
    const data = own || (await zip.read(b.key));
    const im = data && (await picture(data, own ? 'image/svg+xml' : it ? it.type : '').catch(() => null));
    if (im && ((im.w > 24 && im.h > 24) || b.letter)) story.images.set(b.key, { ...im, key: b.key });
  }
  // (one no larger than a letter was a letter: the paragraph it stood in is one again)
  const kept = [];
  for (const b of story.blocks) {
    const last = kept[kept.length - 1];
    if (b.k === 'img' && (!story.images.has(b.key) || (story.images.get(b.key).w <= 24 && story.images.get(b.key).h <= 24))) {
      if (b.alt && b.alt.length < 24 && last && last.k === 'p') last.runs.push({ t: ' ' + b.alt, s: 0 });
      continue;
    }
    if (b.on && last && last.k === 'p' && (last.cls || '') === (b.cls || '')) last.runs.push({ t: ' ', s: 0 }, ...b.runs);
    else kept.push(b);
  }
  story.blocks = kept;

  const text = story.blocks.map((b) => (b.runs ? b.runs.map((r) => r.t || '').join('') : '')).join('\n');
  const t = tongue(text);
  story.greek = t.greek;
  story.han = !!t.han;
  const said = meta.lang.split(/[-_]/)[0];
  const code = { nb: 'no', nn: 'no', gre: 'el', eng: 'en', ger: 'de', deu: 'de', fre: 'fr', fra: 'fr' }[said] || said;
  const by = Object.entries(NAMES).find(([, l]) => l === code);
  story.lang = !said ? t.lang : t.none ? code : by ? declared(by[0], t.lang) : /^(?:grc|el|zh)$/.test(code) ? t.lang : code;
  const every = [...story.blocks.flatMap((b) => [b, ...(b.cap ? [{ get runs() { return b.cap; }, set runs(v) { b.cap = v; } }] : []), ...(b.rows || []).flat()]), ...[...story.notes.values()].flat()];
  const signs = text.match(/["“”„«»]/g) || [];
  const typedOut = signs.filter((c) => c === '"').length > 0.5 * signs.length || (text.match(/(?<=\p{L})'(?=\p{L})/gu) || []).length > (text.match(/(?<=\p{L})’(?=\p{L})/gu) || []).length;
  for (const b of every) if (b.runs) {
    b.runs = emphasised(b.runs);
    if (typedOut && !story.han) b.runs = printed(b.runs, story.lang);
  }
  noSmallPrint(story);
  gatherNotes(story);
  closeUp(story);
  slanted(story);
  oldPages(story);
  // (what a line break or an indent left at a heading's ends)
  for (const b of story.blocks) if (b.k === 'h') {
    b.runs = b.runs.map((r) => (r.t ? { ...r, t: r.t.replace(/\s+/g, ' ') } : r));
    if (b.runs[0]?.t) b.runs[0].t = b.runs[0].t.trimStart();
    if (b.runs[b.runs.length - 1]?.t) b.runs[b.runs.length - 1].t = b.runs[b.runs.length - 1].t.trimEnd();
    b.runs = b.runs.filter((r) => r.t !== '');
  }
  story.blocks = story.blocks.filter((b, i) => i > 14 || !b.runs || !TYPED_BY.test(b.runs.map((r) => r.t || ' ').join('')));
  noTypist(story);
  notHeadings(story);
  oneTitle(story);
  insets(story);
  raise(story, toc);
  noTitleTwice(story);
  listedHeads(story);
  tidyUp(story);
  ownContents(story);
  noEnd(story);
  open(story);
  labelledSpeakers(story);
  speakers(story);
  talkers(story);
  namesIn(story);
  asPlay(story);
  counted(story.blocks);
  return story;
}

/** What a play's paragraphs are called in the file itself: class="speaker", class="stage" … → 'who' | 'act' | 'on' | ''. */
const ACTS = /(?:^|[\s_-])(?:sd|sd-?(?:center|right|setting|left|long|block)|stage(?:-?dir(?:ection)?s?)?|direction|dirlong(?:ind)?|didascalie|regie(?:anweisung)?|stagedir)\d?(?=$|[\s_-])/;
const PART_OF = (n) => {
  const one = n.kids.filter((k) => k.tag || (k.t || '').trim());
  const c = `${n.a.class || ''} ${n.a['epub:type'] || ''} ${one.length === 1 && one[0].tag === 'span' ? one[0].a.class || '' : ''}`.toLowerCase();
  if (/(?:^|[\s_-])(?:speaker|speakers?name|speech-?prefix|spkr|sprecher|locuteur|personnage|dramatis-?name|rolename|character(?:-?name)?)\d?(?=$|[\s_-])/.test(c)) return 'who';
  if (ACTS.test(c)) return 'act';
  if (/(?:^|[\s_-])(?:entrance|entree|auftritt|enter)\d?(?=$|[\s_-])/.test(c)) return 'on';
  return '';
};
/** A play that says so itself, paragraph by paragraph: its word goes before any guess. */
function labelledSpeakers(story) {
  const { blocks } = story;
  const text = (b) => b.runs.map((r) => (r.br ? ' ' : r.t || '')).join('').replace(/\s+/g, ' ').trim();
  for (const b of blocks) if (b.doing && text(b).endsWith(b.doing)) {
    b.runs = [{ t: text(b).slice(0, -b.doing.length).replace(/[\s,.:]+$/, ''), s: 0 }, ...b.runs.filter((r) => r.n)];
    b.act = b.doing;
  }
  const who = blocks.filter((b) => b.part === 'who' && b.runs && text(b) && text(b).length < 60);
  if (who.length < 6 || who.length < 0.8 * blocks.filter((b) => b.part === 'who').length) return;
  const known = new Set(who.map((b) => flat(text(b))));
  const quiet = (runs) => runs.map((r) => (r.t !== undefined ? { ...r, s: (r.s || 0) & ~(I | B | SC) } : r));
  story.blocks = blocks.map((b) => {
    if (!b.runs || !b.part) return b;
    if (b.part === 'who') return known.has(flat(text(b))) ? { k: 'h', speaker: 1, lvl: 1, open: false, runs: [...quiet(b.runs).filter((r) => !r.br && !r.n), ...(b.act ? [{ t: '\u0002' + b.act, s: 0 }] : []), ...b.runs.filter((r) => r.n)] } : b;
    // (“Faust allein.”: he speaks; “Faust. Mephistopheles.”: they come on)
    const m = b.part === 'on' && b.who1 && known.has(flat(b.who1)) && text(b).startsWith(b.who1) ? text(b).slice(b.who1.length).replace(/^[.,:\s]+/, '') : null;
    if (m !== null && m.length < 70) return { k: 'h', speaker: 1, lvl: 1, open: false, runs: [{ t: b.who1.replace(/[.,:]+$/, '') + (m ? '\u0002' + m : ''), s: 0 }] };
    return { k: 'p', cls: 'stage', runs: asStage(b.runs.map((r) => (r.br ? { t: ' ', s: 0 } : r))) };
  });
}

/** A play: names that stand over speech after speech are who speaks, not chapters. */
function speakers({ blocks }) {
  const said = new Map();
  const words = (b) => flat(b.runs.map((r) => r.t || '').join(''));
  const could = (b, i) => b.k === 'h' && !b.toc && !b.join && b.runs.map((r) => r.t || '').join('').length < 40 && blocks[i + 1] && blocks[i + 1].k !== 'h' && !/^\d/.test(words(b));
  blocks.forEach((b, i) => could(b, i) && said.set(words(b), (said.get(words(b)) || 0) + 1));
  const often = [...said].filter(([, n]) => n > 4).map(([w]) => w);
  // (in a play nearly every heading is a name; steps and sorts that come again in a handbook are none)
  const all = blocks.filter((b) => b.k === 'h' && !b.toc).length;
  const total = blocks.filter((b, i) => could(b, i) && often.includes(words(b))).length;
  // (a short one is known by its names in capitals)
  const caps = blocks.filter((b, i) => could(b, i) && often.includes(words(b)) && !/\p{Ll}/u.test(b.runs.map((r) => r.t || '').join(''))).length;
  if (often.length < 2 || total < (caps > 0.9 * total ? 10 : 24) || total < 0.7 * all || total < 0.06 * blocks.length) return;
  const tags = new Set(blocks.filter((b, i) => could(b, i) && often.includes(words(b))).map((b) => b.tag));
  for (const b of blocks) {
    // (also who speaks but once, the strophes, and “CHORUS [singing]”: all that is marked like them)
    if (b.k !== 'h' || b.toc || !tags.has(b.tag)) continue;
    b.speaker = 1;
    b.open = b.join = false; // (nor is the first of them part of the chapter's heading)
  }
}

async function contents(zip, opf, opfAt, items, docs, ids) {
  const out = [];
  const add = (base, href, title, depth) => {
    const [file, id] = join(base, href || '');
    const node = ids.get(file + '#' + id) || ids.get(file + '#');
    const t = title.replace(/\s+/g, ' ').trim();
    if (node && t && !out.some((o) => o.node === node)) out.push({ title: t, depth, node });
  };
  const nav = [...items.values()].find((x) => /\bnav\b/.test(x.props));
  if (nav) {
    const tree = parse((await zip.text(nav.href)) || '');
    const el = all(tree, 'nav').find((n) => /toc/.test(n.a['epub:type'] || n.a.type || n.a.role || '')) || one(tree, 'nav');
    const list = (ol, d) => {
      for (const li of ol.kids) {
        if (li.tag !== 'li') continue;
        const a = li.kids.find((x) => x.tag === 'a') || (li.kids.find((x) => x.tag && x.tag !== 'ol') && one({ kids: li.kids.filter((x) => x.tag !== 'ol') }, 'a'));
        if (a) add(nav.href, a.a.href, textOf(a), d);
        const sub = li.kids.find((x) => x.tag === 'ol');
        if (sub) list(sub, a ? d + 1 : d);
      }
    };
    const ol = el && one(el, 'ol');
    if (ol) list(ol, 0);
  }
  if (!out.length) {
    const sp = one(opf, 'spine');
    const ncx = (sp && items.get(sp.a.toc)) || [...items.values()].find((x) => /ncx/.test(x.type));
    const map = ncx && one(parse((await zip.text(ncx.href)) || ''), 'navmap');
    const points = (n, d) => {
      for (const p of n.kids) {
        if (p.tag !== 'navpoint') continue;
        const c = p.kids.find((x) => x.tag === 'content');
        const l = p.kids.find((x) => x.tag === 'navlabel');
        if (c && l) add(ncx.href, c.a.src, textOf(l), d);
        points(p, d + 1);
      }
    };
    if (map) points(map, 0);
  }
  return out;
}

/** A page that only lists the chapters: Folio makes its own. */
function isList(d, ids) {
  const links = all(d.body, 'a').filter((a) => a.a.href && !/^\w+:/.test(a.a.href) && !NOTE.test(textOf(a)));
  if (links.length < 4) return false;
  const text = textOf(d.body).replace(/\s+/g, '').length;
  const linked = links.reduce((n, a) => n + textOf(a).replace(/\s+/g, '').length, 0);
  return linked > 0.55 * text;
}
/** Who holds the rights, its numbers: that stands on the back of the title page. (A long one keeps a page of its own.) */
function isRights(d) {
  const text = textOf(d.body).replace(/\s+/g, ' ').trim();
  if (all(d.body, 'h1').concat(all(d.body, 'h2')).some((h) => /\p{L}{3}/u.test(textOf(h)) && !/copyright|imprint|impressum|rights|isbn/i.test(textOf(h)))) return false;
  if (all(d.body, 'p').concat(all(d.body, 'div'), all(d.body, 'li')).filter((p) => textOf(p).trim() && !p.kids.some((k) => k.tag && BLOCK.has(k.tag))).length > 20) return false;
  return text.length < 1300 && /©|\(c\)\s*(?:19|20)\d\d|\bISBN\b|all rights reserved|alle rechte vorbehalten|tous droits réservés/i.test(text) && !one(d.body, 'img') && !all(d.body, 'p').some((p) => textOf(p).length > 700);
}
/** What whoever made the file says of himself and his work, with his sign: not a page of the book. */
function isMakers(d, docs) {
  const i = docs.indexOf(d);
  if (i > 8 && i < docs.length - 5) return false;
  const type = [d.body, ...all(d.body, 'section').slice(0, 1)].map((n) => n.a['epub:type'] || '').join(' ');
  if (!/\b(?:imprint|colophon|copyright-page)\b/.test(type)) return false;
  return /\b(?:e-?books?|epub|public domain|creative commons|CC0)\b/i.test(textOf(d.body));
}
/** Its cover once more, or its title page, both of which Folio makes. */
function isCover(d, meta, docs) {
  const i = docs.indexOf(d);
  if (i > 5) return false;
  const text = textOf(d.body).replace(/\s+/g, ' ').trim();
  if (/cover/i.test((d.body.a['epub:type'] || '') + d.href.replace(/^.*\//, '')) && text.length < 80) return true;
  if (text.length < 40 && (one(d.body, 'img') || one(d.body, 'image')) && i < 2) return true;
  // a leaf with nothing on it but what Folio's title page says: its name, whose it is, who printed it
  if (text.length < 160) {
    const own = flat([meta.title, meta.subtitle, meta.author, meta.publisher, ...meta.others.map(([, n]) => n), 'by von par di de a novel roman'].join(' '));
    const words = text.split(/[^\p{L}\p{N}]+/u).map(flat).filter(Boolean);
    if (words.length && words.every((w) => own.includes(w))) return true;
  }
  // (its name stands on it as a line of its own: a motto, a short prologue may only say the same word)
  const own = flat(meta.title);
  const alone = () => ['h1', 'h2', 'h3', 'h4', 'p', 'div', 'span', 'td', 'li'].some((k) => all(d.body, k).some((x) => ((t) => t === own || (t.startsWith(own) && t.length < own.length + 24))(flat(textOf(x)))));
  return text.length < 260 && meta.title.length > 2 && flat(text).includes(own) && !all(d.body, 'p').some((p) => textOf(p).length > 160) && alone();
}

/**
 * Links that are the numbers of notes, and what they point to: { refs: a → id, notes: id → nodes, nodes: all of those }.
 */
function findNotes(docs, ids, starts) {
  const refs = new Map();
  const notes = new Map();
  const nodes = new Set();
  const marks = new Set();
  const block = (n) => {
    while (n.up && !BLOCK.has(n.tag)) n = n.up;
    return n;
  };
  const first = (a) => {
    // is this the first thing in its block (the way back from a note, not the way to it)?
    const b = block(a);
    const s = textOf(b).trim();
    return s.startsWith(textOf(a).trim()) && lead(b) === a;
  };
  const lead = (n) => {
    for (const k of n.kids) {
      if (k.t !== undefined) {
        if (k.t.replace(/[\s[(]/g, '')) return null;
        continue;
      }
      if (k.tag === 'a' && textOf(k).trim()) return k;
      const r = lead(k);
      if (r || textOf(k).trim()) return r;
    }
    return null;
  };
  const seen = new Map(); // block → id
  const inside = (n, up) => {
    while (n && n !== up) n = n.up;
    return !!n;
  };
  const target = (d, a) => {
    if (!a || !a.a.href || /^\w+:/.test(a.a.href) || !a.a.href.includes('#')) return null;
    const [file, id] = join(d.href, a.a.href);
    return id ? ids.get(file + '#' + id) : null;
  };
  const NAMED = /(?:^|[\s_-])(?:foot|end|rear|side)?notes?(?:$|[\s_-]|ref|\d|text)|(?:^|[\s_-])fn(?:$|[\s_-]|\d|ref)|footnote|endnote|noteref|fussnote|fußnote/i;
  const names = (n) => [n, n.up, n.up && n.up.up].filter(Boolean).map((x) => `${x.a.class || ''} ${x.a['epub:type'] || ''} ${x.a.id || ''} ${x.a.role || ''}`).join(' ');
  const found = [];
  for (const d of docs) {
    for (const a of all(d.body, 'a')) {
      const { href } = a.a;
      if (!href || /^\w+:/.test(href) || !href.includes('#')) continue;
      const type = `${a.a['epub:type'] || ''} ${a.a.role || ''}`;
      const text = textOf(a);
      const sure = /noteref/.test(type);
      if (!sure && !NOTE.test(text)) continue;
      if (/backlink/.test(type) || (!sure && first(a))) continue;
      const to = target(d, a);
      if (!to || to === d.body) continue;
      let b = block(to);
      if (/^h[1-6]$|^body$|^section$|^table$/.test(b.tag) || b === block(a)) continue;
      const mark = (text.match(NOTE) || [])[1] || '';
      const said = textOf(b).trim();
      if (!said || said.length > 9000) continue;
      const starts = !!mark && said.replace(/^[\s[({]+/, '').startsWith(mark);
      // A year, a page number in an index, a paragraph's number: they are links too. A call for a note stands raised, or is
      // named so, or the note leads back to where it is called.
      const back = target(b.d, all(b, 'a')[0]);
      const mutual = !!back && (inside(back, block(a)) || inside(a, back));
      const raised = a.up.tag === 'sup' || !!one(a, 'sup') || /super/.test((d.st.of(a) || {})['vertical-align'] || '') || a.kids.some((k) => k.tag && /super/.test((d.st.of(k) || {})['vertical-align'] || ''));
      const called = NAMED.test(names(to)) || NAMED.test(`${a.a.class || ''} ${a.a.id || ''}`);
      const bracket = /^\s*[[({]/.test(text) || /^[*†‡§¶]/.test(mark);
      const year = /^\d{4}$/.test(mark) && +mark > 1000;
      if (!sure && !(starts || (mutual && (raised || called)))) continue;
      if (!sure && year && !raised) continue;
      if (!(sure || mutual || (starts && raised) || (starts && called) || (starts && bracket && said.length < 1200))) continue;
      found.push({ a, b, sure });
    }
  }
  // (what is linked to again and again, from all over the book, is a place in it, no note)
  const often = new Map();
  for (const f of found) often.set(f.b, (often.get(f.b) || 0) + 1);
  for (const { a, b, sure } of found) {
    if (!sure && often.get(b) > 6) continue;
    if (!seen.has(b)) {
      const key = 'n' + (seen.size + 1);
      seen.set(b, key);
      notes.set(key, [b]);
      nodes.add(b);
    }
    refs.set(a, seen.get(b));
  }
  // a note of several paragraphs: those that follow, up to the next note
  for (const [b, key] of seen) {
    if (b.tag !== 'p') continue;
    const sib = b.up.kids.filter((k) => k.tag);
    // (in a list of nothing but notes, under a heading that says so)
    let q = sib.indexOf(b) - 1;
    while (q >= 0 && nodes.has(sib[q])) q--;
    const listed = q >= 0 && /^(?:foot|end)?notes?$|^(?:fu(?:ß|ss)noten?|anmerkungen|endnoten|note|notas|notes de bas de page)$/.test(flat(textOf(sib[q])));
    for (let i = sib.indexOf(b) + 1; i < sib.length; i++) {
      const n = sib[i];
      if (n.tag !== 'p' || seen.has(n) || nodes.has(n)) break;
      if (listed) {
        if (starts.has(n) || textOf(n).length > 600) break;
        notes.get(key).push(n);
        nodes.add(n);
        continue;
      }
      const holder = `${b.up.a.class || ''} ${b.up.a['epub:type'] || ''}`;
      if (!/note/i.test(holder) || ![...sib].some((x) => seen.has(x) && x !== b && sib.indexOf(x) > i)) break;
      notes.get(key).push(n);
      nodes.add(n);
    }
  }
  return { refs, notes, nodes, marks };
}

const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0);
const NAMED_ALONE = /^\p{Lu}[\p{L}\p{M}'’ ]{1,30}[.:]?$/u;
/** The lines of an element that breaks them itself. */
function brokenLines(n) {
  const out = [''];
  const walk = (m) => {
    for (const k of m.kids || []) {
      if (!k.tag) out[out.length - 1] += (typeof k === 'string' ? k : k.text || k.t || '').replace(/\s+/g, ' ');
      else if (k.tag === 'br') out.push('');
      else walk(k);
    }
  };
  walk(n);
  return out.map((l) => l.trim()).filter(Boolean);
}
/** Is this prose, broken where the typist's line was full? How wide it was, and whether words are cut at the line's end; or null. (Books made by a machine from a typed text.) */
function typedWidth(docs) {
  const wide = [];
  let lines = 0;
  let all = 0;
  let cut = 0;
  const look = (n) => {
    if ((n.kids || []).filter((k) => k.tag === 'br').length > 3) {
      const ls = brokenLines(n);
      if (NAMED_ALONE.test(ls[0])) ls.shift();
      if (ls.length > 3) {
        all += ls.length;
        const w = Math.max(...ls.map((l) => l.length));
        const caps = ls.slice(1).filter((l) => /^[„“"‘'(\[_—-]*\p{Lu}/u.test(l)).length / (ls.length - 1);
        const cuts = ls.filter((l, k) => k + 1 < ls.length && /\p{Ll}-$/u.test(l) && /^\p{Ll}/u.test(ls[k + 1])).length; // (a verse cuts no word in two)
        if (cuts > 2 && cuts > 0.03 * ls.length) cut += ls.length;
        if (w > 48 && w < 90 && (free(ls, w - 1) < 0.21 || cuts > 0.03 * ls.length) && caps < 0.5) (wide.push(w), (lines += ls.length));
      }
    }
    for (const k of n.kids || []) if (k.tag) look(k);
  };
  for (const d of docs) look(d.body);
  return lines > 40 && lines > 0.4 * all ? { w: median(wide), cut: cut > 0.5 * lines } : null;
}

class Cutter {
  constructor(story, starts, taken, ids) {
    this.story = story;
    this.starts = starts;
    this.taken = taken;
    this.ids = ids;
    this.gap = false;
  }

  doc(d) {
    this.d = d;
    const from = this.story.blocks.length;
    this.pending = this.starts.get(d.body) || null;
    this.kids(d.body, { s: 0, l: '', cls: '', in: 0, align: '' });
    // (its name stands only in the contents, over a picture perhaps)
    const t = this.pending;
    const words = this.story.blocks.slice(from).some((b) => b.runs);
    if (t && t.title && this.story.blocks.length > from && (words || !/^\W*(?:frontispiece|cover|illustrations?|plates?|images?|pictures?|titelbild|frontispice)\b/i.test(t.title))) {
      const list = this.story.blocks.splice(from);
      this.asHead([{ t: t.title, s: 0 }], t);
      this.story.blocks.push(...list);
    }
    // (a leaf with nothing on it but a picture)
    const own = this.story.blocks.slice(from);
    if (own.length === 1 && own[0].k === 'img') own[0].full = 1;
    this.pending = null;
    this.waited = false;
  }

  /** A note's own words, without its number. */
  note(n) {
    this.d = n.d;
    this.inNote = true;
    if (n.tag === 'p' || !n.kids.some((k) => BLOCK.has(k.tag))) this.para(n, { s: 0, l: '', cls: '', in: 0, align: '' });
    else this.kids(n, { s: 0, l: '', cls: '', in: 0, align: '' });
    const b = this.story.blocks.find((x) => x.k === 'p');
    if (!b || this.cleaned) return;
    this.cleaned = true;
    let left = 14;
    for (const r of b.runs) {
      // its number, and the arrow back
      const m = r.t && left > 0 && r.t.match(/^[\s[({←↑]*(?:\d{1,4}|[*†‡§¶]{1,3}|[a-z](?=[\])}.]))?[\s\])}.:,|^↑↩←¶-]*/i);
      if (m) r.t = r.t.slice(m[0].length);
      if (r.t && r.t.trim()) break;
      left -= 3;
    }
    const last = b.runs[b.runs.length - 1];
    if (last && last.t) last.t = last.t.replace(/\s*[↩↑⏎]\ufe0e?\s*$/u, '');
  }

  push(b) {
    if (this.gap) {
      if (b.k === 'p') b.gap = true;
      this.gap = false;
    }
    this.story.blocks.push(b);
  }

  kids(node, c) {
    // a run of text and inline elements between blocks is a paragraph too
    let loose = [];
    const flush = () => {
      if (loose.some((k) => (k.t !== undefined ? k.t.trim() : textOf(k).trim() || one({ kids: [k] }, 'img')))) this.para({ tag: 'p', a: {}, kids: loose, up: node, d: node.d, css: {} }, c);
      loose = [];
    };
    for (const k of node.kids) {
      if (k.t !== undefined) {
        loose.push(k);
        continue;
      }
      if (SKIP.has(k.tag)) continue;
      if (BLOCK.has(k.tag) || (k.tag !== 'a' && k.kids.some((x) => BLOCK.has(x.tag)))) {
        flush();
        this.block(k, c);
      } else {
        // (an anchor before a heading: what it marks is the heading)
        if (this.starts.has(k) && !textOf(k).trim()) this.pending = this.starts.get(k);
        loose.push(k);
      }
    }
    flush();
  }

  block(n, c0) {
    if (this.taken.nodes.has(n)) return;
    const css = this.d.st.of(n);
    if (css.display === 'none') return;
    const cls = n.a.class || '';
    const type = n.a['epub:type'] || '';
    if (/pg-boilerplate|pgheader|pgfooter|\bpg-(?:header|footer)\b/.test(`${cls} ${n.a.id || ''}`) || /\b(?:pagebreak|landmarks|page-list)\b/.test(type)) return;
    if (this.starts.has(n)) this.pending = this.starts.get(n);
    const c = { ...c0 };
    if (n.a.lang || n.a['xml:lang']) c.l = (n.a['xml:lang'] || n.a.lang).split('-')[0].toLowerCase();
    c.s = this.style(n, css, c.s);
    const al = css['text-align'];
    if (al === 'center' || n.tag === 'center' || (!al && /\bcent(?:er|re)(?:ed)?\b/i.test(cls))) c.align = 'center';
    else if (al === 'right' || (!al && /\b(?:right|signature|attribution)\b/i.test(cls))) c.align = 'right';
    else if (al) c.align = '';
    const verse = /\b(?:poem|poetry|stanza|verse|lg|strophe|linegroup)\w*\b/i.test(cls) || /\b(?:verse|poem|song|hymn)\b/.test(type);
    if (verse) {
      c.cls = 'verse';
      c.align = '';
      if (type) c.said = 1; // (by its kind, not by how it looks)
    }
    if (/\bdramatis-personae\b/.test(type)) c.cast = 1;
    if (n.tag === 'header' && c.cls === 'verse' && textOf(n).trim().length < 60) {
      // (“Strophe 1”)
      this.push({ k: 'p', cls: 'strophe', gap: this.last().cls === 'verse', runs: [{ t: textOf(n).replace(/\s+/g, ' ').trim(), s: 0 }] });
      return;
    }
    if (/\b(?:stanza|strophe|lg|linegroup)/i.test(cls) && this.story.blocks.length && this.story.blocks[this.story.blocks.length - 1].cls === 'verse') this.gap = true;
    if (em(css['margin-top']) >= 1.8 && n.tag === 'p' && this.story.blocks.length) this.gap = true;
    const h = n.tag.match(/^h([1-6])$/);
    if (h) return this.head(n, +h[1], c);
    if (n.tag === 'hgroup') {
      let lvl = 1;
      for (const k of n.kids) {
        const q = k.tag && k.tag.match(/^h([1-6])$/);
        if (q) this.head(k, (lvl = +q[1]), c);
        else if (k.tag && textOf(k).trim()) this.head(k, lvl + 1, c); // (its second title)
      }
      return;
    }
    switch (n.tag) {
      case 'hr':
        if (this.story.blocks.length && this.last().k !== 'hr' && this.last().k !== 'h') this.push({ k: 'hr' });
        return;
      case 'blockquote':
        if (c.cls !== 'verse') c.cls = 'quote';
        return this.kids(n, c);
      case 'ul':
      case 'ol': {
        const items = n.kids.filter((li) => li.tag === 'li').length;
        const down = n.a.reversed !== undefined;
        let i = parseInt(n.a.start, 10) || (down ? items : 1);
        const kind = n.a.type || { 'lower-alpha': 'a', 'lower-latin': 'a', 'upper-alpha': 'A', 'upper-latin': 'A', 'lower-roman': 'i', 'upper-roman': 'I' }[css['list-style-type'] || ''] || '1';
        const count = (v) => (/a/i.test(kind) && v > 0 && v < 27 ? String.fromCharCode((kind === 'a' ? 96 : 64) + v) : /i/i.test(kind) && v > 0 && v < 4000 ? ((t) => (kind === 'i' ? t.toLowerCase() : t))(roman(v)) : String(v));
        const bare = c.cast || /none/.test(css['list-style-type'] || '') || /\b(?:none|plain|nobullet)/i.test(cls);
        for (const li of n.kids) {
          if (li.t !== undefined && li.t.trim()) this.para({ tag: 'p', a: {}, kids: [li], up: n, d: n.d, css: {} }, c);
          if (li.tag !== 'li') continue;
          const from = this.story.blocks.length;
          if (li.a.value) i = parseInt(li.a.value, 10) || i;
          if (this.taken.nodes.has(li)) continue;
          this.block({ ...li, tag: 'div' }, { ...c, cls: c.cls || (c.cast ? 'cast' : 'item'), in: (c.in || 0) + (c0.list ? 1 : 0), list: 1 });
          const b = this.story.blocks[from];
          if (b && b.k === 'p' && !bare) b.runs.unshift({ t: n.tag === 'ol' ? `${count(i)}. ` : '— ', s: 0 });
          i += down ? -1 : 1;
        }
        return;
      }
      case 'dt':
        return this.para(n, { ...c, s: c.s | I });
      case 'dd':
        return this.block({ ...n, tag: 'div' }, { ...c, cls: c.cls || 'item' });
      case 'table':
        return this.table(n, c);
      case 'figure': {
        const im = one(n, 'img') || one(n, 'image');
        const fc = one(n, 'figcaption');
        if (im) return this.image(im, fc ? this.runs(fc, c) : null);
        return this.kids(n, c);
      }
      case 'pre':
        for (const l of textOf(n).split('\n')) if (l.trim()) this.push({ k: 'p', cls: 'verse', in: Math.min(4, l.match(/^ */)[0].length / 2), runs: [{ t: l.trim(), s: c.s }] });
        return;
      default:
    }
    if (n.kids.some((k) => k.tag && (BLOCK.has(k.tag) || (k.tag !== 'a' && k.kids.some((x) => BLOCK.has(x.tag)))) && !SKIP.has(k.tag))) return this.kids(n, c);
    this.para(n, c, css);
  }

  last() {
    return this.story.blocks[this.story.blocks.length - 1] || {};
  }

  style(n, css, s) {
    if (/^(i|em|cite|dfn|var)$/.test(n.tag)) s ^= I;
    if (/^(b|strong)$/.test(n.tag)) s |= B;
    if (n.tag === 'sup') s |= SUP;
    if (n.tag === 'sub') s |= SUB;
    const fs = css['font-style'];
    if (fs) s = /italic|oblique/.test(fs) ? (/^(i|em|cite|dfn|var)$/.test(n.tag) ? s : s | I) : s & ~I;
    const w = css['font-weight'];
    if (w) s = /bold|[6-9]00/.test(w) ? s | B : /normal|400/.test(w) ? s & ~B : s;
    if (/small-caps/.test(css['font-variant'] || css['font-variant-caps'] || '') || /^(smcap|smallcaps|small-caps|sc)$/i.test(n.a.class || '')) s |= SC;
    if (em(css['letter-spacing']) >= 0.08 || /\bgesperrt\b/.test(n.a.class || '')) s |= WIDE;
    if (/^antiqua$/i.test(n.a.class || '')) s |= ANTIQUA; // (as Gutenberg's proofreaders mark roman type in blackletter)
    if (/super/.test(css['vertical-align'] || '') && !one(n, 'sup')) s |= SUP;
    return s;
  }

  /** What is in a paragraph: [{ t, s, l } | { n: note } | { br }]. */
  runs(node, c) {
    const out = [];
    const add = (t, s, l) => {
      const p = out[out.length - 1];
      if (p && p.t !== undefined && !p.im && p.s === s && (p.l || '') === (l || '')) p.t += t;
      else out.push(l ? { t, s, l } : { t, s });
    };
    const go = (n, s, l) => {
      for (const k of n.kids) {
        if (k.t !== undefined) {
          add(k.t.replace(/[\s\u00a0]+/g, ' '), s, l);
          continue;
        }
        if (SKIP.has(k.tag)) continue;
        if (this.starts.has(k)) this.pending ||= this.starts.get(k);
        const ref = this.taken.refs.get(k);
        if (ref) {
          out.push({ n: ref, was: textOf(k), s });
          continue;
        }
        if (k.tag === 'br') {
          out.push({ br: 1 });
          continue;
        }
        if (k.tag === 'img' || k.tag === 'image' || k.tag === 'svg') {
          const im = k.tag === 'svg' ? one(k, 'image') : k;
          const src = im && (im.a.src || im.a['xlink:href']);
          const key = src && this.story.tiny && !/^(data|https?):/.test(src) ? join(this.d.href, src)[0] : '';
          if (key && this.story.tiny.has(key)) out.push({ t: '\ufffc', s: 0, im: key, node: im });
          else if (im) out.push({ img: im });
          else if (k.tag === 'svg' && walk(k).some((x) => DRAWN.has(x.tag))) out.push({ img: { tag: 'img', a: { alt: k.a['aria-label'] || textOf(one(k, 'title') || { kids: [] }).trim() }, kids: [], up: k.up, svg: this.drawing(k) } });
          else for (const x of all(k, 'text')) add(' ' + textOf(x).replace(/\s+/g, ' ').trim(), s, l); // (a drawing: the words in it)
          continue;
        }
        if (k.tag === 'math') {
          add((k.a.alttext && !/\\/.test(k.a.alttext) ? k.a.alttext : textOf(k).replace(/\s+/g, '')).trim(), s, l);
          continue;
        }
        // (how a sign is read, over it in Japanese and Chinese books: small, behind it)
        if (k.tag === 'rt') {
          if (textOf(k).trim()) add(textOf(k).replace(/\s+/g, ' ').trim(), (s & ~SUB) | SUP, l);
          continue;
        }
        // (two paragraphs in one cell)
        if (BLOCK.has(k.tag) && out.length && !out[out.length - 1].br && textOf(k).trim()) out.push({ br: 1 });
        const css = this.d.st.of(k);
        if (css.display === 'none') continue;
        const cls = k.a.class || '';
        if (c.cls === 'verse' && /\b(?:line-?num(?:ber)?|lineno|linenr|ln|verse-?num(?:ber)?|vnum)\b/i.test(cls) && /^\W*\d{1,5}[a-e]?\W*$/.test(textOf(k))) {
          out.push({ no: textOf(k).replace(/\W+/g, '') });
          continue;
        }
        // (how far in this line of a poem begins)
        const dent = c.cls === 'verse' && /(?:^|\s)(?:i|indent-?)(\d{1,2})(?:[_.](\d))?(?=\s|$)/i.exec(cls);
        if (dent) {
          const p = out[out.length - 1];
          if (p && p.t !== undefined && !p.t.trim() && (!out[out.length - 2] || out[out.length - 2].br)) out.pop();
          if (!out.length || out[out.length - 1].br) out.push({ t: '', s: this.style(k, css, s), dent: +`${dent[1]}.${dent[2] || 0}` });
        }
        if (/\b(?:pagenum|page-?num(?:ber)?|pageno|pb|pagebreak|x-ebookmaker-pageno)\b/i.test(cls) || /pagebreak/.test(k.a['epub:type'] || '')) continue;
        // (the way back from a note, by itself)
        if (this.inNote && k.tag === 'a' && k.a.href && /^[\s\d[\]().*†‡↩↑⏎^\ufe0e-]*$/u.test(textOf(k))) continue;
        const lang = (k.a['xml:lang'] || k.a.lang || '').split('-')[0].toLowerCase();
        go(k, this.style(k, css, s), lang || l);
      }
    };
    go(node, c.s, c.l);
    // (“on the <em>Hulk,</em>but”, “in <b>1917</b>he”, “the gunboat<em>Panay”: the space was forgotten)
    out.forEach((r, i) => {
      const q = out[i - 1];
      if (!q || !q.t || !r.t || !((q.s ^ r.s) & (I | B)) || (q.s | r.s) & (SUP | SUB)) return;
      const lost = /\p{L}{2}[,;:!?.]$/u.test(q.t) ? /^\p{L}{2}/u.test(r.t) : /\d{2}$/.test(q.t) ? /^(?!(?:s|st|nd|rd|th|er|ers|ern|te|ten)\b)\p{L}{2}/u.test(r.t) : /\p{Ll}{3}$/u.test(q.t) && /^\p{Lu}\p{Ll}/u.test(r.t);
      if (lost) r.t = ' ' + r.t;
    });
    // (a link to a note inside brackets or a superscript of its own)
    return out;
  }

  para(n, c, css = {}) {
    let runs = this.runs(n, c);
    if (runs.some((r) => r.im) && runs.every((r) => r.im || (r.t !== undefined && !r.t.trim()))) runs = runs.filter((r) => r.im).map((r) => ({ img: r.node })); // (alone it's a picture)
    if (runs.some((r) => r.img)) {
      let part = [];
      let before = false;
      for (const r of [...runs, null]) {
        if (r && !r.img) {
          part.push(r);
          continue;
        }
        if (part.some((x) => x.t && x.t.trim())) {
          const from = this.story.blocks.length;
          this.text(part, n, c, css);
          const b = this.story.blocks[from];
          if (before && b && b.k === 'p') b.on = 1; // (goes on after the picture)
          before = true;
        }
        part = [];
        if (r) this.image(r.img);
      }
      return;
    }
    this.text(runs, n, c, css);
  }

  text(runs, n, c, css) {
    // (no spaces at the ends)
    while (runs.length && !runs[0].n && !runs[0].no && (runs[0].br || !runs[0].t.trim())) runs.shift();
    while (runs.length && !runs[runs.length - 1].n && !runs[runs.length - 1].no && (runs[runs.length - 1].br || !runs[runs.length - 1].t.trim())) runs.pop();
    if (!runs.length) {
      if (this.story.blocks.length && !this.inNote) this.gap = true;
      return;
    }
    if (runs[0].t) runs[0].t = runs[0].t.replace(/^\s+/, '');
    const words = runs.map((r) => (r.br ? ' ' : r.t || '')).join('');
    if (BREAK.test(words.replace(/\[\d{1,4}\]\s*$/, '')) && !this.inNote) {
      if (this.last().k && this.last().k !== 'hr' && this.last().k !== 'h') this.push({ k: 'hr' });
      return;
    }
    if (this.pending && !this.inNote) {
      const t = this.pending;
      const want = flat(t.title);
      const has = flat(words);
      if (has && words.length < 160 && (want.includes(has) || has.includes(want))) return this.asHead(runs, t);
      // (its title may still come: “I”, then “The Beginning”)
      if (words.length > 160 || this.waited) {
        this.asHead([{ t: t.title, s: 0 }], t);
      } else this.waited = true;
    }
    const verse = c.cls === 'verse';
    const part = this.inNote ? '' : PART_OF(n);
    if (part) {
      const own = part === 'on' ? all(n, 'span').filter((k) => /person|name|speaker|char/i.test(k.a.class || '')) : [];
      // (“Altmayer <span class="sd">leise.</span>”: his name, and how he says it)
      const doing = part === 'who' ? all(n, 'span').concat(all(n, 'i'), all(n, 'em')).filter((k) => ACTS.test((k.a.class || '').toLowerCase())).map((k) => textOf(k).replace(/\s+/g, ' ').trim()).filter(Boolean) : [];
      this.push({ k: 'p', runs, part, ...(own.length === 1 && { who1: textOf(own[0]).trim() }), ...(doing.length && { doing: doing.join(' ') }) });
      return;
    }
    const lines = [];
    let line = [];
    for (const r of runs) {
      if (r.br) {
        lines.push(line);
        line = [];
      } else line.push(r);
    }
    lines.push(line);
    const many = lines.filter((l) => l.some((r) => r.t && r.t.trim()));
    if (this.typed && many.length > 1) {
      const ls = many.map((l) => l.map((r) => r.t || '').join('').trim());
      // (the name of who speaks may stand in the first)
      const solo = NAMED_ALONE.test(ls[0]);
      const rest = ls.slice(solo ? 1 : 0);
      const caps = rest.slice(1).filter((l) => /^[„“"‘'(\[_—-]*\p{Lu}/u.test(l)).length;
      if (rest.length < 2 || ((this.typed.cut || free(rest, this.typed.w - 3) < 0.4) && caps < 0.7 * (rest.length - 1))) {
        // (words cut at the line's end are whole again)
        const one = (ls) => ls.flatMap((l, k) => {
          const last = k && [...ls[k - 1]].reverse().find((r) => r.t);
          if (l[0].t) l[0].t = l[0].t.trimStart();
          if (last && /\p{Ll}-\s*$/u.test(last.t) && /^\p{Ll}/u.test(l[0].t || '')) return (last.t = last.t.replace(/-\s*$/, '')), l;
          return k ? [{ t: ' ', s: 0 }, ...l] : l;
        });
        const as = { k: 'p', ...(c.cls && !verse && { cls: c.cls }), ...(c.in && { in: c.in }) };
        if (solo) this.push({ k: 'p', runs: many[0] });
        this.push({ ...as, runs: one(many.slice(solo ? 1 : 0)) });
        return;
      }
    }
    // lines ended on purpose, again and again: verse, whatever it is called
    const short = many.length > 2 && many.every((l) => l.map((r) => r.t || '').join('').length < 72);
    if (verse || (short && !c.align)) {
      const by = /\bi(\d{1,2})\b|indent(\d)/i.exec(n.a.class || '');
      const inset = by ? Math.min(4, Math.round(+(by[1] || by[2]) / 2)) : Math.min(4, Math.round((em(css['margin-left']) + (many.length > 1 ? Math.min(0, em(css['text-indent'])) : em(css['text-indent']))) / 1.5));
      // (only its first line is set in: so a stanza begins)
      const first = !by && !c.said && many.length > 1 && em(css['text-indent']) > 0.4 && !many.some((l) => l.some((r) => r.dent !== undefined)) ? 1 : 0;
      // (one stanza after another)
      if (many.length > 1 && this.last().cls === 'verse' && !this.inNote) this.gap = true;
      many.forEach((l, k) => {
        const at = l.find((r) => r.dent !== undefined);
        const no = l.find((r) => r.no);
        l = l.filter((r) => !r.no).map(({ dent, ...r }) => r);
        while (l.length > 1 && l[0].t === '') l.shift();
        const lead = (l[0].t || '').match(/^\s*/)[0].length;
        if (l[0].t) l[0].t = l[0].t.trimStart();
        this.push({ k: 'p', cls: 'verse', in: Math.max(0, inset || (lead > 2 ? 1 : 0)) + (k ? 0 : first), runs: l, ...(at && { em: at.dent }), ...(no && { no: no.no }) });
      });
      return;
    }
    const b = { k: 'p', runs };
    if (c.cls) b.cls = c.cls;
    if (c.in) b.in = c.in;
    if (c.align) b.align = c.align;
    if (n.a && /\b(?:chapter|chap|heading|title)[\w-]*\b|(?:chapter|heading)[-_]?(?:title|name|head|num)/i.test(n.a.class || '')) b.named = 1;
    this.push(b);
  }

  head(n, lvl, c) {
    const runs = this.runs(n, { ...c, s: 0 }).filter((r) => !r.img && !r.im).map((r) => (r.br ? { t: ' ', s: 0 } : { ...r, ...(r.t !== undefined ? { s: r.s & I } : {}) }));
    const words = runs.map((r) => r.t || '').join('').replace(/\s+/g, ' ').trim();
    const ims = this.runs(n, c).filter((r) => r.img);
    for (const r of ims) this.image(r.img);
    if (!words) return;
    const t = this.pending;
    this.asHead(runs, t || null, lvl);
  }

  asHead(runs, t, lvl = 0) {
    this.pending = null;
    this.waited = false;
    const prev = this.last();
    // (one chapter after another, with nothing under the first, are still two)
    const join = prev.k === 'h' && !!prev.runs && !(t && !prev.toc && /^\W*(?:the end|end|finis|ende|fin|fine)\W*$/i.test(prev.runs.map((r) => r.t || '').join(''))) && !(t && prev.toc && prev.of !== t && (t.depth ?? 0) <= (prev.depth ?? 0));
    const b = { k: 'h', lvl: 0, tag: lvl, depth: t ? t.depth : null, toc: !!t, title: t ? t.title : '', open: !join, join, runs, of: t };
    if (join && prev.depth !== null && b.depth === null) b.depth = prev.depth;
    this.push(b);
    this.gap = false;
  }

  /** A drawing that stands in the text itself: kept as a file of its own. */
  drawing(svg) {
    const drawn = (this.story.drawings ||= new Map());
    const key = `drawing:${drawn.size + 1}`;
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const say = (n) => {
      if (n.t !== undefined) return esc(n.t);
      const tag = CASED[n.tag] || n.tag;
      const has = Object.entries(n.a).filter(([k]) => !/^on/i.test(k) && k !== 'xmlns').map(([k, v]) => ` ${CASED[k.toLowerCase()] || k}="${esc(v)}"`).join('');
      return `<${tag}${n === svg ? ' xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"' : ''}${has}>${n.kids.map(say).join('')}</${tag}>`;
    };
    drawn.set(key, new TextEncoder().encode(say(svg)));
    return key;
  }

  image(n, cap = null) {
    const href = n.svg || n.a.src || n.a['xlink:href'] || n.a.href;
    if (!href || /^(data|https?):/.test(href)) return;
    const [key] = n.svg ? [n.svg] : join(this.d.href, href);
    const b = { k: 'img', key, alt: /^(?:alt|image|img|picture|figure|cover|unknown|\S+\.\w{3,4})?$/i.test((n.a.alt || '').trim()) ? '' : n.a.alt.trim() };
    if (cap && cap.some((r) => r.t && r.t.trim())) b.cap = cap.filter((r) => !r.img && !r.br);
    if (/\bfull-?(?:page|width)\b|\bfrontis/i.test(`${n.a.class || ''} ${(n.up && n.up.a && n.up.a.class) || ''}`)) b.full = 1;
    this.push(b);
  }

  /** A play set as a table: who speaks in one column, what is said in the other. */
  drama(trs, named, c) {
    for (const tr of trs) {
      const tds = tr.kids.filter((td) => td.tag === 'td' || td.tag === 'th');
      const who = tds.find((td) => named(td) && textOf(td).trim());
      if (who) this.push({ k: 'h', speaker: 1, lvl: 1, open: false, runs: [{ t: textOf(who).replace(/\s+/g, ' ').trim().replace(/[.:]+$/, ''), s: 0 }] });
      for (const td of tds) {
        if (td === who || !textOf(td).trim()) continue;
        const acts = all(td, 'i').concat(all(td, 'em')).filter((k) => /stage-direction/.test(k.a['epub:type'] || ''));
        // (somebody comes, somebody goes: nobody says it)
        if (acts.length && flat(acts.map(textOf).join('')).length > 0.95 * flat(textOf(td)).length)
          this.push({ k: 'p', cls: 'stage', runs: asStage(this.runs(td, { ...c, s: 0, cls: '' }).map((r) => (r.br ? { t: ' ', s: 0 } : r))) });
        else this.block({ ...td, tag: 'div' }, { ...c, cls: '', s: 0 });
      }
    }
  }

  table(n, c) {
    const name = one(n, 'caption');
    if (name && textOf(name).trim()) this.push({ k: 'p', cls: 'small', align: 'center', gap: true, runs: this.runs(name, { ...c, s: 0 }).filter((r) => r.t || r.n) });
    const trs = all(n, 'tr');
    const named = (td) => /\bpersona\b/.test(td.a['epub:type'] || '') || /\b(?:persona|speaker)\b/i.test(td.a.class || '');
    const speeches = trs.filter((tr) => tr.kids.some((td) => td.tag === 'td' && named(td)));
    if (speeches.length && speeches.length >= 0.4 * trs.length) return this.drama(trs, named, c);
    const rows = [];
    for (const tr of trs) {
      const row = [];
      for (const td of tr.kids) {
        if (td.tag !== 'td' && td.tag !== 'th') continue;
        const runs = this.runs(td, { ...c, s: 0 }).filter((r) => !r.img).map((r) => (r.br ? { t: ' ', s: 0 } : r));
        row.push({ runs: runs.some((r) => r.n || (r.t && r.t.trim())) ? runs : [], head: td.tag === 'th' });
        for (let k = 1; k < (+td.a.colspan || 1); k++) row.push({ runs: [] });
      }
      if (row.some((x) => x.runs.length)) rows.push(row);
    }
    const cols = Math.max(0, ...rows.map((r) => r.length));
    const words = (x) => x.runs.map((q) => q.t || '').join('').trim();
    // verse, its lines counted in a column of their own (or that column empty)
    const main = cols > 1 && cols < 4 ? [...Array(cols).keys()].find((k) => rows.every((r) => r.every((x, q) => q === k || !words(x) || /^\d{1,5}[a-e]?$/.test(words(x))))) : undefined;
    const count = main === undefined ? 0 : rows.filter((r) => r.some((x, q) => q !== main && words(x))).length;
    if (main !== undefined && !rows.some((r) => r.some((x) => x.head)) && count <= Math.max(1, rows.length * 0.5) && rows.every((r) => !r[main] || words(r[main]).length < 160)) {
      for (const r of rows) {
        const no = r.map((x, q) => (q === main ? '' : words(x))).join('');
        if (r[main] && r[main].runs.length) this.push({ k: 'p', cls: 'verse', in: 0, runs: r[main].runs, ...(no && { no }) });
      }
      return;
    }
    // (made only to put things side by side, or one under the other)
    if (cols < 2 || rows.some((r) => r.some((x) => x.runs.map((q) => q.t || '').join('').length > 420))) {
      for (const r of rows) for (const x of r) if (x.runs.length) this.push({ k: 'p', runs: x.runs });
      return;
    }
    // (more columns than a page has room for: a row is a line, its values one after the other)
    if (cols > 12) {
      for (const r of rows) this.push({ k: 'p', cls: 'small', flat: 1, runs: r.filter((x) => x.runs.length).flatMap((x, q) => (q ? [{ t: ' · ', s: 0 }, ...x.runs] : x.runs)) });
      return;
    }
    this.push({ k: 'table', rows, bare: n.a.border === '0' && !rows.some((r) => r.some((x) => x.head)) });
  }
}

/**
 * What hangs in the contents under something that isn't in the book (its half title, which Folio makes itself) stands where that
 * would.
 */
function raise({ blocks }, toc) {
  const there = new Set(blocks.filter((b) => b.k === 'h' && b.of).map((b) => b.of));
  const deep = new Map();
  toc.forEach((t, i) => {
    let up = i - 1;
    while (up >= 0 && toc[up].depth >= t.depth) up--;
    deep.set(t, up < 0 ? 0 : deep.get(toc[up]) + (there.has(toc[up]) ? 1 : 0));
  });
  for (const b of blocks) if (b.k === 'h' && b.of && b.depth === b.of.depth) b.depth = deep.get(b.of) ?? b.depth;
}

/** “Transcriber's Note: …” before the book begins: about the file, not the book. */
function noTypist(story) {
  const { blocks } = story;
  const words = (b) => (b.runs || []).map((r) => r.t || ' ').join('').trim();
  const at = blocks.slice(0, 15).findIndex((b) => b.runs && /^\W*transcriber[’']?s[’']? notes?\b/i.test(words(b)));
  if (at < 0) return;
  let end = at + 1;
  let long = words(blocks[at]).length;
  while (end < blocks.length && blocks[end].k === 'p' && blocks[end].cls !== 'verse' && long < 1600) long += words(blocks[end++]).length;
  if (long >= 1600) return;
  if (blocks[end] && blocks[end].k === 'hr') end++;
  blocks.splice(at, end - at);
}

/**
 * Headings that are none: a list of the chapters typed as headings; the initial of whoever translated a piece, under it; and, right
 * after a real one, the names of those who are about to speak (“Hermes. Charon”).
 */
function notHeadings(story) {
  const { blocks } = story;
  const words = (b) => (b.runs || []).map((r) => r.t || ' ').join('').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < blocks.length; i++) {
    let j = i;
    // (“I, II, III, IV”, under one of them)
    while (j < blocks.length && (blocks[j].k === 'h' || (j > i && blocks[j].k === 'p' && /^(?:[ivxlc]+[.,]?\s*(?:and\s+)?)+$/i.test(words(blocks[j]))))) j++;
    if (j - i >= 6) {
      const again = new Set([...blocks.slice(0, i), ...blocks.slice(j)].filter((b) => b.k === 'h').map((b) => flat(words(b))));
      if (blocks.slice(i, j).filter((b) => again.has(flat(words(b)))).length >= 0.6 * (j - i)) {
        // (what stands before and after the list stays: only from the first that comes again to the last)
        const from = blocks.slice(i, j).findIndex((b) => again.has(flat(words(b))));
        while (blocks[j - 1].k === 'h' && !again.has(flat(words(blocks[j - 1])))) j--;
        blocks.splice(i + from, j - i - from);
        const over = blocks[i + from - 1];
        if (over && over.k === 'p' && /^contents\b.{0,30}$/i.test(words(over))) blocks.splice(i + from - 1, 1);
        if (blocks[i + from] && blocks[i + from].k === 'h') Object.assign(blocks[i + from], { join: false, open: true });
        j = i + from;
      }
    }
    i = Math.max(i, j);
  }
  const initials = (b) => b.k === 'h' && !b.toc && /^(?:\p{Lu}\.\s?){1,3}$/u.test(words(b));
  const signed = blocks.filter((b, i) => initials(b) && (!blocks[i + 1] || blocks[i + 1].k === 'h')).length;
  blocks.forEach((b, i) => {
    const next = blocks[i + 1];
    if (!initials(b) || !i || blocks[i - 1].k === 'h' || (next && next.k !== 'h' && signed < 3)) return;
    blocks[i] = { k: 'p', align: 'right', runs: b.runs };
    if (next && next.k === 'h') Object.assign(next, { join: false, open: !!next.toc || next.open });
  });
  const NAME = "\\p{Lu}[\\p{L}'’]+(?: \\p{L}[\\p{L}'’]*){0,2}";
  const CAST = new RegExp(`^${NAME}(?:[.,;] (?:and )?${NAME}){1,9}\\.?$`, 'u');
  blocks.forEach((b, i) => {
    if (b.k === 'p' && !b.cls && i && blocks[i - 1].k === 'h' && b.runs.every((r) => !r.t || !r.t.trim() || (r.s || 0) & I) && words(b).length < 140 && CAST.test(words(b))) Object.assign(b, { cls: 'small', align: 'center', cast: 1 });
  });
  // numbers under a name of the same rank (“DIALOGUES OF THE GODS”, then “I”, “II” …): its parts, and short ones share a page
  const heads = blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.k === 'h');
  let over = null;
  let parts = [];
  const close = (end) => {
    if (over && parts.length > 2) {
      const long = (end - parts[0].i) / parts.length;
      const said = blocks.slice(parts[0].i, end).reduce((n, b) => n + words(b).length, 0) / parts.length;
      if (long > 1)
        for (const { b } of parts) {
          b.depth = (over.depth || 0) + 1;
          if (said < 3600) Object.assign(b, { open: false, join: false, lvl: 1, quiet: true });
        }
    }
    parts = [];
  };
  heads.forEach(({ b, i }) => {
    if (/^[IVXLC]+\.?$|^\d{1,3}\.?$/.test(words(b))) {
      if (over && b.depth !== null && (b.depth === over.depth || (b.join && !b.toc))) parts.push({ b, i });
      return;
    }
    close(i);
    over = b;
  });
  close(blocks.length);
}

/** A heading broken into several: “THE”, then “EVE OF ST. AGNES”; and the book's own title so, over everything. */
function oneTitle(story) {
  const { blocks } = story;
  const words = (b) => b.runs.map((r) => r.t || ' ').join('').trim();
  for (let i = 0; i + 1 < blocks.length; i++) {
    const [b, next] = [blocks[i], blocks[i + 1]];
    if (b.k !== 'h' || next.k !== 'h' || !/^\W*(?:the|an?|or|and|of|der|die|das|und|oder|le|la|les|et|ou|o|il|el)\W*$|^(?:translated|edited|illustrated|with .{3,30}|übersetzt|herausgegeben|traduit) (?:by|von|par)\W*$/i.test(words(b))) continue;
    next.runs = [...b.runs, { t: ' ', s: 0 }, ...next.runs];
    next.join = b.join || (i > 0 && blocks[i - 1].k === 'h' && next.join);
    if (next.join) next.open = false;
    blocks.splice(i--, 1);
  }
  // (how many volumes there are, and which this is, stands on the title page)
  for (let i = Math.min(9, blocks.length - 1); i >= 0; i--)
    if (blocks[i].k === 'h' && blocks.slice(0, i).every((b) => b.k !== 'h' || !isChapter(words(b)) || /^vol/i.test(words(b))) && /^\W*(?:in \w+ volumes|(?:volume|vol\.|band) (?:[ivx]+|\d+|one|two|three|four))\W*$/i.test(words(blocks[i])) && blocks[i + 1] && (blocks[i + 1].k === 'h' || /^in /i.test(words(blocks[i])))) blocks.splice(i, 1);
  const t = flat(story.title);
  for (let k = 2; k < 6 && blocks.slice(0, k).every((b) => b && b.k === 'h'); k++)
    if (flat(blocks.slice(0, k).map(words).join('')) === t) {
      blocks.splice(0, k);
      break;
    }
  // (a title page typed as headings, down to who printed it and when: only what has something under it is one)
  const text = blocks.findIndex((b) => b.k !== 'h' && b.k !== 'hr');
  const top = blocks.slice(0, text);
  if (text > 3 && top.every((b) => b.k === 'hr' || (words(b).length < 70 && (!isChapter(words(b)) || /^\W*vol/i.test(words(b))) && !/^\W*(?:part|book|act|canto|teil|buch|livre|partie)\b/i.test(words(b))))) blocks.splice(0, text - 1);
}

/** How far in each line of a poem stands, counted from the one that stands furthest out. */
function insets({ blocks }) {
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].cls !== 'verse') continue;
    let j = i;
    while (j < blocks.length && (blocks[j].cls === 'verse' || blocks[j].cls === 'strophe')) j++;
    const lines = blocks.slice(i, j).filter((b) => b.cls === 'verse');
    i = j;
    if (lines.every((b) => b.em === undefined)) continue;
    // (all of them in by as much: that is where this poem begins)
    const least = lines.length > 2 && lines.every((b) => b.em !== undefined) ? Math.min(...lines.map((b) => b.em)) : 0;
    for (const b of lines) {
      if (b.em !== undefined) b.in = Math.min(4.5, (b.em - least) * 0.75);
      delete b.em;
    }
  }
}

/** Headings ranked, empty chapters gone, what nobody needs twice left out. */
function tidyUp(story) {
  let { blocks } = story;
  if (!blocks.some((b) => b.k === 'h')) {
    // (nobody marked a heading: a line by itself that says “Chapter 1”, or is named one, is)
    const words = (b) => (b.runs || []).map((r) => r.t || ' ').join('').replace(/\s+/g, ' ').trim();
    const like = blocks.filter((b) => b.k === 'p' && b.runs && words(b).length < 70 && (isChapter(words(b)) || b.named || (/^(?:\d{1,3}|[IVXLC]+)\.?$/.test(words(b)) && (b.align === 'center' || b.runs.every((r) => !r.t || r.s & B)))));
    if (like.length > 1 && like.length < 0.3 * blocks.length) for (const b of like) Object.assign(b, { k: 'h', lvl: 0, tag: 1, depth: 0, toc: false, title: '', open: true, join: false, cls: undefined, align: undefined, runs: b.runs.filter((r) => r.t !== undefined).map((r) => ({ ...r, s: r.s & I })) });
  }
  for (const b of blocks) delete b.named;
  dropEmptyHeads(story);
  blocks = story.blocks;
  while (blocks.length && /^(hr)$/.test(blocks[blocks.length - 1].k)) blocks.pop();
  // the book's own title over its first chapter
  const t = flat(story.title);
  const first = blocks.findIndex((b) => b.k === 'h');
  if (first >= 0 && first < 3 && t && flat(blocks[first].runs.map((r) => r.t || '').join('')) === t && blocks.filter((b) => b.k === 'h').length > 1) {
    const nx = blocks[first + 1];
    if (nx && nx.join) {
      nx.join = false;
      nx.open = true;
    }
    blocks.splice(first, 1);
  }
  // no contents given: how deep a heading stands is what its tag says
  const heads = blocks.filter((b) => b.k === 'h');
  const listed = heads.filter((b) => b.toc);
  if (listed.length < 2) {
    const tags = [...new Set(heads.map((b) => b.tag))].sort();
    for (const b of heads) b.depth = tags.indexOf(b.tag);
  } else {
    // one the contents don't name belongs under the one before it, and isn't in Folio's either
    let d = 0;
    for (const b of heads) {
      if (b.depth !== null && b.toc) d = b.depth;
      else if (!b.join) {
        b.depth = d + 1;
        b.open = false;
        b.lvl = 1;
        b.quiet = true;
      }
      if (b.depth === null) b.depth = d;
    }
  }
  // (one right under another: part of a chapter's opening, or, inside a chapter, a rank below the one over it)
  blocks.forEach((b, i) => {
    if (b.k !== 'h' || !b.join) return;
    let top = i - 1;
    while (top > 0 && blocks[top].k === 'h' && blocks[top].join) top--;
    const over = blocks[i - 1];
    b.lvl = !blocks[top] || blocks[top].k !== 'h' || blocks[top].open ? 0 : Math.min(3, (over.lvl || 1) + (b.tag > over.tag ? 1 : 0));
  });
  story.blocks = blocks;
}
