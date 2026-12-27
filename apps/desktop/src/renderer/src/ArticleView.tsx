import { useCallback, useEffect, useRef, useState } from 'react'
import type { Work } from '../../shared/contracts'
import './article.css'

type Props = {
  work: Work
  caption: string
  accountId: string | null
  openAuthor: (
    authorId: string | null,
    author: string,
    workId: string,
    accountId: string | null,
    authorUrl?: string | null
  ) => void
  copyAuthor: (author: string) => void
  onBack: () => void
}

/*
 * Text works are read in the original Folio reader (proclus381/folio), shipped
 * under src/renderer/public/folio with only two changes: three.js is imported
 * by relative path (the page's CSP allows no inline import map) and
 * js/mylike-bridge.js was added. The reader is Folio's own three.js scene: the
 * book is built from PDF pages typeset by compose.js on its Song/Kai faces, so
 * pages bend, the block has thickness and the room lights (candle, oil, fire,
 * windows) are the original ones.
 *
 * MyLike sends the article body over postMessage; the bridge imports it as a
 * book and opens it straight in the reader.
 */
const FOLIO_SRC = './folio/index.html'

type BridgeMessage =
  | { type: 'mylike:frame-ready' }
  | { type: 'mylike:importing'; id: string; pages: number }
  | { type: 'mylike:opened'; id: string; pages: number; reused: boolean }
  | { type: 'mylike:back' }
  | { type: 'mylike:error'; message: string }

export function ArticleView({ work, caption, onBack }: Props) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const opened = useRef(false)
  const [frameKey, setFrameKey] = useState(0)
  const [status, setStatus] = useState<'loading' | 'opened' | 'error'>('loading')
  const [error, setError] = useState('')

  const send = useCallback(() => {
    const frame = frameRef.current?.contentWindow
    if (!frame || opened.current) return
    frame.postMessage(
      {
        type: 'mylike:open',
        book: {
          id: work.id,
          title: work.title || '',
          author: work.author || '',
          markdown: caption
        }
      },
      '*'
    )
  }, [work.id, work.title, work.author, caption])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return
      const message = event.data as BridgeMessage | null
      if (!message || typeof message !== 'object') return
      if (message.type === 'mylike:frame-ready') send()
      else if (message.type === 'mylike:opened') {
        opened.current = true
        setStatus('opened')
      } else if (message.type === 'mylike:back') onBack()
      else if (message.type === 'mylike:error') {
        setError(message.message)
        setStatus('error')
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onBack, send])

  useEffect(() => {
    // A new frame (retry) or another work starts over: wait for the bridge.
    opened.current = false
    setStatus('loading')
    setError('')
  }, [work.id, caption, frameKey])

  return (
    <article className="article-view folio-view" aria-label="文字作品正文">
      <iframe
        key={frameKey}
        ref={frameRef}
        className="folio-frame"
        src={FOLIO_SRC}
        title={`${work.title || '文字作品'} · Folio 阅读器`}
        onLoad={send}
      />
      {status !== 'opened' && (
        <div className={`folio-loading${status === 'error' ? ' is-error' : ''}`} role="status">
          {status === 'error' ? (
            <>
              <span>{error || 'Folio 阅读器未能打开这本文字作品。'}</span>
              <button type="button" onClick={() => setFrameKey((value) => value + 1)}>
                重试
              </button>
            </>
          ) : (
            '正在用 Folio 排版并打开正文…'
          )}
        </div>
      )}
    </article>
  )
}
