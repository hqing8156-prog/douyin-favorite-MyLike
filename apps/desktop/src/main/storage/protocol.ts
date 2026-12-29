import type {
  FavoritesTask,
  FavoriteFolder,
  FavoriteDrawer,
  Account,
  LocalMediaFolderEntry,
  LocalMediaWorkEntry,
  CollectionTask,
  CollectionOrigin,
  Filter,
  LibraryPage,
  LibraryOverview,
  PageResult,
  Query,
  Work,
  QueueState,
  QueueCreate,
  QueueMode,
  PlaybackScope,
  PlaybackPosition,
  PlaybackPreferences,
  Outputs,
  UnlikeTask,
  UnlikeItem,
  PendingFavoriteWrite,
  CoverRefreshCheckpoint,
  DurationRefreshCheckpoint,
  AuthorIdRefreshCheckpoint,
  AuthorIdRefreshStats,
  UnavailableRefreshCheckpoint,
  UnavailableRefreshStats,
  TailCheckCheckpoint,
  TailCheckStats
} from '../../shared/contracts'
import type { FavoritesPage } from './favorites'
import type { ScannedLocalWork } from '../local-media'
import type { AppPreferences, WindowState } from '../../shared/preferences'
import type { RuntimeEvent, RuntimeEventInput } from '../../shared/runtime-events'

export interface Inputs {
  snapshot: Record<string, never>
  runtimeEvents: { accountId: string }
  appendRuntimeEvent: { accountId: string; event: RuntimeEventInput }
  appPreferences: { preferences?: Partial<AppPreferences> }
  windowState: { state?: WindowState }
  checkDatabase: Record<string, never>
  favoritesTask: { accountId: string; mode?: 'sync' | 'update' }
  favoritesStart: {
    accountId: string
    id: string
    mode?: 'sync' | 'update'
    stage?: 'all' | 'folders' | 'folder'
    /** Local folder id to sync alone; only valid with stage 'folder'. */
    folderId?: string | null
  }
  favoritesDefer: {
    accountId: string
    taskId: string
    folderId: string
    requestCursor: string
    reason: string
    errorCode: string
  }
  favoritesUpdate: {
    accountId: string
    taskId: string
    status: FavoritesTask['status']
    reason: string | null
    errorCode?: string | null
    mode?: 'sync' | 'update'
  }
  favoritesSave: FavoritesPage
  favoriteFolders: { accountId: string; includeContainers?: boolean }
  favoriteHiddenFolderIds: { accountId: string }
  favoriteLocalFolderCreate: {
    accountId: string
    remoteId: string
    id: string
    title: string
    private: boolean
    queueWrite: boolean
  }
  favoriteLocalFolderEdit: { accountId: string; folderId: string; title: string }
  favoriteLocalFolderDelete: { accountId: string; folderId: string }
  favoriteDrawers: { accountId: string }
  favoriteDrawerCreate: {
    accountId: string
    remoteId: string
    title: string
    folderId?: string | null
  }
  favoriteDrawerDelete: { accountId: string; drawerId: string }
  favoriteDrawerRename: { accountId: string; drawerId: string; title: string }
  favoriteDrawerAddFolders: { accountId: string; drawerId: string; folderIds: string[] }
  favoriteDrawerRemoveFolders: { accountId: string; drawerId: string; folderIds: string[] }
  favoriteDrawerImport: {
    accountId: string
    remoteId: string
    title?: string | null
    drawerId?: string | null
    source?: { kind: 'mix'; id: string } | null
    works: Work[]
  }
  favoriteLocalFolderImport: {
    accountId: string
    remoteId: string
    folders: LocalMediaFolderEntry[]
  }
  localFolderRegister: {
    accountId: string
    remoteId: string
    folders: { title: string; children: string[] }[]
  }
  localFolderAddWorks: {
    accountId: string
    folderId: string
    works: LocalMediaWorkEntry[]
  }
  localFolderSource: { accountId: string; drawerId: string }
  localFolderSync: {
    accountId: string
    drawerId: string
    rootPath: string
    works: ScannedLocalWork[]
    children: { title: string; path: string; works: ScannedLocalWork[] }[]
  }
  localWorkCover: { workId: string; coverPath: string | null }
  favoriteLocalMediaRemoveWorks: { accountId: string; folderId: string; workIds: string[] }
  localWorkDuration: { workId: string; durationMs: number }
  localWorkMedia: { workId: string }
  /** Stores a text work's caption locally and files it under the 文字作品 drawer. */
  importTextBook: {
    accountId: string
    remoteId: string
    work: Work
    markdown: string
    sourceUrl: string
  }
  /** Returns the stored article markdown of an imported text work. */
  localBookMedia: { workId: string }
  favoriteDrawerSource: { accountId: string; drawerId: string }
  favoriteFoldersReconcile: { accountId: string; liveRemoteIds: string[] }
  favoriteCloudFolderEdit: { accountId: string; folderId: string; title: string }
  favoriteCloudFolderDelete: { accountId: string; folderId: string }
  favoriteQueueWrite: {
    accountId: string
    remoteId: string
    kind: 'favorite-add' | 'folder-add' | 'folder-remove'
    folderId?: string
    workId?: string
  }
  favoriteWritePending: { accountId: string }
  favoriteWritebackPending: { accountId: string }
  favoriteFolderWorkIds: { accountId: string; folderId: string }
  favoriteFolderUnsyncedWorkIds: { accountId: string; folderId: string }
  favoriteFolderMemberships: { accountId: string; workIds: string[] }
  favoriteFolderWorks: { accountId: string; folderId: string }
  favoriteStageLocalFolders: {
    accountId: string
    remoteId: string
    folderIds?: string[]
    includeDefault?: boolean
  }
  favoriteWriteOps: { accountId: string }
  favoriteWriteComplete: { accountId: string; operationId: number }
  favoriteFolderSetRemoteCount: {
    accountId: string
    accountRemoteId: string
    folderId: string
    folderRemoteId: string
    remoteCount: number
    remoteReadCount?: number
  }
  favoriteLinkFolder: {
    accountId: string
    folderId: string
    remoteId: string
    title?: string
    remoteCount?: number
    private?: boolean
  }
  favoriteStatus: { accountId: string; workId: string }
  favoriteWriteGuard: { accountId: string; workId: string }
  favoriteRememberFolder: { accountId: string; remoteId: string; folder: FavoriteFolder }
  favoriteConfirm: {
    accountId: string
    remoteId: string
    work: Work
    folder?: FavoriteFolder
    queueWrite?: boolean
    queueFavoriteAdd?: boolean
    favoriteAddIntent?: boolean
    synced?: boolean
  }
  favoriteForgetFolderWork: {
    accountId: string
    remoteId: string
    folderId: string
    workId: string
    synced?: boolean
  }
  aiAssignmentSave: {
    accountId: string
    source: 'likes' | 'favorites'
    items: { workId: string; category: string }[]
  }
  aiAssignmentClear: { accountId: string; source: 'likes' | 'favorites' }
  aiAssignmentPending: { accountId: string; source: 'likes' | 'favorites' }
  aiAssignmentComplete: {
    accountId: string
    source: 'likes' | 'favorites'
    workId: string
    category: string
  }
  aiAssignmentStats: { accountId: string }
  unclassifiedWorkIds: { accountId: string; source: 'likes' | 'favorites' }
  worksByIds: { workIds: string[] }
  workCover: { workId: string }
  setWorkAvailability: { workId: string; unavailable: boolean; coverCached: boolean; at: number }
  clearUnavailableCovers: undefined
  unfillableLikes: { accountId: string }
  missingCoverWorks: { accountId: string; offset: number; limit: number }
  expiringCoverWorks: { accountId: string; offset: number; limit: number }
  missingDurationWorks: { accountId: string; offset: number; limit: number }
  missingAuthorIdWorks: { accountId: string; offset: number; limit: number }
  missingAuthorIdStats: { accountId: string }
  durationRefreshCheckpoint: { accountId: string }
  saveDurationRefreshCheckpoint: { checkpoint: DurationRefreshCheckpoint }
  deleteDurationRefreshCheckpoint: { accountId: string }
  authorIdRefreshCheckpoint: { accountId: string }
  saveAuthorIdRefreshCheckpoint: { checkpoint: AuthorIdRefreshCheckpoint }
  deleteAuthorIdRefreshCheckpoint: { accountId: string }
  unavailableWorks: { accountId: string; offset: number; limit: number }
  unavailableRefreshStats: { accountId: string }
  unavailableRefreshCheckpoint: { accountId: string }
  saveUnavailableRefreshCheckpoint: { checkpoint: UnavailableRefreshCheckpoint }
  deleteUnavailableRefreshCheckpoint: { accountId: string }
  likedOrderTailVisible: { accountId: string; offset: number; limit: number }
  tailCheckStats: { accountId: string }
  tailCheckCheckpoint: { accountId: string }
  saveTailCheckCheckpoint: { checkpoint: TailCheckCheckpoint }
  deleteTailCheckCheckpoint: { accountId: string }
  markTailCheckConfirmed: { accountId: string; workId: string }
  clearTailCheckConfirmed: { accountId: string }
  coverRefreshCheckpoint: { accountId: string }
  saveCoverRefreshCheckpoint: { checkpoint: CoverRefreshCheckpoint }
  deleteCoverRefreshCheckpoint: { accountId: string }
  coverRefreshMarkCompleted: { accountId: string; workIds: string[] }
  coverRefreshFallbackSave: { accountId: string; work: Work }
  invalidateCoverUrl: { url: string }
  updateWork: { work: Work }
  accounts: undefined
  createAccount: { id: string; name: string }
  bindAccount: { accountId: string; remoteId: string; nickname: string; avatarUrl: string | null }
  renameAccount: { accountId: string; name: string }
  clearAccountAuth: { accountId: string }
  removeAccount: { accountId: string }
  backup: { reason: 'manual' | 'before-account-remove' }
  setting: { key: 'activeAccount' | 'theme'; value?: string }
  checkpoint: { accountId: string }
  collection: { accountId: string }
  collectionEstimate: { accountId: string }
  startCollection: {
    accountId: string
    id: string
    mode: CollectionTask['mode']
    origin?: CollectionOrigin | null
  }
  updateCollection: {
    mode?: 'update'
    accountId: string
    taskId: string
    status: CollectionTask['status']
    reason: string | null
    errorCode?: string | null
  }
  saveCollectionPage: {
    accountId: string
    taskId: string
    remoteId: string
    requestCursor: string
    checkpointCursor?: string
    traversedCursors?: string[]
    items: Work[]
    cursor: string
    hasMore: boolean
  }
  savePage: {
    accountId: string
    remoteId: string
    items: Work[]
    cursor: string
    hasMore: boolean
    preserveCheckpoint?: boolean
  }
  query: Query
  libraryOverview: { accountId: string; year?: number }
  matchingIds: Filter
  deleteLocal: { accountId: string; workIds: string[] }
  unlikeTask: { accountId: string; taskId?: string }
  unlikeHistory: { accountId: string }
  unlikeItems: { accountId: string; taskId: string; offset: number; limit: number; issuesOnly?: boolean }
  unlikeSkip: { accountId: string; taskId: string; workId: string; reason: string }
  unlikeDropUnsynced: { accountId: string; taskId: string; workId: string; reason: string }
  unlikeCreate: {
    accountId: string
    id: string
    workIds: string[]
    mode: 'single' | 'batch'
    source?: 'likes' | 'favorites'
  }
  unlikeUpdate: {
    accountId: string
    taskId: string
    status: UnlikeTask['status']
    reason: string | null
    errorCode?: string | null
  }
  unlikeNext: { accountId: string; taskId: string }
  unlikeReserve: { accountId: string; taskId: string; workId: string }
  unlikeFinish: {
    accountId: string
    taskId: string
    workId: string
    status: 'success' | 'failed' | 'unknown'
    reason: string | null
    errorCode: string | null
  }
  unlikeResolve: { accountId: string; taskId: string; workId: string; liked: boolean }
  queueState: { accountId: string }
  queueCreate: QueueCreate
  queueMode: { accountId: string; queueId: string; mode: QueueMode }
  queueResume: { accountId: string; queueId: string }
  queueMove: { accountId: string; queueId: string; target: 'next' | 'previous' | number }
  queueProgress: PlaybackScope & { position: PlaybackPosition; sequence: number }
  queueEnd: PlaybackScope & { position: PlaybackPosition; advance: boolean }
  queueReplay: PlaybackScope
  queueDismiss: PlaybackScope
  queueItems: { accountId: string; queueId: string; offset: number; limit: number }
  playbackPreferences: { preferences?: PlaybackPreferences }
  sqliteVersion: undefined
  close: undefined
}
export interface Replies {
  snapshot: {
    accounts: Account[]
    active: string | null
    theme: string | null
    activeAccountId: string | null
    favoriteWritePending: number
    coverRefreshCheckpoint: CoverRefreshCheckpoint | null
    durationRefreshCheckpoint: DurationRefreshCheckpoint | null
    authorIdRefreshCheckpoint: AuthorIdRefreshCheckpoint | null
    authorIdRefreshStats: AuthorIdRefreshStats | null
    unavailableRefreshCheckpoint: UnavailableRefreshCheckpoint | null
    unavailableRefreshStats: UnavailableRefreshStats | null
    tailCheckCheckpoint: TailCheckCheckpoint | null
    tailCheckStats: TailCheckStats | null
    aiAssignmentStats: { likes: number; favorites: number }
    collection: CollectionTask | null
    unlikeTask: UnlikeTask | null
    favoritesTask: FavoritesTask | null
    favoritesUpdate: FavoritesTask | null
    queueState: QueueState | null
    playbackPreferences: PlaybackPreferences
    appPreferences: AppPreferences
  }
  runtimeEvents: RuntimeEvent[]
  appendRuntimeEvent: null
  appPreferences: AppPreferences
  windowState: WindowState | null
  checkDatabase: { ok: boolean; checkedAt: number; issues: number }
  favoritesTask: FavoritesTask | null
  favoritesStart: FavoritesTask
  favoritesDefer: FavoritesTask
  favoritesUpdate: FavoritesTask
  favoritesSave: FavoritesTask
  favoriteFolders: FavoriteFolder[]
  favoriteHiddenFolderIds: string[]
  favoriteLocalFolderCreate: FavoriteFolder
  favoriteLocalFolderEdit: FavoriteFolder
  favoriteLocalFolderDelete: { folderId: string; title: string; localCount: number }
  favoriteDrawers: FavoriteDrawer[]
  favoriteDrawerCreate: FavoriteDrawer
  favoriteDrawerDelete: { drawerId: string; title: string }
  favoriteDrawerRename: FavoriteDrawer
  favoriteDrawerAddFolders: FavoriteDrawer
  favoriteDrawerRemoveFolders: FavoriteDrawer
  favoriteDrawerImport: { drawer: FavoriteDrawer; added: number; skipped: number }
  favoriteLocalFolderImport: { drawers: FavoriteDrawer[] }
  localFolderRegister: { drawers: { id: string; childIds: string[] }[] }
  localFolderAddWorks: { added: number }
  localFolderSource: {
    id: string
    title: string
    path: string
    children: { id: string; title: string; path: string | null }[]
  } | null
  localFolderSync: {
    added: number
    updated: number
    removed: number
    covers: { workId: string; sourcePath: string }[]
  }
  localWorkCover: null
  favoriteLocalMediaRemoveWorks: { folderId: string; removed: number }
  localWorkDuration: null
  localWorkMedia: {
    kind: 'video' | 'gallery' | 'text'
    videoPath: string | null
    videoPaths: string[]
    imagePaths: string[]
    textPath: string | null
    coverPath: string | null
  } | null
  importTextBook: { drawer: FavoriteDrawer; work: Work; added: boolean }
  localBookMedia: { markdown: string } | null
  favoriteDrawerSource: { kind: 'mix'; id: string } | null
  favoriteFoldersReconcile: { removed: number; unlinked: number }
  favoriteCloudFolderEdit: FavoriteFolder
  favoriteCloudFolderDelete: { folderId: string; title: string; localCount: number }
  favoriteQueueWrite: null
  favoriteWritePending: number
  favoriteWritebackPending: { total: number; items: PendingFavoriteWrite[] }
  favoriteFolderWorkIds: string[]
  favoriteFolderUnsyncedWorkIds: string[]
  favoriteFolderMemberships: { folderId: string; count: number }[]
  favoriteFolderWorks: Work[]
  favoriteStageLocalFolders: number
  favoriteWriteOps: {
    id: number
    kind: 'favorite-add' | 'folder-add' | 'folder-remove' | 'folder-create'
    folderId: string | null
    workId: string | null
    title: string | null
    private: boolean | null
  }[]
  favoriteWriteComplete: null
  favoriteFolderSetRemoteCount: null
  favoriteLinkFolder: null
  favoriteStatus: { collected: boolean; synced: boolean }
  favoriteWriteGuard: null
  favoriteRememberFolder: FavoriteFolder
  favoriteConfirm: null
  favoriteForgetFolderWork: null
  aiAssignmentSave: number
  aiAssignmentClear: number
  aiAssignmentPending: { workId: string; category: string }[]
  aiAssignmentComplete: null
  aiAssignmentStats: { likes: number; favorites: number }
  unclassifiedWorkIds: string[]
  worksByIds: Work[]
  workCover: string | null
  setWorkAvailability: boolean
  clearUnavailableCovers: null
  unfillableLikes: number
  missingCoverWorks: Work[]
  expiringCoverWorks: Work[]
  missingDurationWorks: Work[]
  missingAuthorIdWorks: Work[]
  missingAuthorIdStats: AuthorIdRefreshStats
  durationRefreshCheckpoint: DurationRefreshCheckpoint | null
  saveDurationRefreshCheckpoint: null
  deleteDurationRefreshCheckpoint: null
  authorIdRefreshCheckpoint: AuthorIdRefreshCheckpoint | null
  saveAuthorIdRefreshCheckpoint: null
  deleteAuthorIdRefreshCheckpoint: null
  unavailableWorks: Work[]
  unavailableRefreshStats: UnavailableRefreshStats
  unavailableRefreshCheckpoint: UnavailableRefreshCheckpoint | null
  saveUnavailableRefreshCheckpoint: null
  deleteUnavailableRefreshCheckpoint: null
  likedOrderTailVisible: Work[]
  tailCheckStats: TailCheckStats
  tailCheckCheckpoint: TailCheckCheckpoint | null
  saveTailCheckCheckpoint: null
  deleteTailCheckCheckpoint: null
  markTailCheckConfirmed: null
  clearTailCheckConfirmed: null
  coverRefreshCheckpoint: CoverRefreshCheckpoint | null
  saveCoverRefreshCheckpoint: null
  deleteCoverRefreshCheckpoint: null
  coverRefreshMarkCompleted: null
  coverRefreshFallbackSave: null
  invalidateCoverUrl: null
  updateWork: null
  accounts: Account[]
  createAccount: Account
  bindAccount: Account
  renameAccount: Account
  clearAccountAuth: null
  removeAccount: null
  backup: { fileName: string }
  setting: string | null
  checkpoint: { cursor: string; hasMore: boolean } | null
  collection: CollectionTask | null
  collectionEstimate: { likes: number; lastFullPages: number | null }
  startCollection: CollectionTask
  updateCollection: CollectionTask
  saveCollectionPage: CollectionTask & {
    addedWorkIds: string[]
    unfillableWorkIds: string[]
    traversalAddedWorkIds: string[]
  }
  savePage: PageResult & { previouslyCollected: number; addedWorkIds: string[] }
  query: LibraryPage
  libraryOverview: Omit<LibraryOverview, 'metadataBytes'>
  matchingIds: string[]
  deleteLocal: { removed: number }
  unlikeTask: UnlikeTask | null
  unlikeHistory: UnlikeTask[]
  unlikeItems: { items: UnlikeItem[]; total: number }
  unlikeCreate: UnlikeTask
  unlikeUpdate: UnlikeTask
  unlikeNext: (UnlikeItem & { platformSeen: boolean }) | null
  unlikeReserve: null
  unlikeSkip: UnlikeTask
  unlikeDropUnsynced: { removed: boolean }
  unlikeFinish: UnlikeTask
  unlikeResolve: UnlikeTask
  queueState: QueueState | null
  queueCreate: QueueState
  queueMode: QueueState
  queueResume: QueueState
  queueMove: QueueState
  queueProgress: QueueState
  queueEnd: QueueState
  queueReplay: QueueState
  queueDismiss: QueueState
  queueItems: Outputs['queueItems']
  playbackPreferences: PlaybackPreferences
  sqliteVersion: string
  close: null
}
