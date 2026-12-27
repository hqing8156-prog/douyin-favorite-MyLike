// The catalogue's own lists (assets/catalogue, made by tools/catalogue/build.py), and the search in them: all of it on the device.
//   in:  { id, words, lib, lang, from, many }     out: { id, total, rows: [{ lib, title, author, lang, key, more }], langs: [[code, how many]] }

const LISTS = ['standard', 'gutenberg', 'idealism', 'perseus', 'greeklibrary', 'eulogikon'];
// (of two that fit equally well: the one that is set with more care, or proofread)
const FIRST = { standard: 6, gutenberg: 4, idealism: 4, perseus: 3, eulogikon: 2, greeklibrary: 1 };
const lists = new Map();

const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f\u0591-\u05c7\u064b-\u065f\u0670ʼ’'`]/g, '').toLowerCase().replace(/ς/g, 'σ').replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe').replace(/ø/g, 'o').replace(/ł/g, 'l');

/** A list: its lines, and the same folded. */
function open(name) {
  if (!lists.has(name))
    lists.set(name, fetch(new URL(`../assets/catalogue/${name}.txt`, import.meta.url)).then(async (r) => {
      if (!r.ok) throw new Error(`${name}: ${r.status}`);
      // (a copy of Folio that has been through Windows may end its lines with \r: it isn't part of an address)
      const text = (await r.text()).replace(/\r/g, '').trimEnd();
      const flat = fold(text).split('\n');
      const lines = text.split('\n');
      if (flat.length !== lines.length) throw new Error(name);
      return { name, lines, flat };
    }).catch((e) => (lists.delete(name), Promise.reject(e))));
  return lists.get(name);
}

/** How well a line fits: 0, not at all. */
function fits(flat, words, whole) {
  let sum = 1;
  const t = flat.indexOf('\t');
  const a = flat.indexOf('\t', t + 1);
  const l = flat.indexOf('\t', a + 1);
  const k = flat.indexOf('\t', l + 1); // (where it lies: not searched)
  for (const w of words) {
    let best = 0;
    for (let i = flat.indexOf(w); i >= 0; i = flat.indexOf(w, i + 1)) {
      if (i > a && (k < 0 || i < k)) continue;
      const starts = !i || !/[\p{L}\p{N}]/u.test(flat[i - 1]);
      const ends = !/[\p{L}\p{N}]/u.test(flat[i + w.length] || ' ');
      const s = (starts ? (ends ? 12 : 7) : 2) * (i < t ? 1.2 : i < a ? 1.1 : 0.5);
      if (s > best) best = s;
      if (best > 14) break;
    }
    if (!best) return 0;
    sum += best;
  }
  const title = flat.slice(0, t);
  if (title === whole) sum += 40;
  else if (title.startsWith(whole)) sum += 16;
  return sum - Math.min(8, title.length / 25);
}

self.onmessage = async ({ data: { id, words, lib, lang, from = 0, many = 60, mine = [] } }) => {
  const want = fold(words).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const whole = want.join(' ');
  const names = lib ? [lib] : LISTS;
  const got = await Promise.allSettled(names.map(open));
  const hits = [];
  const langs = new Map();
  for (const g of got) {
    if (g.status !== 'fulfilled') continue;
    const { name, lines, flat } = g.value;
    for (let i = 0; i < lines.length; i++) {
      const s = want.length ? fits(flat[i], want, whole) : lib ? 1 : 0;
      if (!s) continue;
      const code = lines[i].split('\t', 3)[2];
      langs.set(code, (langs.get(code) || 0) + 1);
      if (lang && code !== lang) continue;
      hits.push([want.length ? s + FIRST[name] / 4 + (mine.includes(code) ? 3 : 0) : -i, name, lines, i]);
    }
  }
  hits.sort((a, b) => b[0] - a[0]);
  const row = ([, name, lines, i]) => {
    const [title, author, l, key, more] = lines[i].split('\t');
    return { lib: name, title, author, lang: l, key, more: more || '' };
  };
  // (all of them: the best of each)
  const groups = lib ? null : [...new Set(hits.map((h) => h[1]))].map((name) => {
    const its = hits.filter((h) => h[1] === name);
    return { lib: name, total: its.length, rows: its.slice(0, many).map(row) };
  });
  self.postMessage({
    id,
    total: hits.length,
    lost: got.every((g) => g.status !== 'fulfilled'),
    langs: [...langs].sort((a, b) => b[1] - a[1]),
    ...(groups ? { groups } : { rows: hits.slice(from, from + many).map(row) }),
  });
};
