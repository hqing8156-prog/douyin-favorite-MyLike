import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Pencil, Trash2, X } from 'lucide-react'
import { MAX_BATCH_SIZE, type FavoriteFolder } from '../../shared/contracts'
import { ConfirmDialog } from './ConfirmDialog'
import { call, type Perform } from './api'
import './favorite-dialog.css'

export function FavoriteFolderManagementDialog({
  accountId,
  folder,
  initialAction,
  busy,
  error,
  perform,
  close,
  notice
}: {
  accountId: string
  folder: FavoriteFolder
  initialAction: 'edit' | 'delete'
  busy: boolean
  error: string
  perform: Perform
  close: () => void
  notice: (message: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(folder.title)
  const [confirmDelete, setConfirmDelete] = useState(initialAction === 'delete')
  const [keepInDefault, setKeepInDefault] = useState(true)
  const cloudLinked = !!folder.remoteId && !folder.localOnly

  // Only one modal stays open: the management panel steps aside while the
  // delete confirmation is shown, and comes back if the user cancels.
  useEffect(() => {
    const node = dialog.current
    if (!node) return
    if (confirmDelete) {
      setKeepInDefault(true)
      if (node.open) node.close()
    } else if (!node.open) node.showModal()
  }, [confirmDelete])
  useEffect(
    () => () => {
      if (dialog.current?.open) dialog.current.close()
    },
    []
  )

  const rename = async (event: FormEvent) => {
    event.preventDefault()
    const title = name.trim()
    if (!title || title === folder.title) return
    const command = folder.managedLocally ? 'favoriteFolderEditLocal' : 'favoriteFolderRenameCloud'
    const succeeded = await perform('改名收藏夹', async () => {
      await call(window.mylike.invoke(command, { accountId, folderId: folder.id, title }))
    })
    if (succeeded) {
      notice(`收藏夹已改名为“${title}”。${cloudLinked ? '云端名称已同步更新。' : '更改仅保存在本机。'}`)
      close()
    }
  }

  const remove = async () => {
    let workIds: string[] = []
    if (!keepInDefault) {
      try {
        workIds = await call(
          window.mylike.invoke('favoriteFolderWorkIds', { accountId, folderId: folder.id })
        )
      } catch (error) {
        notice(`读取收藏夹内作品失败：${error instanceof Error ? error.message : '请稍后重试。'}`)
        return
      }
    }
    const command = cloudLinked ? 'favoriteFolderDeleteCloud' : 'favoriteFolderDeleteLocal'
    const succeeded = await perform('删除收藏夹', async () => {
      await call(window.mylike.invoke(command, { accountId, folderId: folder.id }))
    })
    if (!succeeded) return
    close()
    const base = cloudLinked
      ? `已删除云端收藏夹“${folder.title}”。`
      : `已删除本地收藏夹“${folder.title}”。`
    if (keepInDefault || !workIds.length) {
      notice(keepInDefault ? `${base}其中作品仍保留在默认收藏列表中。` : base)
      return
    }
    const batch = workIds.slice(0, MAX_BATCH_SIZE)
    const leftover = workIds.length - batch.length
    try {
      await call(
        window.mylike.invoke('unlikeStart', {
          accountId,
          workIds: batch,
          source: 'favorites',
          mode: 'batch'
        })
      )
      notice(
        `${base}已开始取消其中 ${batch.length} 条作品的收藏，可在任务页查看进度。` +
          (leftover > 0 ? `另有 ${leftover} 条超过单次 ${MAX_BATCH_SIZE} 条上限，未处理。` : '')
      )
    } catch (error) {
      notice(
        `${base}取消收藏任务未启动：${error instanceof Error ? error.message : '请稍后重试。'}`
      )
    }
  }

  return (
    <>
      <dialog
        ref={dialog}
        className="favorite-dialog local-folders-dialog favorite-folder-management-dialog"
        aria-labelledby="folder-management-title"
        onCancel={(event) => {
          event.preventDefault()
          if (!busy) close()
        }}
      >
        <header className="favorite-dialog-heading">
          <h2 id="folder-management-title">管理收藏夹</h2>
          <button
            type="button"
            className="favorite-close"
            aria-label="关闭收藏夹管理"
            disabled={busy}
            onClick={close}
          >
            <X size={18} />
          </button>
        </header>
        <form className="favorite-create-form" onSubmit={(event) => void rename(event)}>
          <label htmlFor="managed-folder-name">收藏夹名称</label>
          <input
            id="managed-folder-name"
            aria-label="收藏夹名称"
            maxLength={30}
            value={name}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
          <div className="local-folder-form-actions">
            <button type="submit" disabled={busy || !name.trim() || name.trim() === folder.title}>
              <Pencil size={14} />
              保存名称
            </button>
            <button
              type="button"
              className="danger-button"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} />
              删除收藏夹
            </button>
          </div>
          {error && (
            <p className="favorite-error" role="alert">
              {error}
            </p>
          )}
        </form>
      </dialog>
      {confirmDelete && (
        <ConfirmDialog
          title={cloudLinked ? '删除云端收藏夹' : '删除本地收藏夹'}
          busy={busy}
          confirmLabel={cloudLinked ? '确认删除云端收藏夹' : '确认删除本地收藏夹'}
          cancel={() => (initialAction === 'delete' ? close() : setConfirmDelete(false))}
          confirm={() => void remove()}
        >
          <p>
            确定删除“{folder.title}”及其 {folder.localCount} 条夹内关联吗？
            {cloudLinked ? '此操作会删除抖音云端收藏夹。' : '此操作仅删除本机收藏夹。'}
          </p>
          <p>
            <label className="delete-keep-default">
              <input
                type="checkbox"
                checked={keepInDefault}
                disabled={busy}
                onChange={(event) => setKeepInDefault(event.target.checked)}
              />
              删除后作品仍保留在默认收藏中
            </label>
          </p>
          {!keepInDefault && (
            <p className="delete-unfavorite-warning">
              不勾选：将同时取消夹内作品在抖音的收藏，从默认收藏及所有收藏夹中移除。
            </p>
          )}
          {error && (
            <p className="task-error" role="alert">
              {error}
            </p>
          )}
        </ConfirmDialog>
      )}
    </>
  )
}
