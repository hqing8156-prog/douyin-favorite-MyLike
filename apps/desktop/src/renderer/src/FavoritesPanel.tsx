import { CollectionActions } from './CollectionActions'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Check,
  Cloud,
  CloudOff,
  FolderPlus,
  Pencil,
  Search,
  Sparkles,
  Square,
  SquareCheck,
  Trash2
} from 'lucide-react'
import { type FavoriteFolder, type FavoritesTask, type Snapshot } from '../../shared/contracts'
import type { RecoveryState } from '../../shared/recovery-state'
import { taskRecovery } from '../../shared/task-recovery'
import { call, type Perform } from './api'
import { Select } from './Select'
import { FavoriteFolderManagementDialog } from './FavoriteFolderManagementDialog'
import { matchesFavoriteFolderSearch } from './favorite-folder-search'
import {
  readFavoriteFolderVisits,
  recordFavoriteFolderVisit,
  sortFavoriteFoldersByVisit
} from './favorite-folder-recency'

/** A live folder listing costs one platform request per page and may rewrite the cache. */
const LIVE_FOLDER_CHECK_INTERVAL_MS = 120_000

export function FavoriteIssues({ task }: { task: FavoritesTask | null }) {
  return task?.issues?.length ? (
    <details className="favorite-sync-issues">
      <summary>未完成的收藏夹（{task.issues.length}）</summary>
      <ul>
        {task.issues.map((issue) => (
          <li key={issue.folderId}>
            <strong>{issue.title}</strong>
            <small>
              {taskRecovery(issue.errorCode)?.message ?? '暂时未能同步这个收藏夹，可以稍后重试。'}
            </small>
            <details className="runtime-details">
              <summary>诊断详情</summary>
              <small>{'ID ' + issue.folderId + ' · ' + issue.reason}</small>
            </details>
          </li>
        ))}
      </ul>
    </details>
  ) : null
}
export function useFavoriteFolders(
  accountId: string | null,
  revision: number,
  onError: (message: string) => void
) {
  const [result, setResult] = useState<{
    accountId: string
    folders: FavoriteFolder[]
  } | null>(null)
  const checkedAt = useRef(new Map<string, number>())
  const checking = useRef(new Set<string>())
  useEffect(() => {
    if (!accountId) return
    let current = true
    void call(window.mylike.invoke('favoriteFolders', { accountId })).then(
      (folders) => {
        if (current) setResult({ accountId, folders })
      },
      (error) => {
        if (current) {
          setResult({ accountId, folders: [] })
          onError(error instanceof Error ? error.message : '读取收藏夹失败。')
        }
      }
    )
    return () => {
      current = false
    }
  }, [accountId, revision, onError])
  const apply = useCallback((id: string, folders: FavoriteFolder[]) => {
    setResult({ accountId: id, folders })
    checkedAt.current.set(id, Date.now())
  }, [])
  const refresh = useCallback(async () => {
    if (!accountId) return []
    const { folders } = await call(window.mylike.invoke('favoriteFoldersReconcile', { accountId }))
    apply(accountId, folders)
    return folders
  }, [accountId, apply])
  /**
   * Visiting the favorites page reconciles the local folder cache with the
   * cloud listing: cloud-deleted folders lose their link (or disappear when
   * empty). Failures stay silent and keep the cached list.
   */
  const reconcile = useCallback(async () => {
    if (!accountId) return
    if (checking.current.has(accountId)) return
    if (Date.now() - (checkedAt.current.get(accountId) ?? 0) < LIVE_FOLDER_CHECK_INTERVAL_MS) return
    checking.current.add(accountId)
    try {
      await refresh()
    } catch {
      // Keep the cached list and retry after the throttle window.
    } finally {
      checking.current.delete(accountId)
    }
  }, [accountId, refresh])
  return result?.accountId === accountId
    ? { folders: result.folders, loaded: true, refresh, reconcile }
    : { folders: [], loaded: false, refresh, reconcile }
}
export function FavoritesPanel({
  accountId,
  task,
  busy,
  perform,
  folders,
  openClassification,
  foldersLoaded = true,
  folderId,
  setFolderId,
  compact = false,
  snapshot,
  error,
  notice
}: {
  snapshot: Snapshot | null
  accountId: string | null
  task: FavoritesTask | null
  busy: boolean
  perform: Perform
  start: () => void
  folders?: FavoriteFolder[]
  openClassification: (source: 'likes' | 'favorites') => void
  foldersLoaded?: boolean
  folderId?: string | null
  setFolderId?: (id: string | null) => void
  compact?: boolean
  updateTask?: FavoritesTask | null
  recovery?: readonly RecoveryState[]
  login?: () => void
  accessChecks?: readonly { accountId: string; operation: string; at: number }[]
  error: string
  notice?: (message: string) => void
}) {
  const latest = snapshot?.favoritesUpdate
  const progress =
    latest && (latest.status === 'running' || latest.updatedAt > (task?.updatedAt ?? 0)) ? latest : task
  const [manageFolder, setManageFolder] = useState<{
    folder: FavoriteFolder
    action: 'edit' | 'delete'
  } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createPrivate, setCreatePrivate] = useState(true)
  const [manageMode, setManageMode] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus()
  }, [searchOpen])
  const closeSearch = () => {
    setSearchOpen(false)
    setSearchQuery('')
  }
  const createLocalFolder = async (event: FormEvent) => {
    event.preventDefault()
    const title = createName.trim()
    if (!title || !accountId) return
    const succeeded = await perform('新建本地收藏夹', async () => {
      await call(
        window.mylike.invoke('favoriteFolderCreateLocal', { accountId, title, private: createPrivate })
      )
    })
    if (!succeeded) return
    notice?.('本地收藏夹已创建。')
    setCreateName('')
    setCreatePrivate(true)
    setCreateOpen(false)
  }
  const [folderVisits, setFolderVisits] = useState<Record<string, number>>({})
  useEffect(() => {
    if (!accountId) {
      setFolderVisits({})
      return
    }
    try {
      setFolderVisits(readFavoriteFolderVisits(accountId))
    } catch (error) {
      setFolderVisits({})
      notice?.(`读取收藏夹访问记录失败：${error instanceof Error ? error.message : '本地存储不可用。'}`)
    }
  }, [accountId, notice])
  const sortedFolders = useMemo(
    () => sortFavoriteFoldersByVisit(folders ?? [], folderVisits),
    [folders, folderVisits]
  )
  const visibleFolders = useMemo(() => {
    const scoped = manageMode ? sortedFolders.filter((folder) => folder.localOnly) : sortedFolders
    const query = searchQuery.trim().toLocaleLowerCase()
    if (!searchOpen || !query) return scoped
    return scoped.filter((folder) => matchesFavoriteFolderSearch(folder.title, searchQuery))
  }, [sortedFolders, manageMode, searchOpen, searchQuery])
  const selectedFolder = folders?.find((folder) => folder.id === folderId)
  // 没有仅本机的收藏夹（已写回云端的不算）时，不能进入勾选/管理模式。
  const hasLocalFolders = useMemo(
    () => (folders ?? []).some((folder) => folder.localOnly),
    [folders]
  )
  useEffect(() => {
    if (!hasLocalFolders) setManageMode(false)
  }, [hasLocalFolders])
  return (
    <section className={compact ? 'favorites-toolbar' : 'panel'} aria-label="收藏同步">
      {!compact && <h2>收藏与收藏夹</h2>}
      {setFolderId && (
        <>
          <Select
            label="收藏夹筛选"
            value={folderId ?? ''}
            popupMinWidth={300}
            afterFirstOption={
              createOpen && accountId ? (
                <form
                  className="select-create-form"
                  data-select-input
                  onSubmit={(event) => void createLocalFolder(event)}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => event.stopPropagation()}
                >
                  <input
                    aria-label="新本地收藏夹名称"
                    placeholder="收藏夹名称"
                    maxLength={30}
                    value={createName}
                    disabled={busy}
                    onChange={(event) => setCreateName(event.target.value)}
                  />
                  <label className="select-create-private">
                    <input
                      type="checkbox"
                      checked={createPrivate}
                      disabled={busy}
                      onChange={(event) => setCreatePrivate(event.target.checked)}
                    />
                    设为私密
                  </label>
                  <div className="select-create-actions">
                    <button type="button" disabled={busy} onClick={() => setCreateOpen(false)}>
                      取消
                    </button>
                    <button type="submit" disabled={busy || !createName.trim()}>
                      创建本地收藏夹
                    </button>
                  </div>
                </form>
              ) : undefined
            }
            onChange={(value) => setFolderId(value || null)}
            onReselect={() => closeSearch()}
            onSelect={(value) => {
              closeSearch()
              if (!value || !accountId) return
              try {
                setFolderVisits(
                  recordFavoriteFolderVisit(
                    accountId,
                    value,
                    sortedFolders.find((folder) => folder.id === value)?.coverUrl
                  )
                )
              } catch (error) {
                notice?.(
                  `保存收藏夹访问记录失败：${error instanceof Error ? error.message : '本地存储不可用。'}`
                )
              }
            }}
            optionActions={(option) => {
              if (!option.value) {
                return (
                  <>
                    {!searchOpen && (
                      <button
                        type="button"
                        data-keep-open
                        aria-label="搜索收藏夹"
                        title="搜索收藏夹"
                        disabled={!accountId || busy || !foldersLoaded}
                        onClick={() => {
                          setCreateOpen(false)
                          setSearchOpen(true)
                        }}
                      >
                        <Search size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      data-keep-open
                      aria-label="添加本地收藏夹"
                      title="添加本地收藏夹"
                      disabled={!accountId || busy || !foldersLoaded}
                      onClick={() => {
                        closeSearch()
                        setCreateName('')
                        setCreatePrivate(true)
                        setCreateOpen((open) => !open)
                      }}
                    >
                      <FolderPlus size={14} />
                    </button>
                    <button
                      type="button"
                      data-keep-open
                      className={manageMode ? 'is-active' : undefined}
                      aria-label="管理收藏夹"
                      aria-pressed={manageMode}
                      title={
                        hasLocalFolders
                          ? '管理收藏夹：显示编辑/删除按钮'
                          : '没有本地收藏夹'
                      }
                      disabled={!accountId || busy || !foldersLoaded || !hasLocalFolders}
                      onClick={() => {
                        closeSearch()
                        setCreateOpen(false)
                        setManageMode((mode) => !mode)
                      }}
                    >
                      {manageMode && hasLocalFolders ? <SquareCheck size={14} /> : <Square size={14} />}
                    </button>
                  </>
                )
              }
              const folder = sortedFolders.find((entry) => entry.id === option.value)
              return folder ? (
                <>
                  <button
                    type="button"
                    aria-label={`编辑 ${folder.title}`}
                    title="编辑收藏夹"
                    disabled={busy || !foldersLoaded}
                    onClick={() => setManageFolder({ folder, action: 'edit' })}
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    type="button"
                    className="danger-button"
                    aria-label={`删除 ${folder.title}`}
                    title="删除收藏夹"
                    disabled={busy || !foldersLoaded}
                    onClick={() => setManageFolder({ folder, action: 'delete' })}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              ) : null
            }}
            options={[
              {
                value: '',
                label: '全部收藏',
                hideCheck: true,
                displayLabel: searchOpen ? (
                  <span className="select-search" data-select-input>
                    <Search size={14} />
                    <input
                      ref={searchInput}
                      aria-label="搜索收藏夹"
                      placeholder="搜索收藏夹…"
                      value={searchQuery}
                      onChange={(event) => setSearchQuery(event.target.value)}
                      onClick={(event) => event.stopPropagation()}
                      onPointerDown={(event) => event.stopPropagation()}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.stopPropagation()
                          closeSearch()
                        } else if (event.key === 'Enter') {
                          event.preventDefault()
                        }
                      }}
                    />
                  </span>
                ) : (
                  <span className="select-folder-all">
                    <span>全部收藏</span>
                    {!folderId && <Check size={14} />}
                  </span>
                )
              },
              ...visibleFolders.map((folder) => ({
                value: folder.id,
                label: folder.title + ' · ' + folder.localCount,
                displayLabel: (
                  <>
                    <span className="select-option-folder-title">{folder.title}</span>
                    <span
                      className="select-option-status"
                      role="img"
                      aria-label={folder.localOnly ? '仅本机收藏夹' : '云端收藏夹'}
                      title={folder.localOnly ? '仅本机收藏夹' : '云端收藏夹'}
                    >
                      {folder.localOnly ? <CloudOff size={14} /> : <Cloud size={14} />}
                    </span>
                    <span className="select-option-folder-count">· {folder.localCount}</span>
                  </>
                )
              }))
            ]}
          />
        </>
      )}
      {selectedFolder &&
        !selectedFolder.localOnly &&
        (selectedFolder.visibleLocalCount ?? selectedFolder.localCount) !==
          (selectedFolder.remoteReadCount ?? selectedFolder.remoteCount) && (
          <span className="favorites-progress" role="note">
            {`本地 ${selectedFolder.localCount} 条 · 云端 ${selectedFolder.remoteCount} 条`}
          </span>
        )}
      {progress && (
        <span className="favorites-progress" role="status">
          {(progress.status === 'running'
            ? '进行中'
            : progress.status === 'completed'
              ? '已完成'
              : progress.status === 'partial'
                ? '部分完成'
                : '已停止') +
            ' · 本次新增 ' +
            progress.added +
            ' 条' +
            (progress.mode === 'update'
              ? ' · 更新顶部'
              : ' · 收藏夹 ' +
                progress.foldersDone +
                '/' +
                progress.foldersTotal +
                (progress.status === 'running' && progress.folderTitle ? ' · ' + progress.folderTitle : ''))}
        </span>
      )}
      <div className="panel-actions">
        <CollectionActions
          snapshot={snapshot}
          accountId={accountId}
          source="favorites"
          busy={busy}
          perform={perform}
          syncFolders
          syncToCloud={snapshot?.appPreferences.syncFavoritesToCloud ?? false}
          pendingWrites={snapshot?.favoriteWritePending ?? 0}
          notice={notice}
          folders={folders}
          folderId={folderId ?? null}
          foldersLoaded={foldersLoaded}
          showCollectionControls={false}
        />
        <button
          disabled={!accountId || busy || !foldersLoaded}
          onClick={() => openClassification('favorites')}
          title={foldersLoaded ? '先核实抖音收藏夹，再选择分类目标' : '正在读取收藏夹'}
        >
          <Sparkles size={14} />
          AI 自动分类
        </button>
      </div>
      <FavoriteIssues task={task} />
      {manageFolder && accountId && (
        <FavoriteFolderManagementDialog
          key={`${manageFolder.folder.id}:${manageFolder.action}`}
          accountId={accountId}
          folder={manageFolder.folder}
          initialAction={manageFolder.action}
          busy={busy}
          error={error}
          perform={perform}
          close={() => setManageFolder(null)}
          notice={(message) => notice?.(message)}
        />
      )}
    </section>
  )
}
