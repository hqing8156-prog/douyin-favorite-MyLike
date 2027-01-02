import { z } from 'zod'

export const shortcutKeys = [
  'Space',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((key) => `Key${key}` as `Key${Uppercase<string>}`),
  'BracketLeft',
  'BracketRight',
  'Backslash',
  'Comma',
  'Period',
  'Home',
  'End',
  'None'
] as const
const keySchema = z.enum(shortcutKeys)
export const shortcutActions = {
  playPause: { label: '播放 / 暂停', key: 'Space', group: '播放' },
  previous: { label: '上一条 / PageUp', key: 'ArrowUp', group: '播放' },
  next: { label: '下一条 / PageDown', key: 'ArrowDown', group: '播放' },
  seekBack: { label: '快退 / 上一张（图集）', key: 'ArrowLeft', group: '播放' },
  seekForward: { label: '快进 / 下一张（图集）', key: 'ArrowRight', group: '播放' },
  fullscreen: { label: '全屏', key: 'KeyF', group: '界面' },
  mute: { label: '静音', key: 'KeyN', group: '声音与倍速' },
  continuous: { label: '切换连播', key: 'KeyA', group: '播放' },
  unlike: { label: '取消当前条目点赞', key: 'KeyZ', group: '作品' },
  favorite: { label: '收藏 / 取消收藏（当前作品）', key: 'KeyS', group: '作品' },
  favoriteFolders: { label: '选择收藏夹（当前作品）', key: 'KeyD', group: '作品' },
  rateCycle: { label: '倍速循环（0.75x–2x）', key: 'None', group: '声音与倍速' },
  rateDown: { label: '倍速减 0.1x', key: 'BracketLeft', group: '声音与倍速' },
  rateUp: { label: '倍速加 0.1x', key: 'BracketRight', group: '声音与倍速' },
  rateReset: { label: '倍速切回 1x / 恢复原倍速', key: 'Backslash', group: '声音与倍速' },
  original: { label: '查看评论', key: 'None', group: '作品' },
  queue: { label: '播放列表', key: 'KeyQ', group: '界面' },
  clean: { label: '清屏 / 退出清屏', key: 'KeyH', group: '界面' }
} as const
export type ShortcutAction = keyof typeof shortcutActions
const shortcutShape = Object.fromEntries(
  Object.entries(shortcutActions).map(([id, action]) => [id, keySchema.default(action.key)])
) as { [K in ShortcutAction]: z.ZodDefault<typeof keySchema> }
export const playbackRates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3]
export const playbackPreferencesSchema = z
  .object({
    shortcutVersion: z.literal(2).default(2),
    volume: z.number().min(0).max(1).default(0.7),
    musicVolume: z.number().min(0).max(1).default(0.7),
    captionExpansionMode: z.enum(['overlay', 'side']).default('overlay'),
    /** Text works: single = one scrolling article sheet, double = the Folio two-page book. */
    textDisplay: z.enum(['single', 'double']).default('single'),
    /** Width of the expanded caption overlay, dragged from the 收起 column. */
    captionOverlayWidth: z.number().min(320).max(2000).default(900),
    /** Text height of the expanded caption overlay. 0 keeps the automatic height. */
    captionOverlayHeight: z.number().min(0).max(4000).default(0),
    speed: z.number().min(0.5).max(3).default(1),
    continuous: z.boolean().default(true),
    autoplay: z.boolean().default(true),
    wheelNavigation: z.boolean().default(true),
    pauseOnBlur: z.boolean().default(false),
    /**
     * Keep the comments panel open (or closed) across works. Off restores the default
     * where every work switch closes it.
     */
    keepCommentsPanel: z.boolean().default(false),
    /** Keep the favorite folder bar open (or closed) across works. */
    keepFavoritePanel: z.boolean().default(false),
    /** Show the danmaku layer over videos. */
    danmaku: z.boolean().default(true),
    danmakuOpacity: z.number().min(0.2).max(1).default(0.8),
    /** Danmaku font size in px. */
    danmakuFontSize: z.number().int().min(12).max(36).default(20),
    danmakuBold: z.boolean().default(true),
    danmakuSpeed: z.number().min(0.5).max(2).default(1),
    /** Fraction of the video height the danmaku occupies (0.1–1). */
    danmakuRegion: z.number().min(0.1).max(1).default(0.5),
    /** Side of the player where the queue list expands. */
    queuePanelSide: z.enum(['left', 'right']).default('right'),
    seekStep: z.number().int().min(1).max(60).default(1),
    shortcuts: z.object(shortcutShape).prefault({})
  })
  .refine((value) => {
    const keys = Object.values(value.shortcuts).filter((key) => key !== 'None')
    return new Set(keys).size === keys.length
  }, '快捷键不能重复。')
export type PlaybackPreferences = z.infer<typeof playbackPreferencesSchema>

const legacyDefaults: Partial<Record<ShortcutAction, string>> = {
  previous: 'KeyP',
  next: 'KeyN',
  mute: 'KeyM',
  queue: 'KeyL',
  original: 'KeyC',
  unlike: 'KeyU'
}
/** Upgrade shipped defaults; preserve supported custom bindings and discard removed actions. */
export function readPlaybackPreferences(raw: unknown): PlaybackPreferences {
  if (!raw || typeof raw !== 'object') return playbackPreferencesSchema.parse(raw)
  const value = raw as Record<string, unknown>
  const previous =
    value.shortcuts && typeof value.shortcuts === 'object' ? (value.shortcuts as Record<string, unknown>) : {}
  const shortcuts: Record<string, unknown> = {}
  for (const id of Object.keys(shortcutActions) as ShortcutAction[]) {
    const key = previous[id]
    if (key !== undefined && (value.shortcutVersion === 2 || key !== legacyDefaults[id]))
      shortcuts[id] = key === 'Escape' ? 'None' : key
  }
  const used = new Set(Object.values(shortcuts).filter((key) => key !== 'None'))
  for (const [id, action] of Object.entries(shortcutActions)) {
    if (shortcuts[id] !== undefined) continue
    shortcuts[id] = used.has(action.key) ? 'None' : action.key
    if (shortcuts[id] !== 'None') used.add(shortcuts[id])
  }
  const migrated: Record<string, unknown> = { ...value }
  // Migrate the old preset danmaku controls to slider values.
  const legacySizes: Record<string, number> = { small: 16, medium: 20, large: 26 }
  if (typeof value.danmakuSize === 'string' && value.danmakuSize in legacySizes) {
    if (migrated.danmakuFontSize === undefined) migrated.danmakuFontSize = legacySizes[value.danmakuSize]
    delete migrated.danmakuSize
  }
  const legacyRegions: Record<string, number> = { quarter: 0.25, half: 0.5, full: 1 }
  if (typeof value.danmakuRegion === 'string' && value.danmakuRegion in legacyRegions)
    migrated.danmakuRegion = legacyRegions[value.danmakuRegion]
  return playbackPreferencesSchema.parse({ ...migrated, shortcuts })
}
export function keyLabel(code: string): string {
  const labels: Record<string, string> = {
    Space: '空格',
    Escape: 'Esc',
    ArrowLeft: '←',
    ArrowRight: '→',
    ArrowUp: '↑',
    ArrowDown: '↓',
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Comma: ',',
    Period: '.',
    None: '不设置'
  }
  return labels[code] ?? code.replace('Key', '')
}
export const WRITEBACK_BATCH_INTERVAL_MIN_SEC = 10
export const WRITEBACK_BATCH_INTERVAL_MAX_SEC = 600
export const WRITEBACK_BATCH_INTERVAL_DEFAULT_SEC = 60
export const WRITEBACK_BATCH_INTERVAL_RECOMMENDED_MIN_SEC = 60
export const WRITEBACK_BATCH_INTERVAL_RECOMMENDED_MAX_SEC = 120
/** Selectable media cache limits in MB. The default is 5 GB. */
export const MEDIA_CACHE_LIMIT_OPTIONS_MB = [1024, 2048, 5120, 10240, 20480, 51200] as const
export const MEDIA_CACHE_LIMIT_DEFAULT_MB = 5120
export const appZoomLevels = [0.9, 1, 1.1, 1.25, 1.5] as const
export type AppZoom = (typeof appZoomLevels)[number]
/** Steps the UI zoom to the next configured level from the current factor. */
export function stepAppZoom(current: number, direction: 'in' | 'out' | 'reset'): AppZoom {
  if (direction === 'reset') return 1
  // Zoom factors read back from Chromium can drift slightly from the stored level.
  const epsilon = 0.001
  if (direction === 'in') return appZoomLevels.find((level) => level > current + epsilon) ?? 1.5
  return [...appZoomLevels].reverse().find((level) => level < current - epsilon) ?? 0.9
}
export const librarySortFields = ['published', 'collected', 'liked', 'digg', 'duration', 'name'] as const
export const librarySortDirections = ['asc', 'desc'] as const
const librarySortDirectionSchema = z.enum(librarySortDirections)
/**
 * Which field and direction one list (likes, favorites, a drawer…) is sorted by.
 * Stored per shell in SQLite so every window shell shares the same preference.
 */
export const librarySortPreferenceSchema = z.object({
  sort: z.enum(librarySortFields).default('published'),
  directions: z
    .object({
      published: librarySortDirectionSchema.default('desc'),
      collected: librarySortDirectionSchema.default('desc'),
      liked: librarySortDirectionSchema.default('desc'),
      digg: librarySortDirectionSchema.default('desc'),
      duration: librarySortDirectionSchema.default('desc'),
      name: librarySortDirectionSchema.default('desc')
    })
    .prefault({})
})
export type LibrarySortPreferenceValue = z.infer<typeof librarySortPreferenceSchema>
export const appPreferencesSchema = z.object({
  startupPage: z.enum(['library', 'dashboard', 'favorites', 'tasks']).default('library'),
  zoom: z.literal(appZoomLevels).default(1),
  rememberWindow: z.boolean().default(true),
  /** Hide the left navigation to give the library more width. */
  sidebarCollapsed: z.boolean().default(false),
  motion: z.enum(['system', 'reduce']).default('system'),
  /**
   * How likes/favorites/folder lists load: one page at a time, or append the next
   * batch as the list scrolls to the bottom.
   */
  libraryMode: z.enum(['paged', 'scroll']).default('scroll'),
  /** Sort choice remembered for each list scope (likes, favorites, drawer:<id>). */
  librarySort: z.record(z.string().max(200), librarySortPreferenceSchema).default({}),
  /** Hide works whose detail endpoint explicitly reported them as unavailable. */
  hideUnavailableWorks: z.boolean().default(false),
  /** Whether the unavailable filter also hides works whose cover is still cached locally. */
  hideUnavailableIncludeCovers: z.boolean().default(true),
  deepseekApiKey: z.string().max(300).default(''),
  siliconFlowApiKey: z.string().max(300).default(''),
  senseVoiceModelPath: z.string().trim().max(500).default(''),
  /** Folio reader resources: empty means <userData>/folio. */
  folioPath: z.string().trim().max(500).default(''),
  /**
   * Frame recognition during AI classification. Each video costs an extra Douyin detail
   * request and a partial video download, so it can be disabled to reduce platform load.
   */
  aiVideoInspection: z.boolean().default(true),
  syncFavoritesToCloud: z.boolean().default(false),
  autoContinueWriteback: z.boolean().default(false),
  writebackBatchIntervalSec: z
    .number()
    .int()
    .min(WRITEBACK_BATCH_INTERVAL_MIN_SEC)
    .max(WRITEBACK_BATCH_INTERVAL_MAX_SEC)
    .default(WRITEBACK_BATCH_INTERVAL_DEFAULT_SEC),
  /** Empty means <userData>/covers. Covers are cached on demand. */
  coverCachePath: z.string().trim().max(500).default(''),
  /** Empty means <userData>/backups. */
  backupPath: z.string().trim().max(500).default(''),
  /** Empty means the user's Downloads/MyLike directory. */
  downloadPath: z.string().trim().max(500).default(''),
  /** Cache the current and next work's media on disk while playback runs. */
  mediaCacheEnabled: z.boolean().default(false),
  /** Empty means <userData>/media-cache. */
  mediaCachePath: z.string().trim().max(500).default(''),
  /** Oldest-cached works are evicted once the cache exceeds this size. */
  mediaCacheLimitMb: z
    .number()
    .int()
    .min(MEDIA_CACHE_LIMIT_OPTIONS_MB[0])
    .max(MEDIA_CACHE_LIMIT_OPTIONS_MB.at(-1)!)
    .default(MEDIA_CACHE_LIMIT_DEFAULT_MB)
})
export type AppPreferences = z.infer<typeof appPreferencesSchema>
export const appPreferencesPatchSchema = z.object({
  startupPage: appPreferencesSchema.shape.startupPage.removeDefault().optional(),
  zoom: appPreferencesSchema.shape.zoom.removeDefault().optional(),
  rememberWindow: appPreferencesSchema.shape.rememberWindow.removeDefault().optional(),
  sidebarCollapsed: appPreferencesSchema.shape.sidebarCollapsed.removeDefault().optional(),
  motion: appPreferencesSchema.shape.motion.removeDefault().optional(),
  libraryMode: appPreferencesSchema.shape.libraryMode.removeDefault().optional(),
  librarySort: appPreferencesSchema.shape.librarySort.removeDefault().optional(),
  hideUnavailableWorks: appPreferencesSchema.shape.hideUnavailableWorks.removeDefault().optional(),
  hideUnavailableIncludeCovers: appPreferencesSchema.shape.hideUnavailableIncludeCovers
    .removeDefault()
    .optional(),
  deepseekApiKey: appPreferencesSchema.shape.deepseekApiKey.removeDefault().optional(),
  siliconFlowApiKey: appPreferencesSchema.shape.siliconFlowApiKey.removeDefault().optional(),
  senseVoiceModelPath: appPreferencesSchema.shape.senseVoiceModelPath.removeDefault().optional(),
  folioPath: appPreferencesSchema.shape.folioPath.removeDefault().optional(),
  aiVideoInspection: appPreferencesSchema.shape.aiVideoInspection.removeDefault().optional(),
  syncFavoritesToCloud: appPreferencesSchema.shape.syncFavoritesToCloud.removeDefault().optional(),
  autoContinueWriteback: appPreferencesSchema.shape.autoContinueWriteback.removeDefault().optional(),
  writebackBatchIntervalSec: appPreferencesSchema.shape.writebackBatchIntervalSec.removeDefault().optional(),
  coverCachePath: appPreferencesSchema.shape.coverCachePath.removeDefault().optional(),
  backupPath: appPreferencesSchema.shape.backupPath.removeDefault().optional(),
  downloadPath: appPreferencesSchema.shape.downloadPath.removeDefault().optional(),
  mediaCacheEnabled: appPreferencesSchema.shape.mediaCacheEnabled.removeDefault().optional(),
  mediaCachePath: appPreferencesSchema.shape.mediaCachePath.removeDefault().optional(),
  mediaCacheLimitMb: appPreferencesSchema.shape.mediaCacheLimitMb.removeDefault().optional()
})
export interface WindowState {
  x: number
  y: number
  width: number
  height: number
  maximized: boolean
}
