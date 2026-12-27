/**
 * Parses Douyin collection (mix) links pasted by the user. Accepted inputs are
 * full collection links, share text that contains a link, v.douyin.com short
 * links (resolved separately by following redirects in the main process),
 * work links whose collection is looked up through the work detail endpoint,
 * and the account's starred-collections page (收藏 → 合集), which lists several
 * collections to pick from rather than pointing at one.
 */
export type MixLink =
  | { kind: 'mix'; mixId: string }
  | { kind: 'favoriteMixes' }
  | { kind: 'work'; workId: string }
  | { kind: 'short'; url: string }
  | { kind: 'invalid'; reason: string }

const URL_PATTERN = /https?:\/\/[^\s"'<>，。！？；：、（）()【】《》]+/gi
/** Pasted address-bar text sometimes omits the scheme; only Douyin hosts qualify. */
const BARE_URL_PATTERN =
  /(?:www\.|v\.)?(?:douyin\.com|iesdouyin\.com)\/[^\s"'<>，。！？；：、（）()【】《》]+/gi
const MIX_ID_PATTERN = /^\d{8,30}$/
const MIX_PATH_PATTERN =
  /(?:^|\/)(?:collection|collections|mix\/detail|share\/mix\/detail|share\/collection)\/(\d{8,30})(?:\/|$)/i
const MIX_QUERY_KEYS = ['mix_id', 'mixId', 'collection_id', 'collectionId']
const WORK_PATH_PATTERN =
  /(?:^|\/)(?:video|note|article|share\/video|share\/note|share\/article)\/(\d{8,30})(?:\/|$)/i
const WORK_QUERY_KEYS = ['modal_id', 'aweme_id', 'item_id']
const SHORT_HOSTS = new Set(['v.douyin.com'])
const MAX_REDIRECTS = 6
const SHORT_LINK_TIMEOUT_MS = 10_000

export function isDouyinHost(host: string): boolean {
  const value = host.toLowerCase()
  return (
    value === 'douyin.com' ||
    value.endsWith('.douyin.com') ||
    value === 'iesdouyin.com' ||
    value.endsWith('.iesdouyin.com')
  )
}

function mixIdFromUrl(url: URL): string | null {
  for (const key of MIX_QUERY_KEYS) {
    const value = url.searchParams.get(key)
    if (value && MIX_ID_PATTERN.test(value)) return value
  }
  const match = MIX_PATH_PATTERN.exec(decodeURIComponentSafe(url.pathname))
  return match ? match[1]! : null
}

function workIdFromUrl(url: URL): string | null {
  for (const key of WORK_QUERY_KEYS) {
    const value = url.searchParams.get(key)
    if (value && MIX_ID_PATTERN.test(value)) return value
  }
  const match = WORK_PATH_PATTERN.exec(decodeURIComponentSafe(url.pathname))
  return match ? match[1]! : null
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * 我的主页 → 收藏 page: the address bar often carries only showTab=favorite_collection
 * (showSubTab is optional), so any favorite tab of the user page counts.
 */
function isFavoriteMixesPage(url: URL): boolean {
  const host = url.hostname.toLowerCase()
  if (host !== 'douyin.com' && host !== 'www.douyin.com') return false
  if (!/^\/user\/(?:self|[A-Za-z0-9_-]{8,200})\/?$/.test(url.pathname)) return false
  return url.searchParams.get('showTab') === 'favorite_collection'
}

function classifyUrl(raw: string): MixLink {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return { kind: 'invalid', reason: '链接格式不正确，请粘贴完整的抖音链接。' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    return { kind: 'invalid', reason: '仅支持 http 或 https 链接。' }
  if (!isDouyinHost(url.hostname))
    return { kind: 'invalid', reason: '仅支持抖音链接，请粘贴抖音合集页链接或分享文本。' }
  const mixId = mixIdFromUrl(url)
  if (mixId) return { kind: 'mix', mixId }
  if (isFavoriteMixesPage(url)) return { kind: 'favoriteMixes' }
  if (SHORT_HOSTS.has(url.hostname.toLowerCase())) return { kind: 'short', url: url.toString() }
  const workId = workIdFromUrl(url)
  if (workId) return { kind: 'work', workId }
  return {
    kind: 'invalid',
    reason: '这个链接不是抖音合集或收藏页，请打开合集页面复制链接，或粘贴“我的主页 → 收藏”页地址栏链接。'
  }
}

/** Extracts and classifies the collection link contained in pasted text. */
export function parseMixLink(text: string): MixLink {
  const matches = text.match(URL_PATTERN) ?? text.match(BARE_URL_PATTERN)?.map((m) => `https://${m}`)
  if (!matches?.length)
    return {
      kind: 'invalid',
      reason: '没有找到链接，请粘贴抖音合集链接、收藏页链接或分享文本。'
    }
  let last: MixLink = { kind: 'invalid', reason: '没有找到抖音合集链接。' }
  for (const candidate of matches) {
    const parsed = classifyUrl(candidate)
    if (parsed.kind !== 'invalid') return parsed
    last = parsed
  }
  return last
}

/**
 * Follows a v.douyin.com short link's redirects (without downloading the final
 * page) and returns the collection id it points to. Only Douyin hosts are
 * followed so a pasted link cannot direct the request elsewhere.
 */
export async function resolveMixShortLink(shortUrl: string, fetcher: typeof fetch = fetch): Promise<MixLink> {
  let current = shortUrl
  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    let response: Response
    try {
      response = await fetcher(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(SHORT_LINK_TIMEOUT_MS),
        headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
      })
    } catch {
      return { kind: 'invalid', reason: '短链接无法访问，请检查网络后重试，或直接粘贴合集页链接。' }
    }
    try {
      void response.body?.cancel().catch(() => {})
    } catch {
      // The body may not be cancellable; redirects carry no stream we need.
    }
    const location = response.headers.get('location')
    if (response.status >= 300 && response.status < 400 && location) {
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        return { kind: 'invalid', reason: '短链接跳转地址无效，请直接粘贴合集页链接。' }
      }
      if (!isDouyinHost(next.hostname))
        return { kind: 'invalid', reason: '短链接跳转到了非抖音页面，已停止解析。' }
      current = next.toString()
      const parsed = classifyUrl(current)
      if (parsed.kind !== 'short') return parsed
      continue
    }
    // Some network stacks follow redirects despite manual mode or omit the
    // location header; a follow request then exposes the final URL instead.
    if (response.url && response.url !== current) {
      const parsed = classifyUrl(response.url)
      if (parsed.kind !== 'short') return parsed
    }
    if (response.status >= 300 && response.status < 400) {
      try {
        const followed = await fetcher(current, {
          redirect: 'follow',
          signal: AbortSignal.timeout(SHORT_LINK_TIMEOUT_MS),
          headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' }
        })
        void followed.body?.cancel().catch(() => {})
        if (followed.url && followed.url !== current) {
          const parsed = classifyUrl(followed.url)
          if (parsed.kind !== 'short') return parsed
        }
      } catch {
        // Fall through to the generic invalid-link message below.
      }
    }
    break
  }
  return {
    kind: 'invalid',
    reason: '短链接没有指向抖音合集，请打开合集页面复制地址栏链接后再试。'
  }
}
