// MyLike ↔ Folio bridge.
//
// The MyLike desktop app embeds the Folio reader in an iframe (kept alive for
// the whole session) and sends one text work at a time:
//   { type: 'mylike:open', book: { id, title, author, markdown, cover, date } }
// A text work from a local folder sends its file instead of a markdown body:
//   { id, title, author, cover, date, source: { url, name, fingerprint } }
// and the bridge fetches the EPUB/text file so Folio's importer reads it itself.
// This module turns the source into a book with Folio's own importer
// (library.js → textbook.js, so it is typeset by compose.js on the Song/Kai
// faces or read as an EPUB), opens it in the 3D reader and reports back:
//   { type: 'mylike:frame-ready' }  bridge loaded
//   { type: 'mylike:opened', workId, id, pages, reused }  the book is in the reader
//   { type: 'mylike:back' }  Folio's Back button / Escape was pressed
//   { type: 'mylike:error', workId, message }
// The list's “文字” pressed again shows Folio's own 3D shelf in the same warm frame:
//   host → here: { type: 'mylike:shelf' }  put the open book back and stand the shelf
//   here → host: { type: 'mylike:openWork', workId }  a book picked on the shelf or its list
//   here → host: { type: 'mylike:shelf-shown', count }  the shelf is up (count 0: empty)
//
// `workId` is the MyLike work id, so the host can ignore messages that belong
// to a work it has already navigated away from.
import { letterAt } from './text.js'
import { fromOf, leavesOf, spreadOf } from './leaves.js'
import { printOf } from './textbook.js'

const host = window.parent !== window ? window.parent : null

const post = (message) => host && host.postMessage(message, '*')

// The look the app gives every text work by default: Folio's Modern style, its
// smallest face on its tightest leading over the broadest measure, with no
// running title over the pages — the same page the original Folio shows.
// After that the reader's own Aa panel (size, leading, margins, style) is the
// one place to change it, and each book keeps what was chosen there.
const STYLE = 'modern'
const SIZE = 0
const LEAD = 0
const WIDE = 0
const HEAD = false
// One title page with the article's title and author; no half-title before it
// and no contents (the book's cover is the article's cover picture).
const FRONT = 'title'
const CHOICE = { style: STYLE, size: SIZE, lead: LEAD, wide: WIDE, head: HEAD, front: FRONT }
const CHOICE_V = 2 // bump to re-set books made by an older bridge

/** The folio `choice` the app gives a new text. */
const defaultChoice = () => ({ ...CHOICE })

function sameChoice(meta) {
  const cur = (meta && meta.text && meta.text.choice) || {}
  const style = meta && meta.text && meta.text.style
  return (
    style === CHOICE.style &&
    (cur.size ?? 2) === CHOICE.size &&
    (cur.lead ?? 1) === CHOICE.lead &&
    (cur.wide ?? 1) === CHOICE.wide &&
    (cur.head ?? true) === CHOICE.head &&
    (cur.front ?? undefined) === CHOICE.front
  )
}

/**
 * Douyin writes line breaks in the article markdown as literal `<br/>` tags.
 * Folio's own markdown reader turns every one of them into a hard line break,
 * so a `<br/>` at the end of each short line left every line of a paragraph
 * standing apart. Bring the body to the form MyLike's article reader expects:
 * `<br>` becomes a newline, blank lines stay paragraph breaks, and the soft
 * wraps inside one paragraph are joined back into a single line.
 */
const CJK_EDGE = /[\u2018-\u201d\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/
const BLOCK_LINE = /^(?:#{1,6}(?:\s|$)|>|[-*+]\s|\d+[.)]\s|!\[|```|~~~|\|.*\||(?:[-*_]\s*){3,}$|<[a-zA-Z/])/
/** A picture's address made whole: Douyin wraps long image URLs over lines and puts `<br>` inside them. */
function wholeUrl(raw) {
  return String(raw || '')
    .replace(/\s+["'][^"']*["']\s*$/, '')
    .replace(/<br\s*\/?>/gi, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+(?=&)/g, '')
    .replace(/\s+(?=[A-Za-z][\w-]*=)/g, '&')
    .replace(/\s+/g, '')
    .replace(/^<|>$/g, '')
}
function cleanMarkdown(text) {
  const raw = String(text || '')
    .replace(/\r\n?/g, '\n')
    // pictures first: their addresses may be broken across lines by <br>
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (m, alt, dest) => `![${alt}](${wholeUrl(dest)})`)
    .replace(/<br\s*\/?>/gi, '\n')
  const out = []
  for (const piece of raw.split('\n')) {
    const line = piece.replace(/[ \t]+$/, '')
    const trimmed = line.trim()
    if (!trimmed) {
      out.push('')
      continue
    }
    const prev = out[out.length - 1]
    // headings, quotes, lists, pictures, fences, rules: a block of their own
    const glue = prev !== undefined && prev !== '' && !BLOCK_LINE.test(prev.trim()) && !BLOCK_LINE.test(trimmed)
    if (!glue) {
      out.push(line)
      continue
    }
    // soft wrap inside a paragraph: one line; no space between two CJK pieces
    const sep = CJK_EDGE.test(prev.slice(-1)) && CJK_EDGE.test(trimmed[0]) ? '' : ' '
    out[out.length - 1] = prev + sep + trimmed
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
}

/**
 * The article's title and author, as the book's own front matter: Folio's
 * markdown reader reads them into the story, so the title page prints them.
 */
function withAbout(markdown, title, author, date) {
  const clean = (value) => String(value || '').replace(/[\r\n]+/g, ' ').trim()
  const lines = []
  if (clean(title)) lines.push(`title: ${clean(title)}`)
  if (clean(author)) lines.push(`author: ${clean(author)}`)
  if (clean(date)) lines.push(`mylike-date: ${clean(date)}`)
  if (!lines.length) return markdown
  return `---\n${lines.join('\n')}\n---\n\n${markdown}`
}

/** A picture as a JPEG blob no larger than `max` pixels on its longer side. */
async function imageBlobOf(url, max = 1200) {
  if (!url || typeof url !== 'string') return null
  try {
    const img = new Image()
    // mylike://cover is another origin than mylike://ui: ask for CORS so the
    // canvas stays readable (toBlob would throw on a tainted canvas).
    img.crossOrigin = 'anonymous'
    img.src = url
    await Promise.race([
      img.decode(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000))
    ])
    const w = img.naturalWidth || img.width
    const h = img.naturalHeight || img.height
    if (!w || !h) return null
    const k = Math.min(1, max / Math.max(w, h))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(w * k))
    canvas.height = Math.max(1, Math.round(h * k))
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88))
  } catch {
    return null
  }
}

/** The article's cover picture, as a JPEG blob for the book's boards. */
const coverBlobOf = (url) => imageBlobOf(url, 1200)

const PICTURE_URL = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^)]*["'])?\s*\)/g

/**
 * The pictures of the article body, fetched through the app's cover proxy
 * (which caches them on disk and sends CORS) and packed for the typesetter:
 * [{ url, type, bytes }]. A picture that can't be had is left out.
 */
async function fetchPictures(markdown, known = null) {
  const urls = [...new Set([...String(markdown || '').matchAll(PICTURE_URL)].map((m) => m[1]))]
  const out = []
  const have = new Map((known || []).map((p) => [p.url, p]))
  const todo = []
  for (const url of urls) {
    if (!/^https:\/\//i.test(url)) continue
    if (have.has(url)) out.push(have.get(url))
    else todo.push(url)
  }
  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const url = todo[next++]
      const blob = await imageBlobOf(`mylike://cover/?url=${encodeURIComponent(url)}`, 1500)
      if (!blob) continue
      out.push({ url, type: blob.type || 'image/jpeg', bytes: new Uint8Array(await blob.arrayBuffer()) })
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, worker))
  return out
}

/** The article's cover picture, to print under the title on the book's title page. */
const COVER_PICTURE = 'mylike:cover'
async function fetchCoverPicture(cover, fallback = null) {
  const url = typeof cover === 'string' ? cover.trim() : ''
  if (!url) return fallback
  const blob = await imageBlobOf(url, 1200)
  if (!blob) return fallback
  return { url: COVER_PICTURE, type: blob.type || 'image/jpeg', bytes: new Uint8Array(await blob.arrayBuffer()) }
}

/** Bumped when the default cover look of a text work changes (2: stamped cloth in the cover's colour). */
const COVER_LOOK_V = 2

/**
 * The binding colours that echo the article's cover: Folio's own cloth analysis
 * (cover.js analyseCover → textures.js chooseLook) reads the cover picture and
 * picks the cloth, ink and foil that go with it, as it does for a picture a
 * reader puts on a book as a cover of their own.
 */
async function lookFromCover(meta, blob) {
  try {
    const [{ analyseCover }, { chooseLook, coverPicture }] = await Promise.all([
      import('./cover.js'),
      import('./textures.js')
    ])
    const img = await createImageBitmap(blob)
    let canvas
    try {
      const aspect = img.width > 0 && img.height > 0 ? img.width / img.height : 0.7
      canvas = coverPicture(img, aspect)
    } finally {
      if (typeof img.close === 'function') img.close()
    }
    const analysis = analyseCover(canvas)
    canvas.width = canvas.height = 1
    const { cloth, ink, accent } = chooseLook(meta.id, meta.title || '', { ...analysis, designed: true })
    return { cloth, ink, accent }
  } catch (error) {
    console.warn('[mylike-bridge] could not read the cover colours', error)
    return null
  }
}

/**
 * The article's own cover, kept with the book (Details can still pick it and
 * the title page prints it). By default the book's outer cover is Folio's own
 * stamped cloth binding instead of the cover picture, tinted with colours
 * close to that picture.
 */
async function ensureCover(app, meta, url) {
  const cover = typeof url === 'string' ? url.trim() : ''
  if (!cover || !meta) return
  const same = meta.mylikeCover === cover
  if (same && meta.mylikeCoverV === COVER_LOOK_V) return
  const blob = await coverBlobOf(cover)
  if (!blob) return
  const store = await import('./store.js')
  await store.putCover(meta.id, blob).catch(() => {})
  // A cover the reader picked by hand for this very picture stays as it is.
  const kept = same && meta.look && (meta.look.coverMode === 'cloth' || meta.look.coverMode === 'own')
  if (!kept) {
    const colours = await lookFromCover(meta, blob)
    meta.look = { ...(meta.look || {}), ...(colours || {}), coverMode: 'cloth' }
  }
  meta.mylikeCover = cover
  meta.mylikeCoverV = COVER_LOOK_V
  // Re-texture the standing book when it is already on the shelf.
  if (app && typeof app.updateMeta === 'function') await app.updateMeta(meta, { retexture: true }).catch(() => {})
  else await store.putBook(meta).catch(() => {})
}

function whenReady() {
  if (window.folioReady && window.folio) return Promise.resolve(window.folio)
  return new Promise((resolve) => {
    window.addEventListener('folio:ready', () => resolve(window.folio), { once: true })
  })
}

/** Short stable fingerprint of the body, so a changed article refreshes the book. */
function fingerprint(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(36)}-${text.length.toString(36)}`
}

/**
 * Wait until Folio is reading `id` (the book is opened straight onto its pages,
 * so `phase === 'reading'` is reached right away; the page pictures are drawn
 * as they arrive, with no cover held over the frame).
 */
function waitForReader(app, id, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const started = Date.now()
    const check = () => {
      if (nextBook || shelfOpen) return resolve(false) // superseded by a newer open request or the shelf
      const r = app.reader
      if (r.isOpen && r.phase === 'reading' && r.meta.id === id) return resolve(true)
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(check, 100)
    }
    check()
  })
}

/** Set a book anew in the app's default choice, when it isn't set that way yet. */
async function ensureChoice(app, meta) {
  // A PDF book has no typeset text (no Aa choices to change).
  if (!meta || !meta.text) return
  const store = await import('./store.js')
  // A book already made by this bridge keeps what the reader chose in Folio's
  // own Aa panel (type size, leading, margins, style); only older books take
  // the app's defaults.
  if (meta.mylikeChoiceV === CHOICE_V) return
  if (!sameChoice(meta)) await app.resetText(meta.id, defaultChoice())
  meta.mylikeChoiceV = CHOICE_V
  await store.putBook(meta).catch(() => {})
}

const LAYOUT_V = 5 // bump to re-set books laid out before the date on the title page got its Chinese signs

/** Set a book again when it was made before the title page's cover grew; the reader's Aa choices stay. */
async function ensureLayout(app, meta) {
  // Only a typeset book is set from its source; a PDF book is its own pages.
  if (!meta || !meta.text || meta.mylikeLayoutV === LAYOUT_V) return
  const store = await import('./store.js')
  const choice = { ...meta.text.choice, style: meta.text.style }
  await app.resetText(meta.id, choice)
  meta.mylikeLayoutV = LAYOUT_V
  await store.putBook(meta).catch(() => {})
}

/**
 * Whether a book's data is really in the library: the PDF the reader draws
 * and, for a text book, the source it is set from again. A record left behind
 * without them (its files went missing) would open onto blank placeholder
 * pages, so it must not be taken for a book at hand.
 */
async function bookUsable(store, meta) {
  if (!meta) return false
  try {
    const file = await store.getFile(meta.id)
    if (!file || !(file.size > 0)) return false
    // A PDF book is its own pages; a typeset book also needs the source it is
    // set from again (its `src`), or it would open onto placeholder pages.
    if (!meta.text) return true
    const made = await store.getMade(meta.id)
    return !!(made && made.src)
  } catch {
    return false
  }
}

/** Drop a book whose data went missing, so it never shadows a sound copy again. */
async function dropBook(app, store, meta) {
  console.warn('[mylike-bridge] dropping a book whose files are missing', meta.id, meta.source)
  await store.deleteBook(meta.id).catch(() => {})
  app.metas = app.metas.filter((m) => m.id !== meta.id)
}

/** After this work's book is open, let go of its older copies and stand-ins (never the one being read). */
async function keepOnlyBook(app, store, prefix, id) {
  const reader = app.reader
  const openId = reader && reader.isOpen && reader.meta && reader.meta.id
  const stale = app.metas.filter(
    (meta) =>
      meta.id !== id &&
      meta.id !== openId &&
      typeof meta.source === 'string' &&
      meta.source.startsWith(prefix)
  )
  for (const meta of stale) await store.deleteBook(meta.id).catch(() => {})
  if (!stale.length) return
  const drop = new Set(stale.map((meta) => meta.id))
  app.metas = app.metas.filter((m) => !drop.has(m.id))
  // The shelf stands every work in the library: let go of the dropped copies
  // now, keeping the book being read selected.
  if (app.arrange) app.arrange(id)
}

/** The article body of a markdown source: everything after its front matter. */
function bodyOfMarkdown(source) {
  return String(source || '')
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
    .trim()
}

/**
 * Give an already-made book new text in place, instead of deleting it and
 * importing a new one: the book keeps its id, so the reader's place (carried
 * over by the text it stood at), bookmarks, notes and the Aa panel's settings
 * stay, and a reader who already turned past the title page of the waiting
 * copy lands on the first page of the body rather than back on the title page.
 */
async function retypeBook(app, meta, { markdown, source, cover }) {
  const store = await import('./store.js')
  const old = await store.getMade(meta.id)
  if (!old || !old.src) {
    // The book's source went missing (storage trouble): there is nothing to set
    // the new body from. Drop the husk so the caller makes the book afresh.
    console.warn(
      '[mylike-bridge] book source missing, making it anew',
      meta.id,
      meta.source,
      old ? Object.keys(old) : 'no file'
    )
    await store.deleteBook(meta.id).catch(() => {})
    app.metas = app.metas.filter((m) => m.id !== meta.id)
    return false
  }
  const reader = app.reader
  const reading = () =>
    !!(reader && reader.isOpen && reader.phase === 'reading' && reader.meta.id === meta.id)
  const wasAt = reading() ? Math.round(Number(reader.s) || 0) : Math.round(Number(meta.spread) || 0)
  const wasBodyless = meta.mylikePending === true || !bodyOfMarkdown(await old.src.text().catch(() => ''))
  const oldPics = Array.isArray(old.pictures) ? old.pictures : []
  const coverUrl = typeof cover === 'string' ? cover.trim() : ''
  const oldCover = oldPics.find((p) => p.url === COVER_PICTURE) || null
  const sameCover = !!oldCover && meta.mylikeCover === coverUrl
  const [bodyPics, coverPic] = await Promise.all([
    fetchPictures(markdown, oldPics).catch(() => oldPics.filter((p) => p.url !== COVER_PICTURE)),
    sameCover ? Promise.resolve(oldCover) : fetchCoverPicture(cover, oldCover).catch(() => oldCover)
  ])
  const pictures = coverPic ? [coverPic, ...bodyPics] : bodyPics
  const src = new Blob([markdown], { type: 'text/plain' })
  const choice =
    meta.mylikeChoiceV === CHOICE_V && meta.text
      ? { ...(meta.text.choice || {}), style: meta.text.style }
      : defaultChoice()
  meta.fingerprint = await printOf(new Uint8Array(await src.arrayBuffer()))
  meta.source = source
  delete meta.mylikePending
  meta.mylikeChoiceV = CHOICE_V
  meta.mylikeLayoutV = LAYOUT_V
  const made = { src, srcName: old.srcName, map: old.map }
  if (pictures.length) made.pictures = pictures
  await store.resetBook(meta, old.blob, made)
  await ensureCover(app, meta, cover)
  await app.resetText(meta.id, choice)
  if (wasBodyless && wasAt > 0) {
    // The waiting copy's title page was already turned: open the body's first spread
    const front = Number(meta.text && meta.text.front) || 0
    const from = fromOf(meta)
    const target = Math.min(
      spreadOf(from, front + 1),
      Math.max(0, leavesOf(meta.pages, from) - 1)
    )
    meta.spread = target
    await store.putBook(meta).catch(() => {})
    // The book may be re-opening right now (resetNow reopens it): turn once it reads
    for (let tries = 0; tries < 100; tries++) {
      if (!reader || !reader.isOpen || reader.meta.id !== meta.id) break
      if (reading()) {
        reader.goToSpread(target)
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  return true
}

/**
 * The library index as the store has it, keeping the meta objects already in
 * hand for books that are still there: the open reader and the shelf hold those
 * very objects, and swapping in fresh copies would leave reader and index out
 * of step (a re-set book's new page count would never reach the reader).
 */
async function syncMetas(app, store) {
  const fresh = await store.listBooks()
  const old = new Map(app.metas.map((m) => [m.id, m]))
  app.metas = fresh.map((m) => {
    const had = old.get(m.id)
    if (!had) return m
    for (const key of Object.keys(had)) if (!(key in m)) delete had[key]
    Object.assign(had, m)
    return had
  })
  return app.metas
}

/**
 * The local text/EPUB file behind a book, when the work comes from a local
 * folder instead of a Douyin article. Only the app's own book address is taken.
 */
function fileSourceOf(book) {
  const source = book && typeof book.source === 'object' && book.source !== null ? book.source : null
  if (!source) return null
  const url = typeof source.url === 'string' ? source.url.trim() : ''
  if (!/^mylike:\/\/local\/book\//.test(url)) return null
  return {
    url,
    name: typeof source.name === 'string' ? source.name.trim() : '',
    fingerprint: String(source.fingerprint || '')
  }
}

/**
 * Fetches a local folder's book file so Folio's own importer reads it: a
 * PDF as a PDF book, an EPUB/text/markdown/XML typeset as a text book.
 */
async function fetchSourceFile(source) {
  const res = await fetch(source.url, { cache: 'no-store' })
  if (!res.ok) throw new Error(`无法读取本地文字作品文件（${res.status}）。`)
  const buf = await res.arrayBuffer()
  if (!buf.byteLength) throw new Error('本地文字作品文件是空的。')
  const name = source.name || 'book.txt'
  const type = /\.pdf$/i.test(name)
    ? 'application/pdf'
    : /\.epub$/i.test(name)
      ? 'application/epub+zip'
      : /\.(?:md|markdown)$/i.test(name)
        ? 'text/markdown'
        : /\.(?:xml|tei)$/i.test(name)
          ? 'text/xml'
          : /\.(?:json|json\.gz)$/i.test(name)
            ? 'application/json'
            : 'text/plain'
  return new File([buf], name, { type })
}

async function openTextWork(book) {
  if (!book || typeof book.id !== 'string') return
  const sourceFile = fileSourceOf(book)
  if (!sourceFile && typeof book.markdown !== 'string') return
  const app = await whenReady()
  const store = await import('./store.js')
  // Folio embedded in MyLike boots without reading its library: load the index
  // here so existing books are found and reuse keeps its work.
  await syncMetas(app, store)
  const title = String(book.title || '').trim() || '未命名作品'
  const author = String(book.author || '').trim()
  bookAuthor = author
  // The platform may not have sent the article body yet: the reader still opens
  // the work (title, author, cover) on its title page, marked as waiting so the
  // full text that arrives later is set into the same book. A local folder's
  // text/EPUB file is complete on disk, so it is never waiting.
  const waiting = !sourceFile && !String(book.markdown || '').trim()
  const markdown = sourceFile ? '' : withAbout(cleanMarkdown(book.markdown), title, author, book.date)
  const cover = typeof book.cover === 'string' ? book.cover.trim() : ''
  // The waiting copy gets the article's cover too: a work whose body never
  // arrives (unavailable, removed) stays on this title page, and without the
  // cover it is just a bare title and a date. The cover is served from the
  // app's local cache, so fetching it costs one local read.
  const bookCover = cover
  const prefix = `mylike:${book.id}:`
  // (p1: full articles made with pictures and the title page, keyed by the
  //  body's fingerprint; f1-: a local folder's text/EPUB file, keyed by the
  //  file's version; wait2-: the title-page stand-in while the body loads)
  const source = sourceFile
    ? `${prefix}f1-${fingerprint(`${sourceFile.name}\u0000${sourceFile.fingerprint}`)}`
    : waiting
      ? `${prefix}wait2-${fingerprint(`${markdown}\u0000${cover}`)}`
      : `${prefix}p1-${fingerprint(markdown)}`
  const choice = defaultChoice()
  // Newest first: among several copies of the same work the latest one is the
  // one made from the current body, not an old copy left by an older bridge.
  const known = app.metas
    .filter((meta) => typeof meta.source === 'string' && meta.source.startsWith(prefix))
    .sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0))
  // A file book is never mistaken for an article of the same work id and the
  // other way round.
  const fullPrefix = sourceFile ? `${prefix}f1-` : `${prefix}p1-`
  const full = known.filter((meta) => meta.source.startsWith(fullPrefix))
  const exact = known.filter((meta) => meta.source === source)
  const knownSame =
    waiting || !sourceFile ? known : known.filter((meta) => meta.source.startsWith(fullPrefix))
  // While the body is on its way prefer a full book at hand over a waiting
  // title page; once it is here prefer the exact copy, then a full book.
  // A copy whose files went missing is dropped instead of opened: opening it
  // only shows Folio's placeholder pages (no cover, no text to read).
  const candidates = [...new Set([...(waiting ? [...full, ...exact] : [...exact, ...full]), ...knownSame])]
  let existing = null
  for (const meta of candidates) {
    if (await bookUsable(store, meta)) {
      existing = meta
      break
    }
    await dropBook(app, store, meta)
  }
  if (existing && (waiting || existing.source === source)) {
    // Already made (or still waiting for the body while a copy is at hand):
    // never replace it, so the reader's place and settings stay; bring an older
    // copy up to the app's look, then open it where the reader left it.
    try {
      await ensureChoice(app, existing)
      await ensureLayout(app, existing)
      await ensureCover(app, existing, bookCover)
    } catch (error) {
      console.error('[mylike-bridge] could not re-set the book', error)
    }
    if (nextBook || shelfOpen) return
    // The new book unfolds at once: whatever book was on the reader is put
    // away without a closing animation and this one swings open straight from
    // the front of the shelf.
    app.openTextBook(existing.id)
    const opened = await waitForReader(app, existing.id)
    if (nextBook || shelfOpen) return
    if (!opened) throw new Error('Folio 未能打开阅读视图。')
    if (existing.text) warmAuthorPage(app)
    await keepOnlyBook(app, store, prefix, existing.id)
    post({ type: 'mylike:opened', workId: book.id, id: existing.id, pages: existing.pages, reused: true })
    return
  }
  if (existing && !sourceFile) {
    // The body has arrived (or the article was edited since the last visit):
    // set it into the same book, keeping the reader's place, marks and settings.
    let mended = false
    try {
      mended = await retypeBook(app, existing, { markdown, source, cover })
    } catch (error) {
      console.error('[mylike-bridge] could not set the new body into the old book', error)
    }
    if (mended) {
      if (nextBook || shelfOpen) return
      app.openTextBook(existing.id)
      const opened = await waitForReader(app, existing.id)
      if (nextBook || shelfOpen) return
      if (!opened) throw new Error('Folio 未能打开阅读视图。')
      warmAuthorPage(app)
      await keepOnlyBook(app, store, prefix, existing.id)
      post({ type: 'mylike:opened', workId: book.id, id: existing.id, pages: existing.pages, reused: true })
      return
    }
    // The old copy could not be mended (its source was missing): let the import
    // below make the book afresh rather than leave the reader with an error.
  }
  const library = await import('./library.js')
  let importFile
  let pictures = null
  if (sourceFile) {
    // A local folder's file: Folio reads the PDF, EPUB, text, markdown or XML itself.
    importFile = await fetchSourceFile(sourceFile)
  } else {
    const [bodyPics, coverPic] = await Promise.all([
      fetchPictures(markdown).catch(() => []),
      bookCover ? fetchCoverPicture(bookCover).catch(() => null) : Promise.resolve(null)
    ])
    pictures = coverPic ? [coverPic, ...bodyPics] : bodyPics
    const fileName = `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.md`
    importFile = new File([markdown], fileName, { type: 'text/markdown' })
  }
  const res = await library.importFiles([importFile], app.metas, () => {}, {
    about: { source, title, author, sure: true },
    choice,
    ...(pictures ? { pictures } : {}),
    onAdded: (meta) => app.metas.push(meta)
  })
  const meta = res.added[0] || (res.known[0] && res.known[0].meta)
  if (!meta) throw new Error(res.failed.length ? `Folio 无法读取这本文字作品：${res.failed.join('、')}` : 'Folio 未能导入这本文字作品。')
  // The same file kept under an older version key is skipped by the importer:
  // record the current version so the next open finds it at once.
  if (sourceFile && meta.source !== source) {
    meta.source = source
    await store.putBook(meta).catch(() => {})
  }
  // Only a typeset book carries these marks; a PDF book has no choice/layout.
  if (meta.text) {
    meta.mylikeChoiceV = CHOICE_V
    meta.mylikeLayoutV = LAYOUT_V
  }
  if (waiting) meta.mylikePending = true
  await store.putBook(meta).catch(() => {})
  await ensureCover(app, meta, bookCover)
  await syncMetas(app, store)
  if (nextBook || shelfOpen) return
  post({ type: 'mylike:importing', workId: book.id, id: meta.id, pages: meta.pages })
  // Stand only this book on the embedded shelf and open it with Folio's own
  // lift-and-cover animation.
  app.openTextBook(meta.id)
  const opened = await waitForReader(app, meta.id)
  if (nextBook || shelfOpen) return
  if (!opened) throw new Error('Folio 未能打开阅读视图。')
  if (meta.text) warmAuthorPage(app)
  await keepOnlyBook(app, store, prefix, meta.id)
  post({ type: 'mylike:opened', workId: book.id, id: meta.id, pages: meta.pages, reused: false })
}

// —— The author on the title page: a left click opens their profile, a right
// click copies their name (as MyLike's own text reader did). Folio's pages are
// plain 3D leaves, so the author is found through the page's own text layer.
let bookAuthor = ''
function authorHit(text, u, v, author) {
  if (!text || !text.str || !author) return false
  const at = letterAt(text, u, v, 0.5)
  if (!at) return false
  for (let from = 0; ; ) {
    const k = text.str.indexOf(author, from)
    if (k < 0) return false
    if (at.i >= k && at.i < k + author.length) return true
    from = k + 1
  }
}
function authorAt(reader, x, y) {
  const author = bookAuthor.trim()
  if (!author || !reader || !reader.isOpen || reader.phase !== 'reading') return null
  const hit = reader.hitPage ? reader.hitPage(x, y) : null
  if (!hit) return null
  const front = Number(reader.meta?.text?.front) || 0
  if (hit.page > (front || 2)) return null
  const text = reader.text && reader.text.words(hit.page)
  if (!text) return null
  return authorHit(text, hit.u, hit.v, author) ? hit : null
}
/** Read the title page's words early, so a click on the author is known at once. */
function warmAuthorPage(app) {
  let tries = 0
  const tick = () => {
    const reader = app.reader
    if (!reader || !reader.isOpen) return
    if (!reader.text) {
      if (++tries <= 120) setTimeout(tick, 120)
      return
    }
    if (reader.text.words(1) || ++tries > 120) return
    setTimeout(tick, 120)
  }
  tick()
}
function watchAuthor() {
  let down = null
  window.addEventListener(
    'pointerdown',
    (event) => {
      down = null
      if (event.button !== 0 && event.button !== 2) return
      const app = window.folio
      const hit = app && app.reader ? authorAt(app.reader, event.clientX, event.clientY) : null
      if (!hit) return
      // this press is the author's, not Folio's (no page turn, no chrome toggle)
      event.stopImmediatePropagation()
      event.preventDefault()
      down =
        event.button === 0
          ? { id: event.pointerId, x: event.clientX, y: event.clientY }
          : { id: event.pointerId, right: 1 }
    },
    true
  )
  window.addEventListener(
    'pointerup',
    (event) => {
      if (!down || down.id !== event.pointerId) return
      const start = down
      down = null
      event.stopImmediatePropagation()
      if (start.right) return
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) return
      post({ type: 'mylike:author', action: 'open' })
    },
    true
  )
  window.addEventListener('pointercancel', () => (down = null), true)
  window.addEventListener(
    'contextmenu',
    (event) => {
      const app = window.folio
      const hit = app && app.reader ? authorAt(app.reader, event.clientX, event.clientY) : null
      if (!hit) return
      event.preventDefault()
      event.stopImmediatePropagation()
      post({ type: 'mylike:author', action: 'copy' })
    },
    true
  )
}
watchAuthor()

// —— Links written in the article body: Ctrl+Click opens them in the system
// browser, like MyLike's single-page reader. Folio's pages are plain 3D
// leaves, so the URL under the pointer is found through the page's own text
// layer (the same layer the author name uses above).
const LINK_STOP = '\\s<>"\'`，。；：！？、（）【】《》「」『』〈〉〔〕“”‘’…'
const PAGE_URL = new RegExp(`(?:https?:\\/\\/|www\\.)[^${LINK_STOP}]+`, 'gi')
const LINK_TRAILING = /[.,;:!?'"”’]/

function trimLink(raw) {
  let end = raw.length
  while (end > 0) {
    const c = raw[end - 1]
    if (LINK_TRAILING.test(c)) {
      end--
      continue
    }
    if (c === ')' || c === ']' || c === '}') {
      const open = c === ')' ? '(' : c === ']' ? '[' : '{'
      let n = 0
      for (let i = 0; i < end; i++) if (raw[i] === open) n++
      else if (raw[i] === c) n--
      if (n < 0) {
        end--
        continue
      }
    }
    break
  }
  return raw.slice(0, end)
}

function linkTarget(raw) {
  const text = trimLink(String(raw || '').trim())
  if (!/^(?:https?:\/\/|www\.)/i.test(text)) return null
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname || url.username || url.password) return null
    return url.href.length <= 4096 ? url.href : null
  } catch {
    return null
  }
}

/** Where each letter of a page sits in the URL-free text: soft-hyphen line breaks are stitched back. */
const pageLinks = new WeakMap()
function linksOfPage(t) {
  const known = pageLinks.get(t)
  if (known) return known
  const raw = String(t.str || '')
  let norm = ''
  const at = new Int32Array(raw.length + 1)
  for (let i = 0; i < raw.length; i++) {
    at[i] = norm.length
    if (raw[i] === '\u00ad' && raw[i + 1] === '\n') {
      i++
      at[i] = norm.length
      continue
    }
    norm += raw[i]
  }
  at[raw.length] = norm.length
  const found = []
  for (const m of norm.matchAll(PAGE_URL)) {
    if (m.index > 0 && /[A-Za-z0-9_@./-]/.test(norm[m.index - 1])) continue
    const text = trimLink(m[0])
    const url = linkTarget(text)
    if (url) found.push({ start: m.index, end: m.index + text.length, url })
  }
  const entry = { found, at }
  pageLinks.set(t, entry)
  return entry
}

function linkAt(reader, x, y) {
  if (!reader || !reader.isOpen || reader.phase !== 'reading') return null
  const hit = reader.hitPage ? reader.hitPage(x, y) : null
  if (!hit) return null
  const t = reader.text && reader.text.words(hit.page)
  if (!t || !t.str || !t.lines || !t.xs) return null
  const where = letterAt(t, hit.u, hit.v, 0.5)
  if (!where) return null
  const { found, at } = linksOfPage(t)
  const index = at[Math.min(Math.max(where.i, 0), at.length - 1)]
  const link = found.find((l) => l.start <= index && index < l.end)
  return link ? link.url : null
}

let linkPress = null
let lastPoint = null
function setLinkHover(on) {
  document.documentElement.classList.toggle('mylike-link-hover', on)
}
function watchLinks() {
  const style = document.createElement('style')
  style.textContent = 'html.mylike-link-hover canvas { cursor: pointer !important; }'
  document.head.appendChild(style)
  window.addEventListener(
    'pointerdown',
    (event) => {
      linkPress = null
      if (event.button !== 0 || (!event.ctrlKey && !event.metaKey)) return
      const app = window.folio
      const url = app && app.reader ? linkAt(app.reader, event.clientX, event.clientY) : null
      if (!url) return
      // this press opens the link, it does not start a text selection or page turn
      event.stopImmediatePropagation()
      event.preventDefault()
      linkPress = { id: event.pointerId, x: event.clientX, y: event.clientY, url }
    },
    true
  )
  window.addEventListener(
    'pointerup',
    (event) => {
      const press = linkPress
      if (!press || press.id !== event.pointerId) return
      linkPress = null
      event.stopImmediatePropagation()
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 10) {
        post({ type: 'mylike:link', url: press.url })
      }
    },
    true
  )
  window.addEventListener('pointercancel', () => (linkPress = null), true)
  window.addEventListener(
    'pointermove',
    (event) => {
      lastPoint = { x: event.clientX, y: event.clientY }
      const modified = event.ctrlKey || event.metaKey
      const app = window.folio
      const url = modified && app && app.reader ? linkAt(app.reader, event.clientX, event.clientY) : null
      setLinkHover(!!url)
    },
    true
  )
  window.addEventListener(
    'keydown',
    (event) => {
      if ((event.key !== 'Control' && event.key !== 'Meta') || !lastPoint) return
      const app = window.folio
      const url = app && app.reader ? linkAt(app.reader, lastPoint.x, lastPoint.y) : null
      setLinkHover(!!url)
    },
    true
  )
  window.addEventListener(
    'keyup',
    (event) => {
      if (event.key === 'Control' || event.key === 'Meta') setLinkHover(false)
    },
    true
  )
  window.addEventListener('blur', () => setLinkHover(false))
}
watchLinks()

// The iframe stays alive across works, so open requests can arrive while an
// earlier book is still importing or opening. Keep only the latest one waiting
// and let a superseded open stop as soon as it notices.
let nextBook = null
let opening = null
// The host's list is showing Folio's 3D shelf (the “文字” filter pressed again):
// an open still being prepared must not swing its book over the shelf.
let shelfOpen = false

/**
 * Show Folio's own 3D shelf in the warm frame: the library index is read again
 * (every text work imported so far stands on the shelf), any book left open in
 * the parked reader is put back without a closing animation, and the shelf is
 * arranged as Folio's original does. A drawer's shelf passes its work ids as
 * `ids`: only the books of that drawer are stood on the shelf. The host's own
 * bar carries “返回列表”.
 */
async function showShelf(ids, canAdd, works) {
  shelfOpen = true
  nextBook = null
  // 本地视频夹的书架保留 Folio 的“添加书籍”；其余书架精简掉它（mylike-chrome.js 的样式）。
  if (canAdd) document.body.dataset.shelfAdd = '1'
  else delete document.body.dataset.shelfAdd
  const app = await whenReady()
  const store = await import('./store.js')
  await syncMetas(app, store).catch(() => {})
  if (!shelfOpen) return
  app.pending = null
  if (app.ui && typeof app.ui.closePopovers === 'function') app.ui.closePopovers()
  if (app.ui && typeof app.ui.closePanel === 'function') app.ui.closePanel()
  if (app.reader.isOpen) app.reader.close(true)
  // An instant close skips setReading(false) (that path belongs to the closing
  // animation); the body must still go back to Folio's shelf mode.
  if (app.ui && typeof app.ui.setReading === 'function') app.ui.setReading(false)
  if (typeof app.setShelfScope === 'function')
    app.setShelfScope(Array.isArray(ids) ? ids : null, Array.isArray(works) ? works : [])
  app.arrange()
  app.invalidate && app.invalidate()
  post({ type: 'mylike:shelf-shown', count: app.shelf.entries.length })
}

/**
 * The iframe stays alive (parked, out of sight) with the last book still open
 * in the reader, so a request for another work would keep that old book's pages
 * on screen while the new one is found, imported or fetched. Shut the book on
 * screen at once — Folio's instant close shows the shelf with no closing
 * animation — so the previous work's text never shows under the new work. The
 * work already on screen is left alone (its body may be arriving late).
 */
function dismissOtherBook(book) {
  const app = window.folio
  const reader = app && app.reader
  if (!reader || !reader.isOpen) return
  const source = reader.meta && reader.meta.source
  if (typeof source === 'string' && source.startsWith(`mylike:${book.id}:`)) return
  app.pending = null
  reader.close(true)
}

/**
 * MyLike closed the text work (Back to the home page, or another kind of work
 * opened): the book goes back on the shelf in the background at once, with no
 * closing animation, and an open still being prepared stops. The next work then
 * opens straight onto its own pages, with nothing of the closed one left.
 */
function parkBook() {
  shelfOpen = true
  nextBook = null
  const app = window.folio
  const reader = app && app.reader
  if (app) app.pending = null
  if (!reader || !reader.isOpen) return
  reader.close(true)
}

function requestOpen(book) {
  if (!book || typeof book.id !== 'string') return
  if (!fileSourceOf(book) && typeof book.markdown !== 'string') return
  shelfOpen = false
  // Leaving a drawer's narrowed shelf for a book: the whole library stands again
  // so any work can be opened (and the reader's next book can come from anywhere).
  const app = window.folio
  if (app && typeof app.setShelfScope === 'function') app.setShelfScope(null)
  dismissOtherBook(book)
  nextBook = book
  if (opening) return
  opening = (async () => {
    try {
      while (nextBook) {
        const current = nextBook
        nextBook = null
        try {
          await openTextWork(current)
        } catch (error) {
          console.error('[mylike-bridge] open failed', error)
          if (nextBook) continue // superseded: its error is not the one to report
          post({ type: 'mylike:error', workId: current.id, message: String((error && error.message) || error) })
        }
      }
    } finally {
      opening = null
    }
  })()
}

window.addEventListener('message', (event) => {
  if (!host || event.source !== host) return
  const data = event.data
  if (!data || typeof data !== 'object') return
  if (data.type === 'mylike:open') {
    requestOpen(data.book)
  } else if (data.type === 'mylike:shelf') {
    void showShelf(
      Array.isArray(data.ids) ? data.ids : null,
      !!data.canAdd,
      Array.isArray(data.works) ? data.works : []
    )
  } else if (data.type === 'mylike:park') {
    parkBook()
  } else if (data.type === 'mylike:ping') {
    // The host iframe just loaded and may have missed the first handshake.
    post({ type: 'mylike:frame-ready' })
  }
})

// Folio's Back (and Escape) leaves the iframe instead of going to the shelf.
const back = (event) => {
  event.preventDefault()
  event.stopImmediatePropagation()
  post({ type: 'mylike:back' })
}
const closeButton = document.getElementById('rb-close')
if (closeButton) closeButton.addEventListener('click', back, true)
window.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Escape') back(event)
  },
  true
)

post({ type: 'mylike:frame-ready' })
