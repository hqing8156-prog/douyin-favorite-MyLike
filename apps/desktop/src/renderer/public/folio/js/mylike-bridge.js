// MyLike ↔ Folio bridge.
//
// The MyLike desktop app embeds the untouched Folio reader in an iframe and
// sends one text work at a time:
//   { type: 'mylike:open', book: { id, title, author, markdown } }
// This module turns the markdown into a book with Folio's own importer
// (library.js → textbook.js, so it is typeset by compose.js on the Song/Kai
// faces), opens it in the 3D reader and reports back:
//   { type: 'mylike:frame-ready' }  bridge loaded
//   { type: 'mylike:opened', id, pages, reused }  the book is in the reader
//   { type: 'mylike:back' }  Folio's Back button / Escape was pressed
//   { type: 'mylike:error', message }
const host = window.parent !== window ? window.parent : null

const post = (message) => host && host.postMessage(message, '*')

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

function waitForReader(app, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const started = Date.now()
    const check = () => {
      if (app.reader.isOpen) return resolve(true)
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(check, 100)
    }
    check()
  })
}

async function openTextWork(book) {
  if (!book || typeof book.id !== 'string' || typeof book.markdown !== 'string') return
  const app = await whenReady()
  const markdown = book.markdown
  const title = String(book.title || '').trim() || '未命名作品'
  const author = String(book.author || '').trim()
  const prefix = `mylike:${book.id}:`
  const source = prefix + fingerprint(markdown)
  const existing = app.metas.find((meta) => typeof meta.source === 'string' && meta.source.startsWith(prefix))
  if (existing && existing.source === source) {
    app.openBookById(existing.id)
    await waitForReader(app)
    post({ type: 'mylike:opened', id: existing.id, pages: existing.pages, reused: true })
    return
  }
  const library = await import('./library.js')
  const store = await import('./store.js')
  if (existing) {
    // The article was edited since the last visit: replace the old copy outright
    // (not Folio's bin), keeping the library free of stale duplicates.
    await store.deleteBook(existing.id).catch(() => {})
    app.metas = app.metas.filter((meta) => meta.id !== existing.id)
  }
  const fileName = `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.md`
  const file = new File([markdown], fileName, { type: 'text/markdown' })
  const res = await library.importFiles([file], app.metas, () => {}, {
    about: { source, title, author, sure: true },
    onAdded: (meta) => app.metas.push(meta)
  })
  const meta = res.added[0] || (res.known[0] && res.known[0].meta)
  if (!meta) throw new Error(res.failed.length ? `Folio 无法读取这本文字作品：${res.failed.join('、')}` : 'Folio 未能导入这本文字作品。')
  app.metas = await store.listBooks()
  await app.loadLibrary(meta.id)
  post({ type: 'mylike:importing', id: meta.id, pages: meta.pages })
  app.openBookById(meta.id)
  const opened = await waitForReader(app)
  if (!opened) throw new Error('Folio 未能打开阅读视图。')
  post({ type: 'mylike:opened', id: meta.id, pages: meta.pages, reused: false })
}

window.addEventListener('message', (event) => {
  if (!host || event.source !== host) return
  const data = event.data
  if (!data || typeof data !== 'object' || data.type !== 'mylike:open') return
  void openTextWork(data.book).catch((error) => {
    console.error('[mylike-bridge] open failed', error)
    post({ type: 'mylike:error', message: String((error && error.message) || error) })
  })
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
