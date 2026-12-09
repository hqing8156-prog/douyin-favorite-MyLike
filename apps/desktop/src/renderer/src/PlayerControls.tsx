import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react'
import { AuthorName } from './AuthorName'
import type { MediaChapter } from '../../shared/contracts'

const rates = [0.75, 1, 1.25, 1.5, 1.75, 2, 3]
const rateLabel = (rate: number) => `${Number.isInteger(rate) ? rate.toFixed(1) : rate}x`

export function SpeedMenu({
  value,
  change,
  hint
}: {
  value: number
  change: (value: number) => void
  hint?: string
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    root.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', focus)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', focus)
    }
  }, [open])
  return (
    <div
      className="speed-control"
      ref={root}
      onKeyDown={(event) => {
        if (!open) return
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          setOpen(false)
          trigger.current?.focus()
        } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          const options = Array.from(
            root.current!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
          )
          const index = options.indexOf(document.activeElement as HTMLButtonElement)
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? options.length - 1
                : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
          options[next]?.focus()
        }
      }}
    >
      <button
        ref={trigger}
        className="speed-trigger"
        aria-label="倍速"
        title={hint}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (['ArrowUp', 'ArrowDown'].includes(event.key)) {
            event.preventDefault()
            event.stopPropagation()
            setOpen(true)
          }
        }}
      >
        {value === 1 ? '倍速' : rateLabel(value)}
      </button>
      {open && (
        <div id={id} role="menu" aria-label="播放倍速" className="speed-menu">
          {(rates.includes(value) ? rates : [...rates, value].sort((a, b) => a - b)).map((rate) => (
            <button
              key={rate}
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={rate === value}
              onClick={() => {
                change(rate)
                setOpen(false)
                trigger.current?.focus()
              }}
            >
              {rateLabel(rate)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function SeekBar({
  label,
  value,
  duration,
  disabled,
  change,
  step,
  pointerDown,
  pointerUp,
  chapters,
  chapterOverview
}: {
  label: string
  value: number
  duration: number
  disabled?: boolean
  change: (value: number) => void
  pointerDown?: () => void
  pointerUp?: () => void
  /** Seconds moved by the arrow keys while the slider has focus. */
  step?: number
  chapters?: MediaChapter[]
  chapterOverview?: string
}) {
  const [hoveredChapter, setHoveredChapter] = useState<number | null>(null)
  const progress = duration ? Math.max(0, Math.min(100, (value / duration) * 100)) : 0
  const visibleChapter = hoveredChapter
  const chapter = visibleChapter === null ? null : chapters?.[visibleChapter]
  const chapterEnd =
    chapter && chapters ? (chapters[visibleChapter! + 1]?.timeMs ?? duration * 1000) / 1000 : 0
  const chapterClock = (time: number) =>
    `${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, '0')}`
  return (
    <div
      className="seek-bar"
      style={{ '--progress': `${progress}%` } as CSSProperties}
      onPointerLeave={() => setHoveredChapter(null)}
    >
      <div className="seek-track" />
      {chapter && (
        <div
          className="seek-chapter-card"
          style={{
            left: `clamp(160px, ${(chapter.timeMs / 1000 / duration) * 100}%, calc(100% - 160px))`
          }}
          aria-live="off"
        >
          <div className="seek-chapter-heading">
            <strong>{chapter.title}</strong>
            <span>
              {chapterClock(chapter.timeMs / 1000)}–{chapterClock(chapterEnd)}
            </span>
          </div>
          {chapterOverview && (
            <>
              <span className="seek-chapter-section-label">章节要点</span>
              <p className="seek-chapter-overview">{chapterOverview}</p>
            </>
          )}
          {chapter.detail && (
            <>
              <span className="seek-chapter-section-label">本段内容</span>
              <p className="seek-chapter-detail">{chapter.detail}</p>
            </>
          )}
        </div>
      )}
      {duration > 0 &&
        chapters
          ?.filter((chapter) => chapter.timeMs >= 0 && chapter.timeMs < duration * 1000)
          .map((chapter, index) => {
            const time = chapter.timeMs / 1000
            const stamp = `${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, '0')}`
            return (
              <button
                key={`${chapter.timeMs}-${chapter.title}`}
                type="button"
                className="seek-chapter-marker"
                style={{ left: `${(time / duration) * 100}%` }}
                aria-label={`${chapter.title}，${stamp}${chapter.detail ? `，${chapter.detail}` : ''}`}
                onPointerEnter={() => setHoveredChapter(index)}
                onFocus={() => setHoveredChapter(index)}
                onBlur={() => setHoveredChapter(null)}
                disabled={disabled}
                onClick={() => change(time)}
              />
            )
          })}
      <input
        aria-label={label}
        type="range"
        min="0"
        max={duration || 1}
        step=".1"
        value={Math.min(value, duration || 1)}
        disabled={disabled || !duration}
        onChange={(event) => change(Number(event.target.value))}
        onPointerDown={pointerDown}
        onPointerUp={pointerUp}
        onPointerCancel={pointerUp}
        onKeyDown={(event) => {
          // Clicking the track leaves focus here, where the browser would step by the
          // input's 0.1 s granularity instead of the configured seek step.
          if (!step || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
          event.preventDefault()
          change(Math.max(0, Math.min(duration, value + (event.key === 'ArrowRight' ? step : -step))))
        }}
      />
    </div>
  )
}

export function GalleryProgress({
  count,
  active,
  progress,
  select
}: {
  count: number
  active: number
  progress: number
  select: (index: number) => void
}) {
  const root = useRef<HTMLDivElement>(null),
    pointer = useRef<number | null>(null),
    lastSelected = useRef(active)
  // The bar is deliberately taller than the 2px line it paints: every pixel of the
  // band, including the gaps between segments, maps to a slide.
  const indexAt = (clientX: number) => {
    const bounds = root.current?.getBoundingClientRect()
    if (!bounds?.width) return null
    return Math.min(count - 1, Math.max(0, Math.floor(((clientX - bounds.left) / bounds.width) * count)))
  }
  return (
    <div
      ref={root}
      className="gallery-progress"
      role="tablist"
      aria-label="图集进度"
      onPointerDown={(event) => {
        if (event.button !== 0) return
        const index = indexAt(event.clientX)
        if (index === null) return
        pointer.current = event.pointerId
        lastSelected.current = index
        event.currentTarget.setPointerCapture(event.pointerId)
        select(index)
      }}
      onPointerMove={(event) => {
        if (pointer.current !== event.pointerId) return
        const index = indexAt(event.clientX)
        if (index === null || index === lastSelected.current) return
        lastSelected.current = index
        select(index)
      }}
      onPointerUp={(event) => {
        if (pointer.current === event.pointerId) pointer.current = null
      }}
      onPointerCancel={(event) => {
        if (pointer.current === event.pointerId) pointer.current = null
      }}
    >
      {Array.from({ length: count }, (_, index) => {
        const value = index < active ? 100 : index === active ? progress * 100 : 0
        return (
          <button
            key={index}
            className="gallery-progress-segment"
            role="tab"
            aria-label={`第 ${index + 1} 张`}
            aria-selected={index === active}
            style={{ '--segment-progress': `${Math.max(0, Math.min(100, value))}%` } as CSSProperties}
            onClick={(event) => {
              if (event.detail !== 0) return
              lastSelected.current = index
              select(index)
            }}
          />
        )
      })}
    </div>
  )
}

export function MediaCaption({
  author,
  authorId,
  authorUrl,
  workId,
  accountId,
  title,
  publishedAt,
  gallery,
  expanded,
  toggle,
  overlayExpanded = false,
  overlayWidth = 900,
  resizeOverlayWidth,
  readerMode = false,
  closeReader,
  hint,
  openAuthor,
  copyAuthor,
  notice
}: {
  author: string
  authorId: string | null
  authorUrl?: string | null
  workId: string
  accountId: string
  title: string
  publishedAt: number
  gallery: boolean
  expanded: boolean
  toggle: () => void
  overlayExpanded?: boolean
  overlayWidth?: number
  resizeOverlayWidth?: (width: number) => void
  readerMode?: boolean
  closeReader?: () => void
  hint: string
  openAuthor: (
    authorId: string | null,
    author: string,
    workId: string,
    accountId: string | null,
    authorUrl?: string | null
  ) => void
  copyAuthor: (author: string) => void
  notice?: ReactNode
}) {
  const [overflow, setOverflow] = useState(false)
  const [resizingWidth, setResizingWidth] = useState(false)
  const text = useRef<HTMLParagraphElement>(null)
  const widthDrag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null)
  const id = useId()
  useLayoutEffect(() => {
    const node = text.current
    if (!node || expanded) return
    node.scrollTop = 0
    const measure = () => setOverflow(node.scrollHeight > node.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [title, expanded])
  const date = publishedAt > 0 ? new Date(publishedAt * 1000) : null
  const captionTextClassName = [
    'caption-text',
    expanded && 'expanded',
    readerMode && 'reader-content',
    resizingWidth && 'resizing-width'
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div
      className={`media-caption${notice ? ' has-notice' : ''}${readerMode ? ' reader-mode' : ''}${overlayExpanded ? ' expanded-overlay' : ''}`}
      style={
        overlayExpanded ? ({ '--caption-overlay-width': `${overlayWidth}px` } as CSSProperties) : undefined
      }
    >
      {notice && (
        <div className="caption-notice" role="alert">
          {notice}
        </div>
      )}
      <div className="caption-author">
        <AuthorName
          author={author}
          authorId={authorId}
          authorUrl={authorUrl}
          workId={workId}
          accountId={accountId}
          openAuthor={openAuthor}
          copyAuthor={copyAuthor}
          className="caption-author-name"
        />
        {date && Number.isFinite(date.getTime()) && (
          <time dateTime={date.toISOString()}>
            · {date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })}
          </time>
        )}
        {gallery && <span className="gallery-badge">图文</span>}
        {readerMode && closeReader && (
          <span
            className="caption-reader-close"
            role="button"
            tabIndex={0}
            aria-label="收起文案"
            title="收起文案 (Esc)"
            onClick={closeReader}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                closeReader()
              }
            }}
          >
            收起
          </span>
        )}
      </div>
      <div
        className={captionTextClassName}
        title={overlayExpanded ? '按住鼠标右键拖动调整文案宽度' : undefined}
        onPointerDown={(event) => {
          if (!overlayExpanded || !resizeOverlayWidth || event.button !== 2) return
          event.preventDefault()
          event.stopPropagation()
          widthDrag.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: overlayWidth
          }
          setResizingWidth(true)
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const drag = widthDrag.current
          if (!drag || drag.pointerId !== event.pointerId) return
          resizeOverlayWidth?.(
            Math.max(500, Math.min(1400, Math.round(drag.startWidth + event.clientX - drag.startX)))
          )
        }}
        onPointerUp={(event) => {
          if (widthDrag.current?.pointerId !== event.pointerId) return
          widthDrag.current = null
          setResizingWidth(false)
        }}
        onPointerCancel={(event) => {
          if (widthDrag.current?.pointerId !== event.pointerId) return
          widthDrag.current = null
          setResizingWidth(false)
        }}
        onContextMenu={(event) => {
          if (!overlayExpanded) return
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        <p ref={text} id={id}>
          {title || '未命名作品'}
        </p>
        {!readerMode && (overflow || expanded) && (
          <button title={hint} aria-expanded={expanded} aria-controls={id} onClick={toggle}>
            {expanded ? '收起' : '展开'}
          </button>
        )}
      </div>
    </div>
  )
}
