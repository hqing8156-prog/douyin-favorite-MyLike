import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Store } from '../../src/main/storage/database'
import type { Work } from '../../src/shared/contracts'

const roots: string[] = [],
  stores: Store[] = []

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mylike-local-books-test-'))
  roots.push(root)
  const store = new Store(join(root, 'mylike.sqlite'))
  stores.push(store)
  store.call('createAccount', { id: 'a', name: 'A' })
  store.call('bindAccount', { accountId: 'a', remoteId: 'remote-a', nickname: 'A', avatarUrl: null })
  return store
}

function textWork(id: string): Work {
  return {
    id,
    title: '测试长文',
    author: '测试作者',
    authorId: null,
    authorUrl: null,
    publishedAt: 1700000000,
    coverUrl: null,
    mediaType: 'text',
    isLive: false,
    awemeType: 163
  }
}

const remoteId = '7381234567890123456'

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.call('close', undefined)
    } catch {}
  }
  for (const root of roots.splice(0)) {
    expect(dirname(resolve(root))).toBe(resolve(tmpdir()))
    expect(basename(root)).toMatch(/^mylike-local-books-/)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

it('stores imported text works in a local 文字作品 drawer and serves their markdown', () => {
  const store = setup()
  expect(store.call('localBookMedia', { workId: `local-${remoteId}` })).toBeNull()
  const markdown = '# 一 · 时代背景\n\n所有政权的长期统治，都离不开稳定的经济基础。'
  const saved = store.call('importTextBook', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: textWork(remoteId),
    markdown,
    sourceUrl: `https://www.douyin.com/article/${remoteId}`
  })
  expect(saved.added).toBe(true)
  expect(saved.work.id).toMatch(/^local-/)
  expect(saved.work.mediaType).toBe('text')
  expect(saved.drawer).toMatchObject({ title: '文字作品', localMedia: true, localBooks: true })
  expect(saved.drawer.totalCount).toBe(1)
  expect(store.call('localBookMedia', { workId: saved.work.id })).toEqual({ markdown })
  expect(store.call('worksByIds', { workIds: [saved.work.id] })).toMatchObject([
    { id: saved.work.id, title: '测试长文', author: '测试作者', mediaType: 'text' }
  ])

  // Importing the same link again refreshes the body without duplicating the book or the drawer.
  const refreshed = store.call('importTextBook', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: textWork(remoteId),
    markdown: '更新后的正文',
    sourceUrl: `https://www.douyin.com/article/${remoteId}`
  })
  expect(refreshed.added).toBe(false)
  expect(refreshed.work.id).toBe(saved.work.id)
  expect(refreshed.drawer.id).toBe(saved.drawer.id)
  expect(store.call('localBookMedia', { workId: saved.work.id })).toEqual({ markdown: '更新后的正文' })
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toHaveLength(1)

  // Another text work joins the same drawer.
  const second = store.call('importTextBook', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: textWork('7381234567890123457'),
    markdown: '第二篇',
    sourceUrl: 'https://www.douyin.com/note/7381234567890123457'
  })
  expect(second.added).toBe(true)
  expect(second.work.id).not.toBe(saved.work.id)
  expect(second.drawer.id).toBe(saved.drawer.id)
  expect(store.call('favoriteDrawers', { accountId: 'a' })[0]).toMatchObject({
    totalCount: 2,
    localMedia: true,
    localBooks: true
  })

  // Removing the drawer clears the stored bodies with the works.
  store.call('favoriteDrawerDelete', { accountId: 'a', drawerId: saved.drawer.id })
  expect(store.call('localBookMedia', { workId: saved.work.id })).toBeNull()
  expect(store.call('localBookMedia', { workId: second.work.id })).toBeNull()
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toEqual([])
})
