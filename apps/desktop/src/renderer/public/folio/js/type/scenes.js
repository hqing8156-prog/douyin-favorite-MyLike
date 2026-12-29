// A Greek play whose lines were lost: run together into speeches, numbered only here and there or not at all, without names.
// assets/type/scenes.txt (tools/type/scenes.py) knows of each play how many letters every line has, its number, and who begins
// to speak in it. Two editions differ by a word here and there, but hardly in that: so the pieces of the text are laid along
// the play, each to as many of its lines as it is long, in the way that fits best on the whole.

import { castOf } from './casts.js';

const flat = (s) => s.normalize('NFD').replace(/[\p{M}\s.’'ʹ]+/gu, '').toLowerCase().replace(/ς/g, 'σ');

let known = null;
export const setScenes = (text) => (known = text.replace(/\r/g, '').split('\n')); // (\r: as in catalogue-worker.js)
export const haveScenes = () => !!known;

const cache = new Map();
/** The pieces of the lines of a play: [{ no, len, on (goes on in the same line), who (a name, where one begins to speak) }] */
function scene(k) {
  if (cache.has(k)) return cache.get(k);
  const [people, s] = known[k].split('\t');
  const names = people.split('|');
  const out = [];
  let no = 0;
  let on = false;
  let who = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") on = true;
    else if (c === '!') who = names[s.charCodeAt(++i) - 48];
    else if (c === '#') {
      const e = s.indexOf(';', i);
      no = +s.slice(i + 1, e) - 1;
      i = e;
    } else {
      if (!on) no++;
      out.push({ no, len: s.charCodeAt(i) - 48, on, who });
      on = false;
      who = '';
    }
  }
  cache.set(k, out);
  return out;
}

const lettersOf = (s) => (s.normalize('NFD').match(/\p{L}/gu) || []).length;

/** A text cut into pieces of so many letters each, between its words; null if there aren't words enough. */
function cutUp(t, lens) {
  const words = t.match(/\S+\s*/g) || [];
  if (words.length < lens.length) return null;
  const own = words.map(lettersOf);
  const all = own.reduce((a, b) => a + b, 0);
  const scale = all / (lens.reduce((a, b) => a + b, 0) || 1);
  const out = [];
  let w = 0;
  let sum = 0;
  let want = 0;
  for (let k = 0; k < lens.length; k++) {
    want += lens[k] * scale;
    const from = w;
    while (w < words.length - (lens.length - 1 - k) && (w === from || k === lens.length - 1 || Math.abs(sum + own[w] - want) <= Math.abs(sum - want) + (/[,.;·:!]\s*$/.test(words[w - 1]) ? -1.2 : 0))) sum += own[w++];
    out.push(words.slice(from, w).join('').trim());
  }
  return w === words.length && out.every(Boolean) ? out : null;
}

/**
 * The cheapest way to lay pieces of text (their letters: len) along the lines of the play (segs): [[i0, i1, j0, j1] …], the
 * text's pieces i0…i1 being the play's j0…j1 (one of the two may be nothing); null if they don't fit. by(i, j): what it costs
 * that piece i begins with line j, if more is known of them than how long they are.
 */
function along(len, segs, by = null) {
  const N = len.length;
  const J = segs.length;
  const at = Array.from({ length: N + 1 }, () => new Map());
  at[0].set(0, [0, -1, -1]);
  const put = (i, j, c, a, b) => {
    const had = at[i].get(j);
    if (!had || had[0] > c) at[i].set(j, [c, a, b]);
  };
  for (let i = 0; i <= N; i++) {
    let best = Infinity;
    for (const [c] of at[i].values()) best = Math.min(best, c);
    // (Map keeps the order in which they came; what is added here lies further on)
    for (let q = Math.min(...at[i].keys()); q <= J; q++) {
      const own = at[i].get(q);
      if (!own || own[0] > best + 300) continue;
      const [c] = own;
      const j = q;
      // a line of the play that isn't in the text; something in the text that isn't in the play
      if (j < J) put(i, j + 1, c + 3 + segs[j].len * 0.4, i, j);
      if (i === N) continue;
      put(i + 1, j, c + 3 + len[i] * 0.5, i, j);
      if (j >= J) continue;
      const pay = by ? by(i, j) : 0;
      let sum = 0;
      let turns = 0;
      for (let k = 0; k < 90 && j + k < J; k++) {
        if (k && segs[j + k].who) turns++;
        sum += segs[j + k].len;
        if (sum > len[i] * 1.3 + 12) break;
        const d = Math.abs(sum - len[i]);
        if (d < 5 + 0.22 * len[i]) put(i + 1, j + k + 1, c + pay + d / Math.sqrt(k + 1) + (k ? 0.6 : 0) + (turns ? 7 : 0), i, j);
      }
      // one line of the play in several of the text's
      let own2 = len[i];
      for (let m = 1; m < 4 && i + m < N; m++) {
        own2 += len[i + m];
        if (own2 > segs[j].len * 1.3 + 8) break;
        put(i + m + 1, j + 1, c + pay + Math.abs(own2 - segs[j].len) + 1.5 * m, i, j);
      }
    }
  }
  const end = at[N].get(J);
  if (!end || end[0] > 6 + 0.2 * len.reduce((a, b) => a + b, 0)) return null;
  const way = [];
  for (let i = N, j = J; i > 0 || j > 0; ) {
    const [, a, b] = at[i].get(j);
    way.push([a, i, b, j]);
    [i, j] = [a, b];
  }
  return way.reverse();
}

/**
 * raw (plays.js: settle): the same with its lines as they are in the play. What the text says of its numbers stands; only
 * between two of them, where there are fewer lines than there should be, are they cut apart. Of a text without names it is
 * said who speaks; “Πο.”, which may be two people, is the one who speaks there.
 */
export function restore(raw, story) {
  if (!known || story.lang !== 'grc') return raw;
  const cast = castOf(story);
  if (!cast || !known[cast.key]) return raw;
  const items = raw.map((r, i) => ({ r, i })).filter(({ r }) => (r.t !== undefined || r.runs) && !r.stage && !r.prose);
  if (items.length < 40) return raw;
  const said = (r) => (r.t !== undefined ? r.t : r.runs.map((x) => x.t || '').join(''));
  const segs = scene(cast.key);
  const from = (n) => {
    // (the first line of the play with this number, or the next)
    let a = 0;
    let b = segs.length;
    while (a < b) {
      const m = (a + b) >> 1;
      if (segs[m].no < n) a = m + 1;
      else b = m;
    }
    return a;
  };
  const len = items.map(({ r }) => lettersOf(said(r)));
  const spoken = raw.filter((r) => r.who || r.enter).length > 12;
  const now = new Map(); // place in raw → what stands there now
  const place = new Map(items.map(({ i }, k) => [i, k]));

  // from one certain number to the next higher one
  const marks = [];
  items.forEach(({ r }, i) => r.sure && !r.half && (!marks.length || r.sure > marks[marks.length - 1].n) && marks.push({ i, n: r.sure }));
  if (marks.length && marks[0].i > 0 && marks[0].n > 1) marks.unshift({ i: 0, n: 1 });
  if (!marks.length) marks.push({ i: 0, n: 1 });
  // (numbers that say only about where a speech stands: all of it at once, by its speeches)
  let by = null;
  if (items.some(({ r }) => r.about)) {
    marks.splice(0, marks.length, { i: 0, n: 1 });
    const own = items.map(({ r }) => flat(r.who || '').slice(0, 2));
    let who = '';
    raw.forEach((r, i) => {
      if (r.enter) who = r.enter;
      const at = r.enter ? -1 : place.get(i) ?? -1;
      if (at >= 0 && who) own[at] = flat(who).slice(0, 2);
      if (at >= 0) who = '';
    });
    const his = segs.map((s) => flat(s.who || '').slice(0, 2));
    by = (i, j) => {
      const { about } = items[i].r;
      const d = about ? segs[j].no - about : 0;
      return (d < 0 ? Math.min(150, -4 * d) : d > 3 ? Math.min(150, 4 * (d - 3)) : 0.3 * d) + (own[i] ? (his[j] ? (his[j] === own[i] ? 0 : 5) : 7) : his[j] ? 5 : 0);
    };
  }
  marks.forEach(({ i: a, n }, k) => {
    const next = marks[k + 1];
    const b = next ? next.i : items.length;
    const mine = items.slice(a, b);
    const lines = mine.filter(({ r }) => !r.half).length;
    const should = next ? next.n - n : 0;
    if (next && lines >= should && spoken) return;
    const part = segs.slice(from(n), next ? from(next.n) : segs.length);
    if (!part.length || part[0].no > n + 2) return;
    // (at the end: only if something is run together there)
    if (!next && !by && spoken && !len.slice(a, b).some((x) => x > 62)) return;
    const way = along(len.slice(a, b), part, by);
    if (!way) return;
    for (const [i0, i1, j0, j1] of way) {
      if (i1 === i0 || j1 === j0) continue;
      const s0 = part[j0];
      const { r, i } = mine[i0];
      const name = (s) => (!spoken && s.who ? { who: s.who } : {});
      // (shorter lines than in the play: the first has its number)
      if (i1 - i0 > 1) {
        for (let q = i0; q < i1; q++) now.set(mine[q].i, [{ ...mine[q].r, sure: q === i0 && !s0.on ? s0.no : 0, half: q === i0 ? s0.on || mine[q].r.half : mine[q].r.half }]);
        continue;
      }
      const bits = part.slice(j0, j1);
      const cut = bits.length > 1 && r.t !== undefined ? cutUp(r.t, bits.map((s) => s.len)) : null;
      const on = r.half || s0.on;
      if (!cut) {
        now.set(i, [{ ...r, sure: on ? 0 : s0.no, half: on, ...(r.who ? {} : name(s0)) }]);
        continue;
      }
      now.set(i, cut.map((t, q) => ({ ...r, t, sure: (q ? bits[q].on : on) ? 0 : bits[q].no, half: q ? bits[q].on : on, ...(q ? { who: undefined, brief: '', strophe: '', gap: false } : {}), ...((q || !r.who) && name(bits[q])) })));
    }
  });
  const out = raw.flatMap((r, i) => now.get(i) || [r]);
  // (the song it begins with has nobody's name over it)
  const at = out.findIndex((r) => (r.t !== undefined || r.runs) && !r.stage && !r.prose);
  if (spoken && at >= 0 && !out[at].who && (out[at].sure || 1) < 3 && segs[0].who && !out.slice(0, at).some((r) => r.enter)) out[at] = { ...out[at], who: segs[0].who };

  // “Πο.” is Πολυξένη here and Πολυμήστωρ there
  const names = cast.names.map((x) => flat(x.n));
  const two = new Map();
  const several = (b) => {
    if (!two.has(b)) two.set(b, names.filter((n) => n.startsWith(flat(b))).length > 1);
    return two.get(b);
  };
  let no = 0;
  return out.map((r) => {
    if (r.sure) no = r.sure;
    else if (r.t !== undefined && !r.half && !r.stage) no++;
    if (!r.brief || !several(r.brief) || !no) return r;
    let hit = null;
    for (let j = from(no - 2); j < segs.length && segs[j].no <= no + 2; j++) {
      const s = segs[j];
      if (s.who && flat(s.who).startsWith(flat(r.brief)) && (!hit || Math.abs(s.no - no) < Math.abs(hit.no - no))) hit = s;
    }
    return hit ? { ...r, who: hit.who } : r;
  });
}
