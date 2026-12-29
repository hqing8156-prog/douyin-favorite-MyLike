// The typesetter at its case, out of the way of the page you are reading (textbook.js asks it): reads a text or an EPUB, sets
// it as a book, and hands back the PDF with a map of where everything went.

import { CURIOS, lookFor, suggest } from './styles.js';
import { prepare } from './load.js';
import { decodeText, noText, readTxt, tongue } from './txt.js';
import { readEpub } from './epub.js';
import { inflate } from './faces.js';
import { haveScenes, setScenes } from './scenes.js';
import { isReadingFile, isTei, readReadingFile, readTei } from './tei.js';
import { Book, plainOf } from './compose.js';
import { Columns } from './columns.js';

const dir = new URL('../../assets/type/', import.meta.url);
async function get(name) {
  const r = await fetch(new URL(name, dir));
  if (!r.ok) throw new Error(`${name} is missing`);
  return r;
}
const bin = async (n) => new Uint8Array(await (await get(n + '.bin')).arrayBuffer());
const text = async (n) => (await get(n + '.txt')).text();

// ------------------------------------------------------------------ pictures (only the page can unpack them)
const asked = new Map();
let asks = 0;
function picture(bytes, type) {
  // a JPEG goes into the PDF as it is, unless it is far larger than a page needs
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.length < 1.5e6) {
    for (let i = 2; i + 9 < bytes.length; ) {
      if (bytes[i] !== 0xff) break;
      const m = bytes[i + 1];
      if (m >= 0xc0 && m <= 0xc2) {
        const h = (bytes[i + 5] << 8) | bytes[i + 6];
        const w = (bytes[i + 7] << 8) | bytes[i + 8];
        if (Math.max(w, h) > 2400) break;
        return Promise.resolve({ w, h, comps: bytes[i + 9], jpeg: bytes });
      }
      i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    }
  }
  return new Promise((resolve) => {
    const n = ++asks;
    asked.set(n, resolve);
    const copy = bytes.slice();
    postMessage({ picture: n, bytes: copy, type }, [copy.buffer]);
  });
}

// ------------------------------------------------------------------ the books at hand
const stories = new Map(); // key → story, the last few
async function storyOf(key, file, step) {
  let s = stories.get(key);
  if (!s) {
    if (!file) return null;
    let bytes = new Uint8Array(file.bytes);
    // (told by what is in it, not by its name)
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await inflate(bytes);
    const zipped = bytes[0] === 0x50 && bytes[1] === 0x4b;
    if (!zipped && noText(bytes)) throw new Error('no text');
    const plain = zipped ? '' : decodeText(bytes);
    // (the plays, line by line: scenes.js)
    if (!haveScenes() && (zipped || /[\u1f00-\u1fff]/.test(plain.slice(0, 200000)))) await text('scenes').then(setScenes, () => {});
    s = zipped ? await readEpub(bytes, { picture, step }) : readPlain(plain, file.name);
    s.kind = zipped ? 'epub' : 'txt';
  }
  stories.delete(key);
  stories.set(key, s);
  if (stories.size > 2) stories.delete(stories.keys().next().value);
  return s;
}

/** A text, or an edition in XML or in one of The Greek Library's reading files. */
const readPlain = (s, name) => (isTei(s) ? readTei(s, name) : isReadingFile(s) ? readReadingFile(s) : readTxt(s, name));

/** What the shelf and the panel want to know about it. */
const about = (s) => ({
  kind: s.kind,
  title: s.title,
  subtitle: s.subtitle || '',
  author: s.author || '',
  year: s.year || 0,
  lang: s.lang || '',
  suits: Object.keys(CURIOS).filter((k) => !CURIOS[k].hidden && CURIOS[k].suits(s)),
  best: suggest(s),
  notes: s.notes.size,
});

const LETTERS = /[\p{L}\p{N}]/gu;
/**
 * Where each line went, page by page: [block, letter (how many letters and figures of the block come before it), left,
 * right, base line] × lines, in points from the page's left and head.
 */
function mapOf(made, story) {
  const texts = new Map();
  const notes = [...story.notes.values()];
  const before = (i, at) => {
    // (below −999: a note's paragraph, compose.noteNumber)
    const b = i <= -1000 ? (notes[Math.floor(-i / 1000) - 1] || [])[-i % 1000] : story.blocks[i];
    if (!b || !b.runs) return 0;
    if (!texts.has(i)) texts.set(i, plainOf(b.runs));
    return (texts.get(i).slice(0, at).match(LETTERS) || []).length;
  };
  return {
    places: Float32Array.from(made.places.flatMap(([i, at]) => [i, at >= 1e9 ? 1e9 : before(i, at)])),
    lines: made.spots.map((q) => Float32Array.from(q.flatMap(([i, at, a, b, y]) => [i, before(i, at), a, b, y]))),
  };
}

/** Pictures the file came with (a markdown body's own { url, type, bytes }): unpacked once, under their address. */
const COVER_PICTURE = 'mylike:cover'; // the article's cover, printed under the title on the title page
async function addPictures(story, pictures) {
  if (!pictures || !pictures.length) return;
  for (const p of pictures) {
    if (!p || !p.url || !p.bytes) continue;
    if (p.url === COVER_PICTURE) {
      if (story.coverIm) continue;
      const im = await picture(p.bytes, p.type || '').catch(() => null);
      if (im && im.w > 24 && im.h > 24) story.coverIm = { ...im, key: COVER_PICTURE };
      continue;
    }
    if (story.images.has(p.url)) continue;
    const im = await picture(p.bytes, p.type || '').catch(() => null);
    if (im && im.w > 24 && im.h > 24) story.images.set(p.url, { ...im, key: p.url });
  }
}

async function set({ key, file, choice, only = 0, cover = false, pictures = null }, step) {
  const story = await storyOf(key, file, (x) => step(0.3 * x));
  if (!story) return { need: true };
  await addPictures(story, pictures);
  // MyLike sends a work's title, author and cover while its body is still on
  // the way: with a title page to set, that much already makes a book (its
  // title page and the leaf after it), which the full body then replaces. A
  // file with nothing at all in it is still no book.
  if (!story.blocks.length) {
    if (!String(story.title || '').trim()) throw new Error('empty');
    // Its words are the title and author: read them for the Chinese faces.
    const t = tongue(`${story.title} ${story.author || ''}`);
    if (!story.han && t.han > 0.3) Object.assign(story, { lang: t.lang, greek: 0, han: t.han });
  }
  const look = lookFor(choice || {}, story);
  const { type, hyphens } = await prepare(look, story, { bin, text });
  const book = look.columnar ? new Columns(story, look, type) : new Book(story, look, type, hyphens);
  const made = book.make({ only, step: (x) => step(0.3 + 0.6 * x) });
  const pdf = await made.pdf.save();
  return {
    pdf,
    pages: made.pages,
    front: made.front,
    rtl: !!made.rtl,
    style: look.id,
    sheet: look.sheet || (look.paper ? { type: look.paper } : null),
    ...(only ? {} : { map: mapOf(made, story), about: about(story) }),
    ...(cover && story.cover && story.cover.bytes ? { cover: { type: story.cover.type, bytes: story.cover.bytes.slice() } } : {}),
  };
}

let line = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.pictured) {
    asked.get(data.pictured)(data.got);
    asked.delete(data.pictured);
    return;
  }
  const { id } = data;
  let told = 0;
  const step = (x) => {
    if (x - told < 0.04) return;
    told = x;
    postMessage({ id, step: x });
  };
  line = line.then(async () => {
    try {
      const done = await set(data, step);
      postMessage({ id, done }, [done.pdf && done.pdf.buffer, done.cover && done.cover.bytes.buffer].filter(Boolean));
    } catch (err) {
      console.error('typesetter', err);
      postMessage({ id, failed: (err && err.message) || String(err) });
    }
  });
};
