import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import type { Work } from '../../shared/contracts'
import { mediaUrlExpired } from '../../shared/media-url'
import { AuthorName } from './AuthorName'
import { cachedCoverUrl } from './CoverImage'
import { isOpenLinkClick, openExternalLink, openLinkTitle } from './open-link'
import { parseArticleMarkdown, type ArticleBlock, type ArticleInline } from './article-markdown'
/*
 * Single-page text reader: the article sits on one paper sheet over the stage
 * backdrop and scrolls like the web reader, the view text works had before
 * the Folio two-page book. Picked in 设置 → 播放 → 文字作品显示.
 */
import './article-sheet.css'

type Props = {
  work: Work
  caption: string
  /** Why the body could not be fetched; shown over the sheet like the Folio reader's notice. */
  failure?: string
  retry?: () => void
  login?: () => void
  onBack: () => void
  accountId: string | null
  openAuthor: (
    authorId: string | null,
    author: string,
    workId: string,
    accountId: string | null,
    authorUrl?: string | null
  ) => void
  copyAuthor: (author: string) => void
  /** Open a link from the article in the system browser (Ctrl+Click). */
  openLink?: (url: string) => void
}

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
      loading="lazy"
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

function renderInline(
  nodes: ArticleInline[],
  prefix: string,
  accountId: string | null,
  openLink: (url: string) => void,
  inLink = false
): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${prefix}-${index}`
    switch (node.type) {
      case 'text':
        return node.text
      case 'strong':
        return <strong key={key}>{renderInline(node.children, key, accountId, openLink, inLink)}</strong>
      case 'em':
        return <em key={key}>{renderInline(node.children, key, accountId, openLink, inLink)}</em>
      case 'code':
        return <code key={key}>{node.text}</code>
      case 'link': {
        // Links open pages from the whole internet: the app window never
        // navigates away. Ctrl+Click hands the address to the system browser.
        const label = renderInline(node.children, key, accountId, openLink, true)
        if (inLink) return <span key={key}>{label}</span>
        const href = node.href
        return (
          <a
            key={key}
            className="article-link"
            href={href}
            title={openLinkTitle(href)}
            onClick={(event: MouseEvent<HTMLAnchorElement>) => {
              event.preventDefault()
              event.stopPropagation()
              if (isOpenLinkClick(event)) openLink(href)
            }}
            onAuxClick={(event) => event.preventDefault()}
          >
            {label}
          </a>
        )
      }
      case 'image':
        return <ArticleImage key={key} src={node.src} alt={node.alt} accountId={accountId} inline />
    }
  })
}

function renderBlock(
  block: ArticleBlock,
  index: number,
  accountId: string | null,
  openLink: (url: string) => void
): ReactNode {
  const key = `block-${index}`
  switch (block.type) {
    case 'heading': {
      const level = Math.min(6, block.level + 1),
        Tag = `h${level}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return (
        <Tag key={key} className="article-heading">
          {renderInline(block.children, key, accountId, openLink)}
        </Tag>
      )
    }
    case 'paragraph':
      return (
        <p key={key} className="article-paragraph">
          {renderInline(block.children, key, accountId, openLink)}
        </p>
      )
    case 'image':
      return <ArticleImage key={key} src={block.src} alt={block.alt} accountId={accountId} />
    case 'quote':
      return <blockquote key={key}>{renderInline(block.children, key, accountId, openLink)}</blockquote>
    case 'list': {
      const items = block.items.map((item, itemIndex) => (
        <li key={`${key}-${itemIndex}`}>
          {renderInline(item, `${key}-${itemIndex}`, accountId, openLink)}
        </li>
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

export function ArticleSheet({
  work,
  caption,
  failure,
  retry,
  login,
  onBack,
  accountId,
  openAuthor,
  copyAuthor,
  openLink
}: Props) {
  const handleOpenLink = (url: string) => (openLink ? openLink(url) : openExternalLink(url))
  const blocks = useMemo(() => parseArticleMarkdown(caption), [caption])
  const date = work.publishedAt > 0 ? new Date(work.publishedAt * 1000) : null,
    validDate = date && Number.isFinite(date.getTime()) ? date : null
  return (
    <article className="article-view sheet-view" aria-label="文字作品正文">
      <div className="article-sheet">
        <header className="article-head">
          <h1>{work.title || '未命名作品'}</h1>
          <div className="article-meta">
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
        <div className="article-body">
          {blocks.length ? (
            blocks.map((block, index) => renderBlock(block, index, accountId, handleOpenLink))
          ) : (
            <>
              <p className="article-empty">该文字作品暂时没有可显示的正文。</p>
              {work.coverUrl && <ArticleImage src={work.coverUrl} alt="作品封面" accountId={accountId} />}
            </>
          )}
        </div>
      </div>
      {failure && (
        <div className="folio-loading is-error" role="alert">
          <div className="folio-error-body">
            <span>{failure}</span>
            <div className="folio-error-actions">
              <button type="button" onClick={() => retry?.()}>
                刷新地址重试
              </button>
              {login && (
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
