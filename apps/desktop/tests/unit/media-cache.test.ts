import { afterAll, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MediaCache,
  articleImageUrls,
  migrateMediaCache,
  resolveMediaCacheDir
} from '../../src/main/media-cache'
import { appPreferencesSchema } from '../../src/shared/preferences'
import type { Media, Work } from '../../src/shared/contracts'

const roots: string[] = []
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mylike-media-cache-'))
  roots.push(root)
  return root
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

const work = (id: string, mediaType: Work['mediaType']): Work => ({
  id,
  title: `work-${id}`,
  author: 'Author',
  publishedAt: 1_700_000_000,
  coverUrl: null,
  mediaType,
  isLive: false
})

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])

function fakeFetch(routes: Record<string, { bytes: Buffer; type: string }>) {
  return async (remote: string): Promise<Response> => {
    const route = routes[remote]
    if (!route) return new Response('missing', { status: 404 })
    return new Response(new Uint8Array(route.bytes), {
      status: 200,
      headers: { 'content-type': route.type }
    })
  }
}

function setup(
  overrides: Partial<ReturnType<typeof appPreferencesSchema.parse>> = {},
  routes: Record<string, { bytes: Buffer; type: string }> = {},
  cacheImage?: (remote: string, accountId: string | null) => Promise<unknown>
) {
  const userData = tempRoot()
  let preferences = appPreferencesSchema.parse({
    mediaCacheEnabled: true,
    mediaCacheLimitMb: 5120,
    mediaCachePath: '',
    ...overrides
  })
  const cache = new MediaCache({
    userData,
    getPreferences: async () => preferences,
    fetchMedia: fakeFetch(routes),
    cacheImage
  })
  return {
    userData,
    cache,
    setPreferences(patch: Partial<typeof preferences>) {
      preferences = { ...preferences, ...patch }
    }
  }
}

it('resolves the default media cache directory and only accepts absolute custom paths', () => {
  expect(resolveMediaCacheDir('', 'C:\\data')).toBe(join('C:\\data', 'media-cache'))
  expect(resolveMediaCacheDir('relative/path', 'C:\\data')).toBe(join('C:\\data', 'media-cache'))
  expect(resolveMediaCacheDir('D:\\cache', 'C:\\data')).toBe('D:\\cache')
})

it('extracts article image URLs from markdown captions', () => {
  const caption = [
    'text ![alt](https://p3.douyinpic.com/a.jpeg?x-expires=9999999999&x-signature=a) more',
    '![wrapped](https://p3.douyinpic.com/b.jpeg<br/>?x-expires=9999999999',
    '&x-signature=b)',
    '![bad](https://example.com/c.jpeg)'
  ].join('\n')
  expect(articleImageUrls(caption)).toEqual([
    'https://p3.douyinpic.com/a.jpeg?x-expires=9999999999&x-signature=a',
    'https://p3.douyinpic.com/b.jpeg?x-expires=9999999999&x-signature=b'
  ])
})

it('caches a video work, returns local URLs, reports stats and serves Range requests', async () => {
  const videoBytes = Buffer.alloc(100, 7)
  const url = 'https://v.douyinvod.com/v.mp4'
  const { userData, cache } = setup({}, { [url]: { bytes: videoBytes, type: 'video/mp4' } })
  const media: Media = {
    work: work('100', 'video'),
    videos: [url],
    images: [],
    music: null
  }
  try {
    await cache.cacheWork('account', media)
    expect(existsSync(join(userData, 'media-cache', '100', 'video.mp4'))).toBe(true)
    expect(await cache.localUrls(media)).toEqual({ videos: ['mylike://media/100/video.mp4'] })
    expect(await cache.stats()).toMatchObject({ works: 1, videos: 1, galleries: 0, texts: 0 })
    expect((await cache.stats()).bytes).toBeGreaterThanOrEqual(100)

    const partial = await cache.serve(
      new URL('mylike://media/100/video.mp4'),
      new Headers({ range: 'bytes=10-19' })
    )
    expect(partial?.status).toBe(206)
    expect(partial?.headers.get('content-range')).toBe('bytes 10-19/100')
    expect(partial?.headers.get('content-type')).toBe('video/mp4')
    expect((await partial!.arrayBuffer()).byteLength).toBe(10)

    const whole = await cache.serve(new URL('mylike://media/100/video.mp4'), new Headers())
    expect(whole?.status).toBe(200)
    expect(whole?.headers.get('accept-ranges')).toBe('bytes')
    expect((await whole!.arrayBuffer()).byteLength).toBe(100)

    // Files not recorded in the work's metadata and encoded traversal attempts are refused.
    expect(await cache.serve(new URL('mylike://media/100/meta.json'), new Headers())).toBeNull()
    expect(await cache.serve(new URL('mylike://media/100/live-0.mp4'), new Headers())).toBeNull()
    expect(await cache.serve(new URL('mylike://media/100%2F..%2F200/video.mp4'), new Headers())).toBeNull()
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('caches gallery images, live clips and background music', async () => {
  const imageUrl = 'https://p3.douyinpic.com/a.jpeg'
  const liveUrl = 'https://v.douyinvod.com/live.mp4'
  const musicUrl = 'https://sf.douyinstatic.com/m.mp4'
  const liveBytes = Buffer.alloc(20, 3)
  const musicBytes = Buffer.alloc(30, 4)
  const { userData, cache } = setup(
    {},
    {
      [imageUrl]: { bytes: jpeg, type: 'image/jpeg' },
      [liveUrl]: { bytes: liveBytes, type: 'video/mp4' },
      [musicUrl]: { bytes: musicBytes, type: 'audio/mp4' }
    }
  )
  const media: Media = {
    work: work('200', 'gallery'),
    videos: [],
    images: [{ url: imageUrl, liveUrl }],
    music: musicUrl
  }
  try {
    await cache.cacheWork('account', media)
    const local = await cache.localUrls(media)
    expect(local).toEqual({
      images: [{ url: 'mylike://media/200/image-0.jpg', liveUrl: 'mylike://media/200/live-0.mp4' }],
      music: 'mylike://media/200/music.m4a'
    })
    expect(await cache.stats()).toMatchObject({ works: 1, galleries: 1, videos: 0, texts: 0 })
    const audio = await cache.serve(new URL('mylike://media/200/music.m4a'), new Headers())
    expect(audio?.headers.get('content-type')).toBe('audio/mp4')
    expect((await audio!.arrayBuffer()).byteLength).toBe(30)
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('caches text article content and preloads article images into the cover cache', async () => {
  const imageUrl = 'https://p3.douyinpic.com/article.jpeg?x-expires=9999999999&x-signature=a'
  const musicUrl = 'https://sf.douyinstatic.com/m.mp4'
  const images: string[] = []
  const { userData, cache } = setup(
    {},
    {
      [musicUrl]: { bytes: Buffer.alloc(10, 1), type: 'audio/mp4' }
    },
    async (remote, accountId) => {
      images.push(`${accountId}:${remote}`)
    }
  )
  const media: Media = {
    work: work('300', 'text'),
    caption: `hello ![pic](${imageUrl}) world`,
    videos: [],
    images: [],
    music: musicUrl
  }
  try {
    await cache.cacheWork('account', media)
    const article = JSON.parse(
      readFileSync(join(userData, 'media-cache', '300', 'article.json'), 'utf8')
    ) as { caption: string }
    expect(article.caption).toContain('hello')
    expect(images).toEqual([`account:${imageUrl}`])
    expect(await cache.localUrls(media)).toEqual({ music: 'mylike://media/300/music.m4a' })
    expect(await cache.stats()).toMatchObject({ works: 1, texts: 1, videos: 0, galleries: 0 })
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('skips caching when the switch is off and skips expired media URLs', async () => {
  const expired = 'https://v.douyinvod.com/old.mp4?x-expires=1&x-signature=a'
  const { userData, cache } = setup(
    { mediaCacheEnabled: false },
    { [expired]: { bytes: Buffer.alloc(10, 1), type: 'video/mp4' } }
  )
  const media: Media = { work: work('400', 'video'), videos: [expired], images: [], music: null }
  try {
    await cache.cacheWork('account', media)
    expect(await cache.stats()).toMatchObject({ works: 0, bytes: 0 })
    expect(await cache.localUrls(media)).toBeNull()

    const enabled = setup({}, { [expired]: { bytes: Buffer.alloc(10, 1), type: 'video/mp4' } })
    await enabled.cache.cacheWork('account', media)
    expect(await enabled.cache.stats()).toMatchObject({ works: 0 })
    rmSync(enabled.userData, { recursive: true, force: true })
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('evicts the least recently played works when the cache exceeds the limit', async () => {
  const routes: Record<string, { bytes: Buffer; type: string }> = {}
  const medias: Media[] = []
  for (const id of ['1', '2', '3']) {
    const url = `https://v.douyinvod.com/${id}.mp4`
    routes[url] = { bytes: Buffer.alloc(200, Number(id)), type: 'video/mp4' }
    medias.push({ work: work(id, 'video'), videos: [url], images: [], music: null })
  }
  const { userData, cache, setPreferences } = setup({}, routes)
  try {
    for (const media of medias) await cache.cacheWork('account', media)
    const root = join(userData, 'media-cache')
    // Make work 1 the oldest and work 3 the newest.
    for (const [id, at] of [
      ['1', 1],
      ['2', 2],
      ['3', 3]
    ] as const) {
      const metaPath = join(root, id, 'meta.json')
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      meta.lastAccessAt = at
      writeFileSync(metaPath, JSON.stringify(meta))
    }
    const sizes = (id: string) =>
      readdirSync(join(root, id)).reduce((sum, name) => sum + statSync(join(root, id, name)).size, 0)
    const size1 = sizes('1')
    const total = (await cache.stats()).bytes
    // Fits once the oldest work is evicted, but not before.
    setPreferences({ mediaCacheLimitMb: (total - size1 + 10) / (1024 * 1024) })
    await cache.enforceLimit({
      ...appPreferencesSchema.parse({ mediaCacheEnabled: true }),
      mediaCacheLimitMb: (total - size1 + 10) / (1024 * 1024)
    })
    expect(existsSync(join(root, '1'))).toBe(false)
    expect(existsSync(join(root, '2'))).toBe(true)
    expect(existsSync(join(root, '3'))).toBe(true)
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('keeps only the retained current and next works on disk', async () => {
  const routes: Record<string, { bytes: Buffer; type: string }> = {}
  const medias: Media[] = []
  for (const id of ['1', '2', '3', '4']) {
    const url = `https://v.douyinvod.com/${id}.mp4`
    routes[url] = { bytes: Buffer.alloc(20, Number(id)), type: 'video/mp4' }
    medias.push({ work: work(id, 'video'), videos: [url], images: [], music: null })
  }
  const { userData, cache } = setup({}, routes)
  const root = join(userData, 'media-cache')
  try {
    // Watching 1 caches 1 and prefetches 2.
    cache.retainWorks(['1', '2'])
    await cache.cacheWork('account', medias[0]!)
    await cache.cacheWork('account', medias[1]!)
    expect(existsSync(join(root, '1'))).toBe(true)
    expect(existsSync(join(root, '2'))).toBe(true)

    // Watching 2 prefetches 3 and drops 1's cache.
    cache.retainWorks(['2', '3'])
    await cache.cacheWork('account', medias[2]!)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(existsSync(join(root, '1'))).toBe(false)
    expect(existsSync(join(root, '2'))).toBe(true)
    expect(existsSync(join(root, '3'))).toBe(true)

    // Watching 3 prefetches 4 and drops 2's cache.
    cache.retainWorks(['3', '4'])
    await cache.cacheWork('account', medias[3]!)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(existsSync(join(root, '2'))).toBe(false)
    expect(existsSync(join(root, '3'))).toBe(true)
    expect(existsSync(join(root, '4'))).toBe(true)
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('migrates cached works to a new directory and clears only cache directories', async () => {
  const url = 'https://v.douyinvod.com/v.mp4'
  const { userData, cache, setPreferences } = setup(
    {},
    { [url]: { bytes: Buffer.alloc(50, 1), type: 'video/mp4' } }
  )
  const media: Media = { work: work('500', 'video'), videos: [url], images: [], music: null }
  try {
    await cache.cacheWork('account', media)
    const source = join(userData, 'media-cache')
    const destination = join(tempRoot(), 'custom-cache')
    writeFileSync(join(source, 'unrelated.txt'), 'keep')
    expect(await migrateMediaCache(source, destination)).toBe(1)
    expect(existsSync(join(destination, '500', 'video.mp4'))).toBe(true)
    expect(existsSync(join(source, 'unrelated.txt'))).toBe(true)
    expect(existsSync(join(source, '500'))).toBe(false)

    setPreferences({ mediaCachePath: destination })
    mkdirSync(join(destination, 'not-a-cache'), { recursive: true })
    writeFileSync(join(destination, 'not-a-cache', 'file.txt'), 'keep')
    await cache.clear()
    expect(existsSync(join(destination, '500'))).toBe(false)
    expect(existsSync(join(destination, 'not-a-cache', 'file.txt'))).toBe(true)
    expect(await cache.stats()).toMatchObject({ works: 0, bytes: 0 })
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})
