import { afterEach, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/main/storage/database'
import type { FavoritesTask, Work } from '../../src/shared/contracts'

const roots: string[] = [],
  stores: Store[] = []
const work = (id: string): Work => ({
  id,
  title: `作品 ${id}`,
  author: '作者',
  publishedAt: 1700000000,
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
  direction: 'desc' as const,
  offset: 0,
  limit: 60
}
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mylike-drawers-test-'))
  roots.push(root)
  const file = join(root, 'mylike.sqlite')
  const store = new Store(file)
  stores.push(store)
  store.call('createAccount', { id: 'a', name: 'A' })
  store.call('bindAccount', {
    accountId: 'a',
    remoteId: 'remote-a',
    nickname: '抖音A',
    avatarUrl: null
  })
  return { store, file }
}
function save(
  store: Store,
  task: FavoritesTask,
  data: {
    items?: Work[]
    folders?: { id: string; title: string; remoteCount: number }[]
    cursor?: string
    hasMore?: boolean
  }
) {
  return store.call('favoritesSave', {
    accountId: task.accountId,
    taskId: task.id,
    remoteId: 'remote-a',
    stage: task.stage,
    folderId: task.folderId,
    requestCursor: task.cursor,
    cursor: data.cursor ?? '0',
    hasMore: data.hasMore ?? false,
    ...data
  })
}
function seedFolders(store: Store) {
  let task = store.call('favoritesStart', { accountId: 'a', id: 'run' })
  task = save(store, task, { items: [work('1'), work('2')] })
  task = save(store, task, {
    folders: [
      { id: '9007199254740993999', title: '旅行', remoteCount: 1 },
      { id: '8', title: '音乐', remoteCount: 1 }
    ]
  })
  task = save(store, task, { items: [work('1')] })
  save(store, task, { items: [work('2')] })
}
afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.call('close', undefined)
    } catch {}
  }
  for (const root of roots.splice(0)) {
    expect(dirname(resolve(root))).toBe(resolve(tmpdir()))
    expect(basename(root)).toMatch(/^mylike-drawers-test-/)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

it('groups folders into a drawer and queries own and merged works', () => {
  const { store } = setup()
  seedFolders(store)
  const drawer = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '功能性训练',
    folderId: null
  })
  expect(drawer).toMatchObject({
    title: '功能性训练',
    folderCount: 0,
    ownCount: 0,
    totalCount: 0
  })
  expect(store.call('favoriteFolders', { accountId: 'a' }).some((folder) => folder.id === drawer.id)).toBe(
    false
  )
  const drawerFolder = {
    id: drawer.id,
    title: drawer.title,
    remoteId: null,
    localOnly: true,
    managedLocally: true,
    remoteCount: 0,
    localCount: 0,
    private: true
  }
  expect(store.call('favoriteWriteOps', { accountId: 'a' })).toHaveLength(0)

  for (const id of ['3', '4', '5'])
    store.call('favoriteConfirm', {
      accountId: 'a',
      remoteId: 'remote-a',
      work: work(id),
      folder: drawerFolder
    })
  const upper = store.call('favoriteLocalFolderCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    id: 'local-upper',
    title: '上肢',
    private: true,
    queueWrite: false
  })
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('3'),
    folder: upper
  })

  const added = store.call('favoriteDrawerAddFolders', {
    accountId: 'a',
    drawerId: drawer.id,
    folderIds: ['8', upper.id]
  })
  expect(added.children.map((child) => [child.id, child.localCount])).toEqual([
    ['8', 1],
    [upper.id, 1]
  ])
  expect(added).toMatchObject({ folderCount: 2, ownCount: 2, totalCount: 4 })

  const merged = store.call('matchingIds', {
    ...query,
    source: 'favorites',
    folderIds: [drawer.id, '8', upper.id]
  })
  expect([...merged].sort()).toEqual(['2', '3', '4', '5'])
  const own = store.call('matchingIds', {
    ...query,
    source: 'favorites',
    folderId: drawer.id,
    excludeFolderIds: ['8', upper.id]
  })
  expect([...own].sort()).toEqual(['4', '5'])
  // 抽屉视图有关键词时覆盖子收藏夹，空搜索仍只显示独有内容
  const ownSearch = {
    ...query,
    source: 'favorites' as const,
    folderId: drawer.id,
    excludeFolderIds: ['8', upper.id]
  }
  expect([...store.call('matchingIds', { ...ownSearch, search: '作品 2' })]).toEqual([])
  expect(
    [...store.call('matchingIds', { ...ownSearch, search: '作品 2', searchIncludesExcludedFolders: true })]
  ).toEqual(['2'])
  expect(
    [...store.call('matchingIds', { ...ownSearch, search: '作品 3', searchIncludesExcludedFolders: true })]
  ).toEqual(['3'])
  expect(
    [...store.call('matchingIds', { ...ownSearch, search: '作品 4', searchIncludesExcludedFolders: true })]
  ).toEqual(['4'])
  expect(
    [
      ...store.call('matchingIds', {
        ...ownSearch,
        search: '',
        searchIncludesExcludedFolders: true
      })
    ].sort()
  ).toEqual(['4', '5'])
  const children = store.call('matchingIds', {
    ...query,
    source: 'favorites',
    folderIds: ['8', upper.id]
  })
  expect([...children].sort()).toEqual(['2', '3'])
  const intersect = store.call('matchingIds', {
    ...query,
    source: 'favorites',
    intersectFolderIds: [drawer.id, upper.id]
  })
  expect(intersect).toEqual(['3'])
  expect(
    store.call('query', {
      ...query,
      source: 'favorites',
      intersectFolderIds: [drawer.id, upper.id]
    }).total
  ).toBe(1)
  expect(
    store.call('matchingIds', {
      ...query,
      source: 'favorites',
      intersectFolderIds: [drawer.id, upper.id, '8']
    })
  ).toEqual([])
  expect(
    store.call('query', {
      ...query,
      source: 'favorites',
      folderId: drawer.id,
      excludeFolderIds: ['8', upper.id]
    }).total
  ).toBe(2)

  const queue = store.call('queueCreate', {
    accountId: 'a',
    source: {
      type: 'filter',
      filter: {
        ...query,
        source: 'favorites',
        folderIds: [drawer.id, '8', upper.id]
      }
    },
    mode: 'sequence'
  })
  expect(queue.total).toBe(4)
  const intersectQueue = store.call('queueCreate', {
    accountId: 'a',
    source: {
      type: 'filter',
      filter: {
        ...query,
        source: 'favorites',
        intersectFolderIds: [drawer.id, upper.id]
      }
    },
    mode: 'sequence'
  })
  expect(intersectQueue.total).toBe(1)

  const removed = store.call('favoriteDrawerRemoveFolders', {
    accountId: 'a',
    drawerId: drawer.id,
    folderIds: [upper.id]
  })
  expect(removed.children.map((child) => child.id)).toEqual(['8'])
  expect(removed).toMatchObject({ ownCount: 3, totalCount: 4 })
})

it('supports existing folders as drawers and rejects conflicting membership', () => {
  const { store } = setup()
  seedFolders(store)
  const drawer = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '音乐',
    folderId: '8'
  })
  expect(drawer).toMatchObject({ id: '8', title: '音乐', folderCount: 0, ownCount: 1, totalCount: 1 })
  expect(() =>
    store.call('favoriteDrawerCreate', {
      accountId: 'a',
      remoteId: 'remote-a',
      title: '音乐',
      folderId: '8'
    })
  ).toThrow(/已经是抽屉/)
  expect(() =>
    store.call('favoriteDrawerAddFolders', { accountId: 'a', drawerId: '8', folderIds: ['8'] })
  ).toThrow(/抽屉自身/)

  const other = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '另一个抽屉',
    folderId: null
  })
  expect(() =>
    store.call('favoriteDrawerAddFolders', { accountId: 'a', drawerId: other.id, folderIds: ['8'] })
  ).toThrow(/另一个抽屉/)
  store.call('favoriteDrawerAddFolders', {
    accountId: 'a',
    drawerId: other.id,
    folderIds: ['9007199254740993999']
  })
  expect(() =>
    store.call('favoriteDrawerCreate', {
      accountId: 'a',
      remoteId: 'remote-a',
      title: '旅行',
      folderId: '9007199254740993999'
    })
  ).toThrow(/已在其他抽屉/)
  expect(() =>
    store.call('favoriteDrawerAddFolders', {
      accountId: 'a',
      drawerId: '8',
      folderIds: ['9007199254740993999']
    })
  ).toThrow(/已在其他抽屉/)
})

it('deletes drawers without deleting folders and removes empty local containers', () => {
  const { store } = setup()
  seedFolders(store)
  const empty = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '空抽屉',
    folderId: null
  })
  store.call('favoriteDrawerDelete', { accountId: 'a', drawerId: empty.id })
  expect(store.call('favoriteFolders', { accountId: 'a' }).some((folder) => folder.id === empty.id)).toBe(
    false
  )

  const cloudDrawer = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '旅行',
    folderId: '9007199254740993999'
  })
  store.call('favoriteDrawerAddFolders', {
    accountId: 'a',
    drawerId: cloudDrawer.id,
    folderIds: ['8']
  })
  store.call('favoriteDrawerDelete', { accountId: 'a', drawerId: cloudDrawer.id })
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toEqual([])
  const remaining = store.call('favoriteFolders', { accountId: 'a' })
  expect(remaining.some((folder) => folder.id === '9007199254740993999')).toBe(true)
  expect(remaining.some((folder) => folder.id === '8')).toBe(true)
})

it('renames local container drawers and rejects duplicate names', () => {
  const { store } = setup()
  seedFolders(store)
  const first = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '旧名字',
    folderId: null
  })
  store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '另一个抽屉',
    folderId: null
  })
  const renamed = store.call('favoriteDrawerRename', {
    accountId: 'a',
    drawerId: first.id,
    title: '新名字'
  })
  expect(renamed.id).toBe(first.id)
  expect(renamed.title).toBe('新名字')
  expect(store.call('favoriteDrawers', { accountId: 'a' }).map((entry) => entry.title)).toContain('新名字')
  // Still a hidden local container, not a regular folder.
  expect(store.call('favoriteFolders', { accountId: 'a' }).some((folder) => folder.id === first.id)).toBe(
    false
  )
  expect(() =>
    store.call('favoriteDrawerRename', {
      accountId: 'a',
      drawerId: first.id,
      title: '旅行'
    })
  ).toThrow(/同名/)
  expect(() =>
    store.call('favoriteDrawerRename', {
      accountId: 'a',
      drawerId: first.id,
      title: '另一个抽屉'
    })
  ).toThrow(/同名/)
})

it('hides pure local containers from folder lists and writeback', () => {
  const { store } = setup()
  seedFolders(store)
  const container = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '功能性训练',
    folderId: null
  })
  expect(store.call('favoriteFolders', { accountId: 'a' }).some((folder) => folder.id === container.id)).toBe(
    false
  )
  expect(store.call('favoriteDrawers', { accountId: 'a' }).map((entry) => entry.id)).toEqual([container.id])
  // Works added to the container stay local and never enter the writeback queue.
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('9'),
    folder: {
      id: container.id,
      title: container.title,
      remoteId: null,
      localOnly: true,
      managedLocally: true,
      remoteCount: 0,
      localCount: 0,
      private: true
    }
  })
  expect(store.call('favoriteWritePending', { accountId: 'a' })).toBe(0)
  expect(store.call('favoriteWritebackPending', { accountId: 'a' })).toEqual({ total: 0, items: [] })
  expect(
    store.call('favoriteStageLocalFolders', {
      accountId: 'a',
      remoteId: 'remote-a',
      folderIds: [container.id],
      includeDefault: false
    })
  ).toBe(0)
  expect(store.call('favoriteWriteOps', { accountId: 'a' })).toEqual([])
  expect(store.call('favoriteDrawers', { accountId: 'a' })[0]).toMatchObject({
    ownCount: 1,
    totalCount: 1
  })

  // A drawer backed by an existing local folder stays visible and writeable.
  const local = store.call('favoriteLocalFolderCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    id: 'local-keep',
    title: '本地夹',
    private: false,
    queueWrite: false
  })
  const existing = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '本地夹',
    folderId: local.id
  })
  expect(store.call('favoriteFolders', { accountId: 'a' }).some((folder) => folder.id === existing.id)).toBe(
    true
  )
})

it('keeps drawer grouping when a duplicate local folder record is merged', () => {
  const { store } = setup()
  seedFolders(store)
  store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '音乐',
    folderId: '8'
  })
  store.call('favoriteDrawerAddFolders', {
    accountId: 'a',
    drawerId: '8',
    folderIds: ['9007199254740993999']
  })
  const local = store.call('favoriteLocalFolderCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    id: 'local-dup',
    title: '音乐副本',
    private: false,
    queueWrite: false
  })
  // Writing back the local record links it to cloud folder '8', which merges
  // away the old local record '8'.
  store.call('favoriteLinkFolder', {
    accountId: 'a',
    folderId: local.id,
    remoteId: '8',
    title: '音乐',
    remoteCount: 1,
    private: false
  })
  const drawers = store.call('favoriteDrawers', { accountId: 'a' })
  expect(drawers).toHaveLength(1)
  expect(drawers[0]).toMatchObject({ id: local.id, title: '音乐' })
  expect(drawers[0]?.children.map((child) => child.id)).toEqual(['9007199254740993999'])
  expect(store.call('favoriteFolders', { accountId: 'a' }).some((folder) => folder.id === '8')).toBe(false)
})

it('drops child links when a folder is deleted', () => {
  const { store } = setup()
  seedFolders(store)
  const drawer = store.call('favoriteDrawerCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '功能性训练',
    folderId: null
  })
  const child = store.call('favoriteLocalFolderCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    id: 'local-child',
    title: '临时',
    private: true,
    queueWrite: false
  })
  store.call('favoriteDrawerAddFolders', {
    accountId: 'a',
    drawerId: drawer.id,
    folderIds: [child.id]
  })
  store.call('favoriteLocalFolderDelete', { accountId: 'a', folderId: child.id })
  expect(store.call('favoriteDrawers', { accountId: 'a' })[0]?.children).toEqual([])
})

it('imports collection works into a local container drawer without inflating favorites or writeback', () => {
  const { store } = setup()
  seedFolders(store)
  const imported = store.call('favoriteDrawerImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '健身合集',
    source: { kind: 'mix', id: '7300000000000000001' },
    works: [work('9000000000000000001'), work('2')]
  })
  expect(imported.added).toBe(2)
  expect(imported.skipped).toBe(0)
  expect(imported.drawer).toMatchObject({ title: '健身合集', folderCount: 0, totalCount: 2, ownCount: 2 })
  expect(imported.drawer.id).toMatch(/^local-/)
  expect(imported.drawer.source).toEqual({ kind: 'mix', id: '7300000000000000001' })
  expect(store.call('favoriteDrawerSource', { accountId: 'a', drawerId: imported.drawer.id })).toEqual({
    kind: 'mix',
    id: '7300000000000000001'
  })

  // Later pages append to the same drawer and skip duplicate works.
  const appended = store.call('favoriteDrawerImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    drawerId: imported.drawer.id,
    works: [work('9000000000000000001'), work('9000000000000000002')]
  })
  expect(appended.added).toBe(1)
  expect(appended.skipped).toBe(1)
  expect(appended.drawer.totalCount).toBe(3)
  expect(appended.drawer.source).toEqual({ kind: 'mix', id: '7300000000000000001' })
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toHaveLength(1)

  // Drawer-scoped views show imports; library-wide favorites and counts do not.
  expect(store.call('query', { ...query, source: 'favorites', folderId: imported.drawer.id }).total).toBe(3)
  expect(
    store
      .call('query', { ...query, source: 'favorites' })
      .items.map((entry) => entry.id)
      .sort()
  ).toEqual(['1', '2'])
  expect(store.call('query', { ...query, source: 'all' }).total).toBe(2)
  expect(store.call('libraryOverview', { accountId: 'a' })).toMatchObject({
    favorites: 2,
    overlap: 0
  })

  // Imports are not cloud favorites: no uncollect target and no writeback queue.
  expect(store.call('favoriteStatus', { accountId: 'a', workId: '9000000000000000001' })).toEqual({
    collected: false,
    synced: false
  })
  expect(store.call('favoriteStatus', { accountId: 'a', workId: '2' })).toEqual({
    collected: true,
    synced: true
  })
  expect(() =>
    store.call('unlikeCreate', {
      accountId: 'a',
      id: 'uncollect-import',
      workIds: ['9000000000000000001'],
      mode: 'single',
      source: 'favorites'
    })
  ).toThrow(/合集导入/)
  expect(
    store.call('favoriteStageLocalFolders', {
      accountId: 'a',
      remoteId: 'remote-a',
      folderIds: [imported.drawer.id],
      includeDefault: false
    })
  ).toBe(0)
  expect(store.call('favoriteWriteOps', { accountId: 'a' })).toEqual([])

  // The collection source stays with the drawer and disappears with it.
  store.call('favoriteDrawerDelete', { accountId: 'a', drawerId: imported.drawer.id })
  expect(store.call('favoriteDrawerSource', { accountId: 'a', drawerId: imported.drawer.id })).toBeNull()
})

it('validates collection sources on import', () => {
  const { store } = setup()
  seedFolders(store)
  expect(() =>
    store.call('favoriteDrawerImport', {
      accountId: 'a',
      remoteId: 'remote-a',
      title: '无效来源',
      source: { kind: 'mix', id: 'not-a-mix-id' },
      works: [work('9000000000000000001')]
    })
  ).toThrow(/来源/)
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toHaveLength(0)
})

it('rejects importing into a missing drawer, a cloud drawer or a duplicated title', () => {
  const { store } = setup()
  seedFolders(store)
  store.call('favoriteDrawerCreate', { accountId: 'a', remoteId: 'remote-a', title: '音乐', folderId: '8' })
  expect(() =>
    store.call('favoriteDrawerImport', {
      accountId: 'a',
      remoteId: 'remote-a',
      title: '音乐',
      works: [work('9000000000000000001')]
    })
  ).toThrow(/同名/)
  expect(() =>
    store.call('favoriteDrawerImport', {
      accountId: 'a',
      remoteId: 'remote-a',
      drawerId: '8',
      works: [work('9000000000000000001')]
    })
  ).toThrow(/本地容器/)
  expect(() =>
    store.call('favoriteDrawerImport', {
      accountId: 'a',
      remoteId: 'remote-a',
      drawerId: 'local-missing',
      works: [work('9000000000000000001')]
    })
  ).toThrow(/收藏夹已变化|抽屉已变化/)
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toHaveLength(1)
})

it('deleting an imported collection drawer deletes all its works, even shared ones', () => {
  const { store, file } = setup()
  store.call('favoriteLocalFolderCreate', {
    accountId: 'a',
    remoteId: 'remote-a',
    id: 'local-keep',
    title: '保留',
    private: true,
    queueWrite: false
  })
  store.call('favoriteConfirm', {
    accountId: 'a',
    remoteId: 'remote-a',
    work: work('7'),
    folder: {
      id: 'local-keep',
      title: '保留',
      remoteId: null,
      localOnly: true,
      managedLocally: true,
      remoteCount: 0,
      localCount: 0,
      private: true
    }
  })
  const imported = store.call('favoriteDrawerImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    title: '合集 206755',
    source: { kind: 'mix', id: '7705370644599048232' },
    works: [work('9000000000000000001'), work('7')]
  })
  expect(imported.drawer.container).toBe(true)
  expect(imported.drawer.ownCount).toBe(2)

  store.call('favoriteDrawerDelete', { accountId: 'a', drawerId: imported.drawer.id })

  expect(store.call('favoriteDrawers', { accountId: 'a' })).toEqual([])
  const folders = store.call('favoriteFolders', { accountId: 'a' })
  expect(folders.some((folder) => folder.id === imported.drawer.id)).toBe(false)
  // The unrelated folder stays, but its shared work is gone too.
  const keep = folders.find((folder) => folder.id === 'local-keep')
  expect(keep?.localCount).toBe(0)
  expect(
    store.call('query', { ...query, source: 'favorites', folderId: 'local-keep' }).items
  ).toEqual([])

  const db = new DatabaseSync(file, { readOnly: true })
  const works = db
    .prepare("SELECT id FROM works WHERE id IN ('9000000000000000001','7') ORDER BY id")
    .all() as { id: string }[]
  const items = db
    .prepare("SELECT workId FROM saved_items WHERE workId IN ('9000000000000000001','7') ORDER BY workId")
    .all() as { workId: string }[]
  const members = db
    .prepare('SELECT count(*) AS n FROM saved_members WHERE folderId=?')
    .get(imported.drawer.id) as { n: number }
  const folder = db
    .prepare('SELECT count(*) AS n FROM saved_folders WHERE id=?')
    .get(imported.drawer.id) as { n: number }
  db.close()
  expect(works).toEqual([])
  expect(items).toEqual([])
  expect(members.n).toBe(0)
  expect(folder.n).toBe(0)
})
