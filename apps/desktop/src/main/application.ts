import { HealthMonitor } from './health'
import type { HealthSnapshot } from '../shared/health'
import { FavoritesService } from './favorites'
import { FavoriteActions } from './favorite-actions'
import { app, dialog, nativeImage, net, shell, clipboard, type BrowserWindow } from 'electron'
import { basename, join, resolve } from 'node:path'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { WRITEBACK_BATCH_LIMIT } from '../shared/contracts'
import type {
  Account,
  AiClassificationProgress,
  AppUpdateInfo,
  AuthorIdRefreshCheckpoint,
  Command,
  CoverRefreshCheckpoint,
  DataMaintenanceFailureReason,
  Diagnostics,
  DrawerImportProgress,
  DurationRefreshCheckpoint,
  FavoriteDrawer,
  FolioDownloadProgress,
  FolioResourcesStatus,
  LocalMediaWorkEntry,
  Query,
  SenseVoiceDownloadProgress,
  SenseVoiceModelStatus,
  Snapshot,
  TailCheckCheckpoint,
  UnavailableRefreshCheckpoint,
  UpdateDownloadProgress,
  Work
} from '../shared/contracts'
import type { AppPreferences } from '../shared/preferences'
import { mediaUrlExpired, safeMediaUrl } from '../shared/media-url'
import { Database } from './storage/client'
import { DouyinEngine } from './douyin/engine'
import {
  parseIdentity,
  parseLikedPage,
  parseMedia,
  parseFavoriteFolders,
  parseFavoritesPage,
  parseCommentPage,
  parseDanmaku
} from './douyin/parse'
import { parseMixLink } from './douyin/mix-link'
import { Authentication } from './authentication'
import type { AccessTarget } from './douyin/page-state'
import type { Operation } from './douyin/page-request'
import { AppError, publicError } from './errors'
import { version } from '../../package.json'
import { RequestLane } from './request-lane'
import { CollectionService } from './collection'
import { AccountService } from './accounts'
import { DataMaintenance } from './data-maintenance'
import { UnlikeService } from './unlike'
import { metadataBytes } from './storage/usage'
import { runtimeEventCategory, type RuntimeEventInput } from '../shared/runtime-events'
import { AiClassifier } from './ai-classifier'
import { LogFile } from './log-file'
import { clearCoverCacheFiles, coverCacheBytes, migrateCoverCache, resolveCoverCacheDir } from './cover-cache'
import { MediaCache, migrateMediaCache, resolveMediaCacheDir } from './media-cache'
import { migrateBackups, resolveBackupDir } from './backup-dir'
import { checkLatestRelease, PROJECT_RELEASES_URL } from './update-check'
import { downloadUpdateAsset, installUpdateFile } from './update-install'
import {
  downloadSenseVoiceModel,
  inspectSenseVoiceModel,
  resolveSenseVoiceModelDirectory,
  SENSE_VOICE_MODEL_SIZE_BYTES
} from './sense-voice-model'
import {
  downloadFolioResources,
  inspectFolioResources,
  resolveFolioDirectory,
  FOLIO_ARCHIVE_SIZE_BYTES
} from './folio-resources'
import { VideoTranscriber } from './video-transcription'
import type { TranscriptionProgress } from '../shared/transcription'
import { scanLocalFolder, type ScannedLocalFolder, type ScannedLocalWork } from './local-media'
import { findSidecarCover, LocalCoverQueue, pruneLocalThumbs } from './local-covers'

// Electron's net.fetch runs on Chromium's network stack, which honours the
// system proxy; Node's fetch connects directly and fails where GitHub is
// unreachable without a proxy.
const systemProxyFetch: typeof fetch = (input, init) =>
  net.fetch(input instanceof URL ? input.toString() : input, init)

type WritebackProgress = {
  phase: 'checking' | 'writing' | 'waiting'
  current: number
  total: number
  scopeRemaining: number
  nextBatchAt: number | null
  estimatedFinishAt: number | null
  autoContinue: boolean
  batchIntervalSec: number
  batch: number
}
type WritebackResult = {
  synced: number
  remaining: number
  scopeRemaining: number
  skipped: number
  completedItems: {
    kind: string
    folderId: string | null
    workId: string | null
    title: string | null
    outcome: string
  }[]
  skippedItems: { workId: string; kind: string; reason: string }[]
  truncated: boolean
}
type CoverRefreshTask = {
  accountId: string
  works: Work[]
  nextIndex: number
  updated: number
  failed: number
  lastRequestAt: number
  pauseReason: 'verification' | 'limited' | 'manual' | null
}
const COVER_REFRESH_REQUEST_INTERVAL_MS = 1_000
const COVER_DOWNLOAD_INTERVAL_MS = 200
/** Local video covers produced at once; cards on screen wait for their own cover. */
const LOCAL_COVER_CONCURRENCY = 2
/** Works stored per database call while a local folder fills in. */
const LOCAL_IMPORT_BATCH_SIZE = 200
/** Thumbnails kept in <userData>/local-thumbs; older ones are moved to the trash. */
const LOCAL_THUMB_LIMIT = 1_000
/** Minimum spacing between thumbnail cache prunes. */
const LOCAL_THUMB_PRUNE_INTERVAL_MS = 30_000
/** How long a finished collection import stays visible in the cabinet header. */
const DRAWER_IMPORT_NOTICE_MS = 12_000

function recordMaintenanceFailure(reasons: Map<string, number>, reason: string): void {
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
}

function maintenanceFailureReasons(reasons: Map<string, number>): DataMaintenanceFailureReason[] {
  return [...reasons].map(([reason, count]) => ({ reason, count }))
}

function maintenanceFailureReason(error: unknown): string {
  if (error instanceof AppError) return `${error.code}：${error.message}`
  if (error instanceof Error) return error.message
  return '未知错误'
}

function maintenanceFailureSummary(reasons: Map<string, number>): string {
  return [...reasons].map(([reason, count]) => `${reason} ${count} 条`).join('；') || '无'
}

function formatWorkIdList(ids: string[], limit = 100): string {
  return ids.length <= limit ? ids.join('、') : `${ids.slice(0, limit).join('、')}……等共 ${ids.length} 条`
}

export class Application {
  private readonly health = new HealthMonitor()
  private readonly logs = new LogFile(join(app.getPath('userData'), 'logs'))
  private readonly videoTranscriber: VideoTranscriber
  private titleBarColor = '#101014'
  private readonly healthRuns = new Map<string, Promise<HealthSnapshot>>()
  private readonly healthAfterAuth = new Set<string>()
  private readonly accessChecks = new Map<string, { accountId: string; operation: string; at: number }>()
  private playerVisible = false
  private busy = false
  private coverRefreshTask: CoverRefreshTask | null = null
  private coverRefreshRunning = false
  private coverRefreshAccountId: string | null = null
  private coverRefreshStopRequested = false
  private coverPrecacheTimer: ReturnType<typeof setTimeout> | null = null
  private coverPrecacheQueuedAccount: string | null = null
  private coverPrecachePendingAccount: string | null = null
  private coverPrecacheRunning = false
  private coverPrecacheAnnounced = false
  private durationRefreshProgress: Snapshot['durationRefresh'] = null
  private durationRefreshRunning = false
  private durationRefreshStopRequested = false
  private authorIdRefreshProgress: Snapshot['authorIdRefresh'] = null
  private authorIdRefreshRunning = false
  private authorIdRefreshStopRequested = false
  private unavailableRefreshProgress: Snapshot['unavailableRefresh'] = null
  private unavailableRefreshRunning = false
  private unavailableRefreshStopRequested = false
  private tailCheckProgress: Snapshot['tailCheck'] = null
  private tailCheckRunning = false
  private tailCheckStopRequested = false
  private aiClassification: AiClassificationProgress | null = null
  private epoch = 0
  private libraryRevision = 0
  private mediaEpoch = 0
  private activeComments: { queueId: string; revision: number; cancelled: boolean } | null = null
  private activeMedia: {
    accountId: string
    workId: string
    queueId: string | null
    cancelled: boolean
  } | null = null
  private favoriteSync: {
    accountId: string
    promise: Promise<void>
    startedAt: number
    progress: WritebackProgress
  } | null = null
  private favoriteSyncStopRequested = false
  private favoriteSyncLast: {
    accountId: string
    status: 'completed' | 'stopped' | 'failed'
    message: string | null
    at: number
  } | null = null
  /** Background collection import shown in the cabinet view for the active account. */
  private drawerImport: (DrawerImportProgress & { cancel: boolean }) | null = null
  private drawerImportNotice: ReturnType<typeof setTimeout> | null = null
  private localImportRunning = false
  private readonly localCovers: LocalCoverQueue
  private lastLocalThumbPruneAt = 0
  private closing = false
  private updateInfo: AppUpdateInfo | null = null
  private updateCheck: Promise<AppUpdateInfo> | null = null
  private updateDownloadTask: Promise<void> | null = null
  private senseVoiceDownloadTask: Promise<void> | null = null
  private folioDownloadTask: Promise<void> | null = null
  private accountAction: Promise<unknown> | null = null
  private readonly accounts: AccountService
  private readonly maintenance: DataMaintenance
  private readonly lane = new RequestLane()
  private readonly favorites: FavoritesService
  private readonly favoriteActions: FavoriteActions
  private readonly aiClassifier: AiClassifier
  private readonly collection: CollectionService
  private readonly unlike: UnlikeService
  private readonly authentication: Authentication
  private admission: Promise<void> = Promise.resolve()
  constructor(
    readonly database: Database,
    readonly engine: DouyinEngine,
    private readonly changed: () => void,
    private readonly parent: () => BrowserWindow | null = () => null,
    private readonly cacheCover:
      ((remote: string, accountId: string | null) => Promise<unknown>) | null = null,
    private readonly cachedCover: ((remote: string) => Promise<boolean>) | null = null,
    private readonly onTranscriptionProgress: (progress: TranscriptionProgress) => void = () => {},
    private readonly onUpdateProgress: (progress: UpdateDownloadProgress) => void = () => {},
    private readonly onSenseVoiceProgress: (progress: SenseVoiceDownloadProgress) => void = () => {},
    private readonly mediaCache: MediaCache | null = null,
    private readonly onDrawerImportProgress: (progress: DrawerImportProgress) => void = () => {},
    private readonly onFolioProgress: (progress: FolioDownloadProgress) => void = () => {},
    private readonly hasBundledFolio: () => boolean = () => false
  ) {
    // Touch the AI log at startup so the folder is never empty when users go
    // looking for a recovery file.
    void this.logs.append('ai-classification.log', `===== ${new Date().toISOString()} 应用启动 =====`)
    this.videoTranscriber = new VideoTranscriber(
      (progress) => {
        const detail =
          progress.phase === 'recognizing'
            ? ` ${progress.currentChunk}/${progress.totalChunks} 段，${progress.text.length} 字`
            : ''
        void this.logs.append(
          'video-transcription.log',
          `${new Date().toISOString()} account=${progress.accountId} work=${progress.workId} phase=${progress.phase}${detail}`
        )
        this.onTranscriptionProgress(progress)
      },
      (message) => {
        void this.logs.append('video-transcription.log', `${new Date().toISOString()} ${message}`)
      }
    )
    engine.setObserver((accountId, event) => this.record(accountId, event))
    if (typeof engine.setAvailabilityHandler === 'function')
      engine.setAvailabilityHandler((_accountId, workId, available) => {
        void this.saveWorkAvailability(workId, available).catch((error) =>
          console.warn('[MyLike] Work availability could not be saved.', error)
        )
      })
    this.authentication = new Authentication(
      engine,
      this.run.bind(this),
      async (accountId, target, check, kind) => {
        await this.verifyAccess(accountId, target, check, kind === 'login')
        if (this.healthAfterAuth.delete(accountId))
          setTimeout(() => {
            if (!this.closing) void this.checkHealth(accountId).catch(() => {})
          }, 0)
      },
      changed,
      this.record.bind(this)
    )
    engine.setAttentionHandler((event) => {
      if (event.type === 'closed') this.healthAfterAuth.delete(event.accountId)
      if (event.type === 'required') this.clearAccessChecks(event.accountId)
      if (!this.closing) this.authentication.handle(event)
    })
    this.collection = new CollectionService(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      (committed) => {
        if (committed) {
          this.libraryRevision++
          this.scheduleCoverPrecacheForActive()
        }
        changed()
      },
      undefined,
      this.record.bind(this),
      (line) => void this.logs.append('like-order.log', `${new Date().toISOString()} ${line}`),
      (accountId) => {
        if (this.closing) return
        void this.startTailCheck(accountId, { fresh: true }).catch((error) =>
          this.logs.append(
            'like-order.log',
            `${new Date().toISOString()} 队尾检查未能自动开始：${error instanceof Error ? error.message : String(error)}\n`
          )
        )
      }
    )
    this.favorites = new FavoritesService(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      (committed) => {
        if (committed) {
          this.libraryRevision++
          this.scheduleCoverPrecacheForActive()
        }
        changed()
      },
      undefined,
      this.record.bind(this)
    )
    this.unlike = new UnlikeService(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      (committed) => {
        if (committed) this.libraryRevision++
        changed()
      }
    )
    this.favoriteActions = new FavoriteActions(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      () => {
        this.libraryRevision++
        changed()
        this.scheduleCoverPrecacheForActive()
      },
      // Writeback is background work: playback and other interactive requests
      // keep priority between queued platform writes.
      (action) => this.lane.run(true, action),
      systemProxyFetch
    )
    this.aiClassifier = new AiClassifier(
      database,
      engine,
      this.run.bind(this),
      this.identity.bind(this),
      () => {
        this.libraryRevision++
        changed()
      },
      this.record.bind(this),
      (progress) => {
        this.aiClassification = progress
        changed()
      },
      (line) => void this.logs.append('ai-classification.log', line),
      this.runBackground.bind(this),
      (accountId, operation, parameters) =>
        this.lane.run(false, () => engine.request(accountId, operation, parameters)),
      (accountId, check) => this.lane.run(false, () => this.identity(accountId, check))
    )
    this.accounts = new AccountService(
      database,
      engine,
      this.exclusive.bind(this),
      this.active.bind(this),
      this.quiesce.bind(this),
      changed
    )
    this.maintenance = new DataMaintenance()
    if (this.cacheCover) {
      // Existing short-lived covers are copied to the local cache while their
      // signed URLs still work, so later expiry no longer blanks the library.
      const timer = setTimeout(() => this.scheduleCoverPrecacheForActive(0), 10_000)
      timer.unref?.()
    }
    this.localCovers = new LocalCoverQueue({
      concurrency: LOCAL_COVER_CONCURRENCY,
      produce: (workId, sourcePath) => this.produceLocalCover(workId, sourcePath),
      commit: (workId, coverPath) =>
        this.database.call('localWorkCover', { workId, coverPath }).then(() => {}),
      onError: (workId, error) =>
        console.warn(
          `[local-media] cover failed work=${workId}:`,
          error instanceof Error ? error.message : error
        )
    })
  }
  private record(accountId: string, event: RuntimeEventInput) {
    if (!this.closing && event.operation) {
      if (event.operation !== 'self' || event.code)
        this.health.observe(accountId, event.operation, event.code, undefined, false, event.rule)
      this.changed()
    }
    if (this.closing || !runtimeEventCategory(event)) return
    void this.database
      .call('appendRuntimeEvent', { accountId, event })
      .then(() => this.changed())
      .catch(() => console.error('[MyLike] Runtime record could not be saved.'))
  }
  async snapshot(): Promise<Snapshot> {
    const data = await this.database.call('snapshot', {})
    const activeAccountId = data.activeAccountId
    const favoriteWritePending = data.favoriteWritePending
    const theme = data.theme
    return {
      update: this.updateInfo,
      accounts: data.accounts,
      coverRefresh: this.coverRefreshSnapshot(activeAccountId, data.coverRefreshCheckpoint),
      durationRefresh: this.durationRefreshSnapshot(activeAccountId, data.durationRefreshCheckpoint),
      authorIdRefresh: this.authorIdRefreshSnapshot(activeAccountId, data.authorIdRefreshCheckpoint),
      authorIdRefreshStats: data.authorIdRefreshStats,
      unavailableRefresh: this.unavailableRefreshSnapshot(activeAccountId, data.unavailableRefreshCheckpoint),
      unavailableRefreshStats: data.unavailableRefreshStats,
      tailCheck: this.tailCheckSnapshot(activeAccountId, data.tailCheckCheckpoint),
      tailCheckStats: data.tailCheckStats,
      favoriteWritePending,
      favoriteSync:
        activeAccountId && this.favoriteSync?.accountId === activeAccountId
          ? {
              ...this.favoriteSync.progress,
              remaining: favoriteWritePending,
              startedAt: this.favoriteSync.startedAt
            }
          : null,
      favoriteSyncLast:
        activeAccountId && this.favoriteSyncLast?.accountId === activeAccountId
          ? {
              status: this.favoriteSyncLast.status,
              message: this.favoriteSyncLast.message,
              at: this.favoriteSyncLast.at
            }
          : null,
      aiClassification: this.aiClassification?.accountId === activeAccountId ? this.aiClassification : null,
      aiPendingAssignments: data.aiAssignmentStats,
      drawerImport:
        activeAccountId && this.drawerImport?.accountId === activeAccountId
          ? {
              id: this.drawerImport.id,
              accountId: this.drawerImport.accountId,
              mode: this.drawerImport.mode,
              phase: this.drawerImport.phase,
              page: this.drawerImport.page,
              imported: this.drawerImport.imported,
              skipped: this.drawerImport.skipped,
              title: this.drawerImport.title,
              drawerId: this.drawerImport.drawerId,
              message: this.drawerImport.message,
              batch: this.drawerImport.batch ?? null,
              failures: this.drawerImport.failures ?? []
            }
          : null,
      activeAccountId,
      theme: theme === 'light' ? 'light' : 'dark',
      engine: this.engine.snapshot(),
      authentication: this.authentication.snapshot(),
      health: activeAccountId ? this.health.snapshot(activeAccountId) : null,
      busy: this.busy,
      collection: data.collection,
      recovery: activeAccountId ? this.engine.recovery(activeAccountId) : [],
      accessChecks: [...this.accessChecks.values()].filter((item) => item.accountId === activeAccountId),
      collectionActivity: this.collection.activity,
      collectionProgress: this.collection.progress,
      unlike: data.unlikeTask,
      favorites: data.favoritesTask,
      favoritesActivity: this.favorites.activity,
      favoritesUpdate: data.favoritesUpdate,
      libraryRevision: this.libraryRevision,
      playback: data.queueState,
      playbackPreferences: data.playbackPreferences,
      appPreferences: data.appPreferences,
      version
    }
  }
  get favoriteSyncRunning(): boolean {
    return this.favoriteSync !== null
  }
  /** Checks the newest GitHub release. Silent checks keep network errors quiet. */
  async checkUpdate(silent = false): Promise<AppUpdateInfo> {
    if (this.updateCheck) return this.updateCheck
    const run = checkLatestRelease(version, systemProxyFetch)
      .then((result) => {
        if (result.error && silent) return result
        this.updateInfo = result
        this.changed()
        if (result.error && !silent) throw new AppError('UPDATE_CHECK_FAILED', result.error)
        return result
      })
      .finally(() => {
        if (this.updateCheck === run) this.updateCheck = null
      })
    this.updateCheck = run
    return run
  }
  /** Downloads the matching update package in-app and installs it per install kind. */
  private async startUpdateDownload(): Promise<null> {
    if (this.updateDownloadTask) return null
    const update = this.updateInfo
    const assetUrl = update?.assetUrl
    const assetName = update?.assetName
    if (!update?.available || !assetUrl || !assetName)
      throw new AppError('UPDATE_UNAVAILABLE', '当前没有可下载的更新。')
    const installKind = update.installKind
    const report = (
      state: UpdateDownloadProgress['state'],
      receivedBytes: number,
      totalBytes: number | null,
      message: string | null = null
    ) =>
      this.onUpdateProgress({
        state,
        assetName,
        receivedBytes,
        totalBytes,
        message
      })
    report('downloading', 0, update.assetSize)
    const task = (async () => {
      try {
        let targetDirectory = join(app.getPath('userData'), 'updates')
        if (installKind === 'archive') {
          // A zip update replaces an unpacked folder; save it to the media
          // download directory so it lands where the user expects downloads.
          const preferences = await this.database.call('appPreferences', {})
          targetDirectory = resolve(preferences.downloadPath || join(app.getPath('downloads'), 'MyLike'))
        }
        const file = await downloadUpdateAsset({
          assetName,
          assetUrl,
          targetDirectory,
          size: update.assetSize,
          userAgent: `MyLike/${version}`,
          fetcher: systemProxyFetch,
          onProgress: (receivedBytes, totalBytes) => report('downloading', receivedBytes, totalBytes)
        })
        report('installing', file.size, file.size)
        const outcome = await installUpdateFile(installKind, file.path, assetName, () => app.quit())
        if (outcome.kind === 'downloaded') {
          report('done', file.size, file.size, `新版本已下载到 ${outcome.path}，请解压后替换当前程序文件夹。`)
          shell.showItemInFolder(outcome.path)
        }
      } catch (error) {
        report(
          'failed',
          0,
          update.assetSize,
          `更新下载失败：${error instanceof Error ? error.message : String(error)}`
        )
      } finally {
        this.updateDownloadTask = null
      }
    })()
    this.updateDownloadTask = task
    return null
  }
  /** Describes the effective SenseVoice model directory and whether its files are present. */
  private async senseVoiceStatus(): Promise<SenseVoiceModelStatus> {
    const preferences = await this.database.call('appPreferences', {})
    const directory = resolveSenseVoiceModelDirectory(
      preferences.senseVoiceModelPath,
      app.getPath('userData')
    )
    const { installed, missing } = await inspectSenseVoiceModel(directory)
    return { directory, installed, missing, sizeBytes: SENSE_VOICE_MODEL_SIZE_BYTES }
  }
  /** Downloads the SenseVoice model files into the effective directory in the background. */
  private async startSenseVoiceDownload(): Promise<null> {
    if (this.senseVoiceDownloadTask) return null
    const status = await this.senseVoiceStatus()
    if (status.installed) return null
    const report = (
      state: SenseVoiceDownloadProgress['state'],
      receivedBytes: number,
      totalBytes: number,
      message: string | null = null
    ) => this.onSenseVoiceProgress({ state, receivedBytes, totalBytes, message })
    report('downloading', 0, status.sizeBytes)
    const task = (async () => {
      try {
        await downloadSenseVoiceModel({
          directory: status.directory,
          onProgress: (receivedBytes, totalBytes) => report('downloading', receivedBytes, totalBytes)
        })
        const installed = await inspectSenseVoiceModel(status.directory)
        if (!installed.installed) throw new Error(`模型文件不完整：缺少 ${installed.missing.join('、')}`)
        report('done', status.sizeBytes, status.sizeBytes)
        this.changed()
      } catch (error) {
        report(
          'failed',
          0,
          status.sizeBytes,
          `模型下载失败：${error instanceof Error ? error.message : String(error)}`
        )
      } finally {
        this.senseVoiceDownloadTask = null
      }
    })()
    this.senseVoiceDownloadTask = task
    return null
  }
  /** Describes the effective Folio resource directory and whether its files are present. */
  private async folioResourcesStatus(): Promise<FolioResourcesStatus> {
    const preferences = await this.database.call('appPreferences', {})
    const directory = resolveFolioDirectory(preferences.folioPath, app.getPath('userData'))
    const { installed, missing } = await inspectFolioResources(directory)
    return {
      directory,
      installed,
      missing,
      sizeBytes: FOLIO_ARCHIVE_SIZE_BYTES,
      bundled: this.hasBundledFolio()
    }
  }
  /** Downloads and extracts the Folio reader resources into the effective directory. */
  private async startFolioDownload(): Promise<null> {
    if (this.folioDownloadTask) return null
    const status = await this.folioResourcesStatus()
    if (status.installed) return null
    const report = (
      state: FolioDownloadProgress['state'],
      receivedBytes: number,
      totalBytes: number,
      message: string | null = null
    ) => this.onFolioProgress({ state, receivedBytes, totalBytes, message })
    report('downloading', 0, status.sizeBytes)
    const task = (async () => {
      try {
        await downloadFolioResources({
          directory: status.directory,
          onProgress: (receivedBytes, totalBytes) => report('downloading', receivedBytes, totalBytes),
          // Electron's network stack follows the system proxy, which GitHub needs here.
          fetcher: systemProxyFetch
        })
        const installed = await inspectFolioResources(status.directory)
        if (!installed.installed) throw new Error(`资源文件不完整：缺少 ${installed.missing.join('、')}`)
        report('done', status.sizeBytes, status.sizeBytes)
        this.changed()
      } catch (error) {
        report(
          'failed',
          0,
          status.sizeBytes,
          `Folio 资源下载失败：${error instanceof Error ? error.message : String(error)}`
        )
      } finally {
        this.folioDownloadTask = null
      }
    })()
    this.folioDownloadTask = task
    return null
  }
  /** Resolves when the current writeback stops, finishes or is cancelled. */
  whenFavoriteSyncIdle(): Promise<void> {
    return this.favoriteSync?.promise ?? Promise.resolve()
  }
  /** Approximate number of queued operations still waiting for the platform. */
  async pendingFavoriteWrites(): Promise<number> {
    const accountId = this.favoriteSync?.accountId
    return accountId ? this.database.call('favoriteWritePending', { accountId }) : 0
  }
  /** Sleeps between batches; wakes promptly for stop, close or account changes. */
  private async waitForWritebackBatch(ms: number, epoch: number): Promise<void> {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (this.favoriteSyncStopRequested || this.closing || epoch !== this.epoch) return
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, end - Date.now()))))
    }
  }
  private async prepareFavoriteWriteback(accountId: string): Promise<AppPreferences> {
    await this.active(accountId)
    const preferences = await this.database.call('appPreferences', {})
    if (!preferences.syncFavoritesToCloud)
      throw new AppError('SYNC_DISABLED', '请先在设置中启用收藏夹云端写回。')
    this.assertAvailable(accountId, [
      'folders',
      'folderItems',
      'favoriteAdd',
      'favoriteFolderAdd',
      'favoriteFolderRemove',
      'favoriteFolderCreate',
      'detail'
    ])
    await Promise.all([this.collection.pause(), this.favorites.pause()])
    await this.favoriteActions.idle()
    await this.lane.idle()
    if (this.collection.running || this.favorites.running || this.unlike.running)
      throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再写回收藏夹。')
    return preferences
  }
  private async runFavoriteWritebackBatch(
    accountId: string,
    scope: { folderIds: string[]; includeDefault: boolean },
    progress: WritebackProgress,
    perOpMs: { value: number }
  ): Promise<WritebackResult> {
    progress.batch++
    progress.phase = 'checking'
    progress.current = 0
    progress.total = 0
    progress.nextBatchAt = null
    this.changed()
    const batchStartedAt = Date.now()
    const result = await this.runUnlaned(accountId, (check) =>
      this.favoriteActions.syncToCloud(accountId, check, scope, (update) => {
        progress.phase = update.phase
        progress.current = update.current
        progress.total = update.total
        progress.scopeRemaining = update.scopeRemaining
        const now = Date.now()
        if (update.current > 0) perOpMs.value = Math.max(1, (now - batchStartedAt) / update.current)
        if (update.phase === 'writing')
          progress.estimatedFinishAt = progress.autoContinue
            ? now +
              update.scopeRemaining * perOpMs.value +
              Math.max(0, Math.ceil(update.scopeRemaining / WRITEBACK_BATCH_LIMIT) - 1) *
                progress.batchIntervalSec *
                1000
            : null
        this.changed()
      })
    )
    await this.logs.append(
      'favorite-writeback.log',
      [
        `===== ${new Date().toISOString()} 写回批次 ${progress.batch} 完成`,
        `范围 folderIds=${scope.folderIds.join(',')} includeDefault=${scope.includeDefault}`,
        `本批处理 ${result.synced} 个操作，跳过 ${result.skipped} 个作品；范围剩余 ${result.scopeRemaining} 个操作；全局队列剩余 ${result.remaining} 个操作`,
        ...result.completedItems.map(
          (item) =>
            `已处理 kind=${item.kind} outcome=${item.outcome} folderId=${item.folderId ?? ''} workId=${item.workId ?? ''} title=${item.title ?? ''}`
        ),
        ...result.skippedItems.map(
          (item) => `跳过 workId=${item.workId} kind=${item.kind} reason=${item.reason}`
        )
      ].join('\n')
    )
    return result
  }
  /** Runs the detached auto-continue loop; the start command returns immediately. */
  private async runFavoriteWritebackAuto(
    accountId: string,
    scope: { folderIds: string[]; includeDefault: boolean },
    progress: WritebackProgress,
    settle: () => void,
    epoch: number
  ): Promise<void> {
    const perOpMs = { value: 1500 }
    let stopped = false
    let skipped = 0
    try {
      while (true) {
        const result = await this.runFavoriteWritebackBatch(accountId, scope, progress, perOpMs)
        skipped += result.skipped
        if (result.scopeRemaining === 0 || this.favoriteSyncStopRequested || epoch !== this.epoch) break
        const latest = await this.database.call('appPreferences', {})
        progress.autoContinue = latest.autoContinueWriteback
        progress.batchIntervalSec = latest.writebackBatchIntervalSec
        if (!progress.autoContinue) {
          stopped = true
          break
        }
        const intervalMs = progress.batchIntervalSec * 1000
        progress.phase = 'waiting'
        progress.nextBatchAt = Date.now() + intervalMs
        progress.estimatedFinishAt =
          progress.nextBatchAt +
          progress.scopeRemaining * perOpMs.value +
          Math.max(0, Math.ceil(progress.scopeRemaining / WRITEBACK_BATCH_LIMIT) - 1) * intervalMs
        this.changed()
        await this.waitForWritebackBatch(intervalMs, epoch)
        if (this.favoriteSyncStopRequested || epoch !== this.epoch) break
      }
      if (this.favoriteSyncStopRequested) stopped = true
      if (epoch !== this.epoch) throw new AppError('CANCELLED', '操作已停止，旧结果已丢弃。')
      this.favoriteSyncLast = {
        accountId,
        status: stopped ? 'stopped' : 'completed',
        message: skipped ? `跳过 ${skipped} 个不可见或未确认作品，详情见本地写回日志` : null,
        at: Date.now()
      }
    } catch (error) {
      const code = error instanceof AppError ? error.code : ''
      if (!['CANCELLED', 'CLOSING'].includes(code)) {
        await this.recordWritebackFailure(accountId, error)
        this.favoriteSyncLast = {
          accountId,
          status: 'failed',
          message: error instanceof Error ? error.message : String(error),
          at: Date.now()
        }
      }
    } finally {
      this.favoriteSync = null
      this.favoriteSyncStopRequested = false
      settle()
      this.changed()
    }
  }
  private async recordWritebackFailure(accountId: string, error: unknown): Promise<void> {
    const code = error instanceof AppError ? error.code : 'WRITEBACK_ERROR'
    if (['CANCELLED', 'CLOSING'].includes(code)) return
    const message = error instanceof Error ? error.message : String(error)
    const pending = await this.database.call('favoriteWriteOps', { accountId }).catch((queueError) => {
      console.error('[MyLike] Failed to read pending writeback operations for the failure log.', queueError)
      return []
    })
    const listed = pending.slice(0, 100)
    await this.logs.append(
      'favorite-writeback.log',
      [
        `===== ${new Date().toISOString()} 写回失败：${code} ${message}`,
        ...(error instanceof AppError && error.diagnostic ? [`诊断：${error.diagnostic}`] : []),
        `剩余 ${pending.length} 项：`,
        ...listed.map(
          (operation) =>
            `${operation.kind}\t${operation.folderId ?? ''}\t${operation.workId ?? ''}\t${operation.title ?? ''}`
        ),
        pending.length > listed.length ? `…其余 ${pending.length - listed.length} 项未列出` : ''
      ]
        .filter(Boolean)
        .join('\n') + '\n'
    )
  }
  async applyAppearance(theme?: 'dark' | 'light'): Promise<void> {
    const value = theme ?? (await this.database.call('setting', { key: 'theme' }))
    const light = value === 'light'
    this.titleBarColor = this.playerVisible ? (light ? '#d1d4db' : '#1d1d23') : light ? '#eef0f4' : '#101014'
    const win = this.parent()
    if (!win || win.isDestroyed()) return
    win.setBackgroundColor(this.titleBarColor)
    if (process.platform === 'win32') win.setAccentColor(this.titleBarColor)
  }
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.admission
    let release!: () => void
    this.admission = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await action()
    } finally {
      release()
    }
  }
  /** Saves the system thumbnail of a local file for its work cover; null when unavailable. */
  private async localThumbnail(workId: string, sourcePath: string): Promise<string | null> {
    try {
      const directory = join(app.getPath('userData'), 'local-thumbs')
      await mkdir(directory, { recursive: true })
      const target = join(directory, `${workId}.jpg`)
      const image = await nativeImage.createThumbnailFromPath(sourcePath, { width: 480, height: 480 })
      if (image.isEmpty()) return null
      await writeFile(target, image.toJPEG(82))
      void this.pruneLocalThumbsWhenDue()
      return target
    } catch {
      return null
    }
  }
  /**
   * Finds or generates a local video's cover when its card asks for one. Only
   * cards on screen (or about to be) request covers, so imports do no thumbnail
   * work and works the user never scrolls to keep no cover on disk.
   */
  localCover(workId: string, sourcePath: string): Promise<string | null> {
    if (this.closing) return Promise.resolve(null)
    return this.localCovers.request(workId, sourcePath)
  }
  /** A same-named image beside the video is used first, else the system thumbnail of the file. */
  private async produceLocalCover(workId: string, sourcePath: string): Promise<string | null> {
    const sidecar = await findSidecarCover(sourcePath)
    if (sidecar) return sidecar
    return this.localThumbnail(workId, sourcePath)
  }
  /**
   * Moves thumbnails beyond the cache limit to the trash and clears their
   * stored cover paths, so those works get a fresh cover when next requested.
   */
  private async pruneLocalThumbsWhenDue(): Promise<void> {
    const now = Date.now()
    if (now - this.lastLocalThumbPruneAt < LOCAL_THUMB_PRUNE_INTERVAL_MS) return
    this.lastLocalThumbPruneAt = now
    try {
      const removed = await pruneLocalThumbs(
        join(app.getPath('userData'), 'local-thumbs'),
        LOCAL_THUMB_LIMIT,
        (file) => shell.trashItem(file)
      )
      for (const workId of removed) {
        await this.database
          .call('localWorkCover', { workId, coverPath: null })
          .catch((error) =>
            console.warn(
              `[local-media] cover reset failed work=${workId}:`,
              error instanceof Error ? error.message : error
            )
          )
      }
    } catch (error) {
      console.warn('[local-media] prune failed:', error instanceof Error ? error.message : error)
    }
  }
  /** Turns one scanned file group into the work row and local path record stored in the database. */
  private buildLocalWorkEntry(work: ScannedLocalWork, folderPath: string): LocalMediaWorkEntry {
    const id = `local-${randomUUID()}`
    const videoPaths =
      work.kind === 'video' ? (work.videoPaths ?? (work.videoPath ? [work.videoPath] : [])) : []
    return {
      work: {
        id,
        title: work.title.slice(0, 500) || '未命名作品',
        author: work.author.slice(0, 500),
        authorId: work.authorId,
        authorUrl: null,
        publishedAt: work.publishedAt,
        // A text work has no picture of its own: Folio draws its book cover.
        coverUrl: work.kind === 'text' ? null : `mylike://local/cover/${id}`,
        mediaType: work.kind,
        isLive: false,
        durationMs: 0,
        awemeType: work.kind === 'gallery' ? 68 : null,
        diggCount: null
      },
      kind: work.kind,
      videoPath: videoPaths[0] ?? work.videoPath ?? null,
      videoPaths,
      imagePaths: work.imagePaths ?? [],
      textPath: work.textPath ?? null,
      // Covers are produced lazily when a card asks for one (see localCover);
      // galleries fall back to their first image in the protocol.
      coverPath: null,
      folderPath
    }
  }
  /**
   * Fills local drawers in the background in batches so the drawer cards
   * appear immediately and works stream in without any thumbnail work; covers
   * are produced lazily when cards ask for them.
   */
  private async importLocalFolderContents(
    accountId: string,
    scanned: ScannedLocalFolder[],
    drawers: { id: string; childIds: string[] }[]
  ): Promise<void> {
    this.localImportRunning = true
    let lastNotified = 0
    const notify = (force = false) => {
      const now = Date.now()
      if (!force && now - lastNotified < 400) return
      lastNotified = now
      this.libraryRevision++
      this.changed()
    }
    try {
      for (let index = 0; index < scanned.length; index++) {
        const folder = scanned[index]!
        const registered = drawers[index]
        if (!registered) continue
        const jobs: { folderId: string; folderPath: string; works: ScannedLocalWork[] }[] = [
          { folderId: registered.id, folderPath: folder.path, works: folder.works }
        ]
        folder.children.forEach((child, childIndex) => {
          const childId = registered.childIds[childIndex]
          if (childId) jobs.push({ folderId: childId, folderPath: child.path, works: child.works })
        })
        for (const job of jobs) {
          for (let start = 0; start < job.works.length; start += LOCAL_IMPORT_BATCH_SIZE) {
            if (this.closing) return
            const entries = job.works
              .slice(start, start + LOCAL_IMPORT_BATCH_SIZE)
              .map((work) => this.buildLocalWorkEntry(work, job.folderPath))
            try {
              await this.database.call('localFolderAddWorks', {
                accountId,
                folderId: job.folderId,
                works: entries
              })
            } catch (error) {
              // One bad row must not drop the rest of the batch: retry one by one.
              console.warn(
                `[local-media] import batch failed folder=${job.folderId}:`,
                error instanceof Error ? error.message : error
              )
              for (const entry of entries) {
                try {
                  await this.database.call('localFolderAddWorks', {
                    accountId,
                    folderId: job.folderId,
                    works: [entry]
                  })
                } catch (single) {
                  console.warn(
                    `[local-media] import failed folder=${job.folderId} work=${entry.work.title}:`,
                    single instanceof Error ? single.message : single
                  )
                }
              }
            }
            notify()
          }
        }
      }
    } finally {
      notify(true)
      this.localImportRunning = false
    }
  }
  /**
   * Queues covers for synced local works (new works or whose first video
   * changed) after the scan transaction, without recreating any work record.
   */
  private refreshLocalCovers(covers: { workId: string; sourcePath: string }[]): void {
    this.localCovers.retry()
    for (const cover of covers) this.localCovers.prefetch(cover.workId, cover.sourcePath)
  }
  private async active(accountId: string): Promise<Account> {
    const snapshot = await this.snapshot()
    const account = snapshot.accounts.find((a) => a.id === accountId)
    if (!account || snapshot.activeAccountId !== accountId)
      throw new AppError('ACCOUNT_CHANGED', '操作账号已变化，请重新选择。')
    return account
  }
  private async run<T>(
    accountId: string,
    operation: (check: () => void) => Promise<T>,
    background = false
  ): Promise<T> {
    const started = Date.now()
    try {
      return await this.lane.run(background, () => this.guarded(accountId, operation))
    } finally {
      const elapsed = Date.now() - started
      // Surfaces operations that keep the shared request lane busy for long.
      if (elapsed > 15_000) console.warn(`[lane] waited+held ${elapsed}ms background=${background}`)
    }
  }
  /**
   * Runs a batch that acquires the platform lane per request instead of holding
   * it for the whole operation. Writeback uses this so playback can fetch media
   * between queued platform writes.
   */
  private async runUnlaned<T>(accountId: string, operation: (check: () => void) => Promise<T>): Promise<T> {
    return this.guarded(accountId, operation)
  }
  private coverRefreshSnapshot(
    accountId: string | null,
    checkpoint: CoverRefreshCheckpoint | null
  ): Snapshot['coverRefresh'] {
    if (!accountId) return null
    const task = this.coverRefreshTask?.accountId === accountId ? this.coverRefreshTask : checkpoint
    if (!task) return null
    const running = this.coverRefreshRunning && this.coverRefreshAccountId === accountId
    const total = 'works' in task ? task.works.length : task.workIds.length
    return {
      accountId,
      current: task.nextIndex,
      total,
      updated: task.updated,
      failed: task.failed,
      status: running ? 'running' : 'paused',
      pauseReason: running ? task.pauseReason : (task.pauseReason ?? 'interrupted')
    }
  }
  private durationRefreshSnapshot(
    accountId: string | null,
    checkpoint: DurationRefreshCheckpoint | null
  ): Snapshot['durationRefresh'] {
    if (!accountId) return null
    if (this.durationRefreshProgress?.accountId === accountId) return this.durationRefreshProgress
    const task = checkpoint
    if (!task) return null
    return {
      accountId,
      current: task.nextIndex,
      total: task.workIds.length,
      updated: task.updated,
      failed: task.failed,
      status: 'paused',
      pauseReason: task.pauseReason ?? 'interrupted',
      stopping: false
    }
  }
  private authorIdRefreshSnapshot(
    accountId: string | null,
    checkpoint: AuthorIdRefreshCheckpoint | null
  ): Snapshot['authorIdRefresh'] {
    if (!accountId) return null
    if (this.authorIdRefreshProgress?.accountId === accountId) return this.authorIdRefreshProgress
    const task = checkpoint
    if (!task) return null
    return {
      accountId,
      current: task.nextIndex,
      total: task.workIds.length,
      updated: task.updated,
      failed: task.failed,
      status: 'paused',
      pauseReason: task.pauseReason ?? 'interrupted',
      stopping: false
    }
  }
  private unavailableRefreshSnapshot(
    accountId: string | null,
    checkpoint: UnavailableRefreshCheckpoint | null
  ): Snapshot['unavailableRefresh'] {
    if (!accountId) return null
    if (this.unavailableRefreshProgress?.accountId === accountId) return this.unavailableRefreshProgress
    const task = checkpoint
    if (!task) return null
    return {
      accountId,
      current: task.nextIndex,
      total: task.workIds.length,
      updated: task.updated,
      stillUnavailable: task.stillUnavailable,
      failed: task.failed,
      status: 'paused',
      pauseReason: task.pauseReason ?? 'interrupted',
      stopping: false
    }
  }
  private tailCheckSnapshot(
    accountId: string | null,
    checkpoint: TailCheckCheckpoint | null
  ): Snapshot['tailCheck'] {
    if (!accountId) return null
    if (this.tailCheckProgress?.accountId === accountId) return this.tailCheckProgress
    const task = checkpoint
    if (!task) return null
    return {
      accountId,
      current: task.nextIndex,
      total: task.workIds.length,
      unavailable: task.unavailable,
      failed: task.failed,
      status: 'paused',
      pauseReason: task.pauseReason ?? 'interrupted',
      stopping: false
    }
  }
  private async saveWorkAvailability(workId: string, available: boolean): Promise<void> {
    const coverUrl = available ? null : await this.database.call('workCover', { workId })
    const coverCached =
      !available && !!coverUrl && !!this.cachedCover
        ? await this.cachedCover(coverUrl).catch(() => false)
        : false
    const changed = await this.database.call('setWorkAvailability', {
      workId,
      unavailable: !available,
      coverCached,
      at: Date.now()
    })
    if (changed && !this.closing) {
      this.libraryRevision++
      this.changed()
    }
  }
  private async saveCoverRefreshTask(task: CoverRefreshTask): Promise<void> {
    const checkpoint: CoverRefreshCheckpoint = {
      accountId: task.accountId,
      workIds: task.works.map((work) => work.id),
      nextIndex: task.nextIndex,
      updated: task.updated,
      failed: task.failed,
      lastRequestAt: task.lastRequestAt,
      pauseReason: task.pauseReason
    }
    await this.database.call('saveCoverRefreshCheckpoint', { checkpoint })
  }
  private scheduleCoverPrecacheForActive(delayMs = 5_000): void {
    if (!this.cacheCover || this.closing) return
    void this.database
      .call('setting', { key: 'activeAccount' })
      .then((accountId) => {
        if (typeof accountId === 'string' && accountId) this.scheduleCoverPrecache(accountId, delayMs)
      })
      .catch(() => {})
  }
  private scheduleCoverPrecache(accountId: string, delayMs = 5_000): void {
    if (!this.cacheCover || !accountId || this.closing) return
    this.coverPrecacheQueuedAccount = accountId
    if (this.coverPrecacheTimer) return
    this.coverPrecacheTimer = setTimeout(() => {
      this.coverPrecacheTimer = null
      const queued = this.coverPrecacheQueuedAccount
      this.coverPrecacheQueuedAccount = null
      if (queued) void this.precacheExpiringCovers(queued)
    }, delayMs)
    this.coverPrecacheTimer.unref?.()
  }
  /**
   * Downloads covers whose signed URL is still valid but expires soon (gallery
   * and text covers last about two weeks). Cache files are named from the
   * URL with signature parameters ignored, so the existing database address
   * keeps resolving to the local copy after the remote link expires. This
   * never calls the detail endpoint, so it cannot trigger verification.
   */
  private async precacheExpiringCovers(accountId: string): Promise<void> {
    const cacheCover = this.cacheCover
    if (!cacheCover || this.closing) return
    if (this.coverPrecacheRunning || this.coverRefreshRunning) {
      this.coverPrecachePendingAccount = accountId
      return
    }
    this.coverPrecacheRunning = true
    let cached = 0
    let skipped = 0
    let failed = 0
    try {
      for (let offset = 0; ; offset += 120) {
        if (this.closing || this.coverRefreshRunning) return
        const page = await this.database.call('expiringCoverWorks', { accountId, offset, limit: 120 })
        if (!Array.isArray(page) || !page.length) break
        for (const work of page) {
          if (this.closing) return
          // The manual cover task downloads the same images while it runs.
          if (this.coverRefreshRunning) return
          const url = work.coverUrl?.trim()
          if (!url || mediaUrlExpired(url)) continue
          if (await this.cachedCover?.(url)) {
            skipped++
            continue
          }
          try {
            await cacheCover(url, accountId)
            cached++
          } catch (error) {
            failed++
            await this.logs.append(
              'cover-refresh.log',
              `${new Date().toISOString()} 自动预缓存失败，作品 ${work.id}：${maintenanceFailureReason(error)}`
            )
          }
          if (COVER_DOWNLOAD_INTERVAL_MS > 0)
            await new Promise<void>((resolve) => setTimeout(resolve, COVER_DOWNLOAD_INTERVAL_MS))
        }
        if (page.length < 120) break
      }
      if (cached || failed || (!this.coverPrecacheAnnounced && skipped > 0)) {
        this.coverPrecacheAnnounced = true
        await this.logs.append(
          'cover-refresh.log',
          `${new Date().toISOString()} 自动预缓存结束：下载 ${cached} 张，已有缓存 ${skipped} 张，失败 ${failed} 条。`
        )
      }
    } catch (error) {
      await this.logs.append(
        'cover-refresh.log',
        `${new Date().toISOString()} 自动预缓存中断：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      this.coverPrecacheRunning = false
      const pending = this.coverPrecachePendingAccount
      this.coverPrecachePendingAccount = null
      if (pending && !this.closing) this.scheduleCoverPrecache(pending, 1_000)
    }
  }
  private async fetchMissingCovers(accountId: string) {
    if (
      this.coverRefreshRunning ||
      this.durationRefreshRunning ||
      this.authorIdRefreshRunning ||
      this.unavailableRefreshRunning ||
      this.tailCheckRunning
    )
      throw new AppError('BUSY', '另一个元数据补全任务正在运行。')
    this.coverRefreshRunning = true
    this.coverRefreshAccountId = accountId
    this.coverRefreshStopRequested = false
    try {
      return await this.runBackground(accountId, async (check) => {
        const previous =
          this.coverRefreshTask?.accountId === accountId
            ? this.coverRefreshTask
            : await this.database.call('coverRefreshCheckpoint', { accountId })
        if (previous?.failed === 0 && previous.nextIndex > 0) {
          const completedWorkIds =
            'works' in previous
              ? previous.works.slice(0, previous.nextIndex).map((work) => work.id)
              : previous.workIds.slice(0, previous.nextIndex)
          await this.database.call('coverRefreshMarkCompleted', {
            accountId,
            workIds: completedWorkIds
          })
        }
        const previousTotal = previous
          ? 'works' in previous
            ? previous.works.length
            : previous.workIds.length
          : 0
        const works: Work[] = []
        for (let offset = 0; ; offset += 120) {
          check()
          const page = await this.database.call('missingCoverWorks', { accountId, offset, limit: 120 })
          for (const work of page) {
            // A cover already on disk needs no refresh, even near expiry.
            if (work.coverUrl && (await this.cachedCover?.(work.coverUrl))) continue
            works.push(work)
          }
          if (page.length < 120) break
        }
        const task: CoverRefreshTask = {
          accountId,
          works,
          nextIndex: 0,
          updated: previous?.updated ?? 0,
          failed: previous?.failed ?? 0,
          lastRequestAt: previous?.lastRequestAt ?? 0,
          pauseReason: null
        }
        this.coverRefreshTask = task
        await this.logs.append(
          'cover-refresh.log',
          `${new Date().toISOString()} ${previous ? `刷新断点：上次进度 ${previous.nextIndex}/${previousTotal}，剩余待处理 ${task.works.length} 条` : `开始获取：待处理 ${task.works.length} 条`}，累计已获取 ${task.updated} 张，失败 ${task.failed} 条。`
        )
        if (!works.length) {
          this.coverRefreshTask = null
          await this.database.call('deleteCoverRefreshCheckpoint', { accountId })
          this.changed()
          return {
            total: 0,
            updated: 0,
            failed: 0,
            failureReasons: [],
            deferred: 0,
            needsVerification: false,
            stopped: false
          }
        }
        await this.saveCoverRefreshTask(task)
        this.changed()

        const failureReasons = new Map<string, number>()
        const updatedBeforeRun = task.updated
        const failedBeforeRun = task.failed
        let deferred = 0
        let needsVerification = false
        let fallbacks = 0
        if (!this.cacheCover) throw new AppError('INVALID_STATE', '封面缓存未启用，无法下载封面。')
        const cacheCover = this.cacheCover
        for (let index = task.nextIndex; index < task.works.length; index++) {
          const work = task.works[index]!
          if (this.coverRefreshStopRequested) {
            task.pauseReason = 'manual'
            await this.saveCoverRefreshTask(task)
            break
          }
          const remainingDelay = COVER_DOWNLOAD_INTERVAL_MS - (Date.now() - task.lastRequestAt)
          if (remainingDelay > 0) await new Promise<void>((resolve) => setTimeout(resolve, remainingDelay))
          if (this.coverRefreshStopRequested) {
            task.pauseReason = 'manual'
            await this.saveCoverRefreshTask(task)
            break
          }
          check()
          let pauseAfterCurrent = false
          try {
            const usable = !!work.coverUrl && !!work.coverUrl.trim() && !mediaUrlExpired(work.coverUrl)
            let needDetail = !usable
            if (usable) {
              // Only the stored address is downloaded. Collection owns that
              // address (portrait list cover), so the detail-page frame never
              // replaces it and the cache key stays stable.
              try {
                await cacheCover(work.coverUrl!, accountId)
              } catch (error) {
                if (error instanceof AppError && error.code === 'CANCELLED') throw error
                // A still-valid signature does not guarantee the CDN keeps
                // serving the image: it can answer 404. Fall back to the
                // detail endpoint instead of failing the work on every run.
                needDetail = true
                await this.logs.append(
                  'cover-refresh.log',
                  `${new Date().toISOString()} 作品 ${work.id} 原封面下载失败（${error instanceof Error ? error.message : String(error)}），改用详情接口获取封面。`
                )
              }
            }
            if (needDetail) {
              // No usable address: the signed link expired or was never stored,
              // or the stored image disappeared from the CDN. Re-scanning does
              // not always return these works again, so ask the detail endpoint
              // for a fresh cover and keep that image.
              const wait = COVER_REFRESH_REQUEST_INTERVAL_MS - (Date.now() - task.lastRequestAt)
              if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait))
              check()
              const response = await this.lane.run(true, () =>
                this.engine.request(accountId, 'detail', {
                  aweme_id: work.id,
                  publish_video_strategy_type: '2',
                  pc_client_type: '1'
                })
              )
              task.lastRequestAt = Date.now()
              check()
              const media = parseMedia(response)
              if (media.work.id !== work.id)
                throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
              if (!media.work.coverUrl) throw new AppError('INVALID_RESPONSE', '详情未提供封面地址')
              // Store the image first: a saved address with no cached image
              // would drop out of the list and never be downloaded.
              await cacheCover(media.work.coverUrl, accountId)
              await this.database.call('coverRefreshFallbackSave', {
                accountId,
                work: media.work
              })
              fallbacks++
            }
            task.updated++
          } catch (error) {
            if (error instanceof AppError && error.code === 'CANCELLED') throw error
            if (
              error instanceof AppError &&
              [
                'RATE_LIMITED',
                'UPSTREAM_RISK_CONTROL',
                'AUTH_REQUIRED',
                'VERIFICATION_REQUIRED',
                'NETWORK_ERROR',
                'TIMEOUT',
                'BROWSER_NOT_READY',
                'BROWSER_CRASHED',
                'PAGE_CHANGED'
              ].includes(error.code)
            ) {
              deferred = task.works.length - index
              needsVerification = ['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)
              task.pauseReason = needsVerification ? 'verification' : 'limited'
              pauseAfterCurrent = true
              await this.logs.append(
                'cover-refresh.log',
                `${new Date().toISOString()} 暂停于 ${index + 1}/${task.works.length}，作品 ${work.id}，错误 ${error.code}：${error.message}`
              )
              this.record(accountId, {
                kind: 'task',
                operation: 'coverRefresh',
                message: needsVerification
                  ? `需要在抖音窗口完成登录或验证；已获取 ${task.updated} 张封面，完成后可继续，当前作品会重试。`
                  : `抖音暂时限制详情读取，已获取 ${task.updated} 张封面，剩余 ${deferred} 条待稍后继续。`,
                code: error.code
              })
            } else {
              task.failed++
              recordMaintenanceFailure(failureReasons, maintenanceFailureReason(error))
              console.warn(`[cover] refresh failed for work ${work.id}`, error)
              await this.logs.append(
                'cover-refresh.log',
                `${new Date().toISOString()} 作品失败 ${index + 1}/${task.works.length}，作品 ${work.id}，${error instanceof AppError ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}`
              )
            }
          }
          task.lastRequestAt = Date.now()
          if (pauseAfterCurrent) break
          task.nextIndex = index + 1
          this.changed()
          await this.saveCoverRefreshTask(task)
          if (task.nextIndex > 0 && task.nextIndex % 50 === 0)
            await this.logs.append(
              'cover-refresh.log',
              `${new Date().toISOString()} 进度 ${task.nextIndex}/${task.works.length}，已获取 ${task.updated} 张，失败 ${task.failed} 条。`
            )
          if (this.coverRefreshStopRequested) {
            task.pauseReason = 'manual'
            await this.saveCoverRefreshTask(task)
            await this.logs.append(
              'cover-refresh.log',
              `${new Date().toISOString()} 手动停止于 ${task.nextIndex}/${task.works.length}，已获取 ${task.updated} 张，失败 ${task.failed} 条。`
            )
            break
          }
        }

        const completed = task.nextIndex >= task.works.length
        if (!completed)
          await this.logs.append(
            'cover-refresh.log',
            `${new Date().toISOString()} 任务暂停（${task.pauseReason ?? 'interrupted'}）：${task.nextIndex}/${task.works.length}，已获取 ${task.updated} 张，失败 ${task.failed} 条。`
          )
        if (task.updated) this.libraryRevision++
        if (completed) {
          const failureSummary = maintenanceFailureSummary(failureReasons)
          const fallbackNote = fallbacks ? `，其中 ${fallbacks} 张用了详情接口的备用封面` : ''
          await this.logs.append(
            'cover-refresh.log',
            `${new Date().toISOString()} 获取结束：本轮检查 ${task.works.length} 条，获取 ${task.updated - updatedBeforeRun} 张${fallbackNote}，失败 ${task.failed - failedBeforeRun} 条；失败原因：${failureSummary}。`
          )
          this.record(accountId, {
            kind: 'task',
            operation: 'coverRefresh',
            message: `封面补全结束：本轮检查 ${task.works.length} 条，获取 ${task.updated - updatedBeforeRun} 张${fallbackNote}，失败 ${task.failed - failedBeforeRun} 条；失败原因：${failureSummary}。`
          })
          this.coverRefreshTask = null
          await this.database.call('deleteCoverRefreshCheckpoint', { accountId })
        }
        this.changed()
        return {
          total: task.works.length,
          updated: task.updated - updatedBeforeRun,
          failed: task.failed - failedBeforeRun,
          failureReasons: maintenanceFailureReasons(failureReasons),
          deferred: completed ? 0 : deferred || task.works.length - task.nextIndex,
          needsVerification,
          stopped: !completed && task.pauseReason === 'manual'
        }
      })
    } finally {
      this.coverRefreshRunning = false
      this.coverRefreshAccountId = null
      this.coverRefreshStopRequested = false
      this.changed()
    }
  }
  private stopMissingCovers(accountId: string): null {
    if (this.coverRefreshRunning && this.coverRefreshAccountId === accountId) {
      this.coverRefreshStopRequested = true
      this.changed()
    }
    return null
  }
  private async syncVideoDurations(accountId: string) {
    if (
      this.durationRefreshRunning ||
      this.coverRefreshRunning ||
      this.authorIdRefreshRunning ||
      this.unavailableRefreshRunning ||
      this.tailCheckRunning
    )
      throw new AppError('BUSY', '另一个元数据补全任务正在运行。')
    this.durationRefreshRunning = true
    this.durationRefreshStopRequested = false
    const progress: NonNullable<Snapshot['durationRefresh']> = {
      accountId,
      current: 0,
      total: 0,
      updated: 0,
      failed: 0,
      status: 'running',
      pauseReason: null,
      stopping: false
    }
    this.durationRefreshProgress = progress
    try {
      this.changed()
      return await this.runBackground(accountId, async (check) => {
        await Promise.all([this.favorites.pause(), this.collection.pause()])
        await this.lane.run(true, () => this.identity(accountId, check))
        const checkpoint = await this.database.call('durationRefreshCheckpoint', { accountId })
        const works: Work[] = []
        for (let offset = 0; ; offset += 120) {
          check()
          const page = await this.database.call('missingDurationWorks', { accountId, offset, limit: 120 })
          works.push(...page)
          progress.total = works.length
          this.changed()
          if (page.length < 120) break
        }
        if (!checkpoint && !works.length)
          return {
            total: 0,
            updated: 0,
            failed: 0,
            failureReasons: [],
            deferred: 0,
            needsVerification: false,
            stopped: false
          }

        const task: DurationRefreshCheckpoint = checkpoint ?? {
          accountId,
          workIds: works.map((work) => work.id),
          nextIndex: 0,
          updated: 0,
          failed: 0,
          lastRequestAt: Date.now(),
          pauseReason: null
        }
        const missingById = new Map(works.map((work) => [work.id, work]))
        progress.total = task.workIds.length
        progress.current = task.nextIndex
        progress.updated = task.updated
        progress.failed = task.failed
        progress.pauseReason = null
        await this.database.call('saveDurationRefreshCheckpoint', {
          checkpoint: { ...task, pauseReason: null }
        })
        task.pauseReason = null
        this.changed()

        let deferred = 0
        let needsVerification = false
        const failureReasons = new Map<string, number>()
        const failedBeforeRun = task.failed
        for (let index = task.nextIndex; index < task.workIds.length; index++) {
          if (this.durationRefreshStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveDurationRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          const workId = task.workIds[index]!
          const work = missingById.get(workId)
          if (!work) {
            task.nextIndex = index + 1
            await this.database.call('saveDurationRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            this.changed()
            continue
          }
          const remainingDelay = COVER_REFRESH_REQUEST_INTERVAL_MS - (Date.now() - task.lastRequestAt)
          if (remainingDelay > 0) await new Promise<void>((resolve) => setTimeout(resolve, remainingDelay))
          if (this.durationRefreshStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveDurationRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          check()
          let media: ReturnType<typeof parseMedia>
          try {
            const response = await this.lane.run(true, () =>
              this.engine.request(accountId, 'detail', {
                aweme_id: workId,
                publish_video_strategy_type: '2',
                pc_client_type: '1'
              })
            )
            task.lastRequestAt = Date.now()
            check()
            media = parseMedia(response)
            if (media.work.id !== workId) throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
          } catch (error) {
            task.lastRequestAt = Date.now()
            if (error instanceof AppError && ['CANCELLED', 'CLOSING'].includes(error.code)) throw error
            if (
              error instanceof AppError &&
              [
                'RATE_LIMITED',
                'UPSTREAM_RISK_CONTROL',
                'AUTH_REQUIRED',
                'VERIFICATION_REQUIRED',
                'NETWORK_ERROR',
                'TIMEOUT',
                'BROWSER_NOT_READY',
                'BROWSER_CRASHED',
                'PAGE_CHANGED'
              ].includes(error.code)
            ) {
              task.nextIndex = index
              needsVerification = ['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)
              task.pauseReason = needsVerification ? 'verification' : 'limited'
              await this.database.call('saveDurationRefreshCheckpoint', { checkpoint: task })
              progress.current = task.nextIndex
              progress.status = 'paused'
              progress.pauseReason = task.pauseReason
              deferred = task.workIds.length - index
              this.changed()
              break
            }
            task.failed++
            recordMaintenanceFailure(failureReasons, maintenanceFailureReason(error))
            task.nextIndex = index + 1
            task.pauseReason = null
            await this.database.call('saveDurationRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.failed = task.failed
            this.changed()
            console.warn(`[duration] refresh failed for work ${workId}`, error)
            await this.logs.append(
              'duration-refresh.log',
              `${new Date().toISOString()} 作品失败 ${index + 1}/${task.workIds.length}，作品 ${workId}，${error instanceof AppError ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}\n`
            )
            continue
          }
          if (media.work.durationMs && media.work.durationMs > 0) {
            await this.database.call('updateWork', { work: media.work })
            task.updated++
          } else {
            task.failed++
            recordMaintenanceFailure(failureReasons, '详情未提供有效视频时长')
            await this.logs.append(
              'duration-refresh.log',
              `${new Date().toISOString()} 作品失败 ${index + 1}/${task.workIds.length}，作品 ${workId}，原因：详情未提供有效视频时长（durationMs=${media.work.durationMs ?? 0}）。\n`
            )
          }
          task.nextIndex = index + 1
          task.pauseReason = null
          await this.database.call('saveDurationRefreshCheckpoint', { checkpoint: task })
          progress.current = task.nextIndex
          progress.updated = task.updated
          progress.failed = task.failed
          this.changed()
        }
        const stopped = this.durationRefreshStopRequested
        const completed = task.nextIndex >= task.workIds.length
        if (completed) {
          await this.database.call('deleteDurationRefreshCheckpoint', { accountId })
          if (task.updated) this.libraryRevision++
        }
        const result = {
          total: task.workIds.length,
          updated: task.updated,
          failed: task.failed - failedBeforeRun,
          failureReasons: maintenanceFailureReasons(failureReasons),
          deferred: completed ? 0 : deferred || task.workIds.length - task.nextIndex,
          needsVerification,
          stopped
        }
        const deferredWorkIds = completed ? [] : task.workIds.slice(task.nextIndex)
        await this.logs.append(
          'duration-refresh.log',
          `${new Date().toISOString()} ${stopped ? '手动停止' : result.deferred ? '稍后继续' : '同步结束'}：未同步 ${result.failed + result.deferred} 条（失败 ${result.failed} 条，待处理 ${result.deferred} 条${deferredWorkIds.length ? `，待处理作品：${formatWorkIdList(deferredWorkIds)}` : ''}）；失败原因：${maintenanceFailureSummary(failureReasons)}。\n`
        )
        return result
      })
    } finally {
      this.durationRefreshRunning = false
      this.durationRefreshStopRequested = false
      this.durationRefreshProgress = null
      this.changed()
    }
  }
  private stopVideoDurationSync(accountId: string): null {
    if (this.durationRefreshRunning && this.durationRefreshProgress?.accountId === accountId) {
      this.durationRefreshStopRequested = true
      this.durationRefreshProgress.stopping = true
      this.changed()
    }
    return null
  }
  private async syncMissingAuthorIds(accountId: string) {
    if (
      this.authorIdRefreshRunning ||
      this.coverRefreshRunning ||
      this.durationRefreshRunning ||
      this.unavailableRefreshRunning ||
      this.tailCheckRunning
    )
      throw new AppError('BUSY', '另一个元数据补全任务正在运行。')
    this.authorIdRefreshRunning = true
    this.authorIdRefreshStopRequested = false
    const progress: NonNullable<Snapshot['authorIdRefresh']> = {
      accountId,
      current: 0,
      total: 0,
      updated: 0,
      failed: 0,
      status: 'running',
      pauseReason: null,
      stopping: false
    }
    this.authorIdRefreshProgress = progress
    try {
      this.changed()
      return await this.runBackground(accountId, async (check) => {
        await Promise.all([this.favorites.pause(), this.collection.pause()])
        await this.lane.run(true, () => this.identity(accountId, check))
        const checkpoint = await this.database.call('authorIdRefreshCheckpoint', { accountId })
        const works: Work[] = []
        for (let offset = 0; ; offset += 120) {
          check()
          const page = await this.database.call('missingAuthorIdWorks', {
            accountId,
            offset,
            limit: 120
          })
          works.push(...page)
          progress.total = works.length
          this.changed()
          if (page.length < 120) break
        }
        if (!works.length) {
          if (checkpoint) await this.database.call('deleteAuthorIdRefreshCheckpoint', { accountId })
          return {
            total: 0,
            updated: 0,
            failed: 0,
            failureReasons: [],
            deferred: 0,
            needsVerification: false,
            stopped: false
          }
        }

        // Rebuild the queue from the current missing list instead of resuming an
        // old checkpoint: works already filled, removed or marked unavailable
        // since then must not count as remaining.
        const task: AuthorIdRefreshCheckpoint = {
          accountId,
          workIds: works.map((work) => work.id),
          nextIndex: 0,
          updated: 0,
          failed: 0,
          lastRequestAt: Date.now(),
          pauseReason: null
        }
        const missingById = new Map(works.map((work) => [work.id, work]))
        progress.total = task.workIds.length
        progress.current = 0
        progress.updated = 0
        progress.failed = 0
        progress.pauseReason = null
        await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
        this.changed()

        let deferred = 0
        let needsVerification = false
        const failureReasons = new Map<string, number>()
        const failedBeforeRun = task.failed
        for (let index = task.nextIndex; index < task.workIds.length; index++) {
          if (this.authorIdRefreshStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          const workId = task.workIds[index]!
          if (!missingById.has(workId)) {
            task.nextIndex = index + 1
            await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            this.changed()
            continue
          }
          const before = missingById.get(workId)!
          const hadAuthorId = !!before.authorId && /^[A-Za-z0-9_-]{8,200}$/.test(before.authorId)
          const hadCover = !!before.coverUrl && before.coverUrl.trim() !== ''
          const hadDuration = (before.durationMs ?? 0) > 0
          const hadAuthorUrl = !!before.authorUrl && before.authorUrl.trim() !== ''
          const hadDiggCount = before.diggCount != null
          const remainingDelay = COVER_REFRESH_REQUEST_INTERVAL_MS - (Date.now() - task.lastRequestAt)
          if (remainingDelay > 0) await new Promise<void>((resolve) => setTimeout(resolve, remainingDelay))
          if (this.authorIdRefreshStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          check()
          let media: ReturnType<typeof parseMedia>
          try {
            const response = await this.lane.run(true, () =>
              this.engine.request(accountId, 'detail', {
                aweme_id: workId,
                publish_video_strategy_type: '2',
                pc_client_type: '1'
              })
            )
            task.lastRequestAt = Date.now()
            check()
            media = parseMedia(response)
            if (media.work.id !== workId) throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
          } catch (error) {
            task.lastRequestAt = Date.now()
            if (error instanceof AppError && ['CANCELLED', 'CLOSING'].includes(error.code)) throw error
            if (
              error instanceof AppError &&
              [
                'RATE_LIMITED',
                'UPSTREAM_RISK_CONTROL',
                'AUTH_REQUIRED',
                'VERIFICATION_REQUIRED',
                'NETWORK_ERROR',
                'TIMEOUT',
                'BROWSER_NOT_READY',
                'BROWSER_CRASHED',
                'PAGE_CHANGED'
              ].includes(error.code)
            ) {
              task.nextIndex = index
              needsVerification = ['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)
              task.pauseReason = needsVerification ? 'verification' : 'limited'
              await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
              progress.current = task.nextIndex
              progress.status = 'paused'
              progress.pauseReason = task.pauseReason
              deferred = task.workIds.length - index
              this.changed()
              break
            }
            task.failed++
            recordMaintenanceFailure(failureReasons, maintenanceFailureReason(error))
            task.nextIndex = index + 1
            task.pauseReason = null
            await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.failed = task.failed
            this.changed()
            console.warn(`[author-id] refresh failed for work ${workId}`, error)
            await this.logs.append(
              'author-id-refresh.log',
              `${new Date().toISOString()} 作品失败 ${index + 1}/${task.workIds.length}，作品 ${workId}，${error instanceof AppError ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}\n`
            )
            continue
          }
          await this.database.call('updateWork', { work: media.work })
          const authorIdFilled = !!media.work.authorId && !hadAuthorId
          const coverFilled = !!media.work.coverUrl && !hadCover
          const durationFilled = (media.work.durationMs ?? 0) > 0 && !hadDuration
          const authorUrlFilled = !!media.work.authorUrl && !hadAuthorUrl
          const diggCountFilled = media.work.diggCount != null && !hadDiggCount
          if (authorIdFilled || coverFilled || durationFilled || authorUrlFilled || diggCountFilled) {
            task.updated++
            this.libraryRevision++
          } else {
            task.failed++
            recordMaintenanceFailure(failureReasons, '详情未提供可补齐的字段')
            await this.logs.append(
              'author-id-refresh.log',
              `${new Date().toISOString()} 作品失败 ${index + 1}/${task.workIds.length}，作品 ${workId}，原因：详情未提供可补齐的字段。\n`
            )
          }
          task.nextIndex = index + 1
          task.pauseReason = null
          await this.database.call('saveAuthorIdRefreshCheckpoint', { checkpoint: task })
          progress.current = task.nextIndex
          progress.updated = task.updated
          progress.failed = task.failed
          this.changed()
        }
        const stopped = this.authorIdRefreshStopRequested
        const completed = task.nextIndex >= task.workIds.length
        if (completed) {
          await this.database.call('deleteAuthorIdRefreshCheckpoint', { accountId })
        }
        const result = {
          total: task.workIds.length,
          updated: task.updated,
          failed: task.failed - failedBeforeRun,
          failureReasons: maintenanceFailureReasons(failureReasons),
          deferred: completed ? 0 : deferred || task.workIds.length - task.nextIndex,
          needsVerification,
          stopped
        }
        const deferredWorkIds = completed ? [] : task.workIds.slice(task.nextIndex)
        await this.logs.append(
          'author-id-refresh.log',
          `${new Date().toISOString()} ${stopped ? '手动停止' : result.deferred ? '稍后继续' : '补全结束'}：未补齐 ${result.failed + result.deferred} 条（失败 ${result.failed} 条，待处理 ${result.deferred} 条${deferredWorkIds.length ? `，待处理作品：${formatWorkIdList(deferredWorkIds)}` : ''}）；失败原因：${maintenanceFailureSummary(failureReasons)}。\n`
        )
        return result
      })
    } finally {
      this.authorIdRefreshRunning = false
      this.authorIdRefreshStopRequested = false
      this.authorIdRefreshProgress = null
      this.changed()
    }
  }
  private stopMissingAuthorIds(accountId: string): null {
    if (this.authorIdRefreshRunning && this.authorIdRefreshProgress?.accountId === accountId) {
      this.authorIdRefreshStopRequested = true
      this.authorIdRefreshProgress.stopping = true
      this.changed()
    }
    return null
  }
  /**
   * Rechecks every work locally marked unavailable by reading its detail again.
   * Works that are reachable again have their unavailable mark cleared and their
   * details imported back into the library; works that are still unavailable
   * keep the mark. Runs one detail read per second and supports resuming.
   */
  private async refreshUnavailable(accountId: string) {
    if (
      this.unavailableRefreshRunning ||
      this.coverRefreshRunning ||
      this.durationRefreshRunning ||
      this.authorIdRefreshRunning ||
      this.tailCheckRunning
    )
      throw new AppError('BUSY', '另一个元数据补全任务正在运行。')
    this.unavailableRefreshRunning = true
    this.unavailableRefreshStopRequested = false
    const progress: NonNullable<Snapshot['unavailableRefresh']> = {
      accountId,
      current: 0,
      total: 0,
      updated: 0,
      stillUnavailable: 0,
      failed: 0,
      status: 'running',
      pauseReason: null,
      stopping: false
    }
    this.unavailableRefreshProgress = progress
    try {
      this.changed()
      return await this.runBackground(accountId, async (check) => {
        await Promise.all([this.favorites.pause(), this.collection.pause()])
        await this.lane.run(true, () => this.identity(accountId, check))
        const checkpoint = await this.database.call('unavailableRefreshCheckpoint', { accountId })
        const works: Work[] = []
        for (let offset = 0; ; offset += 120) {
          check()
          const page = await this.database.call('unavailableWorks', { accountId, offset, limit: 120 })
          works.push(...page)
          progress.total = works.length
          this.changed()
          if (page.length < 120) break
        }
        if (!checkpoint && !works.length) {
          await this.logs.append(
            'unavailable-refresh.log',
            `${new Date().toISOString()} 复检结束：没有标记为不可见的作品。\n`
          )
          return {
            total: 0,
            updated: 0,
            stillUnavailable: 0,
            failed: 0,
            failureReasons: [],
            deferred: 0,
            needsVerification: false,
            stopped: false
          }
        }
        const task: UnavailableRefreshCheckpoint = checkpoint ?? {
          accountId,
          workIds: works.map((work) => work.id),
          nextIndex: 0,
          updated: 0,
          stillUnavailable: 0,
          failed: 0,
          lastRequestAt: Date.now(),
          pauseReason: null
        }
        progress.total = task.workIds.length
        progress.current = task.nextIndex
        progress.updated = task.updated
        progress.stillUnavailable = task.stillUnavailable
        progress.failed = task.failed
        progress.pauseReason = null
        await this.database.call('saveUnavailableRefreshCheckpoint', {
          checkpoint: { ...task, pauseReason: null }
        })
        task.pauseReason = null
        this.changed()
        await this.logs.append(
          'unavailable-refresh.log',
          `${new Date().toISOString()} ${
            checkpoint
              ? `继续复检：上次进度 ${task.nextIndex}/${task.workIds.length}`
              : `开始复检：待检测 ${task.workIds.length} 条`
          }。\n`
        )

        let deferred = 0
        let needsVerification = false
        const failureReasons = new Map<string, number>()
        const failedBeforeRun = task.failed
        const updatedBeforeRun = task.updated
        const stillBeforeRun = task.stillUnavailable
        for (let index = task.nextIndex; index < task.workIds.length; index++) {
          if (this.unavailableRefreshStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveUnavailableRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          const workId = task.workIds[index]!
          const remainingDelay = COVER_REFRESH_REQUEST_INTERVAL_MS - (Date.now() - task.lastRequestAt)
          if (remainingDelay > 0) await new Promise<void>((resolve) => setTimeout(resolve, remainingDelay))
          if (this.unavailableRefreshStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveUnavailableRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          check()
          let media: ReturnType<typeof parseMedia>
          try {
            const response = await this.lane.run(true, () =>
              this.engine.request(accountId, 'detail', {
                aweme_id: workId,
                publish_video_strategy_type: '2',
                pc_client_type: '1'
              })
            )
            task.lastRequestAt = Date.now()
            check()
            media = parseMedia(response)
            if (media.work.id !== workId) throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
          } catch (error) {
            task.lastRequestAt = Date.now()
            if (error instanceof AppError && ['CANCELLED', 'CLOSING'].includes(error.code)) throw error
            if (error instanceof AppError && error.code === 'CONTENT_UNAVAILABLE') {
              // Still unavailable: keep the mark and move on.
              task.stillUnavailable++
              task.nextIndex = index + 1
              task.pauseReason = null
              await this.database.call('saveUnavailableRefreshCheckpoint', { checkpoint: task })
              progress.current = task.nextIndex
              progress.stillUnavailable = task.stillUnavailable
              this.changed()
              await this.logs.append(
                'unavailable-refresh.log',
                `${new Date().toISOString()} 仍不可见 ${index + 1}/${task.workIds.length}，作品 ${workId}。\n`
              )
              continue
            }
            if (
              error instanceof AppError &&
              [
                'RATE_LIMITED',
                'UPSTREAM_RISK_CONTROL',
                'AUTH_REQUIRED',
                'VERIFICATION_REQUIRED',
                'NETWORK_ERROR',
                'TIMEOUT',
                'BROWSER_NOT_READY',
                'BROWSER_CRASHED',
                'PAGE_CHANGED'
              ].includes(error.code)
            ) {
              task.nextIndex = index
              needsVerification = ['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)
              task.pauseReason = needsVerification ? 'verification' : 'limited'
              await this.database.call('saveUnavailableRefreshCheckpoint', { checkpoint: task })
              progress.current = task.nextIndex
              progress.status = 'paused'
              progress.pauseReason = task.pauseReason
              deferred = task.workIds.length - index
              this.changed()
              break
            }
            task.failed++
            recordMaintenanceFailure(failureReasons, maintenanceFailureReason(error))
            task.nextIndex = index + 1
            task.pauseReason = null
            await this.database.call('saveUnavailableRefreshCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.failed = task.failed
            this.changed()
            console.warn(`[unavailable-refresh] recheck failed for work ${workId}`, error)
            await this.logs.append(
              'unavailable-refresh.log',
              `${new Date().toISOString()} 作品失败 ${index + 1}/${task.workIds.length}，作品 ${workId}，${error instanceof AppError ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}\n`
            )
            continue
          }
          await this.database.call('updateWork', { work: media.work })
          await this.database.call('setWorkAvailability', {
            workId,
            unavailable: false,
            coverCached: false,
            at: Date.now()
          })
          task.updated++
          this.libraryRevision++
          task.nextIndex = index + 1
          task.pauseReason = null
          await this.database.call('saveUnavailableRefreshCheckpoint', { checkpoint: task })
          progress.current = task.nextIndex
          progress.updated = task.updated
          this.changed()
          await this.logs.append(
            'unavailable-refresh.log',
            `${new Date().toISOString()} 恢复可见 ${index + 1}/${task.workIds.length}，作品 ${workId}。\n`
          )
        }
        const stopped = this.unavailableRefreshStopRequested
        const completed = task.nextIndex >= task.workIds.length
        if (completed) {
          await this.database.call('deleteUnavailableRefreshCheckpoint', { accountId })
        }
        const result = {
          total: task.workIds.length,
          updated: task.updated - updatedBeforeRun,
          stillUnavailable: task.stillUnavailable - stillBeforeRun,
          failed: task.failed - failedBeforeRun,
          failureReasons: maintenanceFailureReasons(failureReasons),
          deferred: completed ? 0 : deferred || task.workIds.length - task.nextIndex,
          needsVerification,
          stopped
        }
        const deferredWorkIds = completed ? [] : task.workIds.slice(task.nextIndex)
        await this.logs.append(
          'unavailable-refresh.log',
          `${new Date().toISOString()} ${stopped ? '手动停止' : result.deferred ? '稍后继续' : '复检结束'}：恢复可见 ${result.updated} 条，仍不可见 ${result.stillUnavailable} 条，失败 ${result.failed} 条，待处理 ${result.deferred} 条${deferredWorkIds.length ? `（待处理作品：${formatWorkIdList(deferredWorkIds)}）` : ''}；失败原因：${maintenanceFailureSummary(failureReasons)}。\n`
        )
        return result
      })
    } finally {
      this.unavailableRefreshRunning = false
      this.unavailableRefreshStopRequested = false
      this.unavailableRefreshProgress = null
      this.changed()
    }
  }
  private stopUnavailableRefresh(accountId: string): null {
    if (this.unavailableRefreshRunning && this.unavailableRefreshProgress?.accountId === accountId) {
      this.unavailableRefreshStopRequested = true
      this.unavailableRefreshProgress.stopping = true
      this.changed()
    }
    return null
  }
  /**
   * Checks the works at the tail of the like order (no recorded position) that
   * are still visible by reading their detail. A confirmed unavailable reply
   * writes the unavailable mark so the optional filter hides them; a successful
   * reply keeps them visible and refreshes their details. Runs one detail read
   * per second and supports pausing and resuming.
   */
  private async startTailCheck(accountId: string, options: { fresh?: boolean } = {}) {
    if (
      this.tailCheckRunning ||
      this.unavailableRefreshRunning ||
      this.coverRefreshRunning ||
      this.durationRefreshRunning ||
      this.authorIdRefreshRunning
    )
      throw new AppError('BUSY', '另一个元数据补全任务正在运行。')
    this.tailCheckRunning = true
    this.tailCheckStopRequested = false
    const progress: NonNullable<Snapshot['tailCheck']> = {
      accountId,
      current: 0,
      total: 0,
      unavailable: 0,
      failed: 0,
      status: 'running',
      pauseReason: null,
      stopping: false
    }
    this.tailCheckProgress = progress
    try {
      this.changed()
      return await this.runBackground(accountId, async (check) => {
        await Promise.all([this.favorites.pause(), this.collection.pause()])
        await this.lane.run(true, () => this.identity(accountId, check))
        let checkpoint = await this.database.call('tailCheckCheckpoint', { accountId })
        if (options.fresh) {
          await this.database.call('clearTailCheckConfirmed', { accountId })
          if (checkpoint) {
            await this.database.call('deleteTailCheckCheckpoint', { accountId })
            checkpoint = null
          }
        }
        const works: Work[] = []
        if (!checkpoint) {
          for (let offset = 0; ; offset += 120) {
            check()
            const page = await this.database.call('likedOrderTailVisible', {
              accountId,
              offset,
              limit: 120
            })
            works.push(...page)
            progress.total = works.length
            this.changed()
            if (page.length < 120) break
          }
        }
        if (!checkpoint && !works.length) {
          await this.logs.append(
            'like-order.log',
            `${new Date().toISOString()} 队尾检查结束：没有待检查的队尾作品。\n`
          )
          return {
            total: 0,
            unavailable: 0,
            failed: 0,
            failureReasons: [],
            deferred: 0,
            needsVerification: false,
            stopped: false
          }
        }
        const task: TailCheckCheckpoint = checkpoint ?? {
          accountId,
          workIds: works.map((work) => work.id),
          nextIndex: 0,
          unavailable: 0,
          failed: 0,
          lastRequestAt: Date.now(),
          pauseReason: null
        }
        progress.total = task.workIds.length
        progress.current = task.nextIndex
        progress.unavailable = task.unavailable
        progress.failed = task.failed
        progress.pauseReason = null
        await this.database.call('saveTailCheckCheckpoint', {
          checkpoint: { ...task, pauseReason: null }
        })
        task.pauseReason = null
        this.changed()
        await this.logs.append(
          'like-order.log',
          `${new Date().toISOString()} ${
            checkpoint
              ? `继续检查队尾作品：上次进度 ${task.nextIndex}/${task.workIds.length}，待检查作品：${formatWorkIdList(task.workIds.slice(task.nextIndex))}`
              : `开始检查队尾作品：待检测 ${task.workIds.length} 条，作品：${formatWorkIdList(task.workIds)}`
          }。\n`
        )

        const startIndex = task.nextIndex
        let deferred = 0
        let needsVerification = false
        const failureReasons = new Map<string, number>()
        const failedBeforeRun = task.failed
        const unavailableBeforeRun = task.unavailable
        for (let index = task.nextIndex; index < task.workIds.length; index++) {
          if (this.tailCheckStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveTailCheckCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          const workId = task.workIds[index]!
          const remainingDelay = COVER_REFRESH_REQUEST_INTERVAL_MS - (Date.now() - task.lastRequestAt)
          if (remainingDelay > 0) await new Promise<void>((resolve) => setTimeout(resolve, remainingDelay))
          if (this.tailCheckStopRequested) {
            task.nextIndex = index
            task.pauseReason = 'manual'
            await this.database.call('saveTailCheckCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.status = 'paused'
            progress.pauseReason = 'manual'
            deferred = task.workIds.length - index
            this.changed()
            break
          }
          check()
          let media: ReturnType<typeof parseMedia>
          try {
            const response = await this.lane.run(true, () =>
              this.engine.request(accountId, 'detail', {
                aweme_id: workId,
                publish_video_strategy_type: '2',
                pc_client_type: '1'
              })
            )
            task.lastRequestAt = Date.now()
            check()
            media = parseMedia(response)
            if (media.work.id !== workId) throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
          } catch (error) {
            task.lastRequestAt = Date.now()
            if (error instanceof AppError && ['CANCELLED', 'CLOSING'].includes(error.code)) throw error
            if (error instanceof AppError && error.code === 'CONTENT_UNAVAILABLE') {
              await this.saveWorkAvailability(workId, false)
              task.unavailable++
              task.nextIndex = index + 1
              task.pauseReason = null
              await this.database.call('saveTailCheckCheckpoint', { checkpoint: task })
              progress.current = task.nextIndex
              progress.unavailable = task.unavailable
              this.changed()
              await this.logs.append(
                'like-order.log',
                `${new Date().toISOString()} 队尾作品不可见 ${index + 1}/${task.workIds.length}，作品 ${workId}。\n`
              )
              continue
            }
            if (
              error instanceof AppError &&
              [
                'RATE_LIMITED',
                'UPSTREAM_RISK_CONTROL',
                'AUTH_REQUIRED',
                'VERIFICATION_REQUIRED',
                'NETWORK_ERROR',
                'TIMEOUT',
                'BROWSER_NOT_READY',
                'BROWSER_CRASHED',
                'PAGE_CHANGED'
              ].includes(error.code)
            ) {
              task.nextIndex = index
              needsVerification = ['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)
              task.pauseReason = needsVerification ? 'verification' : 'limited'
              await this.database.call('saveTailCheckCheckpoint', { checkpoint: task })
              progress.current = task.nextIndex
              progress.status = 'paused'
              progress.pauseReason = task.pauseReason
              deferred = task.workIds.length - index
              this.changed()
              break
            }
            task.failed++
            recordMaintenanceFailure(failureReasons, maintenanceFailureReason(error))
            task.nextIndex = index + 1
            task.pauseReason = null
            await this.database.call('saveTailCheckCheckpoint', { checkpoint: task })
            progress.current = task.nextIndex
            progress.failed = task.failed
            this.changed()
            console.warn(`[tail-check] detail failed for work ${workId}`, error)
            await this.logs.append(
              'like-order.log',
              `${new Date().toISOString()} 队尾作品失败 ${index + 1}/${task.workIds.length}，作品 ${workId}，${error instanceof AppError ? `${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}\n`
            )
            continue
          }
          await this.database.call('updateWork', { work: media.work })
          await this.saveWorkAvailability(workId, true)
          await this.database.call('markTailCheckConfirmed', { accountId, workId })
          task.nextIndex = index + 1
          task.pauseReason = null
          await this.database.call('saveTailCheckCheckpoint', { checkpoint: task })
          progress.current = task.nextIndex
          this.changed()
          await this.logs.append(
            'like-order.log',
            `${new Date().toISOString()} 队尾作品可见 ${index + 1}/${task.workIds.length}，作品 ${workId}。\n`
          )
        }
        const stopped = this.tailCheckStopRequested
        const completed = task.nextIndex >= task.workIds.length
        if (completed) await this.database.call('deleteTailCheckCheckpoint', { accountId })
        const result = {
          total: task.workIds.length,
          unavailable: task.unavailable - unavailableBeforeRun,
          failed: task.failed - failedBeforeRun,
          failureReasons: maintenanceFailureReasons(failureReasons),
          deferred: completed ? 0 : deferred || task.workIds.length - task.nextIndex,
          needsVerification,
          stopped
        }
        const checkedWorkIds = task.workIds.slice(startIndex, task.nextIndex)
        await this.logs.append(
          'like-order.log',
          `${new Date().toISOString()} ${stopped ? '手动停止' : result.deferred ? '稍后继续' : '队尾检查结束'}：检查 ${result.total - result.deferred} 条${checkedWorkIds.length ? `（作品：${formatWorkIdList(checkedWorkIds)}）` : ''}，确认不可见 ${result.unavailable} 条，失败 ${result.failed} 条，待处理 ${result.deferred} 条；失败原因：${maintenanceFailureSummary(failureReasons)}。\n`
        )
        return result
      })
    } finally {
      this.tailCheckRunning = false
      this.tailCheckStopRequested = false
      this.tailCheckProgress = null
      this.changed()
    }
  }
  private stopTailCheck(accountId: string): null {
    if (this.tailCheckRunning && this.tailCheckProgress?.accountId === accountId) {
      this.tailCheckStopRequested = true
      this.tailCheckProgress.stopping = true
      this.changed()
    }
    return null
  }
  private async runBackground<T>(
    accountId: string,
    operation: (check: () => void) => Promise<T>
  ): Promise<T> {
    const epoch = this.epoch
    const check = () => {
      if (this.closing) throw new AppError('CLOSING', '应用正在退出，未发送新的请求。')
      if (epoch !== this.epoch) throw new AppError('CANCELLED', '操作已停止，旧结果已丢弃。')
    }
    await this.exclusive(async () => {
      check()
      if (this.accountAction) throw new AppError('BUSY', '账号操作正在收口，请稍候。')
      await this.active(accountId)
      check()
    })
    const result = await operation(check)
    check()
    return result
  }
  private async guarded<T>(accountId: string, operation: (check: () => void) => Promise<T>): Promise<T> {
    const epoch = this.epoch
    const check = () => {
      if (epoch !== this.epoch) throw new AppError('CANCELLED', '操作已停止，旧结果已丢弃。')
    }
    await this.exclusive(async () => {
      if (this.closing) throw new AppError('CLOSING', '应用正在退出，未发送新的请求。')
      if (this.accountAction) throw new AppError('BUSY', '账号操作正在收口，请稍候。')
      check()
      await this.active(accountId)
      this.busy = true
    })
    this.changed()
    try {
      const result = await operation(check)
      check()
      return result
    } finally {
      this.busy = false
      this.changed()
    }
  }
  private async identity(accountId: string, check: () => void): Promise<Account> {
    const identity = parseIdentity(await this.engine.request(accountId, 'self'))
    check()
    try {
      const account = await this.database.call('bindAccount', { accountId, ...identity })
      check()
      this.health.observe(accountId, 'self')
      return account
    } catch (error) {
      if (error instanceof AppError) this.health.observe(accountId, 'self', error.code)
      if (error instanceof AppError && ['IDENTITY_MISMATCH', 'DUPLICATE_ACCOUNT'].includes(error.code))
        this.engine.requireAttention(accountId, 'login', { operation: 'self', parameters: {} })
      throw error
    }
  }
  private async verifyAccess(
    accountId: string,
    target: AccessTarget | null,
    check: () => void,
    loginCheck = false
  ): Promise<Account> {
    const account = await this.active(accountId)
    this.assertAvailable(accountId, target ? [target.operation] : [])
    check()
    let identity: ReturnType<typeof parseIdentity>
    try {
      identity = parseIdentity(
        await this.engine.request(accountId, 'self', {}, { recovery: true, loginCheck })
      )
    } catch (error) {
      // Before login, self can reject with HTTP 200 instead of an empty user.
      // Only this identity check uses the two-second login cadence. Explicit
      // HTTP rate limits and failures of the blocked business API stay distinct.
      if (loginCheck && error instanceof AppError && error.code === 'API_REJECTED')
        throw new AppError('LOGIN_PENDING', '尚未取得已登录身份，请完成窗口中的登录。')
      throw error
    }
    check()
    if (account.remoteId && account.remoteId !== identity.remoteId)
      throw new AppError(
        'IDENTITY_MISMATCH',
        '窗口登录的身份与这个账号不一致，请切回原账号或添加新的本地账号。'
      )
    if (target && target.operation !== 'self') {
      const data = await this.engine.request(
        accountId,
        target.operation,
        target.operation === 'likes' || target.operation === 'folders'
          ? { ...target.parameters, sec_user_id: identity.remoteId }
          : target.parameters,
        { recovery: true }
      )
      check()
      if (target.operation === 'likes') parseLikedPage(data)
      else if (target.operation === 'folders') parseFavoriteFolders(data)
      else if (['favorites', 'folderItems'].includes(target.operation)) parseFavoritesPage(data)
      else if (target.operation === 'detail') {
        if (String(data.aweme_detail?.aweme_id) !== target.parameters.aweme_id)
          throw new AppError('WORK_UNAVAILABLE', '原作品详情尚未恢复，请稍后重试。')
      }
    }
    check()
    const state = await this.engine.pageState(accountId)
    check()
    if (!state.ready) throw new AppError('BROWSER_NOT_READY', '抖音页面尚未就绪，请稍候核验。')
    if (state.captcha) throw new AppError('VERIFICATION_REQUIRED', '请先完成抖音窗口中的安全验证。')
    const bound = await this.database.call('bindAccount', { accountId, ...identity })
    check()
    // Only the complete read-only recovery check grants this UI evidence.
    // A healthy self response followed by a failed target must not unlock it.
    this.health.observe(accountId, 'self')
    const at = Date.now()
    for (const operation of new Set(['self', target?.operation ?? 'self']))
      this.accessChecks.set(JSON.stringify([accountId, operation]), { accountId, operation, at })
    return bound
  }
  private async checkHealth(accountId: string): Promise<HealthSnapshot> {
    const existing = this.healthRuns.get(accountId)
    if (existing) return existing
    const run = (async () => {
      await this.active(accountId)
      this.engine.allowAttention()
      this.health.begin(accountId)
      this.changed()
      let completed = false
      try {
        await this.run(accountId, async (check) => {
          const identityWaiting = this.engine.recovery(accountId).some((r) => r.operation === 'self')
          let identity: Account
          try {
            identity = await this.verifyAccess(accountId, null, check, true)
          } catch (caught) {
            const error =
              caught instanceof AppError
                ? caught
                : new AppError('STORAGE_ERROR', '暂时无法读取本地账号信息。')
            if (error instanceof AppError) {
              this.health.observe(accountId, 'self', error.code, error.retryAt, !identityWaiting, error.rule)
              if (
                [
                  'AUTH_REQUIRED',
                  'LOGIN_PENDING',
                  'IDENTITY_MISMATCH',
                  'DUPLICATE_ACCOUNT',
                  'VERIFICATION_REQUIRED'
                ].includes(error.code)
              ) {
                this.healthAfterAuth.add(accountId)
                this.engine.requireAttention(
                  accountId,
                  error.code === 'VERIFICATION_REQUIRED' ? 'verification' : 'login',
                  { operation: 'self', parameters: {} }
                )
              }
            }
            if (error instanceof AppError && ['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING'].includes(error.code))
              throw error
            return
          }
          const likes = await this.database.call('collection', { accountId })
          const favorites = await this.database.call('favoritesTask', { accountId })
          const targets: AccessTarget[] = [
            {
              operation: 'likes',
              parameters: { sec_user_id: identity.remoteId!, max_cursor: '0', count: '18' }
            },
            { operation: 'favorites', parameters: { cursor: '0', count: '20' } },
            {
              operation: 'folders',
              parameters: { sec_user_id: identity.remoteId!, cursor: '0', count: '20' }
            }
          ]
          if (likes?.errorCode && likes.cursor !== '0')
            targets.push({
              operation: 'likes',
              parameters: { sec_user_id: identity.remoteId!, max_cursor: likes.cursor, count: '18' }
            })
          if (favorites?.stage === 'folder' && favorites.folderId)
            targets.push({
              operation: 'folderItems',
              parameters: { collects_id: favorites.folderId, cursor: favorites.cursor, count: '20' }
            })
          for (const issue of (favorites?.issues ?? []).slice(0, 5))
            targets.push({
              operation: 'folderItems',
              parameters: { collects_id: issue.folderId, cursor: '0', count: '20' }
            })
          const original = this.engine.recoveryTarget(accountId)
          if (original && ['likes', 'favorites', 'folders', 'folderItems'].includes(original.operation))
            targets.push(original)
          const seen = new Set<string>(),
            failed = new Set<string>()
          let attention = false
          for (const target of targets) {
            check()
            const key = JSON.stringify(target)
            if (seen.has(key)) continue
            seen.add(key)
            let attempted = false
            try {
              this.engine.assertAvailable(accountId, target.operation)
              attempted = true
              const data = await this.engine.request(accountId, target.operation, target.parameters, {
                recovery: true
              })
              const page =
                target.operation === 'likes'
                  ? parseLikedPage(data, { allowEmpty: true })
                  : target.operation === 'folders'
                    ? parseFavoriteFolders(data, { allowEmpty: true })
                    : parseFavoritesPage(data, { allowEmpty: true })
              // Refresh folder-item evidence even after a completed sync. Otherwise
              // its old successful entry expires while the manual check never revisits it.
              if (
                'folders' in page &&
                page.folders.length &&
                !targets.some((t) => t.operation === 'folderItems')
              )
                targets.push({
                  operation: 'folderItems',
                  parameters: { collects_id: page.folders[0]!.id, cursor: '0', count: '20' }
                })
              if (page.hasMore && ('folders' in page ? !page.folders.length : !page.items.length))
                throw new AppError('EMPTY_PAGE', '暂时未能取得可用内容，请稍后核验。')
              check()
              if (failed.has(target.operation)) continue
              this.health.observe(accountId, target.operation)
            } catch (error) {
              if (!(error instanceof AppError)) throw error
              if (['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING'].includes(error.code)) throw error
              // One failed operation counts once per explicit round, even with several folders.
              const first = !failed.has(target.operation)
              failed.add(target.operation)
              this.health.observe(
                accountId,
                target.operation,
                error.code,
                error.retryAt,
                first && attempted,
                error.rule
              )
              if (['AUTH_REQUIRED', 'VERIFICATION_REQUIRED'].includes(error.code)) {
                this.healthAfterAuth.add(accountId)
                attention = true
                this.engine.requireAttention(
                  accountId,
                  error.code === 'AUTH_REQUIRED' ? 'login' : 'verification',
                  target
                )
                break
              }
            }
          }
          // A healthy folder cannot erase the failure of another checked folder.
          for (const operation of failed) {
            const entry = this.health.snapshot(accountId).entries.find((e) => e.operation === operation)
            if (entry?.status === 'normal') this.health.observe(accountId, operation, 'INVALID_RESPONSE')
          }
          if ((favorites?.issues?.length ?? 0) > 5)
            this.health.observe(accountId, 'folderItems', 'MORE_CHECKS')
          if (!attention) {
            this.engine.hide(accountId)
            this.authentication.stop()
          }
        })
        completed = true
        return this.health.snapshot(accountId)
      } catch (error) {
        if (
          error instanceof AppError &&
          ['CANCELLED', 'ACCOUNT_CHANGED', 'CLOSING', 'BUSY'].includes(error.code)
        )
          throw error
        const failure =
          error instanceof AppError ? error : new AppError('STORAGE_ERROR', '暂时无法完成本地检查。')
        this.health.observe(accountId, 'self', failure.code, failure.retryAt, true, failure.rule)
        completed = true
        this.record(accountId, {
          kind: 'task',
          operation: 'self',
          code: failure.code,
          message: '状态核验未完成，请查看诊断详情。'
        })
        return this.health.snapshot(accountId)
      } finally {
        this.health.finish(accountId, completed)
        this.changed()
      }
    })()
    const result = run.then(() => this.health.snapshot(accountId))
    this.healthRuns.set(accountId, result)
    try {
      return await result
    } finally {
      if (this.healthRuns.get(accountId) === result) this.healthRuns.delete(accountId)
    }
  }
  private async collectionAction(
    accountId: string,
    source: 'likes' | 'favorites',
    action: 'top' | 'down' | 'stop' | 'folders' | 'rescan',
    folderId?: string
  ) {
    await this.active(accountId)
    if (action === 'rescan') {
      if (
        this.coverRefreshRunning ||
        this.durationRefreshRunning ||
        this.authorIdRefreshRunning ||
        this.unavailableRefreshRunning ||
        this.tailCheckRunning
      )
        throw new AppError('BUSY', '请先停止元数据补全任务，再重新扫描列表。')
      if (this.collection.running || this.favorites.running || this.unlike.running)
        throw new AppError('BUSY', '请先停止当前任务，再重新扫描列表。')
      // A list rescan refreshes author IDs directly, so the old detail-scan
      // checkpoint is stale. Clear it; the next detail run re-queries current data.
      await this.database.call('deleteAuthorIdRefreshCheckpoint', { accountId })
      this.authorIdRefreshProgress = null
      this.changed()
      if (source === 'favorites') {
        await this.execute('favoritesStart', { accountId, mode: 'sync' })
        return
      }
      await this.exclusive(async () => {
        await this.active(accountId)
        this.assertAvailable(accountId, ['likes'])
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务。')
        await this.collection.start(accountId, 'full', 'rescan')
      })
      return
    }
    if (source === 'favorites') {
      if (action === 'stop') {
        const normal = await this.database.call('favoritesTask', { accountId }),
          top = await this.database.call('favoritesTask', { accountId, mode: 'update' })
        for (const task of [normal, top])
          if (task && task.status !== 'completed' && task.status !== 'stopped')
            await this.execute('favoritesControl', {
              accountId,
              taskId: task.id,
              mode: task.mode,
              action: 'stop'
            })
      } else if (action === 'folders' && folderId)
        await this.execute('favoritesStart', {
          accountId,
          mode: 'sync',
          stage: 'folder',
          folderId
        })
      else
        await this.execute('favoritesStart', {
          accountId,
          mode: action === 'top' ? 'update' : 'sync',
          ...(action === 'folders' ? { stage: 'folders' } : {})
        })
      return
    }
    const task = await this.database.call('collection', { accountId })
    if (action === 'stop') {
      if (task && task.status !== 'completed' && task.status !== 'stopped')
        await this.execute('collectionControl', { accountId, taskId: task.id, action: 'stop' })
      return
    }
    if (action === 'top') {
      await this.execute('collectionStart', { accountId, mode: 'incremental' })
      return
    }
    if (task && task.status !== 'completed') {
      // Finish an interrupted head before continuing its preserved historical cursor.
      this.assertAvailable(accountId, ['likes'])
      if (task.mode === 'incremental') {
        await this.exclusive(async () => {
          await this.active(accountId)
          if (this.collection.running || this.favorites.running || this.unlike.running)
            throw new AppError('BUSY', '请先停止当前任务。')
          this.assertAvailable(accountId, ['likes'])
          await this.database.call('updateCollection', {
            accountId,
            taskId: task.id,
            status: task.status,
            reason: task.reason,
            mode: 'update'
          })
          await this.collection.control(accountId, task.id, 'resume')
        })
      } else await this.execute('collectionControl', { accountId, taskId: task.id, action: 'resume' })
    } else {
      const checkpoint = await this.database.call('checkpoint', { accountId })
      const mode = task?.tailCursor != null && !checkpoint?.hasMore ? 'recheck' : 'update'
      await this.execute('collectionStart', { accountId, mode })
    }
  }
  private clearAccessChecks(accountId: string): void {
    for (const [key, item] of this.accessChecks)
      if (item.accountId === accountId) this.accessChecks.delete(key)
  }
  private assertAvailable(accountId: string, operations: Operation[]): void {
    for (const operation of new Set<Operation>(['self', ...operations]))
      this.engine.assertAvailable(accountId, operation)
  }
  private publishDrawerImport(): void {
    const current = this.drawerImport
    if (!current) return
    const { cancel: _cancel, ...progress } = current
    this.onDrawerImportProgress(progress)
    this.changed()
  }
  /**
   * Moves the import into its terminal phase and keeps the outcome visible in
   * the cabinet view briefly before clearing it.
   */
  private finishDrawerImport(
    terminal: Pick<DrawerImportProgress, 'phase' | 'message'> &
      Partial<Pick<DrawerImportProgress, 'page' | 'imported' | 'skipped' | 'title' | 'drawerId'>>
  ): void {
    if (!this.drawerImport) return
    Object.assign(this.drawerImport, terminal)
    this.publishDrawerImport()
    if (this.drawerImportNotice) clearTimeout(this.drawerImportNotice)
    const owned = this.drawerImport
    // Failures stay on screen until the user retries or dismisses them.
    if (owned.failures?.length) return
    this.drawerImportNotice = setTimeout(() => {
      this.drawerImportNotice = null
      if (this.drawerImport === owned) {
        this.drawerImport = null
        this.changed()
      }
    }, DRAWER_IMPORT_NOTICE_MS)
    this.drawerImportNotice.unref?.()
  }
  private assertDrawerImportReady(action: string): void {
    if (this.drawerImport && ['resolving', 'importing'].includes(this.drawerImport.phase))
      throw new AppError('BUSY', `已有一个合集正在导入，请等待完成或先停止它，再${action}。`)
    if (this.collection.running || this.favorites.running || this.unlike.running)
      throw new AppError('BUSY', `请先停止其他采集或取消点赞 / 收藏任务，再${action}。`)
  }
  /**
   * Starts a background collection import or refresh and publishes its state
   * through the snapshot until the outcome has been shown for a while.
   */
  private startDrawerCollectionImport(
    accountId: string,
    mode: 'import' | 'update',
    initialTitle: string,
    run: (
      onProgress: (progress: {
        phase: 'resolving' | 'importing'
        page: number
        imported: number
        skipped: number
        title: string
        drawerId: string | null
      }) => void,
      check: () => void
    ) => Promise<{
      cancelled: boolean
      drawer: FavoriteDrawer | null
      mixId: string
      mixTitle: string
      added: number
      skipped: number
      pages: number
    }>
  ): string {
    const state: DrawerImportProgress & { cancel: boolean } = {
      id: randomUUID(),
      accountId,
      mode,
      phase: 'resolving',
      page: 0,
      imported: 0,
      skipped: 0,
      title: initialTitle,
      drawerId: null,
      message: null,
      cancel: false
    }
    this.drawerImport = state
    this.publishDrawerImport()
    const verb = mode === 'update' ? '更新' : '导入'
    const task = this.runBackground(accountId, async (check) => {
      const guard = () => {
        check()
        if (this.drawerImport !== state || state.cancel)
          throw new AppError('CANCELLED', `已停止${verb}合集。`)
      }
      try {
        const result = await run((progress) => {
          if (this.drawerImport !== state) return
          state.phase = progress.phase
          state.page = progress.page
          state.imported = progress.imported
          state.skipped = progress.skipped
          if (progress.title) state.title = progress.title
          state.drawerId = progress.drawerId
          this.publishDrawerImport()
        }, guard)
        if (this.drawerImport !== state) return
        const title = result.drawer?.title ?? result.mixTitle
        if (result.cancelled) {
          this.finishDrawerImport({
            phase: 'cancelled',
            page: result.pages,
            imported: result.added,
            skipped: result.skipped,
            title: title || state.title,
            drawerId: result.drawer?.id ?? state.drawerId,
            message: result.added
              ? `已停止${verb}，已新增的 ${result.added} 条作品保留在抽屉中。`
              : `已停止${verb}合集。`
          })
        } else if (mode === 'update') {
          this.finishDrawerImport({
            phase: 'completed',
            page: result.pages,
            imported: result.added,
            skipped: result.skipped,
            title,
            drawerId: result.drawer?.id ?? null,
            message: result.added
              ? `合集“${title}”已更新，新增 ${result.added} 条作品${result.skipped ? `（${result.skipped} 条已在抽屉中）` : ''}。`
              : `合集“${title}”已是最新，没有新增作品${result.skipped ? `（共 ${result.skipped} 条）` : ''}。`
          })
        } else {
          this.finishDrawerImport({
            phase: 'completed',
            page: result.pages,
            imported: result.added,
            skipped: result.skipped,
            title,
            drawerId: result.drawer?.id ?? null,
            message: `已导入合集“${title}”，共 ${result.added} 条作品${
              result.skipped ? `（${result.skipped} 条已在抽屉中）` : ''
            }。`
          })
        }
      } catch (error) {
        if (this.drawerImport !== state) return
        const detail = publicError(error)
        const partial = state.imported
        this.finishDrawerImport({
          phase: detail.code === 'CANCELLED' ? 'cancelled' : 'failed',
          message: partial ? `${detail.message}（已导入的 ${partial} 条作品保留在抽屉中）` : detail.message
        })
      } finally {
        this.libraryRevision++
        this.changed()
      }
    })
    void task.catch((error) => {
      if (this.drawerImport !== state) return
      const detail = publicError(error)
      this.finishDrawerImport({
        phase: detail.code === 'CANCELLED' ? 'cancelled' : 'failed',
        message: detail.message
      })
    })
    return state.id
  }
  /**
   * Starts a background import of several collections picked from 收藏 → 合集.
   * Each collection becomes its own drawer; failures are kept so the user can
   * retry just those collections from the status bar.
   */
  private startDrawerBatchImport(accountId: string, mixIds: string[], retry = false): string {
    const state: DrawerImportProgress & { cancel: boolean } = {
      id: randomUUID(),
      accountId,
      mode: 'import',
      phase: 'resolving',
      page: 0,
      imported: 0,
      skipped: 0,
      title: '',
      drawerId: null,
      message: null,
      batch: {
        index: 0,
        total: mixIds.length,
        succeeded: 0,
        skippedCollections: 0,
        failed: 0,
        added: 0
      },
      failures: [],
      cancel: false
    }
    this.drawerImport = state
    this.publishDrawerImport()
    const task = this.runBackground(accountId, async (check) => {
      const guard = () => {
        check()
        if (this.drawerImport !== state || state.cancel) throw new AppError('CANCELLED', '已停止导入合集。')
      }
      try {
        const result = await this.favoriteActions.importDrawersFromMixes(accountId, mixIds, {
          onProgress: (progress) => {
            if (this.drawerImport !== state) return
            state.phase = progress.phase
            state.page = progress.page
            state.imported = progress.imported
            state.skipped = progress.skipped
            if (progress.title) state.title = progress.title
            state.drawerId = progress.drawerId
            state.batch = progress.batch
            this.publishDrawerImport()
          },
          check: guard,
          retry
        })
        if (this.drawerImport !== state) return
        state.failures = result.failures
        state.batch = {
          ...(state.batch ?? {
            index: mixIds.length,
            total: mixIds.length,
            succeeded: 0,
            skippedCollections: 0,
            failed: 0,
            added: 0
          }),
          index: mixIds.length,
          succeeded: result.succeeded,
          skippedCollections: result.skippedCollections,
          failed: result.failures.length,
          added: result.added
        }
        const parts = [`已导入 ${result.succeeded} 个合集（共 ${result.added} 条作品）`]
        if (result.skippedCollections) parts.push(`跳过 ${result.skippedCollections} 个已导入的合集`)
        if (result.failures.length) parts.push(`${result.failures.length} 个合集导入失败`)
        const summary = parts.join('，')
        if (result.cancelled) {
          this.finishDrawerImport({ phase: 'cancelled', message: `已停止导入：${summary}。` })
        } else {
          this.finishDrawerImport({
            phase: result.failures.length && !result.succeeded ? 'failed' : 'completed',
            message: `${summary}。`
          })
        }
      } catch (error) {
        if (this.drawerImport !== state) return
        const detail = publicError(error)
        this.finishDrawerImport({
          phase: detail.code === 'CANCELLED' ? 'cancelled' : 'failed',
          message: detail.message
        })
      } finally {
        this.libraryRevision++
        this.changed()
      }
    })
    void task.catch((error) => {
      if (this.drawerImport !== state) return
      const detail = publicError(error)
      this.finishDrawerImport({
        phase: detail.code === 'CANCELLED' ? 'cancelled' : 'failed',
        message: detail.message
      })
    })
    return state.id
  }
  private async favoriteReadOperation(
    accountId: string,
    mode: 'sync' | 'update' = 'sync',
    probe = false
  ): Promise<Operation> {
    const task = await this.database.call('favoritesTask', { accountId, mode })
    if (mode === 'update' || !task || task.status === 'completed' || (probe && task.status === 'partial'))
      return 'favorites'
    if (task.status === 'partial')
      return task.incomplete || !task.foldersDeferred ? 'favorites' : 'folderItems'
    return task.stage === 'all' ? 'favorites' : task.stage === 'folders' ? 'folders' : 'folderItems'
  }
  private async quiesce(): Promise<void> {
    if (this.drawerImport && ['resolving', 'importing'].includes(this.drawerImport.phase))
      this.drawerImport.cancel = true
    await this.unlike.stop()
    await this.favoriteActions.idle(true)
    const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
    this.epoch++
    this.engine.release()

    await Promise.all([paused, this.whenFavoriteSyncIdle()])
    await this.lane.idle()
  }
  async execute(command: Command, input: any): Promise<unknown> {
    if (this.closing) throw new AppError('CLOSING', '应用正在退出。')
    if (
      [
        'login',
        'probe',
        'collectionStart',
        'favoritesStart',
        'favoritesProbe',
        'unlikeStart',
        'collectPage',
        'favoriteEditor',
        'favoriteSave',
        'favoriteCreateFolder',
        'favoriteFolderEditLocal',
        'favoriteFolderRenameCloud',
        'favoriteFolderDeleteCloud',
        'favoriteFoldersReconcile',
        'favoriteFolderRemoveWorks',
        'favoriteFolderMoveWorks',
        'favoriteFolderUpdateWorks',
        'favoriteFolderAddWorks',
        'aiClassifyFavorites',
        'aiSuggestFolders',
        'aiResumeClassification',
        'aiImportClassificationLog',
        'favoriteFoldersRefresh',
        'favoriteFolderDiff',
        'favoriteSyncToCloud',
        'favoriteSyncAutoStart',
        'favoriteDrawerImport',
        'favoriteMixesList',
        'favoriteDrawerImportBatch',
        'favoriteDrawerUpdateCollection'
      ].includes(command) ||
      (['collectionControl', 'favoritesControl', 'unlikeControl'].includes(command) &&
        input.action === 'resume')
    )
      this.engine.allowAttention()
    if (
      ['collectionControl', 'favoritesControl', 'unlikeControl'].includes(command) &&
      input.action === 'stop' &&
      this.authentication.snapshot()?.accountId === input.accountId
    )
      this.engine.dismissAttention(input.accountId)
    if (
      this.accountAction &&
      ![
        'snapshot',
        'query',
        'runtimeEvents',
        'diagnostics',
        'dataInfo',
        'theme',
        'windowPresentation'
      ].includes(command)
    )
      throw new AppError('BUSY', '账号操作正在收口，请稍候。')
    if (
      this.unlike.running &&
      [
        'createAccount',
        'switchAccount',
        'collectPage',
        'collectionStart',
        'deleteLocal',
        'favoriteEditor',
        'favoriteSave',
        'favoriteCreateFolder',
        'favoriteFolderCreateLocal',
        'favoriteFolderEditLocal',
        'favoriteFolderRenameCloud',
        'favoriteFolderDeleteCloud',
        'favoriteFolderDeleteLocal',
        'favoriteDrawerCreate',
        'favoriteDrawerDelete',
        'favoriteDrawerAddFolders',
        'favoriteDrawerRemoveFolders',
        'favoriteDrawerImport',
        'favoriteMixesList',
        'favoriteDrawerImportBatch',
        'favoriteDrawerImportDismiss',
        'favoriteDrawerUpdateCollection',
        'favoriteFoldersReconcile',
        'favoriteFolderMoveWorks',
        'favoriteFolderUpdateWorks',
        'favoriteFolderAddWorks',
        'aiClassifyFavorites',
        'aiSuggestFolders',
        'aiResumeClassification',
        'aiImportClassificationLog',
        'favoriteFoldersRefresh',
        'favoriteFolderDiff',
        'favoriteSyncToCloud',
        'favoriteSyncAutoStart',
        'unlikeVerify'
      ].includes(command)
    )
      throw new AppError('BUSY', '请先停止取消点赞或收藏任务，等待当前请求结果保存。')
    switch (command) {
      case 'appPreferences': {
        const previous = await this.database.call('appPreferences', {})
        const value = await this.database.call('appPreferences', input)
        if (value.coverCachePath !== previous.coverCachePath) {
          const userData = app.getPath('userData')
          const source = resolveCoverCacheDir(previous.coverCachePath, userData)
          const destination = resolveCoverCacheDir(value.coverCachePath, userData)
          void migrateCoverCache(source, destination)
            .then((moved) => {
              if (moved) console.info(`[cover] migrated ${moved} covers to ${destination}`)
            })
            .catch((error) =>
              console.warn(
                `[cover] migration failed: ${error instanceof Error ? error.message : String(error)}`
              )
            )
        }
        if (value.mediaCachePath !== previous.mediaCachePath) {
          const userData = app.getPath('userData')
          const source = resolveMediaCacheDir(previous.mediaCachePath, userData)
          const destination = resolveMediaCacheDir(value.mediaCachePath, userData)
          void migrateMediaCache(source, destination)
            .then((moved) => {
              if (moved) console.info(`[media-cache] migrated ${moved} works to ${destination}`)
            })
            .catch((error) =>
              console.warn(
                `[media-cache] migration failed: ${error instanceof Error ? error.message : String(error)}`
              )
            )
        }
        if (value.backupPath !== previous.backupPath) {
          const userData = app.getPath('userData')
          const source = resolveBackupDir(previous.backupPath, userData)
          const destination = resolveBackupDir(value.backupPath, userData)
          void migrateBackups(source, destination)
            .then((moved) => {
              if (moved) console.info(`[backup] migrated ${moved} backups to ${destination}`)
            })
            .catch((error) =>
              console.warn(
                `[backup] migration failed: ${error instanceof Error ? error.message : String(error)}`
              )
            )
        }
        this.mediaCache?.updatePreferences(value)
        if (
          this.mediaCache &&
          value.mediaCacheEnabled &&
          (value.mediaCacheLimitMb !== previous.mediaCacheLimitMb || !previous.mediaCacheEnabled)
        ) {
          void this.mediaCache
            .trim(value)
            .catch((error) =>
              console.warn(
                `[media-cache] trim failed: ${error instanceof Error ? error.message : String(error)}`
              )
            )
        }
        this.parent()?.webContents.setZoomFactor(value.zoom)
        if (
          value.hideUnavailableWorks !== previous.hideUnavailableWorks ||
          (value.hideUnavailableWorks &&
            value.hideUnavailableIncludeCovers !== previous.hideUnavailableIncludeCovers)
        )
          this.libraryRevision++
        this.changed()
        return value
      }
      case 'checkDatabase':
        return this.database.call('checkDatabase', {})
      case 'copyText':
        clipboard.writeText(input.text)
        return null
      case 'openAuthorProfile':
        await this.active(input.accountId)
        await this.engine.openAuthorProfile(input.accountId, input.authorId, input.authorUrl)
        return null
      case 'copyDiagnostics': {
        const diagnostic = await this.execute('diagnostics', {})
        await clipboard.writeText(
          JSON.stringify(
            {
              application: 'MyLike',
              version,
              platform: process.platform,
              arch: process.arch,
              runtime: diagnostic
            },
            null,
            2
          )
        )
        return null
      }
      case 'openReleases':
        try {
          await shell.openExternal(PROJECT_RELEASES_URL)
        } catch {
          throw new AppError('OPEN_BROWSER_FAILED', '无法打开系统默认浏览器，请稍后重试。')
        }
        return null
      case 'openExternalUrl': {
        const url = String(input.url ?? '')
        if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new AppError('INVALID_INPUT', '操作参数无效。')
        try {
          await shell.openExternal(url)
        } catch {
          throw new AppError('OPEN_BROWSER_FAILED', '无法打开链接，请检查默认浏览器设置后重试。')
        }
        return null
      }
      case 'checkUpdate':
        return this.checkUpdate()
      case 'downloadUpdate':
        return this.startUpdateDownload()
      case 'snapshot':
        return this.snapshot()
      case 'runtimeEvents':
        await this.active(input.accountId)
        return this.database.call('runtimeEvents', { accountId: input.accountId })
      case 'createAccount':
        return this.exclusive(async () => {
          if (this.lane.pending || this.collection.running || this.favorites.running || this.unlike.running)
            throw new AppError('BUSY', '请先暂停采集并等待当前请求结束。')
          const account = await this.database.call('createAccount', { id: randomUUID(), name: input.name })
          this.epoch++
          this.engine.release()

          await this.database.call('setting', { key: 'activeAccount', value: account.id })
          this.changed()
          return account
        })
      case 'switchAccount':
        return this.exclusive(async () => {
          if (this.lane.pending || this.collection.running || this.favorites.running || this.unlike.running)
            throw new AppError('BUSY', '请先暂停采集，等待请求收口后再切换账号。')
          if (!(await this.database.call('accounts', undefined)).some((a) => a.id === input.accountId))
            throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在。')
          if (this.busy) throw new AppError('BUSY', '请先停止当前请求。')
          this.epoch++
          this.engine.release()

          await this.database.call('setting', { key: 'activeAccount', value: input.accountId })
          this.changed()
          return null
        })
      case 'login':
        return this.run(input.accountId, async (check) => {
          const target = this.engine.recoveryTarget(input.accountId)
          // A temporarily unavailable business API is not a captcha. Opening
          // the page must not put otherwise healthy media requests behind a
          // fabricated verification requirement or clear the API's wait.
          if (
            target &&
            target.operation !== 'self' &&
            this.engine.recovery(input.accountId).some((state) => state.operation === target.operation)
          ) {
            await this.engine.show(input.accountId)
            return null
          }
          const interaction = this.authentication.snapshot()
          const kind =
            interaction && interaction.accountId === input.accountId
              ? interaction.kind
              : (await this.engine.pageState(input.accountId)).captcha
                ? 'verification'
                : 'login'
          check()
          await this.active(input.accountId)
          check()
          await this.authentication.open(input.accountId, kind, target)
          return null
        })
      case 'renameAccount':
        return this.accounts.rename(input.accountId, input.name)
      case 'logoutAccount':
      case 'removeAccount': {
        this.health.clear(input.accountId)
        this.healthAfterAuth.delete(input.accountId)
        this.clearAccessChecks(input.accountId)
        const action =
          command === 'logoutAccount'
            ? this.accounts.logout(input.accountId)
            : this.accounts.remove(input.accountId)
        this.accountAction = action
        try {
          return await action
        } finally {
          if (this.accountAction === action) this.accountAction = null
        }
      }
      case 'checkHealth':
        return this.checkHealth(input.accountId)
      case 'collectionAction': {
        try {
          await this.collectionAction(input.accountId, input.source, input.action, input.folderId)
          return null
        } catch (error) {
          if (error instanceof AppError)
            this.health.observe(
              input.accountId,
              input.source === 'likes'
                ? 'likes'
                : input.action === 'folders'
                  ? input.folderId
                    ? 'folderItems'
                    : 'folders'
                  : 'favorites',
              error.code,
              error.retryAt
            )
          this.changed()
          throw error
        }
      }
      case 'probe':
        return this.run(input.accountId, async (check) => {
          const account = await this.verifyAccess(
            input.accountId,
            this.authentication.target(input.accountId) ?? this.engine.recoveryTarget(input.accountId),
            check
          )
          check()
          this.engine.hide(input.accountId)
          this.authentication.stop()
          this.record(input.accountId, { kind: 'auth', message: '手动身份核验成功，窗口已收起。' })
          return account
        })
      case 'releaseEngine': {
        await this.unlike.stop()
        await this.favoriteActions.idle(true)
        const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
        this.epoch++
        this.engine.release()
        await paused
        return null
      }
      case 'stopRequest': {
        const accountId = this.engine.snapshot().accountId
        if (accountId) this.engine.dismissAttention(accountId)
        await this.unlike.stop()
        await this.favoriteActions.idle(true)
        const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
        this.epoch++
        this.engine.cancel()
        await paused
        return null
      }
      case 'collectPage':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['likes'])
        if (this.collection.running || this.favorites.running)
          throw new AppError('BUSY', '请先暂停自动采集，再进行单页检查。')
        return this.run(input.accountId, async (check) => {
          const account = await this.identity(input.accountId, check)
          check()
          const saved = await this.database.call('checkpoint', { accountId: input.accountId })
          const checkpoint = input.continue ? saved : null
          if (checkpoint && !checkpoint.hasMore)
            throw new AppError('NO_MORE', '当前断点已到列表末尾；可从头采集检查新增。')
          const cursor = checkpoint?.cursor ?? '0'
          const page = parseLikedPage(
            await this.engine.request(input.accountId, 'likes', {
              sec_user_id: account.remoteId!,
              max_cursor: cursor,
              min_cursor: '0',
              count: '18',
              publish_video_strategy_type: '2',
              pc_client_type: '1'
            })
          )
          check()
          if (page.hasMore && page.cursor === cursor)
            throw new AppError('CURSOR_STALLED', '分页游标没有前进，已停止以避免重复空转。')
          const result = await this.database.call('savePage', {
            accountId: input.accountId,
            remoteId: account.remoteId!,
            preserveCheckpoint: !input.continue && !!saved?.hasMore,
            ...page
          })
          this.libraryRevision++
          this.record(input.accountId, {
            kind: 'task',
            message: `单页检查完成：接收 ${result.received} 条，新增 ${result.added} 条。`
          })
          this.changed()
          return result
        })
      case 'favoriteFolders':
        await this.active(input.accountId)
        return this.database.call('favoriteFolders', input)
      case 'favoriteFolderMemberships':
        await this.active(input.accountId)
        return this.database.call('favoriteFolderMemberships', input)
      case 'favoriteFolderWorkIds':
        await this.active(input.accountId)
        return this.database.call('favoriteFolderWorkIds', input)
      case 'favoriteWritebackPending':
        await this.active(input.accountId)
        return this.database.call('favoriteWritebackPending', input)
      case 'favoriteFolderDiff': {
        await this.active(input.accountId)
        console.info(
          `[diff] start folder=${input.folderId} lanePending=${this.lane.pending} busy=${this.busy} writeback=${!!this.favoriteSync} ai=${this.aiClassification?.status ?? 'none'}`
        )
        const ai = this.aiClassification
        if (ai && ai.accountId === input.accountId && ai.status === 'running')
          throw new AppError('BUSY', 'AI 分类正在运行，请等它完成后再核对收藏夹差异。')
        const folder = (await this.database.call('favoriteFolders', { accountId: input.accountId })).find(
          (entry) => entry.id === input.folderId
        )
        if (!folder) throw new AppError('FOLDER_CHANGED', '收藏夹已变化，请重新核对。')
        if (!folder.localOnly) this.assertAvailable(input.accountId, ['folderItems'])
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先暂停采集或取消点赞 / 收藏任务，再核对收藏夹差异。')
        try {
          return await this.favoriteActions.diffFolder(input.accountId, input.folderId)
        } catch (error) {
          console.warn(
            `[diff] failed folder=${input.folderId} code=${error instanceof AppError ? error.code : 'INTERNAL_ERROR'}`,
            error instanceof Error ? error.message : error
          )
          throw error
        }
      }
      case 'favoriteFolderCreateLocal': {
        const account = await this.active(input.accountId)
        const preferences = await this.database.call('appPreferences', {})
        const folder = await this.database.call('favoriteLocalFolderCreate', {
          accountId: input.accountId,
          remoteId: account.remoteId ?? '',
          id: `local-${randomUUID()}`,
          title: input.title,
          private: input.private,
          queueWrite: !!account.remoteId && preferences.syncFavoritesToCloud
        })
        this.libraryRevision++
        this.changed()
        return folder
      }
      case 'favoriteFolderEditLocal':
        await this.active(input.accountId)
        await this.favorites.pause()
        {
          const result = await this.favoriteActions.renameFolder(input.accountId, input.folderId, input.title)
          this.libraryRevision++
          return result
        }
      case 'favoriteFolderRenameCloud':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['favoriteFolderCreate'])
        await this.favorites.pause()
        {
          let result
          try {
            result = await this.favoriteActions.renameCloudFolder(
              input.accountId,
              input.folderId,
              input.title
            )
          } catch (error) {
            if (error instanceof AppError && error.code === 'WRITE_UNCONFIRMED')
              this.record(input.accountId, {
                kind: 'request',
                operation: 'favoriteFolderRenameCloud',
                message: '云端收藏夹改名未获成功确认。',
                responseType: 'api-error',
                code: error.code
              })
            throw error
          }
          this.libraryRevision++
          return result
        }
      case 'favoriteFolderDeleteCloud':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['favoriteFolderCreate'])
        await this.favorites.pause()
        {
          const result = await this.favoriteActions.deleteCloudFolder(input.accountId, input.folderId)
          this.libraryRevision++
          return result
        }
      case 'favoriteFolderDeleteLocal':
        await this.active(input.accountId)
        {
          const result = await this.database.call('favoriteLocalFolderDelete', input)
          this.libraryRevision++
          this.changed()
          return result
        }
      case 'favoriteDrawers':
        await this.active(input.accountId)
        return this.database.call('favoriteDrawers', { accountId: input.accountId })
      case 'favoriteDrawerCreate': {
        const account = await this.active(input.accountId)
        const drawer = await this.database.call('favoriteDrawerCreate', {
          accountId: input.accountId,
          remoteId: account.remoteId ?? '',
          title: input.title,
          folderId: input.folderId ?? null
        })
        this.libraryRevision++
        this.changed()
        return drawer
      }
      case 'favoriteDrawerImportLocal': {
        if (this.localImportRunning) throw new AppError('BUSY', '本地视频夹正在后台导入内容，请稍候再试。')
        const account = await this.active(input.accountId)
        const options = {
          title: '选择本地视频夹',
          buttonLabel: '导入',
          properties: ['openDirectory' as const, 'multiSelections' as const]
        }
        const win = this.parent()
        const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        if (picked.canceled || !picked.filePaths.length) return { drawers: [], cancelled: true }
        const scanned: ScannedLocalFolder[] = []
        for (const directory of picked.filePaths) scanned.push(await scanLocalFolder(directory))
        const customTitle = input.title?.trim()
        if (customTitle && scanned[0]) scanned[0] = { ...scanned[0], title: customTitle }
        const registered = await this.database.call('localFolderRegister', {
          accountId: input.accountId,
          remoteId: account.remoteId ?? '',
          folders: scanned.map((folder) => ({
            title: folder.title,
            children: folder.children.map((child) => child.title)
          }))
        })
        // Drawer cards appear right away; thumbnails and works are filled in the background.
        this.libraryRevision++
        this.changed()
        void this.importLocalFolderContents(input.accountId, scanned, registered.drawers)
        const ids = new Set(registered.drawers.map((drawer) => drawer.id))
        const drawers = (await this.database.call('favoriteDrawers', { accountId: input.accountId })).filter(
          (drawer) => ids.has(drawer.id)
        )
        return { drawers, cancelled: false }
      }
      case 'favoriteDrawerUpdateLocal': {
        if (this.localImportRunning) throw new AppError('BUSY', '本地视频夹正在后台导入内容，请稍候再试。')
        await this.active(input.accountId)
        const source = await this.database.call('localFolderSource', {
          accountId: input.accountId,
          drawerId: input.drawerId
        })
        if (!source)
          throw new AppError('DRAWER_CHANGED', '找不到这个本地视频夹的原始文件夹，请删除后重新导入。')
        const info = await stat(source.path).catch(() => null)
        if (!info?.isDirectory())
          throw new AppError('DRAWER_CHANGED', `找不到原始文件夹：${source.path}，请确认磁盘上的文件夹仍在。`)
        this.localImportRunning = true
        try {
          const scanned = await scanLocalFolder(source.path)
          const result = await this.database.call('localFolderSync', {
            accountId: input.accountId,
            drawerId: input.drawerId,
            rootPath: source.path,
            works: scanned.works,
            children: scanned.children.map((child) => ({
              title: child.title,
              path: child.path,
              works: child.works
            }))
          })
          this.libraryRevision++
          this.changed()
          // Covers for new or changed videos are produced a couple at a time in the background.
          this.refreshLocalCovers(result.covers)
          return { started: true }
        } finally {
          this.localImportRunning = false
        }
      }
      case 'localWorkDuration': {
        await this.active(input.accountId)
        return this.database.call('localWorkDuration', {
          workId: input.workId,
          durationMs: input.durationMs
        })
      }
      case 'localWorkMedia':
        return this.database.call('localWorkMedia', input)
      case 'favoriteLocalMediaRemoveWorks': {
        await this.active(input.accountId)
        const result = await this.database.call('favoriteLocalMediaRemoveWorks', input)
        this.libraryRevision++
        this.changed()
        return result
      }
      case 'favoriteDrawerDelete': {
        await this.active(input.accountId)
        const result = await this.database.call('favoriteDrawerDelete', input)
        this.libraryRevision++
        this.changed()
        return result
      }
      case 'favoriteDrawerRename': {
        await this.active(input.accountId)
        const drawers = await this.database.call('favoriteDrawers', { accountId: input.accountId })
        if (!drawers.some((entry) => entry.id === input.drawerId))
          throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
        const folders = await this.database.call('favoriteFolders', { accountId: input.accountId })
        const folder = folders.find((entry) => entry.id === input.drawerId)
        if (folder) {
          // A regular favorite folder used as a drawer: reuse the folder rename
          // paths so local folders queue writeback and cloud folders sync.
          await this.favorites.pause()
          if (folder.managedLocally)
            await this.favoriteActions.renameFolder(input.accountId, input.drawerId, input.title)
          else await this.favoriteActions.renameCloudFolder(input.accountId, input.drawerId, input.title)
          this.libraryRevision++
        } else {
          await this.database.call('favoriteDrawerRename', input)
          this.libraryRevision++
          this.changed()
        }
        const updated = await this.database.call('favoriteDrawers', { accountId: input.accountId })
        const drawer = updated.find((entry) => entry.id === input.drawerId)
        if (!drawer) throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
        return drawer
      }
      case 'favoriteDrawerAddFolders':
        await this.active(input.accountId)
        {
          const drawer = await this.database.call('favoriteDrawerAddFolders', input)
          this.libraryRevision++
          this.changed()
          return drawer
        }
      case 'favoriteDrawerRemoveFolders':
        await this.active(input.accountId)
        {
          const drawer = await this.database.call('favoriteDrawerRemoveFolders', input)
          this.libraryRevision++
          this.changed()
          return drawer
        }
      case 'favoriteMixesList': {
        await this.active(input.accountId)
        const parsed = parseMixLink(input.link)
        if (parsed.kind === 'mix' || parsed.kind === 'short' || parsed.kind === 'work')
          return { kind: 'single' as const }
        if (parsed.kind !== 'favoriteMixes')
          return {
            kind: 'invalid' as const,
            reason: parsed.kind === 'invalid' ? parsed.reason : '链接无法识别。'
          }
        this.assertDrawerImportReady('读取收藏合集')
        this.assertAvailable(input.accountId, ['mixList'])
        const mixes = await this.favoriteActions.listFavoriteMixes(input.accountId, {
          check: () => {
            if (this.closing) throw new AppError('CLOSING', '应用正在退出，未发送新的请求。')
          }
        })
        return { kind: 'favoriteMixes' as const, mixes }
      }
      case 'favoriteDrawerImportBatch': {
        await this.active(input.accountId)
        this.assertDrawerImportReady('导入合集')
        this.assertAvailable(input.accountId, ['mixItems'])
        if (this.drawerImportNotice) {
          clearTimeout(this.drawerImportNotice)
          this.drawerImportNotice = null
        }
        const id = this.startDrawerBatchImport(input.accountId, input.mixIds, input.retry === true)
        return { started: true, id }
      }
      case 'favoriteDrawerImportDismiss': {
        await this.active(input.accountId)
        if (
          this.drawerImport &&
          this.drawerImport.accountId === input.accountId &&
          !['resolving', 'importing'].includes(this.drawerImport.phase)
        ) {
          if (this.drawerImportNotice) {
            clearTimeout(this.drawerImportNotice)
            this.drawerImportNotice = null
          }
          this.drawerImport = null
          this.changed()
        }
        return null
      }
      case 'favoriteDrawerImport': {
        await this.active(input.accountId)
        this.assertDrawerImportReady('导入合集')
        this.assertAvailable(input.accountId, ['mixItems'])
        if (this.drawerImportNotice) {
          clearTimeout(this.drawerImportNotice)
          this.drawerImportNotice = null
        }
        const id = this.startDrawerCollectionImport(
          input.accountId,
          'import',
          input.title ?? '',
          (onProgress, check) =>
            this.favoriteActions.importDrawerFromLink(input.accountId, input.link, input.title ?? null, {
              onProgress,
              check
            })
        )
        return { started: true, id }
      }
      case 'favoriteDrawerUpdateCollection': {
        await this.active(input.accountId)
        this.assertDrawerImportReady('更新合集')
        this.assertAvailable(input.accountId, ['mixItems'])
        const drawer = (await this.database.call('favoriteDrawers', { accountId: input.accountId })).find(
          (entry) => entry.id === input.drawerId
        )
        if (!drawer) throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
        if (!drawer.source)
          throw new AppError('INVALID_INPUT', '这个抽屉不是从合集链接导入的，没有可更新的合集。')
        if (this.drawerImportNotice) {
          clearTimeout(this.drawerImportNotice)
          this.drawerImportNotice = null
        }
        const id = this.startDrawerCollectionImport(
          input.accountId,
          'update',
          drawer.title,
          (onProgress, check) =>
            this.favoriteActions.refreshDrawerFromCollection(input.accountId, input.drawerId, {
              onProgress,
              check
            })
        )
        return { started: true, id }
      }
      case 'favoriteDrawerImportCancel': {
        const current = this.drawerImport
        if (current && current.accountId === input.accountId && !current.cancel) current.cancel = true
        return null
      }
      case 'favoriteFoldersReconcile':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['folders'])
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再核对收藏夹。')
        {
          const result = await this.favoriteActions.reconcileFolders(input.accountId)
          if (result.removed || result.unlinked) this.libraryRevision++
          return result
        }
      case 'favoriteFoldersRefresh':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['folders'])
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再核实收藏夹。')
        return this.favoriteActions.refreshFolders(input.accountId)
      case 'favoriteSyncToCloud': {
        if (this.favoriteSync) throw new AppError('BUSY', '写回正在进行，请等待完成或停止后再试。')
        const preferences = await this.prepareFavoriteWriteback(input.accountId)
        let settle!: () => void
        const promise = new Promise<void>((resolve) => (settle = resolve))
        const progress: WritebackProgress = {
          phase: 'checking',
          current: 0,
          total: 0,
          scopeRemaining: 0,
          nextBatchAt: null,
          estimatedFinishAt: null,
          autoContinue: false,
          batchIntervalSec: preferences.writebackBatchIntervalSec,
          batch: 0
        }
        this.favoriteSync = {
          accountId: input.accountId,
          promise,
          startedAt: Date.now(),
          progress
        }
        this.favoriteSyncStopRequested = false
        this.favoriteSyncLast = null
        const scope = { folderIds: input.folderIds, includeDefault: input.includeDefault }
        const epoch = this.epoch
        try {
          const result = await this.runFavoriteWritebackBatch(input.accountId, scope, progress, {
            value: 1500
          })
          if (epoch !== this.epoch) throw new AppError('CANCELLED', '操作已停止，旧结果已丢弃。')
          this.favoriteSyncLast = {
            accountId: input.accountId,
            status: this.favoriteSyncStopRequested ? 'stopped' : 'completed',
            message: result.skipped
              ? `跳过 ${result.skipped} 个不可见或未确认作品，详情见本地写回日志`
              : null,
            at: Date.now()
          }
          return result
        } catch (error) {
          if (!(error instanceof AppError && ['CANCELLED', 'CLOSING'].includes(error.code))) {
            await this.recordWritebackFailure(input.accountId, error)
            this.favoriteSyncLast = {
              accountId: input.accountId,
              status: 'failed',
              message: error instanceof Error ? error.message : String(error),
              at: Date.now()
            }
          }
          throw error
        } finally {
          this.favoriteSync = null
          this.favoriteSyncStopRequested = false
          settle()
          this.changed()
        }
      }
      case 'favoriteSyncAutoStart': {
        if (this.favoriteSync) throw new AppError('BUSY', '写回正在进行，请等待完成或停止后再试。')
        const autoPreferences = await this.database.call('appPreferences', {})
        if (!autoPreferences.autoContinueWriteback)
          throw new AppError('AUTO_DISABLED', '请先在任务页开启自动续批。')
        const preferences = await this.prepareFavoriteWriteback(input.accountId)
        let settle!: () => void
        const promise = new Promise<void>((resolve) => (settle = resolve))
        const progress: WritebackProgress = {
          phase: 'checking',
          current: 0,
          total: 0,
          scopeRemaining: 0,
          nextBatchAt: null,
          estimatedFinishAt: null,
          autoContinue: true,
          batchIntervalSec: preferences.writebackBatchIntervalSec,
          batch: 0
        }
        this.favoriteSync = {
          accountId: input.accountId,
          promise,
          startedAt: Date.now(),
          progress
        }
        this.favoriteSyncStopRequested = false
        this.favoriteSyncLast = null
        const scope = { folderIds: input.folderIds, includeDefault: input.includeDefault }
        void this.runFavoriteWritebackAuto(input.accountId, scope, progress, settle, this.epoch).catch(
          (error) => console.error('[MyLike] Writeback loop failed.', error)
        )
        return { started: true }
      }
      case 'favoriteSyncStop':
        this.favoriteSyncStopRequested = true
        return null
      case 'favoriteFolderRemoveWorks':
        await this.active(input.accountId)
        await Promise.all([this.collection.pause(), this.favorites.pause()])
        await this.favoriteActions.idle()
        await this.lane.idle()
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再移出收藏夹。')
        return this.favoriteActions.removeFromFolder(input.accountId, input.folderId, input.workIds)
      case 'favoriteFolderMoveWorks': {
        await this.active(input.accountId)
        await Promise.all([this.collection.pause(), this.favorites.pause()])
        await this.favoriteActions.idle()
        await this.lane.idle()
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再移动收藏夹内容。')
        return this.favoriteActions.moveToFolder(
          input.accountId,
          input.fromFolderId,
          input.toFolderId,
          input.workIds
        )
      }
      case 'favoriteFolderUpdateWorks': {
        await this.active(input.accountId)
        await Promise.all([this.collection.pause(), this.favorites.pause()])
        await this.favoriteActions.idle()
        await this.lane.idle()
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再更新收藏夹内容。')
        return this.favoriteActions.updateFolderMemberships(
          input.accountId,
          input.fromFolderId,
          input.addFolderIds,
          input.removeFolderIds,
          input.workIds
        )
      }
      case 'favoriteFolderAddWorks':
        await this.active(input.accountId)
        await Promise.all([this.collection.pause(), this.favorites.pause()])
        await this.favoriteActions.idle()
        await this.lane.idle()
        if (this.collection.running || this.favorites.running || this.unlike.running)
          throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务，再添加到收藏夹。')
        return this.favoriteActions.addToFolders(input.accountId, input.addFolderIds, input.workIds)
      case 'favoriteStatus':
        await this.active(input.accountId)
        return this.database.call('favoriteStatus', input)
      case 'favoriteEditor':
        await this.active(input.accountId)
        {
          const preferences = await this.database.call('appPreferences', {})
          if (preferences.syncFavoritesToCloud) this.assertAvailable(input.accountId, ['detail', 'folders'])
        }
        return this.favoriteActions.open(input, input.refresh)
      case 'favoriteSave':
        await this.active(input.accountId)
        {
          const preferences = await this.database.call('appPreferences', {})
          if (preferences.syncFavoritesToCloud)
            this.assertAvailable(input.accountId, ['detail', 'folders', 'favoriteFolderRemove'])
          else if (input.removeFolderIds.length)
            this.assertAvailable(input.accountId, ['favoriteFolderRemove'])
        }
        await this.favorites.pause()
        return this.favoriteActions.save(input.accountId, input.token, input.folderIds, input.removeFolderIds)
      case 'favoriteCreateFolder':
        await this.active(input.accountId)
        {
          const preferences = await this.database.call('appPreferences', {})
          if (preferences.syncFavoritesToCloud)
            this.assertAvailable(input.accountId, ['favoriteFolderCreate'])
        }
        await this.favorites.pause()
        return this.favoriteActions.createFolder(input.accountId, input.token, input.name, input.private)
      case 'aiClassifyFavorites':
        await this.active(input.accountId)
        await this.favorites.pause()
        if (this.aiClassification?.status === 'running')
          throw new AppError('BUSY', 'AI 分类正在运行，请等待当前分类完成。')
        return this.aiClassifier.runClassification(input.accountId, {
          folderIds: input.folderIds,
          createAiFolders: input.createAiFolders,
          aiFolderNames: input.aiFolderNames,
          source: input.source,
          onlyUnclassified: input.onlyUnclassified
        })
      case 'aiSuggestFolders':
        await this.active(input.accountId)
        await this.favorites.pause()
        return this.aiClassifier.suggestFolderNames(input.accountId, input.source)
      case 'aiResumeClassification':
        await this.active(input.accountId)
        await this.favorites.pause()
        return this.run(input.accountId, (check) =>
          this.aiClassifier.resumeClassification(input.accountId, input.source, check, {
            createMissingFolders: input.createMissingFolders
          })
        )
      case 'aiImportClassificationLog':
        await this.active(input.accountId)
        await this.favorites.pause()
        return this.run(input.accountId, (check) =>
          this.aiClassifier.importClassificationLog(input.accountId, input.source, input.text, check, {
            createMissingFolders: input.createMissingFolders
          })
        )
      case 'fetchMissingCovers':
        return this.fetchMissingCovers(input.accountId)
      case 'stopMissingCovers':
        return this.stopMissingCovers(input.accountId)
      case 'syncVideoDurations':
        return this.syncVideoDurations(input.accountId)
      case 'stopVideoDurationSync':
        return this.stopVideoDurationSync(input.accountId)
      case 'syncMissingAuthorIds':
        return this.syncMissingAuthorIds(input.accountId)
      case 'stopMissingAuthorIds':
        return this.stopMissingAuthorIds(input.accountId)
      case 'refreshUnavailable':
        return this.refreshUnavailable(input.accountId)
      case 'stopUnavailableRefresh':
        return this.stopUnavailableRefresh(input.accountId)
      case 'startTailCheck':
        return this.startTailCheck(input.accountId)
      case 'stopTailCheck':
        return this.stopTailCheck(input.accountId)
      case 'aiTestConnection':
        return this.aiClassifier.testConnection(input.provider)
      case 'favoritesStart':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          this.assertAvailable(input.accountId, [
            input.stage === 'folders'
              ? 'folders'
              : input.stage === 'folder'
                ? 'folderItems'
                : await this.favoriteReadOperation(input.accountId, input.mode)
          ])
          if (this.collection.running || this.unlike.running)
            throw new AppError('BUSY', '请先暂停喜欢采集或取消点赞 / 收藏任务。')
          return input.stage
            ? this.favorites.start(input.accountId, input.mode, input.stage, input.folderId)
            : this.favorites.start(input.accountId, input.mode)
        })
      case 'favoritesProbe':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, [
          await this.favoriteReadOperation(input.accountId, 'sync', true)
        ])
        if (this.collection.running || this.unlike.running || this.favorites.running)
          throw new AppError('BUSY', '请先暂停自动任务，再进行收藏检查。')
        return this.favorites.probe(input.accountId)
      case 'favoritesControl':
        await this.active(input.accountId)
        if (input.action === 'resume' && (this.collection.running || this.unlike.running))
          throw new AppError('BUSY', '请先暂停喜欢采集或取消点赞 / 收藏任务。')
        return input.action === 'resume'
          ? this.exclusive(async () => {
              this.assertAvailable(input.accountId, [
                await this.favoriteReadOperation(input.accountId, input.mode)
              ])
              if (this.collection.running || this.unlike.running)
                throw new AppError('BUSY', '其他任务正在运行。')
              return this.favorites.control(input.accountId, input.taskId, input.action, input.mode)
            })
          : this.favorites.control(input.accountId, input.taskId, input.action, input.mode)
      case 'collectionStart':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          this.assertAvailable(input.accountId, ['likes'])
          if (this.unlike.running || this.favorites.running)
            throw new AppError('BUSY', '请先停止其他采集或取消点赞 / 收藏任务。')
          return this.collection.start(
            input.accountId,
            input.mode === 'like-order' ? 'full' : input.mode,
            input.mode === 'like-order' ? 'like-order' : null
          )
        })
      case 'collectionControl':
        await this.active(input.accountId)
        if (input.action === 'resume' && (this.unlike.running || this.favorites.running))
          throw new AppError('BUSY', '请先停止取消点赞 / 收藏任务。')
        if (input.action === 'resume')
          return this.exclusive(() => {
            this.assertAvailable(input.accountId, ['likes'])
            if (this.unlike.running || this.favorites.running)
              throw new AppError('BUSY', '请先停止收藏同步或取消点赞 / 收藏任务。')
            return this.collection.control(input.accountId, input.taskId, input.action)
          })
        return this.collection.control(input.accountId, input.taskId, input.action)
      case 'unlikeStart':
        await this.active(input.accountId)
        this.assertAvailable(
          input.accountId,
          input.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
        )
        await Promise.all([this.collection.pause(), this.favorites.pause()])
        await this.favoriteActions.idle()
        await this.lane.idle()
        return this.exclusive(async () => {
          await this.active(input.accountId)
          if (this.lane.pending || this.collection.running || this.favorites.running)
            throw new AppError('BUSY', '请等待当前页面请求结束。')
          this.assertAvailable(
            input.accountId,
            input.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
          )
          return this.unlike.start(input.accountId, input.workIds, input.mode, input.source)
        })
      case 'unlikeControl': {
        await this.active(input.accountId)
        if (input.action === 'resume') {
          const task = await this.database.call('unlikeTask', input)
          this.assertAvailable(
            input.accountId,
            task?.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
          )
          await Promise.all([this.collection.pause(), this.favorites.pause()])
          await this.favoriteActions.idle()
          await this.lane.idle()
          return this.exclusive(async () => {
            await this.active(input.accountId)
            if (this.lane.pending || this.collection.running || this.favorites.running)
              throw new AppError('BUSY', '请等待当前页面请求结束。')
            this.assertAvailable(
              input.accountId,
              task?.source === 'favorites' ? ['detail', 'favoriteRemove'] : ['unlike']
            )
            return this.unlike.resume(input.accountId, input.taskId)
          })
        }
        const task = await this.database.call('unlikeTask', input)
        if (task?.status === 'running') await this.unlike.stop()
        if ((await this.database.call('unlikeTask', input))?.status !== 'stopped')
          await this.database.call('unlikeUpdate', {
            ...input,
            status: 'stopped',
            reason: '已停止后续未发送项。'
          })
        this.changed()
        return this.database.call('unlikeTask', input)
      }
      case 'unlikeVerify':
        await this.active(input.accountId)
        this.assertAvailable(input.accountId, ['detail'])
        return this.unlike.verify(input.accountId, input.taskId, input.workId)
      case 'unlikeItems':
      case 'unlikeHistory':
        await this.active(input.accountId)
        return this.database.call(command, input)
      case 'query':
        return this.database.call('query', input as Query)
      case 'libraryOverview':
        await this.active(input.accountId)
        return {
          ...(await this.database.call('libraryOverview', input)),
          metadataBytes: await metadataBytes(app.getPath('userData'))
        }
      case 'matchingIds':
        return this.database.call('matchingIds', input)
      case 'deleteLocal': {
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const result = await this.database.call('deleteLocal', input)
          this.libraryRevision++
          this.changed()
          return result
        })
      }
      case 'queueCreate':
      case 'queueMode':
      case 'queueResume':
      case 'queueMove':
      case 'queueProgress':
      case 'queueEnd':
      case 'queueReplay':
      case 'queueDismiss':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const result = await this.database.call(command, input)
          if (command !== 'queueProgress') {
            if (this.mediaCache) {
              // Only what playback still needs stays cached: the current work
              // plus the next one; the previous work is dropped on advance.
              const keep: string[] = [result.work.id]
              if (!result.completed && result.next?.id) keep.push(result.next.id)
              this.mediaCache.retainWorks(keep)
            }
            if (['queueCreate', 'queueDismiss'].includes(command)) this.mediaEpoch++
            const comments = this.activeComments
            if (
              comments &&
              (comments.queueId !== result.queueId ||
                comments.revision !== result.revision ||
                command === 'queueDismiss')
            ) {
              comments.cancelled = true
              this.engine.cancel()
            }
            const active = this.activeMedia
            // A prefetched next item becomes the current item when advancing.
            // Keep that read alive; unrelated targets still cancel immediately.
            if (
              active &&
              !(
                active.accountId === result.accountId &&
                active.queueId === result.queueId &&
                active.workId === result.work.id &&
                !result.completed
              )
            ) {
              active.cancelled = true
              this.engine.cancel()
            }
            this.changed()
          }
          return result
        })
      case 'queueItems':
        await this.active(input.accountId)
        return this.database.call('queueItems', input)
      case 'cancelMedia':
        return this.exclusive(async () => {
          await this.active(input.accountId)
          const queue = await this.database.call('queueState', { accountId: input.accountId })
          if (!queue || queue.queueId !== input.queueId || queue.revision !== input.revision)
            throw new AppError('QUEUE_CHANGED', '播放会话已变化。')
          this.mediaEpoch++
          if (this.activeComments) this.activeComments.cancelled = true
          if (this.activeMedia || this.activeComments) this.engine.cancel()
          return null
        })
      case 'playbackPreferences': {
        const preferences = await this.database.call('playbackPreferences', input)
        this.changed()
        return preferences
      }
      case 'backup':
        return this.database.call('backup', { reason: 'manual' })
      case 'dataInfo': {
        if (input.accountId) await this.active(input.accountId)
        const preferences = await this.database.call('appPreferences', {})
        const userData = app.getPath('userData')
        const info = await this.maintenance.info(resolveBackupDir(preferences.backupPath, userData))
        const stats = this.mediaCache
          ? await this.mediaCache.stats()
          : { bytes: 0, works: 0, videos: 0, galleries: 0, texts: 0 }
        return {
          ...info,
          coverCacheBytes: await coverCacheBytes(resolveCoverCacheDir(preferences.coverCachePath, userData)),
          unfillableLikes: input.accountId
            ? await this.database.call('unfillableLikes', { accountId: input.accountId })
            : 0,
          mediaCache: {
            ...stats,
            folder: resolveMediaCacheDir(preferences.mediaCachePath, userData),
            limitBytes: preferences.mediaCacheLimitMb * 1024 * 1024
          }
        }
      }
      case 'openDataFolder': {
        const userData = app.getPath('userData')
        if (input.target === 'data') return this.maintenance.open(userData)
        if (input.target === 'logs') return this.maintenance.open(join(userData, 'logs'))
        const preferences = await this.database.call('appPreferences', {})
        return this.maintenance.open(resolveBackupDir(preferences.backupPath, userData))
      }
      case 'openCacheFolder': {
        const preferences = await this.database.call('appPreferences', {})
        const userData = app.getPath('userData')
        const folder =
          input.kind === 'cover'
            ? resolveCoverCacheDir(preferences.coverCachePath, userData)
            : resolveMediaCacheDir(preferences.mediaCachePath, userData)
        await mkdir(folder, { recursive: true })
        if (await shell.openPath(folder))
          throw new AppError('OPEN_FOLDER_FAILED', '无法打开缓存目录，请稍后重试。')
        return null
      }
      case 'openDownloadFolder': {
        const preferences = await this.database.call('appPreferences', {})
        const folder = resolve(preferences.downloadPath || join(app.getPath('downloads'), 'MyLike'))
        await mkdir(folder, { recursive: true })
        if (await shell.openPath(folder))
          throw new AppError('OPEN_FOLDER_FAILED', '无法打开视频下载目录，请稍后重试。')
        return null
      }
      case 'openLogFile':
        return this.maintenance.openLog(input.name)
      case 'pickCoverCacheDirectory': {
        const options = {
          title: '选择封面缓存目录',
          buttonLabel: '使用此目录',
          properties: ['openDirectory' as const, 'createDirectory' as const]
        }
        const win = this.parent()
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      }
      case 'pickMediaCacheDirectory': {
        const options = {
          title: '选择媒体缓存目录',
          buttonLabel: '使用此目录',
          properties: ['openDirectory' as const, 'createDirectory' as const]
        }
        const win = this.parent()
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      }
      case 'pickBackupDirectory': {
        const options = {
          title: '选择备份目录',
          buttonLabel: '使用此目录',
          properties: ['openDirectory' as const, 'createDirectory' as const]
        }
        const win = this.parent()
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      }
      case 'clearCoverCache': {
        const preferences = await this.database.call('appPreferences', {})
        await clearCoverCacheFiles(resolveCoverCacheDir(preferences.coverCachePath, app.getPath('userData')))
        // Covers are gone, so unavailable works no longer have a cover to keep visible.
        await this.database.call('clearUnavailableCovers', undefined)
        this.libraryRevision++
        this.changed()
        return null
      }
      case 'clearMediaCache': {
        await this.mediaCache?.clear()
        this.changed()
        return null
      }
      case 'pickDownloadDirectory': {
        const options = {
          title: '选择视频下载目录',
          buttonLabel: '使用此目录',
          properties: ['openDirectory' as const, 'createDirectory' as const]
        }
        const win = this.parent()
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      }
      case 'pickSenseVoiceModelDirectory': {
        const options = {
          title: '选择 SenseVoice 模型目录',
          buttonLabel: '使用此目录',
          properties: ['openDirectory' as const]
        }
        const win = this.parent()
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      }
      case 'senseVoiceModelStatus':
        return this.senseVoiceStatus()
      case 'downloadSenseVoiceModel':
        return this.startSenseVoiceDownload()
      case 'pickFolioDirectory': {
        const options = {
          title: '选择 Folio 阅读器资源目录',
          buttonLabel: '使用此目录',
          properties: ['openDirectory' as const]
        }
        const win = this.parent()
        const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
        return result.canceled ? null : (result.filePaths[0] ?? null)
      }
      case 'folioResourcesStatus':
        return this.folioResourcesStatus()
      case 'downloadFolioResources':
        return this.startFolioDownload()
      case 'clearCache':
        await this.active(input.accountId)
        await this.quiesce()
        return this.exclusive(async () => {
          await this.active(input.accountId)
          await this.engine.clearCaches(input.accountId)
          this.changed()
          return null
        })
      case 'media': {
        const epoch = this.mediaEpoch
        const request = {
          accountId: input.accountId,
          workId: input.workId,
          queueId: input.playback?.queueId ?? null,
          cancelled: false
        }
        return this.run(input.accountId, async (check) => {
          const guard = () => {
            check()
            if (epoch !== this.mediaEpoch || request.cancelled)
              throw new AppError('CANCELLED', '已切换播放目标，旧取链已取消。')
          }
          guard()
          const validateQueue = async () => {
            if (!input.playback) return
            const queue = await this.database.call('queueState', { accountId: input.accountId })
            if (
              !queue ||
              queue.queueId !== input.playback.queueId ||
              !(
                (queue.revision === input.playback.revision &&
                  [queue.work.id, queue.next?.id].includes(input.workId)) ||
                (queue.revision > input.playback.revision &&
                  queue.work.id === input.workId &&
                  !queue.completed)
              )
            )
              throw new AppError('QUEUE_CHANGED', '播放目标已变化，旧取链已丢弃。')
          }
          await validateQueue()
          guard()
          const localMedia = await this.database.call('localWorkMedia', { workId: input.workId })
          if (localMedia) {
            const [work] = await this.database.call('worksByIds', { workIds: [input.workId] })
            if (!work) throw new AppError('WORK_NOT_FOUND', '本地作品已不存在，请重新扫描文件夹。')
            guard()
            const id = encodeURIComponent(input.workId)
            if (localMedia.kind === 'text') {
              // A text/EPUB file from the folder: Folio reads the file itself,
              // so the reader is handed its address and the file's version.
              const textPath = localMedia.textPath
              const info = textPath ? await stat(textPath).catch(() => null) : null
              if (!textPath || !info?.isFile())
                throw new AppError(
                  'WORK_NOT_FOUND',
                  `找不到本地文字作品文件${textPath ? `：${textPath}` : ''}，请确认磁盘上的文件仍在。`
                )
              guard()
              return {
                work: { ...work, isLive: false },
                caption: '',
                textBook: {
                  url: `mylike://local/book/${id}`,
                  name: basename(textPath),
                  fingerprint: `${info.size}-${Math.round(info.mtimeMs)}`
                },
                videos: [],
                images: [],
                music: null
              }
            }
            const videoParts =
              localMedia.kind === 'video'
                ? localMedia.videoPaths.map((_, index) => `mylike://local/video/${id}/${index}`)
                : []
            return {
              work: { ...work, isLive: !!work.isLive },
              caption: '',
              videos: videoParts.slice(0, 1),
              ...(videoParts.length > 1 ? { videoParts } : {}),
              images:
                localMedia.kind === 'gallery'
                  ? localMedia.imagePaths.map((_, index) => ({
                      url: `mylike://local/image/${id}/${index}`,
                      liveUrl: null
                    }))
                  : [],
              music: null
            }
          }
          if (this.mediaCache) {
            // A text work whose body is already in the media cache opens on it
            // directly: no self + detail round trips to the platform first.
            const cached = await this.mediaCache.cachedArticle(input.workId)
            if (cached) {
              const [work] = await this.database.call('worksByIds', { workIds: [input.workId] })
              if (work && work.mediaType === 'text') {
                guard()
                return {
                  work: { ...work, isLive: false },
                  caption: cached.caption,
                  videos: [],
                  images: [],
                  music: null
                }
              }
            }
          }
          this.activeMedia = request
          try {
            // 播放只向平台要这一件作品的详情：detail 自带窗口的登录态，未登录
            // 或需要验证时会按原有 AUTH_REQUIRED / VERIFICATION_REQUIRED 流程
            // 提示；不再先发一次 self 核验身份，每次打开少一个网络往返。
            const media = parseMedia(
              await this.engine.request(input.accountId, 'detail', {
                aweme_id: input.workId,
                publish_video_strategy_type: '2',
                pc_client_type: '1'
              })
            )
            guard()
            if (media.work.id !== input.workId)
              throw new AppError('INVALID_RESPONSE', '作品详情与请求目标不一致。')
            // 平台对已删除、仅作者可见的作品有时会返回一个缺了正文的详情。
            // 若当成功放行，阅读器会把空正文当作“正文还在路上”，一直停在
            // 等待标题页而不报错；这里按不可用处理，交给阅读器显示错误提示。
            if (!(media.caption ?? '').trim()) {
              const [stored] = await this.database.call('worksByIds', { workIds: [input.workId] })
              guard()
              if (media.work.mediaType === 'text' || stored?.mediaType === 'text')
                throw new AppError(
                  'CONTENT_UNAVAILABLE',
                  '平台没有返回这个文字作品的正文，作品可能已删除或不可访问。'
                )
            }
            await this.database.call('updateWork', { work: media.work })
            this.libraryRevision++
            this.changed()
            await validateQueue()
            guard()
            if (this.mediaCache) {
              const local = await this.mediaCache.localUrls(media)
              if (local) media.local = local
              // Cache the current work and the queue's next work (the renderer
              // requests both): next time they play, local files are used.
              void this.mediaCache.cacheWork(input.accountId, media)
            }
            return media
          } finally {
            this.activeMedia = null
          }
        })
      }
      case 'transcribeVideo': {
        const url = safeMediaUrl(input.url)
        if (!url) throw new AppError('TRANSCRIPTION_URL_INVALID', '视频地址无效，请刷新播放地址后重试。')
        if (mediaUrlExpired(url))
          throw new AppError('TRANSCRIPTION_URL_EXPIRED', '视频地址已过期，请刷新播放地址后重试。')
        const preferences = await this.database.call('appPreferences', {})
        try {
          const result = await this.videoTranscriber.transcribe(
            input.accountId,
            input.workId,
            url,
            resolveSenseVoiceModelDirectory(preferences.senseVoiceModelPath, app.getPath('userData'))
          )
          void this.logs.append(
            'video-transcription.log',
            `${new Date().toISOString()} account=${input.accountId} work=${input.workId} result=success chars=${result.text.length}`
          )
          return result
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          const cancelled = error instanceof AppError && error.code === 'TRANSCRIPTION_CANCELLED'
          void this.logs.append(
            'video-transcription.log',
            `${new Date().toISOString()} account=${input.accountId} work=${input.workId} result=${cancelled ? 'cancelled' : 'failed'}${cancelled ? '' : ` error=${detail}`}`
          )
          throw error
        }
      }
      case 'danmaku': {
        const { accountId, workId, token, durationMs, start, end } = input
        // Danmaku windows are fetched while playback continues, so they skip the
        // global busy flag and only take a turn in the shared request lane.
        return this.lane.run(true, async () => {
          if (this.closing) throw new AppError('CLOSING', '应用正在退出，未发送新的请求。')
          await this.active(accountId)
          return parseDanmaku(
            await this.engine.request(accountId, 'danmaku', {
              group_id: workId,
              item_id: workId,
              start_time: String(start),
              end_time: String(end),
              duration: String(durationMs),
              authentication_token: token
            }),
            workId,
            start,
            end
          )
        })
      }
      case 'comments': {
        const { accountId, workId, queueId, revision, commentId, cursor } = input
        const operation = commentId ? 'commentReplies' : 'comments'
        return this.run(accountId, async (check) => {
          const request = { queueId, revision, cancelled: false }
          const assertScope = async () => {
            check()
            if (request.cancelled) throw new AppError('CANCELLED', '作品已切换，旧评论请求已取消。')
            const queue = await this.database.call('queueState', { accountId })
            if (
              !queue ||
              queue.queueId !== queueId ||
              queue.revision !== revision ||
              queue.work.id !== workId
            )
              throw new AppError('QUEUE_CHANGED', '作品已切换，请重新加载评论。')
          }
          await assertScope()
          this.engine.assertAvailable(accountId, operation)
          this.activeComments = request
          try {
            await this.identity(accountId, check)
            await assertScope()
            const parameters: Record<string, string> = { cursor, count: '20', item_type: '0' }
            if (commentId) {
              parameters.item_id = workId
              parameters.comment_id = commentId
            } else {
              Object.assign(parameters, { aweme_id: workId, insert_ids: '', rcFT: '' })
            }
            await assertScope()
            const data = await this.engine.request(accountId, operation, parameters)
            await assertScope()
            return parseCommentPage(data, workId, cursor)
          } finally {
            if (this.activeComments === request) this.activeComments = null
          }
        })
      }
      case 'theme':
        await this.database.call('setting', { key: 'theme', value: input.theme })
        await this.applyAppearance(input.theme)
        this.changed()
        return null
      case 'openProject':
        try {
          await shell.openExternal('https://github.com/hqing8156-prog/douyin-favorite-MyLike')
        } catch {
          throw new AppError('OPEN_BROWSER_FAILED', '无法打开系统默认浏览器，请检查默认浏览器设置后重试。')
        }
        return null
      case 'windowPresentation':
        this.playerVisible = input.player
        await this.applyAppearance()
        return null
      case 'diagnostics':
        return {
          electron: process.versions.electron,
          chromium: process.versions.chrome,
          node: process.versions.node,
          sqlite: await this.database.call('sqliteVersion', undefined),
          packaged: app.isPackaged,
          processes: app.getAppMetrics().map((metric) => ({
            type: metric.type,
            memoryMB: Math.round(metric.memory.workingSetSize / 1000)
          }))
        } satisfies Diagnostics
    }
  }
  async close(): Promise<void> {
    this.closing = true
    this.localCovers.close()
    if (this.drawerImportNotice) {
      clearTimeout(this.drawerImportNotice)
      this.drawerImportNotice = null
    }
    if (this.drawerImport) this.drawerImport.cancel = true
    this.engine.setObserver(null)
    if (typeof this.engine.setAvailabilityHandler === 'function') this.engine.setAvailabilityHandler(null)
    this.authentication.stop()
    await this.accountAction?.catch(() => {})
    await this.unlike.stop()
    await this.favoriteActions.idle(true)
    const paused = Promise.all([this.collection.pause(), this.favorites.pause()])
    this.epoch++
    this.engine.release()

    await Promise.all([paused, this.whenFavoriteSyncIdle()])
    await this.lane.idle()
    // Window preferences must never prevent inflight business results from being saved.
    const win = this.parent()
    if (win && !win.isDestroyed()) {
      try {
        const preferences = await this.database.call('appPreferences', {})
        if (preferences.rememberWindow)
          await this.database.call('windowState', {
            state: { ...win.getNormalBounds(), maximized: win.isMaximized() }
          })
      } catch {
        console.error('[MyLike] Window preferences could not be saved; task shutdown completed.')
      }
    }
    await this.database.close()
  }
}
