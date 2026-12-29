// Books made here: a text or an EPUB, set as a book by the typesetter (js/type, at work in worker.js) and from then on a PDF
// like any other. What it was made from is kept, so it can be set again in another way: your place, the bookmarks and what is
// highlighted go with the words, and what you wrote by hand with the line it stands beside.

import { fromOf, leavesOf, pagesAt, spreadOf, startOf } from './leaves.js';
import { openPdf, readOutline } from './pdfdoc.js';
import { NUMS, pdfNames } from './text.js';
import * as store from './store.js';
import { followsWords, moveMarks } from './textmarks.js';

export const isText = (f) => /\.(?:epub|txt|text|md|markdown|xml|tei|json|json\.gz)$/i.test(f.name) || /^(?:application\/(?:epub\+zip|(?:tei\+)?xml)|text\/(?:plain|markdown|xml))$/i.test(f.type);

// ------------------------------------------------------------------ the typesetter
let worker = null;
let count = 0;
let rest = 0;
const waiting = new Map();

function ask(msg, step = null) {
  clearTimeout(rest);
  if (!worker) {
    worker = new Worker(new URL('./type/worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = async ({ data }) => {
      if (data.picture) {
        const got = await unpack(data.bytes, data.type).catch(() => null);
        worker.postMessage({ pictured: data.picture, got });
        return;
      }
      const w = waiting.get(data.id);
      if (!w) return;
      if (data.step != null) return w.step && w.step(data.step);
      waiting.delete(data.id);
      if (data.failed) w.reject(new Error(data.failed));
      else w.resolve(data.done);
      // (its typefaces take room: it goes home when there is nothing more to do)
      if (!waiting.size) rest = setTimeout(quit, 90000);
    };
    worker.onerror = (e) => {
      const err = new Error(e.message || 'the typesetter could not start');
      for (const w of waiting.values()) w.reject(err);
      waiting.clear();
      quit();
    };
  }
  const id = ++count;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, step });
    worker.postMessage({ id, ...msg });
  });
}
function quit() {
  if (worker) worker.terminate();
  worker = null;
}
/** What it is doing isn't wanted any more. */
export function abandon() {
  const err = new Error('abandoned');
  for (const w of waiting.values()) w.reject(err);
  waiting.clear();
  quit();
}

/**
 * Set a book: { pdf (bytes), pages, front, rtl, style, sheet, map, about, cover }. key: what it is kept by at the case;
 * file: { name, bytes } or () => that, when it has to be read (again).
 */
export async function typeset({ key, file, choice, only = 0, cover = false, pictures = null }, step = null) {
  const pics = pictures && pictures.length ? { pictures } : {};
  let done = await ask({ key, file: typeof file === 'function' ? null : file, choice, only, cover, ...pics }, step);
  if (done.need) done = await ask({ key, file: await file(), choice, only, cover, ...pics }, step);
  return done;
}

const LARGE = 1900; // px: as large as a picture on a page needs to be
/** A picture as the PDF takes it: { w, h, jpeg } or { w, h, grey | rgb }. */
async function unpack(bytes, type) {
  const c = await canvasOf(bytes, type, LARGE, 1400);
  const { width: w, height: h } = c;
  const px = c.getContext('2d').getImageData(0, 0, w, h).data;
  // drawings and signs stay sharp, photographs become a JPEG
  let grey = true;
  const seen = new Set();
  for (let i = 0; i < px.length; i += 4) {
    if (grey && Math.abs(px[i] - px[i + 1]) + Math.abs(px[i + 1] - px[i + 2]) > 12) grey = false;
    if (seen.size < 400 && i % 28 === 0) seen.add((px[i] >> 2) | ((px[i + 1] >> 2) << 6) | ((px[i + 2] >> 2) << 12));
  }
  if (seen.size >= 400 && !grey) {
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
    return { w, h, comps: 3, jpeg: new Uint8Array(await blob.arrayBuffer()) };
  }
  const n = grey ? 1 : 3;
  const out = new Uint8Array(w * h * n);
  for (let i = 0, o = 0; i < px.length; i += 4) for (let k = 0; k < n; k++) out[o++] = px[i + k];
  return grey ? { w, h, grey: out } : { w, h, rgb: out };
}

async function canvasOf(bytes, type, large, drawn = 0) {
  const url = URL.createObjectURL(new Blob([bytes], { type: type || 'image/jpeg' }));
  try {
    const im = new Image();
    im.src = url;
    await im.decode();
    const w = im.naturalWidth || 800;
    const h = im.naturalHeight || 600;
    let k = Math.min(1, large / Math.max(w, h));
    if (drawn && /svg/.test(type)) k = drawn / Math.max(w, h); // (a drawing has no size of its own)
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff';
    x.fillRect(0, 0, c.width, c.height);
    x.imageSmoothingQuality = 'high';
    x.drawImage(im, 0, 0, c.width, c.height);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}
/** An EPUB's cover, as a canvas; null if it can't be shown. */
export const coverOf = (made) => (made.cover ? canvasOf(made.cover.bytes, made.cover.type, 1500, 1400).catch(() => null) : Promise.resolve(null));

// ------------------------------------------------------------------ how it is set
const KEY = 'folio.type.v1';
/** How new books are set: {} lets each have what suits it best. */
export function newChoice() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '{}') || {};
  } catch {
    return {};
  }
}
export function keepChoice(choice) {
  try {
    if (choice && Object.keys(choice).length) localStorage.setItem(KEY, JSON.stringify(choice));
    else localStorage.removeItem(KEY);
  } catch {}
}

/** Told apart by what is in it: the same file added twice is one book. */
export async function printOf(bytes) {
  if (crypto.subtle) return `t${[...new Uint8Array(await crypto.subtle.digest('SHA-1', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')}:${bytes.byteLength}`;
  let h = 5381;
  for (const b of new Uint8Array(bytes)) h = (Math.imul(h, 33) ^ b) >>> 0;
  return `t${h.toString(16)}:${bytes.byteLength}`;
}

/** What a book's meta says about how it was made. */
export const saidOf = (made, choice, was = null) => ({
  ...(made.about || was),
  style: made.style,
  choice,
  front: made.front,
  ...(made.sheet ? { sheet: made.sheet } : { sheet: undefined }),
});

// ------------------------------------------------------------------ places in it
/** Where every line stands (worker.js: mapOf), and where a place in the text is now. */
export class Places {
  constructor(map, rtl) {
    this.map = map;
    this.rtl = rtl;
    this.pages = map.lines.length;
  }
  /** The place page n begins with: [block, letter]. */
  at(n) {
    const p = this.map.places;
    const i = Math.min(this.pages, Math.max(1, n)) - 1;
    return [p[2 * i], p[2 * i + 1]];
  }
  /** The page it is on: the last one that doesn't begin after it. */
  page([b, l]) {
    let best = 0;
    let top = null;
    for (let k = 0; k < this.pages; k++) {
      const n = this.rtl ? this.pages - k : k + 1;
      const [x, y] = this.at(n);
      if (x > b || (x === b && y > l)) continue;
      if (!top || x > top[0] || (x === top[0] && y > top[1])) {
        top = [x, y];
        best = n;
      }
    }
    return best || (this.rtl ? this.pages : 1);
  }
}

/**
 * The places and marks of a book set in one way, in the same book set in another. from: { meta, marks, blob, map };
 * to: { doc, map, rtl, pages } → { spread (null: not begun), bookmarks, flagNames, at, marks (null: none) }
 */
export async function carry(from, to) {
  const { meta } = from;
  const lay = fromOf(meta);
  const was = new Places(from.map, !!meta.rtl);
  const now = new Places(to.map, to.rtl);
  // places are remembered by the word they were first at, so that trying one style after another doesn't wander off
  const { at = {} } = meta.text || {};
  const word = (s) => {
    if (at[s] && at[s][0] >= 0) return at[s];
    const { left, right } = pagesAt(lay, meta.pages, s);
    // The page read first on a spread tells where the spread is. A front-matter
    // page (the title page: block -1) has no place in the text, so a spread
    // opening on one (the title page facing the body's first page) takes its
    // place from the other page: the body's first words, not the cover.
    let front = null;
    for (const n of meta.rtl ? [right, left] : [left, right]) {
      if (!n) continue;
      const w = was.at(n);
      if (w[0] >= 0) return w;
      front ??= w;
    }
    return front || was.at(meta.rtl ? right || left : left || right || 1);
  };
  const kept = {};
  const go = (s) => {
    const w = word(s);
    const n = spreadOf(1, now.page(w));
    kept[n] = w;
    return n;
  };
  const spread = meta.spread != null && meta.spread !== startOf(meta) ? Math.min(go(meta.spread), leavesOf(to.pages)) : null;
  const flagNames = {};
  const flags = (meta.bookmarks || []).map((s) => {
    const n = go(s);
    if ((meta.flagNames || {})[s]) flagNames[n] = meta.flagNames[s];
    return n;
  });
  // MyLike: the spread the favorite's bookmark flag sits at follows its words too.
  const fav = meta.mylikeFav != null && (meta.bookmarks || []).includes(meta.mylikeFav) ? go(meta.mylikeFav) : null;
  let marks = null;
  if ([...from.marks.values()].some((l) => l.length)) {
    const before = await openPdf(await from.blob.arrayBuffer());
    try {
      ({ marks } = await moveMarks(from.marks, { doc: before, map: from.map, was }, { doc: to.doc, map: to.map, now }));
    } finally {
      before.destroy();
    }
  }
  return { spread, bookmarks: [...new Set(flags)].sort((a, b) => a - b), flagNames, fav, at: kept, marks };
}

/** Are two of them set alike, so that a page of one is that page of the other? */
export const setAlike = (a, b) => a.pages === b.pages && a.text.style === b.text.style && JSON.stringify(Object.entries(a.text.choice || {}).sort()) === JSON.stringify(Object.entries(b.text.choice || {}).sort());

/**
 * Set a book anew. ready(): it is about to be changed (the book is to lie still from here on); it gives its meta, and its
 * marks as they are now if it is open. The meta is changed.
 */
export async function resetBook(meta, choice, { ready = null, step = null } = {}) {
  const old = await store.getMade(meta.id);
  if (!old || !old.src) throw new Error('What this book was made from is missing');
  const made = await typeset({ key: meta.fingerprint, file: async () => ({ name: old.srcName, bytes: await old.src.arrayBuffer() }), choice, ...(old.pictures ? { pictures: old.pictures } : {}) }, step);
  let marks = null;
  if (ready) ({ meta, marks } = ready());
  const pdf = new Blob([made.pdf], { type: 'application/pdf' });
  marks = marks || (await store.getMarks(meta.id));
  const { at: _, ...said } = meta.text;
  let gone = null;
  let doc = null;
  let labels = null;
  try {
    doc = await openPdf(made.pdf.slice());
    gone = await carry({ meta, marks, blob: old.blob, map: old.map }, { doc, map: made.map, rtl: made.rtl, pages: made.pages });
    const vp = (await doc.getPage(Math.min(doc.numPages, made.front + 1))).getViewport({ scale: 1 });
    meta.pageW = vp.width;
    meta.pageH = vp.height;
    meta.aspect = vp.width / vp.height;
    meta.outline = (await readOutline(doc)).slice(0, 400);
    labels = await pdfNames(doc);
  } finally {
    if (doc) doc.destroy();
  }
  meta.pages = made.pages;
  if (made.rtl) meta.rtl = true;
  else delete meta.rtl;
  meta.spread = gone.spread ?? startOf(meta);
  meta.bookmarks = gone.bookmarks;
  if (gone.fav != null) meta.mylikeFav = gone.fav;
  else delete meta.mylikeFav;
  if (Object.keys(gone.flagNames).length) meta.flagNames = gone.flagNames;
  else delete meta.flagNames;
  for (const k of ['side', 'near', 'back', 'nums', 'own', 'from']) delete meta[k];
  if (labels) meta.nums = { v: NUMS, labels };
  meta.size = pdf.size;
  meta.text = { ...saidOf(made, choice, said), at: gone.at };
  await store.resetBook(meta, pdf, { src: old.src, srcName: old.srcName, ...(old.pictures ? { pictures: old.pictures } : {}), map: made.map }, gone.marks);
}

/** Has anything been written in it by hand (what is highlighted along the lines goes with the words)? */
export async function writtenIn(id, marks = null) {
  for (const list of (marks || (await store.getMarks(id))).values()) if (list.some((s) => !followsWords(s))) return true;
  return false;
}
