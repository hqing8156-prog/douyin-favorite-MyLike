import { CollectionActions } from './CollectionActions'
import { FavoritesPanel, useFavoriteFolders } from './FavoritesPanel'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, Minus, PanelLeftOpen, Square, X } from 'lucide-react'
import {
  MAX_BATCH_SIZE,
  type Diagnostics,
  type SenseVoiceDownloadProgress,
  type Snapshot,
  type UpdateDownloadProgress,
  type Work
} from '../../shared/contracts'
import { Player } from './Player'

import { call, type Tab } from './api'
import { Sidebar } from './Sidebar'
import { LibraryView } from './LibraryView'
import { LibrarySearch } from './LibrarySearch'
import { ConnectionPanel } from './ConnectionPanel'
import { SettingsPanel } from './SettingsPanel'
import { AccountDialog } from './AccountDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { useLibrary } from './useLibrary'
import { usePlayback } from './usePlayback'
import { usePlayerPresentation } from './usePlayerPresentation'
import { usePlaybackPreferences } from './usePlaybackPreferences'
import { Dashboard } from './Dashboard'
import { useOverview } from './useOverview'
import { HelpPage } from './HelpPage'
import { AiClassifyDialog, type AiClassificationSource } from './AiClassifyDialog'
import { MoveToFolderDialog } from './MoveToFolderDialog'
import { QueuePanel } from './QueuePanel'
import { UpdateProgressView } from './UpdateProgress'

export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [windowControlsAvailable, setWindowControlsAvailable] = useState(false)
  const [windowMaximized, setWindowMaximized] = useState(false)
  const [tab, setTab] = useState<Tab>('library')
  const [settingsSearch, setSettingsSearch] = useState('')
  const [folderId, setFolderId] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [operation, setOperation] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [updateProgress, setUpdateProgress] = useState<UpdateDownloadProgress | null>(null)
  const [senseVoiceProgress, setSenseVoiceProgress] = useState<SenseVoiceDownloadProgress | null>(null)
  const [classificationSource, setClassificationSource] = useState<AiClassificationSource | null>(null)
  const [adding, setAdding] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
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
  const likesLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'library',
    revision,
    setError
  )
  const favoritesLibrary = useLibrary(
    accountId,
    (!playback.view || presentation.leaving) && tab === 'favorites',
    revision,
    setError,
    { source: 'favorites', folderId }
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
        player: !!playback.view && !presentation.leaving
      })
    ).catch((error) => setError(error.message))
  }, [!!playback.view, presentation.leaving])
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
      await call(window.mylike.invoke('login', { accountId }))
      setNotice('完成登录后，抖音窗口会自动收起。')
    })
  const copyAuthor = (author: string) => {
    void call(window.mylike.invoke('copyText', { text: author }))
      .then(() => setNotice(`作者“${author}”已复制。`))
      .catch((e) => setError(`复制作者失败：${e instanceof Error ? e.message : String(e)}`))
  }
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
  const startQueue = (mode: 'sequence' | 'shuffle', work?: Work) => {
    presentation.rememberFocus()
    void perform('准备播放队列', () =>
      playback.start(
        !work && library.selection.ids.size
          ? {
              type: 'ids',
              ids: [...library.selection.ids],
              sort: library.sort,
              source: tab === 'favorites' ? 'favorites' : 'likes'
            }
          : { type: 'filter', filter: library.filter },
        mode,
        work?.id
      )
    )
  }
  const exportWorkIds = async (ids: string[]) => {
    const targetAccountId = accountId
    if (!targetAccountId) throw new Error('请先选择账号。')
    let downloaded = 0
    let fileCount = 0
    const failed: string[] = []
    for (const [index, workId] of ids.entries()) {
      setOperation(`导出所选作品（${index + 1}/${ids.length}）`)
      setNotice(`正在导出所选作品（${index + 1}/${ids.length}）…`)
      try {
        const media = await call(window.mylike.invoke('media', { accountId: targetAccountId, workId }))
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
            images: media.images
          })
        )
        downloaded++
        fileCount += result.fileNames.length
      } catch (error) {
        failed.push(`${workId}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    setNotice(`批量导出完成：成功 ${downloaded}/${ids.length} 条作品，共保存 ${fileCount} 个文件或文件夹。`)
    if (failed.length)
      setError(
        `${failed.length} 条下载失败：${failed.slice(0, 3).join('；')}${failed.length > 3 ? '……' : ''}。`
      )
  }
  const downloadSelectedWorks = () => {
    if (!accountId || !library.selection.ids.size) return
    const ids = [...library.selection.ids]
    void perform('批量导出所选作品', () => exportWorkIds(ids))
  }
  const downloadFavoriteFolder = () => {
    if (!accountId || !folderId) return
    void perform('导出所选收藏夹', async () => {
      const ids = await call(
        window.mylike.invoke('matchingIds', {
          ...favoritesLibrary.filter,
          search: '',
          mediaType: 'all',
          durationGreaterThanMs: null,
          year: null,
          month: null
        })
      )
      if (!ids.length) {
        setNotice('该收藏夹中没有可导出的作品。')
        return
      }
      if (ids.length > MAX_BATCH_SIZE)
        throw new Error(`收藏夹有 ${ids.length} 条作品，单次最多导出 ${MAX_BATCH_SIZE} 条。`)
      await exportWorkIds(ids)
    })
  }
  const startFromDashboard = (work?: Work) => {
    presentation.rememberFocus()
    void perform('准备播放队列', () =>
      playback.start(
        {
          type: 'filter',
          filter: { search: '', mediaType: 'all', year: null, month: null, sort: 'published', source: 'all' }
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
  const playerMode = !!playback.view && !presentation.leaving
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
          setTab={setTab}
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
        className={`main-area${playback.view && !presentation.leaving ? ' is-obscured' : ''}`}
        inert={!!playback.view}
        aria-hidden={!!playback.view}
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
          <h1>
            {
              {
                dashboard: '仪表盘',
                library: '喜欢的内容',
                favorites: '收藏的内容',
                tasks: '连接与任务',
                settings: '应用设置',
                faq: '常见问题',
                guide: '使用教程'
              }[tab]
            }
          </h1>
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
        {snapshot?.update?.available && snapshot.update.latest && (
          <div className="notice update" role="status">
            {updateProgress ? (
              <UpdateProgressView progress={updateProgress} onRetry={downloadUpdate} />
            ) : (
              <>
                <span>
                  发现新版本 v{snapshot.update.latest}（当前 v{snapshot.update.current}）
                </span>
                {snapshot.update.assetUrl ? (
                  <button onClick={downloadUpdate}>下载并更新</button>
                ) : (
                  <span>该版本未提供对应安装包</span>
                )}
              </>
            )}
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
            downloadFolder={downloadFavoriteFolder}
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
            copyAuthor={copyAuthor}
            openAuthor={openAuthor}
            unlike={() => {
              setError('')
              if (accountId)
                setUnlikeTarget({
                  accountId,
                  ids: [...library.selection.ids],
                  mode: 'batch',
                  source: tab === 'favorites' ? 'favorites' : 'likes'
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
                      ids: [...library.selection.ids]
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
            search={settingsSearch}
            setSearch={setSettingsSearch}
          />
        )}
      </main>
      <div
        ref={presentation.frame}
        className={`player-shell${playback.view && !presentation.leaving ? ' is-active' : ''}${presentation.clean ? ' is-clean' : ''}`}
        inert={!playback.view || presentation.leaving}
        aria-hidden={!playback.view || presentation.leaving}
      >
        {playback.view && (
          <Player
            key={playback.key}
            playback={playback}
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
                library.selection.clear()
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
              favoritesLibrary.selection.clear()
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
