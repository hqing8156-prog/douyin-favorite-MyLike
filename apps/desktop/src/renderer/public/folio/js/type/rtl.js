// Hebrew and Arabic among other words: read from right to left, Arabic letters joined. What a reader finds under the print is
// the text as it was written.

export const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;
const MARK = /[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed]/;
const TURNED = { '(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '«': '»', '»': '«', '<': '>', '>': '<' };
// each Arabic letter: where its forms begin (alone, last, first, middle), and how many it has
const FORMS = new Map([[0x621, 0xfe80, 1], [0x622, 0xfe81, 2], [0x623, 0xfe83, 2], [0x624, 0xfe85, 2], [0x625, 0xfe87, 2], [0x626, 0xfe89, 4], [0x627, 0xfe8d, 2], [0x628, 0xfe8f, 4], [0x629, 0xfe93, 2], [0x62a, 0xfe95, 4], [0x62b, 0xfe99, 4], [0x62c, 0xfe9d, 4], [0x62d, 0xfea1, 4], [0x62e, 0xfea5, 4], [0x62f, 0xfea9, 2], [0x630, 0xfeab, 2], [0x631, 0xfead, 2], [0x632, 0xfeaf, 2], [0x633, 0xfeb1, 4], [0x634, 0xfeb5, 4], [0x635, 0xfeb9, 4], [0x636, 0xfebd, 4], [0x637, 0xfec1, 4], [0x638, 0xfec5, 4], [0x639, 0xfec9, 4], [0x63a, 0xfecd, 4], [0x641, 0xfed1, 4], [0x642, 0xfed5, 4], [0x643, 0xfed9, 4], [0x644, 0xfedd, 4], [0x645, 0xfee1, 4], [0x646, 0xfee5, 4], [0x647, 0xfee9, 4], [0x648, 0xfeed, 2], [0x649, 0xfeef, 2], [0x64a, 0xfef1, 4], [0x67e, 0xfb56, 4], [0x686, 0xfb7a, 4], [0x698, 0xfb8a, 2], [0x6a9, 0xfb8e, 4], [0x6af, 0xfb92, 4], [0x6cc, 0xfbfc, 4], [0x679, 0xfb66, 4], [0x688, 0xfb88, 2], [0x691, 0xfb8c, 2], [0x6ba, 0xfb9e, 2], [0x6be, 0xfbaa, 4], [0x6c0, 0xfba4, 2], [0x6c1, 0xfba6, 4], [0x6d2, 0xfbae, 2], [0x6d3, 0xfbb0, 2], [0x67a, 0xfb5e, 4], [0x67f, 0xfb62, 4], [0x6a4, 0xfb6a, 4], [0x6ad, 0xfbd3, 4], [0x6cb, 0xfbde, 2], [0x6d0, 0xfbe4, 4]].map(([c, at, n]) => [c, [at, n]]));
const LAM = new Map([[0x622, 0xfef5], [0x623, 0xfef7], [0x625, 0xfef9], [0x627, 0xfefb]]);

const JOINT = '\u0640'; // (the stroke that draws a word out: it joins on either side)
/** A piece of text as it is seen: [{ c: the sign, says: what it stands for, marks: its vowel signs }] from left to right. */
export function seen(text) {
  // letters with their points
  const units = [];
  for (const c of text) {
    const last = units[units.length - 1];
    if (MARK.test(c) && last) (last.says += c), (last.marks ||= []).push(c);
    // (a sign that is not seen, only keeps two letters apart, as in Persian “می‌خواهم”)
    else if (c === '\u200c') last && ((last.apart = true), (last.says += c));
    else if (/[\u200d-\u200f\u202a-\u202e\u2066-\u2069]/.test(c)) last && (last.says += c);
    else units.push({ c, says: c });
  }
  // Arabic: its shape depends on the letters beside it
  const joins = (u) => u && !u.apart && (u.c === JOINT || (FORMS.has(u.says.codePointAt(0)) && FORMS.get(u.says.codePointAt(0))[1] === 4));
  const joined = (u) => u && (u.c === JOINT || (FORMS.has(u.says.codePointAt(0)) && FORMS.get(u.says.codePointAt(0))[1] > 1));
  const out = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const cp = u.says.codePointAt(0);
    const f = FORMS.get(cp);
    if (!f) {
      out.push({ c: TURNED[u.c] || u.c, says: u.says, marks: u.marks });
      continue;
    }
    const before = joins(units[i - 1]);
    const nx = units[i + 1];
    if (cp === 0x644 && nx && LAM.has(nx.says.codePointAt(0))) {
      out.push({ c: String.fromCodePoint(LAM.get(nx.says.codePointAt(0)) + (before ? 1 : 0)), says: u.says + nx.says, marks: [...(u.marks || []), ...(nx.marks || [])] });
      i++;
      continue;
    }
    const after = f[1] === 4 && !u.apart && joined(nx);
    const k = before && after ? 3 : after ? 2 : before && f[1] > 1 ? 1 : 0;
    out.push({ c: String.fromCodePoint(f[0] + k), says: u.says, marks: u.marks });
  }
  // from the right; numbers and Latin words in it keep their own way
  const turned = [];
  for (let i = out.length - 1; i >= 0; ) {
    // (figures too, the Arabic ones as well)
    if (/[\p{Script=Latin}\p{Nd}]/u.test(out[i].c)) {
      let a = i;
      while (a > 0 && /[\p{Script=Latin}\p{Nd}.,:/٫٬-]/u.test(out[a - 1].c)) a--;
      turned.push(...out.slice(a, i + 1).map((u) => ({ ...u, c: u.says })));
      i = a - 1;
    } else turned.push(out[i--]);
  }
  return turned;
}

const LATIN = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]/u;
export const OURS = /[\p{Script=Hebrew}\p{Script=Arabic}]/u;
/** Is this written from the left, though the book is read from the right? Figures and points go with what is around them. */
export const goesRight = (t) => !OURS.test(t) && LATIN.test(t);

const OPEN = '([{«“„‘';
const SHUT = ')]}»”“’';
/**
 * The words of a line in a book read from the right, as they follow each other from there. Words in Latin letters among them
 * keep their own way, also several in a row: those are turned round. says(part): its word ('' for a space or a picture);
 * shape(part, way): it is made anew, as it looks among Latin ones ('l'); cut(part, at): two of one. What stands before and
 * after the Latin words, a stop or a bracket that doesn't belong to them, stays outside.
 */
export function leftward(parts, says, shape, cut) {
  const alone = !parts.some((p) => OURS.test(says(p))); // (a line with nothing else in it, a title page's perhaps)
  for (let q = 0; q < parts.length; q++) {
    if (!goesRight(says(parts[q])) && !(alone && says(parts[q]))) continue;
    let e = q;
    for (let z = q + 1; z < parts.length && !OURS.test(says(parts[z])); z++) if (goesRight(says(parts[z])) || (alone && says(parts[z]))) e = z;
    if (!alone) {
      const all = parts.slice(q, e + 1).map(says).join(' ');
      const has = (c, of, by) => all.includes(by[of.indexOf(c)]);
      let t = says(parts[e]);
      let n = t.length;
      while (n > 1 && (/[.,;:!?…\u060c\u061b\u061f]/.test(t[n - 1]) || (SHUT.includes(t[n - 1]) && !has(t[n - 1], SHUT, OPEN)))) n--;
      if (n < t.length) parts.splice(e, 1, ...cut(parts[e], n));
      t = says(parts[q]);
      n = 0;
      while (n < t.length - 1 && OPEN.includes(t[n]) && !has(t[n], OPEN, SHUT)) n++;
      if (n) {
        parts.splice(q, 1, ...cut(parts[q], n));
        q++;
        e++;
      }
    }
    for (let z = q; z <= e; z++) if (says(parts[z])) shape(parts[z], 'l');
    parts.splice(q, e - q + 1, ...parts.slice(q, e + 1).reverse());
    q = e;
  }
  return parts;
}
