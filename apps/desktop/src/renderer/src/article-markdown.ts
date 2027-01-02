import { safeMediaUrl } from '../../shared/media-url'
import { matchExternalLinkAt } from '../../shared/external-link'

/**
 * The article body Douyin returns is markdown from
 * `article_info.article_content.markdown`. It only uses a small subset, so a
 * tiny block/inline parser keeps the renderer dependency-free and lets us
 * render React elements instead of injecting HTML.
 */
export type ArticleInline =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: ArticleInline[] }
  | { type: 'em'; children: ArticleInline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: ArticleInline[] }
  | { type: 'image'; src: string; alt: string }

export type ArticleBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: ArticleInline[] }
  | { type: 'paragraph'; children: ArticleInline[] }
  | { type: 'image'; src: string; alt: string }
  | { type: 'quote'; children: ArticleInline[] }
  | { type: 'list'; ordered: boolean; items: ArticleInline[][] }
  | { type: 'rule' }
  | { type: 'code'; text: string }

const LIST_PATTERN = /^ {0,3}([-*+]|\d+[.)])\s+(.*)$/
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/
const RULE_PATTERN = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/
const FENCE_PATTERN = /^```\w*\s*$/

/** Only http(s) links are kept; everything else degrades to plain text. */
function safeLinkUrl(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

/**
 * Douyin wraps long image URLs across lines / inserts `<br>` inside them, and
 * sometimes separates query params with whitespace. A URL never contains raw
 * whitespace, so rejoin the pieces: newlines around `&` disappear, whitespace
 * before the next `key=` becomes the missing `&`.
 */
function normaliseDestination(raw: string): string {
  return raw
    .replace(/^\s+|\s+$/g, '')
    .replace(/<br\s*\/?>/gi, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+(?=&)/g, '')
    .replace(/\s+(?=[A-Za-z][\w-]*=)/g, '&')
    .replace(/\s+/g, '')
    .replace(/^<|>$/g, '')
}

/** Reads `(destination "optional title")` starting at the `(`. */
function scanDestination(source: string, start: number): { url: string; end: number } | null {
  let index = start + 1,
    depth = 0
  while (index < source.length) {
    const char = source[index]!
    if (char === '(') depth++
    else if (char === ')') {
      if (depth === 0) {
        const raw = source.slice(start + 1, index)
        // An empty line means the markdown image syntax was already broken;
        // swallowing following paragraphs as a URL would lose article text.
        if (/\n\s*\n/.test(raw)) return null
        const url = normaliseDestination(raw.replace(/\s+"[^"]*"\s*$/, ''))
        return url ? { url, end: index + 1 } : null
      }
      depth--
    }
    index++
  }
  return null
}

function scanImage(source: string, index: number): { src: string | null; alt: string; end: number } | null {
  if (source[index] !== '!' || source[index + 1] !== '[') return null
  const labelEnd = source.indexOf(']', index + 2)
  if (labelEnd < 0 || source[labelEnd + 1] !== '(') return null
  const destination = scanDestination(source, labelEnd + 1)
  if (!destination) return null
  return {
    src: safeMediaUrl(destination.url),
    alt: source
      .slice(index + 2, labelEnd)
      .replace(/<br\s*\/?>/gi, ' ')
      .trim(),
    end: destination.end
  }
}

function scanLink(source: string, index: number): { label: string; href: string | null; end: number } | null {
  if (source[index] !== '[') return null
  const labelEnd = source.indexOf(']', index + 1)
  if (labelEnd < 0 || source[labelEnd + 1] !== '(') return null
  const destination = scanDestination(source, labelEnd + 1)
  if (!destination) return null
  return {
    label: source.slice(index + 1, labelEnd),
    href: safeLinkUrl(destination.url),
    end: destination.end
  }
}

function parseInline(source: string): ArticleInline[] {
  const nodes: ArticleInline[] = []
  let text = ''
  let index = 0
  const pushText = () => {
    if (text) {
      nodes.push({ type: 'text', text })
      text = ''
    }
  }
  while (index < source.length) {
    const rest = source.slice(index)
    const char = rest[0]!
    if (char === '\\' && index + 1 < source.length) {
      text += source[index + 1]!
      index += 2
      continue
    }
    if (char === '`') {
      const end = source.indexOf('`', index + 1)
      const code = end > index + 1 ? source.slice(index + 1, end) : ''
      if (code) {
        pushText()
        nodes.push({ type: 'code', text: code })
        index = end + 1
        continue
      }
    }
    if (char === '!') {
      const image = scanImage(source, index)
      if (image) {
        if (image.src) {
          pushText()
          nodes.push({ type: 'image', src: image.src, alt: image.alt })
        } else {
          text += image.alt
        }
        index = image.end
        continue
      }
    }
    if (char === '[') {
      const link = scanLink(source, index)
      if (link) {
        pushText()
        nodes.push(
          link.href
            ? { type: 'link', href: link.href, children: parseInline(link.label) }
            : { type: 'text', text: link.label }
        )
        index = link.end
        continue
      }
    }
    if (char === '*') {
      if (rest.startsWith('**')) {
        const end = source.indexOf('**', index + 2)
        const body = end > index + 2 ? source.slice(index + 2, end) : ''
        if (body) {
          pushText()
          nodes.push({ type: 'strong', children: parseInline(body) })
          index = end + 2
          continue
        }
      } else {
        const end = source.indexOf('*', index + 1)
        const body = end > index + 1 ? source.slice(index + 1, end) : ''
        if (body && !/^\s/.test(body)) {
          pushText()
          nodes.push({ type: 'em', children: parseInline(body) })
          index = end + 1
          continue
        }
      }
    }
    if (char === 'h' || char === 'H' || char === 'w' || char === 'W') {
      // Bare URLs written as plain text (e.g. "原文链接：https://…") become
      // links too; the renderer opens them on Ctrl+Click instead of navigating.
      const bare = matchExternalLinkAt(source, index)
      if (bare) {
        pushText()
        nodes.push({
          type: 'link',
          href: bare.url,
          children: [{ type: 'text', text: bare.text }]
        })
        index = bare.end
        continue
      }
    }
    text += char
    index++
  }
  pushText()
  return nodes
}

const LIST_ITEM = (value: string) => LIST_PATTERN.exec(value)

export function parseArticleMarkdown(markdown: string): ArticleBlock[] {
  // Douyin writes article line breaks as literal HTML `<br/>` tags rather than
  // newlines. Treat every form of `<br>` as a line break so it turns into a
  // paragraph break or a preserved soft break instead of visible tag text.
  const lines = markdown
    .replace(/\r\n?/g, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .split('\n')
  const blocks: ArticleBlock[] = []
  let paragraph: string[] = []
  const flush = () => {
    if (!paragraph.length) return
    const children = parseInline(paragraph.join('\n'))
    const visible = children.filter((node) => node.type !== 'text' || node.text.trim())
    const first = visible[0]
    // A paragraph that is nothing but an image (even one whose URL was wrapped
    // across lines) becomes a block image with its own layout.
    if (visible.length === 1 && first?.type === 'image') blocks.push(first)
    else if (visible.length) blocks.push({ type: 'paragraph', children })
    paragraph = []
  }
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!,
      trimmed = line.trim()
    if (!trimmed) {
      flush()
      continue
    }
    if (FENCE_PATTERN.test(trimmed)) {
      flush()
      const code: string[] = []
      let end = index + 1
      while (end < lines.length && !FENCE_PATTERN.test(lines[end]!.trim())) {
        code.push(lines[end]!)
        end++
      }
      blocks.push({ type: 'code', text: code.join('\n') })
      index = end
      continue
    }
    const heading = HEADING_PATTERN.exec(trimmed)
    if (heading) {
      flush()
      blocks.push({
        type: 'heading',
        level: heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6,
        children: parseInline(heading[2]!)
      })
      continue
    }
    if (RULE_PATTERN.test(line) && trimmed.replace(/[\s*_-]/g, '').length === 0) {
      flush()
      blocks.push({ type: 'rule' })
      continue
    }
    const image = scanImage(trimmed, 0)
    if (image && image.end === trimmed.length && image.src) {
      flush()
      blocks.push({ type: 'image', src: image.src, alt: image.alt })
      continue
    }
    if (/^>\s?/.test(line)) {
      flush()
      const quote: string[] = []
      while (index < lines.length && /^>\s?/.test(lines[index]!)) {
        quote.push(lines[index]!.replace(/^>\s?/, ''))
        index++
      }
      index--
      blocks.push({ type: 'quote', children: parseInline(quote.join('\n')) })
      continue
    }
    const item = LIST_ITEM(line)
    if (item) {
      flush()
      const ordered = /^\d/.test(item[1]!)
      const items: ArticleInline[][] = []
      let next = index
      while (next < lines.length) {
        const entry = LIST_ITEM(lines[next]!)
        if (!entry || /^\d/.test(entry[1]!) !== ordered) break
        items.push(parseInline(entry[2]!))
        next++
      }
      blocks.push({ type: 'list', ordered, items })
      index = next - 1
      continue
    }
    paragraph.push(trimmed)
  }
  flush()
  return blocks
}
