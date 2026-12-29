// The catalogue: free libraries, searched and read from without a server of Folio's own.
//
//   asked while you type   the Internet Archive's scans, Wikisource
//
// A page may only read from sites that allow it (CORS). the Archive's own files are read by its address for that,
// archive.org/cors.

import { wikiBook, wikiSearch } from './wikisource.js';

export const LIBRARIES = [
  { key: 'archive', name: 'Internet Archive', live: true },
  { key: 'wikisource', name: 'Wikisource', live: true },
];

// ------------------------------------------------------------------ searching

const CODES = { en: 'eng English', de: 'ger deu German', fr: 'fre fra French', it: 'ita Italian', es: 'spa Spanish', la: 'lat Latin', grc: 'grc "Ancient Greek"', el: 'gre ell Greek', nl: 'dut nld Dutch', pt: 'por Portuguese', he: 'heb Hebrew', ar: 'ara Arabic', fa: 'per fas Persian', ru: 'rus Russian', zh: 'chi zho Chinese', ja: 'jpn Japanese', pl: 'pol Polish', sv: 'swe Swedish', da: 'dan Danish', no: 'nor Norwegian', fi: 'fin Finnish', hu: 'hun Hungarian', cs: 'cze ces Czech', tr: 'tur Turkish', yi: 'yid Yiddish', ur: 'urd Urdu', sa: 'san Sanskrit' };
const codeOf = (x) => {
  const l = String(Array.isArray(x) ? x[0] || '' : x || '').toLowerCase();
  return (Object.entries(CODES).find(([c, all]) => c === l || all.toLowerCase().replace(/"/g, '').split(' ').includes(l)) || [''])[0];
};
const first = (x) => (Array.isArray(x) ? x[0] : x) || '';

/** Scans of old books in the Internet Archive, those that may be read without borrowing them. */
export async function searchArchive({ words, lang, from = 0, many = 25, signal }) {
  const all = words.normalize('NFC').split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
  if (!all.length) return { total: 0, rows: [] };
  const q = `${all.map((w) => `(title:(${w}) OR creator:(${w}))`).join(' AND ')} AND mediatype:texts AND format:(PDF) AND NOT collection:(inlibrary OR printdisabled OR gutenberg OR lendinglibrary) AND NOT access-restricted-item:true${lang && CODES[lang] ? ` AND language:(${CODES[lang].split(/ (?=(?:[^"]*"[^"]*")*[^"]*$)/).join(' OR ')})` : ''}`;
  const u = new URL('https://archive.org/advancedsearch.php');
  u.search = new URLSearchParams([['q', q], ...['identifier', 'title', 'creator', 'year', 'language', 'volume', 'imagecount'].map((f) => ['fl[]', f]), ['rows', many], ['page', Math.floor(from / many) + 1], ['output', 'json']]);
  const { response } = await json(u, signal);
  return {
    total: response.numFound,
    rows: response.docs.map((d) => ({ lib: 'archive', title: first(d.title), author: first(d.creator).replace(/,\s*(?:\d{4}\??\s*-.*|(?:active|ca\.?|approximately|b\.|d\.)\s.*)$/, '').replace(/^([^,]+), ([^,]+)$/, '$2 $1'), lang: codeOf(d.language), key: d.identifier, more: '', year: first(d.year), volume: first(d.volume), pages: first(d.imagecount) })),
  };
}
export const searchWiki = wikiSearch;

// ------------------------------------------------------------------ fetching
async function json(url, signal) {
  const r = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!r.ok) throw Object.assign(new Error(`${r.status}`), { status: r.status });
  return r.json();
}
/** A file, piece by piece: → Blob. step(share of it that is here) */
async function take(url, { step = () => {}, size = 0, signal, type = '' } = {}) {
  const r = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!r.ok) throw Object.assign(new Error(`${r.status}`), { status: r.status });
  const total = size || (r.headers.get('content-encoding') ? 0 : +r.headers.get('content-length')) || 0;
  if (!r.body || !r.body.getReader) return new Blob([await r.arrayBuffer()], { type });
  const from = r.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await from.read();
    if (done) break;
    parts.push(value);
    n += value.length;
    step(total ? Math.min(0.99, n / total) : 1 - 1 / (1 + n / 4e5));
  }
  return new Blob(parts, { type });
}
const enc = encodeURIComponent;
const path = (p) => p.split('/').map(enc).join('/');
const nameFor = (row, ext) => `${(row.title || row.key).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'book'}${ext}`;
const cors = (id, name) => `https://archive.org/cors/${enc(id)}/${path(name)}`;

const FETCH = {
  async archive(row, o) {
    const { files = [], metadata = {} } = await json(`https://archive.org/metadata/${enc(row.key)}`, o.signal);
    // (which way it is read: the Archive says so, or its language does)
    row.rtl = metadata['page-progression'] ? metadata['page-progression'] === 'rl' : /^(?:he|ar|fa|ur|yi)$/.test(row.lang);
    const all = files.filter((f) => f.name && f.private !== 'true').filter((f) => /\.pdf$/i.test(f.name) && !/_encrypted|_bw\.pdf$/i.test(f.name));
    const best = ['Text PDF', 'Additional Text PDF', 'Image Container PDF', 'Grayscale PDF'].map((x) => all.find((f) => f.format === x)).find(Boolean) || all.sort((a, b) => b.size - a.size)[0];
    if (!best) throw Object.assign(new Error('404'), { status: 404 });
    const b = await take(cors(row.key, best.name), { ...o, size: +best.size, type: 'application/pdf' });
    return new File([b], nameFor(row, '.pdf'), { type: 'application/pdf' });
  },
  async wikisource(row, o) {
    return new File([await wikiBook(row, o)], nameFor(row, '.epub'));
  },
};

/** What a row stands for → a File, as if you had chosen it yourself. */
export const fetchRow = (row, { step = () => {}, signal } = {}) => FETCH[row.lib](row, { step, signal });
/** How a book on the shelf says where it came from. */
export const sourceOf = (row) => `${row.lib}:${row.key}`;
