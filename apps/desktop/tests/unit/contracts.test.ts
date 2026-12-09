import { expect, it } from 'vitest'
import { commands, filterSchema } from '../../src/shared/contracts'

const accountId = '00000000-0000-4000-8000-000000000000'
const localFolderId = 'local-5a4c1e0e-1111-4222-8333-444455556666'

it('accepts remote and locally generated folder ids wherever a folder can be chosen', () => {
  for (const folderId of ['7234567890123456789', localFolderId]) {
    expect(filterSchema.parse({ accountId, folderId })).toMatchObject({ folderId })
    expect(() =>
      commands.favoriteSave.parse({ accountId, token: accountId, folderIds: [folderId] })
    ).not.toThrow()
    expect(() =>
      commands.aiClassifyFavorites.parse({
        accountId,
        folderIds: [folderId],
        createAiFolders: false,
        aiFolderNames: []
      })
    ).not.toThrow()
    expect(() =>
      commands.favoriteFolderRemoveWorks.parse({ accountId, folderId, workIds: ['1'] })
    ).not.toThrow()
  }
})

it('allows automatic literary classification without a selected folder', () => {
  expect(() =>
    commands.aiClassifyFavorites.parse({
      accountId,
      folderIds: [],
      createAiFolders: false,
      aiFolderNames: []
    })
  ).not.toThrow()
})

it('rejects folder ids that could not come from the local store', () => {
  expect(() =>
    commands.favoriteFolderRemoveWorks.parse({ accountId, folderId: 'bad id!', workIds: ['1'] })
  ).toThrow()
  expect(() => filterSchema.parse({ accountId, folderId: 'x'.repeat(101) })).toThrow()
})

it('validates custom video duration thresholds in milliseconds', () => {
  expect(filterSchema.parse({ accountId, durationGreaterThanMs: 90_000 })).toMatchObject({
    durationGreaterThanMs: 90_000
  })
  expect(() => filterSchema.parse({ accountId, durationGreaterThanMs: -1 })).toThrow()
  expect(() => filterSchema.parse({ accountId, durationGreaterThanMs: 86_400_001 })).toThrow()
})

it('validates the account, work, title, and URL fields passed to a video download', () => {
  expect(
    commands.downloadVideo.parse({
      accountId,
      workId: '123456789',
      title: '示例视频',
      url: 'https://v.douyinvod.com/example.mp4'
    })
  ).toMatchObject({ accountId, workId: '123456789' })
  expect(() =>
    commands.downloadVideo.parse({
      accountId: 'not-an-account',
      workId: '../video',
      title: 'x'.repeat(1001),
      url: 'https://v.douyinvod.com/example.mp4'
    })
  ).toThrow()
  expect(() =>
    commands.downloadVideo.parse({
      accountId,
      workId: '123456789',
      title: '示例视频',
      url: 'https://example.com/video.mp4'
    })
  ).toThrow()
})

it('validates media metadata and CDN URLs for work exports', () => {
  expect(
    commands.downloadWork.parse({
      accountId,
      workId: '123456789',
      mediaType: 'text',
      title: '文章',
      author: '作者',
      publishedAt: 0,
      caption: '正文',
      images: [{ url: 'https://fixture.douyinpic.com/image.svg', liveUrl: null }]
    })
  ).toMatchObject({ mediaType: 'text', caption: '正文', videos: [] })
  expect(() =>
    commands.downloadWork.parse({
      accountId,
      workId: '123456789',
      mediaType: 'gallery',
      title: '图集',
      author: '作者',
      publishedAt: 0,
      images: [{ url: 'https://example.com/image.jpg', liveUrl: null }]
    })
  ).toThrow()
})
