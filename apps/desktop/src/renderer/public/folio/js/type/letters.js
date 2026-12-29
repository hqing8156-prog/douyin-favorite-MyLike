// Letters as they once were: where the long ſ stood, and what a typewriter had no key for. The letters change, never their
// number, so a place in the text stays where it is.

// what a German word is made with, and then an s: Freiheits-, Staats-, Wirtschafts-, Versicherungs-
const LINK = /(?:heit|keit|ung|schaft|tum|ion|tät|ling|[bcdfgklmnprtvwxz]|ie[bdg]|.[aeiouäöü][^aeiouäöü]*e|^(?:au|di|bi|da|de|hau|lo|mi|re|gla|gra|gro|spa|ei|häu))s$/;
/** Does a German word's part end with this s? before: the part up to it and with it; next: what follows. */
function endsPart(before, next, cut) {
  // (-schaft, -schein, -straße: another word begins)
  if (/^s(?:ch|t[aäeirouüö]|p)/.test(next) && LINK.test(before)) return true;
  if (/^s/.test(next)) return cut && /(?:^au|^hau|^lo|heit|keit|ung|schaft|tum|ion|tät|ling|[bdfgklmnrtz])s$/.test(before);
  if (/^[pkt]/.test(next)) return cut && LINK.test(before);
  return cut;
}
/** ſ for s: everywhere but at the end of a word, or, in German, of a part of one. ends(word): where it may be divided. */
export function longS(text, lang, ends = null) {
  if (!/s/.test(text)) return text;
  const de = /^de/.test(lang || '');
  return text.replace(/[\p{L}\p{M}’'\u00ad]+/gu, (w) => {
    if (!w.includes('s')) return w;
    const low = w.toLowerCase();
    const cuts = de && ends && w.length > 4 ? new Set(ends(w)) : null;
    let out = '';
    for (let i = 0; i < w.length; i++) {
      const c = w[i];
      const n = w[i + 1];
      if (c !== 's') out += c;
      else if (!n || n === '’' || n === "'" || n === '\u00ad') out += 's';
      else if (de) out += cuts && endsPart(low.slice(0, i + 1), low.slice(i + 1), cuts.has(i + 1)) ? 's' : 'ſ';
      else out += n === 'f' || n === 'b' || n === 'k' ? 's' : 'ſ';
    }
    return out;
  });
}

/** Words all in capitals, for hands and types that cannot bear them: FAUST → Faust. (Numbers in letters stay.) */
const ROMAN = /^[IVXLCDM]+$/;
const LITTLE = /^(?:OF|THE|AND|IN|TO|AN|FOR|BY|OR|ON|AT|WITH|FROM|DER|DIE|DAS|DEM|DEN|DES|UND|VON|ZU|IM|ZUM|ZUR|DE|DU|LA|LE|LES|ET|DI|DEL|E|Y)$/;
const small = (w) => (ROMAN.test(w) && w !== 'DIM' ? w : w[0] + w.slice(1).toLowerCase());
export const calmed = (t) =>
  t
    // (also the short words in a row of them: “EAT ME”)
    .replace(/(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}\p{M}’']+(?:[\s,.!-]+\p{Lu}[\p{Lu}\p{M}’']+)+(?![\p{Ll}])/gu, (row) => (/\p{Lu}{3}/u.test(row.replace(/[^\p{L}]/gu, '')) ? row.replace(/\p{Lu}[\p{Lu}\p{M}’']+/gu, (w, at) => (at && LITTLE.test(w) ? w.toLowerCase() : small(w))) : row))
    .replace(/\p{Lu}[\p{Lu}\p{M}’']{2,}(?![\p{Ll}])/gu, small);

/** »So«, as they were written by hand: „So“. */
export const lowQuotes = (t) => t.replace(/»/g, '„').replace(/«/g, '“').replace(/›/g, '‚').replace(/‹/g, '‘');

/** What a typewriter could do. */
export const typed = (t) => t.replace(/[“”„«»]/g, '"').replace(/[‘’‚‹›]/g, "'").replace(/[–—]/g, '-');

/** Before there were quotation marks (their places are kept, by a sign that is never set). On papyrus, hardly a stop. */
export function unquoted(t, kind) {
  t = t.replace(/[“”„«»‘‚"]/g, '\u2060').replace(/[–—]/g, kind === true ? '·' : '\u2060');
  if (kind === 'greek') return t.replace(/[,()[\]:]/g, '\u2060').replace(/[.;·!?…]/g, '·');
  return t.replace(/…/g, '.').replace(/’/g, "'").replace(/[[\]{}]/g, '\u2060');
}

/** A note's mark before notes had numbers: a, b … z, aa … */
export const letterNumber = (n) => {
  const abc = 'abcdefghiklmnopqrstuxyz';
  return n > abc.length ? letterNumber(Math.floor((n - 1) / abc.length)) + abc[(n - 1) % abc.length] : abc[n - 1] || 'a';
};

/** Numbers as the Greeks wrote them: αʹ, ιβʹ … (without the mark). */
export function greekNumber(n) {
  const one = ['', 'α', 'β', 'γ', 'δ', 'ε', 'ϛ', 'ζ', 'η', 'θ'];
  const ten = ['', 'ι', 'κ', 'λ', 'μ', 'ν', 'ξ', 'ο', 'π', 'ϟ'];
  const hun = ['', 'ρ', 'σ', 'τ', 'υ', 'φ', 'χ', 'ψ', 'ω', 'ϡ'];
  return (n >= 1000 ? one[Math.floor(n / 1000) % 10] : '') + hun[Math.floor(n / 100) % 10] + ten[Math.floor(n / 10) % 10] + one[n % 10];
}
