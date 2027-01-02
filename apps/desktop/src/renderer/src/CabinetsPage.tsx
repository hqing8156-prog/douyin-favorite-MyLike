import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Archive,
  CheckSquare,
  Cloud,
  CloudOff,
  Download,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  ImageIcon,
  Link2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Shuffle,
  Trash2,
  X
} from 'lucide-react'
import {
  isLocalWorkId,
  MAX_BATCH_SIZE,
  type DrawerImportProgress,
  type FavoriteDrawer,
  type FavoriteFolder,
  type FavoriteMixSummary,
  type Filter,
  type QueueMode,
  type QueueState,
  type Work
} from '../../shared/contracts'
import { call, type Perform } from './api'
import { loadFolioShelfWorks, type FolioShelfWork } from './folio-shelf'
import { AuthorName } from './AuthorName'
import { ConfirmDialog } from './ConfirmDialog'
import { CoverImage } from './CoverImage'
import { TextBookCover } from './TextBookCover'
import { FavoriteFolderRow, FavoriteFolderSearchField } from './FavoriteFolderPicker'
import { matchesFavoriteFolderSearch } from './favorite-folder-search'
import { LibrarySearch } from './LibrarySearch'
import { LibrarySortSelect } from './LibraryView'
import { Select } from './Select'
import { useLibrary } from './useLibrary'
import { VideoDurationFilter } from './VideoDurationFilter'
import './cabinets.css'

type OpenAuthor = (
  authorId: string | null,
  author: string,
  workId: string,
  accountId: string | null,
  authorUrl?: string | null
) => void
type WorkPlayback = (filter: Filter, mode: QueueMode, work?: Work) => void

/** Address-bar text may omit the scheme; Douyin host paths still count as a link. */
const looksLikeDouyinLink = (value: string): boolean =>
  /(?:https?:\/\/|(?:www\.|v\.)?(?:douyin\.com|iesdouyin\.com)\/)/i.test(value)
/**
 * Local media is served by the app protocol: `mylike://local/…` under Electron,
 * `http://mylike.localhost/local/…` under the Rust (Tauri) shell, because
 * WebView2 can only load custom protocols through that origin.
 */
const localMediaOrigin = (): string =>
  typeof window !== 'undefined' && window.location.protocol === 'mylike:'
    ? 'mylike://'
    : 'http://mylike.localhost/'
/** 收藏 → 合集页：输入框留空（只显示灰色提示）时按 Enter 也按此链接搜索收藏的合集。 */
const FAVORITE_MIXES_PAGE_URL =
  'https://www.douyin.com/user/self?showSubTab=compilation&showTab=favorite_collection'

function drawerImportText(progress: DrawerImportProgress): string {
  const updating = progress.mode === 'update'
  const batch = progress.batch
  if (batch) {
    switch (progress.phase) {
      case 'resolving':
        return batch.total > 1 ? `正在准备导入 ${batch.total} 个合集…` : '正在解析合集链接…'
      case 'importing':
        return progress.page > 0
          ? `正在后台导入第 ${batch.index}/${batch.total} 个合集${progress.title ? `“${progress.title}”` : ''}：第 ${progress.page} 页，已导入 ${batch.added} 条…`
          : `正在后台导入第 ${batch.index}/${batch.total} 个合集${progress.title ? `“${progress.title}”` : ''}…`
      case 'completed':
      case 'cancelled':
      case 'failed':
        return progress.message ?? '合集导入已结束。'
    }
  }
  switch (progress.phase) {
    case 'resolving':
      return updating ? '正在准备更新合集…' : '正在解析合集链接…'
    case 'importing':
      return updating
        ? `正在后台更新${progress.title ? `合集“${progress.title}”` : '合集'}：第 ${progress.page} 页，已新增 ${progress.imported} 条…`
        : `正在后台导入${progress.title ? `合集“${progress.title}”` : '合集'}：第 ${progress.page} 页，已导入 ${progress.imported} 条…`
    case 'completed':
    case 'cancelled':
    case 'failed':
      return (
        progress.message ??
        (progress.phase === 'completed'
          ? updating
            ? '合集更新完成。'
            : '合集导入完成。'
          : updating
            ? '合集更新已结束。'
            : '合集导入已结束。')
      )
  }
}

export function CabinetsPage({
  accountId,
  folders,
  revision,
  busy,
  error,
  perform,
  notice,
  onError,
  openFolder,
  playFilter,
  onDownloadFilter,
  downloadDisabled,
  onExportSelected,
  onMoveToFolder,
  onUnlike,
  headerHost,
  resetToken,
  resume,
  continuePlayback,
  dismissPlayback,
  copyAuthor,
  openAuthor,
  drawerImport,
  cancelDrawerImport,
  retryDrawerImport,
  dismissDrawerImport,
  onOpenShelf
}: {
  accountId: string | null
  folders: FavoriteFolder[]
  revision: number
  busy: boolean
  error: string
  perform: Perform
  notice: (message: string) => void
  onError: (message: string) => void
  openFolder: (folderId: string) => void
  playFilter: WorkPlayback
  onDownloadFilter?: (filter: Filter, title: string) => void
  downloadDisabled?: boolean
  onExportSelected?: (ids: string[]) => void
  onMoveToFolder?: (
    fromFolderId: string,
    workIds: string[],
    clear: () => void,
    scopeFolderIds?: string[]
  ) => void
  onUnlike?: (workIds: string[], clear: () => void) => void
  headerHost?: HTMLElement | null
  resetToken?: number
  resume?: QueueState | null
  continuePlayback?: () => void
  dismissPlayback?: () => void
  copyAuthor: (author: string) => void
  openAuthor: OpenAuthor
  /** Running or recently finished background collection import for this account. */
  drawerImport?: DrawerImportProgress | null
  cancelDrawerImport?: () => void
  /** Retry only the collections that failed in the last batch import. */
  retryDrawerImport?: (mixIds: string[]) => void
  /** Dismiss a finished batch import notice that is waiting for the user. */
  dismissDrawerImport?: () => void
  /** Pressing the selected “文字” filter again opens Folio's 3D shelf, standing only this drawer's works. */
  onOpenShelf?: (workIds?: string[], canAdd?: boolean, works?: FolioShelfWork[]) => void
}) {
  const [drawers, setDrawers] = useState<FavoriteDrawer[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [retryToken, setRetryToken] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [managing, setManaging] = useState(false)
  const [editing, setEditing] = useState(false)
  const [renaming, setRenaming] = useState<FavoriteDrawer | null>(null)
  const [deleting, setDeleting] = useState<FavoriteDrawer | null>(null)

  useEffect(() => {
    setSelectedId(null)
    setCreating(false)
    setManaging(false)
    setEditing(false)
    setRenaming(null)
    setDeleting(null)
  }, [resetToken])
  useEffect(() => {
    setDrawers([])
    setLoaded(false)
    setLoadError('')
    setSelectedId(null)
    setCreating(false)
    setManaging(false)
    setEditing(false)
    setRenaming(null)
    setDeleting(null)
  }, [accountId])

  useEffect(() => {
    if (!accountId) return
    let current = true
    void call(window.mylike.invoke('favoriteDrawers', { accountId })).then(
      (next) => {
        if (!current) return
        setDrawers(next)
        setLoadError('')
        setLoaded(true)
      },
      (reason) => {
        if (!current) return
        setLoadError(reason instanceof Error ? reason.message : '读取收藏柜失败。')
        setLoaded(true)
      }
    )
    return () => {
      current = false
    }
  }, [accountId, revision, retryToken])

  const selected = drawers.find((drawer) => drawer.id === selectedId) ?? null
  useEffect(() => {
    if (selectedId && loaded && !selected) {
      setSelectedId(null)
      setManaging(false)
    }
  }, [selectedId, loaded, selected])
  useEffect(() => {
    if (!loaded) return
    setRenaming((current) =>
      current && !drawers.some((drawer) => drawer.id === current.id) ? null : current
    )
    setDeleting((current) =>
      current && !drawers.some((drawer) => drawer.id === current.id) ? null : current
    )
  }, [drawers, loaded])

  const deleteDrawer = async (drawer: FavoriteDrawer) => {
    if (!accountId || busy) return
    const succeeded = await perform('删除抽屉', async () => {
      await call(window.mylike.invoke('favoriteDrawerDelete', { accountId, drawerId: drawer.id }))
    })
    if (!succeeded) return
    setDeleting(null)
    if (selectedId === drawer.id) setSelectedId(null)
    notice(
      drawer.localMedia
        ? `已移除本地视频夹“${drawer.title}”；磁盘上的原始文件保留。`
        : drawer.container && drawer.ownCount > 0
          ? `已删除抽屉“${drawer.title}”；其中导入的作品已从数据库删除。`
          : `已删除抽屉“${drawer.title}”；收藏夹和作品仍保留。`
    )
  }
  const updateCollection = async (drawer: FavoriteDrawer) => {
    if (!accountId || busy) return
    if (drawerImport && (drawerImport.phase === 'resolving' || drawerImport.phase === 'importing')) {
      notice('已有合集正在导入或更新，请等待完成或先停止它。')
      return
    }
    const started = await perform('更新合集', () =>
      call(window.mylike.invoke('favoriteDrawerUpdateCollection', { accountId, drawerId: drawer.id }))
    )
    if (started) notice(`正在后台更新合集“${drawer.title}”，完成后会提示新增作品数量。`)
  }
  const updateLocalFolder = async (drawer: FavoriteDrawer) => {
    if (!accountId || busy) return
    const started = await perform('更新本地文件夹', () =>
      call(window.mylike.invoke('favoriteDrawerUpdateLocal', { accountId, drawerId: drawer.id }))
    )
    if (started) notice(`正在后台重新扫描本地视频夹“${drawer.title}”，完成后作品列表会自动刷新。`)
  }

  if (!accountId)
    return (
      <div className="cabinets-page">
        {headerHost && createPortal(<h1>收藏柜</h1>, headerHost)}
        <div className="empty-state">
          <Archive className="empty-icon" size={32} strokeWidth={1.5} />
          <h2>添加账号后使用收藏柜</h2>
          <p>收藏柜用来把相关的收藏夹整理进同一个抽屉里。</p>
        </div>
      </div>
    )

  return (
    <div className="cabinets-page">
      {!selected && headerHost && createPortal(<h1>收藏柜</h1>, headerHost)}
      {drawerImport && (
        <div className={`drawer-import-status phase-${drawerImport.phase}`} role="status" aria-live="polite">
          <div className="drawer-import-status-body">
            <span>{drawerImportText(drawerImport)}</span>
            {!['resolving', 'importing'].includes(drawerImport.phase) && !!drawerImport.failures?.length && (
              <ul className="drawer-import-failures">
                {drawerImport.failures.map((failure) => (
                  <li key={failure.mixId}>
                    <strong>{failure.title}</strong>：{failure.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {drawerImport.phase === 'resolving' || drawerImport.phase === 'importing' ? (
            cancelDrawerImport && (
              <button type="button" onClick={cancelDrawerImport}>
                {drawerImport.mode === 'update' ? '停止更新' : '停止导入'}
              </button>
            )
          ) : (
            <div className="drawer-import-status-actions">
              {!!drawerImport.failures?.length && retryDrawerImport && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => retryDrawerImport(drawerImport.failures!.map((failure) => failure.mixId))}
                >
                  重试失败项（{drawerImport.failures.length}）
                </button>
              )}
              {dismissDrawerImport && (
                <button type="button" disabled={busy} onClick={dismissDrawerImport}>
                  {drawerImport.failures?.length ? '中止' : '关闭'}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {selected ? (
        <DrawerDetail
          key={selected.id}
          accountId={accountId}
          drawer={selected}
          folders={folders}
          revision={revision}
          onManage={() => setManaging(true)}
          onOpenFolder={openFolder}
          playFilter={playFilter}
          onDownloadFilter={onDownloadFilter}
          downloadDisabled={downloadDisabled}
          onExportSelected={onExportSelected}
          onMoveToFolder={onMoveToFolder}
          onUnlike={onUnlike}
          perform={perform}
          notice={notice}
          headerHost={headerHost}
          busy={busy}
          resume={resume}
          continuePlayback={continuePlayback}
          dismissPlayback={dismissPlayback}
          copyAuthor={copyAuthor}
          openAuthor={openAuthor}
          onOpenShelf={onOpenShelf}
          onError={onError}
          drawerImport={drawerImport}
          onUpdateCollection={updateCollection}
          onUpdateLocal={updateLocalFolder}
        />
      ) : (
        <>
          <div className="cabinets-toolbar">
            <span className="cabinets-summary">
              {loaded && !loadError
                ? editing
                  ? '点击卡片修改抽屉名称，点右上角 × 删除抽屉'
                  : `共 ${drawers.length} 个抽屉`
                : '正在读取收藏柜…'}
            </span>
            <div className="cabinets-toolbar-actions">
              {drawers.length > 0 && (
                <button
                  type="button"
                  aria-pressed={editing}
                  disabled={busy}
                  onClick={() => setEditing((current) => !current)}
                >
                  {editing ? <CheckSquare size={15} /> : <Pencil size={15} />}
                  {editing ? '完成' : '编辑'}
                </button>
              )}
              <button type="button" className="primary" disabled={busy} onClick={() => setCreating(true)}>
                <Plus size={15} />
                新建抽屉
              </button>
            </div>
          </div>
          {loadError && !drawers.length ? (
            <div className="empty-state">
              <h2>收藏柜读取失败</h2>
              <p>{loadError}</p>
              <button onClick={() => setRetryToken((n) => n + 1)}>重新读取</button>
            </div>
          ) : (
            <div className="cabinets-scroll">
              {!loaded && !drawers.length ? (
                <div className="empty-state">
                  <h2>正在读取…</h2>
                </div>
              ) : !drawers.length ? (
                <div className="empty-state">
                  <Archive className="empty-icon" size={32} strokeWidth={1.5} />
                  <h2>还没有抽屉</h2>
                  <p>
                    {
                      '点击右上角“新建抽屉”，把相关的收藏夹收在一起。\n可以从已有收藏夹选择，也可以新建纯本地容器，或导入抖音合集链接。'
                    }
                  </p>
                </div>
              ) : (
                <div className="drawer-grid">
                  {drawers.map((drawer) => (
                    <div key={drawer.id} className="drawer-card-wrap">
                      <button
                        type="button"
                        className="drawer-card"
                        aria-label={editing ? `编辑抽屉 ${drawer.title}` : `打开抽屉 ${drawer.title}`}
                        title={drawer.title}
                        onClick={() => {
                          if (editing) setRenaming(drawer)
                          else setSelectedId(drawer.id)
                        }}
                      >
                        <span className="drawer-cover">
                          <CoverImage
                            url={drawer.coverUrl}
                            size={36}
                            fallback={
                              drawer.textCover ? (
                                <TextBookCover
                                  title={drawer.textCover.title}
                                  author={drawer.textCover.author}
                                />
                              ) : (
                                <Archive size={40} strokeWidth={1.25} />
                              )
                            }
                          />
                        </span>
                        <h3>{drawer.title}</h3>
                        <p>
                          {drawer.folderCount} 个收藏夹 · 共 {drawer.totalCount} 条
                        </p>
                      </button>
                      {editing && (
                        <button
                          type="button"
                          className="drawer-card-remove"
                          aria-label={`删除抽屉 ${drawer.title}`}
                          title="删除抽屉"
                          disabled={busy}
                          onClick={() => setDeleting(drawer)}
                        >
                          <X size={14} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      )}
      {creating && (
        <DrawerCreateDialog
          accountId={accountId}
          folders={folders}
          drawers={drawers}
          drawerImport={drawerImport}
          busy={busy}
          error={error}
          perform={perform}
          close={() => setCreating(false)}
          notice={notice}
        />
      )}
      {managing && selected && (
        <DrawerManageDialog
          accountId={accountId}
          drawer={selected}
          folders={folders}
          drawers={drawers}
          busy={busy}
          error={error}
          perform={perform}
          notice={notice}
          close={() => setManaging(false)}
        />
      )}
      {renaming && (
        <DrawerRenameDialog
          key={renaming.id}
          accountId={accountId}
          drawer={renaming}
          busy={busy}
          error={error}
          perform={perform}
          notice={notice}
          close={() => setRenaming(null)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="删除抽屉"
          busy={busy}
          confirmLabel="确认删除抽屉"
          cancel={() => setDeleting(null)}
          confirm={() => void deleteDrawer(deleting)}
        >
          <p>
            {deleting.localMedia ? (
              <>
                将从收藏柜移除本地视频夹“{deleting.title}”及其中记录的 {deleting.totalCount} 条本地内容。
                <strong>不会删除磁盘上的原始文件。</strong>
              </>
            ) : deleting.container && deleting.ownCount > 0 ? (
              <>
                将删除抽屉“{deleting.title}”及其中导入的 {deleting.ownCount}{' '}
                条作品，并从数据库彻底删除这些作品。
                <strong>即使这些作品同时出现在喜欢列表或其他收藏夹中，也会一并删除。</strong>
                {deleting.children.length > 0 &&
                  `子收藏夹（${deleting.children.length} 个）只解除归组，作品保留。`}
              </>
            ) : (
              <>
                将从收藏柜移除抽屉“{deleting.title}”及其 {deleting.children.length} 个子收藏夹的归组关系。
                <strong>不会删除收藏夹和其中的作品。</strong>
                如果这个抽屉是本地新建的空容器，会一并移除该空容器。
              </>
            )}
          </p>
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

function DrawerRenameDialog({
  accountId,
  drawer,
  busy,
  error,
  perform,
  notice,
  close
}: {
  accountId: string
  drawer: FavoriteDrawer
  busy: boolean
  error: string
  perform: Perform
  notice: (message: string) => void
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [title, setTitle] = useState(drawer.title)
  useEffect(() => {
    const node = dialog.current
    if (node && !node.open) node.showModal()
    return () => {
      if (node?.open) node.close()
    }
  }, [])
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const value = title.trim()
    if (!value || busy) return
    const succeeded = await perform('修改抽屉名称', async () => {
      await call(
        window.mylike.invoke('favoriteDrawerRename', {
          accountId,
          drawerId: drawer.id,
          title: value
        })
      )
    })
    if (!succeeded) return
    notice(`抽屉已改名为“${value}”。`)
    close()
  }
  return (
    <dialog
      ref={dialog}
      className="favorite-dialog local-folders-dialog drawer-dialog"
      aria-labelledby="drawer-rename-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) close()
      }}
      onClick={(event) => {
        // 原生 modal 的背景点击以 dialog 自身为 target，这里确认指针确实在弹窗框外。
        const element = dialog.current
        if (!element || busy || event.target !== event.currentTarget) return
        const rect = element.getBoundingClientRect()
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          close()
      }}
    >
      <header className="favorite-dialog-heading">
        <h2 id="drawer-rename-title">编辑抽屉</h2>
        <button
          type="button"
          className="favorite-close"
          aria-label="关闭编辑抽屉"
          disabled={busy}
          onClick={close}
        >
          <X size={18} />
        </button>
      </header>
      <form className="favorite-create-form drawer-form" onSubmit={(event) => void submit(event)}>
        <label className="drawer-field-label" htmlFor="drawer-rename-input">
          抽屉名称
        </label>
        <input
          id="drawer-rename-input"
          aria-label="抽屉名称"
          maxLength={30}
          value={title}
          disabled={busy}
          autoFocus
          onChange={(event) => setTitle(event.target.value)}
        />
        {error && (
          <p className="favorite-error" role="alert">
            {error}
          </p>
        )}
        <div className="local-folder-form-actions drawer-form-actions">
          <button type="button" disabled={busy} onClick={close}>
            取消
          </button>
          <button type="submit" disabled={busy || !title.trim() || title.trim() === drawer.title}>
            {busy ? '正在保存…' : '保存'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

type DrawerView = 'own' | 'merged' | 'intersect' | 'union'

function DrawerDetail({
  accountId,
  drawer,
  folders,
  revision,
  onManage,
  onOpenFolder,
  playFilter,
  onDownloadFilter,
  downloadDisabled,
  onExportSelected,
  onMoveToFolder,
  onUnlike,
  perform,
  notice,
  headerHost,
  busy,
  resume,
  continuePlayback,
  dismissPlayback,
  copyAuthor,
  openAuthor,
  onError,
  drawerImport,
  onUpdateCollection,
  onUpdateLocal,
  onOpenShelf
}: {
  accountId: string
  drawer: FavoriteDrawer
  folders: FavoriteFolder[]
  revision: number
  onManage: () => void
  onOpenFolder: (folderId: string) => void
  playFilter: WorkPlayback
  onDownloadFilter?: (filter: Filter, title: string) => void
  downloadDisabled?: boolean
  onExportSelected?: (ids: string[]) => void
  onMoveToFolder?: (
    fromFolderId: string,
    workIds: string[],
    clear: () => void,
    scopeFolderIds?: string[]
  ) => void
  onUnlike?: (workIds: string[], clear: () => void) => void
  perform: Perform
  notice: (message: string) => void
  headerHost?: HTMLElement | null
  busy: boolean
  resume?: QueueState | null
  continuePlayback?: () => void
  dismissPlayback?: () => void
  copyAuthor: (author: string) => void
  openAuthor: OpenAuthor
  onError: (message: string) => void
  drawerImport?: DrawerImportProgress | null
  onUpdateCollection: (drawer: FavoriteDrawer) => void | Promise<void>
  onUpdateLocal: (drawer: FavoriteDrawer) => void | Promise<void>
  onOpenShelf?: (workIds?: string[], canAdd?: boolean, works?: FolioShelfWork[]) => void
}) {
  const [view, setView] = useState<DrawerView>('own')
  const [picked, setPicked] = useState<string[]>([])
  // Local-media drawers open their subfolders inside the drawer instead of the favorites page.
  const [openedChild, setOpenedChild] = useState<string | null>(null)
  const opened = openedChild ? (drawer.children.find((child) => child.id === openedChild) ?? null) : null
  const [foldersCollapsed, setFoldersCollapsed] = useState(false)
  const [search, setSearch] = useState('')
  const [childSearch, setChildSearch] = useState('')
  const childKey = drawer.children.map((child) => child.id).join('\u0000')
  const childIds = useMemo(() => (childKey ? childKey.split('\u0000') : []), [childKey])
  const ownFolder = folders.find((folder) => folder.id === drawer.id)
  const members = useMemo(() => {
    const ownLocalCount = ownFolder?.localCount ?? drawer.ownCount
    return [
      // 抽屉本体没有独有内容时不参与交集选择，避免展示 0 条的空卡片。
      ...(ownLocalCount > 0
        ? [
            {
              id: drawer.id,
              title: drawer.title,
              localCount: ownLocalCount,
              coverUrl: drawer.ownCoverUrl ?? ownFolder?.coverUrl ?? null,
              textCover: drawer.textCover ?? null,
              own: true
            }
          ]
        : []),
      ...drawer.children.map((child) => ({
        id: child.id,
        title: child.title,
        localCount: child.localCount,
        coverUrl: child.coverUrl ?? null,
        textCover: child.textCover ?? null,
        own: false
      }))
    ]
  }, [drawer, ownFolder])
  useEffect(() => {
    setPicked((ids) => {
      const next = ids.filter((id) => members.some((member) => member.id === id))
      return next.length === ids.length ? ids : next
    })
  }, [members])
  useEffect(() => {
    // 交集/并集之间切换时保留已选收藏夹，离开这两个视图才清空。
    if (view !== 'intersect' && view !== 'union') setPicked([])
    if (view !== 'merged' && view !== 'own') setSearch('')
  }, [view])
  useEffect(() => {
    // 没有子收藏夹时合并展示/交集/并集没有意义，回到抽屉视图。
    if (drawer.children.length === 0) setView('own')
  }, [drawer.children.length])
  useEffect(() => {
    setChildSearch('')
  }, [openedChild])
  const pickedMembers = useMemo(
    () => members.filter((member) => picked.includes(member.id)),
    [members, picked]
  )
  const origin = useMemo(() => {
    if (view === 'merged') return { source: 'favorites' as const, folderIds: [drawer.id, ...childIds] }
    if (view === 'intersect' || view === 'union')
      return {
        source: 'favorites' as const,
        folderIds: pickedMembers.map((member) => member.id),
        ...(view === 'intersect' ? { intersectFolderIds: pickedMembers.map((member) => member.id) } : {})
      }
    return {
      source: 'favorites' as const,
      folderId: drawer.id,
      excludeFolderIds: childIds,
      // 抽屉视图搜索时覆盖子收藏夹：独有内容列表本来排除它们，只搜抽屉体会搜不到。
      ...(childIds.length ? { searchIncludesExcludedFolders: true } : {})
    }
  }, [view, drawer.id, childIds, pickedMembers])
  const searchingChildren = !opened && view === 'own' && !!search.trim() && drawer.children.length > 0
  const mergedScope = view === 'merged' || searchingChildren
  // 抽屉里搜索作品时结果不分文件夹：收起子收藏夹卡片和切换范围的按钮。
  const drawerSearching = !opened && !!search.trim() && (view === 'own' || view === 'merged')
  const readyIntersect = (view === 'intersect' || view === 'union') && pickedMembers.length >= 2
  const moveScope =
    view === 'intersect'
      ? pickedMembers.map((member) => member.id)
      : mergedScope
        ? [drawer.id, ...childIds]
        : [drawer.id]
  const canMoveToFolder = folders.some((folder) => !moveScope.includes(folder.id))
  const removeSelected = (workIds: string[], clear: () => void) => {
    if (!workIds.length || workIds.length > MAX_BATCH_SIZE || busy) return
    if (drawer.localMedia) {
      // Local-media folders live only on this machine; removing never touches Douyin.
      const scope = [
        ...new Set(
          opened
            ? [opened.id]
            : mergedScope
              ? [drawer.id, ...childIds]
              : view === 'union' || view === 'intersect'
                ? pickedMembers.map((member) => member.id)
                : [drawer.id]
        )
      ]
      void perform('从收藏夹中移除', async () => {
        let removed = 0
        for (const folderId of scope) {
          const result = await call(
            window.mylike.invoke('favoriteLocalMediaRemoveWorks', {
              accountId,
              folderId,
              workIds
            })
          )
          removed += result.removed
        }
        clear()
        notice(`已从本地视频夹移出 ${removed} 条作品；磁盘上的原始文件保留。`)
      })
      return
    }
    const merged = mergedScope
    const intersect = view === 'intersect'
    void perform('从收藏夹中移除', async () => {
      if (merged) {
        const result = await call(
          window.mylike.invoke('favoriteFolderUpdateWorks', {
            accountId,
            fromFolderId: drawer.id,
            addFolderIds: [],
            removeFolderIds: childIds,
            workIds
          })
        )
        clear()
        notice(
          `已从抽屉“${drawer.title}”包含的收藏夹中移出 ${result.updated} 条作品，作品在默认收藏中的收藏状态保持不变。`
        )
        return
      }
      if (intersect) {
        const memberIds = pickedMembers.map((member) => member.id)
        // updateFolderMemberships always removes from fromFolderId; the rest go
        // through removeFolderIds, which must not include the source folder.
        const fromFolderId = memberIds.includes(drawer.id) ? drawer.id : (memberIds[0] ?? drawer.id)
        const result = await call(
          window.mylike.invoke('favoriteFolderUpdateWorks', {
            accountId,
            fromFolderId,
            addFolderIds: [],
            removeFolderIds: memberIds.filter((id) => id !== fromFolderId),
            workIds
          })
        )
        clear()
        notice(
          `已从“${result.removedFolderTitles.join('、')}”移出 ${result.updated} 条作品，作品在默认收藏中的收藏状态保持不变。`
        )
        return
      }
      const result = await call(
        window.mylike.invoke('favoriteFolderRemoveWorks', {
          accountId,
          folderId: drawer.id,
          workIds
        })
      )
      clear()
      notice(`已从“${result.folderTitle}”移出 ${result.removed} 条作品，作品在默认收藏中的收藏状态保持不变。`)
    })
  }
  const importActive =
    !!drawerImport && (drawerImport.phase === 'resolving' || drawerImport.phase === 'importing')
  const updatingDrawer = importActive && drawerImport?.drawerId === drawer.id
  // 抽屉名本身用来收起/展开子收藏夹卡片；只有卡片确实显示时才可点。
  const canToggleFolders = !opened && view === 'own' && !drawerSearching && drawer.children.length > 0
  const head = (
    <div className={`cabinet-detail-head${headerHost ? ' cabinet-page-head' : ''}`}>
      <h1 title={opened ? `返回抽屉“${drawer.title}”` : canToggleFolders ? undefined : drawer.title}>
        {opened ? (
          <button
            type="button"
            className="cabinet-title-back"
            aria-label={`返回抽屉 ${drawer.title}`}
            onClick={() => setOpenedChild(null)}
          >
            {opened.title}
          </button>
        ) : canToggleFolders ? (
          <button
            type="button"
            className="cabinet-title-toggle"
            aria-expanded={!foldersCollapsed}
            aria-controls="cabinet-drawer-children"
            title={foldersCollapsed ? '展开子收藏夹' : '收起子收藏夹'}
            onClick={() => setFoldersCollapsed((current) => !current)}
          >
            {drawer.title}
          </button>
        ) : (
          drawer.title
        )}
      </h1>
      {opened ? (
        <>
          <LibrarySearch value={childSearch} change={setChildSearch} />
          <div className="cabinet-detail-actions">
            <button type="button" onClick={() => setOpenedChild(null)}>
              返回抽屉视图
            </button>
          </div>
        </>
      ) : (
        <>
          {(view === 'merged' || view === 'own') && <LibrarySearch value={search} change={setSearch} />}
          <div className="cabinet-detail-actions">
            {view === 'own' && drawer.children.length > 0 && !drawerSearching && (
              <>
                <button type="button" onClick={() => setView('merged')}>
                  合并展示
                </button>
                {!drawer.localMedia && (
                  <button type="button" onClick={() => setView('intersect')}>
                    交集
                  </button>
                )}
                <button type="button" onClick={() => setView('union')}>
                  并集
                </button>
              </>
            )}
            {(view === 'intersect' || view === 'union') && (
              <>
                <button type="button" onClick={() => setView('merged')}>
                  合并展示
                </button>
                {view === 'intersect' ? (
                  <button type="button" onClick={() => setView('union')}>
                    并集
                  </button>
                ) : (
                  !drawer.localMedia && (
                    <button type="button" onClick={() => setView('intersect')}>
                      交集
                    </button>
                  )
                )}
                <button type="button" onClick={() => setView('own')}>
                  返回抽屉视图
                </button>
              </>
            )}
            {view === 'merged' && !drawerSearching && (
              <button type="button" onClick={() => setView('own')}>
                返回抽屉视图
              </button>
            )}
            {view !== 'merged' && drawer.source && (
              <button
                type="button"
                disabled={importActive}
                title="重新拉取合集，把新增的作品补进这个抽屉"
                onClick={() => void onUpdateCollection(drawer)}
              >
                <RefreshCw size={14} />
                {updatingDrawer ? '更新中…' : '更新合集'}
              </button>
            )}
            {view !== 'merged' && drawer.localMedia && (
              <button
                type="button"
                disabled={importActive}
                title="重新扫描原始文件夹，刷新新增、删除和重新分组的作品"
                onClick={() => void onUpdateLocal(drawer)}
              >
                <RefreshCw size={14} />
                更新本地文件夹
              </button>
            )}
            {view !== 'merged' && (
              <button type="button" onClick={onManage}>
                <Settings2 size={14} />
                管理
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
  return (
    <div className="cabinet-detail">
      {headerHost ? createPortal(head, headerHost) : head}
      {!opened && view === 'own' && drawer.children.length > 0 && !drawerSearching && !foldersCollapsed && (
        <div className="cabinet-folders" id="cabinet-drawer-children" aria-label="子收藏夹">
          {drawer.children.map((child) => (
            <button
              key={child.id}
              type="button"
              className="drawer-folder-card"
              aria-label={`打开子收藏夹 ${child.title}`}
              title={`打开“${child.title}”`}
              onClick={() => (drawer.localMedia ? setOpenedChild(child.id) : onOpenFolder(child.id))}
            >
              <span className="drawer-folder-cover">
                <CoverImage
                  url={child.coverUrl}
                  size={36}
                  fallback={
                    child.textCover ? (
                      <TextBookCover title={child.textCover.title} author={child.textCover.author} />
                    ) : (
                      <Folder size={36} className="drawer-folder-icon" aria-hidden="true" />
                    )
                  }
                />
              </span>
              <span className="drawer-folder-name">{child.title}</span>
              <small>{child.localCount} 条</small>
            </button>
          ))}
        </div>
      )}
      {!opened && (view === 'intersect' || view === 'union') && (
        <div
          className="cabinet-folders"
          aria-label={`选择要${view === 'intersect' ? '交集' : '并集'}的收藏夹`}
        >
          {members.map((member) => {
            const checked = picked.includes(member.id)
            return (
              <label
                key={member.id}
                className={`drawer-folder-card drawer-folder-selectable${checked ? ' selected' : ''}`}
              >
                <span className="drawer-folder-cover">
                  <CoverImage
                    url={member.coverUrl}
                    size={36}
                    fallback={
                      member.textCover ? (
                        <TextBookCover title={member.textCover.title} author={member.textCover.author} />
                      ) : (
                        <Folder size={36} className="drawer-folder-icon" aria-hidden="true" />
                      )
                    }
                  />
                </span>
                <span className="drawer-folder-name">{member.title}</span>
                <small>
                  {member.own ? '抽屉本体 · ' : ''}
                  {member.localCount} 条
                </small>
                <input
                  type="checkbox"
                  className="drawer-folder-check"
                  aria-label={member.own ? `${member.title}（抽屉本体）` : member.title}
                  checked={checked}
                  onChange={(event) =>
                    setPicked((ids) =>
                      event.target.checked
                        ? [...new Set([...ids, member.id])]
                        : ids.filter((id) => id !== member.id)
                    )
                  }
                />
              </label>
            )
          })}
        </div>
      )}
      {opened ? (
        <DrawerWorkGrid
          key={`child-${opened.id}`}
          accountId={accountId}
          revision={revision}
          origin={{ source: 'favorites', folderId: opened.id }}
          title={opened.title}
          emptyTitle="这个本地收藏夹还没有内容"
          emptyText="把视频或图片放进对应的文件夹后再导入，内容会显示在这里。"
          onError={onError}
          playFilter={playFilter}
          merged={false}
          search={childSearch}
          onSearchChange={setChildSearch}
          resume={null}
          busy={busy}
          drawerId={opened.id}
          drawerTitle={opened.title}
          localMedia
          canMoveToFolder={false}
          onRemoveSelected={removeSelected}
          onDownloadFilter={undefined}
          copyAuthor={copyAuthor}
          openAuthor={openAuthor}
          onOpenShelf={onOpenShelf}
        />
      ) : (view === 'intersect' || view === 'union') && !readyIntersect ? (
        <>
          <div className="cabinet-section-head">
            <h3>{view === 'intersect' ? '交集' : '并集'}内容</h3>
            <span>再选择 {Math.max(0, 2 - pickedMembers.length)} 个收藏夹</span>
          </div>
          <div className="empty-state">
            <Archive className="empty-icon" size={32} strokeWidth={1.5} />
            <h2>选择至少 2 个收藏夹查看{view === 'intersect' ? '交集' : '并集'}</h2>
            <p>勾选上方收藏夹后，这里只显示同时存在于所有已选收藏夹中的作品。</p>
          </div>
        </>
      ) : (
        <DrawerWorkGrid
          key={view}
          accountId={accountId}
          revision={revision}
          origin={origin}
          title={
            searchingChildren
              ? '搜索结果'
              : view === 'intersect' || view === 'union'
                ? `${view === 'intersect' ? '交集' : '并集'}内容 · ${pickedMembers
                    .map((member) => member.title)
                    .join(view === 'intersect' ? ' ∩ ' : ' ∪ ')}`
                : view === 'merged'
                  ? '合并内容'
                  : '独有内容'
          }
          emptyTitle={
            view === 'intersect'
              ? '所选收藏夹没有共同作品'
              : view === 'merged'
                ? '抽屉里还没有内容'
                : '没有独属于抽屉的内容'
          }
          emptyText={
            view === 'intersect'
              ? '换几个收藏夹，或往这些收藏夹中加入共同的作品后再查看。'
              : view === 'merged'
                ? '把收藏夹添加到抽屉，或往抽屉对应的收藏夹里添加作品后，这里会显示合并后的全部内容。'
                : drawer.children.length
                  ? foldersCollapsed
                    ? '展开子收藏夹后选择要查看的收藏夹。'
                    : '抽屉自身的作品都已归入子收藏夹；点上面的文件夹查看各自内容。'
                  : '这个抽屉自身没有内容。添加子收藏夹后，合并展示会显示它们与抽屉的全部作品。'
          }
          onError={onError}
          playFilter={playFilter}
          merged={view === 'merged' || searchingChildren}
          search={view === 'merged' || view === 'own' ? search : ''}
          onSearchChange={setSearch}
          scopeFolderIds={searchingChildren ? [drawer.id, ...childIds] : undefined}
          resume={view === 'merged' ? (resume ?? null) : null}
          continuePlayback={continuePlayback}
          dismissPlayback={dismissPlayback}
          busy={busy}
          drawerId={drawer.id}
          drawerTitle={drawer.title}
          importedContent={drawer.source?.kind === 'mix' || !!drawer.importedContent}
          localMedia={!!drawer.localMedia}
          canMoveToFolder={drawer.localMedia ? false : canMoveToFolder}
          onExportSelected={drawer.localMedia ? undefined : onExportSelected}
          onRemoveSelected={removeSelected}
          onMoveToFolder={drawer.localMedia ? undefined : onMoveToFolder}
          onUnlike={drawer.localMedia ? undefined : onUnlike}
          onDownloadFilter={drawer.localMedia ? undefined : onDownloadFilter}
          downloadDisabled={downloadDisabled}
          copyAuthor={copyAuthor}
          openAuthor={openAuthor}
          onOpenShelf={onOpenShelf}
        />
      )}
    </div>
  )
}

function DrawerWorkGrid({
  accountId,
  revision,
  origin,
  title,
  merged,
  search,
  onSearchChange,
  scopeFolderIds,
  resume,
  continuePlayback,
  dismissPlayback,
  busy,
  drawerId,
  drawerTitle,
  importedContent,
  localMedia,
  canMoveToFolder,
  onExportSelected,
  onRemoveSelected,
  onMoveToFolder,
  onUnlike,
  onDownloadFilter,
  downloadDisabled,
  onError,
  playFilter,
  copyAuthor,
  openAuthor,
  emptyTitle,
  emptyText,
  onOpenShelf
}: {
  accountId: string
  revision: number
  origin: {
    source: 'favorites'
    folderId?: string
    folderIds?: string[]
    excludeFolderIds?: string[]
    intersectFolderIds?: string[]
    searchIncludesExcludedFolders?: boolean
  }
  title: string
  merged: boolean
  search: string
  onSearchChange: (value: string) => void
  /** 抽屉视图搜索时列表跨子收藏夹，批量操作范围随之扩大到整个抽屉。 */
  scopeFolderIds?: string[]
  resume?: QueueState | null
  continuePlayback?: () => void
  dismissPlayback?: () => void
  busy: boolean
  drawerId: string
  drawerTitle: string
  /** Imported-collection drawers have no genuine likes order: no likes-time sort. */
  importedContent?: boolean
  /** Local-media drawers hide cloud-only actions and text filtering. */
  localMedia: boolean
  canMoveToFolder: boolean
  onExportSelected?: (ids: string[]) => void
  onRemoveSelected: (workIds: string[], clear: () => void) => void
  onMoveToFolder?: (
    fromFolderId: string,
    workIds: string[],
    clear: () => void,
    scopeFolderIds?: string[]
  ) => void
  onUnlike?: (workIds: string[], clear: () => void) => void
  onDownloadFilter?: (filter: Filter, title: string) => void
  downloadDisabled?: boolean
  onError: (message: string) => void
  playFilter: WorkPlayback
  copyAuthor: (author: string) => void
  openAuthor: OpenAuthor
  emptyTitle: string
  emptyText: string
  /** Pressing the selected “文字” filter again opens Folio's shelf with this drawer's works. */
  onOpenShelf?: (workIds?: string[], canAdd?: boolean, works?: FolioShelfWork[]) => void
}) {
  const library = useLibrary(accountId, true, revision, onError, origin, undefined, `drawer:${drawerId}`)
  // A drawer only offers the format filters it actually holds.
  const originNow = useRef(origin)
  originNow.current = origin
  const originKey = JSON.stringify(origin)
  type DrawerKind = 'video' | 'gallery' | 'text'
  const [kinds, setKinds] = useState<Record<DrawerKind, boolean> | null>(null)
  useEffect(() => {
    if (!accountId) return
    let current = true
    const exists = (mediaType: DrawerKind) =>
      call(
        window.mylike.invoke('query', {
          accountId,
          search: '',
          mediaType,
          durationGreaterThanMs: null,
          year: null,
          month: null,
          sort: 'published',
          direction: 'desc',
          ...originNow.current,
          limit: 1,
          offset: 0
        })
      ).then((page) => page.total > 0)
    void Promise.all([exists('video'), exists('gallery'), exists('text')]).then(
      ([video, gallery, text]) => {
        if (current) setKinds({ video, gallery, text })
      },
      () => {
        // If the check fails, keep offering every filter rather than hiding one that works.
        if (current) setKinds({ video: true, gallery: true, text: true })
      }
    )
    return () => {
      current = false
    }
  }, [accountId, revision, originKey])
  useEffect(() => {
    if (!kinds) return
    if (library.type !== 'all' && !kinds[library.type]) {
      library.setType('all')
    }
  }, [kinds, library.type, library.setType])
  const kindLabels: Record<DrawerKind, string> = { video: '视频', gallery: '图集', text: '文字' }
  // When the drawer holds a single format, show only that format's block.
  const presentKinds = kinds ? (['video', 'gallery', 'text'] as const).filter((kind) => kinds[kind]) : null
  const singleKind = presentKinds && presentKinds.length === 1 ? presentKinds[0] : null
  const filterValues: ('all' | DrawerKind)[] = singleKind
    ? [singleKind]
    : presentKinds
      ? ['all', ...presentKinds]
      : ['all', 'video', 'gallery', 'text']
  const filterLabel = (value: 'all' | DrawerKind) => (value === 'all' ? '全部内容' : kindLabels[value])
  const setLibrarySearch = library.setSearch
  useEffect(() => {
    setLibrarySearch(search)
  }, [search, setLibrarySearch])
  // Local videos report their duration only once metadata loads; probe them
  // in the background so the duration sort has real values to work with.
  const pageItems = library.page.items
  useEffect(() => {
    if (localMedia) queueLocalDurationProbe(accountId, pageItems)
  }, [localMedia, accountId, pageItems])
  const virtual = useVirtualizer({
    count: Math.ceil(library.page.items.length / library.columns),
    getScrollElement: () => library.scroll.current,
    estimateSize: () => library.rowHeight,
    overscan: 2
  })
  useEffect(() => {
    virtual.measure()
  }, [library.rowHeight, library.columns, virtual])
  const filtered = !!(
    search ||
    library.type !== 'all' ||
    library.durationFilterEnabled ||
    library.year ||
    library.month
  )
  const rangeDisabled = !library.page.total || library.querying
  const selection = library.selection
  const selectedIds = [...selection.ids]
  const selectionEnabled = selection.enabled
  const batchDisabled = !selectedIds.length || busy
  const batchLimited = selectedIds.length > MAX_BATCH_SIZE
  return (
    <>
      {merged && resume && (
        <div className="resume-banner">
          <span>
            上次看到：{resume.work.title || '未命名作品'}
            <small>
              第 {resume.index + 1} / {resume.total} 条 · {Math.floor(resume.position.seconds)} 秒
            </small>
          </span>
          <button disabled={busy} onClick={continuePlayback}>
            <Play size={14} />
            继续回看
          </button>
          <button disabled={busy} aria-label="不再提示上次播放" onClick={dismissPlayback}>
            <X size={14} />
          </button>
        </div>
      )}
      <div className="filter-bar cabinet-filter-bar">
        <div className="segmented">
          {filterValues.map((value) => {
            const selected = singleKind ? value === singleKind : library.type === value
            const active = library.type === value
            return (
              <button
                key={value}
                aria-pressed={selected}
                className={selected ? 'selected' : ''}
                title={value === 'text' && active && onOpenShelf ? '再点一次展开书架' : undefined}
                onClick={() => {
                  if (value === 'text' && active && onOpenShelf) {
                    // The shelf stands only the works of this drawer (the list's current scope).
                    const open = onOpenShelf
                    void loadFolioShelfWorks(library.filter).then(
                      // A local-media drawer (“本地视频夹”) keeps Folio's own Add-books button.
                      (works) => open(works.map((work) => work.id), localMedia, works),
                      (error) => onError(error instanceof Error ? error.message : '无法展开文字书架。')
                    )
                  } else library.setType(value)
                }}
              >
                {filterLabel(value)}
              </button>
            )
          })}
        </div>
        <div className="range-play-actions">
          {onDownloadFilter && (
            <button
              disabled={downloadDisabled || rangeDisabled}
              onClick={() => onDownloadFilter(library.filter, drawerTitle)}
              title={merged ? `导出抽屉“${drawerTitle}”合并后的全部作品` : `导出“${title}”中的全部作品`}
            >
              <Download size={14} />
              下载此抽屉
            </button>
          )}
          <button disabled={rangeDisabled} onClick={() => playFilter(library.filter, 'sequence')}>
            <Play size={14} />
            顺序播放
          </button>
          <button disabled={rangeDisabled} onClick={() => playFilter(library.filter, 'shuffle')}>
            <Shuffle size={14} />
            洗牌播放
          </button>
        </div>
        <VideoDurationFilter
          enabled={library.durationFilterEnabled}
          thresholdMinutes={library.durationThresholdMinutes}
          onEnabledChange={library.setDurationFilterEnabled}
          onThresholdChange={library.setDurationThresholdMinutes}
        />
        <Select
          label="年份筛选"
          disabled={library.sort === 'liked'}
          value={String(library.year ?? '')}
          options={[
            { value: '', label: '全部年份' },
            ...library.page.years.map((y) => ({ value: String(y), label: `${y} 年` }))
          ]}
          onChange={(value) => library.setYear(value ? Number(value) : null)}
        />
        <Select
          label="月份筛选"
          disabled={library.sort === 'liked'}
          value={String(library.month ?? '')}
          options={[
            { value: '', label: '全部月份' },
            ...Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 月` }))
          ]}
          onChange={(value) => library.setMonth(value ? Number(value) : null)}
          onReselect={(value) => library.setMonth(value ? Number(value) : null)}
        />
        <LibrarySortSelect
          sort={library.sort}
          directions={library.directions}
          onChange={library.setSort}
          onToggleDirection={library.toggleSortDirection}
          visibleSorts={
            importedContent
              ? ['published', 'digg']
              : localMedia
                ? ['published', 'duration', 'name']
                : ['published', 'duration']
          }
        />
      </div>
      <div className="list-caption">
        <span title={title}>
          {library.querying && !library.page.items.length
            ? '正在查询…'
            : library.loadError && !library.page.items.length
              ? '读取失败'
              : `${library.page.total} 条内容`}
        </span>
        <div className="list-actions">
          <button
            disabled={!library.page.total || busy}
            onClick={selection.enabled ? selection.clear : selection.enable}
          >
            <CheckSquare size={15} />
            {selection.enabled ? '退出选择' : '批量选择'}
          </button>
        </div>
      </div>
      {selectionEnabled && (
        <div className="batch-bar cabinet-batch-bar" aria-label="批量操作">
          <strong aria-live="polite">已选 {selectedIds.length} 条</strong>
          {onExportSelected && (
            <button
              disabled={batchDisabled || batchLimited || library.querying || !!downloadDisabled}
              onClick={() => onExportSelected(selectedIds)}
              title="视频保存为 MP4，图集保存原图，文字作品导出为 PDF"
            >
              <Download size={14} />
              导出所选内容
            </button>
          )}
          <button
            disabled={busy || library.querying}
            onClick={() => {
              void selection
                .all()
                .catch((reason) => onError(reason instanceof Error ? reason.message : '选择失败。'))
            }}
          >
            {library.page.total > MAX_BATCH_SIZE ? `选择前 ${MAX_BATCH_SIZE} 条` : '选择全部筛选结果'}
          </button>
          <button disabled={!selectedIds.length || busy} onClick={selection.clear}>
            清空选择
          </button>
          <button
            disabled={batchDisabled || batchLimited || busy}
            onClick={() => onRemoveSelected(selectedIds, selection.clear)}
            title="从当前抽屉中移出所选作品，保留默认收藏"
          >
            <Trash2 size={14} />
            从收藏夹中移除
          </button>
          {canMoveToFolder && onMoveToFolder && (
            <button
              disabled={batchDisabled || batchLimited || busy}
              onClick={() => {
                // The source folder is always removed; in drawer and merged
                // views that is the drawer itself, while an intersection has
                // to name one of its own member folders.
                const scope = origin.folderIds ?? scopeFolderIds
                const fromFolderId = scope?.includes(drawerId) ? drawerId : (scope?.[0] ?? drawerId)
                onMoveToFolder(fromFolderId, selectedIds, selection.clear, scope)
              }}
              title="从当前抽屉移出所选作品，并加入另一个收藏夹"
            >
              <FolderInput size={14} />
              移动到其他收藏夹
            </button>
          )}
          {library.pendingChanges && <span>内容有更新，清空选择后刷新。</span>}
          {onUnlike && (
            <button
              className="danger-button"
              disabled={batchDisabled || batchLimited || busy}
              onClick={() => onUnlike(selectedIds, selection.clear)}
            >
              取消抖音收藏
            </button>
          )}
          {batchLimited && <span>一次最多 {MAX_BATCH_SIZE} 条，请缩小选择范围。</span>}
        </div>
      )}
      <div className="library-scroll cabinet-works" ref={library.scroll}>
        {library.loadError && !library.page.items.length ? (
          <div className="empty-state">
            <h2>内容读取失败</h2>
            <p>{library.loadError}</p>
            <button onClick={library.retry}>重新读取</button>
          </div>
        ) : library.querying && !library.page.items.length ? (
          <div className="empty-state">
            <h2>正在查询…</h2>
          </div>
        ) : !library.page.items.length ? (
          <div className="empty-state">
            <Folder className="empty-icon" size={32} strokeWidth={1.5} />
            <h2>{filtered ? '没有匹配内容' : emptyTitle}</h2>
            <p>{filtered ? '试试其他关键词或筛选条件。' : emptyText}</p>
            {filtered && (
              <button
                className="primary"
                onClick={() => {
                  onSearchChange('')
                  library.resetFilters()
                }}
              >
                <X size={16} />
                清空筛选
              </button>
            )}
          </div>
        ) : (
          <>
            {library.loadError && (
              <div className="library-load-error" role="alert">
                <span>列表刷新失败：{library.loadError}</span>
                <button onClick={library.retry}>重新读取</button>
              </div>
            )}
            <div className="virtual-grid" style={{ height: virtual.getTotalSize() }}>
              {virtual.getVirtualItems().map((row) => (
                <div
                  className="grid-row"
                  key={`${row.index}-${library.columns}`}
                  style={{
                    transform: `translateY(${row.start}px)`,
                    gridTemplateColumns: `repeat(${library.columns}, minmax(0, 1fr))`
                  }}
                >
                  {library.page.items
                    .slice(row.index * library.columns, (row.index + 1) * library.columns)
                    .map((work) => (
                      <div
                        key={work.id}
                        className={`work-item ${selectionEnabled && selection.ids.has(work.id) ? 'is-selected' : ''}`}
                      >
                        <button
                          className="work-card"
                          disabled={busy || (library.querying && selectionEnabled)}
                          onClick={() =>
                            selectionEnabled
                              ? selection.toggle(work.id)
                              : playFilter(library.filter, 'sequence', work)
                          }
                          title={work.title}
                        >
                          <div className="cover">
                            <CoverImage
                              url={work.coverUrl}
                              size={36}
                              fallback={
                                work.mediaType === 'text' ? (
                                  <TextBookCover title={work.title} author={work.author} />
                                ) : null
                              }
                            />
                            <span className="type-badge">
                              {work.mediaType === 'text' ? (
                                <FileText size={12} />
                              ) : work.mediaType === 'gallery' ? (
                                <ImageIcon size={12} />
                              ) : (
                                <Play size={11} fill="currentColor" />
                              )}
                              {work.isLive
                                ? '实况'
                                : work.mediaType === 'text'
                                  ? '文字'
                                  : work.mediaType === 'gallery'
                                    ? '图集'
                                    : '视频'}
                            </span>
                            <span className="play-hover">
                              <Play size={24} fill="currentColor" />
                            </span>
                          </div>
                          <h3>{work.title || '未命名作品'}</h3>
                          <p>
                            <AuthorName
                              author={work.author}
                              authorId={work.authorId ?? null}
                              authorUrl={work.authorUrl ?? null}
                              workId={work.id}
                              accountId={accountId}
                              openAuthor={openAuthor}
                              copyAuthor={copyAuthor}
                            />
                            <time>
                              {work.publishedAt
                                ? new Date(work.publishedAt * 1000).toLocaleDateString('zh-CN')
                                : ''}
                            </time>
                          </p>
                        </button>
                        {selectionEnabled && (
                          <input
                            className="work-select"
                            type="checkbox"
                            aria-label={`选择 ${work.title || work.id}`}
                            checked={selection.ids.has(work.id)}
                            disabled={busy}
                            onChange={() => selection.toggle(work.id)}
                          />
                        )}
                      </div>
                    ))}
                </div>
              ))}
            </div>
            <div className="library-load-status" ref={library.sentinel} aria-live="polite">
              {library.moreError ? (
                <div className="library-load-error" role="alert">
                  <span>加载失败：{library.moreError}</span>
                  <button onClick={library.retryMore}>重试加载</button>
                  <button onClick={library.retry}>刷新列表</button>
                </div>
              ) : library.loadingMore ? (
                '正在加载…'
              ) : library.hasMore ? null : (
                '已显示全部内容'
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}

function DrawerCreateDialog({
  accountId,
  folders,
  drawers,
  drawerImport,
  busy,
  error,
  perform,
  close,
  notice
}: {
  accountId: string
  folders: FavoriteFolder[]
  drawers: FavoriteDrawer[]
  drawerImport?: DrawerImportProgress | null
  busy: boolean
  error: string
  perform: Perform
  close: () => void
  notice: (message: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const drawerIds = useMemo(() => new Set(drawers.map((drawer) => drawer.id)), [drawers])
  const childIds = useMemo(
    () => new Set(drawers.flatMap((drawer) => drawer.children.map((child) => child.id))),
    [drawers]
  )
  const eligible = useMemo(
    () => folders.filter((folder) => !drawerIds.has(folder.id) && !childIds.has(folder.id)),
    [folders, drawerIds, childIds]
  )
  const [mode, setMode] = useState<'existing' | 'local' | 'link' | 'localImport'>(
    eligible.length ? 'existing' : 'local'
  )
  const [folderId, setFolderId] = useState('')
  const [folderSearch, setFolderSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [title, setTitle] = useState('')
  const [localImportTitle, setLocalImportTitle] = useState('')
  const [link, setLink] = useState('')
  const [linkTitle, setLinkTitle] = useState('')
  // The import run this dialog started; the dialog closes after its first page
  // is saved so the rest continues in the background.
  const [pendingImportId, setPendingImportId] = useState<string | null>(null)
  const [linkError, setLinkError] = useState('')
  // Picker list for the starred-collections page (收藏 → 合集).
  const [mixPick, setMixPick] = useState<{
    link: string
    status: 'loading' | 'ready' | 'invalid' | 'single'
    mixes: FavoriteMixSummary[]
    reason?: string
  } | null>(null)
  const [selectedMixes, setSelectedMixes] = useState<string[]>([])
  const inspectSeq = useRef(0)
  const pendingImport = pendingImportId && drawerImport?.id === pendingImportId ? drawerImport : null
  useEffect(() => {
    if (!pendingImport) return
    if (
      pendingImport.phase === 'completed' ||
      (pendingImport.phase === 'importing' && pendingImport.page >= 1)
    ) {
      setPendingImportId(null)
      notice(
        pendingImport.phase === 'completed'
          ? (pendingImport.message ?? `已导入合集“${pendingImport.title || '合集'}”。`)
          : pendingImport.batch
            ? `已开始导入 ${pendingImport.batch.total} 个合集，继续在后台导入…`
            : `已成功导入第 1 页（${pendingImport.imported} 条），继续在后台导入合集“${pendingImport.title || '合集'}”。`
      )
      close()
    } else if (pendingImport.phase === 'failed' || pendingImport.phase === 'cancelled') {
      setPendingImportId(null)
      setLinkError(pendingImport.message || '合集导入失败，请检查链接后重试。')
    }
  }, [pendingImport, notice, close])
  const inspectLink = useCallback(
    (value: string) => {
      const seq = ++inspectSeq.current
      setSelectedMixes([])
      setMixPick({ link: value, status: 'loading', mixes: [] })
      void call(window.mylike.invoke('favoriteMixesList', { accountId, link: value }))
        .then((result) => {
          if (seq !== inspectSeq.current) return
          if (result.kind === 'favoriteMixes')
            // Collections with no works cannot be imported and only clutter the picker.
            setMixPick({
              link: value,
              status: 'ready',
              mixes: result.mixes.filter((mix) => mix.episodeCount > 0)
            })
          else if (result.kind === 'invalid')
            setMixPick({ link: value, status: 'invalid', mixes: [], reason: result.reason })
          else setMixPick({ link: value, status: 'single', mixes: [] })
        })
        .catch((reason: unknown) => {
          if (seq !== inspectSeq.current) return
          setMixPick({
            link: value,
            status: 'invalid',
            mixes: [],
            reason: reason instanceof Error ? reason.message : '读取收藏合集失败，请稍后重试。'
          })
        })
    },
    [accountId]
  )
  // Debounced link inspection: only the starred-collections page hits Douyin.
  useEffect(() => {
    if (mode !== 'link') return
    const value = link.trim()
    const seq = ++inspectSeq.current
    setSelectedMixes([])
    if (!value || !looksLikeDouyinLink(value)) {
      setMixPick(null)
      return
    }
    const timer = setTimeout(() => {
      if (seq !== inspectSeq.current) return
      inspectLink(value)
    }, 450)
    return () => clearTimeout(timer)
  }, [link, mode, inspectLink])
  const linkValue = link.trim() || FAVORITE_MIXES_PAGE_URL
  const pickMatches = !!mixPick && mixPick.link === linkValue
  const pickedReady = pickMatches && mixPick?.status === 'ready'
  const selectableMixIds = useMemo(
    () =>
      pickedReady && mixPick
        ? mixPick.mixes.filter((mix) => !mix.importedDrawerId).map((mix) => mix.mixId)
        : [],
    [pickedReady, mixPick]
  )
  const selectedMixIds = selectedMixes.filter((id) => selectableMixIds.includes(id))
  const allMixesSelected =
    selectableMixIds.length > 0 && selectableMixIds.every((id) => selectedMixes.includes(id))
  const toggleMix = (mixId: string) =>
    setSelectedMixes((current) =>
      current.includes(mixId) ? current.filter((id) => id !== mixId) : [...current, mixId]
    )
  const normalizedSearch = folderSearch.trim().toLocaleLowerCase()
  const filteredEligible = useMemo(
    () =>
      normalizedSearch
        ? eligible.filter((folder) => matchesFavoriteFolderSearch(folder.title, folderSearch))
        : eligible,
    [eligible, folderSearch, normalizedSearch]
  )
  useEffect(() => {
    setFolderId((current) =>
      current && !filteredEligible.some((folder) => folder.id === current) ? '' : current
    )
  }, [filteredEligible])
  useEffect(() => {
    const node = dialog.current
    if (node && !node.open) node.showModal()
    return () => {
      if (node?.open) node.close()
    }
  }, [])
  const selectedFolder = filteredEligible.find((folder) => folder.id === folderId)
  const importLocalFolders = async () => {
    if (busy) return
    setLinkError('')
    const started: { drawers: FavoriteDrawer[]; cancelled: boolean } = {
      drawers: [],
      cancelled: true
    }
    const succeeded = await perform('导入本地视频夹', async () => {
      const result = await call(
        window.mylike.invoke('favoriteDrawerImportLocal', {
          accountId,
          title: localImportTitle.trim() || null
        })
      )
      started.drawers = result.drawers
      started.cancelled = result.cancelled
    })
    if (!succeeded || started.cancelled) return
    notice(
      started.drawers.length
        ? `已导入 ${started.drawers.length} 个本地视频夹${started.drawers[0] ? `：${started.drawers[0].title}` : ''}，视频、图片和文字作品正在后台导入。`
        : '所选文件夹里没有可导入的内容。'
    )
    close()
  }
  const dismiss = () => {
    if (busy) return
    if (pendingImportId) {
      setPendingImportId(null)
      void perform('停止导入合集', () =>
        call(window.mylike.invoke('favoriteDrawerImportCancel', { accountId }))
      )
    }
    close()
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (mode === 'localImport') {
      void importLocalFolders()
      return
    }
    if (mode === 'link') {
      const value = linkValue
      if (pendingImportId) return
      setLinkError('')
      if (looksLikeDouyinLink(value) && (!pickMatches || mixPick?.status === 'loading')) {
        // 还没探测完就再按一次 Enter：立即读取收藏合集，不再等防抖。
        if (!pickMatches) inspectLink(value)
        return
      }
      if (pickedReady) {
        const mixIds = selectedMixIds
        if (!mixIds.length) {
          setLinkError('请先勾选要导入的合集。')
          return
        }
        const started: { id?: string } = {}
        const succeeded = await perform('导入所选合集', async () => {
          const result = await call(window.mylike.invoke('favoriteDrawerImportBatch', { accountId, mixIds }))
          started.id = result.id
        })
        if (!succeeded || !started.id) return
        setPendingImportId(started.id)
        return
      }
      if (pickMatches && mixPick?.status === 'invalid') {
        setLinkError(mixPick.reason || '链接无法识别，请粘贴抖音合集链接。')
        return
      }
      const started: { id?: string } = {}
      const succeeded = await perform('开始导入合集', async () => {
        const result = await call(
          window.mylike.invoke('favoriteDrawerImport', {
            accountId,
            link: value,
            title: linkTitle.trim() || null
          })
        )
        started.id = result.id
      })
      if (!succeeded || !started.id) return
      setPendingImportId(started.id)
      return
    }
    if (mode === 'existing' && !selectedFolder) return
    const trimmed = title.trim()
    if (mode === 'local' && !trimmed) return
    const drawerTitle = mode === 'existing' ? selectedFolder!.title : trimmed
    const succeeded = await perform('新建抽屉', async () => {
      await call(
        window.mylike.invoke('favoriteDrawerCreate', {
          accountId,
          title: drawerTitle,
          folderId: mode === 'existing' ? selectedFolder!.id : null
        })
      )
    })
    if (!succeeded) return
    notice(`已新建抽屉“${drawerTitle}”。`)
    close()
  }
  return (
    <dialog
      ref={dialog}
      className="favorite-dialog local-folders-dialog drawer-dialog"
      aria-labelledby="drawer-create-title"
      onCancel={(event) => {
        event.preventDefault()
        dismiss()
      }}
      onClick={(event) => {
        // 原生 modal 的背景点击以 dialog 自身为 target，这里确认指针确实在弹窗框外。
        const element = dialog.current
        if (!element || busy || event.target !== event.currentTarget) return
        const rect = element.getBoundingClientRect()
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          dismiss()
      }}
    >
      <header className="favorite-dialog-heading">
        <h2 id="drawer-create-title">新建抽屉</h2>
        <button
          type="button"
          className="favorite-close"
          aria-label="关闭新建抽屉"
          disabled={busy}
          onClick={dismiss}
        >
          <X size={18} />
        </button>
      </header>
      <form className="favorite-create-form drawer-form" onSubmit={(event) => void submit(event)}>
        <div className="drawer-source-tabs" role="radiogroup" aria-label="抽屉来源">
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'existing'}
            aria-pressed={mode === 'existing'}
            disabled={busy || !eligible.length}
            onClick={() => setMode('existing')}
          >
            选择已有收藏夹
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === 'local'}
            aria-pressed={mode === 'local'}
            disabled={busy}
            onClick={() => setMode('local')}
          >
            新建本地容器
          </button>
          <button
            type="button"
            role="radio"
            className="drawer-source-tab-icon"
            aria-checked={mode === 'link'}
            aria-pressed={mode === 'link'}
            disabled={busy}
            onClick={() => setMode('link')}
          >
            <Link2 size={13} aria-hidden="true" />
            导入链接
          </button>
          <button
            type="button"
            role="radio"
            className="drawer-source-tab-icon"
            aria-checked={mode === 'localImport'}
            aria-pressed={mode === 'localImport'}
            disabled={busy}
            onClick={() => setMode('localImport')}
          >
            <FolderInput size={13} aria-hidden="true" />
            导入本地视频夹
          </button>
        </div>
        {mode === 'link' ? (
          <>
            <label className="drawer-field-label" htmlFor="drawer-import-link">
              合集链接
            </label>
            <input
              id="drawer-import-link"
              aria-label="抖音合集、作品或收藏合集页链接"
              placeholder="留空按 Enter 默认读取收藏的合集，或粘贴合集链接、作品链接、分享文本"
              maxLength={2000}
              value={link}
              disabled={busy || !!pendingImportId}
              autoFocus
              onChange={(event) => setLink(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                const value = link.trim() || FAVORITE_MIXES_PAGE_URL
                if (!looksLikeDouyinLink(value)) return
                if (!mixPick || mixPick.link !== value) {
                  // 刚粘贴或还没探测完：按 Enter 立即读取收藏合集，不再等防抖。
                  event.preventDefault()
                  setLinkError('')
                  inspectLink(value)
                  return
                }
                // 已经出结果时，单个合集和错误交给表单提交处理。
                if (mixPick.status === 'single' || mixPick.status === 'invalid') return
                if (mixPick.status === 'ready') {
                  if (selectedMixIds.length) return
                  event.preventDefault()
                  setLinkError('请先勾选要导入的合集。')
                  return
                }
                // 正在读取中，忽略重复的 Enter。
                event.preventDefault()
              }}
            />
            {pickMatches && mixPick?.status === 'loading' && (
              <p className="drawer-dialog-note drawer-mix-status" role="status">
                正在读取收藏的合集…
              </p>
            )}
            {pickMatches && mixPick?.status === 'invalid' && (
              <p className="drawer-dialog-note drawer-mix-status" role="alert">
                {mixPick.reason}
              </p>
            )}
            {pickedReady && mixPick && (
              <div className="drawer-mix-picker">
                <div className="drawer-mix-picker-head">
                  <button
                    type="button"
                    disabled={busy || !selectableMixIds.length}
                    onClick={() => setSelectedMixes(allMixesSelected ? [] : selectableMixIds)}
                  >
                    {allMixesSelected ? '取消全选' : '全选'}
                  </button>
                </div>
                {mixPick.mixes.length ? (
                  <ul className="drawer-mix-picker-list">
                    {mixPick.mixes.map((mix) => {
                      const imported = !!mix.importedDrawerId
                      const checked = !imported && selectedMixes.includes(mix.mixId)
                      return (
                        <li key={mix.mixId}>
                          <label className={`drawer-mix-row${imported ? ' imported' : ''}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={busy || imported}
                              onChange={() => toggleMix(mix.mixId)}
                            />
                            <span className="drawer-mix-cover">
                              <CoverImage url={mix.coverUrl} size={18} />
                            </span>
                            <span className="drawer-mix-info">
                              <span className="drawer-mix-title">{mix.title}</span>
                              <span className="drawer-mix-meta">
                                {mix.author || '未知作者'}
                                {mix.episodeCount ? ` · ${mix.episodeCount} 集` : ''}
                                {imported ? ' · 已导入' : ''}
                              </span>
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="drawer-dialog-note">收藏里没有可供导入的合集。</p>
                )}
              </div>
            )}
            {!pickedReady && (
              <>
                <label className="drawer-field-label drawer-import-title-label" htmlFor="drawer-import-title">
                  抽屉名称（可选）
                </label>
                <input
                  id="drawer-import-title"
                  aria-label="导入抽屉名称"
                  placeholder="留空则使用合集名称"
                  maxLength={30}
                  value={linkTitle}
                  disabled={busy || !!pendingImportId}
                  onChange={(event) => setLinkTitle(event.target.value)}
                />
              </>
            )}
            {pendingImportId && (
              <p className="drawer-dialog-note drawer-import-progress" role="status">
                {pendingImport?.phase === 'importing'
                  ? pendingImport.batch
                    ? `正在导入第 ${pendingImport.batch.index}/${pendingImport.batch.total} 个合集${pendingImport.title ? `“${pendingImport.title}”` : ''}，第 ${pendingImport.page} 页…`
                    : `正在导入第 ${pendingImport.page} 页，已导入 ${pendingImport.imported} 条…`
                  : pendingImport?.batch
                    ? `正在准备导入 ${pendingImport.batch.total} 个合集…`
                    : '正在解析链接并读取合集…'}
              </p>
            )}
            <p className="drawer-dialog-note">
              支持抖音合集页链接、合集里的作品链接、分享文本和 v.douyin.com 短链接；粘贴“我的主页 → 收藏 →
              合集”页面链接会列出已收藏的合集，勾选后逐个导入为抽屉。成功导入第一页后弹窗会自动关闭，其余内容在后台继续导入并保存在本机抽屉，不会自动收藏到抖音云端。
            </p>
          </>
        ) : mode === 'existing' ? (
          eligible.length ? (
            <>
              <div className="drawer-field-head">
                <p className="drawer-field-label">选择收藏夹</p>
                <button
                  type="button"
                  className="drawer-search-trigger"
                  aria-label={searchOpen ? '关闭收藏夹搜索' : '搜索收藏夹'}
                  aria-pressed={searchOpen}
                  disabled={busy}
                  onClick={() => {
                    if (searchOpen) setFolderSearch('')
                    setSearchOpen((open) => !open)
                  }}
                >
                  <Search size={15} />
                </button>
              </div>
              {searchOpen && (
                <FavoriteFolderSearchField
                  value={folderSearch}
                  onChange={setFolderSearch}
                  onClose={() => {
                    setFolderSearch('')
                    setSearchOpen(false)
                  }}
                  disabled={busy}
                />
              )}
              {filteredEligible.length ? (
                <div className="drawer-select-field">
                  <Select
                    label="选择已有收藏夹作为抽屉"
                    value={folderId}
                    options={filteredEligible.map((folder) => ({
                      value: folder.id,
                      label: `${folder.title} · ${folder.localCount}`,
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
                    }))}
                    onChange={setFolderId}
                    disabled={busy}
                  />
                </div>
              ) : (
                <p className="favorite-search-empty" role="status">
                  没有找到匹配的收藏夹。
                </p>
              )}
              <p className="drawer-dialog-note">
                抽屉名称使用所选收藏夹的名称；该收藏夹自身的内容会作为独有内容显示。
              </p>
            </>
          ) : (
            <p className="drawer-dialog-note">没有可选的收藏夹（都已在抽屉中），可以切换到“新建本地容器”。</p>
          )
        ) : mode === 'localImport' ? (
          <>
            <label className="drawer-field-label" htmlFor="drawer-local-import-title">
              抽屉名称（可选）
            </label>
            <div className="drawer-local-import-field">
              <input
                id="drawer-local-import-title"
                aria-label="导入本地视频夹的抽屉名称"
                placeholder="默认则使用原名称"
                maxLength={30}
                value={localImportTitle}
                disabled={busy}
                autoFocus
                onChange={(event) => setLocalImportTitle(event.target.value)}
              />
              <button
                type="button"
                className="drawer-local-import-pick"
                aria-label="选择本地视频夹"
                title="选择本地视频夹"
                disabled={busy}
                onClick={() => void importLocalFolders()}
              >
                <FolderInput size={16} aria-hidden="true" />
              </button>
            </div>
            <p className="drawer-dialog-note">
              点击右侧文件夹图标选择本地视频夹（可多选）：每个文件夹生成一个抽屉，二级文件夹作为子收藏夹，图片按图集分组，视频直接在本机播放；PDF、EPUB、TXT、Markdown、XML 等文件会导入为文字作品，用双页书阅读。填写名称时用于第一个文件夹，其余使用原文件夹名称。
            </p>
          </>
        ) : (
          <>
            <label className="drawer-field-label" htmlFor="drawer-local-title">
              抽屉名称
            </label>
            <input
              id="drawer-local-title"
              aria-label="新抽屉名称"
              placeholder="例如：功能性训练"
              maxLength={30}
              value={title}
              disabled={busy}
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
            <p className="drawer-dialog-note">
              本地容器只保存在本机，不会自动同步到抖音云端；创建后可以往里面添加子收藏夹。
            </p>
          </>
        )}
        {(linkError || error) && (
          <p className="favorite-error" role="alert">
            {linkError || error}
          </p>
        )}
        <div className="local-folder-form-actions drawer-form-actions">
          <button type="button" disabled={busy} onClick={dismiss}>
            {pendingImportId ? '停止导入' : '取消'}
          </button>
          <button
            type="submit"
            disabled={
              busy ||
              !!pendingImportId ||
              (mode === 'existing'
                ? !selectedFolder
                : mode === 'link'
                  ? (pickedReady && selectedMixIds.length === 0) ||
                    (looksLikeDouyinLink(linkValue) && (!pickMatches || mixPick?.status === 'loading'))
                  : mode === 'local'
                    ? !title.trim()
                    : false)
            }
          >
            {pendingImportId
              ? '正在导入…'
              : busy
                ? '正在处理…'
                : mode === 'link'
                  ? pickedReady
                    ? `导入所选（${selectedMixIds.length}）`
                    : '导入合集'
                  : mode === 'localImport'
                    ? '选择本地视频夹'
                    : '创建抽屉'}
          </button>
        </div>
      </form>
    </dialog>
  )
}

function DrawerManageDialog({
  accountId,
  drawer,
  folders,
  drawers,
  busy,
  error,
  perform,
  notice,
  close
}: {
  accountId: string
  drawer: FavoriteDrawer
  folders: FavoriteFolder[]
  drawers: FavoriteDrawer[]
  busy: boolean
  error: string
  perform: Perform
  notice: (message: string) => void
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [selectedToAdd, setSelectedToAdd] = useState<string[]>([])
  const [addSearch, setAddSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const drawerIds = useMemo(() => new Set(drawers.map((entry) => entry.id)), [drawers])
  const childIds = useMemo(() => new Set(drawer.children.map((child) => child.id)), [drawer.children])
  const eligible = useMemo(
    () =>
      folders.filter(
        (folder) => folder.id !== drawer.id && !childIds.has(folder.id) && !drawerIds.has(folder.id)
      ),
    [folders, drawer.id, childIds, drawerIds]
  )
  const normalizedSearch = addSearch.trim().toLocaleLowerCase()
  const filteredEligible = normalizedSearch
    ? eligible.filter((folder) => matchesFavoriteFolderSearch(folder.title, addSearch))
    : eligible
  useEffect(() => {
    const node = dialog.current
    if (node && !node.open) node.showModal()
    return () => {
      if (node?.open) node.close()
    }
  }, [])
  useEffect(() => {
    setSelectedToAdd((ids) => {
      const next = ids.filter((id) => eligible.some((folder) => folder.id === id))
      return next.length === ids.length ? ids : next
    })
  }, [eligible])

  const addSelected = async () => {
    const chosen = selectedToAdd.filter((id) => eligible.some((folder) => folder.id === id))
    if (!chosen.length || busy) return
    const succeeded = await perform('添加子收藏夹', async () => {
      await call(
        window.mylike.invoke('favoriteDrawerAddFolders', {
          accountId,
          drawerId: drawer.id,
          folderIds: chosen
        })
      )
    })
    if (!succeeded) return
    setSelectedToAdd([])
    setAddSearch('')
    notice(`已将 ${chosen.length} 个收藏夹添加到抽屉“${drawer.title}”。`)
  }
  const remove = async (folderId: string, title: string) => {
    if (busy) return
    const succeeded = await perform('移除子收藏夹', async () => {
      await call(
        window.mylike.invoke('favoriteDrawerRemoveFolders', {
          accountId,
          drawerId: drawer.id,
          folderIds: [folderId]
        })
      )
    })
    if (!succeeded) return
    notice(
      drawer.localMedia
        ? `已移除本地收藏夹“${title}”的记录；磁盘上的原始文件保留。`
        : `已将“${title}”从抽屉“${drawer.title}”移除，收藏夹和作品保留。`
    )
  }

  return (
    <dialog
      ref={dialog}
      className="favorite-dialog local-folders-dialog drawer-dialog"
      aria-labelledby="drawer-manage-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) close()
      }}
      onClick={(event) => {
        // 原生 modal 的背景点击以 dialog 自身为 target，这里确认指针确实在弹窗框外。
        const element = dialog.current
        if (!element || busy || event.target !== event.currentTarget) return
        const rect = element.getBoundingClientRect()
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          close()
      }}
    >
      <header className="favorite-dialog-heading">
        <h2 id="drawer-manage-title">管理抽屉 · {drawer.title}</h2>
        <button
          type="button"
          className="favorite-close"
          aria-label="关闭管理抽屉"
          disabled={busy}
          onClick={close}
        >
          <X size={18} />
        </button>
      </header>
      <section className="drawer-manage-section">
        <h3>子收藏夹（{drawer.children.length}）</h3>
        {drawer.children.length ? (
          <div className="favorite-folder-list">
            {drawer.children.map((child) => (
              <div className="favorite-folder-row local-folder-row" key={child.id}>
                <span className="favorite-folder-cover">
                  <CoverImage
                    url={child.coverUrl}
                    size={20}
                    fallback={
                      child.textCover ? (
                        <TextBookCover title={child.textCover.title} author={child.textCover.author} />
                      ) : undefined
                    }
                  />
                </span>
                <span className="favorite-folder-name" title={child.title}>
                  <span>{child.title}</span>
                  {child.localOnly ? (
                    <CloudOff className="favorite-folder-cloud" size={13} aria-label="仅本机收藏夹" />
                  ) : (
                    <Cloud className="favorite-folder-cloud" size={13} aria-label="云端收藏夹" />
                  )}
                  <small>{child.localCount} 条</small>
                </span>
                <button
                  type="button"
                  aria-label={`移除子收藏夹 ${child.title}`}
                  title="从抽屉移除"
                  disabled={busy}
                  onClick={() => void remove(child.id, child.title)}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="local-folders-empty">还没有子收藏夹。</p>
        )}
      </section>
      <section className="drawer-manage-section">
        <div className="drawer-section-head">
          <h3>添加收藏夹</h3>
          <button
            type="button"
            className="drawer-search-trigger"
            aria-label={searchOpen ? '关闭收藏夹搜索' : '搜索收藏夹'}
            aria-pressed={searchOpen}
            disabled={busy}
            onClick={() => {
              if (searchOpen) setAddSearch('')
              setSearchOpen((open) => !open)
            }}
          >
            <Search size={15} />
          </button>
        </div>
        {eligible.length ? (
          <>
            {searchOpen && (
              <FavoriteFolderSearchField
                value={addSearch}
                onChange={setAddSearch}
                onClose={() => setSearchOpen(false)}
                disabled={busy}
              />
            )}
            <div className="favorite-folder-list drawer-add-list" aria-label="可添加的收藏夹">
              {filteredEligible.map((folder) => (
                <FavoriteFolderRow
                  key={folder.id}
                  folder={folder}
                  checkboxLabel={folder.title}
                  checked={selectedToAdd.includes(folder.id)}
                  disabled={busy}
                  onToggle={(checked) =>
                    setSelectedToAdd((ids) =>
                      checked ? [...new Set([...ids, folder.id])] : ids.filter((id) => id !== folder.id)
                    )
                  }
                />
              ))}
              {!filteredEligible.length && (
                <p className="favorite-search-empty" role="status">
                  没有找到匹配的收藏夹。
                </p>
              )}
            </div>
          </>
        ) : (
          <p className="local-folders-empty">没有可添加的收藏夹。</p>
        )}
      </section>
      {error && (
        <p className="favorite-error" role="alert">
          {error}
        </p>
      )}
      {eligible.length > 0 && (
        <div className="drawer-manage-actions">
          <button type="button" disabled={busy || !selectedToAdd.length} onClick={() => void addSelected()}>
            <FolderPlus size={15} />
            添加所选
          </button>
        </div>
      )}
    </dialog>
  )
}

/** Local videos report their duration only once metadata loads; probe each one once. */
const probedLocalDurations = new Set<string>()
const durationProbeQueue: { accountId: string; workId: string; hadDuration: boolean }[] = []
let durationProbeRunning = false

function queueLocalDurationProbe(accountId: string, works: Work[]) {
  for (const work of works) {
    if (!isLocalWorkId(work.id) || work.mediaType !== 'video') continue
    if (probedLocalDurations.has(work.id)) continue
    probedLocalDurations.add(work.id)
    durationProbeQueue.push({ accountId, workId: work.id, hadDuration: (work.durationMs ?? 0) > 0 })
  }
  if (durationProbeRunning || !durationProbeQueue.length) return
  durationProbeRunning = true
  void (async () => {
    try {
      while (durationProbeQueue.length) {
        const next = durationProbeQueue.shift()!
        const media = await call(window.mylike.invoke('localWorkMedia', { workId: next.workId })).catch(
          () => null
        )
        if (!media || media.kind !== 'video') continue
        const segments = media.videoPaths.length
        // A single-segment work with a stored duration is already correct; merged
        // works are always re-summed so a stale first-segment value gets fixed.
        if (segments <= 1 && next.hadDuration) continue
        const durationMs = await probeLocalVideoDuration(next.workId, segments)
        if (durationMs > 0)
          await call(
            window.mylike.invoke('localWorkDuration', {
              accountId: next.accountId,
              workId: next.workId,
              durationMs
            })
          ).catch(() => {})
      }
    } finally {
      durationProbeRunning = false
    }
  })()
}

/** Probes one video segment's duration via a hidden `<video>` element. */
function probeLocalVideoSegment(workId: string, index: number): Promise<number> {
  return new Promise((resolve) => {
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.muted = true
    let settled = false
    const finish = (value: number) => {
      if (settled) return
      settled = true
      video.onloadedmetadata = null
      video.onerror = null
      video.removeAttribute('src')
      video.load()
      resolve(value)
    }
    video.onloadedmetadata = () =>
      finish(Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0)
    video.onerror = () => finish(0)
    window.setTimeout(() => finish(0), 15_000)
    video.src = `${localMediaOrigin()}local/video/${encodeURIComponent(workId)}/${index}`
  })
}

/**
 * Sums the durations of every segment of a merged local video, so the duration
 * sort uses the whole work rather than just its first file.
 */
async function probeLocalVideoDuration(workId: string, segments: number): Promise<number> {
  let total = 0
  for (let index = 0; index < segments; index++) total += await probeLocalVideoSegment(workId, index)
  return total
}
