import { useEffect, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { QueueMode, QueueState, Work } from '../../shared/contracts'
import { call } from './api'
import { cachedCoverUrl } from './CoverImage'
import {
  ArrowDownWideNarrow,
  Film,
  FileText,
  ImageIcon,
  ListOrdered,
  ListVideo,
  Play,
  Shuffle,
  X
} from 'lucide-react'

const queueRowHeight = 72
const queueModes = [
  { mode: 'sequence', icon: ListOrdered, label: '顺序播放' },
  { mode: 'shuffle', icon: Shuffle, label: '随机播放' },
  { mode: 'reverse', icon: ArrowDownWideNarrow, label: '倒序播放' }
] as const

export function QueuePanel({
  queue,
  jump,
  setMode,
  close,
  side
}: {
  queue: QueueState
  jump: (index: number) => void
  setMode: (mode: QueueMode) => void
  close: () => void
  side: 'left' | 'right'
}) {
  const scroll = useRef<HTMLDivElement>(null),
    scopeKey = `${queue.queueId}:${queue.mode}`,
    scope = useRef(scopeKey),
    pending = useRef(new Set<string>())
  const [cache, setCache] = useState(new Map<number, Work>()),
    [error, setError] = useState(''),
    [retry, setRetry] = useState(0)
  scope.current = scopeKey
  const virtual = useVirtualizer({
    count: queue.total,
    getScrollElement: () => scroll.current,
    estimateSize: () => queueRowHeight,
    overscan: 4
  })
  const rows = virtual.getVirtualItems(),
    first = rows[0]?.index ?? queue.index,
    last = rows.at(-1)?.index ?? queue.index
  const center = useRef(Math.floor(first / 50))
  center.current = Math.floor(first / 50)
  useEffect(() => {
    setCache(new Map())
    setError('')
  }, [queue.queueId, queue.mode])
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      // Wait until the panel and virtual-list spacer have completed layout.
      if (scroll.current) scroll.current.scrollTop = queue.index * queueRowHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [queue.queueId, queue.index])
  useEffect(() => {
    const queueId = queue.queueId
    const currentScope = scopeKey
    for (let page = Math.floor(first / 50); page <= Math.floor(last / 50); page++) {
      const requestKey = `${currentScope}:${page}`
      if (pending.current.has(requestKey) || cache.has(page * 50)) continue
      pending.current.add(requestKey)
      void call(
        window.mylike.invoke('queueItems', {
          accountId: queue.accountId,
          queueId,
          offset: page * 50,
          limit: 50
        })
      )
        .then((result) => {
          if (scope.current !== currentScope) return
          setCache((old) => {
            const next = new Map(old)
            for (const item of result.items) next.set(item.index, item.work)
            for (const index of next.keys())
              if (Math.abs(Math.floor(index / 50) - center.current) > 1) next.delete(index)
            return next
          })
        })
        .catch((e) => {
          if (scope.current === currentScope) setError(e.message)
        })
        .finally(() => pending.current.delete(requestKey))
    }
  }, [queue.queueId, queue.mode, first, last, retry, cache])
  return (
    <aside className="queue-panel" data-side={side} aria-label="播放队列">
      <div className="queue-heading">
        <ListVideo size={17} />
        <h2>
          {queue.mode === 'shuffle' ? '洗牌列表' : queue.mode === 'reverse' ? '倒序列表' : '播放列表'}
          <span>{queue.total}</span>
        </h2>
        <div className="queue-modes" role="group" aria-label="播放顺序">
          {queueModes.map(({ mode, icon: Icon, label }) => (
            <button
              key={mode}
              aria-label={`${label}模式`}
              aria-pressed={queue.mode === mode}
              title={label}
              onClick={() => {
                if (queue.mode !== mode) setMode(mode)
              }}
            >
              <Icon size={15} />
            </button>
          ))}
        </div>
        <button className="quiet" aria-label="收起播放队列" title="关闭播放列表" onClick={close}>
          <X size={17} />
        </button>
      </div>
      {error && (
        <div className="queue-error" role="alert">
          {error}
          <button
            onClick={() => {
              setError('')
              setRetry((n) => n + 1)
            }}
          >
            重新读取
          </button>
        </div>
      )}
      <div ref={scroll} className="queue-scroll">
        <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
          {rows.map((row) => {
            const work = cache.get(row.index)
            return (
              <button
                key={row.index}
                className={`queue-row ${row.index === queue.index ? 'current' : ''}`}
                style={{ height: row.size, transform: `translateY(${row.start}px)` }}
                onClick={() => jump(row.index)}
                aria-label={`播放队列第 ${row.index + 1} 条`}
                aria-current={row.index === queue.index ? 'true' : undefined}
              >
                <span className="queue-number">
                  {row.index === queue.index ? <Play size={11} fill="currentColor" /> : row.index + 1}
                </span>
                <span className="queue-thumb">
                  {work?.coverUrl ? (
                    <img src={cachedCoverUrl(work.coverUrl)} alt="" loading="lazy" />
                  ) : work?.mediaType === 'text' ? (
                    <FileText size={17} />
                  ) : work?.mediaType === 'gallery' ? (
                    <ImageIcon size={17} />
                  ) : (
                    <Film size={17} />
                  )}
                </span>
                <span>
                  <strong>{work?.title || (work ? '未命名作品' : '正在读取…')}</strong>
                  <small>
                    {work?.author ? `@${work.author}` : ''}
                    {work && (
                      <span>
                        {' '}
                        ·{' '}
                        {work.mediaType === 'text'
                          ? '文字'
                          : work.mediaType === 'gallery'
                            ? work.isLive
                              ? '实况'
                              : '图集'
                            : '视频'}
                      </span>
                    )}
                  </small>
                </span>
              </button>
            )
          })}
        </div>
      </div>
    </aside>
  )
}
