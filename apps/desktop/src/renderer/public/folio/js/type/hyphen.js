// Where a word may be broken at the end of a line: Liang's way, with the patterns TeX uses (assets/type/hyph-*.txt; their
// makers and licences stand in LICENSES.txt there).

const sets = new Map();

export class Hyphens {
  constructor(text, left, right) {
    this.map = new Map();
    this.most = 0;
    this.left = left;
    this.right = right;
    this.known = new Map();
    for (const p of text.split(/\s+/)) {
      if (!p) continue;
      const letters = p.replace(/\d/g, '');
      const v = new Uint8Array(letters.length + 1);
      let at = 0;
      for (const c of p) {
        if (c >= '0' && c <= '9') v[at] = +c;
        else at++;
      }
      this.map.set(letters, v);
      this.most = Math.max(this.most, letters.length);
    }
  }

  /** The places a word may be broken at (a letter count each). */
  points(word) {
    if (word.length < this.left + this.right) return NONE;
    let out = this.known.get(word);
    if (out) return out;
    const w = '.' + word.toLowerCase().replace(/’/g, "'").replace(/ſ/g, 's') + '.';
    const v = new Uint8Array(w.length + 1);
    for (let i = 0; i < w.length; i++)
      for (let n = 1; n <= this.most && i + n <= w.length; n++) {
        const p = this.map.get(w.slice(i, i + n));
        if (p) for (let k = 0; k <= n; k++) if (p[k] > v[i + k]) v[i + k] = p[k];
      }
    out = [];
    for (let i = this.left; i <= word.length - this.right; i++) if (v[i + 1] & 1) out.push(i);
    if (this.known.size > 40000) this.known.clear();
    this.known.set(word, out);
    return out;
  }
}
const NONE = [];

// how much of a word must stand on either side
const LEAST = { en: [2, 3], 'en-gb': [2, 3], de: [2, 2], 'de-1901': [2, 2], la: [2, 2], fr: [2, 3], it: [2, 2], grc: [2, 2], el: [2, 2], es: [2, 2], pt: [2, 3], nl: [2, 2], pl: [2, 2], sv: [2, 2], da: [2, 2], nb: [2, 2] };
const SAME = { no: 'nb', nn: 'nb' }; // (one table for both kinds of Norwegian)

/** The patterns for a language ('en', 'de', 'grc' …), or null. `read(name)` gives the file's text. */
export function hyphensFor(lang, read) {
  // (“pt-BR” as “pt”)
  if (!LEAST[lang]) lang = [lang, String(lang).split('-')[0]].map((l) => SAME[l] || l).find((l) => LEAST[l]);
  if (!LEAST[lang]) return Promise.resolve(null);
  if (!sets.has(lang)) sets.set(lang, read(lang).then((t) => new Hyphens(t, ...LEAST[lang])).catch(() => (sets.delete(lang), null)));
  return sets.get(lang);
}
