// Markdown as a story (see txt.js, which hands it over): what its marks mean is set, the marks themselves are not.

import { I, B, SUP, LNUM } from './faces.js';
import { gatherNotes, noEnd, oldPages, said } from './gather.js';
import { asPlay, fromRows } from './plays.js';
import { fromReferences, lead } from './prose.js';
import { nice, open, tidy, tongue } from './txt.js';

/** Told by its name, or by headings with # and something else only Markdown has. */
export function isMarkdown(s, name = '') {
  if (/\.(?:md|markdown|mdown|mkd)$/i.test(name)) return true;
  const bit = s.slice(0, 60000);
  const heads = (bit.match(/^#{1,6} \S.*$/gm) || []).length;
  return heads > 1 && (/\]\((?:https?|#|\.)|\*\*\S|^```|^> |^---\n[\s\S]{0,2000}?\n---$|^\|.*\|$/m.test(bit) || heads > 3 || (!/^#(?![# ])/m.test(bit) && (bit.match(/^#{1,6} .*$/gm) || []).every((x) => x.length < 60) && heads < 0.1 * bit.split('\n').length));
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: '\u00a0', mdash: '—', ndash: '–', hellip: '…', copy: '©', apos: "'", lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', bdquo: '„', sbquo: '‚', deg: '°', middot: '·', bull: '•', times: '×', frac12: '½', frac14: '¼', frac34: '¾', sect: '§', para: '¶', dagger: '†', shy: '\u00ad', ensp: ' ', emsp: ' ', thinsp: '\u2009', euro: '€', pound: '£', rarr: '→', larr: '←', iexcl: '¡', iquest: '¿', szlig: 'ß', aelig: 'æ', AElig: 'Æ', oelig: 'œ', OElig: 'Œ', oslash: 'ø', Oslash: 'Ø', eth: 'ð', thorn: 'þ', hearts: '♥' };
const OVER = { acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308', tilde: '\u0303', cedil: '\u0327', ring: '\u030a', caron: '\u030c' };
const entity = (t) => t.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (m, d, x, n) => (d ? String.fromCodePoint(+d) : x ? String.fromCodePoint(parseInt(x, 16)) : NAMED[n] ?? (/^[a-z](?:acute|grave|circ|uml|tilde|cedil|ring|caron)$/i.test(n) ? (n[0] + OVER[n.slice(1)]).normalize('NFC') : m)));

/** A line's marks as runs. */
function spans(src, notes) {
  const runs = [];
  const push = (t, s) => t && runs.push({ t: entity(t), s });
  const go = (t, st) => {
    const re = /\\([\\`*_{}[\]()#+.!|<>~-])|(`+)([\s\S]*?[^`])\2(?!`)|!\[([^\]]*)\]\([^)]*\)|\[\^([^\]\s]+)\]|\[((?:[^[\]]|\[[^\]]*\])+)\](?:\([^()\s]*(?:\([^)]*\)[^()\s]*)?(?:\s+["'][^)]*["'])?\)|\[[^\]]*\])|<((?:https?:\/\/|mailto:)[^>\s]+)>|<br\s*\/?>|<\/?(?:a|abbr|b|big|center|cite|code|dd|del|details|dfn|div|dl|dt|em|figcaption|figure|font|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|section|small|source|span|strike|strong|sub|summary|sup|svg|table|tbody|td|th|thead|tr|tt|u|ul|var|video|h[1-6])(?:\s[^>]*)?\/?>|(\*\*|__)(?=\S)([\s\S]*?\S)\8(?!(?![\u3040-\u30ff\u3400-\u9fff])[\p{L}\p{N}]|\*)|(\*|_)(?=\S)((?:\*\*[^*]+\*\*|(?!\10)[\s\S])*?\S)\10(?!(?![\u3040-\u30ff\u3400-\u9fff])[\p{L}\p{N}])|~~(?=\S)([\s\S]*?\S)~~|\n/gu;
    let at = 0;
    for (const m of t.matchAll(re)) {
      // (inside a word an underscore is an underscore)
      if (m[0][0] === '_' && m.index && /[\p{L}\p{N}]/u.test(t[m.index - 1])) continue;
      push(t.slice(at, m.index), st);
      at = m.index + m[0].length;
      if (m[1]) push(m[1], st);
      else if (m[3] !== undefined) notes.sections && /^\d{1,4}(?:\.\d{1,3})*\.?[a-f]?$/.test(m[3].trim()) ? runs.push({ t: m[3].trim().replace(/^(\d+)\.([a-f])$/, '$1$2'), s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 }) : runs.push({ t: m[3].trim(), s: st, code: 1 });
      else if (m[5] !== undefined) notes.has('m' + m[5]) ? runs.push({ n: 'm' + m[5] }) : push(m[0], st);
      else if (m[6] !== undefined) go(m[6], st);
      else if (m[7]) push(m[7].replace(/^mailto:/, ''), st);
      else if (/^<br/i.test(m[0]) || m[0] === '\n') runs.push({ br: 1 });
      else if (m[9] !== undefined) go(m[9], st | B);
      else if (m[11] !== undefined) go(m[11], st ^ I);
      else if (m[12] !== undefined) go(m[12], st);
    }
    push(t.slice(at), st);
  };
  go(src, 0);
  return runs;
}

/** What stands at its head between --- and ---: { key: value } and the rest. */
function front(s) {
  const m = s.match(/^\s*---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/);
  if (!m || !/^[\w -]+:/m.test(m[1])) return [{}, s];
  const about = {};
  let key = '';
  for (const l of m[1].split('\n')) {
    const q = l.match(/^([\w -]+?)\s*:\s*(.*)$/);
    if (q) about[(key = q[1].toLowerCase())] = q[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    else if (key && /^\s*-\s+/.test(l)) about[key] = [about[key], l.replace(/^\s*-\s+/, '').replace(/^(["'])(.*)\1$/, '$2')].filter(Boolean).join(', ');
    else if (key && /^\s+\S/.test(l)) about[key] = `${about[key].replace(/^[|>][+-]?$/, '')} ${l.trim()}`.trim();
  }
  return [about, s.slice(m[0].length)];
}

// (“## March 3, 2024”, “## Step 3”: headings of our own days, no edition's sections)
const COUNTED = /^#+ \W*(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag)|jan(?:uary|uar)?|feb(?:ruary|ruar)?|m(?:ar(?:ch)?|ärz)|apr(?:il)?|ma[yi]|june?|juni?|july?|juli|aug(?:ust)?|sept?(?:ember)?|o[ck]t(?:ober)?|nov(?:ember)?|de[cz](?:ember)?|step|day|week|lesson|part|chapter|section|exercise|question|problem|example|tip|rule|item|version|v|episode|scene|act|poem|song|letter|entry|tag|schritt|kapitel|teil|chapitre|capítulo|capitolo)\b|\b(?:1[6-9]|20)\d\d\b/i;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])(\s+)(\S.*)$/;
const RULE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const HEAD = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const FENCE = /^\s*(```+|~~~+)/;
/** A picture standing on a line of its own: ![](address). */
const PIC = /^\s*!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^)]*["'])?\s*\)\s*$/;

const cellsOf = (html) => [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => c[1].replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()));
/** The marks of Obsidian, Pandoc and Hugo, in ordinary ones; the addresses gathered at the end; tables in HTML. */
function others(s, story) {
  const toml = s.match(/^\s*\+\+\+\s*\n([\s\S]*?)\n\+\+\+[ \t]*(?:\n|$)/);
  if (toml) {
    const get = (k) => (toml[1].match(new RegExp(`^${k}\\s*=\\s*\\[?\\s*["']([^"'\\n]*)["']`, 'im')) || [])[1] || '';
    story.title ||= get('title');
    story.author ||= get('authors?');
    s = s.slice(toml[0].length);
  }
  const head = s.match(/^% (.+)\n(?:% ?(.*)\n)?(?:% ?(.*)\n)?/);
  if (head) {
    story.title ||= head[1].trim();
    story.author ||= (head[2] || '').trim();
    story.year ||= +((head[3] || '').match(/\d{4}/) || [0])[0];
    s = s.slice(head[0].length);
  }
  const code = []; // (what is a piece of a program is left alone)
  s = s.replace(/^[ \t]*(```+|~~~+)[\s\S]*?^[ \t]*\1[ \t]*$|`[^`\n]+`/gm, (m) => `\ue0f0${code.push(m) - 1}\ue0f1`);
  s = s
    .replace(/%%[\s\S]*?%%/g, '')
    .replace(/!\[\[[^\]\n]*\]\]/g, '')
    .replace(/\[\[(?:[^\]|\n]*\|)?([^\]|\n]+)\]\]/g, (m, t) => t.replace(/#\^?/, ', '))
    .replace(/(?<![=\w])==(?=\S)([^=\n]+?)(?<=\S)==(?![=\w])/g, '$1')
    .replace(/^(\s{0,3}>\s*)\[!\w+\][+-]?[ \t]*(\S.*)?$/gm, (m, a, t) => (t ? `${a}**${t.trim()}**\n${a.trimEnd()}` : a.trimEnd()))
    .replace(/[ \t]\^[\w-]{3,}[ \t]*$/gm, '')
    .replace(/^:{3,}.*$/gm, '')
    .replace(/^(\s{0,3}#{1,6} .*?)[ \t]*\{[^}\n]*\}[ \t]*$/gm, '$1')
    .replace(/(\!?\[[^\]\n]*\]\([^)\n]*\))\{[^}\n]*\}/g, '$1')
    .replace(/^\s{0,3}\[(?!\^)[^\]\n]+\]:[ \t]*<?(?:https?:|mailto:|\/|\.|#|www\.)\S*.*$/gim, '')
    .replace(/<table\b[\s\S]*?<\/table>/gi, (m) => {
      const rows = cellsOf(m).filter((r) => r.length);
      const n = Math.max(0, ...rows.map((r) => r.length));
      const line = (r) => `| ${[...r, ...Array(n - r.length).fill('')].join(' | ')} |`;
      return n && rows.length ? `\n\n${line(rows[0])}\n|${' --- |'.repeat(n)}\n${rows.slice(1).map(line).join('\n')}\n\n` : m;
    });
  // (^[a note in the line])
  let n = 0;
  const notes = [];
  s = s.replace(/\^\[((?:[^[\]]|\[[^\]]*\])+)\]/g, (m, t) => (notes.push(`[^in-line-${++n}]: ${t.replace(/\n/g, ' ')}`), `[^in-line-${n}]`));
  if (n) s += '\n\n' + notes.join('\n\n') + '\n';
  return s.replace(/\ue0f0(\d+)\ue0f1/g, (m, k) => code[+k]);
}

export function readMd(raw, name, story) {
  let [about, s] = front(raw);
  const get = (...ks) => ks.map((k) => about[k]).find(Boolean) || '';
  story.title ||= get('title');
  story.subtitle ||= get('subtitle', 'title_greek', 'title_original', 'original_title');
  story.greekTitle ||= get('title_greek');
  story.author ||= get('author', 'authors', 'creator');
  story.year ||= +(get('year', 'date', 'published').match(/\d{4}/) || [0])[0];
  // MyLike: the work's own date, printed after the author's name (kept apart from the book's year)
  story.dateText ||= get('mylike-date');
  story.publisher ||= get('publisher');
  for (const k of ['translator', 'editor']) if (about[k]) story.others.push(about[k]);
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  if (!about.eul_wid) s = others(s, story);
  if (about.eul_wid) s = s.replace(/\[ln_[^\]\n]{0,24}\]/g, ' | ').replace(/\[para\]/g, '').replace(/\[spk_[^\]\n]{0,40}\] ?(?=(\p{Lu}[\p{Lu}\p{M}]*[.·:] )?)/gu, (m, own) => (own ? '' : '— '));
  const t = tongue(s.replace(/https?:\S+/g, ''));
  Object.assign(story, { lang: t.lang, greek: t.greek, han: !!t.han });

  // “### 45.2”, and under it one verse: a text line by line
  if (/^verse$/i.test(about.format || '') || (s.match(/^#{2,5} (?:book )?\d+[.,:]?\d*[a-z]?\s*$/gim) || []).length > 60) {
    const rows = [];
    let ref = null;
    for (const l of s.split('\n')) {
      const h = l.match(/^#{2,5}\s+(.+?)\s*$/);
      if (h) {
        // (Eulogikon's: whatever it says, verses stand under it)
        if (about.eul_wid && !/^(?:text|licen[cs]e|provenance|about)\b/i.test(h[1])) ref = /^###/.test(l) ? h[1] : (rows.push({ ref: '', t: h[1] }), '');
        else ref = /\d|^unknown/i.test(h[1]) && h[1].length < 28 ? h[1] : null;
        continue;
      }
      const t = l.trim();
      const who = t.match(/^\*\*(.{2,50}?)\*\*$/);
      if (who && who[1].trim() === who[1] && /^\P{Ll}+(?:\([^()]*\))?$/u.test(who[1])) rows.push({ ref: '', t: who[1] });
      if (who || ref === null || !t) continue;
      // (*[crux: a word]*: the editor gave it up; it stands between daggers)
      const crux = t.match(/^\*?\[crux:\s*(.*?)\s*\]\*?$/);
      const last = rows[rows.length - 1];
      if (crux && last) last.t = last.t.replace(crux[1], `†${crux[1]}†`);
      else if (/^\*\[[^\]]*\]\*$/.test(t)) continue;
      else rows.push({ ref, t: t.replace(/\\([\\`*_{}[\]()#+.!|<>~-])/g, '$1') });
    }
    const verses = (about.eul_wid && /^verse$/i.test(about.format || '') && rows.length > 0) || rows.length > 40 && rows.filter((r) => r.t.length < 100).length > 0.4 * rows.length;
    if (verses) {
      const at = s.search(/^#{1,3} (?:licen[cs]e|provenance)/im);
      if (at > 0) story.rights.push(...s.slice(at).split('\n').slice(1).map((l) => l.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#]/g, '').trim()).filter((l) => l.length > 3));
      story.title ||= (s.match(/^# (.+)$/m) || [])[1] || name;
      story.blocks = fromRows(rows, (t) => spans(t.replace(/([*_`])/g, '\\$1'), { has: () => false, sections: false }), story);
      story.eul = !!about.eul_wid;
      oldPages(story);
      return story;
    }
  }

  // “### Apol 17 a”, and under it what stands there
  const marks = (s.match(/^#{2,5} .+$/gm) || []).filter((h) => !/^#+ (?:text|licen[cs]e|provenance|about)\b/i.test(h));
  const work = lead(marks.map((h) => h.replace(/^#+ /, ''))).replace(/\W+$/, '');
  const low = about.eul_wid && marks.some((h) => /^###/.test(h)); // (there “##” is a title in the text)
  const refs = about.eul_wid ? marks.filter((h) => (!low || /^###/.test(h)) && /\d|^#+ unknown/i.test(h) || (work && h.replace(/^#+ /, '').startsWith(work))) : marks.filter((h) => /^#+ (?:[^\d]{0,24}\d[\d\sa-zA-Z.,()*?-]{0,18}|unknown)$/.test(h) && !/\p{L}{4,}\s+\p{L}{4,}/u.test(h) && !COUNTED.test(h));
  if ((refs.length > 7 && refs.length > 0.85 * marks.length && (about.eul_wid || (refs.length > 12 && s.length / refs.length < 1300))) || (about.eul_wid && refs.length > 0.8 * marks.filter((h) => !low || /^###/.test(h)).length && refs.length)) {
    const refSet = new Set((about.eul_wid ? marks.filter((h) => !low || /^###/.test(h)) : refs).map((h) => h.trim())); // (“### pro t” too, though nothing in it counts)
    let turn = '';
    const rows = [];
    let ref = null;
    for (const l of s.split('\n')) {
      const h = l.match(/^#{1,6}\s+(.+?)\s*$/);
      if (h) ref = /^#{2,5} /.test(l) && refSet.has(l.trim()) ? h[1].replace(/^\[(\d+)\]$/, '($1)') : /^#+ (?:licen[cs]e|provenance)/i.test(l) ? null : ref && /^#{1,2} /.test(l) ? null : ref;
      if (h && low && /^## /.test(l) && marks.includes(l)) (rows.push({ ref: '(t)', t: h[1] }), (ref = ''));
      if (h || ref === null || !l.trim()) continue;
      const t = l.trim();
      const last = rows[rows.length - 1];
      const crux = t.match(/^\*?\[crux:\s*(.*?)\s*\]\*?$/);
      const alone = t.match(/^\*\*(.{1,40}?)\*\*$/);
      if (crux && last) last.t = last.t.replace(crux[1], `†${crux[1]}†`);
      else if (/^\*\[[^\]]*\]\*$/.test(t)) continue;
      else if (alone) turn = /^[—–-]+$/.test(alone[1]) ? '— ' : `**${alone[1].trim()}** `; // (who speaks now; or only that somebody else does)
      else rows.push({ ref, t: turn + t.replace(/\\([\\`*_{}[\]()#+.!|<>~-])/g, '$1') }), (turn = '');
    }
    if (rows.length > (about.eul_wid ? 0 : 7)) {
      const at = s.search(/^#{1,3} (?:licen[cs]e|provenance)/im);
      if (at > 0) story.rights.push(...s.slice(at).split('\n').slice(1).map((l) => l.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#]/g, '').trim()).filter((l) => l.length > 3));
      story.title ||= (s.match(/^# (.+)$/m) || [])[1] || name;
      story.entries = /^collection$/i.test(about.format || '');
      story.blocks = fromReferences(rows, (t) => spans(t.replace(/([*_`])/g, '\\$1'), { has: () => false, sections: false }), story);
      story.eul = !!about.eul_wid;
      oldPages(story);
      return story;
    }
  }

  // notes: [^1]: their text, and what is set in under it
  const lines = s.split('\n').map((l) => l.replace(/\t/g, (m, i) => (i < 12 && /^\s*\S+$/.test(l.slice(0, i)) ? '\t' : '    ')));
  const notes = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s{0,3}\[\^([^\]\s]+)\]:\s*(.*)$/);
    if (!m) continue;
    const text = [m[2]];
    let k = i + 1;
    while (k < lines.length && (/^(?: {2,}|\t)\S/.test(lines[k]) || (!lines[k].trim() && /^(?: {2,}|\t)\S/.test(lines[k + 1] || '')))) text.push(lines[k++].trim());
    notes.set('m' + m[1], text);
    lines.splice(i, k - i);
    i--;
  }
  // (`12.a`, again and again: the sections of an edition)
  notes.sections = (s.match(/`\d{1,4}(?:\.\d{1,3})*\.?[a-f]?`/g) || []).length > 8;
  const say = (x) => {
    const runs = spans(x, notes);
    return runs.map(({ code, ...r }) => (r.t && !code ? { ...r, t: tidy(r.t.replace(/\n/g, ' '), t.lang) } : r));
  };
  for (const [k, v] of notes) story.notes.set(k, v.join('\n').split(/\n\n+/).filter((x) => x.trim()).map((x) => ({ k: 'p', runs: say(x.replace(/\n/g, ' ')) })));

  const { blocks } = story;
  /** Lines to blocks; more: what all of them have (a quotation). */
  const read = (ls, more = {}) => {
    let i = 0;
    let gap = 0;
    while (i < ls.length) {
      const l = ls[i];
      if (!l.trim()) {
        i++;
        gap++;
        continue;
      }
      const f = l.match(FENCE);
      if (f) {
        let e = i + 1;
        while (e < ls.length && !ls[e].trim().startsWith(f[1].slice(0, 3))) e++;
        for (const c of ls.slice(i + 1, e)) if (c.trim()) blocks.push({ k: 'p', cls: 'verse', in: Math.min(4, Math.round(c.match(/^ */)[0].length / 2)), runs: [{ t: c.trim(), s: 0 }] });
        i = e + 1;
        continue;
      }
      // a picture on its own line: its picture is given with the file (pictures, as for an EPUB)
      const pic = l.match(PIC);
      if (pic) {
        blocks.push({ k: 'img', key: pic[2], alt: pic[1] });
        i++;
        gap = 0;
        continue;
      }
      // (set in by four: a piece of a program)
      if (/^(?: {4}|\t)\s*\S/.test(l) && !more.cls && (!i || !ls[i - 1].trim()) && blocks[blocks.length - 1]?.cls !== 'item' && !ITEM.test(l)) {
        while (i < ls.length && (/^(?: {4}|\t)/.test(ls[i]) || (!ls[i].trim() && /^(?: {4}|\t)\s*\S/.test(ls[i + 1] || '')))) {
          const c = ls[i++].replace(/^(?: {4}|\t)/, '');
          if (c.trim()) blocks.push({ k: 'p', cls: 'verse', in: Math.min(4, Math.round(c.match(/^ */)[0].length / 2)), runs: [{ t: c.trim(), s: 0 }] });
        }
        gap = 0;
        continue;
      }
      const h = l.match(HEAD) || (ls[i + 1] && /^\s{0,3}(?:=+|-+)\s*$/.test(ls[i + 1]) && !ITEM.test(l) && !/^\s*[>|]/.test(l) && [0, ls[i + 1].includes('=') ? '#' : '##', l.trim()]);
      if (h) {
        if (h[2].trim()) blocks.push({ k: 'h', lvl0: 1, level: h[1].length, runs: say(h[2].trim()).map((r) => (r.t ? { ...r, s: r.s & I } : r)) });
        i += l.match(HEAD) ? 1 : 2;
        gap = 0;
        continue;
      }
      if (RULE.test(l)) {
        if (blocks.length && blocks[blocks.length - 1].k !== 'hr') blocks.push({ k: 'hr' });
        i++;
        continue;
      }
      if (/^\s{0,3}>/.test(l)) {
        const q = [];
        while (i < ls.length && (/^\s{0,3}>/.test(ls[i]) || (ls[i].trim() && q.length && q[q.length - 1].trim()))) q.push(ls[i++].replace(/^\s{0,3}> ?/, ''));
        read(q, { cls: 'quote' });
        continue;
      }
      // a table: its second line is all dashes
      if (l.includes('|') && ls[i + 1] && /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(ls[i + 1]) && ls[i + 1].includes('-')) {
        const cells = (x) => x.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
        const rows = [cells(l).map((c) => ({ runs: c ? say(c) : [], head: true }))];
        i += 2;
        while (i < ls.length && ls[i].includes('|') && ls[i].trim()) rows.push(cells(ls[i++]).map((c) => ({ runs: c ? say(c) : [] })));
        blocks.push({ k: 'table', rows });
        continue;
      }
      const it = l.match(ITEM);
      if (it) {
        // a list, what is set in under its items with them
        const base = it[1].length;
        while (i < ls.length) {
          const m = ls[i].match(ITEM);
          if (!m) {
            if (!ls[i].trim() && ITEM.test(ls[i + 1] || '')) i++;
            else break;
            continue;
          }
          const text = [m[4]];
          let k = i + 1;
          while (k < ls.length && ls[k].trim() && !ITEM.test(ls[k]) && !HEAD.test(ls[k]) && !FENCE.test(ls[k]) && !PIC.test(ls[k])) text.push(ls[k++].trim());
          const box = text[0].match(/^\[([ xX])\]\s+(.*)$/);
          if (box) text[0] = box[2];
          blocks.push({ k: 'p', cls: more.cls || 'item', in: Math.min(3, Math.round(Math.max(0, m[1].length - base) / 2)), runs: [{ t: /\d/.test(m[2]) ? m[2].replace(')', '.') + ' ' : '— ', s: 0 }, ...say(text.join(' '))] });
          i = k;
        }
        continue;
      }
      // a paragraph; two spaces at a line's end: the line ends there
      const text = [];
      while (i < ls.length && ls[i].trim() && !(text.length && (HEAD.test(ls[i]) || FENCE.test(ls[i]) || RULE.test(ls[i]) || PIC.test(ls[i]) || /^\s{0,3}>/.test(ls[i]) || (ITEM.test(ls[i]) && !/^\s*(?!1[.)])\d+[.)]/.test(ls[i])) || (ls[i + 1] && /^\s{0,3}=+\s*$/.test(ls[i + 1]))))) text.push(ls[i++]);
      const hard = text.map((x) => /(?: {2,}|\\)$/.test(x));
      if (text.length > 1 && hard.slice(0, -1).every(Boolean)) {
        text.forEach((x, n) => blocks.push({ k: 'p', cls: 'verse', in: 0, gap: !n && blocks[blocks.length - 1]?.cls === 'verse', runs: say(x.replace(/\\$/, '').trim()) }));
        gap = 0;
        continue;
      }
      let one = '';
      text.forEach((x, n) => (one += (n ? (hard[n - 1] ? '\n' : ' ') : '') + x.replace(/\\$/, '').trim()));
      blocks.push({ k: 'p', ...more, raw: text.length === 1 ? text[0] : undefined, gap: gap > 2 && blocks.length > 0, runs: say(one) });
      gap = 0;
    }
  };
  read(lines);
  tidied(story, name);
  gatherNotes(story);
  oldPages(story);
  noEnd(story);
  open(story);
  for (const b of story.blocks) delete b.raw;
  return story;
}

/** What only the file needs is dropped, what counts lines and sections becomes a count, headings get their rank. */
function tidied(story, name) {
  let { blocks } = story;
  const flat = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // its title over it all
  const h1 = blocks.findIndex((b) => b.k === 'h');
  // (“# Chapter One … # Chapter Two”: the first of several, with its own text under it, is no title)
  const tops = blocks.filter((b) => b.k === 'h' && b.level === 1);
  const under = () => {
    let n = 0;
    for (let i = h1 + 1; i < blocks.length && blocks[i].k !== 'h'; i++) n += said(blocks[i]).length;
    return n;
  };
  const chapter = !story.title && tops.length > 1 && (/^\W*(?:chapter|kapitel|chapitre|cap[ií]tulo|capitolo|part|teil|prologue?|prolog|introduction|preface|vorwort|einleitung|[ivxlc]+\b|\d+)\b/i.test(said(blocks[h1] || {})) || (tops.length > 2 && under() > 600));
  if (chapter) story.title = nice(name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim()) || 'Untitled';
  if (h1 >= 0 && h1 < 3 && blocks[h1].level === 1 && !chapter && (!story.title || flat(said(blocks[h1])) === flat(story.title) || blocks.filter((b) => b.k === 'h' && b.level === 1).length === 1)) {
    story.title ||= said(blocks[h1]).trim();
    if (flat(said(blocks[h1])) === flat(story.title)) {
      blocks.splice(h1, 1);
      const sub = blocks[h1];
      if (sub?.k === 'p' && sub.runs.length && sub.runs.every((r) => r.s & I) && said(sub).length < 90) {
        if (!story.subtitle || flat(said(sub)) === flat(story.subtitle)) story.subtitle = said(sub).trim();
        blocks.splice(h1, 1);
      }
    }
  }
  {
    // (“### by Anna Corrie”, or a line of it, under the title)
    const b = blocks[Math.max(0, h1)];
    const m = b && b.runs && said(b).match(/^(?:by|von|par|di|por) (\p{Lu}[\p{L} .'’-]{3,50})$/u);
    if (m && !chapter && !story.author) {
      story.author = m[1].trim();
      blocks.splice(blocks.indexOf(b), 1);
    }
  }
  story.title ||= nice(name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim()) || 'Untitled';
  // “**Author:** …” and the like, before the text begins
  for (let i = 0; i < Math.min(8, blocks.length); i++) {
    const b = blocks[i];
    if (b.k !== 'p') continue;
    const m = said(b).match(/^([\p{L}_ ]{2,24}):\s*(.*)$/u);
    if (!m || !(b.runs[0].s & B)) continue;
    if (/^author|autor$/i.test(m[1])) story.author ||= m[2].trim();
    else if (/^translat|^edit/i.test(m[1])) story.others.push(m[2].trim());
    else if (!/_|^(?:source|url|link|date|year|language|licen[cs]e|isbn|doi)$/i.test(m[1])) continue;
    blocks.splice(i--, 1);
  }
  const first = blocks.findIndex((b) => b.k === 'h');
  if (first >= 0 && first < 3 && /^(?:text|the text|texte|testo|κείμενον?)$/i.test(said(blocks[first]).trim())) blocks.splice(first, 1);
  // who may use it, at its end
  const lic = blocks.findIndex((b, i) => b.k === 'h' && i > blocks.length * 0.6 && /^(?:licen[cs]es?|copyright|rights|provenance|licen[cs]es? and \p{L}+)$/iu.test(said(b).trim()));
  if (lic >= 0 && !blocks.slice(lic + 1).some((b) => b.k === 'h' && b.level <= blocks[lic].level)) {
    const rest = blocks.slice(lic + 1).filter((b) => b.k === 'p').map((b) => said(b).trim());
    if (rest.join('').length < 1500) {
      story.rights.push(...rest);
      blocks = blocks.slice(0, lic);
    }
  }
  // `12.a` by itself: a section of the text begins; “5⇥verse”: its count
  const out = [];
  let sec = '';
  const counted = blocks.filter((b) => b.raw && /^\s*\d{1,5}[a-z]?\t\S/.test(b.raw)).length;
  const verse = counted > 5 && blocks.filter((b) => b.raw && /^\s*\d{1,5}[a-z]?\t\S.{0,85}$/.test(b.raw)).length > 0.8 * counted;
  const names = new Map();
  const who = (b) => (b.runs[0]?.s & B && b.runs.length > 1 ? b.runs[0].t.trim().replace(/[.:]$/, '') : '');
  for (const b of blocks) if (b.k === 'p') {
    const r = b.runs.filter((q) => q.t && !/^\d{1,5}[a-z]?\s*$/.test(q.t));
    const w = who({ runs: r });
    if (w && w.length < 34) names.set(w, (names.get(w) || 0) + 1);
  }
  const talk = [...names.values()].filter((n) => n > 3).length > 1;
  for (const b of blocks) {
    const mark = b.raw && b.raw.match(/^\s*`([^`]{1,14})`\s*$/);
    if (mark) {
      sec = mark[1];
      continue;
    }
    const no = b.raw && b.raw.match(/^\s*(\d{1,5}[a-z]?)\t(?=\S)/);
    if (no) {
      // (its number is the first run's beginning)
      let n = no[1].length;
      b.runs = b.runs.flatMap((r) => {
        if (!r.t || n < 0) return [r];
        const cut = r.t.replace(/^\s*/, '');
        if (n > 0 && cut.startsWith(no[1])) {
          n = -1;
          const rest = cut.slice(no[1].length).trimStart();
          return rest ? [{ ...r, t: rest }] : [];
        }
        return [r];
      });
      if (b.runs[0]?.t) b.runs[0].t = b.runs[0].t.trimStart();
      if (verse) {
        b.cls = 'verse';
        b.in = 0;
        if (+no[1] % 5 === 0) b.no = no[1];
      } else sec = no[1];
    }
    if (b.k === 'p' && talk && who(b) && names.get(who(b)) > 1) {
      const w = who(b);
      if (b.cls === 'verse') {
        out.push({ k: 'h', speaker: 1, lvl: 1, open: false, runs: [{ t: w, s: 0 }] });
        b.runs = b.runs.slice(1);
        if (b.runs[0]?.t) b.runs[0].t = b.runs[0].t.trimStart();
      } else {
        b.runs[0] = { ...b.runs[0], t: w + '.' };
        if (b.runs[1]?.t) b.runs[1] = { ...b.runs[1], t: ' ' + b.runs[1].t.trimStart() };
      }
    }
    if (sec && b.k === 'p' && b.runs.length) {
      if (b.cls === 'verse') (b.no ||= sec), (b.gap = !!out.length && out[out.length - 1].cls === 'verse');
      else b.runs.unshift({ t: sec.replace(/^(\d+)\.([a-e])$/, '$1$2'), s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 });
      sec = '';
    }
    out.push(b);
  }
  // ranks: 0 the highest there is
  const ranks = [...new Set(out.filter((b) => b.k === 'h' && !b.speaker).map((b) => b.level))].sort((a, b) => a - b);
  let prev = null;
  for (const b of out) {
    if (b.k === 'h' && !b.speaker) {
      b.depth = Math.min(3, ranks.indexOf(b.level));
      b.join = !!prev && prev.k === 'h' && !prev.speaker && prev.depth < b.depth;
      b.open = b.depth < 2 && !b.join;
      b.lvl = b.open || b.join ? 0 : Math.max(1, b.depth);
    }
    prev = b;
  }
  story.blocks = out;
}
