import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode
} from 'react'
import { AuthorName } from './AuthorName'
import { LinkifiedText } from './LinkifiedText'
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
  live,
  select
}: {
  count: number
  active: number
  progress: number
  /** Per-slide flag: live slides map the pointer's position inside their segment to a clip time. */
  live?: boolean[]
  select: (index: number, fraction?: number) => void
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
  // Position within the segment itself (gap excluded); only live segments report one.
  const fractionAt = (clientX: number, index: number) => {
    if (!live?.[index]) return undefined
    const bounds = (root.current?.children[index] as HTMLElement | undefined)?.getBoundingClientRect()
    if (!bounds?.width) return undefined
    return Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width))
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
        select(index, fractionAt(event.clientX, index))
      }}
      onPointerMove={(event) => {
        if (pointer.current !== event.pointerId) return
        const index = indexAt(event.clientX)
        if (index === null) return
        const fraction = fractionAt(event.clientX, index)
        if (index === lastSelected.current) {
          // Dragging inside a live segment scrubs the clip; inside a still slide nothing moves.
          if (fraction !== undefined) select(index, fraction)
          return
        }
        lastSelected.current = index
        select(index, fraction)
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
  overlayHeight = 0,
  resizeOverlay,
  readerMode = false,
  closeReader,
  hint,
  openAuthor,
  copyAuthor,
  openLink,
  togglePlay,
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
  /** Persisted text height of the expanded overlay; 0 keeps the automatic height. */
  overlayHeight?: number
  resizeOverlay?: (patch: { captionOverlayWidth?: number; captionOverlayHeight?: number }) => void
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
  /** Ctrl+Click on a link in the caption opens it in the system browser. */
  openLink?: (url: string) => void
  /** Clicking the caption itself toggles playback; the resize column keeps its own gestures. */
  togglePlay?: () => void
  notice?: ReactNode
}) {
  const [overflow, setOverflow] = useState(false)
  const [resizing, setResizing] = useState<'width' | 'height' | null>(null)
  const text = useRef<HTMLParagraphElement>(null)
  const hold = useRef<{
    pointerId: number
    mode: 'width' | 'height'
    startX: number
    startY: number
    startWidth: number
    startHeight: number
    timer: number
    active: boolean
    element: HTMLElement
  } | null>(null)
  // A long press that became a drag must not also trigger the 收起 click.
  const swallowClick = useRef(false)
  const resizeOverlayRef = useRef(resizeOverlay)
  resizeOverlayRef.current = resizeOverlay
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
  useEffect(() => () => window.clearTimeout(hold.current?.timer), [])
  const date = publishedAt > 0 ? new Date(publishedAt * 1000) : null
  const toggleFromCaption = (event: ReactMouseEvent) => {
    if (swallowClick.current) {
      swallowClick.current = false
      return
    }
    if ((event.target as HTMLElement).closest('button, a, [role="button"], .caption-author-name')) return
    if (window.getSelection()?.toString()) return
    event.stopPropagation()
    togglePlay?.()
  }
  const startResize = (event: ReactPointerEvent<HTMLElement>, mode: 'width' | 'height') => {
    if (!overlayExpanded || !resizeOverlay || event.button !== 0) return
    swallowClick.current = false
    const element = event.currentTarget
    const stage = element.closest('.stage')
    const hold_: NonNullable<typeof hold.current> = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: overlayWidth,
      startHeight:
        overlayHeight > 0
          ? overlayHeight
          : Math.min(
              text.current?.getBoundingClientRect().height ?? 0,
              stage?.clientHeight ?? Number.POSITIVE_INFINITY
            ),
      timer: 0,
      active: false,
      element
    }
    // A plain click must keep pausing/collapsing, so the drag starts either
    // after a deliberate hold or as soon as the pointer really moves. Document
    // listeners (below) keep the gesture alive after the pointer leaves these
    // small handles, which is why they are not bound to the handle itself.
    hold_.timer = window.setTimeout(() => {
      if (hold.current !== hold_ || hold_.active) return
      hold_.active = true
      setResizing(mode)
    }, 240)
    hold.current = hold_
  }
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const drag = hold.current
      if (!drag || drag.pointerId !== event.pointerId) return
      // A release that happened outside the window may swallow pointerup.
      if (event.buttons === 0) {
        finish(event)
        return
      }
      if (!drag.active) {
        // A small threshold tells a click apart from a drag without ever
        // cancelling a drag the user already started.
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 4) return
        window.clearTimeout(drag.timer)
        drag.active = true
        setResizing(drag.mode)
      }
      event.preventDefault()
      const stage = drag.element.closest('.stage')
      if (drag.mode === 'width') {
        const widthMax = Math.max(320, Math.min(2000, (stage?.clientWidth ?? 2000) - 48))
        resizeOverlayRef.current?.({
          captionOverlayWidth: Math.round(
            Math.max(320, Math.min(widthMax, drag.startWidth + event.clientX - drag.startX))
          )
        })
        return
      }
      const heightMax = Math.max(160, (stage?.clientHeight ?? 800) - 96)
      resizeOverlayRef.current?.({
        captionOverlayHeight: Math.round(
          Math.max(80, Math.min(heightMax, drag.startHeight - (event.clientY - drag.startY)))
        )
      })
    }
    const finish = (event: PointerEvent) => {
      const drag = hold.current
      if (!drag || drag.pointerId !== event.pointerId) return
      window.clearTimeout(drag.timer)
      if (drag.active) {
        swallowClick.current = true
        // The click fired after the drag can land on the video underneath when
        // the pointer ended outside the caption; swallow it before any handler.
        const swallow = (click: MouseEvent) => {
          swallowClick.current = false
          click.preventDefault()
          click.stopPropagation()
        }
        document.addEventListener('click', swallow, { capture: true, once: true })
        window.setTimeout(() => document.removeEventListener('click', swallow, true), 0)
        setResizing(null)
      }
      hold.current = null
    }
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', finish)
    document.addEventListener('pointercancel', finish)
    return () => {
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', finish)
      document.removeEventListener('pointercancel', finish)
    }
  }, [])
  const captionTextClassName = ['caption-text', expanded && 'expanded', readerMode && 'reader-content']
    .filter(Boolean)
    .join(' ')
  return (
    <div
      className={`media-caption${notice ? ' has-notice' : ''}${readerMode ? ' reader-mode' : ''}${overlayExpanded ? ' expanded-overlay' : ''}`}
      style={
        overlayExpanded
          ? ({
              '--caption-overlay-width': `${overlayWidth}px`,
              ...(overlayHeight > 0 ? { '--caption-overlay-height': `${overlayHeight}px` } : {})
            } as CSSProperties)
          : undefined
      }
      onClick={readerMode ? undefined : toggleFromCaption}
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
        <span
          className={`media-badge${resizing === 'height' ? ' resizing' : ''}`}
          title={overlayExpanded ? '长按拖动调整文案高度' : undefined}
          onPointerDown={(event) => startResize(event, 'height')}
        >
          {gallery ? '图文' : '视频'}
        </span>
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
        title={overlayExpanded ? '长按「图文」上下拖动调高度，长按右侧「收起」列左右调宽度' : undefined}
      >
        <p ref={text} id={id}>
          <LinkifiedText text={title || '未命名作品'} onOpenLink={openLink} />
        </p>
        {!readerMode && (
          <div
            className={`caption-resize-column${resizing === 'width' ? ' resizing' : ''}`}
            onClickCapture={(event) => {
              if (!swallowClick.current) return
              swallowClick.current = false
              event.preventDefault()
              event.stopPropagation()
            }}
            onPointerDown={(event) => startResize(event, 'width')}
          >
            {(overflow || expanded) && (
              <button title={hint} aria-expanded={expanded} aria-controls={id} onClick={toggle}>
                {expanded ? '收起' : '展开'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
