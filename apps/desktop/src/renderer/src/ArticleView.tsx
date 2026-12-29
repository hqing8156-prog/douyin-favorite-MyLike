import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isLocalWorkId, type Media, type Work } from '../../shared/contracts'
import { cachedCoverUrl } from './CoverImage'
import type { FolioChromeAction, FolioChromeState } from './text-chrome'
import './article.css'

type Props = {
  /**
   * The text work being read, or null while the reader is parked (kept alive,
   * hidden). While the body is still being fetched this is the work as stored
   * in the library (title, author, cover), so the reader opens on its title
   * page at once and swaps in the full typeset book when the body arrives.
   */
  work: Work | null
  caption: string
  /** A local-folder text/EPUB file: Folio imports the source file itself rather than a markdown body. */
  textBook?: Media['textBook'] | null
  /**
   * Why the work's body could not be fetched (the player-level error). While
   * set, the reader stays open on top of the player and reports it itself.
   */
  failure?: string
  /** Fetch the body again after a failure. */
  retry?: () => void
  /** Open Douyin login / verification, the usual cure for a failed body fetch. */
  login?: () => void
  accountId?: string | null
  /** The author's name on the title page: left click opens the profile, right click copies the name. */
  openAuthor?: (
    authorId: string | null,
    author: string,
    workId: string,
    accountId: string | null,
    authorUrl?: string | null
  ) => void
  copyAuthor?: (author: string) => void
  onBack: () => void
  /** The text work's player state, mirrored into Folio's pills (double-page mode). */
  chrome?: FolioChromeState | null
  /** Button presses from Folio's pills: previous / next text work, music, like, favorite, comments. */
  onChromeAction?: (action: FolioChromeAction) => void
}

/*
 * Text works are read in the original Folio reader (proclus381/folio), shipped
 * under src/renderer/public/folio with a few changes: three.js is imported
 * by relative path (the page's CSP allows no inline import map),
 * js/mylike-bridge.js was added and js/zh.js translates the interface.
 * The reader is Folio's own three.js scene: the book is built from PDF pages
 * typeset by compose.js on its Song/Kai faces, so pages bend, the block has
 * thickness and the room lights (candle, oil, fire, windows) are the original
 * ones.
 *
 * The iframe is created once for the whole session and kept alive while no
 * text work is open, so Folio loads, typesets and warms its shaders only once;
 * switching works just sends another `mylike:open` through the bridge. While
 * parked the reader carries `folio-idle` instead of `folio-view`, which both
 * hides it and keeps `.article-view.folio-view` meaning "a text work is open".
 *
 * MyLike sends the article body over postMessage; the bridge imports it as a
 * book and opens it straight in the reader. Type size, spacing and margins are
 * Folio's own Aa panel in the top bar.
 */
const FOLIO_SRC = './folio/index.html'

type BridgeMessage =
  | { type: 'mylike:frame-ready' }
  | { type: 'mylike:importing'; workId?: string; id: string; pages: number }
  | {
      type: 'mylike:opened'
      workId?: string
      id: string
      pages: number
      reused: boolean
    }
  | { type: 'mylike:back' }
  | { type: 'mylike:author'; action: 'open' | 'copy' }
  | { type: 'mylike:action'; workId?: string; action: string; value?: number }
  | { type: 'mylike:error'; workId?: string; message: string }
  /** Folio's own book list (the shelf panel): open that work through the app instead of locally. */
  | { type: 'mylike:openWork'; workId: string }

type BookSource = { url: string; name: string; fingerprint: string }
type Book = {
  id: string
  title: string
  author: string
  markdown: string
  cover: string
  date: string
  /** Set for a local-folder text work: the file Folio fetches and imports. */
  source?: BookSource
}

export function ArticleView({
  work,
  caption,
  textBook,
  failure,
  retry,
  login,
  accountId,
  openAuthor,
  copyAuthor,
  onBack,
  chrome,
  onChromeAction
}: Props) {
  const active = !!work || !!failure
  const visible = active
  const cover = work?.coverUrl ? cachedCoverUrl(work.coverUrl) : ''
  const published = work && work.publishedAt > 0 ? new Date(work.publishedAt * 1000) : null
  const date =
    published && Number.isFinite(published.getTime())
      ? published.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
      : ''
  const source =
    textBook && textBook.url
      ? { url: textBook.url, name: textBook.name, fingerprint: textBook.fingerprint }
      : null
  const sourceKey = source ? `${source.url}\u0000${source.name}\u0000${source.fingerprint}` : ''
  const bookKey = work
    ? `${work.id}\u0000${caption}\u0000${cover}\u0000${date}\u0000${sourceKey}`
    : ''
  const bookRef = useRef<Book | null>(null)
  bookRef.current = work
    ? {
        id: work.id,
        title: work.title || '',
        author: work.author || '',
        markdown: caption,
        cover,
        date,
        ...(source ? { source } : {})
      }
    : null
  const workRef = useRef<Work | null>(work)
  workRef.current = work
  const authorApiRef = useRef({ accountId: accountId ?? null, openAuthor, copyAuthor })
  authorApiRef.current = { accountId: accountId ?? null, openAuthor, copyAuthor }
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack
  // The chrome state the player reports for this work: mirrored into Folio's pills.
  const chromeRef = useRef<FolioChromeState | null>(chrome ?? null)
  chromeRef.current = chrome ?? null
  const onChromeActionRef = useRef(onChromeAction)
  onChromeActionRef.current = onChromeAction
  const sentChrome = useRef('')
  const chromeKey = chrome ? JSON.stringify(chrome) : ''

  const frameRef = useRef<HTMLIFrameElement>(null)
  const bridgeReady = useRef(false)
  const sentKey = useRef<string | null>(null)
  const loadedFrameKey = useRef(0)
  const [frameKey, setFrameKey] = useState(0)
  // Parked readers stay loaded: the iframe is created once (idle, after startup)
  // and only the book in it changes, so opening a work never reloads Folio.
  const [warm, setWarm] = useState(false)
  const [status, setStatus] = useState<'loading' | 'opened' | 'error'>('loading')
  const [error, setError] = useState('')

  useEffect(() => {
    // Preload Folio once the app has settled, so the first text work opens
    // straight away without competing with the startup screen for CPU.
    let cancelled = false
    const arm = () => {
      if (!cancelled) setWarm(true)
    }
    const idle = window.requestIdleCallback?.(arm, { timeout: 2500 })
    const timer = idle === undefined ? window.setTimeout(arm, 400) : undefined
    return () => {
      cancelled = true
      if (idle !== undefined) window.cancelIdleCallback?.(idle)
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [])
  useEffect(() => {
    if (visible) setWarm(true)
  }, [visible])

  const send = useCallback(() => {
    const book = bookRef.current
    const frame = frameRef.current?.contentWindow
    if (!book || !frame || !bridgeReady.current) return
    const key = `${book.id}\u0000${book.markdown}\u0000${book.cover}\u0000${book.date}\u0000${
      book.source ? `${book.source.url}\u0000${book.source.name}\u0000${book.source.fingerprint}` : ''
    }`
    if (sentKey.current === key) return
    sentKey.current = key
    frame.postMessage({ type: 'mylike:open', book }, '*')
  }, [])

  const ping = useCallback(() => {
    // The frame may have posted its first handshake before this listener was
    // attached; ask it to repeat it on load.
    frameRef.current?.contentWindow?.postMessage({ type: 'mylike:ping' }, '*')
  }, [])

  const sendChrome = useCallback(() => {
    const book = bookRef.current
    const frame = frameRef.current?.contentWindow
    if (!book || !frame || !bridgeReady.current) return
    const state = chromeRef.current
    const key = `${book.id}\u0000${state ? JSON.stringify(state) : ''}`
    if (sentChrome.current === key) return
    sentChrome.current = key
    frame.postMessage({ type: 'mylike:chrome', workId: book.id, state: state ?? null }, '*')
  }, [])
  useEffect(() => {
    sendChrome()
  }, [chromeKey, bookKey, sendChrome])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return
      const message = event.data as BridgeMessage | null
      if (!message || typeof message !== 'object') return
      const current = bookRef.current?.id
      // Messages for a work the user already left are dropped.
      const forCurrent = (workId?: string) => !workId || workId === current
      if (message.type === 'mylike:frame-ready') {
        bridgeReady.current = true
        send()
        sendChrome()
      } else if (message.type === 'mylike:opened') {
        if (!forCurrent(message.workId)) return
        setStatus('opened')
      } else if (message.type === 'mylike:back') onBackRef.current()
      else if (message.type === 'mylike:openWork') {
        // Folio's book list clicked a work: the app switches to it, so a work
        // the platform no longer serves reports its error like any other open.
        if (typeof message.workId === 'string' && message.workId && message.workId !== current)
          onChromeActionRef.current?.({ action: 'openBook', workId: message.workId })
      } else if (message.type === 'mylike:author') {
        const w = workRef.current
        if (!w) return
        const api = authorApiRef.current
        if (message.action === 'copy') api.copyAuthor?.(w.author)
        else if (!isLocalWorkId(w.id))
          api.openAuthor?.(w.authorId ?? null, w.author, w.id, api.accountId, w.authorUrl ?? null)
      } else if (message.type === 'mylike:action') {
        if (!forCurrent(message.workId)) return
        if (typeof message.action !== 'string') return
        const value = typeof message.value === 'number' && Number.isFinite(message.value) ? message.value : 0
        const action: FolioChromeAction =
          message.action === 'musicVolume' || message.action === 'musicSeek'
            ? { action: message.action, value }
            : {
                action: message.action as Exclude<
                  FolioChromeAction['action'],
                  'musicVolume' | 'musicSeek' | 'openBook'
                >
              }
        onChromeActionRef.current?.(action)
      } else if (message.type === 'mylike:error') {
        if (!forCurrent(message.workId)) return
        setError(message.message)
        setStatus('error')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [send, sendChrome])

  useLayoutEffect(() => {
    // A retried frame has not shaken hands with the bridge yet: wait for its
    // own `mylike:frame-ready`.
    if (loadedFrameKey.current === frameKey) return
    loadedFrameKey.current = frameKey
    bridgeReady.current = false
    sentKey.current = null
    sentChrome.current = ''
    if (bookRef.current) {
      setStatus('loading')
      setError('')
    }
  }, [frameKey])

  useLayoutEffect(() => {
    // A new work: the bridge opens it in the same, already-warm Folio frame.
    sentKey.current = null
    if (!bookKey) return
    setStatus('loading')
    setError('')
    send()
  }, [bookKey, send])

  return (
    <article
      className={`article-view ${visible ? 'folio-view' : 'folio-idle'}`}
      aria-label="文字作品正文"
      aria-hidden={!visible}
    >
      {warm && (
        <iframe
          key={frameKey}
          ref={frameRef}
          className="folio-frame"
          src={FOLIO_SRC}
          title={`${work?.title || '文字作品'} · Folio 阅读器`}
          onLoad={() => {
            ping()
            send()
          }}
        />
      )}
      {active && (failure || status === 'error') && (
        <div className="folio-loading is-error" role="alert">
          <div className="folio-error-body">
            <span>{failure || error || 'Folio 阅读器未能打开这本文字作品。'}</span>
            <div className="folio-error-actions">
              <button
                type="button"
                onClick={failure ? () => retry?.() : () => setFrameKey((value) => value + 1)}
              >
                {failure ? '刷新地址重试' : '重试'}
              </button>
              {failure && login && (
                <button type="button" onClick={login}>
                  打开登录 / 验证
                </button>
              )}
              <button type="button" onClick={onBack}>
                返回主页
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  )
}
