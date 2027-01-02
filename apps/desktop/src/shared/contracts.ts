import type { HealthSnapshot } from './health'
import { z } from 'zod'
import type { RuntimeEvent } from './runtime-events'
import type { RecoveryState } from './recovery-state'
import type { TranscriptionProgress, TranscriptionResult } from './transcription'
import type { DownloadProgress } from './download'
import { appPreferencesPatchSchema, playbackPreferencesSchema, type AppPreferences } from './preferences'
import { safeMediaUrl } from './media-url'
export { playbackPreferencesSchema, shortcutKeys } from './preferences'

export const MAX_BATCH_SIZE = 1000
/** The danmaku endpoint returns at most one 32-second window per request. */
export const DANMAKU_WINDOW_MS = 32_000
/** Keeps one writeback run short enough to review and to limit continuous writes. */
export const WRITEBACK_BATCH_LIMIT = 100
/** Reuse one cloud reconciliation across consecutive writeback batches. */
export const WRITEBACK_SESSION_TTL_MS = 30 * 60_000
export const idSchema = z.string().uuid()
/** Platform work ids are numeric; local file works use `local-<uuid>`. */
export const workIdSchema = z.string().regex(/^(?:\d{1,30}|local-[0-9a-fA-F-]{36})$/)
export const isLocalWorkId = (id: string): boolean => id.startsWith('local-')
/** Folder ids are remote numeric ids or locally generated `local-<uuid>` ids. */
export const folderIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
export const filterSchema = z.object({
  accountId: idSchema,
  search: z.string().max(50_000).default(''),
  mediaType: z.enum(['all', 'video', 'gallery', 'text']).default('all'),
  durationGreaterThanMs: z.number().int().min(0).max(86_400_000).nullable().optional(),
  year: z.number().int().min(2000).max(2200).nullable().default(null),
  month: z.number().int().min(1).max(12).nullable().default(null),
  sort: z.enum(['published', 'collected', 'liked', 'digg', 'duration', 'name']).default('published'),
  /** Sort direction: desc (first click) flips to asc when the same choice is clicked again. */
  direction: z.enum(['desc', 'asc']).default('desc'),
  source: z.enum(['likes', 'favorites', 'all']).optional(),
  folderId: folderIdSchema.nullable().optional(),
  /** Match works in any of these favorite folders (union, de-duplicated). */
  folderIds: z.array(folderIdSchema).max(500).optional(),
  /** Exclude works that belong to any of these favorite folders. */
  excludeFolderIds: z.array(folderIdSchema).max(500).optional(),
  /** Match only works that belong to every one of these favorite folders (intersection). */
  intersectFolderIds: z.array(folderIdSchema).max(500).optional(),
  /**
   * 抽屉“独有内容”视图用 excludeFolderIds 排除子收藏夹；设为 true 后有关键词搜索时
   * 把被排除的子收藏夹并回搜索范围，让搜索覆盖整个抽屉。
   */
  searchIncludesExcludedFolders: z.boolean().optional()
})
export const querySchema = filterSchema.extend({
  offset: z.number().int().min(0).max(1_000_000).default(0),
  limit: z.number().int().min(1).max(120).default(60)
})
export const playbackScopeSchema = z.object({
  accountId: idSchema,
  queueId: idSchema,
  revision: z.number().int().min(0)
})
export const playbackPositionSchema = z.object({
  seconds: z.number().finite().min(0).max(86400),
  slide: z.number().int().min(0).max(1000),
  musicSeconds: z.number().finite().min(0).max(86400)
})
const queueSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('filter'), filter: filterSchema.omit({ accountId: true }) }),
  z.object({
    type: z.literal('ids'),
    source: z.enum(['likes', 'favorites']).optional(),
    ids: z.array(workIdSchema).min(1).max(100000),
    sort: z.enum(['published', 'collected', 'liked', 'digg', 'duration', 'name']).default('published'),
    direction: z.enum(['desc', 'asc']).default('desc')
  })
])
const queueModeSchema = z.enum(['sequence', 'shuffle', 'reverse'])
export type QueueMode = z.infer<typeof queueModeSchema>

const favoriteWritebackSchema = z
  .object({
    accountId: idSchema,
    folderIds: z.array(z.string().min(1).max(100)).max(1000).default([]),
    includeDefault: z.boolean().default(false)
  })
  .refine((input) => input.includeDefault || input.folderIds.length > 0)

export const commands = {
  snapshot: z.object({}),
  checkHealth: z.object({ accountId: idSchema }),
  collectionAction: z.object({
    accountId: idSchema,
    source: z.enum(['likes', 'favorites']),
    action: z.enum(['top', 'down', 'stop', 'folders', 'rescan']),
    /** When set, "folders" only syncs this local favorite folder. */
    folderId: folderIdSchema.optional()
  }),
  createAccount: z.object({ name: z.string().trim().min(1).max(40) }),
  switchAccount: z.object({ accountId: idSchema }),
  renameAccount: z.object({ accountId: idSchema, name: z.string().trim().min(1).max(40) }),
  logoutAccount: z.object({ accountId: idSchema }),
  removeAccount: z.object({ accountId: idSchema }),
  login: z.object({ accountId: idSchema }),
  probe: z.object({ accountId: idSchema }),
  releaseEngine: z.object({}),
  collectPage: z.object({ accountId: idSchema, continue: z.boolean() }),
  collectionStart: z.object({
    accountId: idSchema,
    mode: z.enum(['update', 'incremental', 'recheck', 'like-order'])
  }),
  runtimeEvents: z.object({ accountId: idSchema }),
  favoritesStart: z.object({
    accountId: idSchema,
    mode: z.enum(['sync', 'update']).optional(),
    stage: z.enum(['all', 'folders', 'folder']).optional(),
    folderId: folderIdSchema.optional()
  }),
  favoritesProbe: z.object({ accountId: idSchema }),
  favoritesControl: z.object({
    accountId: idSchema,
    taskId: idSchema,
    action: z.enum(['pause', 'resume', 'stop']),
    mode: z.enum(['sync', 'update']).optional()
  }),
  favoriteFolders: z.object({ accountId: idSchema }),
  favoriteFoldersRefresh: z.object({ accountId: idSchema }),
  favoriteFoldersReconcile: z.object({ accountId: idSchema }),
  favoriteFolderMemberships: z.object({
    accountId: idSchema,
    workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE)
  }),
  favoriteFolderWorkIds: z.object({
    accountId: idSchema,
    folderId: z.string().min(1).max(100)
  }),
  favoriteSyncToCloud: favoriteWritebackSchema,
  favoriteSyncAutoStart: favoriteWritebackSchema,
  favoriteWritebackPending: z.object({ accountId: idSchema }),
  favoriteSyncStop: z.object({}),
  favoriteFolderDiff: z.object({ accountId: idSchema, folderId: folderIdSchema }),
  favoriteFolderRemoveWorks: z.object({
    accountId: idSchema,
    folderId: folderIdSchema,
    workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE)
  }),
  favoriteFolderMoveWorks: z
    .object({
      accountId: idSchema,
      fromFolderId: folderIdSchema,
      toFolderId: folderIdSchema,
      workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE)
    })
    .refine((input) => input.fromFolderId !== input.toFolderId),
  favoriteFolderUpdateWorks: z
    .object({
      accountId: idSchema,
      fromFolderId: folderIdSchema,
      addFolderIds: z
        .array(folderIdSchema)
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length),
      removeFolderIds: z
        .array(folderIdSchema)
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length),
      workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE)
    })
    .refine(
      (input) =>
        !input.addFolderIds.includes(input.fromFolderId) &&
        !input.removeFolderIds.includes(input.fromFolderId) &&
        input.addFolderIds.every((id) => !input.removeFolderIds.includes(id))
    ),
  favoriteFolderAddWorks: z.object({
    accountId: idSchema,
    addFolderIds: z
      .array(folderIdSchema)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
    workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE)
  }),
  favoriteFolderCreateLocal: z.object({
    accountId: idSchema,
    title: z.string().trim().min(1).max(30),
    private: z.boolean()
  }),
  favoriteFolderEditLocal: z.object({
    accountId: idSchema,
    folderId: z.string().min(1).max(100),
    title: z.string().trim().min(1).max(30)
  }),
  favoriteFolderDeleteLocal: z.object({
    accountId: idSchema,
    folderId: z.string().min(1).max(100)
  }),
  favoriteDrawers: z.object({ accountId: idSchema }),
  favoriteDrawerCreate: z.object({
    accountId: idSchema,
    title: z.string().trim().min(1).max(30),
    /** Existing favorite folder to use as the drawer; omitted to create a pure local container. */
    folderId: folderIdSchema.nullable().optional()
  }),
  favoriteDrawerDelete: z.object({ accountId: idSchema, drawerId: folderIdSchema }),
  favoriteDrawerRename: z.object({
    accountId: idSchema,
    drawerId: folderIdSchema,
    title: z.string().trim().min(1).max(30)
  }),
  favoriteDrawerAddFolders: z.object({
    accountId: idSchema,
    drawerId: folderIdSchema,
    folderIds: z
      .array(folderIdSchema)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length)
  }),
  favoriteDrawerRemoveFolders: z.object({
    accountId: idSchema,
    drawerId: folderIdSchema,
    folderIds: z
      .array(folderIdSchema)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length)
  }),
  favoriteDrawerImport: z.object({
    accountId: idSchema,
    /** Douyin collection link or share text containing one. */
    link: z.string().trim().min(1).max(2000),
    /** Drawer title; omitted to use the collection name. */
    title: z.string().trim().min(1).max(30).nullable().optional()
  }),
  /** Inspects a pasted link; the starred-collections page returns its picker list. */
  favoriteMixesList: z.object({
    accountId: idSchema,
    link: z.string().trim().min(1).max(2000)
  }),
  /** Imports several collections picked from 收藏 → 合集, one drawer each. */
  favoriteDrawerImportBatch: z.object({
    accountId: idSchema,
    mixIds: z
      .array(workIdSchema)
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length),
    /** Retrying failed collections also completes drawers that stopped partway. */
    retry: z.boolean().optional()
  }),
  /** Clears a finished import notice that is waiting for the user, e.g. failures. */
  favoriteDrawerImportDismiss: z.object({ accountId: idSchema }),
  favoriteDrawerImportCancel: z.object({ accountId: idSchema }),
  /** Imports local folders picked from the file system as local drawers. */
  favoriteDrawerImportLocal: z.object({
    accountId: idSchema,
    /** Drawer title for the first picked folder; omitted to use the folder name. */
    title: z.string().trim().min(1).max(30).nullable().optional()
  }),
  /** Rescans a local-media drawer's original folder and refreshes its works. */
  favoriteDrawerUpdateLocal: z.object({ accountId: idSchema, drawerId: folderIdSchema }),
  /** Removes local works from a local-media folder without any cloud request. */
  favoriteLocalMediaRemoveWorks: z.object({
    accountId: idSchema,
    folderId: folderIdSchema,
    workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE)
  }),
  /** Saves the duration a local video reported when its metadata loaded. */
  localWorkDuration: z.object({
    accountId: idSchema,
    workId: workIdSchema,
    durationMs: z.number().int().min(0).max(86_400_000)
  }),
  /** Returns a local work's stored media paths, including every video segment. */
  localWorkMedia: z.object({ workId: workIdSchema }),
  favoriteDrawerUpdateCollection: z.object({ accountId: idSchema, drawerId: folderIdSchema }),
  favoriteFolderRenameCloud: z.object({
    accountId: idSchema,
    folderId: folderIdSchema,
    title: z.string().trim().min(1).max(30)
  }),
  favoriteFolderDeleteCloud: z.object({
    accountId: idSchema,
    folderId: folderIdSchema
  }),
  favoriteStatus: z.object({ accountId: idSchema, workId: workIdSchema }),
  favoriteEditor: playbackScopeSchema.extend({
    workId: workIdSchema,
    refresh: z.boolean().optional()
  }),
  favoriteSave: z.object({
    accountId: idSchema,
    token: idSchema,
    folderIds: z
      .array(folderIdSchema)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
    removeFolderIds: z
      .array(folderIdSchema)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length)
      .default([])
  }),
  favoriteCreateFolder: z.object({
    accountId: idSchema,
    token: idSchema,
    name: z.string().trim().min(1).max(30),
    private: z.boolean()
  }),
  aiClassifyFavorites: z
    .object({
      accountId: idSchema,
      folderIds: z
        .array(folderIdSchema)
        .max(100)
        .refine((ids) => new Set(ids).size === ids.length),
      createAiFolders: z.boolean(),
      aiFolderNames: z.array(z.string().trim().min(1).max(30)).max(30),
      onlyUnclassified: z.boolean().default(false)
    })
    .extend({ source: z.enum(['likes', 'favorites']).optional() }),
  aiSuggestFolders: z.object({
    accountId: idSchema,
    source: z.enum(['likes', 'favorites']).optional()
  }),
  aiResumeClassification: z.object({
    accountId: idSchema,
    source: z.enum(['likes', 'favorites']),
    createMissingFolders: z.boolean().default(true)
  }),
  aiImportClassificationLog: z.object({
    accountId: idSchema,
    source: z.enum(['likes', 'favorites']),
    text: z.string().min(1).max(4_000_000),
    createMissingFolders: z.boolean().default(true)
  }),
  fetchMissingCovers: z.object({ accountId: idSchema }),
  stopMissingCovers: z.object({ accountId: idSchema }),
  syncVideoDurations: z.object({ accountId: idSchema }),
  stopVideoDurationSync: z.object({ accountId: idSchema }),
  syncMissingAuthorIds: z.object({ accountId: idSchema }),
  stopMissingAuthorIds: z.object({ accountId: idSchema }),
  refreshUnavailable: z.object({ accountId: idSchema }),
  stopUnavailableRefresh: z.object({ accountId: idSchema }),
  startTailCheck: z.object({ accountId: idSchema }),
  stopTailCheck: z.object({ accountId: idSchema }),
  aiTestConnection: z.object({ provider: z.enum(['deepseek', 'siliconflow']) }),
  collectionControl: z.object({
    accountId: idSchema,
    taskId: idSchema,
    action: z.enum(['pause', 'resume', 'stop'])
  }),
  stopRequest: z.object({}),
  query: querySchema,
  libraryOverview: z.object({
    accountId: idSchema,
    year: z.number().int().min(2000).max(2200).optional()
  }),
  matchingIds: filterSchema,
  deleteLocal: z.object({ accountId: idSchema, workIds: z.array(workIdSchema).min(1).max(100000) }),
  unlikeStart: z.object({
    accountId: idSchema,
    workIds: z.array(workIdSchema).min(1).max(MAX_BATCH_SIZE),
    source: z.enum(['likes', 'favorites']).default('likes'),
    mode: z.enum(['single', 'batch'])
  }),
  unlikeControl: z.object({ accountId: idSchema, taskId: idSchema, action: z.enum(['resume', 'stop']) }),
  unlikeItems: z.object({
    accountId: idSchema,
    taskId: idSchema,
    offset: z.number().int().min(0).max(1000),
    limit: z.number().int().min(1).max(100).default(50),
    issuesOnly: z.boolean().optional()
  }),
  unlikeHistory: z.object({ accountId: idSchema }),
  unlikeVerify: z.object({ accountId: idSchema, taskId: idSchema, workId: workIdSchema }),
  queueCreate: z.object({
    accountId: idSchema,
    source: queueSourceSchema,
    mode: queueModeSchema,
    startWorkId: workIdSchema.optional()
  }),
  queueMode: z.object({ accountId: idSchema, queueId: idSchema, mode: queueModeSchema }),
  queueResume: z.object({ accountId: idSchema, queueId: idSchema }),
  queueMove: z.object({
    accountId: idSchema,
    queueId: idSchema,
    target: z.union([z.enum(['next', 'previous']), z.number().int().min(0).max(99999)])
  }),
  queueProgress: playbackScopeSchema.extend({
    position: playbackPositionSchema,
    sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
  }),
  queueEnd: playbackScopeSchema.extend({ advance: z.boolean(), position: playbackPositionSchema }),
  queueReplay: playbackScopeSchema,
  queueDismiss: playbackScopeSchema,
  cancelMedia: playbackScopeSchema,
  queueItems: z.object({
    accountId: idSchema,
    queueId: idSchema,
    offset: z.number().int().min(0).max(100000),
    limit: z.number().int().min(1).max(100).default(50)
  }),
  playbackPreferences: z.object({ preferences: playbackPreferencesSchema }),
  appPreferences: z.object({ preferences: appPreferencesPatchSchema }),
  checkDatabase: z.object({}),
  copyText: z.object({ text: z.string().max(1024) }),
  openAuthorProfile: z
    .object({
      accountId: idSchema,
      authorId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{8,200}$/)
        .optional(),
      authorUrl: z
        .string()
        .max(2048)
        .regex(/^https:\/\/[^\s]+$/)
        .optional()
    })
    .refine((value) => !!value.authorId || !!value.authorUrl, {
      message: '需要作者 ID 或作者主页链接。'
    }),
  copyDiagnostics: z.object({}),
  openReleases: z.object({}),
  openExternalUrl: z
    .object({ url: z.string().min(1).max(4096).regex(/^https?:\/\/[^\s]+$/i) }),
  checkUpdate: z.object({}),
  downloadUpdate: z.object({}),
  backup: z.object({}),
  dataInfo: z.object({ accountId: idSchema.nullable() }),
  openDataFolder: z.object({ target: z.enum(['data', 'backups', 'logs']) }),
  openCacheFolder: z.object({ kind: z.enum(['cover', 'media']) }),
  openDownloadFolder: z.object({}),
  openLogFile: z.object({
    name: z.enum([
      'cover-refresh',
      'duration-refresh',
      'author-id-refresh',
      'like-order',
      'unavailable-refresh'
    ])
  }),
  pickCoverCacheDirectory: z.object({}),
  pickMediaCacheDirectory: z.object({}),
  pickBackupDirectory: z.object({}),
  clearCoverCache: z.object({}),
  clearMediaCache: z.object({}),
  pickDownloadDirectory: z.object({}),
  pickSenseVoiceModelDirectory: z.object({}),
  senseVoiceModelStatus: z.object({}),
  downloadSenseVoiceModel: z.object({}),
  pickFolioDirectory: z.object({}),
  folioResourcesStatus: z.object({}),
  downloadFolioResources: z.object({}),
  downloadVideo: z.object({
    accountId: idSchema,
    workId: workIdSchema,
    title: z.string().max(1000),
    url: z
      .string()
      .max(16_384)
      .refine((value) => safeMediaUrl(value) !== null, '视频地址无效。')
  }),
  downloadWork: z.object({
    accountId: idSchema,
    workId: workIdSchema,
    mediaType: z.enum(['video', 'gallery', 'text']),
    title: z.string().max(20_000),
    author: z.string().max(500),
    publishedAt: z.number().int().min(0).max(4_102_444_800),
    caption: z.string().max(20_000).default(''),
    /** Optional subdirectory under the download root, created when the export starts. */
    folder: z.string().min(1).max(200).optional(),
    /** Flat places gallery images beside other exports instead of in their own folder. */
    galleryLayout: z.enum(['folder', 'flat']).optional(),
    /** Groups consecutive downloads so the UI can pause or cancel them. */
    taskId: z.string().min(1).max(100).optional(),
    videos: z
      .array(
        z
          .string()
          .max(16_384)
          .refine((value) => safeMediaUrl(value) !== null, '视频地址无效。')
      )
      .max(12)
      .default([]),
    images: z
      .array(
        z.object({
          url: z
            .string()
            .max(16_384)
            .refine((value) => safeMediaUrl(value) !== null, '图片地址无效。'),
          liveUrl: z
            .string()
            .max(16_384)
            .refine((value) => safeMediaUrl(value) !== null, '图片地址无效。')
            .nullable()
        })
      )
      .max(200)
      .default([])
  }),
  setDownloadTaskPaused: z.object({
    taskId: z.string().min(1).max(100),
    paused: z.boolean()
  }),
  cancelDownloadTask: z.object({ taskId: z.string().min(1).max(100) }),
  clearCache: z.object({ accountId: idSchema }),
  media: z.object({
    accountId: idSchema,
    workId: workIdSchema,
    playback: z.object({ queueId: idSchema, revision: z.number().int().min(0) }).optional()
  }),
  transcribeVideo: z.object({
    accountId: idSchema,
    workId: workIdSchema,
    url: z.string().max(16_384)
  }),
  comments: playbackScopeSchema.extend({
    workId: workIdSchema,
    commentId: workIdSchema.optional(),
    cursor: workIdSchema.default('0')
  }),
  danmaku: z
    .object({
      accountId: idSchema,
      workId: workIdSchema,
      token: z.string().min(1).max(4096),
      durationMs: z.number().int().min(0).max(864_000_000),
      start: z.number().int().min(0).max(864_000_000),
      end: z.number().int().min(0).max(864_000_000)
    })
    .refine((value) => value.end > value.start && value.end - value.start <= DANMAKU_WINDOW_MS, {
      message: '弹幕窗口必须不超过 32 秒。'
    }),
  theme: z.object({ theme: z.enum(['dark', 'light']) }),
  windowPresentation: z.object({ player: z.boolean() }),
  openProject: z.object({}),
  diagnostics: z.object({})
}
export type Command = keyof typeof commands
export type Query = z.infer<typeof querySchema>
export type Filter = z.infer<typeof filterSchema>
export type PlaybackPreferences = z.infer<typeof playbackPreferencesSchema>
export type PlaybackPosition = z.infer<typeof playbackPositionSchema>
export type PlaybackScope = z.infer<typeof playbackScopeSchema>
export type QueueCreate = z.infer<typeof commands.queueCreate>
export interface QueueState extends PlaybackScope {
  source?: 'likes' | 'favorites' | 'all'
  mode: QueueMode
  index: number
  total: number
  position: PlaybackPosition
  completed: boolean
  work: Work
  next: Work | null
}
export interface Account {
  id: string
  name: string
  remoteId: string | null
  nickname: string | null
  avatarUrl: string | null
  createdAt: number
  lastVerifiedAt: number | null
}
export interface Work {
  id: string
  title: string
  author: string
  authorId?: string | null
  authorUrl?: string | null
  publishedAt: number
  coverUrl: string | null
  mediaType: 'video' | 'gallery' | 'text'
  isLive: boolean
  durationMs?: number
  /** Public like count reported by the platform; null when the source did not include it. */
  diggCount?: number | null
  /** Douyin work type. 163 is an article/text work; 68 is an image gallery. */
  awemeType?: number | null
}
export interface DanmakuInfo {
  /** Total danmaku the platform reports for this work. */
  count: number
  /** Whether the platform allows danmaku on this work. */
  enabled: boolean
  /** Per-work credential the danmaku endpoint requires. */
  token: string
  /** Work duration in milliseconds, in the unit the danmaku endpoint expects. */
  durationMs: number
}
export interface DanmakuItem {
  id: string
  /** Position in the video, milliseconds. */
  timeMs: number
  text: string
  /** CSS hex color when the platform supplied one. */
  color: string | null
}
export interface DanmakuPage {
  items: DanmakuItem[]
  start: number
  end: number
  total: number
}
export interface MediaChapter {
  /** Position in the video, milliseconds. */
  timeMs: number
  title: string
  detail: string
}
/** Local mylike://media URLs for the files of a work cached on disk. */
export interface MediaLocal {
  videos?: (string | null)[]
  images?: ({ url?: string | null; liveUrl?: string | null } | null)[]
  music?: string | null
}
/** A text/EPUB file from a local folder, read by the Folio reader. */
export interface MediaTextBook {
  /** App protocol address serving the file's bytes (mylike://local/book/<workId>). */
  url: string
  /** Original file name with extension; Folio picks its reader by extension. */
  name: string
  /** Opaque version of the file (size + modification time); a change re-sets the book. */
  fingerprint: string
}
export interface Media {
  work: Work
  caption?: string
  /** Present for a local-folder text work: the source file Folio imports as a book. */
  textBook?: MediaTextBook
  videos: string[]
  /** Same-name local video segments that belong to one video work, played in order. */
  videoParts?: string[]
  images: { url: string; liveUrl: string | null }[]
  music: string | null
  chapters?: MediaChapter[]
  chapterOverview?: string
  /** Present for video works; null when the platform exposes no danmaku data. */
  danmaku?: DanmakuInfo | null
  /** Local addresses for media files already cached on disk; absent when none are cached. */
  local?: MediaLocal
}
export type CommentMediaSource = { url: string; type: 'image' | 'video' }
export interface WorkComment {
  id: string
  text: string
  author: string
  avatarUrl: string | null
  attachments: CommentMediaSource[][]
  publishedAt: number | null
  likes: number
  replies: number
}
export interface CommentPage {
  items: WorkComment[]
  nextCursor: string | null
}
export interface LibraryPage {
  items: Work[]
  total: number
  years: number[]
  /** Likes whose place in the likes list has not been recorded yet; they sort last. */
  unrankedLikes?: number
}
export interface LibraryOverview {
  metadataBytes: number
  accountId: string
  total: number
  videos: number
  galleries: number
  live: number
  recent: Work[]
  likes: number
  favorites: number
  overlap: number
  folders: number
  years: { year: number | null; count: number }[]
  /** Monthly breakdown for `year` when the overview is requested for one year. */
  months?: { month: number; count: number }[]
  authors: {
    authorId: string
    name: string
    videos: number
    galleries: number
    texts: number
    total: number
  }[]
}
export type EngineStatus = 'stopped' | 'starting' | 'ready' | 'visible' | 'failed'
export type CollectionOrigin = 'like-order' | 'rescan'
export interface CollectionTask {
  id: string
  accountId: string
  mode: 'update' | 'full' | 'incremental' | 'recheck'
  /** Which user action started this task; only meaningful for full traversals. */
  origin?: CollectionOrigin | null
  phase: 'head' | 'backfill'
  status: 'running' | 'paused' | 'stopped' | 'completed'
  cursor: string
  backfillCursor: string | null
  tailCursor?: string | null
  pages: number
  received: number
  added: number
  reason: string | null
  errorCode: string | null
  updatedAt: number
}
export interface UnlikeTask {
  id: string
  accountId: string
  source: 'likes' | 'favorites'
  mode: 'single' | 'batch'
  remoteId: string
  status: 'running' | 'paused' | 'stopped' | 'completed'
  reason: string | null
  errorCode: string | null
  createdAt: number
  updatedAt: number
  total: number
  pending: number
  inflight: number
  success: number
  failed: number
  unknown: number
}
export interface UnlikeItem {
  position: number
  workId: string
  title: string
  status: 'pending' | 'inflight' | 'success' | 'failed' | 'unknown'
  reason: string | null
  errorCode: string | null
}
export interface AiClassificationProgress {
  accountId: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  phase: string
  current: number
  total: number
  startedAt: number
  error?: string
}
export interface AiClassificationResult {
  classified: number
  failed: number
  failedItems: { workId: string; category: string; reason: string }[]
  foldersCreated: number
  foldersUsed: number
  unmatched: number
  folderCounts: { title: string; count: number }[]
}
export interface FavoriteSyncLast {
  status: 'completed' | 'stopped' | 'failed'
  message: string | null
  at: number
}
export interface FavoriteSyncProgress {
  phase: 'checking' | 'writing' | 'waiting'
  /** Operations completed in the current batch. */
  current: number
  /** Operations in the current batch (0 while the cloud folder is being checked). */
  total: number
  /** Pending operations across the account. */
  remaining: number
  /** Operations still queued for the current writeback scope. */
  scopeRemaining: number
  startedAt: number
  /** Set while waiting for the next batch. */
  nextBatchAt: number | null
  /** Estimated completion time, or null when auto-continue is off. */
  estimatedFinishAt: number | null
  autoContinue: boolean
  batchIntervalSec: number
  /** 1-based batch number of the current run. */
  batch: number
}
export interface CoverRefreshProgress {
  accountId: string
  current: number
  total: number
  updated: number
  failed: number
  status: 'running' | 'paused'
  pauseReason: 'verification' | 'limited' | 'manual' | 'interrupted' | null
}
export interface DataMaintenanceFailureReason {
  reason: string
  count: number
}
export interface DurationRefreshProgress {
  accountId: string
  current: number
  total: number
  updated: number
  failed: number
  status: 'running' | 'paused'
  pauseReason: 'verification' | 'limited' | 'manual' | 'interrupted' | null
  stopping: boolean
}
export interface DurationRefreshCheckpoint {
  accountId: string
  workIds: string[]
  nextIndex: number
  updated: number
  failed: number
  lastRequestAt: number
  pauseReason: 'verification' | 'limited' | 'manual' | null
}
/** Works missing detail fields (works marked unavailable are excluded). */
export interface AuthorIdRefreshStats {
  /** Works missing at least one detail field. */
  total: number
  /** Works whose author ID is missing or invalid. */
  authorId: number
  /** Works without a cover URL. */
  cover: number
  /** Videos without a duration. */
  duration: number
  /** Works without a like count. */
  diggCount: number
}
export interface AuthorIdRefreshProgress {
  accountId: string
  current: number
  total: number
  updated: number
  failed: number
  status: 'running' | 'paused'
  pauseReason: 'verification' | 'limited' | 'manual' | 'interrupted' | null
  stopping: boolean
}
export interface AuthorIdRefreshCheckpoint {
  accountId: string
  workIds: string[]
  nextIndex: number
  updated: number
  failed: number
  lastRequestAt: number
  pauseReason: 'verification' | 'limited' | 'manual' | null
}
export interface CoverRefreshCheckpoint {
  accountId: string
  workIds: string[]
  nextIndex: number
  updated: number
  failed: number
  lastRequestAt: number
  pauseReason: 'verification' | 'limited' | 'manual' | null
}
/** Works locally marked as unavailable whose reachability can be rechecked. */
export interface UnavailableRefreshStats {
  total: number
}
export interface UnavailableRefreshProgress {
  accountId: string
  current: number
  total: number
  updated: number
  stillUnavailable: number
  failed: number
  status: 'running' | 'paused'
  pauseReason: 'verification' | 'limited' | 'manual' | 'interrupted' | null
  stopping: boolean
}
export interface UnavailableRefreshCheckpoint {
  accountId: string
  workIds: string[]
  nextIndex: number
  updated: number
  stillUnavailable: number
  failed: number
  lastRequestAt: number
  pauseReason: 'verification' | 'limited' | 'manual' | null
}
/** Works without a recorded like order position that are still visible. */
export interface TailCheckStats {
  total: number
}
export interface TailCheckProgress {
  accountId: string
  current: number
  total: number
  unavailable: number
  failed: number
  status: 'running' | 'paused'
  pauseReason: 'verification' | 'limited' | 'manual' | 'interrupted' | null
  stopping: boolean
}
export interface TailCheckCheckpoint {
  accountId: string
  workIds: string[]
  nextIndex: number
  unavailable: number
  failed: number
  lastRequestAt: number
  pauseReason: 'verification' | 'limited' | 'manual' | null
}
export type UpdateInstallKind = 'installer' | 'portable' | 'archive'
export interface AppUpdateInfo {
  current: string
  latest: string | null
  available: boolean
  url: string
  assetName: string | null
  assetUrl: string | null
  assetSize: number | null
  installKind: UpdateInstallKind
  checkedAt: number
  error: string | null
}
export type UpdateDownloadState = 'downloading' | 'installing' | 'done' | 'failed'
export interface UpdateDownloadProgress {
  state: UpdateDownloadState
  assetName: string
  receivedBytes: number
  totalBytes: number | null
  message: string | null
}
export interface SenseVoiceModelStatus {
  /** Effective model directory: the custom path when set, otherwise the managed default. */
  directory: string
  installed: boolean
  missing: string[]
  /** Approximate download size of the model files in bytes. */
  sizeBytes: number
}
export type SenseVoiceDownloadState = 'downloading' | 'done' | 'failed'
export interface SenseVoiceDownloadProgress {
  state: SenseVoiceDownloadState
  receivedBytes: number
  totalBytes: number
  message: string | null
}
export interface FolioResourcesStatus {
  /** Effective resource directory: the custom path when set, otherwise the managed default. */
  directory: string
  installed: boolean
  missing: string[]
  /** Download size of the resource archive in bytes. */
  sizeBytes: number
  /** True when the app itself ships the reader files (development builds and end-to-end tests). */
  bundled: boolean
}
export type FolioDownloadState = 'downloading' | 'done' | 'failed'
export interface FolioDownloadProgress {
  state: FolioDownloadState
  receivedBytes: number
  totalBytes: number
  message: string | null
}
export interface Snapshot {
  update?: AppUpdateInfo | null
  aiClassification: AiClassificationProgress | null
  /** AI assignments saved but not yet applied locally, per source. */
  aiPendingAssignments: { likes: number; favorites: number }
  coverRefresh: CoverRefreshProgress | null
  durationRefresh: DurationRefreshProgress | null
  authorIdRefresh: AuthorIdRefreshProgress | null
  /** Field breakdown of works still missing detail fields for the active account. */
  authorIdRefreshStats: AuthorIdRefreshStats | null
  unavailableRefresh: UnavailableRefreshProgress | null
  /** Works the detail endpoint reported as unavailable for the active account. */
  unavailableRefreshStats: UnavailableRefreshStats | null
  tailCheck: TailCheckProgress | null
  /** Visible works without a recorded like order position for the active account. */
  tailCheckStats: TailCheckStats | null
  favoriteWritePending: number
  favoriteSync: FavoriteSyncProgress | null
  favoriteSyncLast: FavoriteSyncLast | null
  health?: HealthSnapshot | null
  recovery?: RecoveryState[]
  accessChecks?: { accountId: string; operation: string; at: number }[]
  favorites: FavoritesTask | null
  favoritesUpdate?: FavoritesTask | null
  favoritesActivity: 'requesting' | 'waiting' | 'recycling' | 'confirming' | 'cooling' | 'probing' | null
  accounts: Account[]
  activeAccountId: string | null
  theme: 'dark' | 'light'
  engine: { status: EngineStatus; accountId: string | null }
  authentication: {
    accountId: string
    kind: 'login' | 'verification'
    status: 'waiting' | 'checking' | 'failed'
    code?: string | null
    retryAt?: number
    message: string
  } | null
  busy: boolean
  collection: CollectionTask | null
  collectionActivity: 'requesting' | 'waiting' | 'recycling' | 'confirming' | 'cooling' | 'probing' | null
  /** Timing and size estimate for the running likes collection; null when idle. */
  collectionProgress?: {
    startedAt: number
    /** Average milliseconds per completed page over recent pages; null until two pages finish. */
    pageMs: number | null
    /** Estimated total pages; null when no estimate is available. */
    estimatedPages: number | null
  } | null
  unlike: UnlikeTask | null
  /** Running or recently finished background collection import for this account. */
  drawerImport?: DrawerImportProgress | null
  libraryRevision: number
  playback: QueueState | null
  playbackPreferences: PlaybackPreferences
  appPreferences: AppPreferences
  version: string
}
export interface PageResult {
  received: number
  added: number
  hasMore: boolean
  cursor: string
}
export interface Diagnostics {
  electron: string
  chromium: string
  node: string
  sqlite: string
  packaged: boolean
  processes: { type: string; memoryMB: number }[]
}
export interface MediaCacheInfo {
  bytes: number
  works: number
  videos: number
  galleries: number
  texts: number
  folder: string
  limitBytes: number
}
export interface DataInfo {
  folder: string
  backupsFolder: string
  metadataBytes: number
  backupsBytes: number
  backupsCount: number
  coverCacheBytes: number
  mediaCache: MediaCacheInfo
  /** Likes without a place in the likes list after a complete traversal. */
  unfillableLikes: number
}
export interface FavoriteFolder {
  id: string
  remoteId?: string | null
  localOnly?: boolean
  managedLocally?: boolean
  /** Folder belongs to a local media drawer and is never written back to the cloud. */
  localMedia?: boolean
  title: string
  remoteCount: number
  /** Cloud works the latest listing actually returned; differs from remoteCount when works are unavailable. */
  remoteReadCount?: number | null
  localCount: number
  /** Local members still visible on the platform; unavailable works are excluded. */
  visibleLocalCount?: number
  /** Local operations not yet written back to the cloud for this folder. */
  pendingWrites?: number
  private?: boolean
  coverUrl?: string | null
}
/** A work scanned from a local folder, ready to be stored by the database worker. */
export interface LocalMediaWorkEntry {
  work: Work
  kind: 'video' | 'gallery' | 'text'
  videoPath?: string | null
  /** All video files of a same-name video group, in playback order. */
  videoPaths?: string[]
  imagePaths: string[]
  /** The EPUB/text/markdown file of a text work. */
  textPath?: string | null
  coverPath?: string | null
  folderPath: string
}
export interface LocalMediaFolderEntry {
  title: string
  folderPath: string
  works: LocalMediaWorkEntry[]
  children: { title: string; works: LocalMediaWorkEntry[] }[]
}
/** A text work standing for its folder: its title and author draw a Folio-style book cover. */
export interface FolderTextCover {
  title: string
  author: string
}
export interface FavoriteDrawerChild {
  id: string
  title: string
  localCount: number
  localOnly?: boolean
  coverUrl?: string | null
  /** First text work in the child folder, when it has no picture cover to show instead. */
  textCover?: FolderTextCover | null
}
/** Progress of a background import of a Douyin collection into a drawer. */
export interface DrawerImportProgress {
  /** Identity of this import run, so a dialog can follow the run it started. */
  id: string
  accountId: string
  /** Whether this run creates a new drawer or refreshes an imported one. */
  mode?: 'import' | 'update'
  phase: 'resolving' | 'importing' | 'completed' | 'failed' | 'cancelled'
  /** Collection pages fetched so far; 0 while the link is being resolved. */
  page: number
  /** Works saved into the drawer so far. */
  imported: number
  /** Works skipped because the drawer already had them. */
  skipped: number
  /** Drawer title once the collection name is known. */
  title: string
  /** Drawer id once the first page was saved. */
  drawerId: string | null
  /** Outcome or error text for terminal phases. */
  message: string | null
  /** Present while importing several collections picked from 收藏 → 合集. */
  batch?: DrawerImportBatchProgress | null
  /** Collections that could not be imported; kept so the user can retry them. */
  failures?: DrawerImportFailure[]
}
export interface DrawerImportBatchProgress {
  /** 1-based index of the collection being imported in this run. */
  index: number
  total: number
  /** Collections fully imported / skipped as already imported / failed so far. */
  succeeded: number
  skippedCollections: number
  failed: number
  /** Works added across the collections finished in this run. */
  added: number
}
export interface DrawerImportFailure {
  mixId: string
  title: string
  message: string
}
/** A collection starred by the account, as listed under 收藏 → 合集. */
export interface FavoriteMixSummary {
  mixId: string
  title: string
  author: string
  coverUrl: string | null
  /** Episodes the collection currently contains (updated_to_episode). */
  episodeCount: number
  playCount: number
  /** Local drawer already imported from this collection, when one exists. */
  importedDrawerId?: string | null
}
/** Outcome of inspecting a pasted drawer import link. */
export type FavoriteImportLinkState =
  | { kind: 'single' }
  | { kind: 'favoriteMixes'; mixes: FavoriteMixSummary[] }
  | { kind: 'invalid'; reason: string }
/**
 * A drawer inside the local 收藏柜: it groups favorite folders and keeps its
 * own works as the ones not covered by any child folder.
 */
export interface FavoriteDrawer {
  /** The drawer folder's own id (an existing favorite folder or a local container). */
  id: string
  title: string
  coverUrl: string | null
  /** Latest cover from the drawer folder itself, ignoring child folders. */
  ownCoverUrl?: string | null
  folderCount: number
  /** Works own to the drawer, excluding those covered by its child folders. */
  ownCount: number
  /** Works across the drawer and all child folders, de-duplicated. */
  totalCount: number
  /** Douyin collection this drawer was imported from, when known. */
  source?: { kind: 'mix'; id: string } | null
  /** Contains works imported from a Douyin collection (drawer import). */
  importedContent?: boolean
  /** Local-only container created for the drawer itself (new drawer or link import). */
  container?: boolean
  /** Drawer created from local folders; hides cloud-only actions such as downloads. */
  localMedia?: boolean
  /** First text work of the drawer folder itself, when it has no picture cover. */
  textCover?: FolderTextCover | null
  children: FavoriteDrawerChild[]
}
export interface PendingFavoriteWrite {
  kind: 'favorite-add' | 'folder-add' | 'folder-remove' | 'folder-create'
  folderId: string | null
  folderTitle: string | null
  workId: string | null
  workTitle: string | null
  author: string | null
  coverUrl: string | null
  /** Already in favorite_write_ops; false means it will be staged during writeback. */
  queued: boolean
}
/** Read-only comparison between a local favorite folder and its cloud copy. */
export interface FavoriteFolderDiff {
  folderId: string
  title: string
  localOnly: boolean
  /** False when cloud rows are unreadable or the list count mismatches the folder total. */
  complete: boolean
  /** Cloud rows that could not be parsed; they are excluded from both sides. */
  skipped: number
  /** Local members still visible on the platform; unavailable works are excluded. */
  localCount: number
  remoteCount: number
  /** Count reported by the latest cloud folder listing. */
  expectedRemoteCount?: number
  /** Local works the cloud folder lacks; an explicit writeback adds them. */
  add: Work[]
  /** Cloud works missing locally; writeback never deletes them. */
  remoteOnly: Work[]
  /** True when a list was capped for the IPC payload; counts stay exact. */
  truncated: boolean
  checkedAt: number
}
export interface FavoriteEditor {
  token: string
  accountId: string
  workId: string
  collected: boolean
  localCount: number
  folders: FavoriteFolder[]
  /** Folders that already contain this work. */
  folderIds: string[]
}
export interface FavoritesTask {
  id: string
  accountId: string
  stage: 'all' | 'folders' | 'folder'
  folderId: string | null
  /** Display title of the folder currently being verified, when known. */
  folderTitle?: string | null
  cursor: string
  status: 'running' | 'paused' | 'stopped' | 'completed' | 'partial'
  mode?: 'sync' | 'update'
  skipped?: number
  incomplete?: number
  foldersDeferred?: number
  issues?: { folderId: string; title: string; reason: string; errorCode: string }[]
  pages: number
  received: number
  added: number
  foldersDone: number
  foldersTotal: number
  reason: string | null
  errorCode: string | null
  updatedAt: number
}
export interface Outputs {
  appPreferences: AppPreferences
  checkDatabase: { ok: boolean; checkedAt: number; issues: number }
  copyText: null
  openAuthorProfile: null
  copyDiagnostics: null
  openReleases: null
  openExternalUrl: null
  checkUpdate: AppUpdateInfo
  downloadUpdate: null
  favoritesStart: FavoritesTask
  favoritesProbe: { stage: string; count: number; skipped: number; hasMore: boolean }
  favoritesControl: FavoritesTask
  favoriteFolders: FavoriteFolder[]
  favoriteFoldersRefresh: FavoriteFolder[]
  favoriteFoldersReconcile: { folders: FavoriteFolder[]; removed: number; unlinked: number }
  favoriteFolderMemberships: { folderId: string; count: number }[]
  favoriteFolderWorkIds: string[]
  favoriteSyncToCloud: {
    synced: number
    remaining: number
    scopeRemaining: number
    skipped: number
    skippedItems: { workId: string; kind: string; reason: string }[]
    truncated: boolean
  }
  favoriteWritebackPending: { total: number; items: PendingFavoriteWrite[] }
  favoriteSyncAutoStart: { started: true }
  favoriteSyncStop: null
  favoriteFolderDiff: FavoriteFolderDiff
  favoriteFolderRemoveWorks: { folderId: string; folderTitle: string; removed: number }
  favoriteFolderMoveWorks: {
    fromFolderId: string
    fromFolderTitle: string
    toFolderId: string
    toFolderTitle: string
    moved: number
    cloudSync: boolean
  }
  favoriteFolderUpdateWorks: {
    fromFolderTitle: string
    addedFolderTitles: string[]
    removedFolderTitles: string[]
    updated: number
    cloudSync: boolean
  }
  favoriteFolderAddWorks: {
    added: number
    folderTitles: string[]
    cloudSync: boolean
  }
  favoriteFolderCreateLocal: FavoriteFolder
  favoriteFolderEditLocal: FavoriteFolder
  favoriteFolderDeleteLocal: { folderId: string; title: string; localCount: number }
  favoriteDrawers: FavoriteDrawer[]
  favoriteDrawerCreate: FavoriteDrawer
  favoriteDrawerDelete: { drawerId: string; title: string }
  favoriteDrawerRename: FavoriteDrawer
  favoriteDrawerAddFolders: FavoriteDrawer
  favoriteDrawerRemoveFolders: FavoriteDrawer
  favoriteDrawerImport: { started: true; id: string }
  favoriteDrawerImportLocal: { drawers: FavoriteDrawer[]; cancelled: boolean }
  favoriteDrawerUpdateLocal: { started: true }
  favoriteLocalMediaRemoveWorks: { folderId: string; removed: number }
  localWorkDuration: null
  localWorkMedia: {
    kind: 'video' | 'gallery'
    videoPath: string | null
    videoPaths: string[]
    imagePaths: string[]
    coverPath: string | null
  } | null
  favoriteMixesList: FavoriteImportLinkState
  favoriteDrawerImportBatch: { started: true; id: string }
  favoriteDrawerImportDismiss: null
  favoriteDrawerImportCancel: null
  favoriteDrawerUpdateCollection: { started: true; id: string }
  favoriteFolderRenameCloud: FavoriteFolder
  favoriteFolderDeleteCloud: { folderId: string; title: string; localCount: number }
  favoriteStatus: { collected: boolean; synced: boolean }
  favoriteEditor: FavoriteEditor
  favoriteSave: { collected: true; foldersAdded: number }
  favoriteCreateFolder: FavoriteFolder
  checkHealth: HealthSnapshot
  collectionAction: null
  aiClassifyFavorites: {
    classified: number
    failed: number
    failedItems: { workId: string; category: string; reason: string }[]
    foldersCreated: number
    foldersUsed: number
    unmatched: number
    folderCounts: { title: string; count: number }[]
  }
  aiResumeClassification: AiClassificationResult
  aiImportClassificationLog: AiClassificationResult
  aiSuggestFolders: { folderNames: string[] }
  fetchMissingCovers: {
    total: number
    updated: number
    failed: number
    failureReasons: DataMaintenanceFailureReason[]
    deferred: number
    needsVerification: boolean
    stopped: boolean
  }
  stopMissingCovers: null
  syncVideoDurations: {
    total: number
    updated: number
    failed: number
    failureReasons: DataMaintenanceFailureReason[]
    deferred: number
    needsVerification: boolean
    stopped: boolean
  }
  stopVideoDurationSync: null
  syncMissingAuthorIds: {
    total: number
    updated: number
    failed: number
    failureReasons: DataMaintenanceFailureReason[]
    deferred: number
    needsVerification: boolean
    stopped: boolean
  }
  stopMissingAuthorIds: null
  refreshUnavailable: {
    total: number
    updated: number
    stillUnavailable: number
    failed: number
    failureReasons: DataMaintenanceFailureReason[]
    deferred: number
    needsVerification: boolean
    stopped: boolean
  }
  stopUnavailableRefresh: null
  startTailCheck: {
    total: number
    unavailable: number
    failed: number
    failureReasons: DataMaintenanceFailureReason[]
    deferred: number
    needsVerification: boolean
    stopped: boolean
  }
  stopTailCheck: null
  aiTestConnection: null
  snapshot: Snapshot
  createAccount: Account
  switchAccount: null
  renameAccount: Account
  logoutAccount: null
  removeAccount: null
  login: { status: 'valid' | 'window' } | null
  probe: Account
  releaseEngine: null
  collectPage: PageResult
  runtimeEvents: RuntimeEvent[]
  collectionStart: CollectionTask
  collectionControl: CollectionTask
  stopRequest: null
  query: LibraryPage
  libraryOverview: LibraryOverview
  matchingIds: string[]
  deleteLocal: { removed: number }
  unlikeStart: UnlikeTask
  unlikeControl: UnlikeTask
  unlikeItems: { items: UnlikeItem[]; total: number }
  unlikeHistory: UnlikeTask[]
  unlikeVerify: UnlikeTask
  queueCreate: QueueState
  queueMode: QueueState
  queueResume: QueueState
  queueMove: QueueState
  queueProgress: QueueState
  queueEnd: QueueState
  queueReplay: QueueState
  queueDismiss: QueueState
  cancelMedia: null
  queueItems: { items: { index: number; work: Work }[]; total: number }
  playbackPreferences: PlaybackPreferences
  backup: { fileName: string }
  dataInfo: DataInfo
  openDataFolder: null
  openCacheFolder: null
  openDownloadFolder: null
  openLogFile: null
  pickCoverCacheDirectory: string | null
  pickMediaCacheDirectory: string | null
  pickBackupDirectory: string | null
  clearCoverCache: null
  clearMediaCache: null
  pickDownloadDirectory: string | null
  pickSenseVoiceModelDirectory: string | null
  senseVoiceModelStatus: SenseVoiceModelStatus
  downloadSenseVoiceModel: null
  pickFolioDirectory: string | null
  folioResourcesStatus: FolioResourcesStatus
  downloadFolioResources: null
  downloadVideo: { fileName: string }
  downloadWork: { fileNames: string[] }
  setDownloadTaskPaused: null
  cancelDownloadTask: null
  clearCache: null
  media: Media
  transcribeVideo: TranscriptionResult
  comments: CommentPage
  danmaku: DanmakuPage
  theme: null
  windowPresentation: null
  openProject: null
  diagnostics: Diagnostics
}
export type Result<T> =
  { ok: true; data: T } | { ok: false; error: { code: string; message: string; retryAt?: number } }
export interface TopControlsVisibility {
  player: boolean
  window: boolean
  maximized: boolean
}
export interface DesktopAPI {
  invoke<K extends Command>(command: K, input: z.input<(typeof commands)[K]>): Promise<Result<Outputs[K]>>
  controlWindow(action: 'minimize' | 'toggle-maximize' | 'close'): Promise<void>
  onChanged(callback: () => void): () => void
  onTopControlsVisibility(callback: (visibility: TopControlsVisibility) => void): () => void
  onTranscriptionProgress(callback: (progress: TranscriptionProgress) => void): () => void
  onDownloadProgress(callback: (progress: DownloadProgress) => void): () => void
  onDrawerImportProgress(callback: (progress: DrawerImportProgress) => void): () => void
  onUpdateProgress(callback: (progress: UpdateDownloadProgress) => void): () => void
  onSenseVoiceProgress(callback: (progress: SenseVoiceDownloadProgress) => void): () => void
  onFolioProgress(callback: (progress: FolioDownloadProgress) => void): () => void
  onBeforeQuit(callback: () => Promise<void>): () => void
}
