import { CollectionActions } from './CollectionActions'
import { FavoritesPanel, useFavoriteFolders } from './FavoritesPanel'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, Minus, PanelLeftOpen, Square, X } from 'lucide-react'
import {
  MAX_BATCH_SIZE,
  isLocalWorkId,
  type Diagnostics,
  type Filter,
  type FolioDownloadProgress,
  type QueueMode,
  type SenseVoiceDownloadProgress,
  type Snapshot,
  type UpdateDownloadProgress,
  type Work
} from '../../shared/contracts'
import { Player } from './Player'
import { ArticleView } from './ArticleView'
import { ArticleSheet } from './ArticleSheet'
import type {
  FolioChromeAction,
  FolioChromeState,
  TextPlaybackActions,
  TextPlaybackState
} from './text-chrome'
import { useTextNeighbors } from './useTextNeighbors'
import { loadFolioShelfWorks, type FolioShelfWork } from './folio-shelf'

import { call, CommandError, type Tab } from './api'
import { openExternalLink } from './open-link'
import type { ExportTaskState } from './export-task'
import { Sidebar } from './Sidebar'
import { LibraryView } from './LibraryView'
import { CabinetsPage } from './CabinetsPage'
import { LibrarySearch } from './LibrarySearch'
import { ConnectionPanel } from './ConnectionPanel'
import { SettingsPanel } from './SettingsPanel'
import { AccountDialog } from './AccountDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { useLibrary } from './useLibrary'
import { hydrateLibrarySortPreferences } from './library-sort-preference'
import { usePlayback } from './usePlayback'
import { usePlayerPresentation } from './usePlayerPresentation'
import { usePlaybackPreferences } from './usePlaybackPreferences'
import { Dashboard } from './Dashboard'
import { useOverview } from './useOverview'
import { HelpPage } from './HelpPage'
import { AiClassifyDialog, type AiClassificationSource } from './AiClassifyDialog'
import { MoveToFolderDialog } from './MoveToFolderDialog'
import { QueuePanel } from './QueuePanel'

const EXPORT_AUTO_RETRY_ROUNDS = 2
const EXPORT_RETRY_DELAY_MS = 3_000

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [windowControlsAvailable, setWindowControlsAvailable] = useState(false)
  const [windowMaximized, setWindowMaximized] = useState(false)
  const [tab, setTab] = useState<Tab>('library')
  const [settingsSearch, setSettingsSearch] = useState('')
  const [cabinetHeaderHost, setCabinetHeaderHost] = useState<HTMLDivElement | null>(null)
  const cabinetHeaderRef = useCallback((node: HTMLDivElement | null) => setCabinetHeaderHost(node), [])
  const [cabinetResetToken, setCabinetResetToken] = useState(0)
  const [folderId, setFolderId] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [operation, setOperation] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [updateProgress, setUpdateProgress] = useState<UpdateDownloadProgress | null>(null)
  const [senseVoiceProgress, setSenseVoiceProgress] = useState<SenseVoiceDownloadProgress | null>(null)
  const [folioProgress, setFolioProgress] = useState<FolioDownloadProgress | null>(null)
  const [classificationSource, setClassificationSource] = useState<AiClassificationSource | null>(null)
  const [adding, setAdding] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [exportTask, setExportTask] = useState<ExportTaskState | null>(null)
  // Folio's own 3D shelf shown over the whole window (list's “文字” pressed again).
  // A drawer's shelf carries the drawer's works only (`folioShelfIds`); null = every book.
  const [folioShelf, setFolioShelf] = useState(false)
  const [folioShelfIds, setFolioShelfIds] = useState<string[] | null>(null)
  // Lightweight works of the narrowed shelf: Folio stands a book for each, even
  // ones it has never opened and therefore has no book for in its library.
  const [folioShelfWorks, setFolioShelfWorks] = useState<FolioShelfWork[] | null>(null)
  // A local-media drawer's shelf keeps Folio's own “Add books”; other shelves drop it.
  const [folioShelfCanAdd, setFolioShelfCanAdd] = useState(false)
  const openFolioShelf = (workIds?: string[], canAdd = false, works?: FolioShelfWork[]) => {
    setFolioShelfIds(workIds ?? null)
    setFolioShelfWorks(works ?? null)
    setFolioShelfCanAdd(canAdd)
    setFolioShelf(true)
  }
  const closeFolioShelf = () => {
    setFolioShelf(false)
    setFolioShelfIds(null)
    setFolioShelfWorks(null)
    setFolioShelfCanAdd(false)
  }
  const exportTaskRef = useRef<ExportTaskState | null>(null)
  const exportControl = useRef<{
    id: string
    paused: boolean
    cancelled: boolean
    wake?: () => void
  } | null>(null)
  const exportRetryRef = useRef<{
    title: string
    folder?: string
    galleryLayout?: 'folder' | 'flat'
  } | null>(null)
  const exportActive = exportTask?.status === 'running' || exportTask?.status === 'paused'
  const setExportTaskState = (next: ExportTaskState | null) => {
    exportTaskRef.current = next
    setExportTask(next)
  }
  const patchExportTask = (patch: Partial<ExportTaskState>) => {
    const current = exportTaskRef.current
    if (current) setExportTaskState({ ...current, ...patch })
  }
  // The queue panel lives beside the keyed Player so its list never remounts on a work switch.
  const queueJump = useRef<(index: number) => void>(() => {})
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [favoriteOpen, setFavoriteOpen] = useState(false)
  const [name, setName] = useState('')
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ accountId: string; ids: string[] } | null>(null)
  const [moveTarget, setMoveTarget] = useState<{
    accountId: string
    fromFolderId: string
    ids: string[]
    scopeFolderIds?: string[]
    clear?: () => void
  } | null>(null)
  const [addFavoriteTarget, setAddFavoriteTarget] = useState<{
    accountId: string
    ids: string[]
  } | null>(null)
  const [unlikeTarget, setUnlikeTarget] = useState<{
    accountId: string
    ids: string[]
    source: 'likes' | 'favorites'
    mode: 'single' | 'batch'
    clear?: () => void
  } | null>(null)
  const snapshotSequence = useRef(0)
  const dataKey = useRef('')
  const startupApplied = useRef(false)
  const accountId = snapshot?.activeAccountId ?? null
  const account = snapshot?.accounts.find((a) => a.id === accountId)
  const playback = usePlayback(accountId, setError, () => void refresh().catch((e) => setError(e.message)))
  const presentation = usePlayerPresentation(playback)
  const overview = useOverview(
    accountId,
    revision,
    tab === 'dashboard' && (!playback.view || presentation.leaving)
  )
  const preferences = usePlaybackPreferences(snapshot?.playbackPreferences, setError)
  const libraryMode = snapshot?.appPreferences.libraryMode ?? 'scroll'
  useEffect(() => {
    // Sort choices live in SQLite (AppPreferences) so both shells share them;
    // hydrate the renderer store as soon as the startup snapshot arrives.
    if (snapshot) hydrateLibrarySortPreferences(snapshot.appPreferences.librarySort)
  }, [snapshot])
  // Folio's 3D reader is only used for text works in the double-page mode: only
  // when that mode is on and the library actually has text works does its iframe
  // preload while the app is idle (see ArticleView's `preload`). Single-page
  // mode (the default) or no text works keeps the WebGL scene out of the GPU
  // process until a text work (or Folio's shelf) is really opened.
  const [hasTextWorks, setHasTextWorks] = useState(false)
  useEffect(() => {
    if (!accountId) {
      setHasTextWorks(false)
      return
    }
    let alive = true
    void call(
      window.mylike.invoke('query', {
        accountId,
        search: '',
        mediaType: 'text',
        durationGreaterThanMs: null,
        year: null,
        month: null,
        sort: 'published',
        direction: 'desc',
        source: 'all',
        limit: 1,
        offset: 0
      })
    ).then(
      (page) => {
        if (alive) setHasTextWorks(page.total > 0)
      },
      () => {
        // If the check fails, treat it as none: opening a text work still loads Folio on demand.
        if (alive) setHasTextWorks(false)
      }
    )
    return () => {
      alive = false
    }
  }, [accountId, revision])
  const likesLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'library',
    revision,
    setError,
    undefined,
    libraryMode,
    'likes'
  )
  const favoritesLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'favorites',
    revision,
    setError,
    { source: 'favorites', folderId },
    libraryMode,
    'favorites'
  )
  const favoriteFolders = useFavoriteFolders(accountId, revision, setError)
  useEffect(
    () =>
      window.mylike.onTopControlsVisibility(({ player, window: visible, maximized }) => {
        document.documentElement.dataset.playerControls = player ? 'visible' : 'hidden'
        document.documentElement.dataset.windowControls = visible ? 'visible' : 'hidden'
        setWindowControlsAvailable(true)
        setWindowMaximized(maximized)
      }),
    []
  )
  useEffect(() => {
    // Visiting the favorites page re-checks which linked folders still exist
    // in the cloud. The result only annotates the cached list; nothing is
    // deleted and failures fall back to the cache.
    if (tab !== 'favorites' || !accountId) return
    void favoriteFolders.reconcile()
  }, [tab, accountId, favoriteFolders.reconcile])
  const library = tab === 'favorites' ? favoritesLibrary : likesLibrary
  useEffect(() => {
    setFolderId(null)
  }, [accountId])
  useEffect(() => {
    setMoveTarget(null)
    setAddFavoriteTarget(null)
  }, [accountId, folderId])
  useEffect(() => {
    if (
      favoriteFolders.loaded &&
      folderId &&
      !favoriteFolders.folders.some((folder) => folder.id === folderId)
    )
      setFolderId(null)
  }, [favoriteFolders.loaded, favoriteFolders.folders, folderId])
  // Panel state lives here so it survives the Player remount on every work switch.
  // Each preference decides whether the last open/closed state carries to the next
  // work; without it reset during render so the next work never flashes the panel.
  const [panelScope, setPanelScope] = useState('')
  if (panelScope !== playback.key) {
    const started = !panelScope
    setPanelScope(playback.key)
    if (!playback.key || !preferences.value.keepCommentsPanel) setCommentsOpen(false)
    if (!playback.key || !preferences.value.keepFavoritePanel) setFavoriteOpen(false)
    // The persisted bar opens with the player so saving a work does not leave
    // the next work without it; a manual close still carries across works.
    else if (started) setFavoriteOpen(true)
  }
  const startFavorites = () =>
    accountId &&
    void perform('向下采集', () =>
      call(window.mylike.invoke('collectionAction', { accountId, source: 'favorites', action: 'down' }))
    )
  const collecting =
    snapshot?.collection?.status === 'running' ||
    !!snapshot?.collectionActivity ||
    snapshot?.favorites?.status === 'running' ||
    snapshot?.favoritesUpdate?.status === 'running' ||
    !!snapshot?.favoritesActivity
  const unliking = snapshot?.unlike?.status === 'running'
  const busy = !!operation || !!snapshot?.busy || collecting || unliking
  const refresh = useCallback(async () => {
    const seq = ++snapshotSequence.current
    const next = await call(window.mylike.invoke('snapshot', {}))
    if (seq === snapshotSequence.current) {
      setSnapshot(next)
      const key = `${next.activeAccountId}:${next.libraryRevision}`
      if (dataKey.current !== key) {
        dataKey.current = key
        setRevision((n) => n + 1)
      }
    }
  }, [])
  useEffect(() => window.mylike.onUpdateProgress(setUpdateProgress), [])
  useEffect(() => window.mylike.onSenseVoiceProgress(setSenseVoiceProgress), [])
  useEffect(() => window.mylike.onFolioProgress(setFolioProgress), [])
  useEffect(
    () =>
      window.mylike.onDownloadProgress((progress) => {
        const task = exportTaskRef.current
        if (!task || task.currentWorkId !== progress.workId) return
        if (task.status !== 'running' && task.status !== 'paused') return
        setExportTaskState({
          ...task,
          receivedBytes: progress.receivedBytes,
          totalBytes: progress.totalBytes
        })
      }),
    []
  )
  // Completed or cancelled exports dismiss their task card after a short delay.
  // Paused tasks stay until resumed or cancelled; failed tasks stay for retry.
  useEffect(() => {
    if (!exportTask || (exportTask.status !== 'completed' && exportTask.status !== 'cancelled')) return
    const id = exportTask.id
    const timer = setTimeout(() => {
      if (exportTaskRef.current?.id === id) setExportTaskState(null)
    }, 8_000)
    return () => clearTimeout(timer)
  }, [exportTask?.id, exportTask?.status])
  const downloadUpdate = useCallback(() => {
    setError('')
    void call(window.mylike.invoke('downloadUpdate', {})).catch((e) => setError(e.message))
  }, [])
  useEffect(() => {
    void refresh().catch((e) => setError(e.message))
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = window.mylike.onChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void refresh().catch((e) => setError(e.message)), 100)
    })
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [refresh])
  useEffect(() => {
    document.documentElement.dataset.theme = snapshot?.theme ?? 'dark'
  }, [snapshot?.theme])
  useEffect(() => {
    document.documentElement.dataset.motion = snapshot?.appPreferences.motion ?? 'system'
    if (snapshot && !startupApplied.current) {
      startupApplied.current = true
      setTab(snapshot.appPreferences.startupPage)
    }
  }, [snapshot?.appPreferences])
  // The toggle updates locally first and saves in the background, so only adopt the
  // stored value when it actually changes — otherwise a routine snapshot refresh that
  // races the save would snap the sidebar back open.
  const savedSidebarCollapsed = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    const stored = snapshot?.appPreferences.sidebarCollapsed
    if (stored === undefined || stored === savedSidebarCollapsed.current) return
    savedSidebarCollapsed.current = stored
    setSidebarCollapsed(stored)
  }, [snapshot?.appPreferences.sidebarCollapsed])
  useEffect(() => {
    void call(
      window.mylike.invoke('windowPresentation', {
        player: (!!playback.view && !presentation.leaving) || folioShelf
      })
    ).catch((error) => setError(error.message))
  }, [!!playback.view, presentation.leaving, folioShelf])
  // Leaving Folio's shelf for a book: the shelf stays up while Folio lifts the book
  // off it, and is taken away only once the player has the work, so the book opens
  // straight from the shelf instead of dropping back to the list first.
  useEffect(() => {
    if (playback.view && folioShelf) {
      setFolioShelf(false)
      setFolioShelfIds(null)
      setFolioShelfWorks(null)
      setFolioShelfCanAdd(false)
    }
  }, [playback.view, folioShelf])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 8000)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => setError(''), 8000)
    return () => clearTimeout(timer)
  }, [error])
  async function perform(label: string, fn: () => Promise<unknown>) {
    setOperation(label)
    setError('')
    setNotice('')
    try {
      await fn()
      await refresh()
      return true
    } catch (e) {
      const message = e instanceof Error ? e.message : '操作未完成'
      setError(message)
      return false
    } finally {
      setOperation('')
    }
  }
  const openClassification = (source: AiClassificationSource) => {
    if (!accountId) return
    void perform('核实收藏夹', async () => {
      await favoriteFolders.refresh()
      setClassificationSource(source)
    })
  }
  const login = () =>
    accountId &&
    void perform('打开抖音窗口', async () => {
      const result = await call(window.mylike.invoke('login', { accountId }))
      setNotice(
        result?.status === 'valid'
          ? '当前登录有效，无需打开抖音窗口。'
          : '完成登录后，抖音窗口会自动收起。'
      )
    })
  const copyAuthor = (author: string) => {
    void call(window.mylike.invoke('copyText', { text: author }))
      .then(() => setNotice(`作者“${author}”已复制。`))
      .catch((e) => setError(`复制作者失败：${e instanceof Error ? e.message : String(e)}`))
  }
  // Ctrl+Click on a link inside a work (article body or caption): the browser
  // opens it, the app window stays where it is.
  const openLink = (url: string) => openExternalLink(url, setError)
  const openAuthor = (
    authorId: string | null,
    author: string,
    workId: string,
    targetAccountId: string | null,
    authorUrl: string | null = null
  ) => {
    void (async () => {
      try {
        if (!targetAccountId) {
          setNotice('请先选择 MyLike 账号，再打开作者主页。')
          return
        }
        const profileUrl =
          authorUrl && /^https:\/\/(?:www\.)?douyin\.com\/user\/\S+$/.test(authorUrl) ? authorUrl : null
        if (profileUrl) {
          await call(
            window.mylike.invoke('openAuthorProfile', {
              accountId: targetAccountId,
              authorUrl: profileUrl
            })
          )
          setNotice(`已打开作者“${author}”的主页。`)
          return
        }
        let profileId = authorId
        if (!profileId) {
          setNotice(`正在读取作者“${author}”的主页信息…`)
          const media = await call(window.mylike.invoke('media', { accountId: targetAccountId, workId }))
          profileId = media.work.authorId ?? null
        }
        if (!profileId) {
          setNotice(`无法读取作者“${author}”的主页信息，请确认已登录抖音后重试。`)
          return
        }
        await call(
          window.mylike.invoke('openAuthorProfile', { accountId: targetAccountId, authorId: profileId })
        )
        setNotice(`已打开作者“${author}”的主页。`)
      } catch (e) {
        setError(`打开作者主页失败：${e instanceof Error ? e.message : String(e)}`)
      }
    })()
  }
  const probe = () => {
    if (!accountId) return
    setTab('tasks')
    void perform('核验状态', async () => {
      await call(window.mylike.invoke('checkHealth', { accountId }))
    })
  }
  const startCollection = () =>
    accountId &&
    void perform('向下采集', () =>
      call(window.mylike.invoke('collectionAction', { accountId, source: 'likes', action: 'down' }))
    )
  const back = presentation.exit
  // The Folio reader is pinned to the player shell (not to a single Player
  // instance) and shown only while a text work is open; its iframe stays warm
  // across works and while no work is open.
  const textMedia =
    playback.view?.media && playback.view.media.work.mediaType === 'text' ? playback.view.media : null
  // A text work is open in the queue but its body (media) is not here yet:
  // the reader opens the work as the library already has it (title, author,
  // cover) on its title page, and swaps in the full book once the body lands.
  const textOpen =
    !textMedia && !!playback.view && !presentation.leaving && playback.view.queue.work.mediaType === 'text'
  // The body could not be fetched (source page failed and so on): the reader
  // stays on screen — the work opens on its title page underneath — and reports
  // the failure itself, instead of falling back to the player's error layer.
  const textFailure = textOpen && !!playback.view?.error
  const textBook = textMedia?.textBook ?? null
  // A local-folder text work is a file on disk: it never arrives late like a
  // Douyin article body, so no waiting title page is shown while it loads.
  const localText = textOpen && isLocalWorkId(playback.view?.queue.work.id ?? '')
  const textWork = textMedia?.work ?? (textOpen && !localText ? (playback.view?.queue.work ?? null) : null)
  // 设置 → 播放 → 文字作品显示：单页是旧的一长条滚动文章页，双页是 Folio 立体书。
  // 本地文件夹的文字作品（EPUB/文本等）只能由 Folio 排版，始终用双页。
  const textSheet = preferences.value.textDisplay === 'single' && !textBook
  // The Folio reader layers over the player, so the player mirrors its text-work controls
  // (previous / next text work, background music, like, favorite, comments) into Folio's pills.
  const textNeighbors = useTextNeighbors(playback.view?.queue, !textSheet && !!textWork, textWork?.id ?? null)
  // State reported for one work never wears the next work's name: a state that arrives just
  // before a work switch is tagged with the work the player was showing at the time.
  const textChromeWork = useRef<string | null>(null)
  textChromeWork.current = textWork?.id ?? null
  const [textPlayback, setTextPlayback] = useState<{
    workId: string
    state: TextPlaybackState
  } | null>(null)
  const textChromeActions = useRef<TextPlaybackActions | null>(null)
  const onTextChromeState = useCallback((state: TextPlaybackState) => {
    const workId = textChromeWork.current
    if (workId) setTextPlayback({ workId, state })
  }, [])
  const folioChrome: FolioChromeState | null =
    textSheet || !textWork || !textPlayback || textPlayback.workId !== textWork.id
      ? null
      : {
          workId: textWork.id,
          prevIndex: textNeighbors?.prev?.index ?? null,
          nextIndex: textNeighbors?.next?.index ?? null,
          prevTitle: textNeighbors?.prev?.title ?? '',
          nextTitle: textNeighbors?.next?.title ?? '',
          textPosition: textNeighbors?.position ?? 0,
          textTotal: textNeighbors?.total ?? 0,
          queueIndex: playback.view?.queue.index ?? 0,
          queueTotal: playback.view?.queue.total ?? 0,
          ...textPlayback.state
        }
  // Folio's own book list (the shelf panel) picked a work: switch the app to it the normal
  // way, so the work's detail is fetched again and a work the platform no longer serves
  // reports its error instead of opening the old local copy Folio keeps.
  const openWorkFromFolioShelf = async (workId: string) => {
    // Folio has already opened the book on its shelf; the shelf closes when the player
    // takes the work (the effect above). A failed open closes the shelf and reports its
    // error over the list.
    try {
      await openWorkFromFolioShelfQueue(workId)
    } catch (error) {
      setFolioShelf(false)
      setFolioShelfIds(null)
      setFolioShelfWorks(null)
      setFolioShelfCanAdd(false)
      throw error
    }
  }
  const openWorkFromFolioShelfQueue = async (workId: string) => {
    const queue = playback.view?.queue
    if (queue && queue.work.id === workId) return
    if (queue) {
      for (let offset = 0; offset < queue.total; offset += 100) {
        const page = await call(
          window.mylike.invoke('queueItems', {
            accountId: queue.accountId,
            queueId: queue.queueId,
            offset,
            limit: 100
          })
        )
        const hit = page.items.find((item) => item.work.id === workId)
        if (hit) {
          await playback.move(hit.index)
          return
        }
        if (page.items.length < 100 || offset + page.items.length >= page.total) break
      }
    }
    // Not in the current queue (or no queue yet, when the shelf was opened from the list):
    // open it in a queue of its own, still through the normal media fetch (works live in
    // the likes or the favorites list, so try both).
    const preferred = queue
      ? queue.source === 'favorites'
        ? 'favorites'
        : 'likes'
      : tab === 'favorites'
        ? 'favorites'
        : 'likes'
    const open = (source: 'likes' | 'favorites') =>
      playback.start(
        { type: 'ids', source, ids: [workId], sort: 'published', direction: 'desc' },
        'sequence',
        workId
      )
    try {
      await open(preferred)
    } catch (error) {
      if (!(error instanceof CommandError && error.code === 'WORK_NOT_FOUND')) throw error
      try {
        await open(preferred === 'likes' ? 'favorites' : 'likes')
      } catch (next) {
        if (!(next instanceof CommandError && next.code === 'WORK_NOT_FOUND')) throw next
        // A work kept only in a drawer or a local folder (a local-folder text work, a
        // collection import): find it through the folders that hold it, the same
        // favorites filter its drawer plays from.
        const drawers = await call(
          window.mylike.invoke('favoriteDrawers', { accountId: queue?.accountId ?? accountId ?? '' })
        )
        const folderIds = drawers.flatMap((drawer) => [
          drawer.id,
          ...drawer.children.map((child) => child.id)
        ])
        if (!folderIds.length) throw next
        await playback.start(
          {
            type: 'filter',
            filter: {
              search: workId,
              mediaType: 'text',
              year: null,
              month: null,
              sort: 'published',
              direction: 'desc',
              source: 'favorites',
              folderIds
            }
          },
          'sequence',
          workId
        )
      }
    }
  }
  const onFolioChromeAction = (action: FolioChromeAction) => {
    switch (action.action) {
      case 'openBook':
        void perform('打开文字作品', () => openWorkFromFolioShelf(action.workId))
        break
      case 'previousText':
        if (textNeighbors?.prev) void playback.move(textNeighbors.prev.index)
        break
      case 'nextText':
        if (textNeighbors?.next) void playback.move(textNeighbors.next.index)
        break
      case 'playPause':
        textChromeActions.current?.playPause()
        break
      case 'musicMute':
        textChromeActions.current?.musicMute()
        break
      case 'musicVolume':
        textChromeActions.current?.musicVolume(action.value)
        break
      case 'musicSeek':
        textChromeActions.current?.musicSeek(action.value)
        break
      case 'unlike':
        textChromeActions.current?.unlike()
        break
      case 'favorite':
        textChromeActions.current?.favorite()
        break
      case 'favoriteFolders':
        textChromeActions.current?.favoriteFolders()
        break
      case 'comments':
        textChromeActions.current?.comments()
        break
    }
  }
  // With the keyboard focus on the app itself (outside the Folio iframe) the up / down arrows
  // still step between text works in double-page mode — not the player's plain queue order.
  // Inside the iframe Folio's own script sends the same actions.
  const folioActionRef = useRef(onFolioChromeAction)
  folioActionRef.current = onFolioChromeAction
  useEffect(() => {
    if (textSheet || !textWork) return
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.code !== 'ArrowUp' && event.code !== 'ArrowDown') return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const target = event.target instanceof HTMLElement ? event.target : null
      const editing =
        !!target &&
        (target.isContentEditable ||
          ['TEXTAREA', 'SELECT'].includes(target.tagName) ||
          (target instanceof HTMLInputElement && !['checkbox', 'radio', 'range'].includes(target.type)))
      if (editing || document.querySelector('dialog[open]:modal')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.repeat) return
      folioActionRef.current({ action: event.code === 'ArrowUp' ? 'previousText' : 'nextText' })
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [textSheet, textWork?.id])
  const startQueue = (mode: QueueMode, work?: Work) => {
    presentation.rememberFocus()
    void perform('准备播放队列', () =>
      playback.start(
        !work && library.selection.ids.size
          ? {
              type: 'ids',
              ids: [...library.selection.ids],
              sort: library.sort,
              direction: library.direction,
              source: tab === 'favorites' ? 'favorites' : 'likes'
            }
          : { type: 'filter', filter: library.filter },
        mode,
        work?.id
      )
    )
  }
  const startQueueFromFilter = (filter: Filter, mode: QueueMode, work?: Work) => {
    presentation.rememberFocus()
    void perform('准备播放队列', () => playback.start({ type: 'filter', filter }, mode, work?.id))
  }
  const startExport = async (options: {
    title: string
    ids: string[]
    folder?: string
    galleryLayout?: 'folder' | 'flat'
  }) => {
    const targetAccountId = accountId
    if (!targetAccountId) throw new Error('请先选择账号。')
    if (exportControl.current) return
    const id = crypto.randomUUID()
    const control: { id: string; paused: boolean; cancelled: boolean; wake?: () => void } = {
      id,
      paused: false,
      cancelled: false
    }
    exportControl.current = control
    exportRetryRef.current = {
      title: options.title,
      folder: options.folder,
      galleryLayout: options.galleryLayout
    }
    const succeededIds = new Set<string>()
    const failures = new Map<string, string>()
    let fileCount = 0
    const failureList = () => [...failures].map(([workId, message]) => ({ workId, message }))
    setError('')
    setNotice('')
    setExportTaskState({
      id,
      title: options.title,
      status: 'running',
      total: options.ids.length,
      done: 0,
      currentWorkId: null,
      currentTitle: '',
      receivedBytes: 0,
      totalBytes: null,
      succeeded: 0,
      failed: [],
      retryRound: 0,
      retryTotal: EXPORT_AUTO_RETRY_ROUNDS
    })
    try {
      const waitIfPaused = async () => {
        if (!control.paused || control.cancelled) return
        patchExportTask({ status: 'paused' })
        await new Promise<void>((resolve) => {
          control.wake = resolve
        })
        control.wake = undefined
        if (!control.cancelled) patchExportTask({ status: 'running' })
      }
      const waitCancellable = async (ms: number) => {
        const endsAt = Date.now() + ms
        while (!control.cancelled) {
          await waitIfPaused()
          if (control.cancelled) return
          const remaining = endsAt - Date.now()
          if (remaining <= 0) return
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, 200)))
        }
      }
      const runBatch = async (workIds: string[], retryRound: number) => {
        for (const [index, workId] of workIds.entries()) {
          if (control.cancelled) return
          await waitIfPaused()
          if (control.cancelled) return
          patchExportTask({
            currentWorkId: workId,
            currentTitle: '',
            receivedBytes: 0,
            totalBytes: null
          })
          try {
            const media = await call(window.mylike.invoke('media', { accountId: targetAccountId, workId }))
            if (control.cancelled) return
            patchExportTask({ currentTitle: media.work.title || '未命名作品' })
            await waitIfPaused()
            if (control.cancelled) return
            const result = await call(
              window.mylike.invoke('downloadWork', {
                accountId: targetAccountId,
                workId,
                mediaType: media.work.mediaType,
                title: media.work.title,
                author: media.work.author,
                publishedAt: media.work.publishedAt,
                caption: media.caption ?? '',
                videos: media.videos,
                images: media.images,
                ...(options.folder ? { folder: options.folder } : {}),
                ...(options.galleryLayout ? { galleryLayout: options.galleryLayout } : {}),
                taskId: id
              })
            )
            succeededIds.add(workId)
            failures.delete(workId)
            fileCount += result.fileNames.length
          } catch (error) {
            if (control.cancelled || (error instanceof CommandError && error.code === 'DOWNLOAD_CANCELLED')) {
              control.cancelled = true
              return
            }
            failures.set(workId, error instanceof Error ? error.message : String(error))
          }
          patchExportTask({
            done: retryRound === 0 ? index + 1 : options.ids.length,
            succeeded: succeededIds.size,
            failed: failureList(),
            currentWorkId: null,
            receivedBytes: 0,
            totalBytes: null
          })
        }
      }
      await runBatch(options.ids, 0)
      for (let round = 1; round <= EXPORT_AUTO_RETRY_ROUNDS; round++) {
        if (control.cancelled || !failures.size) break
        patchExportTask({
          retryRound: round,
          failed: failureList(),
          currentWorkId: null,
          receivedBytes: 0,
          totalBytes: null
        })
        await waitCancellable(EXPORT_RETRY_DELAY_MS)
        if (control.cancelled) break
        await runBatch([...failures.keys()], round)
      }
    } finally {
      if (exportControl.current === control) exportControl.current = null
    }
    const failed = failureList()
    const succeeded = succeededIds.size
    if (control.cancelled) {
      patchExportTask({
        status: 'cancelled',
        retryRound: 0,
        currentWorkId: null,
        receivedBytes: 0,
        totalBytes: null
      })
      setNotice(`下载已终止：已完成 ${succeeded}/${options.ids.length} 条作品。`)
      return
    }
    patchExportTask({
      status: failed.length ? (succeeded ? 'partial' : 'failed') : 'completed',
      done: options.ids.length,
      succeeded,
      failed,
      retryRound: 0,
      currentWorkId: null,
      currentTitle: '',
      receivedBytes: 0,
      totalBytes: null
    })
    setNotice(
      `批量导出完成：成功 ${succeeded}/${options.ids.length} 条作品，共保存 ${fileCount} 个文件或文件夹。`
    )
    if (failed.length)
      setError(
        `${failed.length} 条下载失败：${failed
          .slice(0, 3)
          .map((item) => `${item.workId}：${item.message}`)
          .join('；')}${failed.length > 3 ? '……' : ''}。`
      )
  }
  const retryFailedExport = () => {
    const task = exportTaskRef.current
    const retry = exportRetryRef.current
    if (!task || !retry || exportControl.current) return
    const ids = task.failed.map((item) => item.workId)
    if (!ids.length) return
    void startExport({ ...retry, ids }).catch((e) => setError(e instanceof Error ? e.message : '导出失败。'))
  }
  const toggleExportPause = () => {
    const control = exportControl.current
    if (!control) return
    const paused = !control.paused
    control.paused = paused
    if (!paused) control.wake?.()
    void call(window.mylike.invoke('setDownloadTaskPaused', { taskId: control.id, paused })).catch(() => {})
    patchExportTask({ status: paused ? 'paused' : 'running' })
  }
  const cancelExport = () => {
    const control = exportControl.current
    if (!control) return
    control.cancelled = true
    control.paused = false
    control.wake?.()
    void call(window.mylike.invoke('cancelDownloadTask', { taskId: control.id })).catch(() => {})
    patchExportTask({
      status: 'cancelled',
      retryRound: 0,
      currentWorkId: null,
      receivedBytes: 0,
      totalBytes: null
    })
  }
  const exportSelectedWorks = (ids: string[]) => {
    if (!accountId || !ids.length || exportActive) return
    void startExport({ title: '导出所选内容', ids }).catch((e) =>
      setError(e instanceof Error ? e.message : '导出失败。')
    )
  }
  const downloadSelectedWorks = () => exportSelectedWorks([...library.selection.ids])
  const downloadFilter = (filter: Filter, folderTitle: string, kind: '收藏夹' | '抽屉') => {
    if (!accountId || exportActive) return
    void (async () => {
      setError('')
      try {
        const ids = await call(
          window.mylike.invoke('matchingIds', {
            ...filter,
            search: '',
            mediaType: 'all',
            durationGreaterThanMs: null,
            year: null,
            month: null
          })
        )
        if (!ids.length) {
          setNotice(`该${kind}中没有可导出的作品。`)
          return
        }
        if (ids.length > MAX_BATCH_SIZE)
          throw new Error(`${kind}有 ${ids.length} 条作品，单次最多导出 ${MAX_BATCH_SIZE} 条。`)
        await startExport({
          title: `下载${kind}「${folderTitle}」`,
          ids,
          folder: folderTitle,
          galleryLayout: 'flat'
        })
      } catch (e) {
        setError(e instanceof Error ? e.message : '导出失败。')
      }
    })()
  }
  const downloadFavoriteFolder = () => {
    if (!accountId || !folderId || exportActive) return
    const folderTitle = favoriteFolders.folders.find((folder) => folder.id === folderId)?.title ?? '收藏夹'
    downloadFilter(favoritesLibrary.filter, folderTitle, '收藏夹')
  }
  const startFromDashboard = (work?: Work) => {
    presentation.rememberFocus()
    void perform('准备播放队列', () =>
      playback.start(
        {
          type: 'filter',
          filter: {
            search: '',
            mediaType: 'all',
            year: null,
            month: null,
            sort: 'published',
            direction: 'desc',
            source: 'all'
          }
        },
        work ? 'sequence' : 'shuffle',
        work?.id
      )
    )
  }
  const resumePlayback = () => {
    presentation.rememberFocus()
    if (snapshot?.playback) void perform('恢复播放', () => playback.resume(snapshot.playback!))
  }
  const playerMode = (!!playback.view && !presentation.leaving) || folioShelf
  // Collapsing outside the player keeps a slim icon rail so the main tabs stay reachable.
  const sidebarRail = sidebarCollapsed && !playerMode
  const toggleSidebar = () => {
    const next = !sidebarCollapsed
    setSidebarCollapsed(next)
    void window.mylike
      .invoke('appPreferences', { preferences: { sidebarCollapsed: next } })
      .catch((error: unknown) => {
        setSidebarCollapsed(!next)
        setError(error instanceof Error ? error.message : '侧边栏设置未保存。')
      })
  }
  return (
    <div
      className={`app-shell${playerMode ? ' player-mode' : ''}${sidebarRail ? ' sidebar-rail' : ''}${playerMode ? ' sidebar-collapsed' : ''}`}
    >
      {windowControlsAvailable && (
        <div className="window-controls" aria-label="窗口控制">
          <button
            aria-label="最小化窗口"
            title="最小化"
            onClick={() =>
              void window.mylike.controlWindow('minimize').catch((error: unknown) => setError(String(error)))
            }
          >
            <span className="window-control-hitbox">
              <Minus size={15} />
            </span>
          </button>
          <button
            aria-label={windowMaximized ? '还原窗口' : '最大化窗口'}
            title={windowMaximized ? '还原' : '最大化'}
            onClick={() =>
              void window.mylike
                .controlWindow('toggle-maximize')
                .catch((error: unknown) => setError(String(error)))
            }
          >
            <span className="window-control-hitbox">
              {windowMaximized ? <Copy size={12} /> : <Square size={13} />}
            </span>
          </button>
          <button
            aria-label="关闭窗口"
            title="关闭"
            onClick={() =>
              void window.mylike.controlWindow('close').catch((error: unknown) => setError(String(error)))
            }
          >
            <span className="window-control-hitbox">
              <X size={15} />
            </span>
          </button>
        </div>
      )}
      <div className="sidebar-region" inert={playerMode} aria-hidden={playerMode}>
        <Sidebar
          snapshot={snapshot}
          tab={tab}
          setTab={(value) => {
            if (value === 'cabinets') setCabinetResetToken((n) => n + 1)
            setTab(value)
          }}
          back={back}
          busy={busy}
          account={account}
          setAdding={setAdding}
          perform={perform}
          collapsed={sidebarRail}
          onCollapse={toggleSidebar}
          onExpand={toggleSidebar}
          notice={setNotice}
        />
      </div>
      <main
        className={`main-area${playerMode ? ' is-obscured' : ''}`}
        inert={!!playback.view || folioShelf}
        aria-hidden={!!playback.view || folioShelf}
      >
        <div className="window-bar">
          {sidebarCollapsed && !playerMode && (
            <button
              className="sidebar-expand"
              aria-label="展开侧边栏"
              title="展开侧边栏"
              onClick={toggleSidebar}
            >
              <PanelLeftOpen size={15} />
            </button>
          )}
          <span className="window-drag-space" />
        </div>
        <header className="page-header">
          {tab === 'cabinets' ? (
            <div className="cabinet-header-host" ref={cabinetHeaderRef} />
          ) : (
            <h1>
              {
                {
                  dashboard: '仪表盘',
                  library: '喜欢',
                  favorites: '收藏',
                  cabinets: '收藏柜',
                  tasks: '连接与任务',
                  settings: '应用设置',
                  faq: '常见问题',
                  guide: '使用教程'
                }[tab]
              }
            </h1>
          )}
          {(tab === 'library' || tab === 'favorites') && (
            <LibrarySearch value={library.search} change={library.setSearch} />
          )}
          {tab === 'settings' && (
            <LibrarySearch
              value={settingsSearch}
              change={setSettingsSearch}
              placeholder="搜索设置"
              ariaLabel="搜索设置"
              clearLabel="清空设置搜索"
              type="text"
              className="settings-search-field"
            />
          )}
          {(tab === 'library' || tab === 'favorites') && (
            <div className="header-actions">
              <CollectionActions
                snapshot={snapshot}
                accountId={accountId}
                source={tab === 'library' ? 'likes' : 'favorites'}
                busy={busy}
                perform={perform}
              />
            </div>
          )}
        </header>
        {(error || notice) && (
          <div className={`notice ${error ? 'error' : 'success toast'}`} role={error ? 'alert' : 'status'}>
            <span>{error || notice}</span>
            <button
              aria-label="关闭提示"
              onClick={() => {
                setError('')
                setNotice('')
              }}
            >
              <X size={15} />
            </button>
          </div>
        )}
        <AiClassifyDialog
          accountId={accountId}
          source={classificationSource}
          folders={favoriteFolders.folders}
          busy={busy}
          perform={perform}
          close={() => setClassificationSource(null)}
          onStart={() => setTab('tasks')}
          onError={setError}
          notice={setNotice}
          aiPending={snapshot?.aiPendingAssignments}
        />
        {tab === 'dashboard' && (
          <Dashboard
            account={account}
            snapshot={snapshot}
            overview={overview}
            busy={!!operation}
            browse={() => setTab('library')}
            add={() => setAdding(true)}
            play={startFromDashboard}
            resume={resumePlayback}
            searchAuthor={(author) => {
              likesLibrary.resetFilters()
              likesLibrary.setSearch(author)
              setTab('library')
            }}
            openPeriod={(year, month) => {
              likesLibrary.resetFilters()
              likesLibrary.setYear(year)
              likesLibrary.setMonth(month)
              setTab('library')
            }}
          />
        )}
        {(tab === 'faq' || tab === 'guide') && <HelpPage kind={tab} />}
        {tab === 'favorites' && (
          <FavoritesPanel
            snapshot={snapshot}
            compact
            accountId={accountId}
            task={snapshot?.favorites ?? null}
            recovery={snapshot?.recovery}
            accessChecks={snapshot?.accessChecks}
            login={login}
            updateTask={snapshot?.favoritesUpdate ?? null}
            busy={
              !!operation ||
              !!snapshot?.busy ||
              (collecting && snapshot?.favorites?.status !== 'running') ||
              !!unliking
            }
            perform={perform}
            start={startFavorites}
            folders={favoriteFolders.folders}
            foldersLoaded={favoriteFolders.loaded}
            openClassification={openClassification}
            folderId={folderId}
            setFolderId={setFolderId}
            error={error}
            notice={setNotice}
          />
        )}
        {(tab === 'library' || tab === 'favorites') && (
          <LibraryView
            key={tab}
            readOnly={tab === 'favorites'}
            library={library}
            account={account}
            busy={!!operation}
            mutationBusy={!!operation || unliking}
            collection={{
              start: tab === 'favorites' ? startFavorites : () => startCollection(),
              running:
                tab === 'favorites'
                  ? snapshot?.favorites?.status === 'running' || !!snapshot?.favoritesActivity
                  : snapshot?.collection?.status === 'running' || !!snapshot?.collectionActivity,
              busy: busy || !!snapshot?.authentication
            }}
            play={(work) => startQueue('sequence', work)}
            playRange={startQueue}
            resume={snapshot?.playback && !snapshot.playback.completed ? snapshot.playback : null}
            continuePlayback={resumePlayback}
            dismissPlayback={() =>
              snapshot?.playback &&
              void perform('结束上次播放', () =>
                call(
                  window.mylike.invoke('queueDismiss', {
                    accountId: snapshot.playback!.accountId,
                    queueId: snapshot.playback!.queueId,
                    revision: snapshot.playback!.revision
                  })
                )
              )
            }
            login={login}
            setAdding={setAdding}
            selectAll={() => void perform('选择筛选结果', library.selection.all)}
            downloadSelected={downloadSelectedWorks}
            downloadFolder={(() => {
              if (tab !== 'favorites' || !folderId) return undefined
              const folder = favoriteFolders.folders.find((entry) => entry.id === folderId)
              if (!folder) return undefined
              return {
                run: downloadFavoriteFolder,
                disabled:
                  busy ||
                  exportActive ||
                  !favoriteFolders.loaded ||
                  !folder.localCount ||
                  folder.localCount > MAX_BATCH_SIZE,
                hint:
                  folder.localCount > MAX_BATCH_SIZE
                    ? `单次最多导出 ${MAX_BATCH_SIZE} 条作品`
                    : `导出“${folder.title}”中的全部作品`
              }
            })()}
            copyAuthor={copyAuthor}
            openAuthor={openAuthor}
            onOpenShelf={() => {
              // The shelf carries only the 文字 works of the current scope (this
              // like list, this favorite folder or the default favorites).
              void loadFolioShelfWorks(library.filter).then(
                (works) => openFolioShelf(works.map((work) => work.id), false, works),
                (error) =>
                  setError(error instanceof Error ? error.message : '无法展开文字书架。')
              )
            }}
            unlike={() => {
              setError('')
              if (accountId)
                setUnlikeTarget({
                  accountId,
                  ids: [...library.selection.ids],
                  mode: 'batch',
                  source: tab === 'favorites' ? 'favorites' : 'likes',
                  clear: library.selection.clear
                })
            }}
            remove={() => {
              setError('')
              if (accountId) setDeleteTarget({ accountId, ids: [...library.selection.ids] })
            }}
            folderId={folderId}
            moveToFolder={
              folderId && favoriteFolders.folders.some((folder) => folder.id !== folderId)
                ? () => {
                    if (!accountId || !folderId || !library.selection.ids.size) return
                    setError('')
                    setMoveTarget({
                      accountId,
                      fromFolderId: folderId,
                      ids: [...library.selection.ids],
                      clear: library.selection.clear
                    })
                  }
                : undefined
            }
            addToFavorites={
              tab === 'library'
                ? () => {
                    if (!accountId || !library.selection.ids.size) return
                    setError('')
                    setAddFavoriteTarget({ accountId, ids: [...library.selection.ids] })
                  }
                : undefined
            }
            removeFromFolder={() => {
              if (!accountId || !folderId || !library.selection.ids.size) return
              const ids = [...library.selection.ids]
              setError('')
              void perform('从收藏夹中移除', async () => {
                const result = await call(
                  window.mylike.invoke('favoriteFolderRemoveWorks', {
                    accountId,
                    folderId,
                    workIds: ids
                  })
                )
                library.selection.clear()
                setNotice(
                  `已从“${result.folderTitle}”移出 ${result.removed} 条作品，作品在默认收藏中的收藏状态保持不变。`
                )
              })
            }}
          />
        )}
        {tab === 'cabinets' && (
          <CabinetsPage
            onOpenShelf={openFolioShelf}
            accountId={accountId}
            folders={favoriteFolders.folders}
            revision={revision}
            busy={busy}
            error={error}
            perform={perform}
            notice={setNotice}
            onError={setError}
            headerHost={cabinetHeaderHost}
            resetToken={cabinetResetToken}
            drawerImport={snapshot?.drawerImport ?? null}
            cancelDrawerImport={() =>
              accountId &&
              void perform('停止导入合集', () =>
                call(window.mylike.invoke('favoriteDrawerImportCancel', { accountId }))
              )
            }
            retryDrawerImport={(mixIds) =>
              accountId &&
              void perform('重试失败合集', () =>
                call(
                  window.mylike.invoke('favoriteDrawerImportBatch', {
                    accountId,
                    mixIds,
                    retry: true
                  })
                )
              )
            }
            dismissDrawerImport={() =>
              accountId &&
              void perform('关闭导入提示', () =>
                call(window.mylike.invoke('favoriteDrawerImportDismiss', { accountId }))
              )
            }
            resume={snapshot?.playback && !snapshot.playback.completed ? snapshot.playback : null}
            continuePlayback={resumePlayback}
            dismissPlayback={() =>
              snapshot?.playback &&
              void perform('结束上次播放', () =>
                call(
                  window.mylike.invoke('queueDismiss', {
                    accountId: snapshot.playback!.accountId,
                    queueId: snapshot.playback!.queueId,
                    revision: snapshot.playback!.revision
                  })
                )
              )
            }
            openFolder={(id) => {
              setFolderId(id)
              setTab('favorites')
            }}
            playFilter={startQueueFromFilter}
            onDownloadFilter={(filter, title) => downloadFilter(filter, title, '抽屉')}
            downloadDisabled={exportActive}
            onExportSelected={exportSelectedWorks}
            onMoveToFolder={(fromFolderId, workIds, clear, scopeFolderIds) => {
              if (!accountId || !workIds.length) return
              setError('')
              setMoveTarget({ accountId, fromFolderId, ids: workIds, scopeFolderIds, clear })
            }}
            onUnlike={(workIds, clear) => {
              if (!accountId || !workIds.length) return
              setError('')
              setUnlikeTarget({ accountId, ids: workIds, source: 'favorites', mode: 'batch', clear })
            }}
            copyAuthor={copyAuthor}
            openAuthor={openAuthor}
          />
        )}
        {tab === 'tasks' && (
          <ConnectionPanel
            operationBusy={!!operation}
            snapshot={snapshot}
            accountId={accountId}
            busy={busy}
            login={login}
            probe={probe}
            perform={perform}
            openClassification={openClassification}
            folders={favoriteFolders.folders}
            foldersLoaded={favoriteFolders.loaded}
            exportTask={exportTask}
            toggleExportPause={toggleExportPause}
            cancelExport={cancelExport}
            retryExport={retryFailedExport}
          />
        )}
        {tab === 'settings' && (
          <SettingsPanel
            snapshot={snapshot}
            diagnostics={diagnostics}
            setDiagnostics={setDiagnostics}
            perform={perform}
            preferences={preferences.value}
            updatePreferences={preferences.update}
            account={account}
            busy={!!operation}
            notice={setNotice}
            updateProgress={updateProgress}
            downloadUpdate={downloadUpdate}
            senseVoiceProgress={senseVoiceProgress}
            folioProgress={folioProgress}
            search={settingsSearch}
            setSearch={setSettingsSearch}
          />
        )}
      </main>
      <div
        ref={presentation.frame}
        className={`player-shell${playerMode ? ' is-active' : ''}${presentation.clean ? ' is-clean' : ''}`}
        inert={!playerMode}
        aria-hidden={!playerMode}
      >
        <ArticleView
          work={textSheet ? null : textWork}
          caption={textMedia?.caption ?? ''}
          textBook={textBook}
          failure={!textSheet && textFailure ? playback.view?.error : undefined}
          retry={() => playback.retry()}
          login={login}
          accountId={playback.view?.queue.accountId ?? null}
          openAuthor={openAuthor}
          copyAuthor={copyAuthor}
          openLink={openLink}
          onBack={back}
          shelf={folioShelf && !playback.view}
          shelfIds={folioShelfIds}
          shelfWorks={folioShelfWorks}
          shelfCanAdd={folioShelfCanAdd}
          onShelfBack={closeFolioShelf}
          chrome={folioChrome}
          onChromeAction={onFolioChromeAction}
          preload={preferences.value.textDisplay === 'double' && hasTextWorks}
        />
        {playback.view && (
          <Player
            key={playback.key}
            playback={playback}
            onTextChrome={!textSheet && textWork ? onTextChromeState : undefined}
            textChromeActions={!textSheet && textWork ? textChromeActions : undefined}
            sheet={
              textSheet && textWork ? (
                <ArticleSheet
                  work={textWork}
                  caption={textMedia?.caption ?? ''}
                  failure={textFailure ? playback.view?.error : undefined}
                  retry={() => playback.retry()}
                  login={login}
                  onBack={back}
                  accountId={playback.view.queue.accountId}
                  openAuthor={openAuthor}
                  copyAuthor={copyAuthor}
                  openLink={openLink}
                />
              ) : undefined
            }
            fullscreenRoot={presentation.frame}
            fullscreenActive={presentation.fullscreen}
            clean={presentation.clean}
            setClean={presentation.setClean}
            exit={back}
            preferences={preferences.value}
            updatePreferences={preferences.update}
            operationError={error}
            clearError={() => setError('')}
            login={login}
            openAuthor={openAuthor}
            copyAuthor={copyAuthor}
            openLink={openLink}
            unlikeBusy={!!operation || unliking}
            unlikeTask={snapshot?.unlike ?? null}
            reportError={setError}
            libraryRevision={snapshot?.libraryRevision ?? 0}
            unlike={(source) => {
              setError('')
              if (playback.view)
                setUnlikeTarget({
                  accountId: playback.view.queue.accountId,
                  ids: [playback.view.queue.work.id],
                  source: source ?? (playback.view.queue.source === 'favorites' ? 'favorites' : 'likes'),
                  mode: 'single'
                })
            }}
            queueOpen={queueOpen}
            setQueueOpen={setQueueOpen}
            queueJump={queueJump}
            commentsOpen={commentsOpen}
            setCommentsOpen={setCommentsOpen}
            favoriteOpen={favoriteOpen}
            setFavoriteOpen={setFavoriteOpen}
          />
        )}
        {playback.view && queueOpen && (
          <QueuePanel
            queue={playback.view.queue}
            side={preferences.value.queuePanelSide}
            jump={(index) => queueJump.current(index)}
            setMode={(mode) => void playback.setMode(mode)}
            close={() => setQueueOpen(false)}
          />
        )}
      </div>
      {adding && (
        <AccountDialog
          busy={busy}
          name={name}
          setName={setName}
          setAdding={setAdding}
          setNotice={setNotice}
          perform={perform}
        />
      )}
      {unlikeTarget && (
        <ConfirmDialog
          title={unlikeTarget.source === 'favorites' ? '取消抖音收藏' : '取消抖音点赞'}
          busy={!!operation}
          cancel={() => setUnlikeTarget(null)}
          confirmLabel={unlikeTarget.source === 'favorites' ? '确认取消抖音收藏' : '确认取消抖音点赞'}
          confirm={() =>
            void perform(
              unlikeTarget.source === 'favorites' ? '启动取消收藏任务' : '启动取消点赞任务',
              async () => {
                await call(
                  window.mylike.invoke('unlikeStart', {
                    accountId: unlikeTarget.accountId,
                    workIds: unlikeTarget.ids,
                    source: unlikeTarget.source,
                    mode: unlikeTarget.mode
                  })
                )
                unlikeTarget.clear?.() ?? library.selection.clear()
                setUnlikeTarget(null)
                if (!playback.view) setTab('tasks')
              }
            )
          }
        >
          <p>
            将以“{account?.name}”（抖音昵称：{account?.nickname || '尚未核验'}）取消 {unlikeTarget.ids.length}{' '}
            条作品的抖音{unlikeTarget.source === 'favorites' ? '收藏' : '点赞'}。
          </p>
          {unlikeTarget.source === 'favorites' && <p>取消后会从默认收藏及所有收藏夹中移除，喜欢列表保留。</p>}
          <p>
            这会修改抖音账号。每条成功后移除对应本地条目；未知结果保留条目。采集将先暂停，一次最多 1000
            条，任务详情可停止后续未发送项。
          </p>
          {error && (
            <p className="task-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
      {moveTarget && (
        <MoveToFolderDialog
          accountId={moveTarget.accountId}
          workIds={moveTarget.ids}
          folders={favoriteFolders.folders}
          currentFolderId={moveTarget.fromFolderId}
          scopeFolderIds={moveTarget.scopeFolderIds}
          workCount={moveTarget.ids.length}
          busy={!!operation}
          error={error}
          cancel={() => setMoveTarget(null)}
          confirm={(addFolderIds, removeFolderIds) =>
            perform('更新收藏夹内容', async () => {
              const result = await call(
                window.mylike.invoke('favoriteFolderUpdateWorks', {
                  accountId: moveTarget.accountId,
                  fromFolderId: moveTarget.fromFolderId,
                  addFolderIds,
                  removeFolderIds,
                  workIds: moveTarget.ids
                })
              )
              moveTarget.clear?.() ?? favoritesLibrary.selection.clear()
              setMoveTarget(null)
              const added = result.addedFolderTitles.length
                ? `加入：${result.addedFolderTitles.map((title) => `“${title}”`).join('、')}。`
                : ''
              const removed = `移出：${result.removedFolderTitles.map((title) => `“${title}”`).join('、')}。`
              const message = `已更新 ${result.updated} 条作品的收藏夹。${added}${removed}`
              setNotice(result.cloudSync ? message : `云端写回已关闭：${message}抖音云端收藏夹未改动。`)
            })
          }
        />
      )}
      {addFavoriteTarget && (
        <MoveToFolderDialog
          accountId={addFavoriteTarget.accountId}
          workIds={addFavoriteTarget.ids}
          folders={favoriteFolders.folders}
          currentFolderId=""
          addOnly
          workCount={addFavoriteTarget.ids.length}
          busy={!!operation}
          error={error}
          cancel={() => setAddFavoriteTarget(null)}
          confirm={(addFolderIds) =>
            perform('添加到收藏夹', async () => {
              const result = await call(
                window.mylike.invoke('favoriteFolderAddWorks', {
                  accountId: addFavoriteTarget.accountId,
                  addFolderIds,
                  workIds: addFavoriteTarget.ids
                })
              )
              likesLibrary.selection.clear()
              setAddFavoriteTarget(null)
              const folders = result.folderTitles.map((title) => `“${title}”`).join('、')
              const message = `所选作品已处理，新增 ${result.added} 项收藏夹关联${folders ? `：${folders}` : ''}。`
              setNotice(result.cloudSync ? message : `云端写回已关闭：${message}仅记录在本机。`)
            })
          }
        />
      )}
      {deleteTarget && (
        <ConfirmDialog
          title="删除本地条目"
          busy={!!operation}
          cancel={() => setDeleteTarget(null)}
          confirm={() =>
            void perform('删除本地条目', async () => {
              const result = await call(
                window.mylike.invoke('deleteLocal', {
                  accountId: deleteTarget.accountId,
                  workIds: deleteTarget.ids
                })
              )
              library.selection.clear()
              setDeleteTarget(null)
              setNotice(`已删除 ${result.removed} 条本地记录。`)
            })
          }
        >
          <p>
            将从“{account?.nickname || account?.name}”的本地列表移除 {deleteTarget.ids.length}{' '}
            条记录，抖音点赞保持原样。再次采集到这些作品时会重新收录。
          </p>
          {collecting && <p>采集仍在进行，条目可能再次被收录。</p>}
          {error && (
            <p className="task-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
