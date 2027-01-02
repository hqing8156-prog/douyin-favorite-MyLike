import { useEffect, useState } from 'react'
import { FolderHeart } from 'lucide-react'
import type { ReactNode } from 'react'
import { mediaUrlExpired } from '../../shared/media-url'

/**
 * Covers are served through the app protocol so they can be cached on disk:
 * remote signed URLs expire, local copies keep the list readable.
 *
 * The Electron shell serves them from `mylike://cover/…`; the Rust (Tauri)
 * shell from `http://mylike.localhost/cover/…`, because WebView2 can only
 * load custom protocols through that origin.
 */
const isAppResource = (value: string): boolean =>
  value.startsWith('mylike://') || value.startsWith('http://mylike.localhost/')
const coverOrigin = (): string =>
  typeof window !== 'undefined' && window.location.protocol === 'mylike:'
    ? 'mylike://'
    : 'http://mylike.localhost/'

export const cachedCoverUrl = (url: string, accountId?: string | null): string => {
  // Local works imported under the Electron shell stored `mylike://local/…`
  // addresses; WebView2 can only load the HTTP origin, so rewrite them there.
  const resolved =
    url.startsWith('mylike://') && coverOrigin() !== 'mylike://'
      ? `${coverOrigin()}${url.slice('mylike://'.length)}`
      : url
  return isAppResource(resolved)
    ? resolved
    : `${coverOrigin()}cover/?url=${encodeURIComponent(url)}${
        accountId ? `&account=${encodeURIComponent(accountId)}` : ''
      }`
}

export function CoverImage({
  url,
  size = 18,
  fallback
}: {
  url: string | null | undefined
  size?: number
  fallback?: ReactNode
}) {
  const cached = url ? cachedCoverUrl(url) : null
  const [src, setSrc] = useState<string | null>(cached)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    setSrc(cached)
    setFailed(false)
  }, [cached])
  if (!url || !src || failed) return fallback === undefined ? <FolderHeart size={size} /> : fallback
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => {
        // A failed cache read falls back to the original address once, so a
        // broken cache directory never hides an otherwise reachable cover.
        // An expired signature is refused by the CDN, so skip that request.
        if (src !== url && !mediaUrlExpired(url)) setSrc(url)
        else setFailed(true)
      }}
    />
  )
}
