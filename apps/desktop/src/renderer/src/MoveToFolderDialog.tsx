import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { PlusCircle, Search, X } from 'lucide-react'
import type { FavoriteFolder } from '../../shared/contracts'
import { call } from './api'
import {
  readFavoriteFolderCovers,
  readFavoriteFolderVisits,
  recordFavoriteFolderVisits,
  sortFavoriteFoldersForSelection
} from './favorite-folder-recency'
import {
  FavoriteFolderCreateForm,
  FavoriteFolderRow,
  FavoriteFolderSearchField
} from './FavoriteFolderPicker'
import { matchesFavoriteFolderSearch } from './favorite-folder-search'
import './favorite-dialog.css'

export function MoveToFolderDialog({
  accountId,
  workIds,
  folders,
  currentFolderId,
  scopeFolderIds,
  addOnly = false,
  workCount,
  busy,
  error,
  cancel,
  confirm
}: {
  accountId: string
  workIds: string[]
  folders: FavoriteFolder[]
  currentFolderId: string
  /**
   * Every folder the current view draws from (a drawer's own folder plus its
   * children). They are excluded as targets and moved out together.
   */
  scopeFolderIds?: string[]
  addOnly?: boolean
  workCount: number
  busy: boolean
  error: string
  cancel: () => void
  confirm: (addFolderIds: string[], removeFolderIds: string[]) => Promise<unknown>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [existingCounts, setExistingCounts] = useState<Record<string, number> | null>(null)
  const [membershipError, setMembershipError] = useState('')
  const [visitError, setVisitError] = useState('')
  const [folderVisits, setFolderVisits] = useState<Record<string, number>>({})
  const [folderCovers, setFolderCovers] = useState<Record<string, string>>({})
  const [folderSearch, setFolderSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [privateFolder, setPrivateFolder] = useState(true)
  const [createError, setCreateError] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [createdFolders, setCreatedFolders] = useState<FavoriteFolder[]>([])
  const excludedIds = useMemo(
    () => [...new Set(scopeFolderIds?.length ? scopeFolderIds : [currentFolderId])],
    [scopeFolderIds, currentFolderId]
  )
  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds])
  const targets = useMemo(
    () =>
      [
        ...createdFolders,
        ...folders.filter((folder) => !createdFolders.some((created) => created.id === folder.id))
      ].filter((folder) => addOnly || !excludedSet.has(folder.id)),
    [folders, addOnly, createdFolders, excludedSet]
  )
  const sortedTargets = useMemo(
    () => sortFavoriteFoldersForSelection(targets, folderVisits, existingCounts),
    [targets, folderVisits, existingCounts]
  )
  const normalizedSearch = folderSearch.trim().toLocaleLowerCase()
  const filteredTargets = normalizedSearch
    ? sortedTargets.filter((folder) => matchesFavoriteFolderSearch(folder.title, folderSearch))
    : sortedTargets
  const moving = busy || submitting || creatingFolder
  // Seeding "keep" checkboxes must happen once. Creating a folder mutates
  // `targets`, so a re-run keyed on the folder list would wipe the user's
  // selections (including the newly created folder).
  const selectionInitialized = useRef(false)
  const targetsRef = useRef(targets)
  targetsRef.current = targets

  useEffect(() => {
    try {
      setFolderVisits(readFavoriteFolderVisits(accountId))
      setFolderCovers(readFavoriteFolderCovers(accountId))
    } catch (error) {
      setVisitError(`读取收藏夹访问记录失败：${error instanceof Error ? error.message : '本地存储不可用。'}`)
    }
  }, [accountId])

  useEffect(() => {
    let current = true
    void call(window.mylike.invoke('favoriteFolderMemberships', { accountId, workIds })).then(
      (rows) => {
        if (current) {
          const counts = Object.fromEntries(rows.map((row) => [row.folderId, row.count]))
          setExistingCounts(counts)
          if (!addOnly && !selectionInitialized.current) {
            selectionInitialized.current = true
            setSelectedIds((ids) => [
              ...new Set([
                ...targetsRef.current
                  .filter((folder) => (counts[folder.id] ?? 0) > 0)
                  .map((folder) => folder.id),
                ...ids
              ])
            ])
          }
        }
      },
      (error: unknown) => {
        if (current)
          setMembershipError(
            error instanceof Error ? error.message : '读取收藏夹中的作品状态失败，请关闭后重试。'
          )
      }
    )
    return () => {
      current = false
    }
  }, [accountId, workIds, addOnly])

  const submit = async () => {
    if (!existingCounts || membershipError || moving) return
    const addFolderIds = targets
      .filter((folder) => selectedIds.includes(folder.id) && (existingCounts[folder.id] ?? 0) < workCount)
      .map((folder) => folder.id)
    const removeFolderIds = addOnly
      ? []
      : [
          ...new Set([
            ...targets
              .filter((folder) => !selectedIds.includes(folder.id) && (existingCounts[folder.id] ?? 0) > 0)
              .map((folder) => folder.id),
            ...excludedIds.filter((id) => id !== currentFolderId && !addFolderIds.includes(id))
          ])
        ]
    setSubmitting(true)
    try {
      await confirm(addFolderIds, removeFolderIds)
      // Record recency only after the change is submitted, so checking a
      // folder never re-sorts the list while the user is still choosing.
      try {
        recordFavoriteFolderVisits(accountId, addFolderIds)
      } catch (error) {
        setVisitError(
          `保存收藏夹访问记录失败：${error instanceof Error ? error.message : '本地存储不可用。'}`
        )
      }
    } finally {
      setSubmitting(false)
    }
  }

  const createFolder = async (event: FormEvent) => {
    event.preventDefault()
    const title = folderName.trim()
    if (!title || moving) return
    setCreatingFolder(true)
    setCreateError('')
    try {
      const folder = await call(
        window.mylike.invoke('favoriteFolderCreateLocal', {
          accountId,
          title,
          private: privateFolder
        })
      )
      setCreatedFolders((current) => [folder, ...current])
      setSelectedIds((ids) => [...new Set([...ids, folder.id])])
      setFolderName('')
      setFolderSearch('')
      setCreating(false)
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : '新建本地收藏夹失败。')
    } finally {
      setCreatingFolder(false)
    }
  }

  useEffect(() => {
    dialog.current?.showModal()
    return () => {
      if (dialog.current?.open) dialog.current.close()
    }
  }, [])

  return (
    <dialog
      ref={dialog}
      className={`favorite-dialog favorite-move-dialog${addOnly ? ' favorite-add-dialog' : ''}`}
      aria-labelledby="move-folder-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!moving) cancel()
      }}
      onClick={(event) => {
        // Match the playback favorite dialog: a click outside the dialog box
        // cancels the batch change. Native modals report the backdrop click on
        // the dialog element itself, so verify the pointer is outside the rect.
        const element = dialog.current
        if (!element || moving || event.target !== event.currentTarget) return
        const rect = element.getBoundingClientRect()
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          cancel()
      }}
    >
      <header className="favorite-dialog-heading">
        <h2 id="move-folder-title">{addOnly ? '添加到收藏夹' : '移动到其他收藏夹'}</h2>
        <button
          type="button"
          className="favorite-search-trigger"
          aria-label={searchOpen ? '关闭收藏夹搜索' : '搜索收藏夹'}
          aria-pressed={searchOpen}
          disabled={moving}
          onClick={() => {
            if (searchOpen) setFolderSearch('')
            setSearchOpen(!searchOpen)
          }}
        >
          <Search size={16} />
        </button>
        <button
          type="button"
          className="favorite-create-trigger"
          disabled={moving}
          onClick={() => {
            setCreating((value) => !value)
            setCreateError('')
          }}
        >
          <PlusCircle size={16} />
          新建
        </button>
        <button
          type="button"
          className="favorite-close"
          aria-label={addOnly ? '关闭添加到收藏夹' : '关闭移动到其他收藏夹'}
          disabled={moving}
          onClick={cancel}
        >
          <X size={18} />
        </button>
      </header>
      {searchOpen && (
        <FavoriteFolderSearchField
          value={folderSearch}
          onChange={setFolderSearch}
          onClose={() => setSearchOpen(false)}
          disabled={moving}
        />
      )}
      {creating && (
        <FavoriteFolderCreateForm
          name={folderName}
          onNameChange={setFolderName}
          secret={privateFolder}
          onSecretChange={setPrivateFolder}
          nameLabel="新收藏夹名称"
          submitLabel="创建并添加"
          pendingLabel="正在创建…"
          pending={creatingFolder}
          disabled={moving && !creatingFolder}
          onSubmit={(event) => void createFolder(event)}
          onCancel={() => {
            setCreating(false)
            setFolderName('')
            setCreateError('')
          }}
        />
      )}
      <div
        className="favorite-folder-list"
        aria-label={addOnly ? '可添加的收藏夹' : '其他收藏夹'}
        aria-busy={moving || existingCounts === null}
      >
        {filteredTargets.length ? (
          filteredTargets.map((folder) => {
            const existing = existingCounts?.[folder.id] ?? 0
            const existingLabel =
              workCount === 1
                ? '已存在'
                : existing >= workCount
                  ? `已含全部 ${existing} 条`
                  : `已含 ${existing}/${workCount} 条`
            return (
              <FavoriteFolderRow
                key={folder.id}
                folder={folder}
                coverUrl={folderCovers[folder.id]}
                badge={existing > 0 ? existingLabel : undefined}
                hint={
                  existing
                    ? addOnly
                      ? '所选作品已在该收藏夹中，不会重复添加'
                      : '所选作品已在该收藏夹中的数量；取消勾选可移除'
                    : undefined
                }
                checkboxLabel={
                  addOnly
                    ? existing >= workCount
                      ? workCount === 1
                        ? `已存在 ${folder.title}`
                        : `已含全部 ${folder.title}`
                      : `加入 ${folder.title}`
                    : `${existing > 0 ? '从' : '加入'} ${folder.title}`
                }
                className="favorite-writeback-row"
                checked={selectedIds.includes(folder.id)}
                disabled={
                  moving ||
                  existingCounts === null ||
                  !!membershipError ||
                  (addOnly && (existingCounts[folder.id] ?? 0) >= workCount)
                }
                onToggle={(checked) =>
                  setSelectedIds((ids) =>
                    checked ? [...new Set([...ids, folder.id])] : ids.filter((id) => id !== folder.id)
                  )
                }
              />
            )
          })
        ) : normalizedSearch ? (
          <p className="favorite-search-empty" role="status">
            没有找到匹配的收藏夹。
          </p>
        ) : (
          <p className="favorite-writeback-empty">
            {addOnly ? '还没有收藏夹，请先创建或同步收藏夹。' : '还没有其他收藏夹，可先新建收藏夹后再移动。'}
          </p>
        )}
      </div>
      {createError && (
        <div className="favorite-error" role="alert">
          {createError}
        </div>
      )}
      {membershipError && (
        <div className="favorite-error" role="alert">
          无法读取收藏夹中的作品状态，未执行更改：{membershipError}
        </div>
      )}
      {visitError && (
        <div className="favorite-error" role="alert">
          {visitError}
        </div>
      )}
      {error && (
        <div className="favorite-error" role="alert">
          {error}
        </div>
      )}
      <button
        type="button"
        className="favorite-save"
        disabled={
          moving ||
          existingCounts === null ||
          !!membershipError ||
          (addOnly
            ? !targets.some(
                (folder) => selectedIds.includes(folder.id) && (existingCounts[folder.id] ?? 0) < workCount
              )
            : false)
        }
        onClick={() => void submit()}
      >
        {moving
          ? addOnly
            ? '正在添加…'
            : '正在更新…'
          : addOnly
            ? `添加 ${workCount} 条作品`
            : `更新 ${workCount} 条作品的收藏夹`}
      </button>
    </dialog>
  )
}
