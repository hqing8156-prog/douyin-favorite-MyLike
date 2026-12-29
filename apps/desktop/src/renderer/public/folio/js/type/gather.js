// What a story still has to have done to it once its paragraphs are known, whether it came as a text, as Markdown or as an
// EPUB: notes that stand in brackets go to where they are called, the page numbers of an older edition become small figures,
// underscores left between letters become italics, “THE END” is no chapter.

import { I, SUP, LNUM } from './faces.js';
import { quotedSigns } from './txt.js';

export const said = (b) => (b.runs || []).map((r) => (r.br ? ' ' : r.t || '')).join('');
const NOTE_AT = /^\s*\[\s*(?:(?:Footnote|Fußnote|Fussnote|Anmerkung|Anm\.|Note|Nota)\s*(\d{1,4}|[A-Za-z]|[*†‡§]{1,3})?\s*[:.]?|(\d{1,4}|[a-z]|[*†‡§]{1,3})\])\s*/;
const CALL = /\s*\[(\d{1,4}|[A-Za-z]|[*†‡§]{1,3})\]/g;

/** The part of some runs from letter a to letter b. */
export function part(runs, a, b = Infinity) {
  const out = [];
  let at = 0;
  for (const r of runs) {
    const n = r.t ? r.t.length : 0;
    if (r.t === undefined) {
      if (at >= a && at < b) out.push(r);
      continue;
    }
    const [x, y] = [Math.max(0, a - at), Math.min(n, b - at)];
    if (y > x) out.push({ ...r, t: r.t.slice(x, y) });
    at += n;
  }
  return out;
}
const letters = (runs) => runs.reduce((n, r) => n + (r.t ? r.t.length : 0), 0);
const trimmed = (runs) => {
  const out = runs.map((r) => ({ ...r }));
  while (out.length && out[0].t !== undefined && !out[0].t.trim()) out.shift();
  while (out.length && out[out.length - 1].t !== undefined && !out[out.length - 1].t.trim()) out.pop();
  if (out[0]?.t) out[0].t = out[0].t.trimStart();
  if (out[out.length - 1]?.t) out[out.length - 1].t = out[out.length - 1].t.trimEnd();
  return out;
};

/** How deep in brackets a text ends, begun at depth d; −1 the place where depth 0 is reached (`at`). */
function closes(t, from, d) {
  for (let i = from; i < t.length; i++) {
    if (t[i] === '[') d++;
    else if (t[i] === ']' && --d === 0) return { at: i, d: 0 };
  }
  return { at: -1, d };
}

/**
 * “[Footnote 3: …]”, or “[3] …” as a paragraph of its own, and “[3]” in the text: the note goes to its call. The same number
 * may come again in every chapter, so each note belongs to the last call before it that has none yet, or, if they are all
 * gathered at the end, to the calls in their order.
 */
/** Spaces that no line may be broken at: before “!” and “?” in French; three points with spaces between them are one sign. */
export function closeUp(story) {
  const fr = /^fr/.test(story.lang || '');
  const every = [...story.blocks, ...[...story.notes.values()].flat()].flatMap((b) => [b.runs, b.cap, ...(b.rows || []).flat().map((c) => c.runs)]).filter(Boolean);
  for (const runs of every) for (const r of runs) {
    if (!r.t) continue;
    if (/\. \. ?\./.test(r.t)) r.t = r.t.replace(/\s?\. \. ?\.(?! ?\.)/g, '…');
    if (fr) r.t = r.t.replace(/(?<=\S)[ \u00a0]+(?=[!?;»])/g, '\u202f').replace(/(?<=\S) (?=:(?:\s|$))/g, '\u00a0').replace(/«[ \u00a0]+/g, '«\u202f');
  }
}

const HIGH = '⁰¹²³⁴⁵⁶⁷⁸⁹';
const low = (t) => [...t].map((c) => HIGH.indexOf(c)).join('');
/**
 * “1. …”, “(1) …”, “¹ …” one under the other after “Notes”, and [1], (1) or ¹ in the text: as if all of them were written
 * [1]. Only where nearly every number is called, in its order.
 */
function likeOthers(story) {
  const { blocks } = story;
  const LIST = /^\W*(?:foot|end)?(?:notes?|notizen|fu(?:ß|ss)noten|anmerkungen|note|notas|примечания|przypisy|noten|noter|references)\W*$/i;
  const NO = /^\s*(?:\((\d{1,3})\)|(\d{1,3})[.)]|([⁰¹²³⁴-⁹]{1,3})[.)]?)\s*(?:\^\s*)?/;
  const HAS = /[⁰¹²³⁴-⁹]/;
  const no = (m) => (m ? +(m[1] || m[2] || low(m[3])) : 0);
  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i].runs || said(blocks[i]).length > 30 || !LIST.test(said(blocks[i]))) continue;
    // (from here on: 1, 2, 3 …)
    const own = [];
    let k = i + 1;
    for (; k < blocks.length && blocks[k].k === 'p' && blocks[k].runs; k++) {
      const m = said(blocks[k]).match(NO);
      if (m && no(m) === (own.length ? own[own.length - 1].n + 1 : no(m))) own.push({ n: no(m), k, cut: m[0].length });
      else if (!own.length || said(blocks[k]).length > 1500) break;
    }
    if (own.length < 2) continue;
    let from = i - 1;
    while (from > 0 && !(blocks[from].runs && LIST.test(said(blocks[from])) && said(blocks[from]).length < 30)) from--;
    const text = blocks.slice(Math.max(0, from), i).filter((b) => b.k === 'p' && b.runs);
    const all = text.map(said).join('\n');
    const ways = [[/\[(\d{1,3})\]/g, (m) => +m[1]], [/([⁰¹²³⁴-⁹]{1,3})/g, (m) => +low(m[1])], [/(?<=[\p{L}.,;:!?”"’'»])\s?\((\d{1,3})\)/gu, (m) => +m[1]]];
    const want = new Set(own.map((o) => o.n));
    const way = ways.find(([re, val]) => new Set([...all.matchAll(re)].map(val).filter((n) => want.has(n))).size >= 0.75 * want.size);
    if (!way) continue;
    if (way !== ways[0]) for (const b of text) b.runs = b.runs.map((r) => (r.t ? { ...r, t: r.t.replace(way[0], (...m) => (want.has(way[1](m)) ? `[${way[1](m)}]` : m[0])) } : r));
    for (const o of own) {
      const b = blocks[o.k];
      blocks[o.k] = { k: 'p', runs: [{ t: `[${o.n}] `, s: 0 }, ...trimmed(part(b.runs, o.cut))] };
    }
    i = k - 1;
  }
  // (one under the other without such a line before them: only the raised ones are sure)
  if (blocks.some((b) => b.k === 'p' && b.runs && /^\s*[⁰¹²³⁴-⁹]{1,3}\s*\p{Lu}/u.test(said(b)))) {
    const own = new Map(blocks.map((b, i) => [i, b.k === 'p' && b.runs ? said(b).match(/^\s*([⁰¹²³⁴-⁹]{1,3})\s*(?=\S)/) : null]).filter(([, m]) => m));
    const want = new Set([...own.values()].map((m) => +low(m[1])));
    const got = new Set(blocks.filter((b, i) => b.k === 'p' && b.runs && !own.has(i)).flatMap((b) => [...said(b).matchAll(/[⁰¹²³⁴-⁹]{1,3}/g)].map((m) => +low(m[0]))));
    if (own.size > 1 && [...want].filter((n) => got.has(n)).length >= 0.75 * want.size) {
      blocks.forEach((b, i) => {
        if (b.k !== 'p' || !b.runs || !HAS.test(said(b))) return;
        const m = own.get(i);
        if (m) b.runs = [{ t: `[${+low(m[1])}] `, s: 0 }, ...trimmed(part(b.runs, m[0].length))];
        b.runs = b.runs.map((r) => (r.t ? { ...r, t: r.t.replace(/[⁰¹²³⁴-⁹]{1,3}/g, (q) => (want.has(+low(q)) ? `[${+low(q)}]` : q)) } : r));
      });
    }
  }
}

export function gatherNotes(story) {
  likeOthers(story);
  const { blocks } = story;
  const bodies = []; // { id, from, to (blocks), notes: [block] }
  const isRuns = (b) => b.k === 'p' && b.runs;
  const calls = new Map(); // id → [{ i, at }] in the order they come
  const inBody = new Set();
  const direct = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!isRuns(b)) continue;
    const t = said(b);
    const m = t.match(NOTE_AT);
    if (!m) continue;
    if (m[2]) {
      bodies.push({ id: m[2], i, to: i, plain: 1, blocks: [{ ...b, runs: trimmed(part(b.runs, m[0].length)) }] });
      continue;
    }
    // (over several paragraphs, if its bracket is only closed there)
    let c = closes(t, 0, 0);
    let to = i;
    while (c.at < 0 && to + 1 < blocks.length && to < i + 14 && isRuns(blocks[to + 1])) c = closes(said(blocks[++to]), 0, c.d);
    if (c.at < 0) to = i;
    const list = [];
    for (let k = i; k <= to; k++) {
      const runs = trimmed(part(blocks[k].runs, k === i ? m[0].length : 0, k === to && c.at >= 0 ? c.at : Infinity));
      if (runs.length) list.push({ ...blocks[k], runs });
    }
    const rest = c.at >= 0 ? trimmed(part(blocks[to].runs, c.at + 1)) : [];
    bodies.push({ id: m[1] || '', i, to, blocks: list, rest });
    i = to;
  }
  for (const x of bodies) for (let k = x.i; k <= x.to; k++) inBody.add(k);
  // “* Man hört …” under the paragraph in which a word has a star
  const STAR = /^(\*{1,4}|[†‡])\)?\s*(?=[\p{Lu}„“"‘«_\d])/u;
  const starred = new Map();
  // “f(1) Philocles, a tragic poet, …” under the paragraph with “(1)”
  const F = /^f?\((\d{1,3})\)\s+(?=\S)/;
  const under = blocks.filter((b) => isRuns(b) && F.test(said(b)));
  if (under.length > 5 && under.filter((b) => said(b)[0] === 'f').length > 0.8 * under.length) blocks.forEach((b, i) => {
    const m = isRuns(b) && !inBody.has(i) && said(b).match(F);
    if (!m) return;
    for (let k = i - 1; k >= 0 && k > i - 16; k--) {
      if (!blocks[k].runs || inBody.has(k)) continue;
      const at = said(blocks[k]).lastIndexOf(`(${m[1]})`);
      if (at < 0 || starred.has(k + '|' + m[1])) continue;
      starred.set(k + '|' + m[1], 1);
      inBody.add(i);
      direct.push({ x: { i, to: i, blocks: [{ ...b, runs: trimmed(part(b.runs, m[0].length)) }] }, c: { i: k, at, len: m[1].length + 2 } });
      break;
    }
  });
  blocks.forEach((b, i) => {
    if (!isRuns(b) || inBody.has(i)) return;
    const m = said(b).match(STAR);
    if (!m || said(b).length < 12) return;
    for (let k = i - 1; k >= 0 && k > i - 9; k--) {
      if (!blocks[k].runs || inBody.has(k) || starred.has(k + '|' + m[1])) continue;
      const mark = m[1].replace(/\*/g, '\\*');
      const c = new RegExp(`(?<=[\\p{L}\\d.,;:!?”“"’)_])\\s?${mark}\\)?(?![\\p{L}*\\d])`, 'u').exec(said(blocks[k]));
      if (!c) continue;
      starred.set(k + '|' + m[1], 1);
      inBody.add(i);
      direct.push({ x: { i, to: i, blocks: [{ ...b, runs: trimmed(part(b.runs, m[0].length)) }] }, c: { i: k, at: c.index, len: c[0].length } });
      break;
    }
  });
  const ids = new Set(bodies.map((x) => x.id).filter(Boolean));
  if (ids.size) {
    blocks.forEach((b, i) => {
      if (inBody.has(i) || !b.runs) return;
      for (const m of said(b).matchAll(CALL)) if (ids.has(m[1])) calls.set(m[1], [...(calls.get(m[1]) || []), { i, at: m.index, len: m[0].length }]);
    });
  }
  // each with its call
  const by = new Map(); // block → [{ at, len, key }]
  const gone = new Set();
  const add = (x, c) => {
    const key = 'g' + (story.notes.size + 1);
    story.notes.set(key, x.blocks.map((b) => ({ k: 'p', cls: b.cls === 'verse' ? 'verse' : undefined, in: b.in, runs: b.runs })));
    if (!by.has(c.i)) by.set(c.i, []);
    by.get(c.i).push({ ...c, key });
    for (let k = x.i; k <= x.to; k++) gone.add(k);
    if (x.rest && x.rest.length) (gone.delete(x.to), (blocks[x.to] = { ...blocks[x.to], runs: x.rest }));
  };
  for (const { x, c } of direct) add(x, c);
  for (const id of ids) {
    const list = bodies.filter((x) => x.id === id);
    const cs = calls.get(id) || [];
    if (!cs.length) continue;
    // (as many calls as notes: one to one, wherever the notes stand)
    if (cs.length === list.length) list.forEach((x, k) => add(x, cs[k]));
    else {
      let used = -1;
      list.forEach((x, k) => {
        const after = k ? list[k - 1].i : -1;
        let c = -1;
        for (let q = used + 1; q < cs.length && cs[q].i < x.i; q++) if (cs[q].i > after || c < 0) c = q;
        if (c < 0 && used + 1 < cs.length) c = used + 1;
        if (c < 0) return;
        used = c;
        add(x, cs[c]);
      });
    }
  }
  // “[Footnote: …]” with no number stands right after what it is about
  for (const x of bodies) {
    if (x.id || gone.has(x.i)) continue;
    let k = x.i - 1;
    while (k >= 0 && (gone.has(k) || !blocks[k].runs || inBody.has(k))) k--;
    if (k >= 0) add(x, { i: k, at: said(blocks[k]).length, len: 0 });
  }
  for (const [i, list] of by) {
    const b = blocks[i];
    let runs = [];
    let at = 0;
    for (const c of list.sort((p, q) => p.at - q.at)) {
      runs.push(...part(b.runs, at, c.at), { n: c.key });
      at = c.at + c.len;
    }
    runs.push(...part(b.runs, at));
    if (letters(b.runs) <= at) runs = runs.filter((r) => r.t !== '');
    blocks[i] = { ...b, runs };
  }
  // in the middle of a paragraph
  blocks.forEach((b, i) => {
    if (gone.has(i) || inBody.has(i) || !b.runs) return;
    for (let guard = 0; guard < 40; guard++) {
      const t = said(b);
      const m = /\s*\[(?:Footnote|Fußnote|Anmerkung)(?:\s*(?:\d{1,4}|[A-Za-z*]))?\s*:\s*/.exec(t);
      if (!m) return;
      const c = closes(t, m.index + m[0].indexOf('['), 0);
      if (c.at < 0) return;
      const key = 'g' + (story.notes.size + 1);
      story.notes.set(key, [{ k: 'p', runs: trimmed(part(b.runs, m.index + m[0].length, c.at)) }]);
      b.runs = [...part(b.runs, 0, m.index), { n: key }, ...part(b.runs, c.at + 1)];
    }
  });
  // (what nobody calls stays where it is, as a small paragraph)
  for (const x of bodies) if (!gone.has(x.i)) for (let k = x.i; k <= x.to; k++) if (!blocks[k].cls) blocks[k] = { ...blocks[k], cls: 'small', flat: 1 };
  story.blocks = blocks.filter((b, i) => !gone.has(i));
  dropEmptyHeads(story);
}

/** “NOTES” with nothing left under it. */
export function dropEmptyHeads(story) {
  const { blocks } = story;
  if (!story.notes.size) return;
  story.blocks = blocks.filter((b, i) => {
    if ((b.k !== 'h' && b.k !== 'p') || !/^\W*(?:foot|end)?notes?\W*$|^\W*(?:anmerkungen|fu(?:ß|ss)noten?)\W*$/i.test(said(b))) return true;
    const nx = blocks[i + 1];
    if (nx && (nx.k !== 'h' || (nx.join && !nx.toc))) return true;
    if (b.k === 'p') return false;
    if (nx && nx.join) Object.assign(nx, { join: false, open: true });
    return false;
  });
}

/** [217], [218] … running on through a text: the pages of the edition it was taken from. */
export function oldPages(story) {
  // (“« 63 »”, as a heading between two paragraphs)
  const ALONE = /^\s*[«[({|–—-]\s*(?:p(?:age|\.)?\s*)?(\d{1,4})\s*[»\])}|–—-]\s*$/i;
  const lone = story.blocks.filter((b) => b.runs && (b.k === 'h' || b.k === 'p') && ALONE.test(said(b)));
  const no = (b) => +said(b).match(ALONE)[1];
  if (lone.length > 7 && lone.filter((b, i) => i && no(b) > no(lone[i - 1]) && no(b) - no(lone[i - 1]) < 4).length > 0.8 * (lone.length - 1)) {
    let wait = null;
    const gone = new Set(lone);
    story.blocks = story.blocks.filter((b) => {
      if (gone.has(b)) return (wait = String(no(b))), false;
      if (wait && b.k === 'p' && b.runs && b.runs.some((r) => r.t)) (b.runs = [{ t: wait, s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 }, ...b.runs]), (wait = null);
      return true;
    });
  }
  const seen = [];
  const re = /\[(\d{1,4})\]/g;
  for (const b of story.blocks) if (b.k === 'p' && b.runs) for (const m of said(b).matchAll(re)) seen.push(+m[1]);
  // (every fifth line of a printed page or chapter, counted anew in each: [5] … [10] … [5])
  const fives = seen.length >= (story.eul ? 1 : 8) && seen.filter((n) => n % 5 === 0).length > 0.97 * seen.length;
  if (seen.length < 8 && !fives) return;
  let up = 0;
  for (let i = 1; i < seen.length; i++) if (seen[i] - seen[i - 1] >= 0 && seen[i] - seen[i - 1] <= 3) up++;
  if (!fives && up < 0.8 * (seen.length - 1)) return;
  // (it has its sections already: two kinds of numbers side by side say nothing)
  if (fives && story.blocks.filter((b) => b.runs && b.runs.some((r) => r.sec === 1 && r.t.trim())).length > 3) {
    for (const b of story.blocks) if (b.runs) for (const r of b.runs) if (r.t && !r.sec) r.t = r.t.replace(/ ?\[\d*[05]\](?= )|\[\d*[05]\] ?/g, '');
    return;
  }
  let last = -1;
  for (const b of story.blocks) {
    if (b.k !== 'p' || !b.runs || !/\[\d{1,4}\]/.test(said(b))) continue;
    b.runs = b.runs.flatMap((r) => {
      if (!r.t || !/\[\d{1,4}\]/.test(r.t)) return [r];
      const out = [];
      let at = 0;
      for (const m of r.t.matchAll(/ ?\[(\d{1,4})\] ?/g)) {
        const before = r.t.slice(at, m.index);
        if (before) out.push({ ...r, t: before });
        at = m.index + m[0].length;
        const spaced = /^ | $/.test(m[0]) || !before;
        if (+m[1] !== last) out.push({ t: '\u2009', s: 0, sec: 1 }, { t: m[1], s: SUP | LNUM, sec: 1 });
        last = +m[1];
        if (spaced && at < r.t.length) out.push({ ...r, t: ' ' });
      }
      if (at < r.t.length) out.push({ ...r, t: r.t.slice(at) });
      return out;
    });
  }
}

/**
 * _Selbst_bewußtsein: a typist's italics that were never made any. One begins where a word does and ends after a letter; what
 * stands by itself, or in a name like my_file_name, stays. on: already begun (in the line before).
 */
function under(runs, on = false) {
  const t = runs.map((r) => (r.t !== undefined ? r.t : '\u2060')).join('');
  const marks = new Map(); // place → 1 begins, 0 ends
  let from = on ? 0 : -1;
  let begun = -1; // (the last beginning without an end)
  for (let i = t.indexOf('_'); i >= 0; i = t.indexOf('_', i + 1)) {
    const [a, z] = [t[i - 1] || ' ', t[i + 1] || ' '];
    if (from < 0) {
      // (uter_que_, 1_st_: a word that is slanted from its middle on)
      const end = /[\p{L}\p{N}]/u.test(a) ? t.slice(i, i + 24).match(/^_\p{L}+_(?![\p{L}\p{N}_])/u) : null;
      if (end && !/[a-z\d]_[a-z\d]+$/.test(t.slice(Math.max(0, i - 20), i))) {
        marks.set(i, 1).set(i + end[0].length - 1, 0);
        i += end[0].length - 1;
        continue;
      }
      if (/[\p{L}\p{N}_]/u.test(a) || /[\s_]/.test(z)) continue;
      from = begun = i;
    } else if (!/[\s_]/.test(a) && !(/[a-z\d]/.test(a) && /[a-z\d]/.test(z) && /[a-z\d]_[a-z\d]+$/.test(t.slice(from, i)))) {
      if (begun >= 0) marks.set(begun, 1);
      marks.set(i, 0);
      from = begun = -1;
    }
  }
  return { marks, begun, on, ends: from < 0 || begun >= 0 };
}
function slant(runs, { marks }, on, all) {
  const out = [];
  let at = 0;
  let st = on ? I : 0;
  for (const r of runs) {
    if (r.t === undefined) {
      out.push(r);
      at++;
      continue;
    }
    let x = '';
    const put = () => x && out.push({ ...r, t: x, s: (r.s || 0) ^ st });
    for (let k = 0; k < r.t.length; k++) {
      const m = marks.get(at + k);
      if (m === undefined && !(all && all.has(at + k))) {
        x += r.t[k];
        continue;
      }
      put();
      x = '';
      st ^= I;
    }
    put();
    at += r.t.length;
  }
  return out;
}
/** *so*, or _so_: what was to be slanted, in a text whose maker had no way to show it. */
export function emphasised(runs) {
  if (!runs.some((r) => r.t && /\*\S/.test(r.t))) return underscored(runs);
  const out = [];
  for (const r of runs) {
    if (!r.t) {
      out.push(r);
      continue;
    }
    let at = 0;
    for (const m of r.t.matchAll(/(?<![\p{L}\p{N}*])\*(?=[\p{L}“„"'‘])([^*\n]{1,160}?)(?<=[\p{L}.,;:!?”“"'’])\*(?![\p{L}\p{N}*])/gu)) {
      if (m.index > at) out.push({ ...r, t: r.t.slice(at, m.index) });
      out.push({ ...r, t: m[1], s: (r.s || 0) ^ I });
      at = m.index + m[0].length;
    }
    if (at < r.t.length) out.push({ ...r, t: r.t.slice(at) });
  }
  return underscored(out);
}
export function underscored(runs) {
  if (!runs.some((r) => r.t && r.t.includes('_'))) return runs;
  const u = under(runs);
  return u.marks.size ? slant(runs, u, false) : runs;
}
/** The same over several lines of verse, or paragraphs: _begun here … ended there_. */
export function slanted(story) {
  const { blocks } = story;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b.runs || b.k !== 'p' || !said(b).includes('_')) continue;
    const u = under(b.runs);
    if (u.begun < 0) continue;
    let e = -1;
    for (let k = i + 1; k < blocks.length && k < i + 40 && blocks[k].k !== 'h'; k++) {
      const v = blocks[k].runs ? under(blocks[k].runs, true) : null;
      if (!v || !v.marks.size) {
        if (blocks[k].runs && under(blocks[k].runs).begun >= 0) break;
        continue;
      }
      e = k;
      break;
    }
    if (e < 0) continue;
    b.runs = slant(b.runs, u, false, new Set([u.begun]));
    for (let k = i + 1; k < e; k++) if (blocks[k].runs) blocks[k].runs = blocks[k].runs.map((r) => (r.t !== undefined ? { ...r, s: (r.s || 0) ^ I } : r));
    blocks[e].runs = slant(blocks[e].runs, under(blocks[e].runs, true), true);
  }
}

/** “THE END” begins no chapter, nor does anything that has nothing after it. */
export function noEnd(story) {
  const { blocks } = story;
  const line = (b) => {
    for (const k of Object.keys(b)) if (k !== 'runs') delete b[k];
    Object.assign(b, { k: 'p', align: 'center', gap: true });
  };
  for (let i = blocks.length - 1; i > 0 && blocks[i].k === 'h' && !blocks[i].toc; i--) line(blocks[i]);
  for (const b of blocks.slice(-6)) if (b.k === 'h' && !b.toc && /^\W*(?:the end|end|finis|ende|fin|fine|fim|τ[εέ]λος|完|終|全書完|全书完)\W*$/i.test(said(b))) line(b);
}

/** Typewriter quotes in a text that comes in pieces, and two hyphens for a dash. */
export function printed(runs, lang) {
  const t = runs.map((r) => (r.t !== undefined ? r.t : '\u2060')).join('');
  if (!/["'`]|--/.test(t)) return runs;
  const signs = /["'`]/.test(t) ? quotedSigns(t, lang) : null;
  let at = 0;
  return runs.map((r) => {
    if (r.t === undefined) {
      at++;
      return r;
    }
    const x = signs ? signs.slice(at, at + r.t.length).join('') : r.t;
    at += r.t.length;
    return { ...r, t: x.replace(/(?<!-)--(?!-)/g, '—') };
  });
}

const flat = (s) => s.toLowerCase().normalize('NFD').replace(/[^\p{L}\p{N}]+/gu, '');
const CONTENTS = /^\W*(?:(?:table of |the )?contents?|inhalt(?:sverzeichnis|sübersicht)?|table des mati[eè]res|indice|índice|index capitum|περιεχόμενα|目錄|目录)\W*$/iu;
const lines = (b) => {
  const out = [''];
  for (const r of b.runs || []) r.br ? out.push('') : (out[out.length - 1] += r.t || '');
  return out.map((t) => t.trim()).filter(Boolean);
};

/** A book whose maker marked no headings, but lists them at its beginning: what comes again later, by itself, is one. */
export function listedHeads(story) {
  const { blocks } = story;
  if (blocks.filter((b) => b.k === 'h' && !b.speaker).length > 1) return;
  const at = blocks.findIndex((b, i) => i < 60 && b.runs && CONTENTS.test(said(b)));
  if (at < 0) return;
  const names = [];
  const has = new Set();
  let e = at + 1;
  for (; e < blocks.length && e < at + 400; e++) {
    const b = blocks[e];
    if (!b.runs) continue;
    const t = said(b).trim();
    if (names.length > 2 && has.has(flat(t)) && blocks.slice(e + 1, e + 4).some((x) => x.runs && said(x).length > 240)) break;
    if (t.length > 600 || (t.length > 160 && lines(b).length < 2 && !/\s[b-d]\. \p{Lu}/u.test(t))) break;
    for (const l of [t, ...lines(b)].flatMap((x) => x.split(/\s+(?=(?:[b-h]|[B-H])\. \p{Lu})/u))) {
      const k = flat(l);
      if (k.length < 3 || has.has(k)) continue;
      has.add(k);
      names.push({ k, t: l });
    }
  }
  const rank = (t) => (/^[IVXLC]+\. /.test(t) ? 0 : /^[A-H]\. /.test(t) ? 1 : /^[a-h]\. /.test(t) ? 2 : 0);
  let n = 0;
  for (let i = e; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.k !== 'p' || !b.runs) continue;
    const t = said(b).replace(/\s+/g, ' ').trim();
    if (t.length > 170 || t.length < 3) continue;
    const k = flat(t);
    const hit = names.find((x) => x.k === k || (k.length > 14 && x.k.length > 14 && x.k.slice(0, 22) === k.slice(0, 22)));
    if (!hit) continue;
    const prev = blocks[i - 1];
    const depth = rank(t);
    const join = !!prev && prev.k === 'h' && prev.depth < depth;
    blocks[i] = { k: 'h', lvl: 0, tag: 1 + depth, depth, open: !join, join, runs: b.runs.map((r) => (r.br ? { t: ' ', s: 0 } : r)) };
    n++;
  }
  if (n > 1) blocks.splice(at, e - at);
}

/** Folio makes a list of the chapters itself: one that is in the text goes. */
export function ownContents(story) {
  const { blocks } = story;
  const heads = new Set(blocks.filter((b) => b.k === 'h').map((b) => flat(said(b))));
  for (let i = 0; i < Math.min(blocks.length, 40); i++) {
    if (blocks[i].k !== 'h' || !CONTENTS.test(said(blocks[i]))) continue;
    let e = i + 1;
    while (e < blocks.length && blocks[e].k !== 'h') e++;
    const rows = blocks.slice(i + 1, e).flatMap((b) => (b.k === 'table' ? b.rows.map((r) => r.map(said).join('')) : b.runs ? [said(b)] : []));
    const like = (t) => {
      const k = flat(t.replace(/[\s.]*[\divxlc]+\s*$/, ''));
      return !k || heads.has(k) || heads.has(flat(t)) || [...heads].some((h) => h.length > 4 && (h.startsWith(k.slice(0, 24)) || (k.length > 8 && h.includes(k)) || k.includes(h)));
    };
    // (the list was dropped already, or stands in one paragraph)
    const names = [...heads].filter((h) => h.length > 4 && !CONTENTS.test(h) && flat(rows.join(' ')).includes(h)).length;
    if (!rows.join('').trim() || (rows.length < 3 && rows.join('').length < 9000 && names > 0 && flat(rows.join(' ')).length < 1.6 * [...heads].filter((h) => flat(rows.join(' ')).includes(h)).join('').length + 20)) {
      blocks.splice(i, e - i);
      return;
    }
    if (rows.length > 1 && rows.filter(like).length >= 0.6 * rows.length && rows.join('').length < 9000) blocks.splice(i, e - i);
    return;
  }
}

/** The title once more, “by …”, over the first chapter: that is on the title page. */
/** “E-text prepared by …”: whoever typed it. */
export const TYPED_BY = /^[\s*_—-]*(?:(?:this\s+)?(?:e-?text|e-?book|file)\s+(?:was\s+)?)?(?:prepared|produced|transcribed|scanned|digiti[sz]ed)\s+(?:and\s+\w+\s+)?(?:by|from)\b/i;

/** What a typed file says before the book begins (its title, “by Plato”, who typed it): the title page says it. */
export function noTitleLines(story) {
  const { blocks } = story;
  const head = blocks.findIndex((b) => b.k === 'h' && !b.speaker);
  const end = Math.min(blocks.length, head < 0 ? 4 : head, 9);
  const [t, a] = [flat(story.title || ''), flat(story.author || '')];
  for (let i = end - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.k !== 'p' || !b.runs || b.cls === 'verse') continue;
    const words = said(b).trim();
    const f = flat(words);
    if (words.length > 140) continue;
    const by = /^(?:translated|edited|übersetzt|traduit|herausgegeben) (?:by|von|par) (.{3,60})$/i.exec(words);
    if (by && !(story.others || []).some((o) => flat(String(o)).includes(flat(by[1])))) (story.others ||= []).push(words);
    if (by || TYPED_BY.test(words) || f === t || (a && (f === a || f === 'by' + a || f === t + 'by' + a || f === t + a))) blocks.splice(i, 1);
  }
}

export function noTitleTwice(story) {
  const { blocks } = story;
  noTitleLines(story);
  // (“PERSONS OF THE DIALOGUE: Socrates, Phaedrus.”, all of it set as a heading: a list, no chapter)
  blocks.forEach((b, i) => {
    const m = b.k === 'h' && b.runs && said(b).trim().match(/^((?:τα )?προσωπα(?: του (?:διαλογου|δραματος))?|persons of the dialogue|dramatis person(?:ae|æ)|personen(?: des dialogs)?|personnages)\s*[:.]?\s+(\S.*)$/iu);
    if (m) blocks[i] = { k: 'p', cls: 'small', align: 'center', gap: true, runs: [{ t: m[1] + ': ' + m[2].replace(/^[-–—,]\s*/, ''), s: 0 }] };
  });
  const [t, s, a] = [story.title, story.subtitle || '', story.author || ''].map(flat);
  const known = (k) => !k || /^(?:by|von|par|di|de|door|af)$/.test(k) || [t, s, a, t + s, 'by' + a, t + 'by' + a, t + s + 'by' + a, 'von' + a, 'par' + a, 'di' + a].includes(k) || (k.length > 5 && t.length > 5 && (t.startsWith(k) || k.startsWith(t)) && Math.abs(k.length - t.length) < 40);
  let i = 0;
  // (“The Tragedy of Hamlet, Prince of Denmark”, and nothing under it but who wrote it: Folio's own title page says so)
  const first = blocks[0] && blocks[0].k === 'h' ? flat(said(blocks[0])) : '';
  if (first && t.length > 3 && first.includes(t) && first.length < t.length + 60 && blocks[1] && blocks[1].k === 'h' && (blocks[2] || {}).k === 'h' && known(flat(said(blocks[1])))) blocks.splice(0, 1);
  // (“Translated by Benjamin Jowett”, on a line of its own: that belongs on the title page too)
  const by = blocks.slice(0, 5).findIndex((b) => b.k === 'h' && /^(?:translated|edited|translation|illustrated|übersetzt|herausgegeben|traduit|traduction|tradotto|traducido|traduzione)\b.{3,80}$/i.test(said(b).trim()));
  if (by >= 0 && blocks.slice(0, by).every((b) => b.k === 'h') && blocks.filter((b) => b.k === 'h').length > 1) {
    const who = said(blocks[by]).trim().replace(/^\S+(?: (?:into|from|in|du|de|aus|dal|del)\b.*?)? (?:by|von|par|da|por)\s+/i, '');
    if (who.length < 60 && !story.others.some((o) => flat(o) === flat(who))) story.others.push(who);
    blocks.splice(by, 1);
  }
  while (i < blocks.length && i < 6 && blocks[i].k === 'h' && known(flat(said(blocks[i]))) && blocks.filter((b) => b.k === 'h').length > 1) blocks.splice(i, 1);
  if (blocks[0]?.k === 'h' && blocks[0].join) Object.assign(blocks[0], { join: false, open: true });
}

/** A play whose speakers stand at the head of what they say: “HAMLET.⏎Words, words, words.” */
export function talkers(story) {
  const { blocks } = story;
  if (story.han || blocks.some((b) => b.speaker)) return;
  const NAME = /^\p{Lu}[\p{Lu}\p{M} .,’'&()-]{1,40}[.:]?$/u;
  const count = new Map();
  const acts = new Map();
  const head = (b) => {
    if ((b.k !== 'p' && b.k !== 'h') || !b.runs || b.toc) return '';
    const l = lines(b);
    // (“CYRANO (à part):”)
    const act = l.length ? l[0].match(/^(.*?[^\s])\s*((?:\([^()]{1,160}\)|\[[^[\]]{1,160}\]))\s*[.:]?$/) : null;
    if (act && /\p{Ll}/u.test(act[2])) l[0] = act[1];
    acts.set(b, act && /\p{Ll}/u.test(act[2]) ? act[2] : '');
    return l.length && l[0].length < 42 && NAME.test(l[0]) && /\p{Lu}{2}/u.test(l[0]) && !/^(?:ACT|SCENE|CHAPTER|BOOK|PART|THE END|[IVXLC]+)\b\.?/.test(l[0]) && (l.length > 1 || b.cls === 'verse' || b.k === 'h' || b.align === 'center') ? l[0].replace(/[.:]$/, '') : '';
  };
  for (const b of blocks) {
    const n = head(b);
    if (n) count.set(n, (count.get(n) || 0) + 1);
  }
  const often = [...count].filter(([, n]) => n > 3);
  const total = often.reduce((n, [, m]) => n + m, 0);
  if (often.length < 2 || total < 20 || total < 0.05 * blocks.length) return;
  const mostly = blocks.filter((b) => b.cls === 'verse').length > 0.4 * blocks.length;
  story.blocks = blocks.flatMap((b) => {
    const n = head(b);
    if (!n || !count.has(n)) return [b];
    const who = { k: 'h', speaker: 1, lvl: 1, open: false, runs: [{ t: n + (acts.get(b) ? '\u0002' + acts.get(b) : ''), s: 0 }] };
    const cut = b.runs.findIndex((r) => r.br);
    const rest = cut >= 0 ? b.runs.slice(cut + 1) : [];
    if (!rest.some((r) => (r.t || '').trim())) return [who];
    // (one line of a play in verse is a verse)
    const parts = [[]];
    for (const r of rest) r.br ? parts.push([]) : parts[parts.length - 1].push(r);
    for (const p of parts) if (p[0] && p[0].t !== undefined) p[0] = { ...p[0], t: p[0].t.trimStart() };
    for (let q = parts.length; q--; ) if (parts.length > 1 && !parts[q].some((r) => r.n || r.im || (r.t || '').trim())) parts.splice(q, 1);
    if (parts.length > 1 || (mostly && said({ runs: rest }).length < 62)) return [who, ...parts.map((runs) => ({ k: 'p', cls: 'verse', in: 0, runs }))];
    return [who, { ...b, k: 'p', runs: rest }];
  });
}

/** Project Gutenberg's old “small print”, in the middle of an EPUB made from an old text. */
export function noSmallPrint(story) {
  const { blocks } = story;
  // (as it stands round their texts now, and in older books made from those)
  const at = (re, from, to) => {
    for (let i = Math.max(0, Math.floor(from)); i < Math.min(blocks.length, to); i++) if (blocks[i].runs && re.test(said(blocks[i]))) return i;
    return -1;
  };
  const end = at(/^\W*(?:End of (?:the |this )?Project Gutenberg|(?:\*\*\* ?)?END OF (?:THE|THIS) PROJECT GUTENBERG)/i, blocks.length * 0.5, blocks.length);
  if (end > 0) blocks.splice(end);
  const start = at(/^\W*START OF (?:THE|THIS) PROJECT GUTENBERG/i, 0, 60);
  if (start >= 0) blocks.splice(0, start + 1 + (blocks[start + 1] && /^(?:Produced by|This e(?:text|book) was)/i.test(said(blocks[start + 1])) ? 1 : 0));
  const a = blocks.findIndex((b) => b.runs && /Welcome To The World of Free Plain Vanilla|SMALL PRINT!? ?(?:FOR|for)|Information about Project Gutenberg|START\W+THE SMALL PRINT/i.test(said(b)));
  if (a < 0) return;
  let z = -1;
  for (let i = a; i < Math.min(blocks.length, a + 120); i++) if (blocks[i].runs && /END\W*THE SMALL PRINT|\*END\*/i.test(said(blocks[i]))) z = i;
  if (z >= 0) blocks.splice(a, z - a + 1);
  else if (a > blocks.length * 0.6) blocks.splice(a);
  while (blocks.length && blocks[blocks.length - 1].runs && /^\W*(?:End of (?:the )?Project Gutenberg|\*\*\* ?END OF)/i.test(said(blocks[blocks.length - 1]))) blocks.pop();
}
