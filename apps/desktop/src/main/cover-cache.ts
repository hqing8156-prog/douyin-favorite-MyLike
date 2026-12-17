import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export const COVER_CACHE_MAX_BYTES = 8_000_000

/** Query parameters that describe the image rather than grant access to it. */
const STABLE_COVER_PARAMS = ['sh', 'sc']

/**
 * Identity of a cover image: CDN host, object path and crop parameters.
 * Signature parameters (x-expires/x-signature/l) are re-issued on every sync,
 * so hashing them would turn each re-signed URL into a separate cache entry.
 */
export function coverCacheKey(url: string): string {
  try {
    const parsed = new URL(url)
    const kept = STABLE_COVER_PARAMS.filter((name) => parsed.searchParams.has(name))
      .map((name) => `${name}=${parsed.searchParams.get(name)}`)
      .join('&')
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${kept ? `?${kept}` : ''}`
  } catch {
    return url
  }
}

/** Extension for a sniffed image content type; unknown types keep the legacy name. */
export function imageExtension(type: string): string {
  switch (type) {
    case 'image/jpeg':
      return '.jpg'
    case 'image/png':
      return '.png'
    case 'image/gif':
      return '.gif'
    case 'image/webp':
      return '.webp'
    case 'image/avif':
      return '.avif'
    case 'image/svg+xml':
      return '.svg'
    default:
      return '.img'
  }
}

/** Every extension a cached cover may have on disk, including the legacy `.img`. */
export const COVER_CACHE_EXTENSIONS = ['.jpg', '.png', '.gif', '.webp', '.avif', '.svg', '.img']

/** Cache files this app wrote: a sha256 hex name plus one of the known image extensions. */
const COVER_CACHE_NAME = /^[a-f0-9]{64}\.(?:jpg|png|gif|webp|avif|svg|img)$/

/** Bytes used by cover cache files, ignoring any unrelated files in a custom directory. */
export async function coverCacheBytes(directory: string): Promise<number> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return 0
  }
  let bytes = 0
  for (const name of names) {
    if (!COVER_CACHE_NAME.test(name)) continue
    try {
      const info = await stat(join(directory, name))
      if (info.isFile()) bytes += info.size
    } catch {
      // A file removed between readdir and stat simply does not count.
    }
  }
  return bytes
}

/**
 * Deletes only cover cache files this app created. Unrelated files in a
 * user-selected directory are never touched. Returns the removed bytes.
 */
export async function clearCoverCacheFiles(directory: string): Promise<number> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return 0
  }
  let bytes = 0
  for (const name of names) {
    if (!COVER_CACHE_NAME.test(name)) continue
    const file = join(directory, name)
    try {
      const info = await stat(file)
      if (!info.isFile()) continue
      await unlink(file)
      bytes += info.size
    } catch {
      // Files locked by a current cover response are retried on the next clear.
    }
  }
  return bytes
}

function stableCoverHash(url: string): string {
  return createHash('sha256').update(coverCacheKey(url)).digest('hex')
}

/** Stable cache name for a remote cover URL, with an extension matching its bytes. */
export function coverCacheName(url: string, bytes: Uint8Array): string {
  return `${stableCoverHash(url)}${imageExtension(imageContentType(bytes))}`
}

/** Candidate cache names for a remote cover URL, for lookups without knowing its type. */
export function coverCacheNames(url: string): string[] {
  const hash = stableCoverHash(url)
  return COVER_CACHE_EXTENSIONS.map((extension) => `${hash}${extension}`)
}

/**
 * Name used before signature-independent keys existed. The protocol handler
 * still reads it so covers cached by older builds stay usable.
 */
export function legacyCoverCacheName(url: string): string {
  return `${createHash('sha256').update(url).digest('hex')}.img`
}

/** A custom directory only counts when it is an absolute path. */
export function coverCacheDir(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim()
  return trimmed && isAbsolute(trimmed) ? trimmed : null
}

/** Effective cache directory for a preference value. */
export function resolveCoverCacheDir(value: string | null | undefined, userData: string): string {
  return coverCacheDir(value) ?? join(userData, 'covers')
}

/**
 * Moves cached covers to a new directory when the preference changes. Files in
 * a user-selected directory other than our image cache are never touched.
 */
export async function migrateCoverCache(source: string, destination: string): Promise<number> {
  if (resolve(source) === resolve(destination)) return 0
  let names: string[]
  try {
    names = await readdir(source)
  } catch {
    return 0
  }
  const covers = names.filter((name) => COVER_CACHE_EXTENSIONS.some((extension) => name.endsWith(extension)))
  if (!covers.length) return 0
  await mkdir(destination, { recursive: true })
  let moved = 0
  for (const name of covers) {
    const from = join(source, name),
      to = join(destination, name)
    try {
      if (existsSync(to)) {
        await unlink(from)
      } else {
        try {
          await rename(from, to)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
          await copyFile(from, to)
          await unlink(from)
        }
      }
      moved++
    } catch (error) {
      console.warn(
        `[cover] migrate ${name} failed: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return moved
}

/**
 * Covers are stored without an extension, so the protocol response derives its
 * content type from magic bytes instead of trusting the remote header.
 */
export function imageContentType(bytes: Uint8Array): string {
  const text = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
  const head = text(0, Math.min(bytes.length, 512)).trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && text(1, 4) === 'PNG') return 'image/png'
  if (bytes.length >= 6 && text(0, 4) === 'GIF8') return 'image/gif'
  if (bytes.length >= 12 && text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 12 && text(4, 8) === 'ftyp' && (text(8, 12) === 'avif' || text(8, 12) === 'avis'))
    return 'image/avif'
  return 'application/octet-stream'
}
