import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COVER_CACHE_EXTENSIONS,
  coverCacheDir,
  coverCacheKey,
  coverCacheName,
  coverCacheNames,
  imageContentType,
  legacyCoverCacheName,
  migrateCoverCache
} from '../../src/main/cover-cache'
import { mediaUrlExpired, coverImageIdentity, keptCoverUrl } from '../../src/shared/media-url'

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0])
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

it('hashes cover URLs into stable, filesystem-safe cache names with a real extension', () => {
  expect(coverCacheName('https://p3.douyinpic.com/a.jpeg', jpeg)).toMatch(/^[a-f0-9]{64}\.jpg$/)
  expect(coverCacheName('https://p3.douyinpic.com/a.jpeg', png)).toMatch(/^[a-f0-9]{64}\.png$/)
  expect(coverCacheName('https://p3.douyinpic.com/a.jpeg', jpeg)).toBe(
    coverCacheName('https://p3.douyinpic.com/a.jpeg', jpeg)
  )
  expect(coverCacheName('https://p3.douyinpic.com/b.jpeg', jpeg)).not.toBe(
    coverCacheName('https://p3.douyinpic.com/a.jpeg', jpeg)
  )
})

it('offers candidate cache names for every supported extension', () => {
  const names = coverCacheNames('https://p3.douyinpic.com/a.jpeg')
  expect(names).toHaveLength(COVER_CACHE_EXTENSIONS.length)
  expect(names.every((name) => /^[a-f0-9]{64}\./.test(name))).toBe(true)
  expect(names.some((name) => name.endsWith('.jpg'))).toBe(true)
  expect(names.some((name) => name.endsWith('.img'))).toBe(true)
})

it('keeps one cache name when a signed URL is re-issued', () => {
  const base = 'https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/a~noop.jpeg'
  const first = `${base}?lk3s=1&x-expires=1794366000&x-signature=abc%3D&from=1&l=20261028`
  const second = `${base}?lk3s=1&x-expires=1796999999&x-signature=xyz%3D&from=1&l=20261119`
  expect(coverCacheName(first, jpeg)).toBe(coverCacheName(second, jpeg))
  // The pre-normalisation name still changes, which is why the protocol
  // handler keeps reading it as a fallback.
  expect(legacyCoverCacheName(first)).not.toBe(legacyCoverCacheName(second))
  expect(coverCacheName(first, jpeg)).not.toBe(
    coverCacheName('https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/b~noop.jpeg', jpeg)
  )
})

it('keeps crop parameters in the cache key', () => {
  const key = coverCacheKey(
    'https://p3-pc-sign.douyinpic.com/a~tplv-dy-cropcenter:1:2.jpeg?sh=1_2&sc=cover&x-signature=x'
  )
  expect(key).toContain('sh=1_2')
  expect(key).toContain('sc=cover')
  expect(key).not.toContain('x-signature')
})

it('detects expired signed media urls', () => {
  expect(mediaUrlExpired('https://x/a.jpeg?x-expires=100', 100_500)).toBe(true)
  expect(mediaUrlExpired('https://x/a.jpeg?x-expires=200', 100_500)).toBe(false)
  expect(mediaUrlExpired('https://x/a.jpeg')).toBe(false)
  expect(mediaUrlExpired('not a url')).toBe(false)
})

it('keeps a valid cover address for the same image and upgrades a different variant', () => {
  const existing =
    'https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/a~noop.jpeg?x-expires=2000&x-signature=old&sh=323_430&sc=cover'
  const reissued =
    'https://p9-pc-sign.douyinpic.com/tos-cn-i-0813/a~noop.jpeg?x-expires=3000&x-signature=new&sh=323_430&sc=cover'
  const detailVariant =
    'https://p3-pc-sign.douyinpic.com/image-cut/b~tplv-dy-resize-origshort.jpeg?x-expires=3000&x-signature=new&sc=cover'
  expect(coverImageIdentity(existing)).toBe(coverImageIdentity(reissued))
  expect(keptCoverUrl(existing, reissued, 1_000_000)).toBe(existing)
  expect(keptCoverUrl(existing, detailVariant, 1_000_000)).toBe(detailVariant)
  expect(keptCoverUrl(existing, reissued, 9_000_000)).toBe(reissued)
  expect(keptCoverUrl(null, reissued, 9_000_000)).toBe(reissued)
  expect(keptCoverUrl('https://p3.douyinpic.com/long-lived.jpeg', detailVariant, 9_000_000)).toBe(
    'https://p3.douyinpic.com/long-lived.jpeg'
  )
})

it('only accepts absolute cache directories', () => {
  expect(coverCacheDir('')).toBeNull()
  expect(coverCacheDir('  ')).toBeNull()
  expect(coverCacheDir('covers')).toBeNull()
  const absolute = process.platform === 'win32' ? 'C:\\covers' : '/tmp/covers'
  expect(coverCacheDir(absolute)).toBe(absolute)
})

it('sniffs common image formats from magic bytes', () => {
  expect(imageContentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
  expect(imageContentType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
  expect(imageContentType(Buffer.from('GIF89a'))).toBe('image/gif')
  expect(imageContentType(Buffer.from('RIFF0000WEBP'))).toBe('image/webp')
  expect(imageContentType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(
    'image/svg+xml'
  )
  expect(imageContentType(Buffer.from('not an image'))).toBe('application/octet-stream')
})

it('migrates cached covers and leaves unrelated files alone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mylike-cover-migrate-'))
  try {
    const source = join(root, 'old'),
      destination = join(root, 'new')
    mkdirSync(source)
    mkdirSync(destination)
    writeFileSync(join(source, 'a.img'), 'a')
    writeFileSync(join(source, 'b.img'), 'b')
    writeFileSync(join(source, 'c.jpg'), 'c')
    writeFileSync(join(source, 'keep.txt'), 'keep')
    writeFileSync(join(destination, 'b.img'), 'existing')

    expect(await migrateCoverCache(source, destination)).toBe(3)
    expect(readdirSync(destination).sort()).toEqual(['a.img', 'b.img', 'c.jpg'])
    expect(readdirSync(source)).toEqual(['keep.txt'])
    expect(await migrateCoverCache(source, source)).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
