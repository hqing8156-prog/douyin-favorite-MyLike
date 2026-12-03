/** Douyin CDN hosts the app is willing to load media from. */
const MEDIA_HOSTS = [
  'douyin.com',
  'douyinpic.com',
  'douyincdn.com',
  'douyinstatic.com',
  'douyinvod.com',
  'byteimg.com',
  'ibytedtos.com',
  'bytecdn.cn',
  'bytedance.com',
  'bytedance.net',
  'pstatp.com',
  'snssdk.com',
  'bytegoofy.com'
]

/**
 * Accepts only https URLs on Douyin's CDN hosts, without credentials or an
 * explicit port. Used by the main process before downloading media and by the
 * renderer before falling back to a direct image load, so both sides agree on
 * what is safe to keep in the cache.
 */
export function safeMediaUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 16_384) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
    return MEDIA_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith('.' + host))
      ? url.href
      : null
  } catch {
    return null
  }
}

/**
 * Signed CDN links carry an `x-expires` stamp in seconds. Once it passes, every
 * request is refused, so callers can skip a download that cannot succeed.
 */
export function mediaUrlExpired(value: string, now: number = Date.now()): boolean {
  try {
    const raw = new URL(value).searchParams.get('x-expires')
    if (!raw) return false
    const expires = Number(raw)
    return Number.isFinite(expires) && expires > 0 && expires * 1000 <= now
  } catch {
    return false
  }
}

/** Identity of the image behind a cover link: CDN path plus crop parameters. */
export function coverImageIdentity(value: string): string {
  try {
    const url = new URL(value)
    const kept = ['sh', 'sc']
      .filter((name) => url.searchParams.has(name))
      .map((name) => `${name}=${url.searchParams.get(name)}`)
      .join('&')
    return `${url.pathname}${kept ? `?${kept}` : ''}`
  } catch {
    return value
  }
}

/**
 * Chooses the cover address to keep when a collection response offers a new
 * one. A still-valid address for the same image is kept, because the local
 * cache is keyed by that address; an expired one is replaced; and a different
 * image (a re-cropped or re-sourced variant) replaces the old one so the
 * portrait list cover wins over the frames returned by detail requests.
 */
export function keptCoverUrl(
  existing: string | null | undefined,
  incoming: string | null | undefined,
  now: number = Date.now()
): string | null {
  const current = (existing ?? '').trim()
  const next = (incoming ?? '').trim()
  if (!next) return current || null
  if (!current) return next
  try {
    // A long-lived address never needs re-signing.
    if (!new URL(current).searchParams.has('x-expires')) return current
  } catch {
    return next
  }
  if (mediaUrlExpired(current, now)) return next
  return coverImageIdentity(current) === coverImageIdentity(next) ? current : next
}
