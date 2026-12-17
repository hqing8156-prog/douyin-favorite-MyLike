import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Store } from '../../src/main/storage/database'
import type { Work } from '../../src/shared/contracts'

const directories: string[] = [],
  stores: Store[] = []
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'mylike-db-test-'))
  directories.push(directory)
  const file = join(directory, 'test.sqlite')
  const store = new Store(file)
  stores.push(store)
  store.call('createAccount', { id: 'a', name: 'A' })
  store.call('bindAccount', { accountId: 'a', remoteId: 'remote-a', nickname: 'A', avatarUrl: null })
  return { file, store }
}
const item = (id = '123'): Work => ({
  id,
  title: '100%_喜欢的内容',
  author: '作者',
  publishedAt: 1_700_000_000,
  coverUrl: null,
  mediaType: 'video',
  isLive: false
})
const query = {
  accountId: 'a',
  search: '',
  mediaType: 'all' as const,
  year: null,
  month: null,
  sort: 'published' as const,
  offset: 0,
  limit: 60
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0))
    try {
      store.call('close', undefined)
    } catch {
      /* already closed by persistence test */
    }
  for (const directory of directories.splice(0)) {
    if (
      dirname(resolve(directory)) !== resolve(tmpdir()) ||
      !basename(directory).startsWith('mylike-db-test-')
    )
      throw new Error('Unsafe temporary cleanup path')
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('SQLite transactions and account ownership', () => {
  it('keeps the collection cover when a detail refresh supplies another one', () => {
    const { store } = setup(),
      original = 'https://p3.douyinpic.com/cover.jpg'
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [{ ...item('1'), coverUrl: original }]
    })

    store.call('updateWork', { work: item('1') })

    expect(store.call('query', query).items[0]?.coverUrl).toBe(original)
    store.call('updateWork', { work: { ...item('1'), coverUrl: 'https://p3.douyinpic.com/new.jpg' } })
    expect(store.call('query', query).items[0]?.coverUrl).toBe(original)

    // A work with no cover yet still takes the one a detail response offers.
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '1',
      hasMore: false,
      items: [item('2')]
    })
    store.call('updateWork', {
      work: { ...item('2'), coverUrl: 'https://p3.douyinpic.com/filled.jpg' }
    })
    expect(store.call('query', query).items.find((work) => work.id === '2')?.coverUrl).toBe(
      'https://p3.douyinpic.com/filled.jpg'
    )
  })

  it('stores the raw aweme type and never downgrades a text work', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [{ ...item('1'), awemeType: 163, mediaType: 'text' }]
    })
    expect(store.call('query', query).items[0]).toMatchObject({ awemeType: 163, mediaType: 'text' })

    // Later pages may omit the article fields; the stored text mark must survive.
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '1',
      hasMore: false,
      items: [item('1')]
    })
    store.call('updateWork', { work: item('1') })
    expect(store.call('query', query).items[0]).toMatchObject({ awemeType: 163, mediaType: 'text' })
  })

  it('pages only works without covers that belong to the requested account', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        item('1'),
        { ...item('2'), coverUrl: 'https://p3.douyinpic.com/cover.jpg' },
        { ...item('4'), coverUrl: 'https://p3.douyinpic.com/gallery.jpg', mediaType: 'gallery' },
        { ...item('5'), coverUrl: 'https://p3.douyinpic.com/live.jpg', isLive: true },
        { ...item('6'), mediaType: 'gallery' }
      ]
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      cursor: '0',
      hasMore: false,
      items: [item('3')]
    })

    expect(
      store.call('missingCoverWorks', { accountId: 'a', offset: 0, limit: 10 }).map((work) => work.id)
    ).toEqual(['6', '5', '1'])
    expect(
      store.call('missingCoverWorks', { accountId: 'b', offset: 0, limit: 1 }).map((work) => work.id)
    ).toEqual(['3'])
  })
  it('lists signed covers that expire soon for the requested account', () => {
    const { store } = setup()
    const now = Math.floor(Date.now() / 1000)
    const soon = now + 7 * 24 * 60 * 60
    const later = now + 60 * 24 * 60 * 60
    const expired = now - 60
    const cover = (expires: number | null) =>
      `https://p3-pc-sign.douyinpic.com/a~noop.jpeg${
        expires === null ? '' : `?x-expires=${expires}&x-signature=s`
      }`
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        { ...item('1'), coverUrl: cover(soon), mediaType: 'gallery' },
        { ...item('2'), coverUrl: cover(expired), mediaType: 'gallery' },
        { ...item('3'), coverUrl: cover(later), mediaType: 'gallery' },
        { ...item('4'), coverUrl: cover(null), mediaType: 'gallery' },
        { ...item('5'), coverUrl: cover(soon), mediaType: 'gallery' }
      ]
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      cursor: '0',
      hasMore: false,
      items: [{ ...item('6'), coverUrl: cover(soon), mediaType: 'gallery' }]
    })

    expect(
      store
        .call('expiringCoverWorks', { accountId: 'a', offset: 0, limit: 10 })
        .map((work) => work.id)
        .sort()
    ).toEqual(['1', '5'])
    expect(
      store.call('expiringCoverWorks', { accountId: 'b', offset: 0, limit: 10 }).map((work) => work.id)
    ).toEqual(['6'])
    expect(store.call('expiringCoverWorks', { accountId: 'a', offset: 1, limit: 1 })).toHaveLength(1)
  })
  it('refreshes an expired collection cover but keeps a valid address stable', () => {
    const { store } = setup()
    const expired =
      'https://p3-pc-sign.douyinpic.com/a~noop.jpeg?x-expires=1&x-signature=old&sh=323_430&sc=cover'
    const fresh =
      'https://p3-pc-sign.douyinpic.com/a~noop.jpeg?x-expires=4000000000&x-signature=new&sh=323_430&sc=cover'
    const detail =
      'https://p3-pc-sign.douyinpic.com/image-cut/b~resize.jpeg?x-expires=4000000000&x-signature=x&sc=cover'
    const save = (coverUrl: string) =>
      store.call('savePage', {
        accountId: 'a',
        remoteId: 'remote-a',
        cursor: '0',
        hasMore: false,
        items: [{ ...item('1'), coverUrl }]
      })
    const cover = () => store.call('query', query).items[0]?.coverUrl

    save(expired)
    expect(
      store.call('missingCoverWorks', { accountId: 'a', offset: 0, limit: 10 }).map((work) => work.id)
    ).toContain('1')

    save(fresh)
    expect(cover()).toBe(fresh)

    // A detail response must not replace the portrait list cover.
    store.call('updateWork', { work: { ...item('1'), coverUrl: detail } })
    expect(cover()).toBe(fresh)

    // Re-signing the same image keeps the address the cache is named after.
    save(fresh.replace('x-signature=new', 'x-signature=reissued'))
    expect(cover()).toBe(fresh)
  })
  it('replaces an expired cover with the detail fallback and marks it done', () => {
    const { store } = setup()
    const expired =
      'https://p3-pc-sign.douyinpic.com/a~tplv-dy-cropcenter:323:430.jpeg?x-expires=1&sh=323_430&sc=cover'
    const detail =
      'https://p3-pc-sign.douyinpic.com/b~tplv-dy-resize-origshort.jpeg?x-expires=4000000000&sc=cover'
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [{ ...item('1'), coverUrl: expired }]
    })

    store.call('coverRefreshFallbackSave', { accountId: 'a', work: { ...item('1'), coverUrl: detail } })

    expect(store.call('query', query).items[0]?.coverUrl).toBe(detail)
    expect(
      store.call('missingCoverWorks', { accountId: 'a', offset: 0, limit: 10 }).map((work) => work.id)
    ).not.toContain('1')
  })
  it('finds only unknown video durations across likes and favorites for the requested account', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [item('1'), { ...item('2'), durationMs: 120_000 }, { ...item('3'), mediaType: 'gallery' }]
    })
    store.call('favoriteConfirm', {
      accountId: 'a',
      remoteId: 'remote-a',
      work: item('4')
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      cursor: '0',
      hasMore: false,
      items: [item('5')]
    })

    expect(
      store.call('missingDurationWorks', { accountId: 'a', offset: 0, limit: 10 }).map((w) => w.id)
    ).toEqual(['4', '1'])
    expect(
      store.call('missingDurationWorks', { accountId: 'b', offset: 0, limit: 10 }).map((w) => w.id)
    ).toEqual(['5'])

    store.call('updateWork', { work: { ...item('1'), durationMs: 45_000 } })
    expect(
      store.call('missingDurationWorks', { accountId: 'a', offset: 0, limit: 10 }).map((w) => w.id)
    ).toEqual(['4'])
  })
  it('finds works missing author ID, cover or video duration for the requested account', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        item('1'),
        { ...item('2'), authorId: 'MS4wLjABAAAA_example-123' },
        { ...item('3'), authorId: 'invalid id' },
        { ...item('4'), mediaType: 'gallery' },
        { ...item('7'), mediaType: 'text' }
      ]
    })
    store.call('favoriteConfirm', {
      accountId: 'a',
      remoteId: 'remote-a',
      work: item('5')
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      cursor: '0',
      hasMore: false,
      items: [item('6')]
    })

    expect(
      store.call('missingAuthorIdWorks', { accountId: 'a', offset: 0, limit: 10 }).map((w) => w.id)
    ).toEqual(['7', '5', '4', '3', '2', '1'])
    expect(
      store.call('missingAuthorIdWorks', { accountId: 'b', offset: 0, limit: 10 }).map((w) => w.id)
    ).toEqual(['6'])

    store.call('updateWork', {
      work: {
        ...item('1'),
        authorId: 'MS4wLjABAAAA_example-456',
        coverUrl: 'https://p3.douyinpic.com/cover.jpg',
        durationMs: 60_000
      }
    })
    expect(
      store.call('missingAuthorIdWorks', { accountId: 'a', offset: 0, limit: 10 }).map((w) => w.id)
    ).toEqual(['7', '5', '4', '3', '2'])
  })
  it('persists cover refresh checkpoints and resumes them after reopening', () => {
    const { file, store } = setup()
    const checkpoint = {
      accountId: 'a',
      workIds: ['123', '456'],
      nextIndex: 1,
      updated: 1,
      failed: 0,
      lastRequestAt: 1_700_000_000_000,
      pauseReason: 'limited' as const
    }
    store.call('saveCoverRefreshCheckpoint', { checkpoint })
    store.call('close', undefined)

    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('coverRefreshCheckpoint', { accountId: 'a' })).toEqual(checkpoint)
    reopened.call('deleteCoverRefreshCheckpoint', { accountId: 'a' })
    expect(reopened.call('coverRefreshCheckpoint', { accountId: 'a' })).toBeNull()
  })
  it('persists video duration checkpoints and resumes them after reopening', () => {
    const { file, store } = setup()
    const checkpoint = {
      accountId: 'a',
      workIds: ['123', '456'],
      nextIndex: 1,
      updated: 1,
      failed: 0,
      lastRequestAt: 1_700_000_000_000,
      pauseReason: 'limited' as const
    }
    store.call('saveDurationRefreshCheckpoint', { checkpoint })
    store.call('close', undefined)

    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('durationRefreshCheckpoint', { accountId: 'a' })).toEqual(checkpoint)
    reopened.call('deleteDurationRefreshCheckpoint', { accountId: 'a' })
    expect(reopened.call('durationRefreshCheckpoint', { accountId: 'a' })).toBeNull()
  })
  it('persists author ID refresh checkpoints and resumes them after reopening', () => {
    const { file, store } = setup()
    const checkpoint = {
      accountId: 'a',
      workIds: ['123', '456'],
      nextIndex: 1,
      updated: 1,
      failed: 0,
      lastRequestAt: 1_700_000_000_000,
      pauseReason: 'limited' as const
    }
    store.call('saveAuthorIdRefreshCheckpoint', { checkpoint })
    store.call('close', undefined)

    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('authorIdRefreshCheckpoint', { accountId: 'a' })).toEqual(checkpoint)
    reopened.call('deleteAuthorIdRefreshCheckpoint', { accountId: 'a' })
    expect(reopened.call('authorIdRefreshCheckpoint', { accountId: 'a' })).toBeNull()
  })

  it('persists author IDs and preserves them when later updates omit the identifier', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [item('1')]
    })
    store.call('updateWork', { work: { ...item('1'), authorId: 'MS4wLjABAAAA_example-123' } })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [item('1')]
    })
    expect(store.call('libraryOverview', { accountId: 'a' }).recent).toMatchObject([
      { id: '1', authorId: 'MS4wLjABAAAA_example-123' }
    ])
  })
  it('adds duration storage when upgrading a v10 database', () => {
    const { file, store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [item('1')]
    })
    store.call('close', undefined)

    const legacy = new DatabaseSync(file)
    legacy.exec(
      'ALTER TABLE works DROP COLUMN durationMs; DROP TABLE duration_refresh_tasks; PRAGMA user_version=10;'
    )
    legacy.close()
    const upgraded = new Store(file)
    stores.push(upgraded)

    expect(upgraded.call('query', query).items[0]).toMatchObject({ id: '1', durationMs: 0 })
    const version = new DatabaseSync(file)
    expect(version.prepare('PRAGMA user_version').get()?.user_version).toBe(17)
    expect(
      version
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='duration_refresh_tasks'")
        .get()
    ).toBeTruthy()
    expect(
      version
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='author_id_refresh_tasks'")
        .get()
    ).toBeTruthy()
    expect(
      (version.prepare('PRAGMA table_info(works)').all() as { name: string }[]).map((row) => row.name)
    ).toContain('authorUrl')
    version.close()
  })

  it('aggregates account-wide dashboard counts with bounded recent items and no cross-account rows', () => {
    const { store } = setup()
    vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
    expect(store.call('libraryOverview', { accountId: 'a' })).toMatchObject({
      total: 0,
      videos: 0,
      galleries: 0,
      live: 0,
      recent: []
    })
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        item('1'),
        { ...item('2'), mediaType: 'gallery' },
        { ...item('3'), mediaType: 'gallery', isLive: true },
        item('4'),
        item('5')
      ]
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', {
      accountId: 'b',
      remoteId: 'remote-b',
      items: [item('1')],
      cursor: '0',
      hasMore: false
    })
    const summary = store.call('libraryOverview', { accountId: 'a' })
    expect(summary).toMatchObject({ accountId: 'a', total: 5, videos: 3, galleries: 2, live: 1 })
    expect(summary.recent.map((work) => work.id)).toEqual(['5', '4', '3', '2'])
    store.call('deleteLocal', { accountId: 'a', workIds: ['1', '3'] })
    expect(store.call('libraryOverview', { accountId: 'a' })).toMatchObject({
      total: 3,
      videos: 2,
      galleries: 1,
      live: 0
    })
    expect(store.call('libraryOverview', { accountId: 'b' })).toMatchObject({
      total: 1,
      videos: 1,
      galleries: 0,
      live: 0
    })
  })
  it('counts popular liked authors across all work types and excludes favorites', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        { ...item('1'), author: '创作者甲', authorId: 'creator-a' },
        { ...item('2'), author: '创作者甲', authorId: 'creator-a' },
        { ...item('3'), author: '创作者甲', authorId: 'creator-a', mediaType: 'gallery' },
        { ...item('4'), author: '创作者甲', authorId: 'creator-a', mediaType: 'text' },
        { ...item('11'), author: '创作者乙', authorId: 'creator-b' },
        { ...item('12'), author: '创作者乙', authorId: 'creator-b' },
        { ...item('21'), author: '创作者丙', authorId: 'creator-c', mediaType: 'gallery' }
      ]
    })
    for (let index = 0; index < 3; index++)
      store.call('favoriteConfirm', {
        accountId: 'a',
        remoteId: 'remote-a',
        work: { ...item(String(index + 31)), author: '仅收藏作者', authorId: 'creator-favorite' }
      })

    expect(store.call('libraryOverview', { accountId: 'a' }).authors).toEqual([
      { authorId: 'creator-a', name: '创作者甲', total: 4, videos: 2, galleries: 1, texts: 1 }
    ])
    expect(store.call('query', { ...query, search: 'creator-a' }).total).toBe(4)
  })
  it('persists page and cursor together, is idempotent, and survives reopening', () => {
    const { store, file } = setup()
    const page = {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item()],
      cursor: '7381234567890123456',
      hasMore: true
    }
    expect(store.call('savePage', page).added).toBe(1)
    expect(store.call('savePage', page).added).toBe(0)
    store.call('close', undefined)
    const reopened = new Store(file)
    stores.push(reopened)
    expect(reopened.call('checkpoint', { accountId: 'a' })?.cursor).toBe(page.cursor)
    expect(reopened.call('query', query).total).toBe(1)
  })
  it('rolls back inserted rows and leaves the checkpoint unchanged when a page fails midway', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item()],
      cursor: '1',
      hasMore: true
    })
    expect(() =>
      store.call('savePage', {
        accountId: 'a',
        remoteId: 'remote-a',
        items: [item('456'), { ...item('789'), title: undefined as unknown as string }],
        cursor: '2',
        hasMore: true
      })
    ).toThrow()
    expect(store.call('query', query).total).toBe(1)
    expect(store.call('checkpoint', { accountId: 'a' })?.cursor).toBe('1')
  })
  it('does not expose another account records or rebind a different remote identity', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item()],
      cursor: '1',
      hasMore: false
    })
    store.call('createAccount', { id: 'b', name: 'B' })
    expect(store.call('query', { ...query, accountId: 'b' }).total).toBe(0)
    expect(() =>
      store.call('bindAccount', { accountId: 'a', remoteId: 'remote-b', nickname: 'Wrong', avatarUrl: null })
    ).toThrow(/不一致/)
    expect(() =>
      store.call('savePage', {
        accountId: 'a',
        remoteId: 'remote-b',
        items: [item('456')],
        cursor: '2',
        hasMore: false
      })
    ).toThrow()
    expect(store.call('query', { ...query, search: '%_' }).total).toBe(1)
    expect(store.call('query', { ...query, search: "' OR 1=1 --" }).total).toBe(0)
  })
  it('does not replace a corrupt database with an empty one', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mylike-db-test-'))
    directories.push(directory)
    const file = join(directory, 'broken.sqlite'),
      bytes = Buffer.from('not a SQLite database\noriginal contents')
    writeFileSync(file, bytes)
    expect(() => new Store(file)).toThrow()
    expect(readFileSync(file)).toEqual(bytes)
  })
  it('filters local month boundaries and orders by the requested publication or collection time', () => {
    const { store } = setup(),
      now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const base = { accountId: 'a', remoteId: 'remote-a', cursor: '0', hasMore: false }
    store.call('savePage', { ...base, items: [{ ...item('1'), publishedAt: +new Date(2024, 1, 1) / 1000 }] })
    now.mockReturnValue(2000)
    store.call('savePage', {
      ...base,
      items: [
        { ...item('2'), publishedAt: +new Date(2024, 0, 31, 23, 59, 59) / 1000 },
        { ...item('3'), publishedAt: +new Date(2024, 2, 1) / 1000 }
      ]
    })
    expect(store.call('query', { ...query, year: 2024, month: 2 }).items.map((w) => w.id)).toEqual(['1'])
    expect(store.call('query', { ...query, month: 1 }).items.map((w) => w.id)).toEqual(['2'])
    expect(store.call('query', query).items.map((w) => w.id)).toEqual(['3', '1', '2'])
    expect(store.call('query', { ...query, sort: 'collected' }).items.map((w) => w.id)).toEqual([
      '3',
      '2',
      '1'
    ])
  })
  it('filters videos strictly above the entered duration for both pages and batch selections', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      cursor: '0',
      hasMore: false,
      items: [
        { ...item('1'), durationMs: 59_999 },
        { ...item('2'), durationMs: 60_000 },
        { ...item('3'), durationMs: 60_001 },
        { ...item('4'), durationMs: 90_000 },
        { ...item('5'), mediaType: 'gallery', durationMs: 120_000 }
      ]
    })

    const filter = { ...query, durationGreaterThanMs: 60_000 }
    expect(store.call('query', filter).items.map((work) => work.id)).toEqual(['4', '3'])
    expect(store.call('matchingIds', filter)).toEqual(['4', '3'])
    expect(store.call('query', { ...query, mediaType: 'gallery', durationGreaterThanMs: 60_000 }).total).toBe(
      0
    )
    expect(store.call('query', { ...query, durationGreaterThanMs: null }).total).toBe(5)
  })
  it('selects the full filtered set and preserves that snapshot while new content arrives; local deletion stays account-scoped', () => {
    const { store, file } = setup(),
      items = Array.from({ length: 250 }, (_, i) => item(String(i + 1000)))
    const base = { accountId: 'a', remoteId: 'remote-a', cursor: '1', hasMore: true }
    store.call('savePage', { ...base, items })
    store.call('createAccount', { id: 'b', name: 'B' })
    store.call('bindAccount', { accountId: 'b', remoteId: 'remote-b', nickname: 'B', avatarUrl: null })
    store.call('savePage', { ...base, accountId: 'b', remoteId: 'remote-b', items: [items[0]!] })
    expect(store.call('query', query).items).toHaveLength(60)
    const ids = store.call('matchingIds', query)
    expect(ids).toHaveLength(250)
    store.call('savePage', { ...base, items: [item('9999')] })
    expect(ids).not.toContain('9999')
    expect(store.call('deleteLocal', { accountId: 'a', workIds: ids })).toEqual({ removed: 250 })
    expect(store.call('query', query).items.map((w) => w.id)).toEqual(['9999'])
    expect(store.call('query', { ...query, accountId: 'b' }).total).toBe(1)
    const backup = new DatabaseSync(
      join(dirname(file), 'backups', readdirSync(join(dirname(file), 'backups'))[0]!)
    )
    expect(backup.prepare('SELECT count(*) AS n FROM account_items WHERE accountId=?').get('a')?.n).toBe(251)
    backup.close()
  })
  it('caps favorite selection to the first 1000 visible matches within the chosen folder', () => {
    const { store, file } = setup()
    const items = Array.from({ length: 1305 }, (_, i) => ({
      ...item(String(8000000 + i)),
      publishedAt: 1700000000 + i,
      title: i % 10 === 0 ? '旅行' : '日常'
    }))
    store.call('savePage', { accountId: 'a', remoteId: 'remote-a', items, cursor: '0', hasMore: false })
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
      for (const [id, count] of [
        ['8', 1205],
        ['9', 100]
      ] as const)
        db.prepare('INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,?,?)').run(
          'a',
          id,
          'Folder ' + id,
          count,
          'fixture'
        )
      const saved = db.prepare('INSERT INTO saved_items VALUES(?,?,?)'),
        member = db.prepare('INSERT INTO saved_members VALUES(?,?,?,?)')
      items.forEach((work, i) => {
        saved.run('a', work.id, i)
        member.run('a', i < 1205 ? '8' : '9', work.id, 'fixture')
      })
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    const filter = { ...query, source: 'favorites' as const, folderId: '8' }
    expect(store.call('query', filter).total).toBe(1205)
    const expected = items
      .slice(0, 1205)
      .reverse()
      .slice(0, 1000)
      .map((work) => work.id)
    for (const sort of ['published', 'collected'] as const)
      expect(store.call('matchingIds', { ...filter, sort })).toEqual(expected)
    expect(store.call('matchingIds', { ...filter, search: '旅行' })).toEqual(
      items
        .slice(0, 1205)
        .filter((work) => work.title === '旅行')
        .reverse()
        .map((work) => work.id)
    )
    expect(store.call('matchingIds', { ...filter, folderId: '9' })).toHaveLength(100)
  })
  it('rolls back a partially failing local deletion without removing another account data', () => {
    const { store, file } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('1'), item('2')],
      cursor: '20',
      hasMore: true
    })
    const raw = new DatabaseSync(file)
    raw.exec(
      "CREATE TRIGGER fail_local_delete BEFORE DELETE ON account_items WHEN OLD.workId='2' BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END;"
    )
    raw.close()
    expect(() => store.call('deleteLocal', { accountId: 'a', workIds: ['1', '2'] })).toThrow(
      /fixture storage failure/
    )
    expect(store.call('query', query).total).toBe(2)
    expect(store.call('checkpoint', { accountId: 'a' })?.cursor).toBe('20')
  })
  it('queries and selects a 50,000-row library with bounded result pages', () => {
    const { store } = setup(),
      items = Array.from({ length: 50000 }, (_, i) => ({
        ...item(String(100000 + i)),
        title: `第${i}条${i % 10 === 0 ? '旅行' : '日常'}`,
        publishedAt: +new Date(2020 + (i % 6), i % 12, 1) / 1000,
        mediaType: i % 2 ? ('gallery' as const) : ('video' as const)
      }))
    store.call('savePage', { accountId: 'a', remoteId: 'remote-a', items, cursor: '0', hasMore: false })
    const times: number[] = []
    let first = 0
    for (let i = 0; i < 30; i++) {
      const begin = performance.now()
      const page = store.call('query', {
        ...query,
        search: i % 3 === 0 ? '旅行' : '',
        year: i % 3 === 1 ? 2024 : null,
        month: i % 3 === 1 ? 5 : null,
        sort: i % 2 ? 'collected' : 'published'
      })
      const elapsed = performance.now() - begin
      if (i === 0) first = elapsed
      times.push(elapsed)
      expect(page.items.length).toBeLessThanOrEqual(60)
    }
    for (const sort of ['published', 'collected'] as const) {
      const filter = { ...query, search: '旅行', sort }
      const expected = Array.from({ length: 10 }, (_, i) =>
        store.call('query', { ...filter, offset: i * 100, limit: 100 }).items.map((w) => w.id)
      ).flat()
      expect(store.call('matchingIds', filter)).toEqual(expected)
      expect(expected).toHaveLength(1000)
    }
    console.log(
      '50k SQLite benchmark:',
      JSON.stringify({
        firstQueryMs: Math.round(first),
        p95Ms: Math.round(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!),
        samples: times.length
      })
    )
  }, 20000)
  it('finds a work by its platform ID', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('7672255161846976246')],
      cursor: '0',
      hasMore: false
    })
    expect(
      store.call('query', { ...query, search: '7672255161846976246' }).items.map((work) => work.id)
    ).toEqual(['7672255161846976246'])
  })
  it('finds a work by its author name', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [item('7672255161846976246')],
      cursor: '0',
      hasMore: false
    })
    expect(store.call('query', { ...query, search: '作者' }).items.map((work) => work.id)).toEqual([
      '7672255161846976246'
    ])
  })
  it('finds videos without captions by their unnamed-work label', () => {
    const { store } = setup()
    store.call('savePage', {
      accountId: 'a',
      remoteId: 'remote-a',
      items: [{ ...item('blank-caption'), title: '' }],
      cursor: '0',
      hasMore: false
    })
    expect(store.call('query', { ...query, search: '未命名作品' }).items.map((work) => work.id)).toEqual([
      'blank-caption'
    ])
  })
})

it('preserves an interrupted head and deep cursor when switching to downward collection without a schema upgrade', () => {
  const { store } = setup()
  store.call('savePage', {
    accountId: 'a',
    remoteId: 'remote-a',
    items: [item()],
    cursor: '999',
    hasMore: true
  })
  let task = store.call('startCollection', { accountId: 'a', id: 'head-direction', mode: 'incremental' })
  store.call('saveCollectionPage', {
    accountId: 'a',
    taskId: task.id,
    remoteId: 'remote-a',
    requestCursor: '0',
    items: [item('456')],
    cursor: '5',
    hasMore: true
  })
  store.call('updateCollection', { accountId: 'a', taskId: task.id, status: 'stopped', reason: 'stop' })
  task = store.call('updateCollection', {
    accountId: 'a',
    taskId: task.id,
    status: 'running',
    reason: null,
    mode: 'update'
  })
  expect(task).toMatchObject({ phase: 'head', cursor: '5', backfillCursor: '999', mode: 'update' })
  task = store.call('saveCollectionPage', {
    accountId: 'a',
    taskId: task.id,
    remoteId: 'remote-a',
    requestCursor: '5',
    items: [],
    cursor: '0',
    hasMore: false
  })
  expect(task).toMatchObject({ phase: 'backfill', cursor: '999', status: 'running' })
  expect(store.call('checkpoint', { accountId: 'a' })).toMatchObject({ cursor: '999', hasMore: true })
  expect(store.call('query', query).total).toBe(2)
})
