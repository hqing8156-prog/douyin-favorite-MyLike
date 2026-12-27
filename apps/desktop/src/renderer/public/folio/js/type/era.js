// How old a text is, told by the text itself (what a file says is mostly when the file was made): the last years it speaks of, and words it
// spells as nobody has since. 'early' (before about 1820), 'old' (until about 1930), 'new', or '' if nothing tells.
const EARLY = {
  en: /\b(?:thou|thee|hath|doth|[’']tis|publick|musick|chuse|cloaths|compleat|shew(?:n|ed)?|untill)\b/g,
  de: /\b(?:seyn|sey|bey|seye?n|frey\p{Ll}*|zwey|itzt|dieß|seynd|vnd)\b/gu,
  fr: /\b(?:avoit|avoient|(?<!\p{L})étoit|(?<!\p{L})étoient|faisoit|pouvoit|seroit|auroit|disoit|vouloit|enfans|sçavoir|tems|foible)\b/gu,
};
const OLD = {
  en: /\b(?:to-day|to-morrow|to-night|connexion|waggons?|gaol|any one|every one|some one|upon)\b/g,
  de: /(?<!\p{L})(?:Thal\p{Ll}*|Theil\p{Ll}*|Thür\p{Ll}*|Thier\p{Ll}*|Thor\p{Ll}{0,2}|thun|thut|thaten?|Muth\p{Ll}*|Noth\p{Ll}*|roth\p{Ll}*|Werth\p{Ll}*|werth|giebt|todt\p{Ll}*|Capitel|\p{Lu}\p{Ll}+niß)(?!\p{L})/gu,
  fr: /(?<!\p{L})(?:poëtes?|poëmes?|très-\p{Ll}+|long-temps|siéges?|colléges?|piéges?|complétement|grand[’']\p{Ll}+)(?!\p{L})/gu,
  es: /(?<=\s)[áóé](?=\s)|(?<!\p{L})(?:fué|dió|vió)(?!\p{L})/gu,
  it: /(?<!\p{L})(?:perchè|chè|poichè|nè|benchè)(?!\p{L})/gu,
  pt: /(?<!\p{L})(?:elles?|ellas?|aquell[ea]s?|naquell[ea]|hontem|sahir|mez|philosoph\p{Ll}+|assumpto|commigo)(?!\p{L})/gu,
  nl: /(?<!\p{L})(?:zoo|mensch\p{Ll}*|loopen|groote|hooge|eene|geene|zoodat)(?!\p{L})/gu,
  sv: /(?<!\p{L})(?:hvad|hvar|hvilk\p{Ll}+|öfver|hafva|af|skrifva|blifva)(?!\p{L})/gu,
  da: /(?<!\p{L})(?:paa|saa|maa|gaa|naar|ogsaa|Haand\p{Ll}*)(?!\p{L})/gu,
  ru: /[ѣі]/g,
};
OLD.nb = OLD.no = OLD.nn = OLD.da;
// (how often in ten thousand words it must be so: “upon” is not gone altogether)
const ENOUGH = { en: 14, de: 8, fr: 3, es: 25, it: 12, pt: 20, nl: 25, sv: 40, da: 40, nb: 40, no: 40, nn: 40, ru: 100 };

export function eraOf(story) {
  if (story.era !== undefined) return story.era;
  return (story.era = tell(story));
}

function tell(story) {
  if (!story.blocks || story.han || /^(?:he|yi|ar|fa|ur|ko|ja|zh)\b/.test(story.lang || '')) return '';
  const said = (x) => (x.runs || []).map((r) => r.t || '').join('');
  const years = [];
  const note = (t) => {
    for (const m of t.matchAll(/(?<![\d.,:/-])(1[5-9]\d\d|20[0-2]\d)(?![\d%]|[.,]\d)/g)) years.push(+m[1]);
  };
  const all = story.blocks.filter((b) => b.k === 'p' || b.k === 'h');
  for (const b of all) note(said(b));
  for (const ps of story.notes.values()) for (const p of ps) note(said(p));
  // (a few hundred pieces from all over it say how it is spelt)
  const step = Math.max(1, Math.floor(all.length / 1500));
  let text = '';
  for (let i = 0; i < all.length && text.length < 600000; i += step) text += ' ' + said(all[i]);
  const words = text.length / 6 + 1;
  const lang = (story.lang || '').slice(0, 2);
  const often = (re) => (re ? ((text.match(re) || []).length * 10000) / words : 0);
  years.sort((a, b) => a - b);
  // (one or two may be the editor's, or no years at all)
  const last = years.length >= 6 ? years[years.length - 1 - Math.max(1, Math.floor(years.length * 0.03))] : 0;
  // (in a book from Project Gutenberg, 1950 is more likely a number of feet: only if there are many)
  if (last >= 1940 && (!story.gutenberg || years.filter((y) => y >= 1940).length > 0.12 * years.length)) return 'new';
  const own = story.year >= 1450 && story.year < 1935 ? story.year : 0;
  if (words > 300 && often(EARLY[lang]) > 9 && !(own >= 1830) && last < 1830) return 'early';
  if (own) return own < 1820 ? 'early' : 'old';
  if (last) return last < 1820 && last > 1600 && story.gutenberg ? 'early' : last < 1935 || story.gutenberg ? 'old' : 'new';
  if (words > 300 && often(OLD[lang]) > ENOUGH[lang]) return 'old';
  // (nearly all of Project Gutenberg's are from before 1930)
  return story.gutenberg ? 'old' : '';
}
