import { expect, it, vi } from 'vitest'
import { rmSync } from 'node:fs'

const logDir = vi.hoisted(
  () => `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/mylike-precache-test-logs`
)

vi.mock('electron', () => ({
  app: { getPath: () => logDir, getAppMetrics: () => [] },
  shell: { openExternal: vi.fn() },
  clipboard: { writeText: vi.fn() }
}))
import { Application } from '../../src/main/application'
import type { Work } from '../../src/shared/contracts'
import type { Database } from '../../src/main/storage/client'
import type { DouyinEngine } from '../../src/main/douyin/engine'

const work = (id: string, coverUrl: string): Work => ({
  id,
  title: id,
  author: 'A',
  publishedAt: 1_700_000_000,
  coverUrl,
  mediaType: 'gallery',
  isLive: false
})

it('pre-caches soon-expiring signed covers and skips cached, expired and failed ones', async () => {
  const now = Math.floor(Date.now() / 1000)
  const soon = now + 7 * 24 * 60 * 60
  const covers = [
    work('1', `https://p3-pc-sign.douyinpic.com/1.jpeg?x-expires=${soon}&x-signature=a`),
    work('2', `https://p3-pc-sign.douyinpic.com/2.jpeg?x-expires=${now - 10}&x-signature=b`),
    work('3', `https://p3-pc-sign.douyinpic.com/3.jpeg?x-expires=${soon}&x-signature=c`),
    work('4', `https://p3-pc-sign.douyinpic.com/4.jpeg?x-expires=${soon}&x-signature=d`)
  ]
  const cached = new Set<string>([covers[2]!.coverUrl!])
  const cacheCover = vi.fn(async (remote: string) => {
    if (remote === covers[3]!.coverUrl) throw new Error('HTTP 403')
    cached.add(remote)
  })
  const cachedCover = vi.fn(async (remote: string) => cached.has(remote))
  const call = vi.fn(async (method: string) => {
    if (method === 'expiringCoverWorks') return covers
    if (method === 'setting') return 'a'
    return null
  })
  const engine = {
    setObserver: vi.fn(),
    setAttentionHandler: vi.fn(),
    snapshot: vi.fn(() => ({ status: 'stopped', accountId: null })),
    recovery: vi.fn(() => []),
    release: vi.fn(),
    cancel: vi.fn()
  }
  const application = new Application(
    { call } as unknown as Database,
    engine as unknown as DouyinEngine,
    () => {},
    () => null,
    cacheCover,
    cachedCover
  )
  try {
    await (application as any).precacheExpiringCovers('a')
    expect(cacheCover.mock.calls.map(([remote]) => remote)).toEqual([
      covers[0]!.coverUrl,
      covers[3]!.coverUrl
    ])
    expect(cacheCover).toHaveBeenCalledWith(covers[0]!.coverUrl, 'a')
    expect(cacheCover).not.toHaveBeenCalledWith(covers[1]!.coverUrl, 'a')
    expect(cacheCover).not.toHaveBeenCalledWith(covers[2]!.coverUrl, 'a')
  } finally {
    await (application as any).logs.pending
    rmSync(logDir, { recursive: true, force: true })
  }
})
