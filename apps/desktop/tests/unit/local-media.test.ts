import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  galleryBaseName,
  parseLocalDateFromName,
  parseLocalWorkName,
  scanLocalFolder,
  stripLocalDateFromName
} from '../../src/main/local-media'
import { Store } from '../../src/main/storage/database'
import { workIdSchema, type LocalMediaFolderEntry, type Work } from '../../src/shared/contracts'

const roots: string[] = [],
  stores: Store[] = []

function tempRoot(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix))
  roots.push(folder)
  return folder
}

function setup() {
  const root = tempRoot('mylike-local-media-test-')
  const store = new Store(join(root, 'mylike.sqlite'))
  stores.push(store)
  store.call('createAccount', { id: 'a', name: 'A' })
  store.call('bindAccount', { accountId: 'a', remoteId: 'remote-a', nickname: 'A', avatarUrl: null })
  return { root, store }
}

function touch(path: string) {
  writeFileSync(path, '')
}

function localWork(id: string, overrides: Partial<Work> = {}): Work {
  return {
    id,
    title: `本地 ${id}`,
    author: '',
    authorId: null,
    publishedAt: 1700000000,
    coverUrl: `mylike://local/cover/${id}`,
    mediaType: 'video',
    isLive: false,
    durationMs: 0,
    ...overrides
  }
}

const localId = (suffix: string) => `local-00000000-0000-0000-0000-${suffix.padStart(12, '0')}`

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.call('close', undefined)
    } catch {}
  }
  for (const root of roots.splice(0)) {
    expect(dirname(resolve(root))).toBe(resolve(tmpdir()))
    expect(basename(root)).toMatch(/^mylike-/)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

it('parses the author and id from the common file name forms', () => {
  expect(parseLocalWorkName('示例作者（example_user）-随手拍')).toEqual({
    title: '随手拍',
    author: '示例作者',
    authorId: 'example_user'
  })
  expect(parseLocalWorkName('示例作者(example_user)-随手拍')).toEqual({
    title: '随手拍',
    author: '示例作者',
    authorId: 'example_user'
  })
  // 括号后没有 `-` 分隔符：标题紧跟括号。
  expect(parseLocalWorkName('示例作者(example_user)随手拍')).toEqual({
    title: '随手拍',
    author: '示例作者',
    authorId: 'example_user'
  })
  // 只有作者和 ID，没有标题（标题由扫描回退为原文件名）。
  expect(parseLocalWorkName('示例作者(example_user)')).toEqual({
    title: '',
    author: '示例作者',
    authorId: 'example_user'
  })
  // 全角冒号 + `(@ID)` 形式。
  expect(parseLocalWorkName('示例作者：（@example_user）随手拍')).toEqual({
    title: '随手拍',
    author: '示例作者',
    authorId: 'example_user'
  })
  // `@ID 标题` 前缀，没有单独的昵称，用 ID 作为作者名。
  expect(parseLocalWorkName('@example_user 随手拍')).toEqual({
    title: '随手拍',
    author: 'example_user',
    authorId: 'example_user'
  })
  // 括号里是数字或中文等非 ID 内容时整串按标题处理。
  expect(parseLocalWorkName('X(5)')).toEqual({ title: 'X(5)', author: '', authorId: null })
  expect(parseLocalWorkName('X(10)')).toEqual({ title: 'X(10)', author: '', authorId: null })
  expect(parseLocalWorkName('只有（5）没有作者')).toEqual({
    title: '只有（5）没有作者',
    author: '',
    authorId: null
  })
  // 没有 `(id)` 时按 `作者-标题` 解析，作者 ID 为空。
  expect(parseLocalWorkName('大志 -Taishi（中文版）多体位打桩')).toEqual({
    title: 'Taishi（中文版）多体位打桩',
    author: '大志',
    authorId: null
  })
  expect(parseLocalWorkName('ranezz-19岁女大学生正是做爱的最好的状态')).toEqual({
    title: '19岁女大学生正是做爱的最好的状态',
    author: 'ranezz',
    authorId: null
  })
  expect(parseLocalWorkName('WangLL96-20261031-好屁股，嘿嘿～')).toEqual({
    title: '20261031-好屁股，嘿嘿～',
    author: 'WangLL96',
    authorId: null
  })
  expect(parseLocalWorkName('小罗的异想世界－上岸上岸，何处是岸')).toEqual({
    title: '上岸上岸，何处是岸',
    author: '小罗的异想世界',
    authorId: null
  })
  // 连字符前是日期或为空时不算作者。
  expect(parseLocalWorkName('20240502-随手拍')).toEqual({
    title: '20240502-随手拍',
    author: '',
    authorId: null
  })
  expect(parseLocalWorkName('-激情四射-标题')).toEqual({
    title: '-激情四射-标题',
    author: '',
    authorId: null
  })
  expect(parseLocalWorkName('普通名字')).toEqual({ title: '普通名字', author: '', authorId: null })
  // 实际样本。
  expect(parseLocalWorkName('不知道你说啥(_sasaahh)')).toEqual({
    title: '',
    author: '不知道你说啥',
    authorId: '_sasaahh'
  })
  expect(parseLocalWorkName('emmyy(sweeet_emmyy)favorite angle 👀🤭')).toEqual({
    title: 'favorite angle 👀🤭',
    author: 'emmyy',
    authorId: 'sweeet_emmyy'
  })
  expect(parseLocalWorkName('vkrjwjxu：（@jfbbesoxosl77）如果可以和喜欢的人做爱就好了')).toEqual({
    title: '如果可以和喜欢的人做爱就好了',
    author: 'vkrjwjxu',
    authorId: 'jfbbesoxosl77'
  })
  expect(parseLocalWorkName('@1cd0DYmqhr2833 夜里被掐着腰猛干')).toEqual({
    title: '夜里被掐着腰猛干',
    author: '1cd0DYmqhr2833',
    authorId: '1cd0DYmqhr2833'
  })
})

it('reads download-folder names in the title-first order', () => {
  expect(parseLocalWorkName('（原创）标题_-_示例站点', { titleFirst: true })).toEqual({
    title: '（原创）标题',
    author: '',
    authorId: null
  })
  expect(parseLocalWorkName('[原创] 标题 - 示例站 Tv', { titleFirst: true })).toEqual({
    title: '[原创] 标题',
    author: '',
    authorId: null
  })
  expect(parseLocalWorkName('标题-示例视频站', { titleFirst: true })).toEqual({
    title: '标题',
    author: '',
    authorId: null
  })
  expect(parseLocalWorkName('普通名字', { titleFirst: true })).toEqual({
    title: '普通名字',
    author: '',
    authorId: null
  })
  // Outside download folders the usual `作者-标题` order still applies.
  expect(parseLocalWorkName('作者-标题')).toEqual({
    title: '标题',
    author: '作者',
    authorId: null
  })
})

it('applies the title-first rule only inside download folders', async () => {
  const root = tempRoot('mylike-scan-test-')
  const download = join(root, 'vivo_browser')
  const normal = join(root, '普通目录')
  mkdirSync(download)
  mkdirSync(normal)
  touch(join(download, '（原创）标题_-_站点名.mp4'))
  touch(join(normal, '作者-标题.mp4'))
  const scanned = await scanLocalFolder(root)
  expect(scanned.works).toEqual([])
  const byTitle = new Map(scanned.children.map((child) => [child.title, child.works]))
  expect(byTitle.get('vivo_browser')?.map((work) => [work.title, work.author])).toEqual([
    ['（原创）标题', '']
  ])
  expect(byTitle.get('普通目录')?.map((work) => [work.title, work.author])).toEqual([['标题', '作者']])
  const direct = await scanLocalFolder(download)
  expect(direct.works.map((work) => [work.title, work.author])).toEqual([['（原创）标题', '']])
})

it('reads the date written in a local file name in several common formats', () => {
  expect(parseLocalDateFromName('示例作者（example_user）-随手拍_2024-05-02')).toBe(
    Math.floor(new Date(2024, 4, 2).getTime() / 1000)
  )
  expect(parseLocalDateFromName('IMG_20240502_123456')).toBe(
    Math.floor(new Date(2024, 4, 2, 12, 34, 56).getTime() / 1000)
  )
  expect(parseLocalDateFromName('2024年5月2日-随手拍')).toBe(
    Math.floor(new Date(2024, 4, 2).getTime() / 1000)
  )
  expect(parseLocalDateFromName('2024-02-31 无效日期')).toBeNull()
  expect(parseLocalDateFromName('普通名字')).toBeNull()
})

it('does not read an id suffix as the time part of a date', () => {
  expect(parseLocalDateFromName('20260909-1000000000000000001')).toBe(
    Math.floor(new Date(2026, 8, 9).getTime() / 1000)
  )
  expect(parseLocalDateFromName('20260111-1000000000000000002')).toBe(
    Math.floor(new Date(2026, 0, 11).getTime() / 1000)
  )
  expect(parseLocalDateFromName('20240501_123456')).toBe(
    Math.floor(new Date(2024, 4, 1, 12, 34, 56).getTime() / 1000)
  )
})

it('ignores numbers inside the author id when reading a local date', () => {
  expect(parseLocalDateFromName('Luofei(Luofei19971010)-20260923 .mp4')).toBe(
    Math.floor(new Date(2026, 8, 23).getTime() / 1000)
  )
  expect(parseLocalDateFromName('Luofei(Luofei19971010)-20220923-一起重温')).toBe(
    Math.floor(new Date(2022, 8, 23).getTime() / 1000)
  )
  expect(parseLocalDateFromName('@user20240501 随手拍')).toBeNull()
  expect(stripLocalDateFromName('Luofei(Luofei19971010)-20220923-一起重温')).toBe(
    'Luofei(Luofei19971010)-一起重温'
  )
})

it('strips the extracted date from the work title', () => {
  expect(stripLocalDateFromName('20260909-1000000000000000001')).toBe('1000000000000000001')
  expect(stripLocalDateFromName('example-author-20260428-2010000000000000001')).toBe(
    'example-author-2010000000000000001'
  )
  expect(stripLocalDateFromName('示例作者（example_user）-随手拍_2024-05-02')).toBe(
    '示例作者（example_user）-随手拍'
  )
  expect(stripLocalDateFromName('随手拍_20240502_123456')).toBe('随手拍')
  expect(stripLocalDateFromName('2024年5月2日-随手拍')).toBe('随手拍')
  // A name that is only a date leaves nothing to show.
  expect(stripLocalDateFromName('20240502')).toBe('')
  expect(stripLocalDateFromName('普通名字')).toBe('普通名字')
})

it('groups gallery images by name and numeric _N suffix', () => {
  expect(galleryBaseName('随手拍_2')).toEqual({ base: '随手拍', index: 2 })
  expect(galleryBaseName('随手拍')).toEqual({ base: '随手拍', index: 0 })
  expect(galleryBaseName('a_b_1')).toEqual({ base: 'a_b', index: 1 })
  expect(galleryBaseName('随手拍__16')).toEqual({ base: '随手拍', index: 16 })
  expect(galleryBaseName('a_b__1')).toEqual({ base: 'a_b', index: 1 })
})

it('scans a folder into root works, direct subfolders and grouped galleries', async () => {
  const root = tempRoot('mylike-scan-test-')
  const child = join(root, '二级文件夹')
  mkdirSync(child)
  touch(join(root, '示例作者（example_user）-随手拍.mp4'))
  touch(join(root, '示例作者（example_user）-随手拍.jpg'))
  touch(join(root, '示例作者（example_user）-随手拍_1.jpg'))
  touch(join(root, '示例作者（example_user）-随手拍_2.jpg'))
  touch(join(root, '另一张.jpg'))
  touch(join(root, '说明.txt'))
  touch(join(root, '20260909-1000000000000000001.mp4'))
  touch(join(root, '20240502.mp4'))
  touch(join(child, '子文件夹视频.mp4'))
  const scanned = await scanLocalFolder(root)
  expect(scanned.title).toBe(basename(root))
  expect(scanned.works.map((work) => `${work.kind}:${work.title}`).sort()).toEqual(
    [
      'gallery:随手拍',
      'gallery:另一张',
      'text:说明',
      'video:1000000000000000001',
      'video:未命名作品',
      'video:随手拍'
    ].sort()
  )
  const dated = scanned.works.find((work) => work.title === '1000000000000000001')!
  expect(new Date(dated.publishedAt * 1000)).toEqual(new Date(2026, 8, 9))
  const gallery = scanned.works.find((work) => work.kind === 'gallery' && work.title === '随手拍')!
  expect(gallery.imagePaths?.map((path) => basename(path))).toEqual([
    '示例作者（example_user）-随手拍.jpg',
    '示例作者（example_user）-随手拍_1.jpg',
    '示例作者（example_user）-随手拍_2.jpg'
  ])
  expect(gallery.author).toBe('示例作者')
  expect(gallery.authorId).toBe('example_user')
  expect(scanned.children).toHaveLength(1)
  expect(scanned.children[0]).toMatchObject({
    title: '二级文件夹',
    works: [{ kind: 'video', title: '子文件夹视频' }]
  })
})

it('fills author and id when names lack the dash separator or use an @ id', async () => {
  const root = tempRoot('mylike-scan-author-forms-test-')
  touch(join(root, '不知道你说啥(_sasaahh).jpg'))
  touch(join(root, 'emmyy(sweeet_emmyy)favorite angle 👀🤭.mp4'))
  touch(join(root, 'vkrjwjxu：（@jfbbesoxosl77）如果可以和喜欢的人做爱就好了.jpg'))
  touch(join(root, '@chouthur.mp4'))
  touch(join(root, 'X(5).mp4'))
  touch(join(root, 'ranezz-19岁女大学生正是做爱的最好的状态.mp4'))
  const scanned = await scanLocalFolder(root)
  const byTitle = (title: string) => scanned.works.find((work) => work.title === title)!
  const byAuthor = (author: string) => scanned.works.find((work) => work.author === author)!
  // 没有正文时标题回退为「未命名作品」，不再保留原来的 `作者(ID)`。
  expect(byAuthor('不知道你说啥')).toMatchObject({
    title: '未命名作品',
    authorId: '_sasaahh'
  })
  expect(byTitle('favorite angle 👀🤭')).toMatchObject({
    author: 'emmyy',
    authorId: 'sweeet_emmyy'
  })
  expect(byTitle('如果可以和喜欢的人做爱就好了')).toMatchObject({
    author: 'vkrjwjxu',
    authorId: 'jfbbesoxosl77'
  })
  expect(byAuthor('chouthur')).toMatchObject({ title: '未命名作品', authorId: 'chouthur' })
  expect(byTitle('X(5)')).toMatchObject({ author: '', authorId: null })
  expect(byTitle('19岁女大学生正是做爱的最好的状态')).toMatchObject({
    author: 'ranezz',
    authorId: null
  })
})

it('groups same-name videos into one video work with ordered segments', async () => {
  const root = tempRoot('mylike-scan-video-group-test-')
  touch(join(root, '示例分段视频_2.mp4'))
  touch(join(root, '示例分段视频_1.mp4'))
  touch(join(root, '示例分段视频.mp4'))
  touch(join(root, '单独视频.mp4'))
  const scanned = await scanLocalFolder(root)
  const grouped = scanned.works.find((work) => work.title === '示例分段视频')!
  expect(grouped.kind).toBe('video')
  expect(grouped.videoPaths?.map((path) => basename(path))).toEqual([
    '示例分段视频.mp4',
    '示例分段视频_1.mp4',
    '示例分段视频_2.mp4'
  ])
  expect(scanned.works.map((work) => `${work.kind}:${work.title}`).sort()).toEqual(
    ['video:示例分段视频', 'video:单独视频'].sort()
  )
})

it('groups same-name videos whose part number has no underscore', async () => {
  const root = tempRoot('mylike-scan-video-bare-suffix-test-')
  touch(join(root, '示例无下划线分段3.mp4'))
  touch(join(root, '示例无下划线分段2.mp4'))
  touch(join(root, '只有一段2.mp4'))
  touch(join(root, '20240502.mp4'))
  const scanned = await scanLocalFolder(root)
  const grouped = scanned.works.find((work) => work.title === '示例无下划线分段')!
  expect(grouped.kind).toBe('video')
  expect(grouped.videoPaths?.map((path) => basename(path))).toEqual([
    '示例无下划线分段2.mp4',
    '示例无下划线分段3.mp4'
  ])
  expect(scanned.works.map((work) => `${work.kind}:${work.title}`).sort()).toEqual(
    ['video:示例无下划线分段', 'video:只有一段2', 'video:未命名作品'].sort()
  )
})

it('merges gallery images whose file names differ only by whitespace', async () => {
  const root = tempRoot('mylike-scan-gallery-space-test-')
  touch(join(root, '示例作者(example_user)-图集标题  _1.jpg'))
  touch(join(root, '示例作者(example_user)-图集标题  _2.jpg'))
  touch(join(root, '示例作者(example_user)-图集标题_3.jpg'))
  const scanned = await scanLocalFolder(root)
  expect(scanned.works).toHaveLength(1)
  const gallery = scanned.works[0]!
  expect(gallery.kind).toBe('gallery')
  expect(gallery.title).toBe('图集标题')
  expect(gallery.author).toBe('示例作者')
  expect(gallery.authorId).toBe('example_user')
  expect(gallery.imagePaths?.map((path) => basename(path))).toEqual([
    '示例作者(example_user)-图集标题  _1.jpg',
    '示例作者(example_user)-图集标题  _2.jpg',
    '示例作者(example_user)-图集标题_3.jpg'
  ])
})

it('merges same-name gallery images split across direct subfolders into the scanned folder', async () => {
  const root = tempRoot('mylike-scan-cross-folder-gallery-test-')
  const first = join(root, '子文件夹1')
  const second = join(root, '子文件夹2')
  mkdirSync(first)
  mkdirSync(second)
  touch(join(first, '示例作者(example_user)-名字-名称_1.jpg'))
  touch(join(second, '示例作者(example_user)-名字-名称_2.jpg'))
  touch(join(first, '单独图.jpg'))
  touch(join(second, '另一个_1.jpg'))
  const scanned = await scanLocalFolder(root)
  expect(scanned.works).toHaveLength(1)
  const merged = scanned.works[0]!
  expect(merged.kind).toBe('gallery')
  expect(merged.title).toBe('名字-名称')
  expect(merged.author).toBe('示例作者')
  expect(merged.authorId).toBe('example_user')
  expect(merged.imagePaths?.map((path) => basename(path))).toEqual([
    '示例作者(example_user)-名字-名称_1.jpg',
    '示例作者(example_user)-名字-名称_2.jpg'
  ])
  // Merged images leave no duplicate work behind in either subfolder.
  expect(scanned.children.map((child) => child.title)).toEqual(['子文件夹1', '子文件夹2'])
  expect(scanned.children[0]!.works.map((work) => work.title)).toEqual(['单独图'])
  expect(scanned.children[1]!.works.map((work) => work.title)).toEqual(['另一个'])
})

it('merges videos and galleries from the same series by author, id, date and prefix', async () => {
  const root = tempRoot('mylike-scan-series-test-')
  // 同作者 + 同作者 ID + 同日期 + 同标题前缀：合并成一个多段作品。
  touch(join(root, '示例作者(example_user)-系列名-上_20261111_1.mp4'))
  touch(join(root, '示例作者(example_user)-系列名-中_20261111_2.mp4'))
  touch(join(root, '示例作者(example_user)-系列名-下_20261111_3.mp4'))
  touch(join(root, '示例作者(example_user)-图集系列-上_20261111_1.jpg'))
  touch(join(root, '示例作者(example_user)-图集系列-下_20261111_2.jpg'))
  // 作者不同、日期不同、前缀不同、前缀只有一个字符：都不合并。
  touch(join(root, '另一作者(other_user)-系列名-丙_20261111_1.mp4'))
  touch(join(root, '示例作者(example_user)-系列名-番外_20261112_1.mp4'))
  touch(join(root, '示例作者(example_user)-另一系列-甲_20261111_1.mp4'))
  touch(join(root, '示例作者(example_user)-X-甲_20261111_1.mp4'))
  touch(join(root, '示例作者(example_user)-X-乙_20261111_2.mp4'))
  const scanned = await scanLocalFolder(root)
  const video = scanned.works.find((work) => work.kind === 'video' && work.title === '系列名')!
  expect(video.videoPaths?.map((path) => basename(path))).toEqual([
    '示例作者(example_user)-系列名-上_20261111_1.mp4',
    '示例作者(example_user)-系列名-中_20261111_2.mp4',
    '示例作者(example_user)-系列名-下_20261111_3.mp4'
  ])
  expect(video.author).toBe('示例作者')
  expect(video.authorId).toBe('example_user')
  const gallery = scanned.works.find((work) => work.kind === 'gallery' && work.title === '图集系列')!
  expect(gallery.imagePaths?.map((path) => basename(path))).toEqual([
    '示例作者(example_user)-图集系列-上_20261111_1.jpg',
    '示例作者(example_user)-图集系列-下_20261111_2.jpg'
  ])
  expect(scanned.works.map((work) => `${work.kind}:${work.title}`).sort()).toEqual(
    [
      'video:系列名',
      'gallery:图集系列',
      'video:系列名-丙',
      'video:系列名-番外',
      'video:另一系列-甲',
      'video:X-甲',
      'video:X-乙'
    ].sort()
  )
})

it('imports local folders as drawers with local subfolders and plays freely without cloud writes', () => {
  const { store } = setup()
  const video = localWork(localId('1'), { durationMs: 5000 })
  const gallery = localWork(localId('2'), {
    mediaType: 'gallery',
    title: '图集',
    awemeType: 68
  })
  const childVideo = localWork(localId('3'), { durationMs: 20000 })
  const folders: LocalMediaFolderEntry[] = [
    {
      title: '本地视频夹',
      folderPath: 'C:\\Videos\\本地视频夹',
      works: [
        {
          work: video,
          kind: 'video',
          videoPath: 'C:\\Videos\\a.mp4',
          imagePaths: [],
          folderPath: 'C:\\Videos\\本地视频夹'
        },
        {
          work: gallery,
          kind: 'gallery',
          imagePaths: ['C:\\Videos\\b.jpg', 'C:\\Videos\\b_1.jpg'],
          folderPath: 'C:\\Videos\\本地视频夹'
        }
      ],
      children: [
        {
          title: '二级文件夹',
          works: [
            {
              work: childVideo,
              kind: 'video',
              videoPath: 'C:\\Videos\\二级\\c.mp4',
              imagePaths: [],
              folderPath: 'C:\\Videos\\本地视频夹\\二级文件夹'
            }
          ]
        }
      ]
    }
  ]
  const created = store.call('favoriteLocalFolderImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders
  })
  expect(created.drawers).toHaveLength(1)
  const drawer = created.drawers[0]!
  expect(drawer).toMatchObject({
    title: '本地视频夹',
    localMedia: true,
    ownCount: 2,
    totalCount: 3,
    folderCount: 1
  })
  expect(drawer.children[0]).toMatchObject({ title: '二级文件夹', localCount: 1, localOnly: true })
  // Local-media folders never appear in the favorites page list or cloud writeback.
  expect(store.call('favoriteFolders', { accountId: 'a' })).toHaveLength(0)
  expect(store.call('favoriteWritePending', { accountId: 'a' })).toBe(0)
  expect(store.call('favoriteWritebackPending', { accountId: 'a' }).total).toBe(0)
  // The app protocol can resolve the file behind each local work.
  expect(store.call('localWorkMedia', { workId: video.id })).toEqual({
    kind: 'video',
    videoPath: 'C:\\Videos\\a.mp4',
    videoPaths: ['C:\\Videos\\a.mp4'],
    imagePaths: [],
    textPath: null,
    coverPath: null
  })
  // Folder-scoped queries return the imported works with the requested sort.
  const query = {
    accountId: 'a',
    source: 'favorites' as const,
    search: '',
    mediaType: 'all' as const,
    year: null,
    month: null,
    sort: 'duration' as const,
    direction: 'desc' as const,
    offset: 0,
    limit: 60,
    folderIds: [drawer.id, ...drawer.children.map((child) => child.id)]
  }
  expect(store.call('query', query).items.map((item) => item.id)).toEqual([
    childVideo.id,
    video.id,
    gallery.id
  ])
  // Unknown durations (galleries) sort last in both directions.
  expect(store.call('query', { ...query, direction: 'asc' }).items.map((item) => item.id)).toEqual([
    video.id,
    childVideo.id,
    gallery.id
  ])
  // Removing a local subfolder clears its index but leaves the drawer intact.
  const afterChildRemoval = store.call('favoriteDrawerRemoveFolders', {
    accountId: 'a',
    drawerId: drawer.id,
    folderIds: [drawer.children[0]!.id]
  })
  expect(afterChildRemoval.children).toHaveLength(0)
  expect(store.call('localWorkMedia', { workId: childVideo.id })).toBeNull()
  // Removing the work from the local drawer drops only its local membership.
  const removed = store.call('favoriteLocalMediaRemoveWorks', {
    accountId: 'a',
    folderId: drawer.id,
    workIds: [video.id]
  })
  expect(removed.removed).toBe(1)
  expect(store.call('query', { ...query, folderIds: [drawer.id] }).items.map((item) => item.id)).toEqual([
    gallery.id
  ])
  // Deleting the drawer clears local records without touching the target removal path.
  store.call('favoriteDrawerDelete', { accountId: 'a', drawerId: drawer.id })
  expect(store.call('favoriteDrawers', { accountId: 'a' })).toHaveLength(0)
  expect(store.call('localWorkMedia', { workId: gallery.id })).toBeNull()
})

it('registers local drawer cards first and adds works later in the background', () => {
  const { store } = setup()
  const registered = store.call('localFolderRegister', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders: [{ title: '后台导入', children: ['子文件夹'] }]
  })
  expect(registered.drawers).toHaveLength(1)
  const drawer = store.call('favoriteDrawers', { accountId: 'a' })[0]!
  expect(drawer).toMatchObject({ title: '后台导入', localMedia: true, ownCount: 0, totalCount: 0 })
  expect(drawer.children).toHaveLength(1)
  expect(drawer.children[0]).toMatchObject({ title: '子文件夹', localCount: 0 })
  expect(registered.drawers[0]!.childIds).toEqual([drawer.children[0]!.id])
  const added = store.call('localFolderAddWorks', {
    accountId: 'a',
    folderId: registered.drawers[0]!.id,
    works: [
      {
        work: localWork(localId('4')),
        kind: 'video',
        videoPath: 'C:\\v\\one.mp4',
        imagePaths: [],
        folderPath: 'C:\\v'
      }
    ]
  })
  expect(added.added).toBe(1)
  expect(store.call('favoriteDrawers', { accountId: 'a' })[0]).toMatchObject({
    ownCount: 1,
    totalCount: 1
  })
})

it('accepts local work ids in commands and saves probed durations', () => {
  const id = localId('9')
  expect(workIdSchema.safeParse(id).success).toBe(true)
  expect(workIdSchema.safeParse('123456').success).toBe(true)
  expect(workIdSchema.safeParse('../bad').success).toBe(false)
  const { store } = setup()
  store.call('favoriteLocalFolderImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders: [
      {
        title: '视频',
        folderPath: 'C:\\v',
        works: [
          {
            work: localWork(id),
            kind: 'video',
            videoPath: 'C:\\v\\a.mp4',
            imagePaths: [],
            folderPath: 'C:\\v'
          }
        ],
        children: []
      }
    ]
  })
  store.call('localWorkDuration', { workId: id, durationMs: 12345 })
  expect(store.call('worksByIds', { workIds: [id] })[0]?.durationMs).toBe(12345)
})

it('resolves the original folder and incrementally syncs a local drawer with a rescan', () => {
  const { store } = setup()
  const registered = store.call('localFolderRegister', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders: [{ title: '本地视频夹', children: ['旧子文件夹'] }]
  })
  const drawerId = registered.drawers[0]!.id
  const oldChildId = registered.drawers[0]!.childIds[0]!
  const rootWork = localWork(localId('7'), { mediaType: 'gallery', title: '根图集', awemeType: 68 })
  const splitWork = localWork(localId('8'), { mediaType: 'gallery', title: '根图集_', awemeType: 68 })
  const childWork = localWork(localId('9'), { mediaType: 'gallery', title: '旧图集', awemeType: 68 })
  store.call('localFolderAddWorks', {
    accountId: 'a',
    folderId: drawerId,
    works: [
      {
        work: rootWork,
        kind: 'gallery',
        imagePaths: ['D:\\v\\图\\根_1.jpg', 'D:\\v\\图\\根_2.jpg'],
        folderPath: 'D:\\v\\图'
      },
      {
        work: splitWork,
        kind: 'gallery',
        imagePaths: ['D:\\v\\图\\根__3.jpg'],
        folderPath: 'D:\\v\\图'
      }
    ]
  })
  store.call('localFolderAddWorks', {
    accountId: 'a',
    folderId: oldChildId,
    works: [
      {
        work: childWork,
        kind: 'gallery',
        imagePaths: ['D:\\v\\图\\旧子文件夹\\图_1.jpg'],
        folderPath: 'D:\\v\\图\\旧子文件夹'
      }
    ]
  })
  expect(store.call('localFolderSource', { accountId: 'a', drawerId })).toMatchObject({
    id: drawerId,
    title: '本地视频夹',
    path: 'D:\\v\\图',
    children: [{ id: oldChildId, title: '旧子文件夹', path: 'D:\\v\\图\\旧子文件夹' }]
  })
  const result = store.call('localFolderSync', {
    accountId: 'a',
    drawerId,
    rootPath: 'D:\\v\\图',
    works: [
      {
        kind: 'gallery',
        title: '根图集',
        author: '',
        authorId: null,
        publishedAt: 1700000000,
        imagePaths: ['D:\\v\\图\\根_1.jpg', 'D:\\v\\图\\根_2.jpg', 'D:\\v\\图\\根__3.jpg']
      }
    ],
    children: [
      {
        title: '旧子文件夹',
        path: 'D:\\v\\图\\旧子文件夹',
        works: [
          {
            kind: 'gallery',
            title: '旧图集',
            author: '',
            authorId: null,
            publishedAt: 1700000000,
            imagePaths: ['D:\\v\\图\\旧子文件夹\\图_1.jpg']
          }
        ]
      },
      {
        title: '新子文件夹',
        path: 'D:\\v\\图\\新子文件夹',
        works: [
          {
            kind: 'video',
            title: '新视频',
            author: '',
            authorId: null,
            publishedAt: 1700000001,
            videoPath: 'D:\\v\\图\\新子文件夹\\新视频.mp4',
            videoPaths: ['D:\\v\\图\\新子文件夹\\新视频.mp4']
          }
        ]
      }
    ]
  })
  expect(result).toMatchObject({ added: 1, updated: 2, removed: 1 })
  expect(result.covers).toHaveLength(1)
  // The regrouped gallery keeps the old work with the largest overlap.
  expect(store.call('localWorkMedia', { workId: rootWork.id })).toMatchObject({
    imagePaths: ['D:\\v\\图\\根_1.jpg', 'D:\\v\\图\\根_2.jpg', 'D:\\v\\图\\根__3.jpg']
  })
  expect(store.call('localWorkMedia', { workId: splitWork.id })).toBeNull()
  expect(store.call('localWorkMedia', { workId: childWork.id })).toMatchObject({
    imagePaths: ['D:\\v\\图\\旧子文件夹\\图_1.jpg']
  })
  const newWorkId = result.covers[0]!.workId
  expect(newWorkId).not.toBe(rootWork.id)
  expect(store.call('localWorkMedia', { workId: newWorkId })).toMatchObject({
    kind: 'video',
    videoPath: 'D:\\v\\图\\新子文件夹\\新视频.mp4'
  })
  const drawer = store.call('favoriteDrawers', { accountId: 'a' })[0]!
  expect(drawer).toMatchObject({
    id: drawerId,
    title: '本地视频夹',
    localMedia: true,
    ownCount: 1,
    totalCount: 3
  })
  expect(drawer.children.map((child) => child.title)).toEqual(['旧子文件夹', '新子文件夹'])
  expect(drawer.children[0]!.id).toBe(oldChildId)
})

it('stores ordered video segments for a same-name video group', () => {
  const { store } = setup()
  const id = localId('11')
  store.call('favoriteLocalFolderImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders: [
      {
        title: '视频组',
        folderPath: 'C:\\v',
        works: [
          {
            work: localWork(id),
            kind: 'video',
            videoPath: 'C:\\v\\a.mp4',
            videoPaths: ['C:\\v\\a.mp4', 'C:\\v\\a_1.mp4'],
            imagePaths: [],
            folderPath: 'C:\\v'
          }
        ],
        children: []
      }
    ]
  })
  expect(store.call('localWorkMedia', { workId: id })).toEqual({
    kind: 'video',
    videoPath: 'C:\\v\\a.mp4',
    videoPaths: ['C:\\v\\a.mp4', 'C:\\v\\a_1.mp4'],
    imagePaths: [],
    textPath: null,
    coverPath: null
  })
})

it('finds a merged local work by any of its source file names', () => {
  const { store } = setup()
  const id = localId('12')
  store.call('favoriteLocalFolderImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders: [
      {
        title: '系列视频',
        folderPath: 'C:\\v',
        works: [
          {
            work: localWork(id, { title: '系列', author: '示例作者', authorId: 'example_user' }),
            kind: 'video',
            videoPath: 'C:\\v\\示例作者(example_user)-系列-上 好美 好神圣_1.mp4',
            videoPaths: [
              'C:\\v\\示例作者(example_user)-系列-上 好美 好神圣_1.mp4',
              'C:\\v\\示例作者(example_user)-系列-下 好美 好神圣_2.mp4'
            ],
            imagePaths: [],
            folderPath: 'C:\\v'
          }
        ],
        children: []
      }
    ]
  })
  const drawerId = store.call('favoriteDrawers', { accountId: 'a' })[0]!.id
  const query = {
    accountId: 'a',
    source: 'favorites' as const,
    mediaType: 'all' as const,
    year: null,
    month: null,
    sort: 'duration' as const,
    direction: 'desc' as const,
    offset: 0,
    limit: 60,
    folderIds: [drawerId]
  }
  // 合并后标题是公共前缀，搜索结果仍应能命中任意一段的原始文件名。
  expect(store.call('query', { ...query, search: '好美 好神圣' }).items.map((w) => w.id)).toEqual([id])
  expect(store.call('query', { ...query, search: '系列-下' }).total).toBe(1)
  expect(store.call('query', { ...query, search: '不存在的关键字' }).total).toBe(0)
})

it('scans Folio text formats as local text works and keeps their file path', async () => {
  const root = tempRoot('mylike-scan-text-test-')
  touch(join(root, '示例作者（example_user）-长夜.epub'))
  touch(join(root, '读书笔记.md'))
  touch(join(root, '2024-05-02-旧书籍.txt'))
  touch(join(root, '诗集.json.gz'))
  touch(join(root, '手册.pdf'))
  touch(join(root, '封面.jpg'))
  const scanned = await scanLocalFolder(root)
  const texts = scanned.works.filter((work) => work.kind === 'text')
  expect(
    texts
      .map(
        (work) =>
          `${work.title}|${work.author}|${work.authorId ?? ''}|${basename(work.textPath ?? '')}`
      )
      .sort()
  ).toEqual(
    [
      '长夜|示例作者|example_user|示例作者（example_user）-长夜.epub',
      '读书笔记|||读书笔记.md',
      '旧书籍|||2024-05-02-旧书籍.txt',
      '诗集|||诗集.json.gz',
      '手册|||手册.pdf'
    ].sort()
  )
  // A text file and a picture of the same name stay two separate works.
  expect(scanned.works.some((work) => work.kind === 'gallery')).toBe(true)
})

it('stores a local text work with its file path and syncs it by that path', async () => {
  const { store } = setup()
  const root = tempRoot('mylike-local-text-store-test-')
  const bookPath = join(root, '示例作者（example_user）-长夜.epub')
  touch(bookPath)
  const scanned = await scanLocalFolder(root)
  const id = localId('12')
  const created = store.call('favoriteLocalFolderImport', {
    accountId: 'a',
    remoteId: 'remote-a',
    folders: [
      {
        title: '书夹',
        folderPath: root,
        works: [
          {
            work: localWork(id, { mediaType: 'text', title: '长夜', author: '示例作者', coverUrl: null }),
            kind: 'text',
            textPath: bookPath,
            imagePaths: [],
            folderPath: root
          }
        ],
        children: []
      }
    ]
  })
  const drawerId = created.drawers[0]!.id
  expect(store.call('localWorkMedia', { workId: id })).toMatchObject({
    kind: 'text',
    textPath: bookPath
  })
  // The sync matches the text work by its file path, so it keeps its id.
  const sync = store.call('localFolderSync', {
    accountId: 'a',
    drawerId,
    rootPath: root,
    works: scanned.works,
    children: []
  })
  expect(sync).toMatchObject({ added: 0, updated: 1, removed: 0 })
  expect(store.call('localWorkMedia', { workId: id })).toMatchObject({
    kind: 'text',
    textPath: bookPath
  })
})
