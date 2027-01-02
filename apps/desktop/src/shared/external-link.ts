/**
 * Links written as plain text inside a work (article body, caption) are
 * recognised here so the reader can open them in the system browser with
 * Ctrl+Click. Only http(s) targets are kept; `www.` is treated as https.
 */
export type ExternalLinkMatch = {
  /** UTF-16 offsets into the scanned text. */
  start: number
  end: number
  /** The text as written, shown to the reader. */
  text: string
  /** Absolute http(s) address handed to the system browser. */
  url: string
}

// Characters that end a bare URL: whitespace, ASCII quoting/brackets and the
// full-width punctuation Chinese articles write around links.
const STOP = /[\s<>"'`，。；：！？、（）【】《》「」『』〈〉〔〕“”‘’…]/
const SCHEME = /^(?:https?:\/\/|www\.)/i
// A URL cannot start right after a character that belongs to a longer token.
const BOUNDARY = /[A-Za-z0-9_@./-]/
const TRAILING = /[.,;:!?'"”’]/

function trimTrailing(candidate: string): string {
  let end = candidate.length
  while (end > 0) {
    const char = candidate[end - 1]!
    if (TRAILING.test(char)) {
      end--
      continue
    }
    if (char === ')' || char === ']' || char === '}') {
      const open = char === ')' ? '(' : char === ']' ? '[' : '{'
      let balance = 0
      for (let index = 0; index < end; index++) {
        if (candidate[index] === open) balance++
        else if (candidate[index] === char) balance--
      }
      if (balance < 0) {
        end--
        continue
      }
    }
    break
  }
  return candidate.slice(0, end)
}

/**
 * Normalises a bare URL candidate to an absolute http(s) address. Returns null
 * for anything else (other schemes, embedded credentials, missing host, too
 * long). The visible text keeps the candidate without its trailing punctuation.
 */
export function normaliseExternalLink(raw: string): { text: string; url: string } | null {
  const text = trimTrailing(raw.trim())
  if (!text || !SCHEME.test(text)) return null
  const absolute = /^https?:\/\//i.test(text) ? text : `https://${text}`
  try {
    const parsed = new URL(absolute)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname || parsed.username || parsed.password) return null
    if (parsed.href.length > 4096) return null
    return { text, url: parsed.href }
  } catch {
    return null
  }
}

/** Matches a bare URL starting exactly at `index`, if there is one. */
export function matchExternalLinkAt(text: string, index: number): ExternalLinkMatch | null {
  if (index < 0 || index >= text.length) return null
  if (index > 0 && BOUNDARY.test(text[index - 1]!)) return null
  if (!SCHEME.test(text.slice(index, index + 8))) return null
  let end = index
  while (end < text.length && !STOP.test(text[end]!)) end++
  const link = normaliseExternalLink(text.slice(index, end))
  if (!link) return null
  return { start: index, end: index + link.text.length, text: link.text, url: link.url }
}

/** Every bare http(s) / www. link in `text`, in order. */
export function findExternalLinks(text: string): ExternalLinkMatch[] {
  const links: ExternalLinkMatch[] = []
  let index = 0
  while (index < text.length) {
    const code = text.charCodeAt(index)
    const maybeStart = code === 104 || code === 72 || code === 119 || code === 87 // h H w W
    if (maybeStart) {
      const match = matchExternalLinkAt(text, index)
      if (match) {
        links.push(match)
        index = match.end
        continue
      }
    }
    index++
  }
  return links
}
