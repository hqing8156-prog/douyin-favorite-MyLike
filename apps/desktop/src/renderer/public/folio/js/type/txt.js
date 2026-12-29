// A plain text as a book. Whoever typed it left lines cut at seventy letters, underscores for italics, two hyphens for a
// dash, chapters marked by nothing but a few empty lines; or it is what a machine read off a scan, with the old pages' heads and
// numbers in it. This finds out what each piece was meant to be, and hands the compositor a story: { title, author, lang,
// blocks, notes, images … } (see epub.js for the same from an EPUB, md.js from Markdown).
//
// What it goes by, above all: would the next line's first word still have fitted on this one? In prose it never would, the
// line was full; where it would, the line was ended on purpose: verse, a list, an address.

import { I, B, SC, SUP, LNUM, WIDE } from './faces.js';
import { closeUp, gatherNotes, noEnd, noSmallPrint, noTitleLines, oldPages, slanted, underscored } from './gather.js';
import { isMarkdown, readMd } from './md.js';
import { SPEAKS, asPlay, capitals, fromRows, markSpeakers } from './plays.js';
import { counted, fromReferences, isNotes } from './prose.js';
export { decodeText, noText } from './letterset.js';

const WORDS = {
  en: 'the and of that was with his for not which they have from',
  de: 'und der die das nicht ist ich sich mit den ein auch dem war',
  fr: 'les des une est que qui dans pas pour vous elle avec sur',
  it: 'che di non una per con sono della più gli come era',
  es: 'que los las una por con para del como más pero había',
  la: 'et in est non ut cum quod ad qui sed quae esse atque enim',
  nl: 'het een van niet dat ik zijn met voor ook aan maar wordt',
  sv: 'och att det som är icke inte på med för var jag av',
  da: 'og at det som er ikke på med for var jeg af til',
  no: 'og at det som er ikke på med for var jeg av til',
  fi: 'ja on ei että hän oli se kuin niin mutta myös sen minä joka ovat',
  pt: 'que não uma com para os as do da em por mais seu',
  pl: 'w nie się że jest jak ale co był przez jego tylko',
  cs: 'že jsem jako který ale aby když jeho jest není byl bylo',
  hu: 'az és hogy nem egy volt meg mint már még csak vagy',
  ca: 'amb els és són aquest una per com més també seva quan',
  ro: 'și în nu că din mai este care pentru sunt',
  eo: 'kaj estas mi li ke al kun sed oni estis tiu',
};
/** What a library calls them. */
export const NAMES = { english: 'en', german: 'de', french: 'fr', italian: 'it', spanish: 'es', latin: 'la', dutch: 'nl', swedish: 'sv', danish: 'da', norwegian: 'no', finnish: 'fi', portuguese: 'pt', polish: 'pl', czech: 'cs', hungarian: 'hu', catalan: 'ca', romanian: 'ro', esperanto: 'eo', russian: 'ru', japanese: 'ja' };
/** The language a file says it is in, if the text agrees that it could be: “Finnish” → fi. */
export function declared(name, guess) {
  const l = NAMES[String(name || '').trim().toLowerCase().split(/[ ,(]/)[0]];
  const own = guess.split('-')[0];
  if (!l || l === own || /^(?:zh|grc|el|ja|ru)/.test(guess)) return guess;
  // (a wrong label is commoner than a wrong guess, but for neighbours; and for what nobody guesses)
  const near = [['da', 'no', 'sv'], ['es', 'pt', 'ca', 'it'], ['de', 'nl'], ['pl', 'cs']];
  return near.some((g) => g.includes(l) && g.includes(own)) || !/^(?:en|de|fr|it|es|la)$/.test(l) ? l : guess;
}
/** { lang, greek (share of its letters) } */
export function tongue(text) {
  const s = text.length > 60000 ? text.slice(0, 20000) + text.slice(text.length >> 1, (text.length >> 1) + 20000) : text;
  const letters = (s.match(/\p{L}/gu) || []).length || 1;
  const greek = (s.match(/[\u0370-\u03ff\u1f00-\u1fff]/g) || []).length / letters;
  const han = (s.match(/[\u4e00-\u9fff]/g) || []).length / letters;
  if ((s.match(/[\u3040-\u30ff]/g) || []).length / letters > 0.15) return { lang: 'ja', greek, han: 0 };
  if (han > 0.3) return { lang: 'zh', greek: 0, han };
  if (greek > 0.5) return { lang: /[\u1f00-\u1fff]/.test(s) ? 'grc' : 'el', greek };
  if ((s.match(/[\uac00-\ud7a3]/g) || []).length / letters > 0.4) return { lang: 'ko', greek };
  const count = new Map();
  for (const w of s.toLowerCase().match(/\p{L}+/gu) || []) count.set(w, (count.get(w) || 0) + 1);
  const cyr = (s.match(/[\u0400-\u04ff]/g) || []).length / letters;
  if (cyr > 0.5) return { lang: 'ru', greek };
  const often = (ws) => ws.split(' ').reduce((n, w) => n + (count.get(w) || 0), 0);
  // (Yiddish is written in Hebrew letters, Persian and Urdu in Arabic ones and a few of their own)
  if ((s.match(/[\u0590-\u05ff]/g) || []).length / letters > 0.5) return { lang: often('און די איז דער האָט האט מיט פֿון פון זיך ניט נישט') > 2 * often('את של על לא אל כי אשר הוא') ? 'yi' : 'he', greek };
  if ((s.match(/[\u0600-\u06ff]/g) || []).length / letters > 0.5) {
    const own = (re) => (s.match(re) || []).length / letters;
    return { lang: own(/[ٹڈڑںےہھ]/g) > 0.02 ? 'ur' : own(/[پچژگک\u06cc]/g) > 0.02 || often('است که این از را با به می') > 2 * often('في من على أن إلى ما لا') ? 'fa' : 'ar', greek };
  }
  let best = 'en';
  let most = 0;
  for (const [l, ws] of Object.entries(WORDS)) {
    const list = ws.split(' ');
    const n = list.reduce((a, w) => a + (count.get(w) || 0), 0) / list.length;
    if (n > most) {
      most = n;
      best = l;
    }
  }
  // German as it was spelt before 1901
  if (best === 'de' && ((s.match(/\b(?:Th(?:eil|ür|al|at|ier|or)|thun|muß|daß|seyn?|gieb)/g) || []).length > 3)) best = 'de-1901';
  return { lang: best, greek, none: !most };
}

/** Straight quotes round, hyphens for dashes long, three points one sign. */
export function tidy(s, lang = 'en') {
  if (lang === 'zh') return s.replace(/[ \t]+/g, ' ').replace(/(?<=[\u3000-\u9fff\uff00-\uffef]) (?=[\u3000-\u9fff\uff00-\uffef])/g, '').replace(/\.{3,}|。{3,}/g, '……').replace(/"([^"\n]{0,400})"/g, '“$1”').replace(/`\s*([^`'\n]{1,120}?)\s*'/g, '‘$1’');
  const de = /^de/.test(lang);
  let t = s
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/(^|[^-])----(?!-)/g, '$1——')
    .replace(/\s*(?<!-)--(?!-)\s*/g, (m) => (de ? ' – ' : /^\s.*\s$/.test(m) ? ' — ' : '—'))
    .replace(/(?<=\p{L}\S*) - (?=\S*\p{L})/gu, de ? ' – ' : ' — ')
    .replace(/(?<![\d-])(\d{1,4})-(?=\d{1,4}(?![\d-]))/g, '$1–')
    .replace(/\. \. \.( \.)?/g, '…')
    .replace(/(?<!\.)\.\.\.\.?(?!\.)/g, '…');
  if (!/^fr/.test(lang)) t = t.replace(/(?<=[\p{L}\p{N}"'”“’)]) +(?=[,;:.!?](?:\s|$))/gu, '');
  return /["'`]/.test(t) ? quoted(t, lang) : t;
}

const STARTS = /[\s([{—–„“‘‚«»_*/\u2014-]/;
/** " and ' as a printer has them. Where nothing tells which way one faces, it closes what is open. */
export const quoted = (t, lang = 'en') => quotedSigns(t.replace(/``/g, '"').replace(/''/g, '"'), lang).join('');
/** The same, for each sign what becomes of it (so that text in pieces keeps its pieces). */
export function quotedSigns(t, lang = 'en') {
  const [o, c, o1, c1] = /^(?:de|cs)/.test(lang) ? ['„', '“', '‚', '‘'] : /^(?:fi|sv)/.test(lang) ? ['”', '”', '’', '’'] : /^(?:pl|hu|ro)/.test(lang) ? ['„', '”', '‚', '’'] : /^(?:da|no)/.test(lang) ? ['»', '«', '›', '‹'] : /^ru/.test(lang) ? ['«', '»', '„', '“'] : /^fr/.test(lang) ? ['«\u202f', '\u202f»', '“', '”'] : ['“', '”', '‘', '’'];
  const out = [];
  let open = false;
  let single = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch !== '"' && ch !== "'") {
      out.push(ch);
      continue;
    }
    const a = i ? t[i - 1] : ' ';
    const z = i + 1 < t.length ? t[i + 1] : ' ';
    const starts = STARTS.test(a) || (a === "'" && STARTS.test(t[i - 2] || ' ')) || (a === '"' && STARTS.test(t[i - 2] || ' '));
    const ends = /[\s)\]}.,;:!?—–_*]/.test(z);
    if (ch === "'") {
      if (/[\p{L}\d]/u.test(a) && /\p{L}/u.test(z)) out.push('’');
      else if (starts && !ends) {
        // (’tis, ’em, ’89: something left out, not a quotation)
        if (/^(?:em|tis|twas|twere|twill|til|till|cause|bout|round|gainst|neath|ere|way|\d\ds?)\b/i.test(t.slice(i + 1)) || (!/^de|^en/.test(lang) && !t.slice(i + 1).includes("'"))) out.push('’');
        else out.push(o1), (single = true);
      } else if (single && !/[\p{L}\d]/u.test(z)) out.push(c1), (single = false);
      else out.push('’');
      continue;
    }
    const opening = starts && !ends ? true : ends && !starts ? false : !open;
    // (“schon vergeben,"antwortete”: the space was forgotten)
    out.push((opening && !starts && /[\p{L},;.!?]/u.test(a) ? ' ' : '') + (opening ? o : c) + (!opening && /\p{L}/u.test(z) && !starts ? ' ' : ''));
    open = opening;
  }
  return out;
}

// What each of the typists' signs stands for in the text at hand; most say it themselves (“gesperrt: +Pluszeichen+”, “Italic
// text is denoted by _underscores_”), each in another way.
const USUAL = { _: I, '=': B, '+': WIDE, '~': WIDE };
let signs = USUAL;
const MEANS = [
  [WIDE, /gesperrt|sperr|spaced|spacing|spärr|harvennet|spaziat|spatie|espacé|espaciad/i],
  [B, /\bfett(?:e[rnsm]?|druck|gedruckt\w*|schrift|gesetzt\w*)?\b|\bbold|\bemboldened|\bgras(?:se)?\b|negrit[ao]|grassetto|lihavo|\bvet(?:te|gedrukt)?\b/i],
  [SC, /kapit[aä]l|small.?cap|petites.cap|versalit|maiuscolett|klein.?kapit|kapiteel/i],
  [I, /kursiv|\bitalic|\bcursi(?:v|ef|va)|italique|corsivo|unterstrich(?:en|ne)|underlined/i],
  [0, /\bantiqua(?:-?(?:schrift|text|druck|typen))?\b|sans.?serif|roman type|\bgothic|black.?letter/i],
];
const NOTED = /transcri|transkri|\boriginal|\btext\b|\btype(?:s|face)?\b|\bfonts?\b|schrift|\bdruck|typogr|\btesto\b|\bcaract|carattere|underscore|unterstrich|gleichheits|pluszeichen|tilde|symbol|\bindicat|markier|indiqu/i;
/** The text's own word for its signs, from its first pages and its last. */
export function legendOf(s) {
  const out = { ...USUAL };
  const zone = (s.slice(0, 14000) + '\n\n' + s.slice(-9000)).replace(/[|│]/g, ' ').replace(/[ \t]*\n(?!\s*\n)[ \t]*/g, ' ')
    .split(/\n\s*\n/)
    // (only where it speaks of its own type)
    .filter((p) => p.length < 2600 && NOTED.test(p) && !/respectiv|\bbzw\b|beziehungsweise/i.test(p))
    .join('\n\n');
  for (const m of zone.matchAll(/(?<![\p{L}\d])([_=+~$#])(?=[^\s_=+~$#])([^\n_=+~$#]{2,40})\1(?![\p{L}\d])/gu)) {
    // the last word before it that says what type it is, or the first after
    const before = zone.slice(Math.max(0, m.index - 130), m.index).split(/\n\s*\n|(?<=[a-zäöü)“”"_=+~$#])\.\s|;\s/).pop();
    const after = zone.slice(m.index + m[0].length, m.index + m[0].length + 60).split(/\n|[.;,]/)[0];
    // (“=fett=”, “_italics_”: it says so itself)
    const itself = MEANS.find(([, re]) => re.test(m[2]));
    if (itself && m[2].length < 28 && !out[m[1] + '!']) {
      (out[m[1]] = itself[0]), (out[m[1] + '!'] = true);
      continue;
    }
    if (!/:|is |are |ist |wird|with|by|in |as |durch|mit|con |par |entre|enclos|surround|denot|marked|indicat|marqu|dargestellt|ausgezeichnet|gekennzeichnet|markier/i.test(before + after)) continue;
    let best = null;
    for (const [style, re] of MEANS) {
      const all = [...before.matchAll(new RegExp(re.source, 'gi'))];
      if (all.length && (!best || all[all.length - 1].index > best.at)) best = { style, at: all[all.length - 1].index };
    }
    if (!best) for (const [style, re] of MEANS) {
      const at = (m[2] + ' ' + after).search(re);
      if (at >= 0 && (!best || at < best.at)) best = { style, at };
    }
    if (best && !out[m[1] + '!']) (out[m[1]] = best.style), (out[m[1] + '!'] = true);
  }
  return out;
}
const RAISED = /\^(?:\{([^{}\n]{1,12})\}|([\p{L}\d]{1,3})(?![\p{L}\d]))/gu;

/** The marks typists used, as runs: _italics_, *bold* or =bold=, {17} for the pages of an older edition. */
export function inline(s) {
  const runs = [];
  const push = (t, st = 0) => t && runs.push({ t, s: st });
  const re = /(?<![\p{L}\d*=&#+~$])(\*\*?|=|&|#|\+|~|\$)(?=[\p{L}“„"'‘»«\d(])((?:(?!\1)[^\n]){1,1500}?)(?<=[\p{L}.,;:!?”“"'’»«\d)])\1(?![\p{L}*=&#+~$\d])|\{(\d{1,4}[a-f]?|[IVXLC]+)\} ?/gu;
  let at = 0;
  for (const m of s.matchAll(re)) {
    push(s.slice(at, m.index));
    if (m[3]) runs.push({ t: m[3], s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 });
    // (“$5 here, $”: a sign that stands for itself, unless the text says otherwise)
    else if (/[$#&]/.test(m[1]) && signs[m[1]] === undefined) push(m[0]);
    else push(m[2], signs[m[1]] ?? B);
    at = m.index + m[0].length;
  }
  push(s.slice(at));
  // (y^{e}, M^r: raised letters)
  if (s.includes('^')) for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r.sec || !r.t.includes('^')) continue;
    const bits = [];
    let from = 0;
    for (const m of r.t.matchAll(RAISED)) {
      if (m.index > from) bits.push({ t: r.t.slice(from, m.index), s: r.s });
      bits.push({ t: m[1] || m[2], s: r.s | SUP });
      from = m.index + m[0].length;
    }
    if (from < r.t.length) bits.push({ t: r.t.slice(from), s: r.s });
    runs.splice(i, 1, ...bits);
    i += bits.length - 1;
  }
  const out = underscored(runs);
  return out.length ? out : [{ t: '', s: 0 }];
}

const NUMBER = '(?:[IVXLCDM]+|\\d{1,3}|[Oo]ne|[Tt]wo|[Tt]hree|[Ff]our|[Ff]ive|[Ss]ix|[Ss]even|[Ee]ight|[Nn]ine|[Tt]en|[Pp]remi[eè]re?|[Ss]econde?|(?:[Dd]eux|[Tt]rois|[Qq]uatr|[Cc]inqu|[Ss]ix|[Ss]ept|[Hh]uit|[Nn]euv|[Dd]ix)i[eè]me|[Pp]rimer[oa]?|[Ss]egund[oa]|[Tt]ercer[oa]?|[Cc]uart[oa]|[Qq]uint[oa]|[Ss]ext[oa]|[Pp]rim[oa]|[Ss]econd[oa]|[Tt]erz[oa]|[Qq]uart[oa]|[Úú]ltim[oa]|[Uu]ltim[oa]|[Dd]ernier|FIRST|SECOND|THIRD|FOURTH|THE \\w+|[A-ZÄÖÜ][\\p{L}-]{2,12})';
const PART = new RegExp(`^(?:BOOK|PART|VOLUME|ACT|Book|Part|Volume|Act|BUCH|TEIL|THEIL|Buch|Teil|Theil|Band|LIVRE|PARTIE|TOME|Livre|Partie|LIBER|Liber|LIBRO|PARTE|Libro|Parte|ACTE|Acte|AKT|Akt|ATTO|Atto|ACTO|Acto|JORNADA|Jornada|(?:Erste[rs]?|Zweite[rs]?|Dritte[rs]?|Vierte[rs]?|Fünfte[rs]?) (?:Buch|Teil|Theil|Band)|ΒΙΒΛΙΟΝ)\\b.{0,60}$`, 'u');
const CHAPTER = new RegExp(`^(?:CHAPTER|Chapter|CHAP\\.|Chap\\.|SCENE|Scene|SCÈNE|Scène|SZENE|Szene|SCENA|Scena|ESCENA|Escena|CANTO|Canto|LETTER|Letter|KAPITEL|Kapitel|CAPITEL|Capitel|CHAPITRE|Chapitre|CAPITOLO|Capitolo|CAPÍTULO|Capítulo|CAPUT|Caput|§)\\s*${NUMBER}\\b.{0,90}$`, 'u');
const ORDINAL = /^\p{Lu}\p{L}+(?:te[rs]?|ième|ier|ière) (?:Kapitel|Capitel|Aufzug|Auftritt|Akt|Act|Acte|S[cz]ene|Scène|Bild|Brief|Gesang|Abschnitt|Tableau)\b.{0,70}$/u;
const NUMERAL = /^(?:[IVXLC]+|\d{1,3})\.?$/;
export const isChapter = (t) => CHAPTER.test(t) || ORDINAL.test(t);
const HANHEAD = /^(?:正文\s*)?(?:第[〇零一二三四五六七八九十百千兩\d]+[章回節节卷部篇集折幕]|卷[〇零一二三四五六七八九十百上中下\d]+|[序跋]|序言|前言|自序|後記|后记|引子|楔子|尾聲|尾声|附錄|附录)(?:[\s:：.、]|$)?.{0,40}$/u;
const HANPART = /^(?:第[〇零一二三四五六七八九十百千兩\d]+[卷部集]|[上中下][卷部編编])/u;
const SOLO = /^(?:PREFACE|INTRODUCTION|CONCLUSION|EPILOGUE|PROLOGUE|APPENDIX|FOREWORD|AFTERWORD|DEDICATION|INDEX|NOTES?|CONTENTS|VORWORT|EINLEITUNG|NACHWORT|INHALT|ANHANG|SCHLUSS|PRÉFACE|AVANT-PROPOS|PRAEFATIO|Preface|Introduction|Conclusion|Epilogue|Prologue|Appendix|Foreword|Afterword|Contents|Vorwort|Einleitung|Nachwort|Inhalt|Anhang|Préface|Praefatio)\b.{0,40}$/u;
const BREAK = /^\s*(?:(?:[*•·—–=~#_-]\s*){3,}|\[?[=_~-]{4,}\]?|\*|⁂|§|oOo)\s*$/;

// (“Part of him wanted to stay.”: a sentence that begins with such a word)
const sentence = (l) => /^\p{L}+,?\s+\p{Ll}/u.test(l) && /[.!?”"]$/.test(l) && !/^\p{L}+ (?:the )?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|one|two|three|four|five|six|seven|eight|nine|ten)\b/iu.test(l);

const capsShare = (s) => {
  const l = s.match(/\p{L}/gu) || [];
  return l.length ? l.filter((c) => c !== c.toLowerCase()).length / l.length : 0;
};
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0);

const norm = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const plain = (x) => x.lines.map((l) => l.trim()).join(' ').replace(/\s+/g, ' ');
const firstWord = (l) => (l.trim().match(/^\S+/) || [''])[0].length;

/** Of its lines but the last: how many could have taken the next one's first word too, if they had been w long? */
export function free(lines, w) {
  if (lines.length < 2) return 0;
  let n = 0;
  for (let i = 0; i + 1 < lines.length; i++) if (lines[i].length + 1 + firstWord(lines[i + 1]) <= w) n++;
  return n / (lines.length - 1);
}

/** What Project Gutenberg says before and after a text. */
function gutenberg(s, story) {
  const start = s.search(/^\*\*\* ?START OF (?:THE|THIS) PROJECT GUTENBERG.*$/im);
  if (start >= 0) {
    const head = s.slice(0, start);
    story.gutenberg = true;
    const get = (k) => (head.match(new RegExp(`^${k}:[ \\t]*(.+(?:\\n[ \\t]+\\S.*)*)`, 'im')) || [])[1]?.replace(/\s+/g, ' ').trim();
    story.title = quoted(get('Title') || '');
    story.said = get('Language') || '';
    const who = get('Author') || '';
    story.author = /^(?:unknown|anonymous|various)$/i.test(who) ? '' : who;
    const tr = get('Translator');
    if (tr) story.others.push(tr);
    s = s.slice(s.indexOf('\n', start) + 1);
    const end = s.search(/^\*\*\* ?END OF (?:THE|THIS) PROJECT GUTENBERG|^End of (?:the )?Project Gutenberg/im);
    if (end >= 0) s = s.slice(0, end);
    s = s.replace(/^\s*(?:Produced by|E-text prepared|Transcribed|This e-?book was produced|Updated edition) [\s\S]{0,500}?\n\s*\n/i, '\n');
  }
  // (a file of the nineties: “*******The Project Gutenberg Etext of Euthyphro, by Plato*******”, and pages of small print)
  const old = start < 0 && s.slice(0, 1500).match(/^[\s*]*(?:The |This is the )?Project Gutenberg(?:['’]s)? E-?(?:text|book) (?:of |, )?(.+?)(?:,? by (.+?))?[\s*.]*$/im);
  if (old) {
    story.gutenberg = true;
    story.title = quoted(old[1].replace(/^["“]|["”]$/g, '').trim());
    story.author = (old[2] || '').trim();
    const small = [...s.slice(0, 40000).matchAll(/^.*(?:\*END ?\*? ?THE SMALL PRINT|END THE SMALL PRINT).*$/gim)].pop();
    if (small) s = s.slice(small.index + small[0].length);
    const end = s.search(/^[\s*]*End of (?:the |this )?Project Gutenberg|^[\s*]*END OF (?:THE|THIS) PROJECT GUTENBERG/im);
    if (end > s.length * 0.5) s = s.slice(0, end);
  }
  return s.replace(/^\s*\*\*\* ?END OF (?:THE|THIS) PROJECT GUTENBERG[\s\S]*$/im, '\n').replace(/^\s*End of (?:the )?Project Gutenberg[\s\S]*$/im, '\n');
}

/** What a file says of itself at its head, a line each: “Title: …”; and Eulogikon's, which has a form of its own. */
function itself(s, story) {
  const eul = s.match(/^\s*(.+)\n(?:(.+)\n)?by (.+)\neul_wid:.*\n([\s\S]*?)\nText\n-{3,}\n/);
  if (eul) {
    story.title = eul[1].trim();
    if (eul[2]) story.subtitle = eul[2].trim();
    story.author = eul[3].trim();
    const about = eul[4].split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter((p) => p && !/^(?:Period|Dialect|Domain|Format|Genre) /.test(p));
    s = s.slice(eul[0].length);
    const end = s.search(/\n[—–-]\nCanonical:/);
    if (end >= 0) s = s.slice(0, end);
    story.rights = [...about, 'Text: Eulogikon, public domain'];
    story.told = story.eul = true;
    return s;
  }
  // MIT's Internet Classics Archive: a head and a foot of its own; its dashes are hyphens (“in every respect- something is”)
  const saved = s.slice(0, 6000).indexOf('Provided by The Internet Classics Archive');
  if (saved > 0 && /^\s*<(?:base|html|table)/i.test(s)) s = s.slice(saved); // (kept by a search engine, with its own page above it)
  const mit = s.match(/^\s*Provided by The Internet Classics Archive[\s\S]{0,200}?\n\s*\n(.+)\nBy (.+)\n([\s\S]{0,400}?)\n-{20,}\n/);
  if (mit) {
    story.title = mit[1].trim();
    story.author = mit[2].trim();
    story.fronted = true; // (its title page is taken off already)
    const by = mit[3].match(/Translated by (.+)/);
    if (by) story.others.push(by[1].trim());
    story.told = true;
    s = s.slice(mit[0].length);
    s = s.replace(/<\/pre>\s*(?:<\/body>)?\s*(?:<\/html>)?\s*$/i, '');
    const end = s.search(/\n-{20,}\s*\n\s*Copyright statement:/);
    if (end > 0) (story.rights = s.slice(end).replace(/-{20,}/g, '').split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean)), (s = s.slice(0, end));
    // (where a paragraph ends, its line ends with a space; in verse all of them do)
    const all = s.match(/\S.*$/gm) || [];
    if (all.filter((l) => / $/.test(l)).length < 0.8 * all.length) s = s.replace(/ \n(?=\S)/g, '\n\n');
    return s.replace(/^THE END\s*$/m, '').replace(/([\p{L},;:)”"'])-(?= ?\n| )/gu, '$1--').replace(/-- ?\n/g, '--');
  }
  const top = s.match(/^\s*(?:---\n)?((?:(?:title|author|editor|subtitle|language|lang|year|date|translator|publisher|titel|autor|untertitel|sprache|jahr)\s*:.*\n)+)(?:---\n)?/i);
  if (!top) return s;
  for (const l of top[1].trim().split('\n')) {
    const [, k, v] = l.match(/^\s*(\w+)\s*:\s*(.*)$/);
    const val = v.trim().replace(/^["'](.*)["']$/, '$1');
    if (!val) {
      if (/^aut/i.test(k)) story.nobody = true;
      continue;
    }
    if (/^tit/i.test(k)) story.title = val;
    else if (/^aut/i.test(k)) story.author = val;
    else if (/^(sub|unt)/i.test(k)) story.subtitle = val;
    else if (/^(year|date|jahr)/i.test(k)) story.year = +(val.match(/\d{4}/) || [0])[0];
    else if (/^(tran|edi)/i.test(k)) story.others.push(val);
    else if (/^pub/i.test(k)) story.publisher = val;
  }
  story.told = !!story.title;
  return s.slice(top[0].length);
}

/**
 * “12.3⇥text”: where each line stands in the edition it is quoted by, in a column of its own. Verse gets its count beside it,
 * prose small figures where a new section begins.
 */
function byReference(lines, story) {
  // (a name on a line of its own, without a reference, is who speaks)
  const name = (l) => /^\s*[〈⟨<[]?\p{Lu}[\p{Lu}\p{M} .,'’΄〉⟩>\]]{1,40}(?:\s*\([^()]*\))?\s*$/u.test(l) && /\p{Lu}\p{M}*\p{Lu}/u.test(l);
  const rows = lines.filter((l) => l.trim() && !name(l)).map((l) => l.match(/^([^\t]{1,32})\t+(.*)$/));
  if (rows.length < (story.eul ? 1 : 8) || rows.filter(Boolean).length < 0.7 * rows.length) return null;
  // (words before a tab, a list's, a table's, who says it, are no reference; nor are the numbers of a few clauses)
  const had = rows.filter(Boolean);
  if (!story.eul) {
    // (“1.5”, “book 1.5”, “Apol. 17a”: figures, and before them always the same word)
    const own = had.map((m) => m[1].trim().match(/^(\P{Nd}*?)\s*(?:\d+\s?[a-f]?[.:,\s]*)+$/u));
    if (own.filter(Boolean).length < 0.95 * own.length || new Set(own.filter(Boolean).map((m) => m[1])).size > 1 || (had.length < 40 && had.every((m) => /^\s*\d+[.)]?\s*$/.test(m[1])))) return null;
  }
  const list = lines.map((l) => l.match(/^([^\t]{1,32})\t+(.*)$/) || [l, '', l]).map(([, ref, t]) => ({ ref: ref.trim(), t: t.trim() })).filter((r) => r.t || r.ref);
  const lens = list.map((r) => r.t.length).sort((a, b) => a - b);
  // (what is said of itself isn't always so: scholia to a comedy are no verse)
  // (no poem has a word cut in two at the end of every fifth line)
  const cut = list.filter((r) => /\p{L}\p{M}*[-‐]$/u.test(r.t)).length / list.length;
  const verse = !isNotes(story) && cut < 0.15 && (lens[Math.floor(lens.length * 0.9)] < 75 || (!!story.inVerse && lens[lens.length >> 1] < 110));
  return (verse ? fromRows : fromReferences)(list, inline, story);
}

const hanHead = (l) => l.trim().length < 46 && HANHEAD.test(l.trim()) && !/[，。；！？．]$/.test(l.trim());

/** Set in, and so are the lines after it: no new paragraph, but what hangs under the line before. */
const hanging = (lines, n, inset, g) => {
  if (/^\s*\[(?:\d{1,3}|[a-z*†‡]|Footnote)/.test(g.lines[0])) return true;
  const nx = lines[n + 1] || '';
  return nx.trim() ? nx.match(/^ */)[0].length >= inset : g.lines.length === 1 && /^\s*(?:\[|\d{1,3}[.)]|[*•-] )/.test(g.lines[0]);
};

/** The lines in groups, as empty lines (or a first line set in) part them. */
function grouped(lines) {
  const full = lines.filter((l) => l.trim());
  const lens = full.map((l) => l.length).sort((a, b) => a - b);
  const long = lens[Math.floor(lens.length * 0.92)] || 70;
  const single = long > 118; // (a paragraph to a line)
  const blanks = 1 - full.length / Math.max(1, lines.length);
  // an empty line after every line: then two of them part paragraphs
  let runsOf1 = 0;
  let parts = 0;
  for (let i = 0; i < lines.length; ) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }
    let k = i;
    while (k < lines.length && lines[k].trim()) k++;
    parts++;
    if (k - i === 1) runsOf1++;
    i = k;
  }
  const spread = !single && parts > 12 && runsOf1 > 0.95 * parts && full.filter((l) => l.length > long * 0.8 && !/[.!?:;”"’'»)]\s*$/.test(l)).length > 0.35 * full.length;
  // paragraphs told by their first line, set in, though there are empty lines too (round the headings, the pages' numbers):
  // how far in, and how often
  const inOf = (l) => l.match(/^ */)[0].length;
  const ins = new Map();
  const ends = (l) => /[.!?…”"’'»)—*_-]\s*$/.test(l);
  for (let i = 1; i + 1 < lines.length; i++) {
    const n = inOf(lines[i]);
    if (n > 0 && n < 9 && lines[i].trim() && lines[i - 1].trim() && !inOf(lines[i - 1]) && lines[i].length > 0.5 * long && (!lines[i + 1].trim() || !inOf(lines[i + 1]))) {
      const c = ins.get(n) || [0, 0];
      c[ends(lines[i - 1]) ? 0 : 1]++; // (what hangs under a line follows any)
      ins.set(n, c);
    }
  }
  const [step, [often, never]] = [...ins].sort((a, b) => b[1][0] - a[1][0])[0] || [0, [0, 0]];
  const setIn = !single && often > 12 && often > 0.2 * parts && often > 3 * never && often < 0.28 * full.length ? step : 0;
  const bareLines = single && blanks < 0.02 && lines.length > 5; // (no empty line at all: every line is a paragraph)
  const headed = (l) => CHAPTER.test(l.trim()) || ORDINAL.test(l.trim()) || /^(?:BOOK|PART|VOLUME|TEIL|BUCH) (?:[IVXLC]+|\d+|THE \w+|ONE|TWO|THREE|FOUR|FIVE)\b/.test(l.trim());
  /** Short lines one under the other that don't end as sentences do: a poem in such a text. */
  const poem = (n) => {
    let [a, b] = [n, n];
    while (a > 0 && lines[a - 1].trim() && lines[a - 1].length < 66 && !headed(lines[a - 1])) a--;
    while (b + 1 < lines.length && lines[b + 1].trim() && lines[b + 1].length < 66 && !headed(lines[b + 1])) b++;
    const run = lines.slice(a, b + 1);
    return a < n && run.length > 3 && run.filter((l) => !ends(l)).length > 0.4 * run.length;
  };
  const noted = full.filter((l) => /^\s*\[(?:\d{1,3}|[a-z]|Footnote[^\]]*)[\]:]\s*\S/.test(l)).length > 2; // (notes one under the other)
  const groups = [];
  let g = null;
  let gap = 9;
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n];
    if (!l.trim()) {
      gap++;
      if (!spread || gap > 1) g = null;
      continue;
    }
    const inset = l.match(/^[ \u3000]*/)[0].length;
    let fresh = false;
    if (g) {
      const prev = g.lines[g.lines.length - 1];
      if (hanHead(l) || hanHead(prev) || (noted && /^\s*\[(?:\d{1,3}|[a-z]|Footnote[^\]]*)[\]:]\s*\S/.test(l))) fresh = true;
      else if (bareLines) fresh = !(l.length < 66 && prev.length < 66 && !headed(l) && !headed(prev) && poem(n));
      else if (single) fresh = l.length > 100 || prev.length > 100;
      else if (blanks < 0.06 && ((headed(l) && ends(prev)) || (headed(prev) && g.lines.length === 1 && prev.length < 66))) fresh = true;
      else if (/^\u3000{2}/.test(l) || (/^ {2,8}[\u3400-\u9fff「『“]/.test(l) && !/^ /.test(prev.length > 20 ? '' : prev))) fresh = true;
      else if (setIn && Math.abs(inset - setIn) < 2 && !hanging(lines, n, inset, { ...g, lines: [prev] })) fresh = !inOf(prev) || ends(prev);
      else if (blanks < 0.06) fresh = (inset > g.inset && inset - g.inset < 9 && inset > prev.match(/^ */)[0].length && !hanging(lines, n, inset, g)) || (inset === g.inset && prev.length + 1 + firstWord(l) < long * 0.86 && /[.!?:”"»]\s*$/.test(prev));
    }
    if (!g || fresh) groups.push((g = { lines: [], gap: g ? 0 : gap, inset }));
    g.lines.push(l);
    g.inset = g.lines.length === 1 ? inset : Math.min(g.inset, inset);
    gap = 0;
  }
  // (the count of an edition's lines, on a line of its own)
  for (const x of groups) {
    const n = x.lines.filter((l) => /^\s*\d{1,3}\s*$/.test(l)).length;
    if (x.lines.length > 4 && n && n * 4 < x.lines.length) x.lines = x.lines.filter((l) => !/^\s*\d{1,3}\s*$/.test(l) || +l % 5);
  }
  return { groups, single, blanks, bareLines };
}

/** What a scanner read with the text: the head and the number of every page. Gone, and paragraphs they cut are whole again. */
function unpaged(groups) {
  const one = (x) => x.lines.length === 1 && x.lines[0].trim().length < 64;
  const bare = (x) => /^[^\p{L}\p{N}]*\d{1,4}[^\p{L}\p{N}]*$/u.test(x.lines[0]);
  const key = (x) => norm(x.lines[0].replace(/[\dIlo«°]*\d[\dIlo«°]*/g, ' ')).replace(/\b\p{L}\b/gu, '').replace(/\s+/g, ' ').trim();
  const count = new Map();
  let numbers = 0;
  const whole = (x) => x.lines[0].trim();
  // (“Chapter 7”, and nothing else: a chapter, unless the very same stands over many pages)
  const only = (x) => /^\p{L}+\.?\s+(?:\d{1,3}|[IVXLC]+)\W*$/u.test(whole(x)) && (CHAPTER.test(whole(x)) || PART.test(whole(x)));
  const same = new Map();
  for (const x of groups) if (one(x)) same.set(whole(x), (same.get(whole(x)) || 0) + 1);
  // where a page ends, a sentence mostly doesn't: what stands between two parts of one is no heading
  const alike = new Map();
  for (const x of groups) if (one(x) && /\d/.test(x.lines[0])) alike.set(key(x), (alike.get(key(x)) || 0) + 1);
  const parts = groups.filter((x) => !(one(x) && (bare(x) || same.get(whole(x)) > 5 || (/\d/.test(x.lines[0]) && alike.get(key(x)) > 5))));
  const at = new Map(parts.map((x, i) => [x, i]));
  // (sure: only where the next part goes on in small letters)
  const cuts = (list, sure = false) => {
    let n = 0;
    for (const i of list) {
      let [a, b] = [i - 1, i + 1];
      while (a >= 0 && !at.has(groups[a])) a--;
      while (b < groups.length && !at.has(groups[b])) b++;
      if (a < 0 || b >= groups.length) continue;
      const end = groups[a].lines[groups[a].lines.length - 1].trim();
      const low = /^\s*[“"'‘(—_]?\p{Ll}/u.test(groups[b].lines[0]);
      if (sure ? low && /[\p{L},-]$/u.test(end) : low || !/[.!?:;·…”"’'»)\]*_—-]$/.test(end)) n++;
    }
    return n / Math.max(1, list.length);
  };
  const where = (f) => groups.map((x, i) => (one(x) && f(x) ? i : -1)).filter((i) => i >= 0);
  const bares = where(bare);
  const paging = cuts(bares) > 0.12; // (else they are the numbers of chapters, or of poems)
  // the same line again and again, in the middle of sentences, a page from each other: what stands over the pages
  const line = [];
  groups.reduce((n, x, i) => ((line[i] = n), n + x.lines.length), 0);
  const spaced = (list) => median(list.slice(1).map((i, k) => line[i] - line[list[k]])) > 14;
  const over = new Set([...same].filter(([l, n]) => n > 5 && !l.startsWith(SPEAKS) && /\p{L}/u.test(l) && !/[!?;:,]$/.test(l) && cuts(where((x) => whole(x) === l), true) > 0.25 && spaced(where((x) => whole(x) === l))).map(([l]) => l));
  for (const x of groups) {
    if (!one(x)) continue;
    if (bare(x)) numbers++;
    else if (/\d/.test(x.lines[0]) && !(only(x) && same.get(whole(x)) < 3) && (!(CHAPTER.test(x.lines[0].trim()) || PART.test(x.lines[0].trim())) || /[a-z]\s+\d{1,3}\W*$/i.test(x.lines[0]))) {
      const k = key(x);
      if (k.length > 2) count.set(k, (count.get(k) || 0) + 1);
    }
  }
  const heads = [...count].filter(([, n]) => n > 3);
  const total = heads.reduce((n, [, m]) => n + m, 0);
  const paged = (numbers > 25 && numbers > groups.length * 0.03 && paging) || total > 40;
  // (a few pages: their numbers go up, and most of them cut a sentence)
  const few = !paged && bares.length > 1 && cuts(bares) >= 0.5 && bares.every((i, k) => !k || +groups[i].lines[0].replace(/\D/g, '') > +groups[bares[k - 1]].lines[0].replace(/\D/g, ''));
  if (!paged && !few && !over.size) return { groups, paged: false };
  const often = new Set(heads.map(([k]) => k));
  // (“CHAP. I   THE MEDITERRANEAN AREA   19”: a head too, however often it comes)
  const numbered = (x) => /^\W*\d{1,3}\s{1,}\p{Lu}{4,}|\p{Lu}{4,}[^\p{Ll}]*\s\d{1,3}\W*$/u.test(x.lines[0].trim());
  const out = [];
  let cut = false;
  const begun = new Set();
  for (const x of groups) {
    const chapter = one(x) && only(x) && !begun.has(whole(x));
    if (chapter) begun.add(whole(x));
    if (one(x) && !chapter && ((bare(x) && (few || paging || !paged)) || over.has(whole(x)) || (paged && (numbered(x) || (often.has(key(x)) && (/\d/.test(x.lines[0]) || count.get(key(x)) > 7)))))) {
      if (bare(x) && !paged && !few) {
        out.push(x);
        continue;
      }
      cut = true;
      continue;
    }
    const last = out[out.length - 1];
    if (cut && last && /[\p{Ll},;-]\s*$/u.test(last.lines[last.lines.length - 1]) && /^\s*\p{Ll}/u.test(x.lines[0])) last.lines.push(...x.lines);
    else out.push(x);
    cut = false;
  }
  return { groups: out, paged };
}

/** Columns made with spaces, or with + and |: a table's rows. */
function tableOf(lines) {
  if (lines.length < 3) return null;
  if (/^\s*[+|]/.test(lines[0])) {
    const rows = lines.filter((l) => /^\s*\|/.test(l)).map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    if (rows.length > 1 && rows.every((r) => r.length === rows[0].length) && rows[0].length > 1) return rows;
  }
  const cells = lines.map((l) => l.trim().split(/ {3,}|(?<=\d) {2,}(?=\S)/).map((c) => c.trim()));
  const n = cells.map((c) => c.length).sort((a, b) => a - b)[cells.length >> 1];
  if (n < 2 || n > 9 || cells.filter((c) => c.length === n).length < 0.8 * cells.length) return null;
  // (verse with its count at the end of every fifth line is none)
  if (n === 2 && cells.filter((c) => /^\d+$/.test(c[1] || '')).length < 0.6 * cells.length && cells.some((c) => /^\d+$/.test(c[1] || ''))) return null;
  return cells.map((c) => (c.length < n ? [...Array(n - c.length).fill(''), ...c] : c.length > n ? [...c.slice(0, n - 1), c.slice(n - 1).join(' ')] : c));
}

/**
 * A list of what is in the book, at its beginning: Folio makes its own, but the names in it say which lines are headings.
 * Returns { from, to (groups), heads: Map(group → level) } or null.
 */
/** The page at the end of a line of a list (“Einleitung      1”), or 0. */
const pageOf = (l) => {
  const m = (l || '').trim().match(/^(.*\S)(?:\s{2,}|[ .·…]{3,}|(?<=[\p{L}.,)”"’'])\s)(?:p\. ?|S\. ?|Seite )?(\d{1,3})\.?$/u);
  return m && /\p{L}{2}/u.test(m[1]) && !/\b(?:p|pp|S|vol|No|Nr|Fig|I|II|III|IV|V|VI|VII|VIII|IX|X)\.?,?$/.test(m[1]) ? +m[2] : 0;
};
function contentsOf(groups, from) {
  const short = (l) => l.trim().length < 100;
  const name = (l) => norm(l.replace(/(?:[ .·…]{3,}|\s{2,})[\divxlc]+\s*$/i, '').replace(/^\s*[\divxlc]+\s{2,}/i, ''));
  const alone = new Map(); // what stands in a group of its own → where
  groups.forEach((x, i) => {
    if (x.lines.length > 3) return;
    const k = norm(plain(x));
    if (k && k.length < 120) alone.set(k, [...(alone.get(k) || []), i]);
  });
  const lists = [];
  for (let i = from; i < Math.min(groups.length, from + 60) && lists.length < 3; i++) {
    const x = groups[i];
    const said = norm(x.lines[0].replace(/[\s.]+[\divxlc]+\s*$/i, ''));
    const marked = /^(?:(?:table of |the )?contents?(?: page)?|inhalt(?:sverzeichnis|sübersicht)?|table des mati[eè]res(?: .*)?|table|indice|índice|index capitum|περιεχόμενα|περιεχομενα|目錄|目录)$/.test(said) && x.lines[0].trim().length < 40;
    // (or a heap of short lines, most of which come again later, each by itself)
    const again = !marked && x.lines.length > 5 && x.lines.every(short) && x.lines.filter((l) => (alone.get(norm(l)) || []).some((q) => q > i)).length > 0.5 * x.lines.length;
    const plates = /^(?:list of |the )?(?:illustrations|plates|figures|maps)\b/.test(said) && x.lines[0].trim().length < 60;
    if (!marked && !again && !plates) continue;
    let e = i;
    const names = [];
    const seen = new Set();
    let pages = 0;
    let far = 0; // (the widest gap inside it)
    const later = (y, e) => y.lines.filter((l) => (alone.get(norm(l)) || []).some((q) => q > e)).length > 0.4 * y.lines.length || (alone.get(norm(plain(y))) || []).some((q) => q > e);
    for (; e < groups.length; e++) {
      const y = groups[e];
      const ls = e === i && (marked || plates) ? y.lines.slice(1) : y.lines;
      if (!ls.length) continue;
      const joined = plain({ lines: ls });
      const flow = ls.length > 2 && ls.join('').length / ls.length > 55 && !/\d\s*$/.test(ls[0]);
      const k = name(joined);
      if (/^page$/i.test(joined.trim())) continue;
      // (its first name for the second time; or, after a wider gap, something that never comes again)
      if (e > i && names.length > 1 && ls.length < 60 && (k === names[0].k || (names[0].k.length > 3 && name(ls[0]) === names[0].k))) break;
      if (e > i + 1 && names.length > 3 && (k === names[0].k || (k.length > 8 && names[0].k.startsWith(k)))) break;
      if (e > i + 1 && names.length > 2 && y.gap > Math.max(2, far) && !later(y, e)) break;
      if (names.length && y.gap < 6) far = Math.max(far, names.length < 5 || later(y, e) ? y.gap : 0);
      if (ls.some((l) => l.trim().length > 118) || flow || (ls.length < 3 && joined.length > 150)) break;
      // the first of them for the second time, and a text after it: the book begins
      if (e > i && names.length && (seen.has(k) || [...seen].some((q) => q.length > 8 && k.length > 5 && q.startsWith(k)) || (names[0] && k && k === names[0].k)) && groups.slice(e + 1, e + 5).some((z) => z.lines.length > 2 || plain(z).length > 130)) break;
      if (plates && e > i && !/\d\s*$/.test(joined) && ls.length < 3) break;
      if (BREAK.test(joined)) continue;
      // (a long entry goes on in a second line)
      let prev = null;
      for (const l of ls) {
        if (/\s[\divxlc]+\s*$/i.test(l)) pages++;
        const q = name(l);
        if (!q || /^page$/.test(q)) continue;
        if (ls.length < 3 && prev && /^\s*\p{Ll}/u.test(l)) {
          prev.k = norm(prev.k + ' ' + q);
          continue;
        }
        prev = { k: q, t: l.trim(), inset: l.match(/^ */)[0].length };
        names.push(prev);
      }
      for (const q of names.slice(-ls.length)) seen.add(q.k);
      if (e - i > 700) break;
    }
    if (names.length > 1) lists.push({ from: i, to: e, names: plates ? [] : names, plates, pages });
    i = Math.max(i, e - 1);
  }
  // (a list nobody called one: short lines that end with a page, and the pages go up)
  for (let i = from; i < Math.min(groups.length, from + 40 + groups.length * 0.2); i++) {
    if (lists.some((l) => i >= l.from && i < l.to) || !pageOf(groups[i].lines[groups[i].lines.length - 1])) continue;
    let e = i;
    let idle = 0;
    let end = i;
    const at = [];
    for (; e < groups.length && idle < 4 && !lists.some((l) => e >= l.from && e < l.to); e++) {
      const ls = groups[e].lines;
      const own = ls.map(pageOf);
      const n = own.filter(Boolean).length;
      if (ls.some((l) => l.trim().length > 118) || (!n && (ls.length > 3 || plain(groups[e]).length > 90)) || (ls.length > 4 && n < 0.4 * ls.length)) break;
      if (n) (idle = 0), (end = e + 1), at.push(...own.filter(Boolean));
      else idle++;
    }
    const up = at.filter((n, k) => k && n >= at[k - 1]).length;
    if (at.length < 8 || up < 0.8 * (at.length - 1) || at[at.length - 1] - at[0] < at.length) {
      i = Math.max(i, end - 1);
      continue;
    }
    const names = groups.slice(i, end).flatMap((x) => x.lines).map((l) => ({ k: name(l), t: l.trim(), inset: l.match(/^ */)[0].length })).filter((n) => n.k);
    const titled = i > from && /^(?:contents?|inhalt\w*|table des mati[eè]res|indice|índice|index|(?:list of )?(?:illustrations|plates|figures)|verzeichnis\w*|innehåll|indhold|inhoud|sisältö|sisällys|tartalom|treść|spis rzeczy|obsah)\b/.test(norm(plain(groups[i - 1])));
    // (a calendar, an index of verses: only what is called a list of pages, or names what comes later, is one)
    const known = names.filter((n) => (alone.get(n.k) || []).some((q) => q >= end)).length;
    if (titled || known > 0.3 * names.length) lists.push({ from: titled ? i - 1 : i, to: end, names, plates: false, pages: at.length, bare: true });
    i = end - 1;
  }
  lists.sort((a, b) => a.from - b.from);
  if (!lists.length) return null;
  const heads = new Map();
  const least = (ns) => Math.min(...ns.map((n) => n.inset));
  for (const list of lists) {
    let at = list.to;
    const low = list.names.length ? least(list.names) : 0;
    for (const n of list.names) {
      if (n.k.length < 1) continue;
      let hit = -1;
      for (let q = at; q < groups.length; q++) {
        const x = groups[q];
        if (x.lines.length > 4) continue;
        const k = norm(plain(x));
        if (!k) continue;
        if (k === n.k || (n.k.length > 9 && k.startsWith(n.k) && k.length < n.k.length + 60 && x.gap > 1 && !/\d\W*$/.test(plain(x))) || (k.length > 9 && n.k.startsWith(k) && x.lines.length < 3 && x.gap > 1) || (n.k.length > 14 && k.length > 14 && k.slice(0, 14) === n.k.slice(0, 14) && k.length < 140)) {
          hit = q;
          break;
        }
      }
      if (hit < 0) continue;
      heads.set(hit, PART.test(n.t) ? 1 : n.inset > low + 1 ? 3 : 2);
      at = hit + 1;
    }
  }
  const sure = lists.filter((l) => l.plates || heads.size > 2 || l.pages > 0.5 * l.names.length || l.names.length < 60);
  return sure.length ? { lists: sure, heads } : null;
}

/** Words cut at a line's end go together again; “steam-/ship” keeps its hyphen if the text writes it so elsewhere. */
function joiner(s, lang) {
  const whole = new Map();
  const both = new Set();
  for (const m of s.matchAll(/(?<![\p{L}\p{M}-])[\p{L}\p{M}]{2,}(?![\p{L}\p{M}-])/gu)) {
    const w = m[0].toLowerCase();
    whole.set(w, (whole.get(w) || 0) + 1);
  }
  for (const m of s.matchAll(/(?<=[\p{L}\p{M}])-(?=[\p{L}\p{M}])/gu)) {
    const w = (s.slice(Math.max(0, m.index - 40), m.index).match(/[\p{L}\p{M}]+$/u) || [''])[0] + '-' + s.slice(m.index + 1, m.index + 41).match(/^[\p{L}\p{M}]+/u)[0];
    both.add(w.toLowerCase());
  }
  const de = /^de/.test(lang);
  const end = /([\p{L}\p{M}]+(?:-[\p{L}\p{M}]+)*)-$/u;
  const join = (a, b) => {
    if (!/[-—–]$/.test(a)) return a + ' ' + b;
    const [x, y] = [a.slice(-90).match(end), b.slice(0, 90).match(/^[\p{L}\p{M}]+/u)];
    if (!x || !y || /--$/.test(a)) return /[-—–]$/.test(a) && !/\s[-—–]$/.test(a) ? a + b : a + ' ' + b;
    const [l, r] = [x[1].toLowerCase(), y[0].toLowerCase()];
    // “Vor- und Nachteile”
    if (/^(?:und|oder|bzw|bis|sowie|and|or|to|et|ou|och|en|of)$/.test(r) && y[0] === r) return a + ' ' + b;
    if (both.has(`${l}-${r}`)) return a + b;
    // (“four-and-/twenty”, “self-/respect”)
    if (!de && !whole.has(l + r) && (l.includes('-') || /^(?:self|well|half|ill|non|ex|quasi|vice|to|good|cross|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)$/.test(l)) && !/^(?:tion|ment|ness|ing|ed|ly|er|est|less|ful|some)s?$/.test(r)) return a + b;
    if (/^\p{Lu}/u.test(y[0]) && !/^\p{Lu}+$/u.test(x[1])) return a + b;
    if (whole.has(l + r)) return a.slice(0, -1) + b;
    if (/^fr/.test(lang) && /^(?:je|tu|il|elle|on|nous|vous|ils|elles|ce|ci|là|la|le|les|lui|leur|moi|toi|y|en|même|mêmes|être|t)$/.test(r)) return a + b;
    if (!de && l.length > 2 && r.length > 2 && (whole.get(l) || 0) > 1 && (whole.get(r) || 0) > 1) return a + b;
    return a.slice(0, -1) + b;
  };
  return (lines, han) => {
    const out = [];
    let t = lines[0];
    for (const l of lines.slice(1)) {
      if (han) out.push(t), (t = l);
      else {
        const j = join(t, l);
        // (kept short: a paragraph may have fifty thousand lines)
        const cut = j.length > 400 ? j.lastIndexOf(' ', j.length - 80) : -1;
        if (cut > 0) out.push(j.slice(0, cut + 1)), (t = j.slice(cut + 1));
        else t = j;
      }
    }
    out.push(t);
    return out.join('');
  };
}

/** A file of Aozora Bunko, the Japanese library: how its words are read, 《…》, and its notes to the printer, ［＃…］. */
function aozora(s, name, story) {
  const [title, ...more] = s.trimStart().split('\n');
  story.title = title.trim();
  const at = more.findIndex((l) => /^-{20,}\s*$/.test(l));
  const own = more.slice(0, at < 0 ? 4 : at).map((l) => l.trim()).filter(Boolean);
  story.author = own[own.length - 1] || '';
  if (own.length > 1) story.subtitle = own[0];
  story.told = true;
  story.lang = 'ja';
  let text = more.slice(at < 0 ? 4 : more.findIndex((l, i) => i > at && /^-{20,}\s*$/.test(l)) + 1).join('\n');
  const end = text.search(/\n底本[：:]/);
  if (end > 0) (story.rights = text.slice(end).split('\n').map((l) => l.trim()).filter(Boolean)), (text = text.slice(0, end));
  const out = text.split('\n').map((l) => {
    const head = l.match(/［＃[^］]*は(?:同行|窓)?(大|中|小)見出し］/) || l.match(/［＃(大|中|小)見出し］/);
    const t = l.replace(/※?［＃[^］]*］/g, (m) => (m[0] === '※' ? '〓' : '')).replace(/｜/g, '').replace(/《[^》\n]{1,40}》/g, '').replace(/^[\u3000 ]+/, '').trim();
    return t && head ? `${{ 大: '#', 中: '##', 小: '###' }[head[1]]}# ${t}` : t.replace(/^([#>*+-]|\d+\.)/, '\\$1');
  });
  return readMd(`${out.join('\n\n')}`, name, story);
}

/** The story in a plain text. name: the file's, if the text doesn't say its title. */
export function readTxt(raw, name = '') {
  let s = raw.replace(/^\ufeff/, '').replace(/\r\n?|[\u2028\u2029\u0085]/g, '\n').replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, '').normalize('NFC');
  const story = { title: '', author: '', lang: '', year: 0, blocks: [], notes: new Map(), images: new Map(), others: [], rights: [] };
  if (/^-{20,}\n【テキスト中に現れる記号について】/m.test(s.slice(0, 3000)) || /\n底本[：:]「[\s\S]{0,3000}青空文庫/.test(s.slice(-4000))) return aozora(s, name, story);
  s = gutenberg(s, story);
  // (a scan of the Internet Archive: its stamps, and the library's; the title stands before “BY …”)
  if (/digiti[sz]ed\s+by\s+(?:the\s+)?(?:internet\s+archive|google|\S+)|archive\.org\s*\/\s*details/i.test(s.slice(0, 20000)) || /_djvu\.txt$/i.test(name)) {
    const cut = Math.min(24000, s.length >> 3);
    const STAMP = /digiti[sz]ed\s+by|internet\s+archive|with\s+funding\s+from|archive\.org|\bgoogle\b|^\W*(?:the\s+)?(?:\S+\s+){0,5}(?:university|college|public|theological\s+seminary|state)(?:\s+\S+){0,4}\s+librar(?:y|ies)\W*$|^\W*(?:the\s+)?library\W*$|librar(?:y|ies)\s+of\b|^\W*(?:the\s+)?university\s+of\s+\S+\W*$|^\W*at\s+los\s+angeles\W*$|class\s+mark|call\s+n(?:o|umber)|accession|date\s+due|property\s+of|this\s+book\s+is\s+due|master\s+negative|microform|preservation\s+(?:division|department)|genealogy\s+co|^in\s+(?:19|20)\d\d(?:\s+with\b.*)?\s*$|^\W*(?:\S\W*){0,3}$/i;
    let first = s.slice(0, cut);
    // (what Google puts before every book it scanned)
    const google = first.match(/(?:This is a digital copy of a book|Google\s+This is a|Ceci est une copie num[ée]rique|Dies ist ein digitales Exemplar|Esta es una copia digital)[\s\S]{200,14000}?https?:\s*\/\s*\/\s*books\s*\.\s*google\s*\.\s*\w+\s*\/?\s*\S*/i);
    if (google) first = first.slice(google.index + google[0].length);
    const head = first.split('\n').filter((l) => !l.trim() || !STAMP.test(l.trim()));
    s = head.join('\n') + s.slice(cut);
    const own = head.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 160);
    // The title stands on the half-title, on the title page and again and again over the pages: what is said most often
    // of the lines it begins with. Whoever stands after “by” wrote it.
    const letters = (t) => t.toLowerCase().replace(/[^\p{L}]/gu, '');
    const flat = letters(s.slice(0, 900000));
    const said = (t) => flat.split(t).length - 1;
    const HOUSE = /\d{4}|(?:limited|ltd|company|co|press|publish\w*|toronto|london|york|boston|chicago|street|avenue|illustrat\w*|copyright|reserved|edition|volume|vol|author|contents|preface|index|introduction|chapter|library|university|college|society|school)\W*$|^\W*(?:by|author of|with|to|the|and|of|in|printed|published|copyright)\W*$/i;
    const at = own.findIndex((l, i) => i > 0 && /^by\b/i.test(l) && l.length < 60 && !/^by (?:the same|permission|order)/i.test(l) && /^(?:(?:the )?(?:rev|hon|dr|prof|sir|mrs?|miss)\. ?)?\p{Lu}[\p{L} .,'’-]{3,50}$/iu.test(l.replace(/^by\s*/i, '') || own[i + 1] || ''));
    let best = null;
    const all = [];
    for (let i = 0; i < Math.min(own.length, at > 0 ? at : 70); i++) {
      for (let n = 1; n < 5 && i + n <= (at > 0 ? at : own.length); n++) {
        const l = own[i + n - 1];
        if ((HOUSE.test(l) || /^\W*(?:late |author|member|professor|lecturer|formerly|fellow)\b/i.test(l)) && !(n > 1 && /^(?:and|of|in|the|to|with)$/i.test(l)) && !(n === 1 && /^(?:the|in|to)$/i.test(l))) break;
        const t = own.slice(i, i + n).join(' ');
        const k = letters(t);
        if (t.length > 95) break;
        if (k.length < 7 || k.length < 0.6 * t.length || HOUSE.test(l)) continue;
        const c = said(k);
        if (c < 2) break;
        const score = Math.min(c, 40) * Math.min(4, t.split(' ').length) * (at > 0 && at - i - n < 4 ? 2 : 1) * (/^[\p{Lu}\P{L}]+$/u.test(t) ? 1.5 : 1) * (/^(?:chapter|part|book)\b/i.test(t) ? 0.1 : 1);
        all.push({ score, t, k, c });
        if (!best || score > best.score) best = all[all.length - 1];
      }
    }
    // (“INDIANS” over every other page: of “INDIA AND THE INDIANS”)
    for (const q of all) if (best && q.k !== best.k && q.k.includes(best.k) && q.c >= Math.max(2, 0.12 * best.c)) best = { ...q, c: best.c };
    if (best) (story.title = nice(best.t.replace(/^[^\p{L}\p{N}“"«(]+|[^\p{L}\p{N}”"»)!?]+$/gu, ''))), (story.told = true);
    const who = at > 0 ? (own[at].replace(/^by\s*/i, '') || own[at + 1] || '').replace(/,.*$|[.]\s*$/, '') : '';
    if (/^\S+(?: \S+){1,5}$/.test(who) && !HOUSE.test(who) && !/\b(?:and|the|of|general|company)\b/i.test(who)) story.author = nice(who);
    // (none found: its catalogue card may tell, “Reid, David Collins / Industrial reconstruction; …”)
    const k = own.findIndex((l) => /^\p{Lu}\p{L}+, \p{Lu}\p{L}+(?: \p{Lu}[\p{L}.]*)*(?:, \d{4}-(?:\d{4})?)?\.?$/u.test(l));
    if (k >= 0 && !story.author) story.author = own[k].replace(/,? \d{4}.*$/, '').replace(/\.$/, '').split(', ').slice(0, 2).reverse().join(' ');
    if (k >= 0 && !best && own[k + 1] && /^\p{Lu}.{5,80}$/u.test(own[k + 1])) (story.title = own[k + 1].replace(/\s*[;:,.\/].*$/, '')), (story.told = true);
    if (!story.title) {
      const l = own.find((l) => /^\p{Lu}[\p{L} ,'’-]{8,70}$/u.test(l) && l.includes(' ') && !HOUSE.test(l));
      if (l) (story.title = nice(l)), (story.told = true);
    }
  }
  s = s.replace(/^_[ \t]*\n(?=\S)/gm, '_'); // (the sign for slanted type, alone on its line)
  signs = legendOf(s);
  // (what was changed in typing it, and what its signs mean, is no beginning for a book: it goes to the end)
  const told = s.slice(0, 9000).match(/^[ \t]*[[|*{]*[ \t]*(?:Transcriber['’]?s?['’]? (?:Notes?|comments?)|Transcription notes?|Anmerkung(?:en)? (?:zur|des|der) (?:Transkri|Bearbeit)\w*|Notes? (?:du|de) (?:la )?transcri\w+|Not[ae] del? trascri\w+|Notas? del? transcri\w+|Opmerkingen van de bewerk\w+)\b/im);
  if (told) {
    const rest = s.slice(told.index);
    const end = rest.slice(0, 7000).search(/\n[ \t]*\n[ \t]*\n[ \t]*\n/);
    const cut = end > 60 ? end : rest.slice(0, 5000).search(/\n[ \t]*\n[ \t]*\n/);
    if (cut > 60) {
      const note = rest.slice(0, cut).replace(/^[ \t]*[+][-=+]+[+][ \t]*$/gm, '').replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, '$1').replace(/^[ \t]*[[{]|[\]}]\s*$/g, '');
      s = s.slice(0, told.index).replace(/[ \t]*[+][-=+]+[+][ \t]*\s*$/, '') + rest.slice(cut) + '\n\n\n\n\n' + note + '\n';
    }
  }
  // ([=a], [~u], [oe]: letters there was no other way to type)
  if (!/^\s{0,3}\[\^[^\]\s]+\]:/m.test(s) && (s.match(/\[[=~):^'`,."][a-zA-Z]\]/g) || []).length > 2) s = s.replace(/\[([=~):^'`,.])([a-zA-Z])\]/g, (m, a, l) => (l + { '=': '\u0304', '~': '\u0303', ')': '\u0306', ':': '\u0308', '^': '\u0302', "'": '\u0301', '`': '\u0300', ',': '\u0327', '.': '\u0307' }[a]).normalize('NFC'));
  if ((s.match(/\[(?:oe|OE|ae|AE)\]/g) || []).length > 1) s = s.replace(/\[(oe|OE|ae|AE)\]/g, (m, a) => ({ oe: 'œ', OE: 'Œ', ae: 'æ', AE: 'Æ' })[a]);
  // (“Title: …” at its head is no Markdown, but is said there too)
  if (isMarkdown(s, name)) return readMd(/^\s*title:/i.test(s) ? itself(s, story) : s, name, story);
  story.inVerse = /^format:?\s+verse\s*$/im.test(s.slice(0, 3000));
  story.entries = /^format:?\s+collection\s*$/im.test(s.slice(0, 3000));
  s = itself(s, story);
  // pictures that are not here; a chapter's name may stand in their brackets
  s = s.replace(/^[ \t]*\[\s*(?:Illustration|Blank Page|Decoration|Picture|Frontispiece)\b((?:[^[\]]|\[[^[\]]*\]){0,1500})\]/gim, (m, t) => (t.split('\n').map((l) => l.replace(/[.\s]+$/, '').trim()).find((l) => CHAPTER.test(l) || PART.test(l)) || ''));
  s = s.replace(/^[ \t]*\/\*(?: ?[A-Z]{3,})?|\*\/[ \t]*$/gm, '').replace(/\[ln_[^\]\n]{0,24}\]/g, ' | ').replace(/\[para\]/g, '').replace(/\[spk_[^\]\n]{0,40}\] ?(?=(\p{Lu}[\p{Lu}\p{M}]*[.·:] )?)/gu, (m, own) => (own ? '' : '— '));
  if (/&(?:lt|gt|amp);/.test(s) && !/<\/?(?:p|div|br|i|b)\b/i.test(s)) s = s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  {
    // (“[p. 12]”: the page of the printed book, if they count on through the text; else it is said of another)
    const PG = /\[(?:pg|p\.|Pg|[Pp]age|PAGE|S\.|Seite) ?([\divxlc]+)\]/g;
    const nos = [...s.matchAll(PG)].map((m) => +m[1]).filter((n) => n);
    const on = nos.filter((n, i) => i && n - nos[i - 1] === 1).length;
    if (nos.length < 1 || on > 0.6 * (nos.length - 1)) s = s.replace(nos.length > 2 || !nos.length ? PG : /^[ \t]*\[(?:pg|p\.|Pg|[Pp]age) ?[\divxlc]+\][ \t]*$/gm, '');
    s = s.replace(/\{\d{1,4}\}(?=\s*\n)/g, '').replace(/\f/g, '\n\n\n');
  }
  // (two spaces between all words: how some scanners write)
  if ((s.match(/\S {2,3}(?=\S)/g) || []).length > (s.match(/\S (?=\S)/g) || []).length) s = s.replace(/(\S) {2,}(?=\S)/g, '$1 ');
  const t = tongue(s);
  t.lang = declared(story.said, t.lang);
  story.lang = t.lang;
  story.greek = t.greek;
  story.han = !!t.han;
  const unspaced = story.han || t.lang === 'ja'; // (no spaces between its words: a line ends where it is full)

  let lines = s.split('\n').map((l) => l.replace(/\s+$/, ''));
  const quoted1 = byReference(lines, story);
  if (quoted1) {
    story.blocks = quoted1;
    if (!story.title) story.title = nameOf(name);
    return done(story);
  }
  lines = lines.map((l) => l.replace(/\t/g, '    '));
  // (“~Franz.~”: letters set wide, as German books stress a word)
  for (const c of ['~', '+']) if (signs[c] && lines.filter((l) => l[0] === c && /^.[^~+\s][^~+]{0,30}\..\s/.test(l) && l.indexOf(c, 1) > 0).length > 8) lines = lines.map((l) => (l[0] === c ? l.replace(c, '_').replace(c, '_') : l));
  // (a play: every speaker on a line of his own, with a mark before it)
  const marked = story.han ? null : markSpeakers(lines);
  if (marked) lines = marked;
  const first = grouped(lines);
  const { single, blanks, bareLines } = first;
  const { groups, paged } = unpaged(first.groups);
  const usual = median(groups.slice(1).map((x) => x.gap).filter((x) => x > 0)) || 1;

  // how wide the typist's lines were, if there is prose in it
  const own = (ls) => Math.max(...ls.map((l) => l.length));
  const full = groups.map((x) => (x.lines.length > 4 && free(x.lines, own(x.lines) - 1) < 0.21 && own(x.lines) > 44 ? own(x.lines) : 0));
  const proses = full.filter(Boolean);
  let W = single ? 0 : proses.length > 1 || (proses.length && groups.length < 30) ? [...proses].sort((a, b) => a - b)[Math.floor(proses.length * 0.6)] : 0;
  if (!W && !single) {
    // (only short ones: their lines are full too, but for the last)
    const l = groups.flatMap((x) => x.lines.slice(0, -1).map((q) => q.length)).sort((a, b) => a - b);
    const most = l[Math.floor(l.length * 0.97)];
    if (l.length > 24 && most > 54 && l.filter((q) => q > most - 13).length > 0.8 * l.length) W = most;
  }
  const wide = W || Math.max(40, [...groups.flatMap((x) => x.lines.map((l) => l.length))].sort((a, b) => a - b)[Math.floor(lines.filter((l) => l.trim()).length * 0.97)] || 70);
  // (and in this part of it: notes are often set wider than the text)
  const near = (i) => {
    if (!W) return 0;
    const l = [];
    for (let d = 1; d < 40 && l.length < 7; d++) for (const q of [i - d, i + d]) if (full[q]) l.push(full[q]);
    return l.length > 2 ? Math.min(W, median(l)) : W;
  };
  /** Lines ended on purpose? 1: yes, 0: no, ½: can't be told by themselves. */
  const ended = (ls, i) => {
    if (ls.length < 2 || unspaced) return 0;
    if (ls.some((l, k) => k + 1 < ls.length && /\p{Ll}[-¬]$/u.test(l) && /^\s*\p{Ll}/u.test(ls[k + 1]))) return 0; // (a word cut in two)
    // (long verses that go on, set in, on a second line)
    const insets = ls.map((l) => l.match(/^ */)[0].length);
    const least = Math.min(...insets);
    const starts = ls.filter((l, k) => insets[k] < least + 2);
    if (insets[0] < least + 2 && starts.length > 1 && starts.length < ls.length && insets.every((q) => q < least + 2 || q > least + 2) && starts.every((l) => /^\s*[„“"‘'(\[_—-]*\p{Lu}/u.test(l)) && ls.every((l, k) => insets[k] < least + 2 || ls[k - 1].length > 0.72 * wide)) return 1;
    const most = own(ls);
    const caps = ls.slice(1).filter((l) => /^\s*[„“"‘'(\[_—-]*[\p{Lu}\p{N}]/u.test(l)).length / (ls.length - 1);
    const w = near(i);
    if (w) {
      if (free(ls, w - 1) < 0.5) return 0;
      if (caps >= 0.8) return 1;
      if (ls.length > 3) return free(ls, most - 1) >= (caps > 0.3 ? 0.35 : 0.5) || most < 0.66 * w ? 1 : 0;
      return most < 0.66 * w ? 1 : 0.5;
    }
    if (most > 100) return 0;
    return caps >= 0.7 || free(ls, most - 1) >= 0.2 || most < 66 ? 1 : 0.5;
  };

  const talks = marked ? (x) => x.lines[0].startsWith(SPEAKS) : null;
  const list = contentsOf(groups, 0);
  const said = new Set(); // groups that are the list
  if (list) for (const l of list.lists) for (let i = l.from; i < l.to; i++) said.add(i);
  const named = list && list.heads.size > 2 ? list.heads : null;
  const isHead = (x, i) => {
    if (said.has(i)) return 0;
    if (named && named.has(i)) return named.get(i);
    if (x.lines.length > 1 && x.lines.length < 5 && !story.han && x.lines.every((l) => l.trim().length < 76)) {
      const by = x.lines.map((l) => l.trim()).find((l) => (PART.test(l) && !sentence(l)) || CHAPTER.test(l) || ORDINAL.test(l));
      if (by && !(talks && talks(x))) return PART.test(by) ? 1 : 2;
    }
    if (x.lines.length > 3) return 0;
    const one = plain(x);
    if (one.length > 110 || BREAK.test(one)) return 0;
    if (story.han && /^[一二三四五六七八九十百]{1,4}[、.．]\s*[^，。；：！？]{1,20}$/.test(one) && x.lines.length === 1) return 3;
    if (story.han) return one.length < 46 && HANHEAD.test(one) && !/[，。；！？]$/.test(one) ? (HANPART.test(one) ? 1 : 2) : x.lines.length === 1 && one.length < 22 && !/[，。；：！？、」]/.test(one) && groups[i + 1] && plain(groups[i + 1]).length > 40 ? 3 : 0;
    if (talks && talks(x)) return 0;
    // (“_Vor dem Thor._”: slanted, by itself, after a wide gap)
    if (x.lines.length === 1 && x.gap >= Math.max(4, usual + 2) && /^\s*_[^_]{3,60}_\s*$/.test(x.lines[0])) return 2;
    if (PART.test(one) && !/[,;]$/.test(one) && !sentence(one)) return 1;
    if (CHAPTER.test(one) || ORDINAL.test(one)) return 2;
    if (paged) return SOLO.test(one) && x.lines.length === 1 ? 2 : 0;
    if (NUMERAL.test(one) && (x.gap > usual || !single || bareLines)) return 2;
    if (SOLO.test(one) && x.lines.length === 1) return 2;
    if (/[.,;:]$/.test(one) && !/^\p{Lu}+[\p{Lu}\s'’,-]*\.$/u.test(one)) return 0;
    if (bareLines) {
      // (a short line between long ones, that is no sentence)
      const [a, b] = [groups[i - 1], groups[i + 1]];
      if (x.lines.length > 1 || one.length > 60 || !/^[\p{Lu}\d]/u.test(one) || !b || /[!?…]$/.test(one)) return 0;
      if (plain(b).length > 90 && (!a || plain(a).length > 90)) return 3;
    }
    const apart = x.gap > usual && x.gap >= 2;
    // (with a list of its chapters at hand, nothing else is guessed at)
    if (named) return 0;
    const nx = groups[i + 1];
    if (one.split(' ').length < 5 && x.gap <= usual + 1 && (!nx || nx.gap > 3) && i && plain(groups[i - 1]).length > 200) return 0; // (who signs it)
    if (capsShare(one) > 0.9 && one.length > 3 && /\p{L}{3}/u.test(one) && !/[a-zß]/.test(one) && (apart || x.lines.length === 1) && !(/[!?]\W*$/.test(one) || /^[“"„«]/.test(one))) return 2;
    const next = groups.slice(i + 1, i + 4);
    if (apart && x.lines.length === 1 && one.length < 60 && next.length && next[0].gap > 0 && /^[\p{Lu}\d„“"]/u.test(one) && !/[!?]["”]$/.test(one) && !/^[“"„«].*[”"“»]$/.test(one) && next.reduce((n, q) => n + q.lines.join('').length, 0) > 160) return 3;
    return 0;
  };
  const kinds = groups.map(isHead);
  // (a loose guess is only worth something if the text does it again and again)
  if (kinds.filter((k) => k === 3).length < 3 && !named) kinds.forEach((k, i) => k === 3 && (kinds[i] = 0));

  const i0 = frontOf(story, groups, kinds, said, single);
  const poor = (x) => !/\p{L}{3}/u.test(x) || (x.match(/[^\p{L}\s.,’'—–-]/gu) || []).length > 0.12 * x.length || (x.match(/(?<!\p{L})\p{L}{1,2}(?!\p{L})/gu) || []).length > 0.4 * x.split(' ').length;
  if (!story.title || (paged && poor(story.title))) {
    // (a scan begins with whatever was on its first pages: the first words in capitals that are words)
    const big = paged && groups.slice(0, 70).map(plain).find((q) => q.length > 7 && q.length < 80 && capsShare(q) > 0.9 && !poor(q) && !/LIBRARY|UNIVERSITY|PRESS|PRINTE|COPYRIGHT|EDITION/.test(q));
    story.title = big ? nice(big) : nameOf(name);
  }

  // the old title page: short lines, one under the other, before anything is told; and what stands after the end
  const plate = new Set();
  const small = (i) => groups[i] && !said.has(i) && plain(groups[i]).length < 130 && !(named && named.has(i)) && !(talks && talks(groups[i]));
  const tells = (i) => !!groups[i] && plain(groups[i]).length > 180;
  const strong = (i) => kinds[i] && (CHAPTER.test(plain(groups[i])) || ORDINAL.test(plain(groups[i])) || [1, 2, 3, 4].some((q) => tells(i + q) || (groups[i + q] && groups[i + q].lines.length > 3)) && (SOLO.test(plain(groups[i])) || PART.test(plain(groups[i])) || NUMERAL.test(plain(groups[i]))));
  {
    let e = i0;
    while (e < Math.min(groups.length, i0 + 30) && (small(e) || said.has(e)) && !strong(e)) e++;
    // (the last of them may be the name of what follows)
    if (e < groups.length && !strong(e) && kinds[e - 1]) e--;
    if (!story.fronted && e - i0 > 1 && (strong(e) || tells(e) || tells(e + 1)) && !story.han) for (let i = i0; i < e; i++) if (!said.has(i)) plate.add(i);
    let z = groups.length - 1;
    while (z > i0 && (small(z) || said.has(z)) && !strong(z) && groups.length - z < 12) z--;
    for (let i = z + 1; i < groups.length; i++) if (kinds[i]) plate.add(i);
  }
  const { blocks } = story;
  const levels = [1, 2, 3].filter((q) => kinds.some((k, i) => k === q && i >= i0));
  const join = joiner(s, t.lang);
  const say = (x) => inline(tidy(x, t.lang));
  // German: “Schul--und Hofmeister”, where “Schul” is no word by itself
  let alone = null;
  const lone = (w) => {
    alone ||= new Set(s.replace(/\p{L}+\s*--?\s*(?:und|oder)/gu, ' ').match(/(?<![\p{L}-])\p{L}{3,}(?![\p{L}-])/gu) || []);
    return !alone.has(w);
  };
  const texts = (x) => (/^de/.test(t.lang) && /-+ ?(?:und|oder) /.test(x) ? x.replace(/(\p{L}{3,})(?:--| - )(und|oder) (?=\p{L})/gu, (m, w, u) => (lone(w) ? `${w}- ${u} ` : m)) : x);
  let quiet = false;
  let play = null; // (mostly verse?)
  if (talks) {
    const many = groups.filter((x) => talks(x) && x.lines.length > 2);
    const total = many.reduce((n, x) => n + capitals(x.lines.slice(1), t.lang), 0);
    play = total > 3 * many.length ** 0.5 || (total > -many.length && many.filter((x) => ended(x.lines.slice(1), groups.indexOf(x)) === 1).length > 0.35 * many.length);
  }
  // (how far in speeches stand: what stands much further in goes on in another's line)
  const usualIn = talks ? median(groups.flatMap((x, i) => (talks(x) ? (x.lines.length > 1 ? x.lines.slice(1) : (groups[i + 1] || { lines: [] }).lines).slice(0, 3) : []).map((l) => l.match(/^ */)[0].length))) || 0 : 0;
  let speaks = false; // (his name stood alone, what he says is in the next group)
  const isVerse = groups.map((x, i) => (said.has(i) || kinds[i] || (talks && talks(x)) || /^\s*\[(?:\d{1,4}|[a-z*†‡]|Footnote[^\]]*)[\]:]/.test(x.lines[0]) ? 0 : null));
  // (a poem's lines begin with capitals, whatever the line before them ends with: that says more than how long they are)
  const caps = groups.map((x, i) => (isVerse[i] === null ? capitals(x.lines, t.lang) : 0));
  // (in a book of prose two such lines are chance)
  const inProse = caps.filter((c) => c < -3).length > 4 * caps.filter((c) => c > 6).length;
  isVerse.forEach((v, i) => v === null && (isVerse[i] = caps[i] > (inProse ? 8 : 3.5) ? 1 : caps[i] < -3 ? 0 : ended(groups[i].lines, i)));
  const beside = (i, by) => {
    for (let q = i + by, n = 0; groups[q] && n < 4; q += by, n++) if (Math.abs(caps[q]) > 3) return caps[q];
    return 0;
  };
  isVerse.forEach((v, i) => {
    const x = groups[i];
    if (v === 1 || said.has(i) || kinds[i] || Math.abs(caps[i]) > 3 || (talks && talks(x)) || x.lines.length < 2) return;
    const [a, b] = [beside(i, -1), beside(i, 1)];
    if (caps[i] >= 0 && a >= 0 && b >= 0 && a + b > 3) isVerse[i] = 1;
  });
  // (as long as a verse gets here: one line by itself may be one)
  const spans = groups.flatMap((x, i) => (caps[i] > 3.5 || (talks && talks(x) && capitals(x.lines.slice(1), t.lang) > 3.5) ? x.lines.slice(talks && talks(x) ? 1 : 0).map((l) => l.trim().length) : [])).sort((a, b) => a - b);
  const longest = spans[Math.floor(spans.length * 0.97)] || 0;
  // (two or three lines that could be either are what stands beside them)
  const surely = isVerse.map((v, i) => v === 1 && groups[i].lines.length > 1);
  isVerse.forEach((v, i) => v === 0.5 && (isVerse[i] = surely[i - 1] || surely[i + 1] ? 1 : 0));
  let counted = 0;
  const verses = (ls, gap) => {
    const least = talks ? Math.min(usualIn, ...ls.map((l) => l.match(/^ */)[0].length)) : Math.min(...ls.map((l) => l.match(/^ */)[0].length));
    let before = null;
    ls.forEach((l, k) => {
      const inset = l.match(/^ */)[0].length;
      let cnt = l.match(/^(.*\S)\s{2,}(\d{1,5})$/);
      // (“have earn’d395”: the count from the margin, stuck to the line)
      const glued = !cnt && l.match(/^(.*[\p{L}\p{P}])(\d{1,4})$/u);
      if (glued && +glued[2] % 5 === 0 && +glued[2] > 0 && (+glued[2] <= 30 || (+glued[2] > counted && +glued[2] <= counted + 60))) cnt = glued;
      if (cnt) counted = +cnt[2];
      const text = (cnt ? cnt[1] : l).trim();
      // (a line too long for the typist goes on, set in, on the next; or not set in, but in small letters among capitals)
      const rest = /^\p{Ll}/u.test(text) && ls.length > 3 && capitals(ls, t.lang) > 3.5;
      if (before && (rest || inset >= before.inset + 2) && before.len + 1 + firstWord(l) > wide - 1 && before.len > 0.7 * wide) {
        before.b.runs = say(texts((before.text += ' ' + text)));
        before.len = l.length;
        return;
      }
      const b = { k: 'p', cls: 'verse', in: Math.min(4, Math.round((inset - least) / (talks && inset - least > 11 ? 2 : 3))), gap: k === 0 && gap, runs: say(texts(text)), ...(cnt && { no: cnt[2] }) };
      blocks.push(b);
      before = { inset, len: l.length, text, b };
    });
  };
  for (let i = i0; i < groups.length; i++) {
    if (said.has(i)) continue;
    let x = groups[i];
    const one = plain(x);
    const prev = blocks[blocks.length - 1];
    if (BREAK.test(one)) {
      quiet = blocks.length > 0 && prev.k !== 'hr';
      if (quiet) blocks.push({ k: 'hr' });
      continue;
    }
    if (plate.has(i)) {
      // (as it stood, each line by itself)
      const own = x.lines.reduce((a, l, k) => (k && /^\s*\p{Ll}/u.test(l) && x.lines[k - 1].length > 0.8 * wide ? (a[a.length - 1] += ' ' + l.trim()) : a.push(l.trim()), a), []);
      own.forEach((l, k) => blocks.push({ k: 'p', align: 'center', gap: !k && blocks.length > 0, runs: say(l) }));
      continue;
    }
    if (kinds[i]) {
      const joined = prev && prev.k === 'h' && !prev.speaker && (prev.lvl0 < kinds[i] || (prev.lvl0 === kinds[i] && !(prev.toc && named && named.has(i)) && !CHAPTER.test(one)) || NUMERAL.test(prev.one) || (CHAPTER.test(prev.one) && prev.one.length < 18));
      // “CHAPTER I. Down the Rabbit-Hole”: its number, and its name
      const m = x.lines.length > 1 && (CHAPTER.test(x.lines[0].trim()) || NUMERAL.test(x.lines[0].trim())) ? [x.lines[0].trim(), x.lines.slice(1).map((l) => l.trim()).join(' ')] : one.match(/^((?:CHAPTER|Chapter|KAPITEL|Kapitel|BOOK|Book|PART|Part) (?:[IVXLCDM]+|\d+))[.:—–-]+\s*(\S.+)$/)?.slice(1);
      const depth = levels.indexOf(kinds[i]);
      const bits = m || [one];
      bits.forEach((b, q) => blocks.push({ k: 'h', lvl: 0, lvl0: kinds[i], one: b, depth, open: !joined && !q, join: !!joined || q > 0, ...(named && named.has(i) && { toc: true }), runs: say(b.replace(/(?<=\p{L}{2})\.$/u, '')) }));
      continue;
    }
    if (speaks || (talks && talks(x))) {
      if (talks(x)) {
        const [who, act] = x.lines[0].slice(1).split('\u0002');
        blocks.push({ k: 'h', speaker: 1, lvl: 1, open: false, runs: [...say(who.trim()), ...(act ? [{ t: '\u0002', s: 0 }, ...say(act)] : [])] });
        if ((speaks = x.lines.length === 1)) continue;
        x = { ...x, lines: x.lines.slice(1), inset: Math.min(...x.lines.slice(1).map((l) => l.match(/^ */)[0].length)) };
      } else speaks = false;
      const c = capitals(x.lines, t.lang);
      const v = x.lines.length === 1 ? play && x.lines[0].trim().length <= Math.max(longest, 0.6 * wide) : c > (play ? 2 : 6) || (c > -2 && (ended(x.lines, i) === 1 || (play && (c > 0 || ended(x.lines, i) > 0))));
      if (v) {
        verses(x.lines, false);
        continue;
      }
    } else if (isVerse[i] === 1 && !tableOf(x.lines) && !(x.lines.length > 1 && x.lines.filter((l) => /^\s*(?:\d{1,3}[.)]|[-*•–])\s+\S/.test(l)).length > 1 && /^\s*(?:\d{1,3}[.)]|[-*•–])\s/.test(x.lines[0]))) {
      verses(x.lines, prev?.cls === 'verse');
      continue;
    } else if (x.lines.length === 1 && !single && !kinds[i] && (([i - 1, i + 1].filter((q) => isVerse[q] === 1).length === 2 && one.length < 0.7 * wide) || (beside(i, -1) > 3 && beside(i, 1) > 3 && one.length <= longest && /^[“"‘'(—]*\p{Lu}/u.test(one)))) {
      verses(x.lines, prev?.cls === 'verse');
      continue;
    }
    // a list, an item to a line
    const point = /^\s*(\d{1,3}[.)]|[-*•–])\s+(?=\S)/;
    if (x.lines.length > 1 && point.test(x.lines[0]) && x.lines.filter((l) => point.test(l)).length > 1) {
      const items = [];
      for (const l of x.lines) point.test(l) || !items.length ? items.push([l]) : items[items.length - 1].push(l);
      const least = Math.min(...items.map((q) => q[0].match(/^ */)[0].length));
      for (const q of items) {
        const [, no] = q[0].match(point);
        blocks.push({ k: 'p', cls: 'item', in: Math.min(3, Math.round((q[0].match(/^ */)[0].length - least) / 3)), runs: [{ t: /\d/.test(no) ? no.replace(')', '.') + ' ' : '— ', s: 0 }, ...say(texts(join([q[0].replace(point, ''), ...q.slice(1).map((l) => l.trim())], false)))] });
      }
      continue;
    }
    const rows = !story.han && tableOf(x.lines);
    if (rows) {
      const num = (c) => /^[\d.,%$€£+–-]*$/.test(c);
      const head = rows[0].every((c) => !c || !num(c)) && rows.slice(1).some((r) => r.some((c) => c && num(c)));
      blocks.push({ k: 'table', rows: rows.map((r, n) => r.map((c) => ({ runs: c ? say(c) : [], head: head && !n }))) });
      continue;
    }
    let text = join(x.lines.map((l) => l.trim()), unspaced);
    const sec = text.match(/^\*(\d{1,4})\*\s+(?=\S)/);
    if (sec) text = text.slice(sec[0].length);
    const trims = x.lines.map((l) => l.trim());
    const quote = !single && x.inset >= 3 && blanks > 0.06 && groups.filter((q) => q.inset < 2).length > groups.length / 2 && trims.length > 1;
    const right = (!single && x.lines.length < 3 && x.inset > wide * 0.42) || (trims.length === 1 && trims[0].length < 60 && /^\p{Lu}[\p{L} .]{1,30}, (?:(?:den|am|the|le) )?\d{1,2}\.? ?(?:th|st|nd|rd)? ?[\p{L}\d.]+,? \d{4}\.?$/u.test(trims[0]));
    const runs = say(texts(text));
    if (sec) runs.unshift({ t: sec[1], s: SUP | LNUM, sec: 1 }, { t: '\u2009', s: 0, sec: 1 });
    blocks.push({ k: 'p', cls: quote ? 'quote' : undefined, align: right ? 'right' : undefined, gap: !quiet && x.gap > usual + 1 && x.gap >= 3 && blocks.length > 0, runs });
    quiet = false;
  }
  return done(story);
}

const nameOf = (name) => nice(name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim()) || 'Untitled';

/** Its title and author, if it begins with them. Returns the group the text begins with. */
function frontOf(story, groups, kinds, said, single) {
  let i0 = 0;
  const { told } = story;
  const begins = (i) => PART.test(groups[i].lines[0].trim()) || CHAPTER.test(groups[i].lines[0].trim()) || SOLO.test(groups[i].lines[0].trim()) || NUMERAL.test(groups[i].lines[0].trim());
  const list = [...said].sort((a, b) => a - b)[0];
  const firstHead = kinds.findIndex((k, i) => k && begins(i));
  const lim = list > 0 && list < 14 ? list : firstHead > 0 && firstHead < 9 ? firstHead : Math.min(3, groups.length);
  for (let i = 0; i < lim; i++) {
    const one = plain(groups[i]);
    if (one.length > 140 || groups[i].lines.length > 5 || (groups[i].lines.length === 1 && single && one.length > 90)) break;
    if (told && !norm(one).includes(norm(story.title)) && norm(one) !== norm(story.author)) break;
    let by = one.match(/^(?:by|von|par|di|de|von|written by|του|τοῦ)\s+(.{3,60})$/i) || one.match(/^(?:an? )?(?:\p{L}+ ){0,2}(?:novel(?:la)?|roman(?:ce)?|novelle|erzählung(?:en)?|stor(?:y|ies)|tales?|poems?|gedichte|comedy|tragedy|play|trauerspiel|lustspiel|schauspiel|romanzo|novela) (?:by|von|de|di|par) (\p{L}.{2,60})$/iu);
    // (“A Novel”, “Roman”: what kind of book it is, between its name and whose it is)
    if (/^(?:an? )?(?:\p{L}+ ){0,2}(?:novel(?:la|ette)?|romance|roman|novelle|erzählung(?:en)?|stor(?:y|ies)|tales?|poems?|gedichte|comedy|tragedy|play|drama|trauerspiel|lustspiel|schauspiel|memoir|biography|nouvelles?|romanzo|novela|cuentos)(?: (?:in|en) \p{L}+ (?:acts|parts|volumes|actes|parties))?(?: by)?\.?$/iu.test(one) && i && !kinds[i]) {
      story.subtitle ||= nice(one);
      i0 = i + 1;
      continue;
    }
    if (!by && !story.title && !story.author && groups[i].lines.length < 4) {
      // “The Hill Road / by Anna Corrie”, in one
      const m = groups[i].lines.length > 1 ? groups[i].lines.map((l) => l.trim()).join('\n').match(/^([\s\S]{2,90}?)\n(?:by|von|par|written by)\s+(\p{Lu}.{2,60})$/iu) : one.match(/^(.{2,70}?),? (?:by) (\p{Lu}[\p{L}.'’-]*(?: \p{Lu}[\p{L}.'’-]*){1,3})$/u);
      if (m) {
        story.title = nice(m[1].replace(/\n/g, ' '));
        story.author = nice(m[2]);
        i0 = i + 1;
        continue;
      }
    }
    const [ti, wo] = [norm(story.title), norm(one)];
    if (story.title && wo && (ti.includes(wo) || wo.includes(ti))) i0 = i + 1;
    else if (by && !story.author) {
      story.author = nice(by[1]);
      i0 = i + 1;
    } else if (by && (norm(by[1]) === norm(story.author) || norm(story.author).split(' ').filter((w) => w.length > 2).every((w) => norm(by[1]).includes(w)))) i0 = i + 1;
    else if (story.author && wo && (wo === norm(story.author) || norm(story.author).includes(wo))) i0 = i + 1;
    else if (/^(?:by|von|par)$/i.test(one)) i0 = i + 1;
    else if (/^\W*(?:\p{L}+\W+){0,3}(1[5-9]\d\d|20[0-2]\d)\W*$/u.test(one) && !/^\p{L}+,/u.test(one) && one.length < 34) {
      story.year = story.year || +one.match(/(1[5-9]\d\d|20[0-2]\d)/)[1];
      i0 = i + 1;
    } else if (!story.title && (firstHead > 0 || groups[i + 1]?.gap > 0) && (!/[.;,]$/.test(one) || (i === 0 && one.length < 50 && /^[^.;]+\.$/.test(one) && groups[1] && plain(groups[1]).length < 90)) && one.length < 100) {
      story.title = nice(one);
      i0 = i + 1;
    } else if (i0 === i && !story.author && !story.nobody && story.title && one.length < 50 && !kinds[i] && /^(?:\p{Lu}[\p{L}.'’-]*(?:\s+|$)|(?:of|von|van|de|der|di|da|du|le|la) ){2,6}$/u.test(one) && !/^(?:My|Dear|Sir|The|Der|Die|Das|Le|La|Il|In|To|An)\b/.test(one)) {
      story.author = nice(one);
      i0 = i + 1;
    } else break;
  }
  return i0;
}

/** Notes to their places, and which headings begin a page. */
function done(story) {
  noSmallPrint(story);
  gatherNotes(story);
  closeUp(story);
  noTitleLines(story);
  slanted(story);
  oldPages(story);
  noEnd(story);
  open(story);
  asPlay(story);
  counted(story.blocks);
  // (where “_” is the sign for letters set wide)
  if (signs._ !== I) for (const b of [...story.blocks, ...[...story.notes.values()].flat()]) for (const r of b.runs || []) if (r.s & I && !(b.cls === 'stage')) r.s = (r.s & ~I) | signs._;
  signs = USUAL;
  return story;
}
/** Which headings begin a page: chapters of a page or more, not the numbers over short pieces. */
export function open(story) {
  const { blocks } = story;
  const deep = Math.max(0, ...blocks.map((b) => (b.k === 'h' && b.open ? b.depth : 0)));
  const heads = blocks.map((b, i) => (b.k === 'h' && b.open ? i : -1)).filter((i) => i >= 0);
  const size = (a, b) => blocks.slice(a, b).reduce((n, x) => n + (x.runs || []).reduce((m, r) => m + (r.t ? r.t.length : 0), 0), 0);
  const long = heads.map((h, k) => size(h, heads[k + 1] ?? blocks.length));
  // (a name over each part, that nobody called a chapter, must have more to stand over)
  const weak = heads.filter((h) => blocks[h].lvl0 === 3).length > heads.length / 2;
  if (heads.length > 6 && median(long) < (weak ? 6000 : 1500)) {
    for (const h of heads) {
      if (blocks[h].depth < deep) continue;
      blocks[h].open = false;
      blocks[h].lvl = 1;
      for (let k = h + 1; blocks[k] && blocks[k].join; k++) blocks[k].lvl = 1;
    }
  }
}

/** SHOUTED titles in ordinary letters. */
export function nice(s) {
  const t = s.replace(/_/g, '').replace(/\s+/g, ' ').replace(/(?<=\p{L}{2})[.,]$/u, '').trim();
  if (capsShare(t) < 0.9 || t.length < 5) return tidy(t);
  const small = /^(?:a|an|and|as|at|by|for|in|of|on|or|the|to|with|und|der|die|das|von|zu|et|de|du|la|le|les)$/;
  return tidy(t.toLowerCase().split(' ').map((w, i) => (i && small.test(w) ? w : /^[ivxlcdm]+\.?$/.test(w) && w.length > 1 ? w.toUpperCase() : w.replace(/^([^\p{L}]*)(\p{L})/u, (m, a, b) => a + b.toUpperCase()))).join(' '));
}
