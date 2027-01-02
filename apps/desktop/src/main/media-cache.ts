import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Media, MediaLocal, MediaCacheInfo } from '../shared/contracts'
import type { AppPreferences } from '../shared/preferences'
import { mediaUrlExpired, safeMediaUrl } from '../shared/media-url'
import { imageContentType, imageExtension } from './cover-cache'

const WORK_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Only files this module knows how to write may be served back. */
const CACHE_FILE_NAME =
  /^(?:video\.mp4|article\.json|music\.(?:m4a|mp3|ogg|webm|wav)|image-\d+\.(?:jpg|png|gif|webp|avif)|live-\d+\.mp4)$/
const MAX_IMAGE_BYTES = 8_000_000
const MAX_QUEUE_LENGTH = 32

export function mediaCacheDir(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim()
  return trimmed && isAbsolute(trimmed) ? trimmed : null
}

/** Effective media cache directory for a preference value. */
export function resolveMediaCacheDir(value: string | null | undefined, userData: string): string {
  return mediaCacheDir(value) ?? join(userData, 'media-cache')
}

interface CachedImage {
  url: string | null
  liveUrl: string | null
}

interface MediaCacheMeta {
  workId: string
  mediaType: 'video' | 'gallery' | 'text'
  cachedAt: number
  lastAccessAt: number
  video: string | null
  images: (CachedImage | null)[] | null
  music: string | null
  hasArticle: boolean
  contentTypes: Record<string, string>
}

export type MediaCacheOptions = {
  userData: string
  getPreferences: () => Promise<AppPreferences>
  /** Fetches a Douyin CDN URL with the account session and referer retries. */
  fetchMedia: (remote: string, accountId: string | null) => Promise<Response>
  /** Stores an image in the cover cache so text works open without network. */
  cacheImage?: (remote: string, accountId: string | null) => Promise<unknown>
  now?: () => number
}

type CacheTask = {
  key: string
  accountId: string
  media: Media
  resolve: () => void
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Reads the same image URLs the article reader renders out of a markdown caption. */
export function articleImageUrls(caption: string): string[] {
  const urls: string[] = []
  const pattern = /!\[[^\]]*\]\(([^)]*)\)/g
  for (const match of caption.matchAll(pattern)) {
    const cleaned = (match[1] ?? '')
      .replace(/<br\s*\/?>/gi, '')
      .replace(/\r\n?/g, '\n')
      .replace(/\s+(?=&)/g, '')
      .replace(/\s+(?=[A-Za-z][\w-]*=)/g, '&')
      .replace(/\s+/g, '')
      .replace(/^<|>$/g, '')
      .replace(/\s+"[^"]*"\s*$/, '')
    const safe = safeMediaUrl(cleaned)
    if (safe) urls.push(safe)
  }
  return [...new Set(urls)]
}

function extensionContentType(name: string): string {
  if (name.endsWith('.json')) return 'application/json'
  if (name.endsWith('.mp4') || name.endsWith('.m4a'))
    return name.startsWith('music') ? 'audio/mp4' : 'video/mp4'
  if (name.endsWith('.mp3')) return 'audio/mpeg'
  if (name.endsWith('.ogg')) return 'audio/ogg'
  if (name.endsWith('.webm')) return 'audio/webm'
  if (name.endsWith('.wav')) return 'audio/wav'
  if (name.endsWith('.png')) return 'image/png'
  if (name.endsWith('.gif')) return 'image/gif'
  if (name.endsWith('.webp')) return 'image/webp'
  if (name.endsWith('.avif')) return 'image/avif'
  return 'image/jpeg'
}

async function replaceFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') throw error
    await rm(to, { force: true })
    await rename(from, to)
  }
}

async function directoryBytes(directory: string): Promise<number> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  let bytes = 0
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) bytes += await directoryBytes(path)
    else if (entry.isFile()) {
      try {
        bytes += (await stat(path)).size
      } catch {
        // A file removed while counting simply does not count.
      }
    }
  }
  return bytes
}

async function readMeta(directory: string): Promise<MediaCacheMeta | null> {
  try {
    const value = JSON.parse(await readFile(join(directory, 'meta.json'), 'utf8')) as Partial<MediaCacheMeta>
    if (!value || typeof value !== 'object' || typeof value.workId !== 'string') return null
    if (value.mediaType !== 'video' && value.mediaType !== 'gallery' && value.mediaType !== 'text')
      return null
    return {
      workId: value.workId,
      mediaType: value.mediaType,
      cachedAt: typeof value.cachedAt === 'number' ? value.cachedAt : 0,
      lastAccessAt: typeof value.lastAccessAt === 'number' ? value.lastAccessAt : 0,
      video: typeof value.video === 'string' ? value.video : null,
      images: Array.isArray(value.images)
        ? value.images.map((entry) =>
            entry && typeof entry === 'object'
              ? {
                  url: typeof entry.url === 'string' ? entry.url : null,
                  liveUrl: typeof entry.liveUrl === 'string' ? entry.liveUrl : null
                }
              : null
          )
        : null,
      music: typeof value.music === 'string' ? value.music : null,
      hasArticle: value.hasArticle === true,
      contentTypes:
        value.contentTypes && typeof value.contentTypes === 'object'
          ? Object.fromEntries(
              Object.entries(value.contentTypes).filter(
                (item): item is [string, string] => typeof item[1] === 'string'
              )
            )
          : {}
    }
  } catch {
    return null
  }
}

async function writeMeta(directory: string, meta: MediaCacheMeta): Promise<void> {
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.meta-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(meta), 'utf8')
    await replaceFile(temporary, join(directory, 'meta.json'))
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function metaReferences(meta: MediaCacheMeta, fileName: string): boolean {
  if (meta.video === fileName) return true
  if (meta.music === fileName) return true
  if (meta.hasArticle && fileName === 'article.json') return true
  for (const image of meta.images ?? []) {
    if (!image) continue
    if (image.url === fileName || image.liveUrl === fileName) return true
  }
  return false
}

/**
 * Moves cached works to a new media cache directory when the preference
 * changes. Only directories this app created (carrying a matching meta.json)
 * are touched; unrelated files in either directory are left alone.
 */
export async function migrateMediaCache(source: string, destination: string): Promise<number> {
  if (resolve(source) === resolve(destination)) return 0
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(source, { withFileTypes: true })
  } catch {
    return 0
  }
  await mkdir(destination, { recursive: true })
  let moved = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !WORK_ID.test(entry.name)) continue
    const from = join(source, entry.name),
      to = join(destination, entry.name)
    const meta = await readMeta(from)
    if (!meta || meta.workId !== entry.name) continue
    try {
      if (existsSync(to)) {
        await rm(from, { recursive: true, force: true })
      } else {
        try {
          await rename(from, to)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
          await cp(from, to, { recursive: true })
          await rm(from, { recursive: true, force: true })
        }
      }
      moved++
    } catch (error) {
      console.warn(`[media-cache] migrate ${entry.name} failed: ${message(error)}`)
    }
  }
  return moved
}

/**
 * Keeps the current (and next) work's media on disk so switching works can
 * read from local files. Writes are serialized, the least recently played works
 * are evicted when the configured size limit is exceeded, and every file is
 * served back through the mylike://media protocol with Range support.
 */
export class MediaCache {
  private readonly queue: CacheTask[] = []
  private readonly tasks = new Map<string, Promise<void>>()
  private readonly metaLocks = new Map<string, Promise<unknown>>()
  private running = false
  private generation = 0
  private rootOverride: string | null = null
  /** Works playback still needs (current + next); others are pruned. */
  private retained: string[] | null = null
  private pruneChain: Promise<void> = Promise.resolve()
  private readonly now: () => number

  constructor(private readonly options: MediaCacheOptions) {
    this.now = options.now ?? Date.now
  }

  /** Caches the resolved root so media requests do not hit the database each time. */
  updatePreferences(preferences: AppPreferences): void {
    this.rootOverride = resolveMediaCacheDir(preferences.mediaCachePath, this.options.userData)
  }

  /**
   * Restricts the cache to the queue's current and next works. Older works are
   * deleted so the cache never grows past what playback still needs.
   */
  retainWorks(workIds: string[]): void {
    this.retained = [...new Set(workIds)]
    this.pruneChain = this.pruneChain
      .then(() => this.pruneUnretained())
      .catch((error) => console.warn(`[media-cache] prune: ${message(error)}`))
  }

  /** Deletes cached works outside the retained set. */
  private async pruneUnretained(): Promise<void> {
    const keep = this.retained
    if (!keep) return
    const preferences = await this.options.getPreferences()
    if (!preferences.mediaCacheEnabled) return
    for (const entry of await this.scan(this.root(preferences))) {
      if (keep.includes(entry.workId)) continue
      try {
        await rm(entry.directory, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[media-cache] prune ${entry.workId} failed: ${message(error)}`)
      }
    }
  }

  private async currentRoot(): Promise<string> {
    if (this.rootOverride) return this.rootOverride
    return resolveMediaCacheDir((await this.options.getPreferences()).mediaCachePath, this.options.userData)
  }

  private root(preferences: AppPreferences): string {
    return resolveMediaCacheDir(preferences.mediaCachePath, this.options.userData)
  }

  private async withMetaLock<T>(workId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.metaLocks.get(workId) ?? Promise.resolve()
    const run = previous.then(action, action)
    const tracked = run.then(
      () => undefined,
      () => undefined
    )
    this.metaLocks.set(workId, tracked)
    try {
      return await run
    } finally {
      if (this.metaLocks.get(workId) === tracked) this.metaLocks.delete(workId)
    }
  }

  /**
   * Queues a work for background caching. Resolves once the work is handled;
   * failures are logged and never affect playback.
   */
  cacheWork(accountId: string, media: Media): Promise<void> {
    const workId = media.work.id
    if (!WORK_ID.test(workId)) return Promise.resolve()
    const key = `${accountId}:${workId}`
    const existing = this.tasks.get(key)
    if (existing) return existing
    const task = new Promise<void>((resolveTask) => {
      if (this.queue.length >= MAX_QUEUE_LENGTH) {
        const dropped = this.queue.shift()
        if (dropped) {
          this.tasks.delete(dropped.key)
          dropped.resolve()
        }
      }
      this.queue.push({ key, accountId, media, resolve: resolveTask })
      void this.drain()
    })
    this.tasks.set(key, task)
    void task.finally(() => {
      if (this.tasks.get(key) === task) this.tasks.delete(key)
    })
    return task
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length) {
        const task = this.queue.shift()!
        try {
          const preferences = await this.options.getPreferences()
          if (preferences.mediaCacheEnabled && !this.taskStale(task)) {
            await this.store(task.accountId, task.media, preferences)
            await this.enforceLimit(preferences)
            await this.pruneUnretained()
          }
        } catch (error) {
          console.warn(`[media-cache] ${task.media.work.id}: ${message(error)}`)
        } finally {
          task.resolve()
        }
      }
    } finally {
      this.running = false
    }
  }

  private staleGeneration(generation: number): boolean {
    return generation !== this.generation
  }

  private taskStale(task: CacheTask): boolean {
    return this.tasks.get(task.key) === undefined
  }

  private async store(accountId: string, media: Media, preferences: AppPreferences): Promise<void> {
    const generation = this.generation
    try {
      await this.storeFiles(accountId, media, preferences, generation)
    } finally {
      if (this.generation !== generation)
        await rm(join(this.root(preferences), media.work.id), { recursive: true, force: true }).catch(
          () => {}
        )
    }
  }

  private async storeFiles(
    accountId: string,
    media: Media,
    preferences: AppPreferences,
    generation: number
  ): Promise<void> {
    const workId = media.work.id
    const root = this.root(preferences)
    const directory = join(root, workId)
    const stale = () => this.staleGeneration(generation)
    await mkdir(directory, { recursive: true })

    let meta = await this.withMetaLock(workId, async () => {
      const existing = await readMeta(directory)
      if (existing && existing.workId === workId && existing.mediaType === media.work.mediaType)
        return existing
      if (existing) await rm(directory, { recursive: true, force: true })
      await mkdir(directory, { recursive: true })
      const initial: MediaCacheMeta = {
        workId,
        mediaType: media.work.mediaType,
        cachedAt: this.now(),
        lastAccessAt: this.now(),
        video: null,
        images: media.work.mediaType === 'gallery' ? media.images.map(() => null) : null,
        music: null,
        hasArticle: false,
        contentTypes: {}
      }
      await writeMeta(directory, initial)
      return initial
    })
    if (stale()) return

    const has = (name: string | null | undefined): name is string =>
      !!name && CACHE_FILE_NAME.test(name) && existsSync(join(directory, name))

    const setContentType = (name: string, type: string) => {
      meta.contentTypes[name] = type || extensionContentType(name)
    }

    const recordState = async (patch: Partial<MediaCacheMeta>): Promise<void> => {
      if (stale()) {
        await rm(directory, { recursive: true, force: true }).catch(() => {})
        return
      }
      meta = await this.withMetaLock(workId, async () => {
        if (stale()) return meta
        const latest = (await readMeta(directory)) ?? meta
        const merged: MediaCacheMeta = {
          ...latest,
          ...patch,
          contentTypes: { ...latest.contentTypes, ...meta.contentTypes }
        }
        await writeMeta(directory, merged)
        return merged
      })
    }

    const downloadStream = async (
      url: string,
      fileName: string,
      accept: (type: string) => boolean
    ): Promise<string | null> => {
      if (stale()) return null
      const remote = safeMediaUrl(url)
      if (!remote || mediaUrlExpired(remote)) return null
      try {
        const response = await this.options.fetchMedia(remote, accountId)
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          return null
        }
        const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
        if (type && !accept(type)) {
          await response.body?.cancel().catch(() => {})
          return null
        }
        if (!response.body) return null
        const target = join(directory, fileName)
        const temporary = `${target}.${randomUUID()}.part`
        try {
          await pipeline(
            Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream),
            createWriteStream(temporary)
          )
          if ((await stat(temporary)).size === 0) throw new Error('empty media file')
          await replaceFile(temporary, target)
          return type || extensionContentType(fileName)
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {})
          throw error
        }
      } catch (error) {
        console.warn(`[media-cache] ${workId} ${fileName}: ${message(error)}`)
        return null
      }
    }

    const downloadImage = async (
      url: string,
      base: string
    ): Promise<{ name: string; type: string } | null> => {
      if (stale()) return null
      const remote = safeMediaUrl(url)
      if (!remote || mediaUrlExpired(remote)) return null
      try {
        const response = await this.options.fetchMedia(remote, accountId)
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          return null
        }
        const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
        if (type && !type.startsWith('image/')) {
          await response.body?.cancel().catch(() => {})
          return null
        }
        const buffer = Buffer.from(await response.arrayBuffer())
        if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return null
        const detected = imageContentType(buffer)
        if (!detected.startsWith('image/')) return null
        const name = `${base}${imageExtension(detected)}`
        const target = join(directory, name)
        const temporary = `${target}.${randomUUID()}.part`
        try {
          await writeFile(temporary, buffer)
          await replaceFile(temporary, target)
          return { name, type: detected }
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {})
          throw error
        }
      } catch (error) {
        console.warn(`[media-cache] ${workId} ${base}: ${message(error)}`)
        return null
      }
    }

    if (media.work.mediaType === 'video') {
      if (!has(meta.video)) {
        for (const url of media.videos) {
          const type = await downloadStream(
            url,
            'video.mp4',
            (value) => value.startsWith('video/') || value === 'application/octet-stream'
          )
          if (type) {
            setContentType('video.mp4', type)
            await recordState({ video: 'video.mp4' })
            break
          }
          if (stale()) return
        }
      }
    } else {
      if (stale()) return
      if (media.work.mediaType === 'gallery') {
        const images: (CachedImage | null)[] = media.images.map((_, index) => {
          const cached = meta.images?.[index] ?? null
          return cached && (has(cached.url) || has(cached.liveUrl)) ? cached : null
        })
        // Rebuild from the fresh media list so removed slides do not leave stale entries.
        for (let index = 0; index < media.images.length; index++) {
          if (stale()) return
          const source = media.images[index]!
          let entry = images[index]
          if (!has(entry?.url)) {
            const image = await downloadImage(source.url, `image-${index}`)
            if (image) {
              setContentType(image.name, image.type)
              entry = { ...(entry ?? { url: null, liveUrl: null }), url: image.name }
            }
          }
          if (source.liveUrl && !has(entry?.liveUrl)) {
            const type = await downloadStream(
              source.liveUrl,
              `live-${index}.mp4`,
              (value) => value.startsWith('video/') || value === 'application/octet-stream'
            )
            if (type) {
              setContentType(`live-${index}.mp4`, type)
              entry = { ...(entry ?? { url: null, liveUrl: null }), liveUrl: `live-${index}.mp4` }
            }
          }
          images[index] = entry && (entry.url || entry.liveUrl) ? entry : null
        }
        await recordState({ images })
      } else {
        const articlePath = join(directory, 'article.json')
        if (!meta.hasArticle || !existsSync(articlePath)) {
          await writeFile(
            articlePath,
            JSON.stringify({
              title: media.work.title,
              author: media.work.author,
              caption: media.caption ?? ''
            }),
            'utf8'
          )
          setContentType('article.json', 'application/json')
          await recordState({ hasArticle: true })
          // Preload article images into the cover cache once, when the work is first cached.
          if (this.options.cacheImage && !stale()) {
            for (const url of articleImageUrls(media.caption ?? '')) {
              if (stale()) return
              try {
                await this.options.cacheImage(url, accountId)
              } catch {
                // A single missing article image never fails the whole work cache.
              }
            }
          }
        }
      }

      if (media.music && !has(meta.music)) {
        if (stale()) return
        const existingMusic = meta.music && has(meta.music) ? meta.music : null
        if (!existingMusic) {
          const fileName = 'music.m4a'
          const type = await downloadStream(
            media.music,
            fileName,
            (value) =>
              value.startsWith('audio/') || value.startsWith('video/') || value === 'application/octet-stream'
          )
          if (type) {
            setContentType(fileName, type)
            await recordState({ music: fileName })
          }
        }
      }
    }

    if (stale()) return
    const hasAnyFile =
      meta.video !== null || meta.music !== null || meta.hasArticle || (meta.images ?? []).some(Boolean)
    if (!hasAnyFile) {
      // Nothing could be cached (expired or refused URLs): do not keep an empty work.
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      return
    }
    await recordState({ lastAccessAt: this.now() })
  }

  /**
   * The stored body of a text work cached earlier, when its picture links are
   * still valid. Lets a text work open at once on later visits, without
   * waiting for the platform detail request that would return the same text.
   */
  async cachedArticle(workId: string): Promise<{ caption: string } | null> {
    if (!WORK_ID.test(workId)) return null
    const root = await this.currentRoot()
    const directory = join(root, workId)
    const meta = await readMeta(directory)
    if (!meta || meta.workId !== workId || meta.mediaType !== 'text' || !meta.hasArticle) return null
    try {
      const raw = JSON.parse(await readFile(join(directory, 'article.json'), 'utf8')) as { caption?: unknown }
      const caption = typeof raw.caption === 'string' ? raw.caption : ''
      if (!caption.trim()) return null
      if (articleImageUrls(caption).some((url) => mediaUrlExpired(url))) return null
      return { caption }
    } catch {
      return null
    }
  }

  /**
   * Returns local mylike://media addresses for the files of a cached work.
   * Refreshes the work's last-access time so size eviction keeps recently
   * played works.
   */
  async localUrls(media: Media): Promise<MediaLocal | null> {
    const workId = media.work.id
    if (!WORK_ID.test(workId)) return null
    const root = await this.currentRoot()
    const directory = join(root, workId)
    const meta = await readMeta(directory)
    if (!meta || meta.workId !== workId) return null
    const has = (name: string | null | undefined): name is string =>
      !!name && CACHE_FILE_NAME.test(name) && existsSync(join(directory, name))
    const localUrl = (name: string) => `mylike://media/${workId}/${name}`

    const local: MediaLocal = {}
    if (meta.video && meta.mediaType === 'video' && has(meta.video) && media.videos.length > 0)
      local.videos = [localUrl(meta.video)]
    if (meta.images && meta.mediaType === 'gallery' && meta.images.length === media.images.length) {
      const images = meta.images.map((entry) => {
        if (!entry) return null
        const url = entry.url && has(entry.url) ? localUrl(entry.url) : null
        const liveUrl = entry.liveUrl && has(entry.liveUrl) ? localUrl(entry.liveUrl) : null
        return url || liveUrl ? { url, liveUrl } : null
      })
      if (images.some(Boolean)) local.images = images
    }
    if (meta.music && has(meta.music)) local.music = localUrl(meta.music)
    if (!local.videos && !local.images && !local.music) return null

    await this.withMetaLock(workId, async () => {
      const latest = await readMeta(directory)
      if (latest && latest.workId === workId) {
        latest.lastAccessAt = this.now()
        await writeMeta(directory, latest).catch(() => {})
      }
    })
    return local
  }

  /** Serves a cached file to the mylike://media protocol handler with Range support. */
  async serve(url: URL, headers: Headers): Promise<Response | null> {
    if (url.hostname !== 'media') return null
    const parts = url.pathname
      .split('/')
      .filter(Boolean)
      .map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return ''
        }
      })
    if (parts.length !== 2) return null
    const [workId, fileName] = parts as [string, string]
    if (!WORK_ID.test(workId) || !CACHE_FILE_NAME.test(fileName)) return null
    const root = await this.currentRoot()
    const directory = join(root, workId)
    const meta = await readMeta(directory)
    if (!meta || meta.workId !== workId || !metaReferences(meta, fileName)) return null
    const file = resolve(directory, fileName)
    if (!file.startsWith(resolve(directory) + (process.platform === 'win32' ? '\\' : '/'))) return null
    const contentType = meta.contentTypes[fileName] ?? extensionContentType(fileName)
    return serveFileRange(file, contentType, headers)
  }

  private async scan(root: string): Promise<
    {
      workId: string
      directory: string
      bytes: number
      lastAccessAt: number
      mediaType: MediaCacheMeta['mediaType']
    }[]
  > {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      return []
    }
    const result: {
      workId: string
      directory: string
      bytes: number
      lastAccessAt: number
      mediaType: MediaCacheMeta['mediaType']
    }[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !WORK_ID.test(entry.name)) continue
      const directory = join(root, entry.name)
      const meta = await readMeta(directory)
      if (!meta || meta.workId !== entry.name) continue
      result.push({
        workId: entry.name,
        directory,
        bytes: await directoryBytes(directory),
        lastAccessAt: meta.lastAccessAt || meta.cachedAt || 0,
        mediaType: meta.mediaType
      })
    }
    return result
  }

  async stats(): Promise<Omit<MediaCacheInfo, 'folder' | 'limitBytes'>> {
    const root = await this.currentRoot()
    const entries = await this.scan(root)
    const result = { bytes: 0, works: entries.length, videos: 0, galleries: 0, texts: 0 }
    for (const entry of entries) {
      result.bytes += entry.bytes
      if (entry.mediaType === 'video') result.videos++
      else if (entry.mediaType === 'gallery') result.galleries++
      else result.texts++
    }
    return result
  }

  /** Evicts the least recently played works until the cache fits the size limit. */
  async enforceLimit(preferences: AppPreferences): Promise<void> {
    const root = this.root(preferences)
    const limitBytes = preferences.mediaCacheLimitMb * 1024 * 1024
    const entries = await this.scan(root)
    let total = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    if (total <= limitBytes) return
    entries.sort((a, b) => a.lastAccessAt - b.lastAccessAt)
    for (const entry of entries) {
      if (total <= limitBytes) break
      try {
        await rm(entry.directory, { recursive: true, force: true })
        total -= entry.bytes
      } catch (error) {
        console.warn(`[media-cache] evict ${entry.workId} failed: ${message(error)}`)
      }
    }
  }

  /** Re-applies the limit after the user changes it in the settings panel. */
  async trim(preferences: AppPreferences): Promise<void> {
    this.updatePreferences(preferences)
    await this.enforceLimit(preferences)
  }

  /** Deletes every cached work. Unrelated files in a custom directory stay untouched. */
  async clear(): Promise<void> {
    this.generation++
    while (this.queue.length) {
      const task = this.queue.shift()!
      this.tasks.delete(task.key)
      task.resolve()
    }
    const root = await this.currentRoot()
    const entries = await this.scan(root)
    for (const entry of entries) {
      try {
        await rm(entry.directory, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[media-cache] clear ${entry.workId} failed: ${message(error)}`)
      }
    }
  }
}

/**
 * Serves a local file with HTTP Range support, shared by the cached-media
 * protocol and the local-media protocol. Returns null when the file is missing.
 */
export async function serveFileRange(
  file: string,
  contentType: string,
  headers: Headers
): Promise<Response | null> {
  let info: import('node:fs').Stats
  try {
    info = await stat(file)
  } catch {
    return null
  }
  if (!info.isFile()) return null
  const size = info.size
  const baseHeaders: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=31536000, immutable'
  }
  const range = headers.get('range')
  const parsed = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null
  if (parsed) {
    const startRaw = parsed[1]!,
      endRaw = parsed[2]!
    if (!startRaw && !endRaw)
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` }
      })
    let start: number, end: number
    if (!startRaw) {
      const suffix = Number(endRaw)
      if (!Number.isFinite(suffix) || suffix <= 0)
        return new Response(null, {
          status: 416,
          headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` }
        })
      start = Math.max(0, size - suffix)
      end = size - 1
    } else {
      start = Number(startRaw)
      end = endRaw ? Math.min(size - 1, Number(endRaw)) : size - 1
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size)
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` }
      })
    const length = end - start + 1
    const stream = Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Content-Length': String(length)
      }
    })
  }
  if (size === 0) return new Response(new Uint8Array(0), { status: 200, headers: baseHeaders })
  const stream = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream
  return new Response(stream, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(size) }
  })
}
