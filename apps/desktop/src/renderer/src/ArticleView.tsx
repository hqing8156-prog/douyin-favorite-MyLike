import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, Download } from 'lucide-react'
import { isLocalWorkId, type FolioDownloadProgress, type Media, type Work } from '../../shared/contracts'
import { call } from './api'
import { cachedCoverUrl } from './CoverImage'
import { openExternalLink } from './open-link'
import type { FolioChromeAction, FolioChromeState } from './text-chrome'
import type { FolioShelfWork } from './folio-shelf'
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
  /** Open a link from the article in the system browser (Ctrl+Click in Folio). */
  openLink?: (url: string) => void
  onBack: () => void
  /**
   * Showing Folio's own 3D shelf over the whole window (no work open): the warm
   * iframe stays visible, its book is put back and the shelf is shown.
   */
  shelf?: boolean
  /** A drawer's shelf: only these works' books stand on it (null/omitted: the whole shelf). */
  shelfIds?: string[] | null
  /** The scope's works themselves: Folio stands a book for each, including ones it never opened. */
  shelfWorks?: FolioShelfWork[] | null
  /** A local-media drawer's shelf keeps Folio's own “Add books” button; other shelves drop it. */
  shelfCanAdd?: boolean
  /** The shelf's back button / Escape: leave the shelf for the list. */
  onShelfBack?: () => void
  /** The text work's player state, mirrored into Folio's pills (double-page mode). */
  chrome?: FolioChromeState | null
  /** Button presses from Folio's pills: previous / next text work, music, like, favorite, comments. */
  onChromeAction?: (action: FolioChromeAction) => void
  /**
   * The app will use Folio's reader: double-page text works are on and the library
   * has at least one text work. Only then does the parked iframe preload when the
   * app is idle; in single-page mode or without text works it stays unmounted until
   * it is really shown (a local text book, Folio's shelf).
   */
  preload?: boolean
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
/**
 * How long a Folio reader the user has left stays loaded before its iframe is
 * unloaded. The hidden 3D scene (textures, render targets, shaders) sits in the
 * GPU process the whole time; unloading gives that memory back and the next
 * text work loads it again on demand.
 */
const FOLIO_IDLE_UNLOAD_MS = 30_000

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
  /** Ctrl+Click on a URL in the page text: open it in the system browser. */
  | { type: 'mylike:link'; url: string }
  | { type: 'mylike:action'; workId?: string; action: string; value?: number }
  | { type: 'mylike:error'; workId?: string; message: string }
  /** Folio's own book list (the shelf panel): open that work through the app instead of locally. */
  | { type: 'mylike:openWork'; workId: string }
  /** The shelf is standing: how many books are on it (0: show the empty notice). */
  | { type: 'mylike:shelf-shown'; count: number }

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
  openLink,
  onBack,
  shelf = false,
  shelfIds = null,
  shelfWorks = null,
  shelfCanAdd = false,
  onShelfBack,
  chrome,
  onChromeAction,
  preload = false
}: Props) {
  const active = !!work || !!failure
  const visible = active || shelf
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
  const bookKey = work ? `${work.id}\u0000${caption}\u0000${cover}\u0000${date}\u0000${sourceKey}` : ''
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
  const openLinkRef = useRef(openLink)
  openLinkRef.current = openLink
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack
  // Folio's own 3D shelf shown over the window (list's “文字” pressed again):
  // the warm iframe becomes visible and Folio puts its book back on the shelf.
  const shelfRef = useRef(shelf)
  shelfRef.current = shelf
  const shelfIdsRef = useRef(shelfIds)
  shelfIdsRef.current = shelfIds
  const shelfWorksRef = useRef(shelfWorks)
  shelfWorksRef.current = shelfWorks
  const shelfCanAddRef = useRef(shelfCanAdd)
  shelfCanAddRef.current = shelfCanAdd
  const onShelfBackRef = useRef(onShelfBack)
  onShelfBackRef.current = onShelfBack
  const shelfSent = useRef(false)
  const [shelfCount, setShelfCount] = useState<number | null>(null)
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
  // The Folio reader files are downloaded on demand (installed folder under
  // userData, or a custom directory). Only development builds ship a bundled
  // copy; when neither exists the frame would load a 404 page, so the reader
  // offers the download instead of mounting it.
  const [folioState, setFolioState] = useState<'checking' | 'ready' | 'missing'>('checking')
  const [folioSize, setFolioSize] = useState(0)
  const [folioProgress, setFolioProgress] = useState<FolioDownloadProgress | null>(null)
  const [folioError, setFolioError] = useState('')
  const refreshFolio = useCallback(async () => {
    try {
      const next = await call(window.mylike.invoke('folioResourcesStatus', {}))
      setFolioSize(next.sizeBytes)
      setFolioState(next.installed || next.bundled ? 'ready' : 'missing')
    } catch {
      // Without a status, let the frame itself report whatever goes wrong.
      setFolioState('ready')
    }
  }, [])
  useEffect(() => {
    void refreshFolio()
    return window.mylike.onFolioProgress((progress) => {
      setFolioProgress(progress)
      if (progress.state === 'done') {
        setFolioError('')
        void refreshFolio()
      } else if (progress.state === 'failed') {
        setFolioError(progress.message || 'Folio 阅读器资源下载失败。')
      }
    })
  }, [refreshFolio])
  const downloadFolio = () => {
    setFolioError('')
    void call(window.mylike.invoke('downloadFolioResources', {})).catch((reason) =>
      setFolioError(reason instanceof Error ? reason.message : String(reason))
    )
  }
  const folioDownloading = folioProgress?.state === 'downloading'
  const folioPercent =
    folioDownloading && folioProgress.totalBytes > 0
      ? Math.min(100, Math.round((folioProgress.receivedBytes / folioProgress.totalBytes) * 100))
      : null

  useEffect(() => {
    // Preload Folio once the app has settled, so the first text work opens
    // straight away without competing with the startup screen for CPU. Only
    // when the app will actually use it: its 3D scene (WebGL, textures, compiled
    // shaders) lives in the Chromium GPU process even while hidden, so single-
    // page mode and a library without text works never create the frame up front.
    if (!preload) return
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
  }, [preload])
  useEffect(() => {
    if (visible) setWarm(true)
  }, [visible])
  // A reader that has been shown and then left is unloaded after a short while:
  // its hidden Three.js scene keeps textures and render targets alive in the GPU
  // process, and dropping the iframe returns that memory to the system. An idle
  // preload that was never shown stays warm (otherwise the preload would be
  // thrown away again before the first book opens).
  const wasVisible = useRef(false)
  if (visible) wasVisible.current = true
  useEffect(() => {
    if (visible || !warm || !wasVisible.current) return
    const timer = window.setTimeout(() => {
      // Bump frameKey so the next mount starts a fresh handshake: without it
      // `sentKey` would still match the last book and `send()` would skip it.
      setWarm(false)
      setFrameKey((value) => value + 1)
      setShelfCount(null)
    }, FOLIO_IDLE_UNLOAD_MS)
    return () => window.clearTimeout(timer)
  }, [visible, warm])
  // Closing the text work (Back to the home page, or another kind of work
  // opening): Folio puts its book back in the background right away, rather
  // than leaving it open for the next work's open to close.
  const showingWork = useRef(false)
  useEffect(() => {
    if (active) {
      showingWork.current = true
      return
    }
    if (!showingWork.current) return
    showingWork.current = false
    const frame = frameRef.current?.contentWindow
    if (frame && bridgeReady.current) frame.postMessage({ type: 'mylike:park' }, '*')
  }, [active])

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

  const sendShelf = useCallback(() => {
    const frame = frameRef.current?.contentWindow
    if (!shelfRef.current || !frame || !bridgeReady.current || shelfSent.current) return
    shelfSent.current = true
    frame.postMessage(
      {
        type: 'mylike:shelf',
        ids: shelfIdsRef.current,
        works: shelfWorksRef.current,
        canAdd: shelfCanAddRef.current
      },
      '*'
    )
  }, [])
  useEffect(() => {
    if (!shelf) {
      shelfSent.current = false
      setShelfCount(null)
      return
    }
    sendShelf()
  }, [shelf, sendShelf])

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
        sendShelf()
      } else if (message.type === 'mylike:opened') {
        if (!forCurrent(message.workId)) return
        setStatus('opened')
      } else if (message.type === 'mylike:back') {
        if (shelfRef.current) onShelfBackRef.current?.()
        else onBackRef.current()
      } else if (message.type === 'mylike:openWork') {
        // Folio's book list clicked a work: the app switches to it, so a work
        // the platform no longer serves reports its error like any other open.
        if (typeof message.workId === 'string' && message.workId && message.workId !== current)
          onChromeActionRef.current?.({ action: 'openBook', workId: message.workId })
      } else if (message.type === 'mylike:shelf-shown') {
        if (typeof message.count === 'number') setShelfCount(message.count)
      } else if (message.type === 'mylike:author') {
        const w = workRef.current
        if (!w) return
        const api = authorApiRef.current
        if (message.action === 'copy') api.copyAuthor?.(w.author)
        else if (!isLocalWorkId(w.id))
          api.openAuthor?.(w.authorId ?? null, w.author, w.id, api.accountId, w.authorUrl ?? null)
      } else if (message.type === 'mylike:link') {
        const url = typeof message.url === 'string' ? message.url : ''
        if (/^https?:\/\/[^\s]+$/i.test(url)) {
          if (openLinkRef.current) openLinkRef.current(url)
          else openExternalLink(url)
        }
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
  }, [send, sendChrome, sendShelf])

  useLayoutEffect(() => {
    // A retried frame has not shaken hands with the bridge yet: wait for its
    // own `mylike:frame-ready`.
    if (loadedFrameKey.current === frameKey) return
    loadedFrameKey.current = frameKey
    bridgeReady.current = false
    sentKey.current = null
    sentChrome.current = ''
    shelfSent.current = false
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
      className={`article-view ${visible ? 'folio-view' : 'folio-idle'}${shelf ? ' is-shelf' : ''}`}
      aria-label={shelf ? '书架' : '文字作品正文'}
      aria-hidden={!visible}
    >
      {warm && folioState === 'ready' && (
        <iframe
          key={frameKey}
          ref={frameRef}
          className="folio-frame"
          src={FOLIO_SRC}
          title={`${shelf ? '书架' : work?.title || '文字作品'} · Folio 阅读器`}
          onLoad={() => {
            ping()
            send()
            sendShelf()
          }}
        />
      )}
      {folioState === 'missing' && visible && (
        <div className="folio-loading folio-missing" role="status">
          <div className="folio-error-body">
            <strong>尚未安装 Folio 阅读器资源</strong>
            <span className="folio-missing-hint">
              文字作品与 3D 书架由 Folio 原版阅读器呈现，首次使用需要下载阅读资源
              {folioSize > 0 ? `（约 ${Math.round(folioSize / 1_000_000)} MB）` : ''}
              ，也可以在「设置 → 通用」中管理。
            </span>
            {folioDownloading && (
              <div className="folio-download-progress">
                <span
                  className="update-progress-track"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={folioPercent ?? undefined}
                >
                  <span
                    className={`update-progress-fill${folioPercent === null ? ' indeterminate' : ''}`}
                    style={folioPercent === null ? undefined : { width: `${folioPercent}%` }}
                  />
                </span>
                <span className="update-progress-label">
                  {folioPercent === null ? '下载中…' : `下载中 ${folioPercent}%`}
                </span>
              </div>
            )}
            {folioError && (
              <span className="folio-missing-error" role="alert">
                {folioError}
              </span>
            )}
            <div className="folio-error-actions">
              <button type="button" disabled={folioDownloading} onClick={downloadFolio}>
                <Download size={14} />
                {folioDownloading ? '正在下载…' : '下载资源'}
              </button>
              {!shelf && (
                <button type="button" onClick={onBack}>
                  返回主页
                </button>
              )}
            </div>
          </div>
        </div>
      )}
      {shelf && folioState === 'ready' && shelfCount === null && (
        <div className="folio-loading" role="status">
          <span>正在打开书架…</span>
        </div>
      )}
      {shelf && (
        <div className="folio-shelf-bar">
          <button type="button" className="folio-shelf-back" onClick={() => onShelfBackRef.current?.()}>
            <ChevronLeft size={16} />
            返回列表
          </button>
        </div>
      )}
      {shelf && folioState === 'ready' && shelfCount === 0 && !shelfCanAdd && (
        <div className="folio-shelf-empty" role="status">
          <strong>书架还是空的</strong>
          <span>{shelfIds ? '在这个抽屉里读过的文字作品会摆在这里。' : '打开过的文字作品会摆在这里。'}</span>
        </div>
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
