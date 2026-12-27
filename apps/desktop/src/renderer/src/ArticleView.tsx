import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode
} from 'react'
import { ArrowLeft, ArrowRight, Lamp, Minus, Plus } from 'lucide-react'
import type { Work } from '../../shared/contracts'
import { mediaUrlExpired } from '../../shared/media-url'
import { AuthorName } from './AuthorName'
import { cachedCoverUrl } from './CoverImage'
import {
  DEFAULT_FOLIO_LIGHTING,
  FOLIO_LIGHT_ORDER,
  FOLIO_LIGHT_SCENES,
  FOLIO_PAPERS,
  lightingVars,
  readFolioLighting,
  saveFolioLighting,
  type FolioLighting
} from './folio-lighting'
import { parseArticleMarkdown, type ArticleBlock, type ArticleInline } from './article-markdown'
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
}

/*
 * The reading view lays the whole article out with CSS multi-column: one
 * column is one book page, so pages hold exactly what fits vertically
 * (roughly 300 characters of plain prose, fewer around images or headings).
 * Turning a spread translates the column flow by two columns.
 *
 * All numbers below are design-space pixels for the open book; the book itself
 * is scaled with a transform to fit the stage. Proportions follow the folio
 * reference: a brown hardcover board around white pages, slightly taller than
 * wide (one page 390 x 600, the open book 812 x 600).
 */
const BOOK_W = 812
const BOOK_H = 600
const BOARD_PAD_X = 14
const BOARD_PAD_Y = 14
const SINGLE_BOOK_W = 406
const OUTER_W = BOOK_W + BOARD_PAD_X * 2
const OUTER_H = BOOK_H + BOARD_PAD_Y * 2
const SINGLE_OUTER_W = SINGLE_BOOK_W + BOARD_PAD_X * 2
/** Below this stage width the two-page spread gets too small to read comfortably. */
const SINGLE_THRESHOLD = 900

/**
 * Text area of one page: 390 paper - 14 outer margin - 14 inner margin. The
 * dense 10px / 1.55 setting follows the folio reference (about 36 characters
 * per line, ~35 lines, roughly 1000-1100 characters per page).
 */
const COLUMN_W = 362
/** Distance between two columns' text areas: 14 + 16 (spine gap) + 14. */
const COLUMN_GAP = 44
/** 600 - 22 (top margin) - 26 (bottom margin, holds the page number). */
const COLUMN_H = 552
const COLUMN_STEP = COLUMN_W + COLUMN_GAP

/** Douyin fills every article image's alt with a generic placeholder. */
function meaningfulAlt(value: string): string {
  const alt = value.trim()
  return /^(图片描述|图片|描述|image|photo|picture)$/i.test(alt) ? '' : alt
}

/**
 * Article images come from signed CDN URLs. The app protocol serves a cached
 * copy first and the original address is only used when that fails, matching
 * the cover behaviour elsewhere in the library.
 */
function ArticleImage({
  src,
  alt,
  accountId,
  inline = false
}: {
  src: string
  alt: string
  accountId: string | null
  inline?: boolean
}) {
  const cached = cachedCoverUrl(src, accountId)
  const [source, setSource] = useState(cached)
  const [failed, setFailed] = useState(false)
  const label = meaningfulAlt(alt)
  useEffect(() => {
    setSource(cached)
    setFailed(false)
  }, [cached])
  if (failed) {
    const text = label ? `图片加载失败：${label}` : '图片加载失败'
    return inline ? (
      <span className="article-image-fallback inline" role="img" aria-label={text}>
        图片加载失败
      </span>
    ) : (
      <div className="article-image-fallback" role="img" aria-label={text}>
        {text}
      </div>
    )
  }
  const image = (
    <img
      src={source}
      alt={label}
      // Pages are laid out by column height, so every image must contribute
      // its final height before pagination can be measured.
      loading="eager"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => {
        if (source !== src && !mediaUrlExpired(src)) setSource(src)
        else setFailed(true)
      }}
    />
  )
  return inline ? (
    <span className="article-inline-image">{image}</span>
  ) : (
    <figure className="article-image">{image}</figure>
  )
}

function renderInline(nodes: ArticleInline[], prefix: string, accountId: string | null): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${prefix}-${index}`
    switch (node.type) {
      case 'text':
        return node.text
      case 'strong':
        return <strong key={key}>{renderInline(node.children, key, accountId)}</strong>
      case 'em':
        return <em key={key}>{renderInline(node.children, key, accountId)}</em>
      case 'code':
        return <code key={key}>{node.text}</code>
      case 'link':
        // Links open pages from the whole internet; keep the label and expose
        // the target on hover instead of navigating the app window.
        return (
          <span key={key} className="article-link" title={node.href}>
            {renderInline(node.children, key, accountId)}
          </span>
        )
      case 'image':
        return <ArticleImage key={key} src={node.src} alt={node.alt} accountId={accountId} inline />
    }
  })
}

function renderBlock(block: ArticleBlock, index: number, accountId: string | null): ReactNode {
  const key = `block-${index}`
  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, block.level + 1),
        Tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return (
        <Tag key={key} className="article-heading">
          {renderInline(block.children, key, accountId)}
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p key={key} className="article-paragraph">
          {renderInline(block.children, key, accountId)}
        </p>
      )
    case 'image':
      return <ArticleImage key={key} src={block.src} alt={block.alt} accountId={accountId} />
    case 'quote':
      return <blockquote key={key}>{renderInline(block.children, key, accountId)}</blockquote>
    case 'list': {
      const items = block.items.map((item, itemIndex) => (
        <li key={`${key}-${itemIndex}`}>{renderInline(item, `${key}-${itemIndex}`, accountId)}</li>
      ))
      return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>
    }
    case 'rule':
      return <hr key={key} />
    case 'code':
      return (
        <pre key={key}>
          <code>{block.text}</code>
        </pre>
      )
  }
}

function inlineText(nodes: ArticleInline[]): string {
  let text = ''
  for (const node of nodes) {
    if (node.type === 'text' || node.type === 'code') text += node.text
    else if (node.type === 'strong' || node.type === 'em' || node.type === 'link')
      text += inlineText(node.children)
  }
  return text
}

/** A rough character count for the footer hint (whitespace excluded). */
function countCharacters(blocks: ArticleBlock[]): number {
  let text = ''
  for (const block of blocks) {
    if (block.type === 'heading' || block.type === 'paragraph' || block.type === 'quote')
      text += inlineText(block.children)
    else if (block.type === 'list') for (const item of block.items) text += inlineText(item)
    else if (block.type === 'code') text += block.text
  }
  return text.replace(/\s/g, '').length
}

/** Zoom step for the toolbar buttons; Ctrl+wheel adjusts it continuously. */
const ZOOM_STEP = 0.15
const ZOOM_MIN = 0.6
const ZOOM_MAX = 2.6

export function ArticleView({ work, caption, accountId, openAuthor, copyAuthor }: Props) {
  const blocks = useMemo(() => parseArticleMarkdown(caption), [caption])
  const charCount = useMemo(() => countCharacters(blocks), [blocks])
  const date = work.publishedAt > 0 ? new Date(work.publishedAt * 1000) : null,
    validDate = date && Number.isFinite(date.getTime()) ? date : null

  const stageRef = useRef<HTMLDivElement>(null)
  const flowRef = useRef<HTMLDivElement>(null)
  const [fitScale, setFitScale] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [single, setSingle] = useState(false)
  const [pageCount, setPageCount] = useState(1)
  const [spread, setSpread] = useState(0)
  const [lighting, setLighting] = useState<FolioLighting>(readFolioLighting)
  const [lightPanelOpen, setLightPanelOpen] = useState(false)
  const lightVars = useMemo(() => lightingVars(lighting), [lighting])
  const updateLighting = useCallback(
    (patch: Partial<FolioLighting>) => setLighting((value) => ({ ...value, ...patch })),
    []
  )
  useEffect(() => saveFolioLighting(lighting), [lighting])
  // The book fills the stage at zoom 1; zooming scales it past the stage so
  // the stage scrolls.
  const scale = fitScale * zoom

  // Fit the book to the stage; narrow stages fall back to a single page.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const fit = () => {
      const style = getComputedStyle(stage)
      // Leave a pixel of slack so sub-pixel rounding never makes the stage
      // scroll (a scrollbar would shrink the client size and loop the fit).
      const width = stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 1
      const height = stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 1
      if (width <= 0 || height <= 0) return
      const narrow = width < SINGLE_THRESHOLD
      setSingle(narrow)
      setFitScale(Math.min(width / (narrow ? SINGLE_OUTER_W : OUTER_W), height / OUTER_H))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  const changeZoom = useCallback((delta: number) => {
    setZoom((value) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round((value + delta) * 100) / 100)))
  }, [])

  // Keep the zoomed book centered when the size changes.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    stage.scrollLeft = Math.max(0, (stage.scrollWidth - stage.clientWidth) / 2)
    stage.scrollTop = Math.max(0, (stage.scrollHeight - stage.clientHeight) / 2)
  }, [zoom])

  // Ctrl+wheel / trackpad pinch zooms the book; plain wheel scrolls the stage.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      setZoom((value) => {
        const next = value * Math.exp(-event.deltaY * 0.002)
        return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 100) / 100))
      })
    }
    stage.addEventListener('wheel', wheel, { passive: false })
    return () => stage.removeEventListener('wheel', wheel)
  }, [])

  // One column is one page; the flow's scroll width spans every column.
  const measurePages = useCallback(() => {
    const flow = flowRef.current
    if (!flow) return
    const width = flow.scrollWidth
    const count = width <= COLUMN_W + 1 ? 1 : Math.max(1, Math.round((width + COLUMN_GAP) / COLUMN_STEP))
    setPageCount((previous) => (previous === count ? previous : count))
  }, [])

  useLayoutEffect(() => {
    measurePages()
    const frame = requestAnimationFrame(measurePages)
    return () => cancelAnimationFrame(frame)
  }, [blocks, measurePages])

  // Web fonts change line breaks, so re-measure once they are ready.
  useEffect(() => {
    let alive = true
    const fonts = document.fonts
    if (!fonts) return
    void fonts.ready.then(() => {
      if (alive) requestAnimationFrame(measurePages)
    })
    return () => {
      alive = false
    }
  }, [measurePages])

  const spreads = Math.max(1, single ? pageCount : Math.ceil(pageCount / 2))
  const current = Math.min(spread, spreads - 1)
  const pagesPerView = single ? 1 : 2

  // Keep the same page when crossing between spread and single layouts.
  const previousSingle = useRef(single)
  useLayoutEffect(() => {
    if (previousSingle.current === single) return
    previousSingle.current = single
    setSpread((value) => (single ? value * 2 : Math.floor(value / 2)))
  }, [single])

  const spreadsRef = useRef(spreads)
  spreadsRef.current = spreads
  const turn = useCallback((direction: 1 | -1) => {
    setSpread((value) => {
      const limit = spreadsRef.current - 1
      const at = Math.min(value, limit)
      const next = at + direction
      return next < 0 || next > limit ? value : next
    })
  }, [])
  const turnRef = useRef(turn)
  turnRef.current = turn

  // Clicking a page turns the spread. The short delay lets a double click
  // select a word instead of turning twice; a drag selection is left alone.
  const clickTimer = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (clickTimer.current !== null) window.clearTimeout(clickTimer.current)
    },
    []
  )
  const handleBookClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return
    if (event.detail > 1) {
      if (clickTimer.current !== null) {
        window.clearTimeout(clickTimer.current)
        clickTimer.current = null
      }
      return
    }
    if (window.getSelection()?.toString()) return
    const box = event.currentTarget.getBoundingClientRect()
    const direction: 1 | -1 = event.clientX - box.left < box.width / 2 ? -1 : 1
    if (clickTimer.current !== null) window.clearTimeout(clickTimer.current)
    clickTimer.current = window.setTimeout(() => {
      clickTimer.current = null
      if (window.getSelection()?.toString()) return
      turn(direction)
    }, 180)
  }

  // Arrow keys turn pages here instead of seeking in the player shortcut layer.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      if (
        event.code !== 'ArrowLeft' &&
        event.code !== 'ArrowRight' &&
        event.code !== 'PageUp' &&
        event.code !== 'PageDown'
      )
        return
      const target = event.target instanceof HTMLElement ? event.target : null
      const editing =
        !!target &&
        (target.isContentEditable ||
          ['TEXTAREA', 'SELECT'].includes(target.tagName) ||
          (target instanceof HTMLInputElement && !['checkbox', 'radio'].includes(target.type)))
      if (editing || document.querySelector('dialog[open]:modal')) return
      event.preventDefault()
      turnRef.current(event.code === 'ArrowLeft' || event.code === 'PageUp' ? -1 : 1)
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [])

  const firstPage = current * pagesPerView + 1
  const secondPage = firstPage + 1
  const offset = current * pagesPerView * COLUMN_STEP
  const pageLabel = single
    ? `${firstPage}`
    : secondPage <= pageCount
      ? `${firstPage}–${secondPage}`
      : `${firstPage}`
  const mountWidth = (single ? SINGLE_OUTER_W : OUTER_W) * scale
  const mountHeight = OUTER_H * scale
  const padX = BOARD_PAD_X * scale
  const padY = BOARD_PAD_Y * scale

  return (
    <article className="article-view folio-view" aria-label="文字作品正文">
      <div
        className="folio-desk"
        style={lightVars as CSSProperties}
        title={`全文 ${charCount} 字 · 共 ${pageCount} 页`}
      >
        <header className="folio-head">
          <h1>{work.title || '未命名作品'}</h1>
          <div className="folio-meta">
            <AuthorName
              author={work.author}
              authorId={work.authorId ?? null}
              authorUrl={work.authorUrl ?? null}
              workId={work.id}
              accountId={accountId}
              openAuthor={openAuthor}
              copyAuthor={copyAuthor}
              className="article-author"
            />
            {validDate && (
              <time dateTime={validDate.toISOString()}>
                {validDate.toLocaleDateString('zh-CN', {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric'
                })}
              </time>
            )}
          </div>
        </header>

        <div className="folio-stage" ref={stageRef}>
          <div
            className="folio-mount"
            style={{
              width: mountWidth,
              height: mountHeight,
              padding: `${padY}px ${padX}px`
            }}
          >
            <div
              className={`folio-book${single ? ' is-single' : ''}`}
              style={{ transform: `scale(${scale})` }}
              onClick={handleBookClick}
            >
              <div className="folio-board" />
              <div className="folio-paper folio-paper-left">
                <span className="folio-page-num">第 {firstPage} 页</span>
              </div>
              <div className="folio-paper folio-paper-right">
                {!single && secondPage <= pageCount && (
                  <span className="folio-page-num">第 {secondPage} 页</span>
                )}
              </div>
              <div className="folio-flowport" style={{ height: COLUMN_H }}>
                <div
                  className="folio-flow"
                  ref={flowRef}
                  style={{ transform: `translateX(-${offset}px)` }}
                  onLoadCapture={() => requestAnimationFrame(measurePages)}
                >
                  {blocks.length ? (
                    blocks.map((block, index) => renderBlock(block, index, accountId))
                  ) : (
                    <>
                      <p className="article-empty">该文字作品暂时没有可显示的正文。</p>
                      {work.coverUrl && (
                        <ArticleImage src={work.coverUrl} alt="作品封面" accountId={accountId} />
                      )}
                    </>
                  )}
                </div>
              </div>
              <div className="folio-spine" aria-hidden="true" />
            </div>
          </div>
        </div>

        {/* Warm glow and vignette of the chosen lamp, above the book and below the chrome. */}
        <div className="folio-light" aria-hidden="true" />

        <nav className="folio-toolbar" aria-label="翻页、缩放与灯光">
          <button
            type="button"
            aria-label={single ? '上一页' : '上一跨页'}
            disabled={current === 0}
            onClick={() => turn(-1)}
          >
            <ArrowLeft size={18} />
          </button>
          <span className="folio-count" aria-live="polite">
            {pageLabel}
          </span>
          <button
            type="button"
            aria-label={single ? '下一页' : '下一跨页'}
            disabled={current === spreads - 1}
            onClick={() => turn(1)}
          >
            <ArrowRight size={18} />
          </button>
          <span className="folio-divider" aria-hidden="true" />
          <button
            type="button"
            aria-label="缩小"
            disabled={zoom <= ZOOM_MIN}
            onClick={() => changeZoom(-ZOOM_STEP)}
          >
            <Minus size={16} />
          </button>
          <button
            type="button"
            className="folio-zoom-value"
            aria-label="恢复默认大小"
            title="恢复默认大小"
            onClick={() => setZoom(1)}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            aria-label="放大"
            disabled={zoom >= ZOOM_MAX}
            onClick={() => changeZoom(ZOOM_STEP)}
          >
            <Plus size={16} />
          </button>
          <span className="folio-divider" aria-hidden="true" />
          <button
            type="button"
            className={`folio-light-toggle${lightPanelOpen ? ' is-active' : ''}`}
            aria-label="灯光"
            aria-pressed={lightPanelOpen}
            title="灯光"
            onClick={() => setLightPanelOpen((open) => !open)}
          >
            <Lamp size={16} />
          </button>
        </nav>

        {lightPanelOpen && (
          <div className="folio-panel" role="dialog" aria-label="灯光设置">
            <div className="folio-panel-title">
              <span>灯光</span>
              <button type="button" onClick={() => setLighting(DEFAULT_FOLIO_LIGHTING)}>
                恢复默认
              </button>
            </div>
            <div className="folio-scenes">
              {FOLIO_LIGHT_ORDER.map((id) => {
                const scene = FOLIO_LIGHT_SCENES[id]
                return (
                  <button
                    key={id}
                    type="button"
                    className={`folio-scene${lighting.scene === id ? ' is-active' : ''}`}
                    aria-pressed={lighting.scene === id}
                    style={
                      {
                        '--scene-a': scene.desk[0],
                        '--scene-b': scene.desk[1],
                        '--scene-at': scene.glowAt,
                        '--scene-glow': scene.glow
                      } as CSSProperties
                    }
                    onClick={() => updateLighting({ scene: id })}
                  >
                    <span>{scene.label}</span>
                  </button>
                )
              })}
            </div>
            <div className="folio-sliders">
              <label className="folio-slider">
                <span>亮度</span>
                <input
                  type="range"
                  min={30}
                  max={100}
                  value={lighting.brightness}
                  aria-label="亮度"
                  onChange={(event) => updateLighting({ brightness: Number(event.target.value) })}
                />
                <output>{lighting.brightness}</output>
              </label>
              <label className="folio-slider">
                <span>色温</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={lighting.warmth}
                  aria-label="色温"
                  onChange={(event) => updateLighting({ warmth: Number(event.target.value) })}
                />
                <output>{lighting.warmth}</output>
              </label>
              <label className="folio-slider">
                <span>强度</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={lighting.intensity}
                  aria-label="强度"
                  onChange={(event) => updateLighting({ intensity: Number(event.target.value) })}
                />
                <output>{lighting.intensity}</output>
              </label>
            </div>
            <div className="folio-papers">
              <span>纸张</span>
              {FOLIO_PAPERS.map((paper) => (
                <button
                  key={paper.id}
                  type="button"
                  className={`folio-paper-dot${lighting.paper === paper.id ? ' is-active' : ''}`}
                  aria-label={paper.label}
                  aria-pressed={lighting.paper === paper.id}
                  title={paper.label}
                  style={{ background: paper.color }}
                  onClick={() => updateLighting({ paper: paper.id })}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </article>
  )
}
