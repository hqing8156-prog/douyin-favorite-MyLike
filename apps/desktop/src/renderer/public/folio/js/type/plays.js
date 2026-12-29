// Plays and poems. Every library writes them another way: the speaker on a line of his own, in capitals, or before his first
// words, or as “Τρ.”; the lines numbered one by one, or every fifth, or by “5.3” (the third from line 5 on); two halves of a
// line shared by two speakers; strophes marked at a line's end. Here all of that becomes one thing, the same all through a
// book and from one book to the next:
//   verse   { k: 'p', cls: 'verse', who?, sig?, first?, no?, shift?, in, runs }   who: speaks from here on, sig: cut short (ΣΩ.),
//                                                                 first: he hasn't been named before; no: the line's number, every fifth;
//                                                                 shift: it goes on where the line before it left off
//   prose   { k: 'p', who?, play: 1, runs }
//   what is done, not said   { k: 'p', cls: 'stage', runs }        a strophe's name   { k: 'p', cls: 'strophe', runs }
// How they look is the compositor's business (compose.js: manner, rowsOf).

import { castOf } from './casts.js';
import { I } from './faces.js';
import { restore } from './scenes.js';

export const flat = (s) => s.normalize('NFD').replace(/[\p{M}\s.,:·'’()\[\]〈〉⟨⟩<>_*-]+/gu, '').toLowerCase().replace(/ς/g, 'σ');
export const wordsOf = (runs) => (runs || []).map((r) => (r.br ? ' ' : r.t || '')).join('');

// ------------------------------------------------------------------ verse or prose
/**
 * Do these lines begin like verse? How much likelier that is than prose (a logarithm, 0: no telling), from the lines that
 * begin with a capital although the one before them ended no sentence. (German prose has capitals everywhere.)
 */
export function capitals(lines, lang = 'en') {
  const prose = /^de/.test(lang) ? 0.36 : 0.12;
  let sum = 0;
  for (let k = 1; k < lines.length; k++) {
    if (/[.!?…][”"’'»)\]]*\s*(?:\d+|\[\w+\])?\s*$/.test(lines[k - 1])) continue;
    const c = lines[k].match(/^[\s“"‘'«„(\[—–-]*(\p{L})/u);
    if (!c || c[1].toLowerCase() === c[1].toUpperCase()) continue;
    sum += c[1] === c[1].toLowerCase() ? Math.log(0.06 / (1 - prose)) : Math.log(0.94 / prose);
  }
  return sum;
}

// ------------------------------------------------------------------ names
const NOT_NAMES = /^(?:ACT|SCENE|SCÈNE|ACTE|AKT|SZENE|AUFTRITT|AUFZUG|CHAPTER|BOOK|PART|CANTO|THE END|END|FINIS|CURTAIN|PROLOGUE|EPILOGUE|CONTENTS|INTRODUCTION|NOTES?|PREFACE|ARGUMENT|DRAMATIS|PERSONS|CHARACTERS|PERSONEN|PERSONNAGES|CHAP|SECT|SECTION|FIG|VOL|LIB|CAP|CH|OBS|EX|PROP|DEF|TABLE|PLATE|ITEM|[IVXLCDM]+)\b|^\S+ (?:Akt|Act|Acte|Aufzug|Auftritt|S[cz]ene|Scène|Handlung|Teil|Theil|Buch|Kapitel|Book|Part|Canto|Gesang)\b|^(?:scena|akt|osoby|prolog|epilog|epilogo|pr[oó]logo|didaskalia|odsłona|výstup|jednání|dějství|osoby|escena|acto|jornada|personajes|personas|atto|personaggi|personagens|cena|ato|kohtaus|näytös|henkilöt|scen|akten|personerna|toneel|bedrijf|personen|felvonás|szín|személyek)\b|^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonnabend|sonntag|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|january|february|march|april|may|june|july|august|september|october|november|december|januar|februar|märz|mai|juni|juli|oktober|dezember)\b|^(?:ingredients?|method|directions|preparation|instructions|serves|makes|zutaten|zubereitung|ingrédients|préparation|note|warning|tip|example|figure|question|answer|summary|abstract|references|address|phone|e-?mail|date|subject|from|to|cc|re)$/iu;
const TITLES = /^(?:Mr|Mrs|Ms|Dr|St|Messrs|Mme|Mlle|Prof|Rev|Hon|Sir|Vol|Fig|No|Cf|Ib|Ibid|Op|Cit|Ed|Eds|Tr|Trans|I|II|III|IV|V|VI|VII|VIII|IX|X|XI|XII)$/;
/** ΤΡΟΦΟΣ, NURSE → Τροφος, Nurse: it is set in small capitals. */
export function nameOf(s) {
  const t = s.replace(/[_*〈〉⟨⟩<>[\]]/g, '').replace(/\s+/g, ' ').trim().replace(/[.:,;·]+$/, '');
  if (/\p{Ll}/u.test(t)) return t;
  return t.toLowerCase().replace(/(^|[\s'’(-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).replace(/σ(?=$|[\s,.)])/g, 'ς').replace(/(?<=\S )(Of|The|And|To|In|A|An|Von|Der|Die|Das|De|Du|Des|La|Le|Et|Und)(?= )/g, (w) => w.toLowerCase());
}

/**
 * Short names for long ones: “Τρ.” is Τροφός, “Strep.” Strepsiades. full: the names written out in this book, { n, at (where),
 * count (how often he speaks, if known) }; story: a Greek play that is known brings its own. → (short, place) => name
 */
// (“XO.”, “ФІ.”, “KA.”: read by a machine as Latin or Russian letters)
const LIKE = { a: 'α', t: 'τ', e: 'ε', A: 'Α', B: 'Β', E: 'Ε', Z: 'Ζ', H: 'Η', I: 'Ι', K: 'Κ', M: 'Μ', N: 'Ν', O: 'Ο', P: 'Ρ', T: 'Τ', Y: 'Υ', X: 'Χ', Ф: 'Φ', І: 'Ι', а: 'α', o: 'ο', p: 'ρ', v: 'ν', і: 'ι', 1: 'Ι' };
const greekish = (s) => (/^[xX]\.?$/.test(s.trim()) ? 'ΧΟ.' : /^[A-ZФІ]{1,2}\p{Ll}?1?\.?$/u.test(s.trim()) || /^Ф1/.test(s) || (/[A-Za-zФІі1]/.test(s) && /\p{Script=Greek}/u.test(s) && s.length < 6) ? [...s].map((c) => LIKE[c] || c).join('') : s);
/** How many letters must be changed to make one word of the other. */
function near(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let k = 1; k <= b.length; k++) next[k] = Math.min(row[k] + 1, next[k - 1] + 1, row[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// (the two halves of the Seven's chorus; Danaus's daughters and the men who come for them)
const GROUPS = { εξ: 'Ἐξάγγελος', εξα: 'Ἐξάγγελος', ημ: 'Ἡμιχόριον', ημιχ: 'Ἡμιχόριον', δαδ: 'Δαναΐδες', αιγ: 'Αἰγύπτιοι' };
export function longNames(full, story = null) {
  const cast = story && story.lang === 'grc' ? castOf(story) : null;
  const known = [];
  for (const x of [...(cast ? cast.names : []), ...full]) {
    const n = x.n ?? x;
    const k = flat(n);
    // (“ΧΟ.” is no name written out, if the play has one that goes on)
    if (cast && k.length < 6 && !cast.names.some((c) => flat(c.n) === k) && cast.names.some((c) => flat(c.n).startsWith(k))) continue;
    if (cast && k in GROUPS) continue;
    // (Κλυταιμνήστρα is Κλυταιμήστρα)
    if (cast && k.length > 5 && !cast.names.some((c) => flat(c.n) === k) && cast.names.some((c) => near(flat(c.n), k) < 3)) continue;
    if (k && !known.some((y) => y.k === k)) known.push({ n, k, at: x.at ?? 0, count: x.count || 0, words: n.split(' ').map(flat).filter(Boolean) });
  }
  const memo = new Map();
  const long = (short, at = Infinity) => {
    if (cast) short = greekish(short);
    // (Πα.α, ΧΟ. β: the first of them, the second)
    const nth = short.match(/^(.{2,}?)[.\s]+([αβγδΑΒΓΔ]|[12345])[΄'’ʹ.]?$/u);
    if (nth && !known.some((x) => x.k === flat(short))) return `${long(nth[1], at)} ${/\d/.test(nth[2]) ? 'αβγδε'[+nth[2] - 1] : nth[2].toLowerCase()}ʹ`;
    const k = flat(short);
    if (memo.has(k)) return memo.get(k);
    // (ΧΟΡΟΣ is the chorus, though it is one of old men)
    const word = known.find((x) => x.words.length > 1 && x.words[0] === k);
    if (cast && word && !known.some((x) => x.k === k)) {
      memo.set(k, word.n.split(' ')[0].normalize('NFD').replace(/\u0300/g, '\u0301').normalize('NFC'));
      return memo.get(k);
    }
    const same = known.find((x) => x.k === k);
    // (ALTE is not ALTER BAUER: what stands in capitals is written out, if it is no more than a few letters)
    if (!cast && !same && k.length > 3 && !/\p{Ll}/u.test(short)) {
      memo.set(k, nameOf(short));
      return memo.get(k);
    }
    // its beginning; or letters of it in their order (Κλ. of Κλυταιμήστρα, Οδ., Πρβ.)
    let hit = same ? [same] : known.filter((x) => k.length < x.k.length && x.k.startsWith(k));
    if (!hit.length && k.length > 1 && k.length < 6) hit = known.filter((x) => x.k[0] === k[0] && [...k].every(((p) => (c) => (p = x.k.indexOf(c, p) + 1) > 0)(0)));
    if (!hit.length && k.length > 5) {
      hit = known.filter((x) => near(x.k, k) < 3);
      if (!hit.length) hit = known.filter((x) => k.startsWith(x.k) || x.k.startsWith(k.slice(0, 6)));
    }
    // (Πα. in the Medea: he who speaks most; the chorus before half of it)
    hit.sort((x, y) => y.count - x.count || x.at - y.at || x.k.length - y.k.length);
    const one = hit.length === 1 || (hit.length > 1 && (hit[0].count > 2.5 * hit[1].count || (at !== Infinity && !cast && hit[0].at <= at && hit[1].at > at)));
    let out = one || (hit.length && cast) ? hit[0].n : (cast && GROUPS[k]) || nameOf(short) + (hit.length > 1 && !cast && /\p{Ll}/u.test(short) && /^\p{Lu}\p{Ll}{1,4}$/u.test(nameOf(short)) ? '.' : '');
    // (ΙΠ. ΚΑΙ ΘΕΡΑΠΟΝΤΕΣ: he and his men)
    const two = !hit.length && short.match(/^(\p{L}{2,5})\.\s+(και|καὶ)\s+(.+)$/iu);
    if (two) out = `${long(two[1], at)} καὶ ${nameOf(two[3])}`;
    memo.set(k, out);
    return out;
  };
  const is = (k) => k in GROUPS || known.some((x) => x.k.startsWith(k) || x.words.some((w) => w.startsWith(k)) || near(x.k, k) < 3);
  if (!story) return Object.assign(long, { is });
  // (how the edition itself cuts them short: rolesOf)
  const briefs = (story.briefs ||= new Map());
  const say = (short, at) => {
    const name = long(short, at);
    const s = short.trim().replace(/\.$/, '');
    if (/^\p{Script=Greek}{2,4}$/u.test(s)) {
      if (!briefs.has(name)) briefs.set(name, new Map());
      const own = briefs.get(name);
      own.set(s.toUpperCase(), (own.get(s.toUpperCase()) || 0) + 1);
    }
    return name;
  };
  return Object.assign(say, { is });
}

// ------------------------------------------------------------------ a typed text: who speaks, marked
export const SPEAKS = '\u0001'; // before a name on a line of its own: this is who speaks
const CAPS = "(?:\\d{1,2}(?:ST|ND|RD|TH) )?\\p{Lu}[\\p{Lu}\\p{M}\\d ,'’&-]*(?:\\. ?[\\p{Lu}\\d][\\p{Lu}\\p{M}\\d ,'’&-]*)*";
const DO = '(?:\\s*[,.]?\\s*_?(?:\\([^()]{1,160}\\)|\\[[^\\[\\]]{1,160}\\])_?)';
const NAMED = "\\p{Lu}[\\p{Lu}\\p{M}’'-]{2,}(?: \\p{Lu}[\\p{Lu}\\p{M}’'-]+| (?:OF|THE|AND) (?=\\p{Lu}{2}))*";
const FORMS = [
  // on a line of its own
  { solo: true, re: new RegExp(`^_?(${CAPS})_?(${DO})?\\s*[.:]?_?$`, 'u'), least: 20 },
  // before the first words, in capitals; what he does while he says it may come between
  { re: new RegExp(`^_?(${CAPS})_?(?:([.:])_?|(${DO})[.:]?)\\s+(?=\\S)`, 'u'), least: 24 },
  { solo: true, re: /^_?(\p{Lu}[\p{Ll}\p{M}'’]+(?: (?:of|the|\p{Lu}?[\p{Ll}\p{M}'’]+|\d)){0,3})_?[.:]$/u, least: 20 },
  // … in small letters, often cut short
  { re: new RegExp(`^_?(\\p{Lu}[\\p{Ll}\\p{M}'’]{0,16}(?: \\p{Lu}[\\p{Ll}\\p{M}'’]{1,14})?)_?()(${DO})?[.:]_?\\s+(?=\\S)`, 'u'), least: 60, mild: true },
  // “_D. a. Moor._ Weiter!”: slanted, or set wide
  { re: new RegExp(`^_(\\p{Lu}[^_()]{1,30}?)[.:,]?_()(${DO})?[.:]?(?:\\s+|\\s*[—–]+\\s*|--\\s*)(?=\\S)`, 'u'), least: 40, mild: true },
  // “_Wagner._” alone, slanted; and “_Faust_ allein.”, if he is known from the others
  { solo: true, slant: true, re: /^_(\p{Lu}[^_()\n]{1,40}?)[.:,]?_()[.:]?$/u, least: 20 },
  { solo: true, known: true, re: /^_(\p{Lu}[^_()\n]{1,40}?)[.:,]?_,?\s+(\p{Ll}[^_]{2,70}?|\([^()]{2,90}\)|_\(?[^_]{2,90}\)?_)[.:]?$/u },
  // “Σωκράτης” alone, and under it, mostly set in, what he says
  { solo: true, stand: true, mild: true, re: /^_?(\p{Lu}[\p{Ll}\p{M}'’]+(?: \p{Lu}[\p{Ll}\p{M}'’]+){0,2})_?$/u, least: 30 },
  // “TRYGAEUS I come to bring you this meat.”: nothing between them but the capitals
  { re: new RegExp(`^(${NAMED})()(${DO})?\\s+(?=[“"‘'¿¡(—–-]*(?:\\p{Lu}\\p{Ll}|\\p{Lu}\\b|\\p{Ll}|\\p{Lu}['’]))`, 'u'), least: 40, bare: true },
];
/** Who speaks, in a text of lines (or of paragraphs, a line each): (line, a blank one before it?) → { name, act, len }, or null. */
function findSpeakers(lines) {
  const full = lines.reduce((n, l) => n + (l.trim() ? 1 : 0), 0);
  const uses = [];
  let small = null; // (words in small letters → how often)
  for (const f of FORMS) {
    if (f.bare && uses.length) break;
    if (f.known) continue;
    const count = new Map();
    lines.forEach((l, i) => {
      const t = l.trim();
      if (!t || (f.solo && t.length > 90)) return;
      const m = t.match(f.re);
      if (!m || m[1].length > 42 || NOT_NAMES.test(m[1]) || (!f.mild && !/\p{Lu}{2}/u.test(m[1]) && !f.solo) || (f.mild && TITLES.test(m[1]))) return;
      if (f.solo) {
        // (something is said under it)
        let k = i + 1;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k - i > (f.stand ? 2 : 3) || k >= lines.length || f.re.test(lines[k].trim()) || (f.stand && i && lines[i - 1].trim())) return;
      }
      const k = flat(m[1]);
      if (!k) return;
      const c = count.get(k) || { n: 0, at: i, last: -99, close: 0, name: m[1] };
      if (i - c.last < 2) c.close++;
      c.n++;
      c.last = i;
      count.set(k, c);
    });
    const often = [...count].filter(([, c]) => c.n > (f.mild ? 4 : 2));
    const total = often.reduce((n, [, c]) => n + c.n, 0);
    // (“True.” “Certainly.” “Of course.”: said by somebody, not somebody; the text has them as common words too. And the heads of
    // printed pages, an address book's streets: as many names as lines)
    if (f.mild || f === FORMS[2]) {
      small ||= new Map((lines.join('\n').match(/(?<=[\p{Ll},] )\p{Ll}{2,}/gu) || []).reduce((m, w) => m.set(w, (m.get(w) || 0) + 1), new Map()));
      const common = [...count.values()].filter((c) => (small.get(c.name.split(/[ .]/)[0].toLowerCase()) || 0) > 2).reduce((n, c) => n + c.n, 0);
      const every = [...count.values()].reduce((n, c) => n + c.n, 0);
      if (f.stand && (total < 0.7 * every || total < 0.03 * full || uses.length)) continue;
      if (common > 0.6 * every || (count.size > 25 && count.size > every / 4)) continue;
      if ([...count].filter(([k]) => k.length < 2).reduce((n, [, c]) => n + c.n, 0) > 0.3 * every) continue;
    }
    // two at least, taking turns, and often enough for the length of the text
    if (often.length < 2 || total < f.least || total < 0.012 * full || often.some(([, c]) => c.n > 0.85 * total)) continue;
    uses.push({ f, names: new Set(f.mild || f.bare ? often.map(([k]) => k) : count.keys()), often: new Set(often.map(([k]) => k)), total });
  }
  if (!uses.length) return null;
  const most = Math.max(...uses.map((u) => u.total));
  const use = uses.filter((u) => u.total > 0.04 * most);
  // (forms that only count for a name the others brought)
  const all = new Set(use.flatMap((u) => [...u.often]));
  for (const f of FORMS) if (f.known) use.push({ f, names: all, often: all, total: 0 });
  return (l, blank) => {
    const t = l.trim();
    if (t) for (const { f, names, often } of use) {
      const m = t.match(f.re);
      if (!m || !names.has(flat(m[1])) || NOT_NAMES.test(m[1])) continue;
      if (!f.solo && /^\s*(?:(?:_[^_]{2,40}_[.,]?|und|and|et)\s*)+$/.test(t.slice(m[0].length))) continue; // (“_Faust._ _Mephistopheles._”: they come on)
      if (f.slant && !often.has(flat(m[1])) && ((l) => l.length > 1 && l.every((x) => often.has(flat(x))))(m[1].split(/\s*(?:[,.]|\b(?:und|and|et)\b)\s*/).filter(Boolean))) continue; // (“_Faust. Mephistopheles._”)
      if (f.slant && blank > 3 && !often.has(flat(m[1]))) continue; // (“_Nacht._”, after a wide gap: a scene)
      // (“DIE ANDRE.” in the middle of the lines, once: by itself, in capitals, with its point)
      if (!often.has(flat(m[1])) && !blank && !(f.solo && f === FORMS[0] && (/[.:]_?$/.test(t) || m[2]) && names.size > 6)) continue;
      return { name: m[1].trim(), act: ((f.solo ? m[2] : m[3]) || '').trim().replace(/^[,.]\s*/, ''), len: l.length - l.trimStart().length + m[0].length };
    }
    return null;
  };
}

/**
 * The lines of a typed text → the same, every speaker on a line of his own with SPEAKS before it (and, in the same line after
 * another one, what he does); or null: it is no play.
 */
export function markSpeakers(lines) {
  const find = findSpeakers(lines);
  if (!find) return null;
  const out = [];
  let blank = 1; // (how many empty lines stand before it)
  for (const l of lines) {
    const hit = find(l, blank);
    if (hit) {
      if (!blank) out.push('');
      out.push(SPEAKS + hit.name + (hit.act ? '\u0002' + hit.act : ''));
      // (what follows in the same line begins his speech, as far in as it stands)
      const rest = l.slice(hit.len);
      if (rest.trim()) out.push(rest);
    } else out.push(l);
    blank = l.trim() ? 0 : blank + 1;
  }
  return out;
}

/** The same in a text of paragraphs that says nothing of who speaks but in its words: names become small headings (asPlay). */
export function namesIn(story) {
  const { blocks } = story;
  if (story.han || story.play || blocks.some((b) => b.speaker || b.who)) return;
  const own = blocks.map((b) => (b.k === 'p' && !/^(?:item|cast|small)$/.test(b.cls || '') ? wordsOf(b.runs) : ''));
  // (a paragraph stands apart from the next; the lines of a stanza don't)
  const lines = [];
  const at = [];
  own.forEach((t, i) => {
    if (i && !(blocks[i].cls === 'verse' && blocks[i - 1].cls === 'verse' && !blocks[i].gap)) lines.push('');
    at.push(lines.length);
    lines.push(t);
  });
  const find = findSpeakers(lines);
  if (!find) return;
  const out = [];
  blocks.forEach((b, i) => {
    const hit = own[i] && find(own[i], !at[i] || !lines[at[i] - 1].trim());
    if (!hit) return void out.push(b);
    out.push({ k: 'h', speaker: 1, lvl: 1, open: false, runs: [{ t: hit.name + (hit.act ? '\u0002' + hit.act : ''), s: 0 }, ...b.runs.filter((r) => r.n && !wordsOf(b.runs).slice(hit.len).trim())] });
    // the rest of the paragraph
    let cut = hit.len;
    const runs = [];
    for (const r of b.runs) {
      if (r.t === undefined) {
        if (r.br && cut > 0) cut--;
        else runs.push(r);
        continue;
      }
      const t = r.t.slice(cut);
      cut = Math.max(0, cut - r.t.length);
      if (t) runs.push({ ...r, t });
    }
    while (runs[0] && (runs[0].br || (runs[0].t !== undefined && !(runs[0] = { ...runs[0], t: runs[0].t.trimStart() }).t))) runs.shift();
    if (runs.some((r) => r.t)) out.push({ ...b, runs });
  });
  story.blocks = out;
}

// ------------------------------------------------------------------ a dialogue in prose
const TOLD = [
  /^\s*\[[—–\s〈<-]*(\p{Lu}[\p{L}\p{M}]{0,14}\.?(?: \p{Lu}[\p{L}\p{M}]{0,14}\.?)?)[〉>]?\]\s*/u, // [ΣΩ] Τί, [—ΙΠ] Ναί
  /^\s*\*\*(\p{Lu}[\p{L}\p{M}]{0,14}\.?(?: \p{Lu}[\p{L}\p{M}]{0,14}\.?)?)\*\*[.:]?\s*/u, // **ΣΩ** Τί
  /^\s*[〈⟨<{](\p{Lu}[\p{L}\p{M}]{0,14}\.?)[〉⟩>}]\s*/u, // 〈ΣΩ.〉 Τί
  /^\s*(\p{Lu}{1,2}[\p{Lu}\p{M}]{0,6}\.(?:\s?\p{Lu}{2,6}\.)?)\s*(?=\S)/u, // ΣΩ. τί, ΝΕ. ΣΩ. τί
  /^\s*(\p{Lu}[\p{Lu}\p{M}]{3,18})[.:]?\s+(?=[“"‘«(]?\p{L})/u, // ΔΑΜΝΙΠΠΟΣ Τί
];
/**
 * Who speaks in a dialogue whose lines begin with it (texts: its paragraphs): t → [{ who, t }], a piece for everyone who
 * speaks in it; or null, if nobody does.
 */
export function speakersIn(texts, story) {
  let best = null;
  const cast = story.lang === 'grc' ? castOf(story) : null;
  const his = (k) => !!cast && cast.names.some((c) => flat(c.n).startsWith(k));
  for (const re of TOLD) {
    const count = new Map();
    let low = 0;
    let high = 0;
    texts.forEach((t, i) => {
      const m = t.match(re);
      const k = m && flat(m[1]);
      // (αʹ. βʹ. are numbers; so is IV.)
      if (!k || /^[ivxlcdm]+$/.test(k) || (k.length < 2 && !/^\s*(?:\[|\*\*)/.test(t))) return;
      // (“DIOG. VIII 36 …” over a fragment: a book)
      if (story.lang === 'grc' && k.length > 2 && !/\p{Script=Greek}/u.test(k)) return;
      if (!count.has(k)) count.set(k, { n: 0, at: i, name: m[1] });
      count.get(k).n++;
      const next = t.slice(m[0].length).match(/\p{L}/u);
      if (next && k.length > 4) next[0] === next[0].toLowerCase() ? low++ : high++;
    });
    // (“〈Θαλῆς〉 ὁ Μιλήσιος ἀρχὴν …”: it is said of him, not by him)
    if (story.lang === 'grc' && low > 1.5 * high && low > 0.5 * [...count.values()].reduce((n, c) => n + c.n, 0)) continue;
    const often = [...count.values()].filter((c) => c.n > 1);
    const total = often.reduce((n, c) => n + c.n, 0);
    // (in a dialogue whose people are known, one who speaks nearly all of it is enough)
    const sure = [...count.keys()].filter(his).length > 1 && [...count.keys()].filter(his).length > 0.6 * count.size;
    if (!sure && (often.length < 2 || total < 6 || total < 0.06 * texts.length || often.some((c) => c.n > 0.93 * total))) continue;
    if (!best || total > best.total) best = { re, total, count };
  }
  if (!best) return null;
  const known = new Set([...best.count].filter(([k, c]) => c.n > 1 || best.total > 40 || his(k)).map(([k]) => k));
  const full = [...best.count.values()].filter((c) => flat(c.name).length > 4).map((c) => ({ n: nameOf(c.name), at: c.at, count: c.n }));
  const long = longNames(full, story);
  const capital = best.re === TOLD[4];
  const inner = best.re === TOLD[3] || capital ? new RegExp(String.raw`(?<=[.;·!?…”"’)\]—–:]\s*|\s)(\p{Lu}{2}[\p{Lu}\p{M}]{0,16}${capital ? '' : String.raw`\.(?:\s?\p{Lu}{2,6}\.)?`})\s+(?=[“"‘«(]?\p{L})`, 'gu') : best.re === TOLD[0] ? /(?<=\s)\[(\p{Lu}[\p{L}\p{M}]{0,14}\.?)\]\s*/gu : best.re === TOLD[1] ? /(?<=\s)\*\*(\p{Lu}[\p{L}\p{M}]{0,14}\.?)\*\*[.:]?\s*/gu : null;
  return (t) => {
    const out = [];
    const m = t.match(best.re);
    let who = '';
    let from = 0;
    if (m && known.has(flat(m[1]))) [who, from] = [long(m[1].replace(/\.$/, '')), m[0].length];
    let done = from;
    if (inner) for (const q of t.slice(from).matchAll(inner)) {
      if (!known.has(flat(q[1]))) continue;
      out.push({ who, t: t.slice(done, from + q.index).trim() });
      who = long(q[1].replace(/\.$/, ''));
      done = from + q.index + q[0].length;
    }
    out.push({ who, t: t.slice(done).trim() });
    return out.filter((x) => x.t);
  };
}

// ------------------------------------------------------------------ what is done
const DIRECT = /^\s*(?:\[[^\]]*\]?|\([^()]*\))[.]?\s*$/;
/** A paragraph that says only what happens. */
export function isStage(runs) {
  const t = wordsOf(runs).trim();
  if (!t || t.length > 700) return false;
  if (DIRECT.test(t)) return true;
  const said = runs.filter((r) => r.t && r.t.trim());
  // (“Enter Friar Lawrence with a basket.”)
  if (t.length < 160 && /^(?:Enter|Re-enter|Exit|Exeunt)\b(?! (?:not|in|into|here|there|then|my|thou|you|upon)\b)[^!?“”]*\.?$/.test(t)) return true;
  return said.length > 0 && said.every((r) => (r.s || 0) & I) && /^(?:Enter|Exit|Exeunt|Re-enter|Curtain|Alarum|Flourish|Thunder|Music|Within|Aside|The curtain)\b/i.test(t);
}
/** Its brackets gone, slanted throughout. */
export function asStage(runs) {
  const out = runs.filter((r) => r.t !== undefined || r.n || r.br).map((r) => (r.t !== undefined ? { ...r, s: (r.s || 0) | I } : r));
  const first = out.find((r) => r.t && r.t.trim());
  const last = [...out].reverse().find((r) => r.t && r.t.trim());
  const t = wordsOf(out).trim();
  if (first && last && /^[[(]/.test(t) && (/[\])]\.?$/.test(t) || t[0] === '[')) {
    first.t = first.t.replace(/^\s*[[(]\s*/, '');
    last.t = last.t.replace(/\s*[\])](\.?)\s*$/, (m, p) => (p && !/[.!?]\s*[\])]/.test(last.t) ? '.' : ''));
  }
  return out;
}

// ------------------------------------------------------------------ strophes, at a line's end
const STROPHE = /(?:(?:^|\s*)[[〈(]\s*|(?<=[.;·,!—])\s*|\s(?=\p{L}+\.\s*[αβγδεζηθικλμ]?\p{M}?[΄′ʹ'’´.]*\s*$))((?:στρ|ἀντ|ἀντιστρ|ἐπῳδ|ἐπωιδ|ἐπωδ|μεσῳδ|μεσωιδ|προῳδ|πρ(?:ο)?ωιδ|ἐφύμν|σύστ|ἀντισύστ)(?:\.|(?:ο[φψ][ήὴ]|[όὸ][ςσ]|[ήὴ]|ιον|ημα)?\.?(?!\p{L}))(?:\s*[αβγδεζηθικλμ]\p{M}?[΄′ʹ'’´]?\.?)?|(?:Str|Ant|Strophe|Antistrophe|Ép|Épode|Epode|Mésode|Prélude)\b\.?(?:\s*\d\.?)?)\s*[\])〉]?\s*$/u;
// (“ἁλίρροθοιAnt. 3.”: a French edition's, run into the line)
const LATIN = /(?<=^|[\u0370-\u03ff\u1f00-\u1fff\s.;·,!—–‐’'\]-])((?:Str|Ant|Ép|Ep|Més)\.(?:\s*\d\.?)?)\s*$/u;
const STROPHES = { str: 'στρ.', strophe: 'στρ.', ant: 'ἀντ.', antistrophe: 'ἀντ.', ep: 'ἐπῳδ.', epode: 'ἐπῳδ.', epodeς: 'ἐπῳδ.', mesode: 'μεσῳδ.', prelude: 'προῳδ.' };
function strophe(t) {
  const m = t.match(STROPHE) || t.match(LATIN);
  if (!m || m.index < 0) return null;
  // (“Str.” in a French edition of a Greek play)
  const latin = m[1].match(/^([A-Za-zÉéè]+)\.?\s*(\d?)/);
  const name = latin ? (STROPHES[flat(latin[1])] || m[1]) + (latin[2] ? ' ' + 'αβγδεζηθ'[+latin[2] - 1] + 'ʹ' : '') : m[1].replace(/\s*([αβγδεζηθικλμ])\p{M}?[΄′ʹ'’´.]*$/u, ' $1ʹ').trim();
  return { rest: t.slice(0, m.index).trimEnd(), name };
}

// ------------------------------------------------------------------ lines with their numbers
/** “5.3”, “unit_40.2”, “540-545”, “12a”, “post 30”, “book 13.262”, “731” → { book, sure (the number, if that is certain), sub } */
function refOf(ref, pieces = false) {
  const r = ref.trim();
  let m;
  if (/^(?:unit|unknown|post|ante)\b|^unit_/i.test(r)) return { sure: 0 };
  // (“book 10g**,17”: the 17th piece of a papyrus)
  if (pieces && (m = r.match(/^book ([A-Z]?\d+[a-z]?)[*?]{0,2}(?:,(\d+[a-z]?(?:\/[a-z])?))?(?:\.(\d+))?$/))) return { sure: 0, piece: m[1] + (m[2] ? ', ' + m[2] : '') };
  if ((m = r.match(/^(?:book|b\.?|\p{L}+)\s+(\d+)[.,:]\s?(\d+)([a-z]?)$/iu))) return { book: +m[1], sure: +m[2], sub: m[3] };
  if ((m = r.match(/^(\d+)\.(\d+)$/))) return { sure: +m[2] === 1 ? +m[1] : 0, from: +m[1], nth: +m[2] };
  if ((m = r.match(/^(\d+)\s*([a-z]?)(?:\s*[-–/,]\s*(\d+)[a-z]?)?$/))) return { sure: +m[1], sub: m[2], to: m[3] ? +m[3] : 0 };
  return { sure: 0 };
}

/**
 * Numbers for all lines, from the ones that are certain: between two of them the rest is counted, if there are as many lines
 * as there must be. list: [{ sure, half (goes on in the line before) }] → [number or 0]
 */
export function numbered(list) {
  const no = list.map((x) => x.sure || 0);
  let a = -1;
  const between = (p, q) => {
    // lines p+1 … q−1 between two certain ones
    const own = [];
    for (let i = p + 1; i < q; i++) if (!list[i].half) own.push(i);
    if (p >= 0 && q < list.length ? no[q] - no[p] - 1 === own.length : p >= 0 ? own.length < 12 : false) own.forEach((i, k) => (no[i] = no[p] + 1 + k));
    else if (p < 0 && q < list.length && no[q] - 1 === own.length) own.forEach((i, k) => (no[i] = k + 1));
  };
  for (let i = 0; i <= list.length; i++) {
    if (i < list.length && !no[i]) continue;
    between(a, i);
    a = i;
  }
  return no;
}

// ------------------------------------------------------------------ the two halves of a line
const GREEK = /[\u0370-\u03ff\u1f00-\u1fff]/;
const SHORT = String.raw`(?:[〈⟨<\[]\s*)?(\p{Lu}[\p{Lu}\p{Ll}\p{M}]{0,5}\p{Ll}?)\.(?:\s*[〉⟩>\]])?`;
/** A Greek line that begins with who says it: “Τρ. τέκνων”, “ΟΙ.Ἰὼ”, “〈Ηλ.〉 καὶ” → [short name, the rest], or null. */
function shortName(t, known) {
  const m = t.match(new RegExp('^' + SHORT + String.raw`\s*(?=\S)`, 'u'));
  if (!m || !GREEK.test(m[1])) return null;
  if (known && !known.has(flat(m[1]))) return null;
  return [m[1], t.slice(m[0].length)];
}

/**
 * A Greek play or epic whose lines each have a reference (Eulogikon's texts, and what is copied from others like it).
 * rows: [{ ref, t }] → blocks, or null if it isn't verse. say(t) → runs.
 */
export function fromRows(rows, say, story) {
  // (“book 283.2”: as many “books” as that, of a line or two each, are fragments; so are those with a star)
  const books = new Set(rows.map((r) => (r.ref.match(/^book ([^.\s]+)/) || [])[1]).filter(Boolean));
  const pieces = rows.filter((r) => /^book \d+[a-z]?\*/.test(r.ref)).length > 3 || (books.size > 1 && rows.length / books.size < 16);
  const list = rows.map(({ ref, t }) => ({ ...refOf(ref, pieces), ref, t: t.replace(/\[(?:spk_[^\]]*|para)\]/g, '').trim() })).filter((r) => r.t);
  // (a papyrus: “I,ii”, “61+82”, “752N” name its columns and scraps, and each counts its lines anew)
  const SCRAP = /^(?:\d{1,3}(?:\s?\+\s?\d{1,3})*[A-Z]?|[IVX]+,\s?[ivx]+)$/;
  const scraps = !pieces && rows.filter((r) => /^unknown$/i.test(r.ref) && SCRAP.test(r.t.trim())).length > 3;
  if (scraps) story.booked = false;
  // (what stands in capitals alone is a name; at its first entrance it is written out)
  const solo = (t) => t.length < 60 && /^[〈⟨<[]?\p{Lu}[\p{Lu}\p{M} .,'’΄〉⟩>\]]+(?:\s*\([^()]*\))?$/u.test(t) && /\p{Lu}\p{M}*\p{Lu}/u.test(t);
  const full = [];
  const bare = (t) => t.replace(/\s*\([^()]*\)$/, '');
  list.forEach((r, i) => solo(r.t) && full.push({ n: nameOf(bare(r.t)), at: i }));
  const brief = new Map();
  for (const r of list) {
    const s = shortName(r.t);
    if (s) brief.set(flat(s[0]), (brief.get(flat(s[0])) || 0) + 1);
  }
  const known = new Set([...brief].filter(([k, n]) => n > 2 || (k in GROUPS && n > 1) || full.some((f) => flat(f.n).startsWith(k))).map(([k]) => k));
  const long = longNames(full, story);
  // (“Ἰδού. …”, “Οἴμοι. …” begin a line often enough, but nobody is called so: in a play that is known, a name must be one)
  if (story.lang === 'grc' && castOf(story)) for (const k of [...known]) if (k.length > 3 && !long.is(k)) known.delete(k);
  const spoken = known.size > 1 || full.length > 3;
  const inside = known.size > 1 ? new RegExp(String.raw`(?<=[.;·!,:’'—–…\])]\s*|\s)` + SHORT + String.raw`\s*(?=\S)`, 'gu') : null;

  // one by one: who, what, and where it is shared
  const raw = [];
  let who = '';
  // (one number over four speeches in a row: it says only about where they stand)
  const said = list.filter((r) => r.sure && !r.nth && !r.sub && !solo(r.t));
  const loose = said.length > 40 && said.filter((r, i) => i && said[i - 1].sure === r.sure).length > 0.08 * said.length;
  let ref = 0;
  let piece = '';
  let scrap = 0;
  list.forEach((r, i) => {
    if (scraps) {
      if (/^unknown$/i.test(r.ref) && SCRAP.test(r.t)) return void (scrap++, raw.push({ strophe: r.t }));
      return void raw.push({ ...r, book: scrap });
    }
    // (a collection of fragments: each has its number beside it)
    if (pieces) {
      raw.push({ ...r, who: r.piece !== piece ? r.piece : '' });
      piece = r.piece;
      return;
    }
    if (loose && r.sure) {
      const again = r.sure === ref;
      ref = r.sure;
      r = { ...r, about: r.sure, sure: again ? 0 : r.sure };
    }
    if (solo(r.t) && (spoken || full.length > 1)) {
      who = long(nameOf(bare(r.t)), i);
      raw.push({ enter: who });
      const act = r.t.match(/\(([^()]*)\)$/);
      if (act) raw.push({ t: act[1], stage: true });
      return;
    }
    let t = r.t;
    let st = strophe(t);
    if (st) t = st.rest;
    // (marked one line late, in the middle of a word: the strophe begins with the line that word begins in)
    const last = raw[raw.length - 1];
    if (st && t && last && last.t && !last.strophe && !last.stage && /[\u0370-\u03ff\u1f00-\u1fff][-‐]$/.test(last.t)) {
      last.strophe = st.name;
      st = null;
    }
    if (st && !t) return void raw.push({ strophe: st.name });
    let name = '';
    let brief = '';
    if (spoken) {
      const s = shortName(t, known);
      if (s) [name, t, brief] = [long(s[0], i), s[1], s[0]];
      else if (/^[—–]\s*(?=\S)/.test(t)) [name, t] = ['—', t.replace(/^[—–]\s*/, '')];
    }
    // another one falls in in the middle of the line
    const parts = [];
    if (inside) {
      let from = 0;
      for (const m of t.matchAll(inside)) {
        if (!known.has(flat(m[1])) || m.index < 2) continue;
        parts.push([name, t.slice(from, m.index).trim(), brief]);
        name = long((brief = m[1]), i);
        from = m.index + m[0].length;
      }
      parts.push([name, t.slice(from).trim(), brief]);
    } else parts.push([name, t, brief]);
    parts.forEach(([w, x, br], k) => x && raw.push({ ...r, t: x, who: w, brief: br, half: k > 0, sure: k ? 0 : r.sure, strophe: k ? '' : st && st.name }));
  });
  return settle(raw, say, story);
}

/**
 * raw: [{ t | runs, who, enter (a name by itself: it is his from here on), sure (number), half, strophe, stage, book, in, gap,
 * head (a heading), prose }] in the order they come → blocks.
 */
export function settle(raw, say, story) {
  raw = restore(raw, story);
  const lines = raw.filter((r) => r.t !== undefined || r.runs);
  // (each book of an epic counts anew)
  const no = new Map();
  for (let i = 0; i < lines.length; ) {
    let k = i;
    while (k < lines.length && lines[k].book === lines[i].book) k++;
    const part = lines.slice(i, k).filter((r) => !r.stage && !r.prose);
    numbered(part).forEach((n, q) => no.set(part[q], n));
    i = k;
  }
  const out = [];
  let who = '';
  let next = '';
  let book;
  let told = 0;
  let last = null; // (the line before)
  const apps = []; // (what an editor notes on a line: it goes to the foot of the page, under the line's number)
  const at = new Map(); // number → line
  const nos = new Map(); // line → number
  for (const r of raw) {
    if (r.enter) {
      next = r.enter;
      continue;
    }
    if (r.app) {
      apps.push({ runs: r.app, by: last });
      continue;
    }
    if (r.head) {
      out.push(...[].concat(r.head));
      last = null;
      told = 0;
      continue;
    }
    if (r.book !== undefined && r.book !== book) {
      book = r.book;
      told = 0;
      last = null;
      if (story.booked !== false) out.push({ k: 'h', lvl: 0, lvl0: 1, depth: 0, open: true, runs: [{ t: story.bookName ? story.bookName(book) : String(book), s: 0 }] });
    }
    if (r.strophe) out.push({ k: 'p', cls: 'strophe', runs: [{ t: r.strophe, s: 0 }] });
    if (r.t === undefined && !r.runs) continue;
    const runs = r.runs || say(r.t);
    if (r.loose && last) r.in = 1;
    const w = r.who || next;
    next = '';
    const turn = w && (w === '—' || flat(w) !== flat(who) || r.who === w);
    if (w && w !== '—') who = w;
    if (r.stage) {
      out.push({ k: 'p', cls: 'stage', runs: asStage(runs), ...(turn && { who: w }) });
      continue;
    }
    if (r.prose) {
      out.push({ k: 'p', play: 1, runs, ...(turn && { who: w }) });
      last = null;
      continue;
    }
    const n = no.get(r) || 0;
    const b = { k: 'p', cls: 'verse', in: r.in || 0, runs };
    if (turn) b.who = w;
    // (a strophe's name stands apart already)
    if (r.gap && !(out.length && out[out.length - 1].cls === 'strophe')) b.gap = true;
    if (r.half && last) b.shift = 1;
    // (every fifth; where the count goes on elsewhere, the first one after the break)
    if (n && !b.shift && (n % 5 === 0 ? n !== told : false)) b.no = String((told = n));
    out.push(b);
    last = b;
    if (n) at.set(n, b), nos.set(b, n);
  }
  if (apps.length) below(apps, at, nos, story);
  if (out.some((b) => b.who)) story.play = true;
  if (story.play) rolesOf(out, story);
  return out;
}

/**
 * Who speaks, as Greek plays are printed: named in full where he first comes on, from then on by two letters or as many as it
 * takes to tell him from the others (ΑΓ. Ἀγαμέμνων, ΑΓΓ. Ἄγγελος). forms (other tongues): name → how this book writes it.
 */
export function rolesOf(blocks, story, forms = null) {
  const count = new Map();
  for (const { who } of blocks) if (who && who !== '—') count.set(who, (count.get(who) || 0) + 1);
  const sig = new Map();
  if (story.lang === 'grc') {
    const used = new Set();
    const first = (n) => bare(n.split(/\s+/).find((w) => !/^(?:[ὁἡὉἩοηΟΗ]|τ[ὸό]|οἱ|αἱ)$/iu.test(w)) || '');
    const bare = (w) => w.normalize('NFD').replace(/[^\p{L}]/gu, '').toUpperCase();
    const names = [...count].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    for (const n of names) {
      const nth = (n.match(/\s[Α-Εα-ε]ʹ?$/u) || [''])[0];
      const words = n.slice(0, n.length - nth.length).split(/\s+/).filter((w) => !/^(?:[ὁἡὉἩοηΟΗ]|τ[ὸό]|οἱ|αἱ|και|καὶ)$/iu.test(w)).map(bare).filter(Boolean);
      if (!words.length || !/\p{Script=Greek}/u.test(words[0])) continue;
      // (Κῆρυξ, Κῆρυξ ἕτερος)
      const twin = words.length > 1 && names.some((o) => o !== n && first(o) === words[0]);
      // (as the edition does, if it does: ΠΡΩ., ΕΡΜ.)
      const own = !twin && !nth && story.briefs && [...(story.briefs.get(n) || [])].sort((a, b) => b[1] - a[1])[0];
      let s = own && words[0].startsWith(own[0]) && own[0].length < words[0].length && !used.has(own[0] + '.') ? own[0] + '.' : '';
      for (let k = 2; k < 12 && (!s || used.has(s)); k++) s = (twin ? `${words[0].slice(0, 2)}. ${words[1].slice(0, k)}` : words[0].slice(0, k)) + (words[twin ? 1 : 0].length > k || words[0].length > k ? '.' : '') + (nth ? nth.replace('ʹ', '').toLowerCase() + 'ʹ' : '');
      used.add(s);
      if (s.length < n.length) sig.set(n, s);
    }
  } else if (forms) for (const [n, f] of forms) {
    const [best] = [...f].sort((a, b) => b[1] - a[1])[0];
    if (best.length + 1 < n.length) sig.set(n, best + '.');
  }
  const met = new Set();
  for (const b of blocks) {
    if (!sig.has(b.who)) continue;
    b.sig = sig.get(b.who);
    if (!met.has(b.who)) b.first = true;
    met.add(b.who);
  }
}

/** Notes that begin with their line's number (“249. κατὰ …”), or stand after it: small, at the foot, called by no mark. */
function below(apps, at, nos, story) {
  let id = 0;
  let before = null;
  for (const { runs, by } of apps) {
    const t = wordsOf(runs);
    const m = t.match(/^\s*(\d{1,4})(?:\s*(?:sq{1,2}|ff?)\.?|\s*[-–.,]\s*\d{1,4})*[.:)]?\s+(?=\S)/);
    const own = m && at.get(+m[1]);
    // (without a number after one that has it: it goes on)
    const line = own || (!m && before && before.by === by ? before.line : by);
    if (!line) continue;
    before = m ? { by, line } : before && before.by === by ? before : null;
    const n = nos.get(line);
    const key = 'app' + ++id;
    story.notes.set(key, [{ k: 'p', mute: 1, runs: m || !n ? runs : [{ t: n + ' ', s: 0 }, ...runs] }]);
    line.runs = [...line.runs, { n: key, s: 0 }];
  }
}

// ------------------------------------------------------------------ a story read in some other way
/** Speakers that stand as small headings over what they say → names at what they say; all that is done slanted, unbracketed. */
export function asPlay(story) {
  const { blocks } = story;
  const heads = blocks.filter((b) => b.k === 'h' && b.speaker);
  if (heads.length < 6) return;
  // (a speech of one or two verses is verse too, in a play that is; not where prose is spoken round about it)
  const paras = blocks.filter((b) => b.k === 'p' && (!b.cls || b.cls === 'verse'));
  if (paras.filter((b) => b.cls === 'verse').length > 0.6 * paras.length) {
    const prose = blocks.map((b) => b.k === 'p' && !b.cls && !b.runs.some((r) => r.br) && wordsOf(b.runs).length > 90);
    for (let i = blocks.length; i--; ) {
      const b = blocks[i];
      if (b.k !== 'p' || b.cls || b.part || b.align || isStage(b.runs) || prose.slice(Math.max(0, i - 6), i + 7).some(Boolean)) continue;
      const parts = [[]];
      for (const r of b.runs) r.br ? parts.push([]) : parts[parts.length - 1].push(r);
      const ls = parts.filter((p) => wordsOf(p).trim());
      const after = blocks[i - 1] && (blocks[i - 1].speaker || blocks[i - 1].cls === 'verse' || blocks[i - 1].cls === 'stage');
      if (!after || !ls.length || ls.some((p) => wordsOf(p).length > 70)) continue;
      blocks.splice(i, 1, ...ls.map((runs, k) => ({ ...b, cls: 'verse', in: 0, gap: k ? false : b.gap, runs })));
    }
  }
  const names = heads.map((b) => wordsOf(b.runs).split('\u0002')[0].replace(/[([].*$/, '').trim());
  // names written out: in the list of those who come on, or as speakers
  const full = [];
  const list = blocks.findIndex((b) => /^\W*(?:dramatis person|persons? (?:of|in|represented)|characters\b|the persons|personen|personaggi|personnages|personas|τὰ τοῦ δράματος|πρόσωπα)/i.test(wordsOf(b.runs)));
  if (list >= 0) for (const b of blocks.slice(list + 1, list + 60)) {
    if (b.k === 'h' && !b.speaker) break;
    for (const m of wordsOf(b.runs).matchAll(/\p{Lu}[\p{Lu}\p{M}]{3,}(?: \p{Lu}[\p{Lu}\p{M}]+)*|(?<=^|[,;]\s)\p{Lu}\p{Ll}{3,}(?: \p{Lu}\p{Ll}+)?/gu)) full.push(nameOf(m[0]));
  }
  const called = new Set(names.map(flat));
  const often = new Map();
  for (const n of names) often.set(flat(n), [n, (often.get(flat(n)) || [n, 0])[1] + 1]);
  // (“Faust.” is no short form of anything: the play itself calls him so)
  const spoken = new Map();
  for (const b of blocks) if (b.k === 'p' && b.runs) for (const m of wordsOf(b.runs).matchAll(/\p{Lu}[\p{Ll}\p{M}]{2,}(?![\p{L}.])/gu)) spoken.set(flat(m[0]), (spoken.get(flat(m[0])) || 0) + 1);
  for (const [n] of often.values()) if (flat(n).length > 5 || (flat(n).length > 2 && (spoken.get(flat(n)) || 0) > (flat(n).length > 4 ? 0 : 2))) full.push(nameOf(n));
  const long = longNames(full, story);
  // (an act begins on a page of its own; its scenes run on. Where there are only scenes, they are the chapters)
  const scene = (b) => b.k === 'h' && !b.speaker && /^\W*(?:(?:SCENE|SCÈNE|SZENE|SCENA|ESCENA|AUFTRITT)\b|\S+ (?:AUFTRITT|SZENE|SCENE|SCÈNE)\b)/iu.test(wordsOf(b.runs));
  const actual = (b) => b.k === 'h' && !b.speaker && /^\W*(?:(?:ACT|ACTE|AKT|ATTO|ACTO|AUFZUG)\b|\S+ (?:AKT|AUFZUG|ACT|ACTE)\b)/iu.test(wordsOf(b.runs));
  if (blocks.some(actual)) for (const b of blocks) if ((b.open || b.join) && scene(b)) Object.assign(b, { open: false, join: false, lvl: 1, depth: Math.max(1, b.depth || 0) });
  const wordy = names.filter((n) => flat(n).length > 4).length > 0.5 * names.length; // (names are written out here: a point is only a point)
  let quiet = true; // (nobody has spoken since the heading)
  const forms = new Map();
  const out = [];
  let who = '';
  let act = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.k === 'h' && b.speaker) {
      const [n, a] = wordsOf(b.runs).split('\u0002');
      // (a song's parts)
      if (/^\W*(?:STROPHE|ANTISTROPHE|EPODE|MESODE|PROODE|STASIMON|REFRAIN)\b/i.test(n) && n.length < 30) {
        out.push({ k: 'p', cls: 'strophe', runs: [{ t: nameOf(n), s: 0 }, ...b.runs.filter((r) => r.n)] });
        continue;
      }
      const m = n.match(/^([^([]*?)\s*((?:\(|\[).*)$/);
      const own = (m ? m[1] : n).trim();
      const note = b.runs.filter((r) => r.n);
      who = long(own);
      if (wordy) who = who.replace(/(?<=\p{L}{4})\.$/u, '');
      if (!forms.has(who)) forms.set(who, new Map());
      forms.get(who).set(nameOf(own), (forms.get(who).get(nameOf(own)) || 0) + 1);
      act = a || (m ? m[2] : '');
      // (in prose it stands in the line, after his name)
      const next = blocks[i + 1];
      if (act && !note.length && next && next.k === 'p' && next.cls !== 'verse' && next.cls !== 'stage' && !isStage(next.runs)) {
        const x = act.replace(/^[[(]\s*|\s*[\])]\s*[.:]?$/g, '');
        blocks[i + 1] = { ...next, runs: [{ t: `(${x}) `, s: I }, ...next.runs] };
        act = '';
      }
      if (act || note.length) {
        out.push({ k: 'p', cls: 'stage', who, runs: asStage([...(act ? [{ t: act, s: 0 }] : []), ...note]) });
        who = '';
      }
      continue;
    }
    if (b.k !== 'p') {
      if (b.k === 'h') quiet = true;
      out.push(b);
      continue;
    }
    // (what stands between a scene's name and its first words says who is there, and where)
    const sets = quiet && !who && b.cls !== 'verse' && !b.cls && b.k === 'p' && out.some(scene) && wordsOf(b.runs).length < 1600 && blocks.slice(i + 1, i + 12).some((x) => x.speaker);
    if (who) quiet = false;
    // (“Faust und Wagner.”: those who come on now)
    const only = wordsOf(b.runs).trim();
    const come = !who && only.length < 80 && /^[^!?,;:]*\.$/.test(only) && ((l) => l.length > 1 && l.every((x) => called.has(flat(x))))(only.slice(0, -1).split(/\s*(?:[,.]|\b(?:und|and|et)\b)\s*/).filter(Boolean));
    if (sets || come || b.cls === 'stage' || isStage(b.runs)) {
      out.push({ ...b, cls: 'stage', in: 0, align: undefined, runs: asStage(b.runs), ...(who && { who }) });
      if (who) who = '';
      continue;
    }
    const own = { ...b, ...(who && { who }) };
    if (b.cls !== 'verse') own.play = 1;
    delete own.gap;
    if (b.gap && !who) own.gap = true;
    out.push(own);
    who = '';
  }
  // (verse, every line a paragraph of its own)
  const said = out.filter((b) => b.play);
  const words = said.map((b) => wordsOf(b.runs).trim());
  if (said.length > 60 && words.filter((w) => w.length < 68).length > 0.93 * words.length) {
    let sum = 0;
    let turns = 0;
    for (let i = 1; i < said.length; i++) if (!said[i].who) (sum += capitals([words[i - 1], words[i]], story.lang)), turns++;
    if (turns > 30 && sum > turns * 0.7) for (const [i, b] of said.entries()) if (words[i].length < 68) (b.cls = 'verse'), (b.in = 0), delete b.play;
  }
  story.blocks = out;
  story.play = true;
  rolesOf(out, story, forms);
  shared(story);
}

/** A line that begins far in where another begins to speak goes on in the line of the one before him. */
function shared({ blocks }) {
  let last = null;
  blocks.forEach((b, i) => {
    if (b.k !== 'p' || b.cls === 'stage' || b.cls === 'strophe') return;
    // (a song stands far in with all its lines: none of them is anybody else's)
    const next = blocks[i + 1];
    const song = next && next.cls === 'verse' && !next.who ? (next.in || 0) >= (b.in || 0) : last && wordsOf(last.runs).length + wordsOf(b.runs).length > 76;
    if (b.cls === 'verse' && b.who && last && last.cls === 'verse' && (b.in || 0) >= 4 && !b.shift && !song) {
      b.shift = 1;
      b.in = 0;
    }
    last = b;
  });
}
