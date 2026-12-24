import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { findSidecarCover, LocalCoverQueue, pruneLocalThumbs } from '../../src/main/local-covers'

const roots: string[] = []

function tempRoot(): string {
  const folder = mkdtempSync(join(tmpdir(), 'mylike-local-covers-test-'))
  roots.push(folder)
  return folder
}

const localId = (suffix: string) => `local-00000000-0000-0000-0000-${suffix.padStart(12, '0')}`

afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {}
  }
})

it('prefers a same-named image saved beside the video', async () => {
  const root = tempRoot()
  const video = join(root, '作品.mp4')
  writeFileSync(video, '')
  expect(await findSidecarCover(video)).toBeNull()
  const cover = join(root, '作品.jpg')
  writeFileSync(cover, 'jpeg')
  expect(await findSidecarCover(video)).toBe(cover)
  // A platform may store an uppercase name differently, so compare case-insensitively.
  writeFileSync(join(root, '另一段.mp4'), '')
  writeFileSync(join(root, '另一段.PNG'), 'png')
  expect((await findSidecarCover(join(root, '另一段.mp4')))?.toLowerCase()).toBe(
    join(root, '另一段.png').toLowerCase()
  )
})

it('ignores empty and oversized sidecar candidates', async () => {
  const root = tempRoot()
  const video = join(root, 'a.mp4')
  writeFileSync(video, '')
  const empty = join(root, 'a.jpg')
  writeFileSync(empty, '')
  expect(await findSidecarCover(video)).toBeNull()
  const huge = join(root, 'a.webp')
  writeFileSync(huge, '')
  truncateSync(huge, 16 * 1024 * 1024 + 1)
  expect(await findSidecarCover(video)).toBeNull()
  // The later candidate still wins when an earlier one is unusable.
  const valid = join(root, 'a.jpeg')
  writeFileSync(valid, 'jpeg')
  expect(await findSidecarCover(video)).toBe(valid)
})

it('moves the oldest thumbnails beyond the limit to the trash', async () => {
  const root = tempRoot()
  const ids = ['1', '2', '3', '4', '5'].map((suffix) => localId(suffix))
  ids.forEach((workId, index) => {
    const file = join(root, `${workId}.jpg`)
    writeFileSync(file, 'thumb')
    const time = new Date(1_700_000_000_000 + index * 1_000)
    utimesSync(file, time, time)
  })
  // Unrelated files in the directory are never touched.
  writeFileSync(join(root, 'notes.txt'), 'keep')
  writeFileSync(join(root, 'other.jpg'), 'keep')
  const trashed: string[] = []
  const removed = await pruneLocalThumbs(root, 2, async (file) => {
    trashed.push(basename(file))
    unlinkSync(file)
  })
  expect(removed).toEqual([ids[0], ids[1], ids[2]])
  expect(trashed.sort()).toEqual([`${ids[0]}.jpg`, `${ids[1]}.jpg`, `${ids[2]}.jpg`].sort())
  // Within the limit nothing more is moved.
  expect(await pruneLocalThumbs(root, 5, async () => {})).toEqual([])
  const noMore: string[] = []
  expect(
    await pruneLocalThumbs(root, 2, async (file) => {
      noMore.push(file)
    })
  ).toEqual([])
  expect(noMore).toEqual([])
})

it('produces covers for at most two works at once', async () => {
  let active = 0,
    peak = 0
  const queue = new LocalCoverQueue({
    concurrency: 2,
    produce: async (workId) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return `/thumbs/${workId}.jpg`
    },
    commit: async () => {}
  })
  const ids = ['1', '2', '3', '4', '5'].map((n) => `local-${n}`)
  const results = await Promise.all(ids.map((workId) => queue.request(workId, `/v/${workId}.mp4`)))
  expect(peak).toBe(2)
  expect(results).toEqual(ids.map((workId) => `/thumbs/${workId}.jpg`))
})

it('shares one production between requests for the same work', async () => {
  let calls = 0
  const commits: string[] = []
  const queue = new LocalCoverQueue({
    concurrency: 2,
    produce: async (workId) => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 5))
      return `/thumbs/${workId}.jpg`
    },
    commit: async (workId) => {
      commits.push(workId)
    }
  })
  const [first, second] = await Promise.all([
    queue.request('local-1', '/v/1.mp4'),
    queue.request('local-1', '/v/1.mp4')
  ])
  expect(first).toBe('/thumbs/local-1.jpg')
  expect(second).toBe(first)
  expect(calls).toBe(1)
  expect(commits).toEqual(['local-1'])
})

it('queues a waiting card ahead of background covers', async () => {
  const started: string[] = []
  const releases = new Map<string, () => void>()
  const queue = new LocalCoverQueue({
    concurrency: 1,
    produce: (workId) =>
      new Promise((resolve) => {
        started.push(workId)
        releases.set(workId, () => resolve(`/thumbs/${workId}.jpg`))
      }),
    commit: async () => {}
  })
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  queue.prefetch('local-bg-1', '/v/1.mp4')
  queue.prefetch('local-bg-2', '/v/2.mp4')
  expect(started).toEqual(['local-bg-1'])
  const card = queue.request('local-card', '/v/3.mp4')
  expect(started).toEqual(['local-bg-1'])
  releases.get('local-bg-1')!()
  await tick()
  expect(started).toEqual(['local-bg-1', 'local-card'])
  releases.get('local-card')!()
  await tick()
  expect(started).toEqual(['local-bg-1', 'local-card', 'local-bg-2'])
  releases.get('local-bg-2')!()
  await expect(card).resolves.toBe('/thumbs/local-card.jpg')
})

it('remembers works without a usable cover and retries them after a rescan', async () => {
  let calls = 0
  const commits: string[] = []
  const queue = new LocalCoverQueue({
    concurrency: 1,
    produce: async () => {
      calls++
      return calls === 1 ? Promise.resolve(null) : Promise.resolve('/thumbs/local-1.jpg')
    },
    commit: async (workId) => {
      commits.push(workId)
    }
  })
  expect(await queue.request('local-1', '/v/1.mp4')).toBeNull()
  expect(await queue.request('local-1', '/v/1.mp4')).toBeNull()
  expect(calls).toBe(1)
  expect(commits).toEqual([])
  queue.retry(['local-1'])
  expect(await queue.request('local-1', '/v/1.mp4')).toBe('/thumbs/local-1.jpg')
  expect(calls).toBe(2)
  expect(commits).toEqual(['local-1'])
})

it('keeps the generated cover usable when storing its path fails', async () => {
  const errors: string[] = []
  const queue = new LocalCoverQueue({
    concurrency: 1,
    produce: async (workId) => `/thumbs/${workId}.jpg`,
    commit: async () => {
      throw new Error('disk full')
    },
    onError: (workId) => errors.push(workId)
  })
  expect(await queue.request('local-1', '/v/1.mp4')).toBe('/thumbs/local-1.jpg')
  expect(errors).toEqual(['local-1'])
})

it('resolves queued requests with no cover after close', async () => {
  let release!: () => void
  const queue = new LocalCoverQueue({
    concurrency: 1,
    produce: () =>
      new Promise((resolve) => {
        release = () => resolve('/thumbs/local-1.jpg')
      }),
    commit: async () => {}
  })
  const running = queue.request('local-1', '/v/1.mp4')
  const queued = queue.request('local-2', '/v/2.mp4')
  queue.close()
  await expect(queued).resolves.toBeNull()
  expect(await queue.request('local-3', '/v/3.mp4')).toBeNull()
  release()
  await expect(running).resolves.toBe('/thumbs/local-1.jpg')
})
