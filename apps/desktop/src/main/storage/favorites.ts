import type { DatabaseSync } from 'node:sqlite'
import type {
  FavoritesTask,
  FavoriteFolder,
  FavoriteDrawer,
  FavoriteDrawerChild,
  LocalMediaFolderEntry,
  LocalMediaWorkEntry,
  PendingFavoriteWrite,
  Work
} from '../../shared/contracts'
import { AppError } from '../errors'
import { keptCoverUrl } from '../../shared/media-url'
import { randomUUID } from 'node:crypto'
import { FavoriteState } from './favorite-state'
import type { ScannedLocalWork } from '../local-media'

export const favoritesMigration = `
ALTER TABLE playback_queues ADD COLUMN source TEXT NOT NULL DEFAULT 'likes';
CREATE TABLE saved_items(accountId TEXT NOT NULL REFERENCES accounts(id),workId TEXT NOT NULL REFERENCES works(id),firstSeen INTEGER NOT NULL,PRIMARY KEY(accountId,workId));
CREATE INDEX saved_items_work ON saved_items(workId);
CREATE TABLE saved_folders(accountId TEXT NOT NULL REFERENCES accounts(id),id TEXT NOT NULL,title TEXT NOT NULL,remoteCount INTEGER NOT NULL,seenRun TEXT NOT NULL,PRIMARY KEY(accountId,id));
CREATE TABLE saved_members(accountId TEXT NOT NULL,folderId TEXT NOT NULL,workId TEXT NOT NULL,seenRun TEXT NOT NULL,PRIMARY KEY(accountId,folderId,workId),FOREIGN KEY(accountId,folderId) REFERENCES saved_folders(accountId,id) ON DELETE CASCADE,FOREIGN KEY(accountId,workId) REFERENCES saved_items(accountId,workId) ON DELETE CASCADE);
CREATE INDEX saved_members_work ON saved_members(workId);
CREATE TABLE saved_tasks(accountId TEXT PRIMARY KEY REFERENCES accounts(id),id TEXT NOT NULL UNIQUE,stage TEXT NOT NULL,folderId TEXT,cursor TEXT NOT NULL,status TEXT NOT NULL,pages INTEGER NOT NULL DEFAULT 0,received INTEGER NOT NULL DEFAULT 0,added INTEGER NOT NULL DEFAULT 0,reason TEXT,errorCode TEXT,updatedAt INTEGER NOT NULL);
CREATE TABLE saved_jobs(taskId TEXT NOT NULL REFERENCES saved_tasks(id) ON DELETE CASCADE,folderId TEXT NOT NULL,position INTEGER NOT NULL,cursor TEXT NOT NULL DEFAULT '0',completed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(taskId,folderId));
CREATE TABLE saved_cursors(taskId TEXT NOT NULL REFERENCES saved_tasks(id) ON DELETE CASCADE,scope TEXT NOT NULL,cursor TEXT NOT NULL,PRIMARY KEY(taskId,scope,cursor));
PRAGMA user_version=6;
`
export type FavoritesPage = {
  accountId: string
  taskId: string
  remoteId: string
  stage: FavoritesTask['stage']
  folderId: string | null
  requestCursor: string
  cursor: string
  hasMore: boolean
  items?: Work[]
  folders?: Omit<FavoriteFolder, 'localCount'>[]
  mode?: 'sync' | 'update'
  skipped?: { position: number; workId?: string }[]
  received?: number
  incomplete?: boolean
  checkpointCursor?: string
  traversedCursors?: string[]
  /** Cloud writeback is enabled, so the favorites list mirrors the cloud. */
  syncFavorites?: boolean
}
/** Parent directory of a Windows or POSIX folder path; null at a drive root. */
export function parentFolderPath(folderPath: string): string | null {
  const trimmed = folderPath.replace(/[\\/]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  if (index <= 0) return null
  const parent = trimmed.slice(0, index)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent
}
function parseStoredPaths(value: string | null): string[] {
  if (!value) return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}
function storedWorkFiles(
  kind: string,
  videoPath: string | null,
  videoPaths: string | null,
  imagePaths: string | null,
  textPath: string | null
): string[] {
  if (kind === 'video') {
    const paths = parseStoredPaths(videoPaths)
    return paths.length ? paths : videoPath ? [videoPath] : []
  }
  if (kind === 'text') return textPath ? [textPath] : []
  return parseStoredPaths(imagePaths)
}
function scannedWorkFiles(work: ScannedLocalWork): string[] {
  if (work.kind === 'video') return work.videoPaths ?? (work.videoPath ? [work.videoPath] : [])
  if (work.kind === 'text') return work.textPath ? [work.textPath] : []
  return work.imagePaths ?? []
}
/** A local text work has no picture of its own; Folio stamps a book cover for it. */
function scannedWorkCoverUrl(kind: ScannedLocalWork['kind'], workId: string): string | null {
  return kind === 'text' ? null : `mylike://local/cover/${workId}`
}
export class FavoritesStore {
  private readonly state: FavoriteState
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(action: () => T) => T
  ) {
    this.state = new FavoriteState(db)
    const columns = new Set(
      (db.prepare('PRAGMA table_info(favorite_folder_links)').all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    if (!columns.has('managedLocally'))
      db.exec('ALTER TABLE favorite_folder_links ADD COLUMN managedLocally INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('localTitle')) db.exec('ALTER TABLE favorite_folder_links ADD COLUMN localTitle TEXT')
    if (!columns.has('hiddenLocally'))
      db.exec('ALTER TABLE favorite_folder_links ADD COLUMN hiddenLocally INTEGER NOT NULL DEFAULT 0')
    // Local-media folders (imported from disk) never take part in cloud writeback.
    if (!columns.has('localMedia'))
      db.exec('ALTER TABLE favorite_folder_links ADD COLUMN localMedia INTEGER NOT NULL DEFAULT 0')
    const folderOverrideColumns = new Set(
      (db.prepare('PRAGMA table_info(favorite_folder_overrides)').all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    if (!folderOverrideColumns.has('synced'))
      db.exec('ALTER TABLE favorite_folder_overrides ADD COLUMN synced INTEGER NOT NULL DEFAULT 0')
    const memberOverrideColumns = new Set(
      (db.prepare('PRAGMA table_info(favorite_member_overrides)').all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    if (!memberOverrideColumns.has('synced'))
      db.exec('ALTER TABLE favorite_member_overrides ADD COLUMN synced INTEGER NOT NULL DEFAULT 0')
    if (!memberOverrideColumns.has('updatedAt'))
      db.exec('ALTER TABLE favorite_member_overrides ADD COLUMN updatedAt INTEGER NOT NULL DEFAULT 0')
    const folderColumns = new Set(
      (db.prepare('PRAGMA table_info(saved_folders)').all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    // Timestamps let a sync merge local intent with cloud changes instead of
    // simply overwriting one side with the other.
    if (!folderColumns.has('syncedAt'))
      db.exec('ALTER TABLE saved_folders ADD COLUMN syncedAt INTEGER NOT NULL DEFAULT 0')
    // Cloud works actually returned by the latest folder listing; NULL until
    // the folder is checked. remoteCount stays the platform folder total.
    if (!folderColumns.has('remoteReadCount'))
      db.exec('ALTER TABLE saved_folders ADD COLUMN remoteReadCount INTEGER')
    db.prepare(
      "UPDATE favorite_folder_links SET managedLocally=1 WHERE managedLocally=0 AND (localOnly=1 OR localId LIKE 'local-%')"
    ).run()
    db.prepare(
      'INSERT OR IGNORE INTO favorite_folder_links(accountId,localId,remoteId,localOnly) SELECT accountId,id,id,0 FROM saved_folders'
    ).run()
    // A folder whose cloud listing came back empty while local cloud-backed
    // works were still visible must come back empty once more before the empty
    // reply is accepted. Older rows default to 0 (no confirmation yet).
    const jobMetaColumns = new Set(
      (db.prepare('PRAGMA table_info(saved_job_meta)').all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    if (!jobMetaColumns.has('emptyConfirm'))
      db.exec('ALTER TABLE saved_job_meta ADD COLUMN emptyConfirm INTEGER NOT NULL DEFAULT 0')
    // A single-folder sync only revisits one folder; other jobs keep their state.
    const taskColumns = new Set(
      (db.prepare('PRAGMA table_info(saved_tasks)').all() as { name: string }[]).map(
        (column) => column.name
      )
    )
    if (!taskColumns.has('targetFolderId'))
      db.exec('ALTER TABLE saved_tasks ADD COLUMN targetFolderId TEXT')
    // A resumed task could previously persist `stage='folder'` without a folder
    // id. Requesting folder items without `collects_id` is rejected by the
    // platform (status_code 4), so restore such tasks to the folder-list stage.
    db.prepare(
      "UPDATE saved_tasks SET stage='folders',folderId=NULL,cursor='0',status='paused',reason='收藏夹任务阶段无效，已重置为重新同步收藏夹列表。',errorCode='STAGE_INVALID',updatedAt=? WHERE stage='folder' AND folderId IS NULL AND status<>'completed'"
    ).run(Date.now())
  }
  task(accountId: string, mode: 'sync' | 'update' = 'sync'): FavoritesTask | null {
    if (mode === 'update') {
      const row = this.db.prepare('SELECT * FROM saved_updates WHERE accountId=?').get(accountId)
      return row
        ? ({
            ...row,
            mode,
            stage: 'all',
            folderId: null,
            folderTitle: null,
            foldersTotal: 0,
            foldersDone: 0,
            foldersDeferred: 0
          } as unknown as FavoritesTask)
        : null
    }
    const row = this.db.prepare('SELECT * FROM saved_tasks WHERE accountId=?').get(accountId)
    if (!row) return null
    const meta = this.state.ensure(String(row.id))
    const counts = this.db
      .prepare(
        'SELECT count(*) AS foldersTotal,coalesce(sum(j.completed),0) AS foldersDone,coalesce(sum(m.deferred),0) AS foldersDeferred FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) WHERE taskId=?'
      )
      .get(row.id!)!
    const issues = this.db
      .prepare(
        'SELECT j.folderId,coalesce(f.title,j.folderId) AS title,m.reason,m.errorCode FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) LEFT JOIN saved_folders f ON f.accountId=? AND f.id=j.folderId WHERE j.taskId=? AND m.deferred=1 ORDER BY j.position'
      )
      .all(accountId, row.id!)
    const folderTitle = row.folderId
      ? String(
          this.db
            .prepare(
              `SELECT coalesce(f.title,l.localTitle,l.remoteId) AS title
              FROM favorite_folder_links l
              LEFT JOIN saved_folders f ON f.accountId=l.accountId AND f.id=l.localId
              WHERE l.accountId=? AND l.remoteId=?`
            )
            .get(accountId, row.folderId)?.title ?? row.folderId
        )
      : null
    return {
      ...row,
      ...counts,
      folderTitle,
      incomplete: meta.incomplete,
      skipped: meta.skipped,
      status: meta.partial ? 'partial' : row.status,
      mode,
      issues
    } as unknown as FavoritesTask
  }
  private memberRun(accountId: string, folderId: string): string {
    return String(
      this.db
        .prepare(
          "SELECT coalesce(nullif(j.scanId,''),t.id) AS marker FROM saved_tasks t LEFT JOIN saved_job_meta j ON j.taskId=t.id AND j.folderId=? WHERE t.accountId=?"
        )
        .get(folderId, accountId)?.marker ?? 'manual'
    )
  }
  /**
   * Local folder records, excluding pure local containers created for a
   * drawer: those are grouping helpers only, never shown as favorite folders
   * and never written back to the cloud. Callers that manage drawers pass
   * includeContainers=true.
   */
  folders(accountId: string, includeContainers = false): FavoriteFolder[] {
    const folders = this.db
      .prepare(
        `SELECT f.id,l.remoteId,l.localOnly,l.managedLocally,l.localMedia,
        coalesce(l.localTitle,f.title) AS title,f.remoteCount,f.remoteReadCount,l.isPrivate AS isPrivate,
        (SELECT count(*) FROM saved_members m WHERE m.accountId=f.accountId AND m.folderId=f.id) AS localCount,
        (SELECT count(*) FROM saved_members m JOIN works w ON w.id=m.workId
          WHERE m.accountId=f.accountId AND m.folderId=f.id AND w.unavailableAt IS NULL) AS visibleLocalCount,
        (SELECT k.coverUrl FROM saved_members m JOIN works k ON k.id=m.workId
          WHERE m.accountId=f.accountId AND m.folderId=f.id AND nullif(trim(k.coverUrl),'') IS NOT NULL
          ORDER BY m.rowid DESC LIMIT 1) AS coverUrl,
        (SELECT count(*) FROM favorite_write_ops w
          WHERE w.accountId=f.accountId AND w.folderId=f.id) +
        (SELECT count(*) FROM favorite_member_overrides o
          WHERE o.accountId=f.accountId AND o.folderId=f.id AND o.desired=1 AND o.synced=0)
          AS pendingWrites
        FROM saved_folders f LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
        LEFT JOIN favorite_drawers d ON d.accountId=f.accountId AND d.folderId=f.id AND d.container=1
        WHERE f.accountId=? AND coalesce(l.hiddenLocally,0)=0${
          includeContainers ? '' : ' AND d.folderId IS NULL AND coalesce(l.localMedia,0)=0'
        } ORDER BY title,f.id`
      )
      .all(accountId) as unknown as {
      id: string
      remoteId: string | null
      localOnly: number | null
      managedLocally: number | null
      localMedia: number | null
      isPrivate: number | null
      title: string
      remoteCount: number
      remoteReadCount: number | null
      localCount: number
      visibleLocalCount: number
      pendingWrites: number
      private?: boolean
      coverUrl?: string | null
    }[]
    return folders.map((folder) => ({
      ...folder,
      remoteId: folder.remoteId ?? null,
      localOnly: !!folder.localOnly,
      managedLocally: !!folder.managedLocally,
      localMedia: !!folder.localMedia,
      remoteReadCount: folder.remoteReadCount ?? null,
      visibleLocalCount: folder.visibleLocalCount,
      pendingWrites: folder.pendingWrites,
      private: !!folder.isPrivate
    }))
  }
  hiddenRemoteFolderIds(accountId: string): string[] {
    return (
      this.db
        .prepare(
          'SELECT remoteId FROM favorite_folder_links WHERE accountId=? AND hiddenLocally=1 AND remoteId IS NOT NULL'
        )
        .all(accountId) as { remoteId: string }[]
    ).map(({ remoteId }) => remoteId)
  }
  localFolderCreate(input: {
    accountId: string
    remoteId: string
    id: string
    title: string
    private: boolean
    queueWrite: boolean
  }): FavoriteFolder {
    return this.transaction(() => {
      if (input.remoteId) this.verifyIdentity(input.accountId, input.remoteId)
      if (this.folders(input.accountId).some((folder) => folder.title === input.title))
        throw new AppError('FOLDER_EXISTS', '已有同名收藏夹，请直接选择。')
      const run = this.task(input.accountId)?.id ?? 'manual'
      this.db
        .prepare('INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)')
        .run(input.accountId, input.id, input.title, run)
      this.db
        .prepare(
          'INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally) VALUES(?,?,NULL,1,?,1)'
        )
        .run(input.accountId, input.id, +input.private)
      if (input.queueWrite)
        this.queue(input.accountId, 'folder-create', input.id, '', input.title, input.private)
      return {
        id: input.id,
        remoteId: null,
        localOnly: true,
        managedLocally: true,
        title: input.title,
        remoteCount: 0,
        localCount: 0,
        private: input.private
      }
    })
  }
  localFolderEdit(input: { accountId: string; folderId: string; title: string }): FavoriteFolder {
    return this.transaction(() => {
      const folder = this.folders(input.accountId).find((entry) => entry.id === input.folderId)
      if (!folder?.managedLocally)
        throw new AppError('LOCAL_FOLDER_ONLY', '只有本地创建的收藏夹可以在本机改名。')
      if (
        this.folders(input.accountId).some(
          (entry) => entry.id !== input.folderId && entry.title === input.title
        )
      )
        throw new AppError('FOLDER_EXISTS', '已有同名收藏夹，请选择其他名称。')
      this.db
        .prepare('UPDATE saved_folders SET title=? WHERE accountId=? AND id=?')
        .run(input.title, input.accountId, input.folderId)
      this.db
        .prepare('UPDATE favorite_folder_links SET localTitle=? WHERE accountId=? AND localId=?')
        .run(input.title, input.accountId, input.folderId)
      this.db
        .prepare(
          "UPDATE favorite_write_ops SET title=? WHERE accountId=? AND folderId=? AND kind='folder-create'"
        )
        .run(input.title, input.accountId, input.folderId)
      return this.folders(input.accountId).find((entry) => entry.id === input.folderId)!
    })
  }
  cloudFolderEdit(input: { accountId: string; folderId: string; title: string }): FavoriteFolder {
    return this.transaction(() => {
      const folders = this.folders(input.accountId)
      const folder = folders.find((entry) => entry.id === input.folderId)
      if (!folder?.remoteId || folder.localOnly || folder.managedLocally)
        throw new AppError('FOLDER_CHANGED', '云端收藏夹已变化，请重新读取。')
      if (folders.some((entry) => entry.id !== input.folderId && entry.title === input.title))
        throw new AppError('FOLDER_EXISTS', '已有同名收藏夹，请选择其他名称。')
      this.db
        .prepare('UPDATE saved_folders SET title=? WHERE accountId=? AND id=?')
        .run(input.title, input.accountId, input.folderId)
      return this.folders(input.accountId).find((entry) => entry.id === input.folderId)!
    })
  }
  cloudFolderDelete(input: { accountId: string; folderId: string }): {
    folderId: string
    title: string
    localCount: number
  } {
    return this.transaction(() => {
      const folder = this.folders(input.accountId).find((entry) => entry.id === input.folderId)
      if (!folder?.remoteId || folder.localOnly)
        throw new AppError('FOLDER_CHANGED', '云端收藏夹已变化，请重新读取。')
      const result = { folderId: folder.id, title: folder.title, localCount: folder.localCount }
      this.db
        .prepare('DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      this.db
        .prepare('DELETE FROM favorite_folder_overrides WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      this.db
        .prepare('DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      this.db
        .prepare('UPDATE favorite_folder_links SET hiddenLocally=1 WHERE accountId=? AND localId=?')
        .run(input.accountId, input.folderId)
      this.db
        .prepare('DELETE FROM saved_members WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      return result
    })
  }
  /**
   * Aligns the local folder list with the cloud listing the caller just read.
   * A linked folder the platform no longer has is dropped when nothing local
   * depends on it, or converted to a local-only folder otherwise so its works
   * stay and a later writeback recreates the cloud folder. Sync jobs are left
   * alone: the folder-list stage of the next sync prunes orphans, and deleting
   * them here could strand a paused task's current folder.
   */
  reconcileFolders(input: { accountId: string; liveRemoteIds: string[] }): {
    removed: number
    unlinked: number
  } {
    return this.transaction(() => {
      const live = new Set(input.liveRemoteIds)
      let removed = 0
      let unlinked = 0
      for (const folder of this.folders(input.accountId)) {
        if (folder.localOnly || !folder.remoteId || live.has(folder.remoteId)) continue
        if (folder.localCount === 0 && (folder.pendingWrites ?? 0) === 0) {
          this.removeFolderRecord(input.accountId, folder)
          removed++
        } else {
          this.unlinkFolderRecord(input.accountId, folder)
          unlinked++
        }
      }
      return { removed, unlinked }
    })
  }
  private removeFolderRecord(accountId: string, folder: FavoriteFolder): void {
    for (const table of ['favorite_write_ops', 'favorite_folder_overrides', 'favorite_member_overrides'])
      this.db.prepare(`DELETE FROM ${table} WHERE accountId=? AND folderId=?`).run(accountId, folder.id)
    this.db
      .prepare('DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?')
      .run(accountId, folder.id)
    // Deleting the folder row cascades saved_members and saved_scan_members.
    this.db.prepare('DELETE FROM saved_folders WHERE accountId=? AND id=?').run(accountId, folder.id)
  }
  private unlinkFolderRecord(accountId: string, folder: FavoriteFolder): void {
    // Keep the local works; the folder is now local-only (no cloud icon) and
    // the next writeback creates a fresh cloud folder with the same title.
    this.db
      .prepare(
        'UPDATE favorite_folder_links SET localOnly=1,remoteId=NULL,managedLocally=1 WHERE accountId=? AND localId=?'
      )
      .run(accountId, folder.id)
    this.db
      .prepare('UPDATE saved_folders SET remoteCount=0 WHERE accountId=? AND id=?')
      .run(accountId, folder.id)
    // Member writes queued for the dead cloud folder would run before the
    // fresh folder-create that the next writeback stages, and fail with
    // FOLDER_UNSYNCED. Drop them; staging re-queues every local member after
    // the create.
    this.db
      .prepare(
        "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=? AND kind IN ('folder-add','folder-remove')"
      )
      .run(accountId, folder.id)
  }
  localFolderDelete(input: { accountId: string; folderId: string }): {
    folderId: string
    title: string
    localCount: number
  } {
    return this.transaction(() => {
      const folder = this.folders(input.accountId).find((entry) => entry.id === input.folderId)
      if (!folder?.managedLocally)
        throw new AppError('LOCAL_FOLDER_ONLY', '只有本地创建的收藏夹可以在本机删除。')
      const result = {
        folderId: folder.id,
        title: folder.title,
        localCount: folder.localCount
      }
      this.db
        .prepare('DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      this.db
        .prepare('DELETE FROM favorite_folder_overrides WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      this.db
        .prepare('DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.folderId)
      if (folder.remoteId && !folder.localOnly) {
        this.db
          .prepare('UPDATE favorite_folder_links SET hiddenLocally=1 WHERE accountId=? AND localId=?')
          .run(input.accountId, input.folderId)
        this.db
          .prepare('DELETE FROM saved_members WHERE accountId=? AND folderId=?')
          .run(input.accountId, input.folderId)
      } else {
        this.db
          .prepare('DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?')
          .run(input.accountId, input.folderId)
        this.db
          .prepare('DELETE FROM saved_folders WHERE accountId=? AND id=?')
          .run(input.accountId, input.folderId)
      }
      return result
    })
  }
  private isDrawer(accountId: string, folderId: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM favorite_drawers WHERE accountId=? AND folderId=?')
      .get(accountId, folderId)
  }
  private drawerOwner(accountId: string, folderId: string): string | null {
    const row = this.db
      .prepare('SELECT drawerId FROM favorite_drawer_members WHERE accountId=? AND folderId=?')
      .get(accountId, folderId) as { drawerId: string } | undefined
    return row?.drawerId ?? null
  }
  private drawerChildren(accountId: string, drawerId: string): FavoriteDrawerChild[] {
    const rows = this.db
      .prepare(
        `SELECT m.folderId AS id,
        coalesce(l.localTitle,f.title) AS title,
        l.localOnly AS localOnly,
        (SELECT count(*) FROM saved_members s WHERE s.accountId=m.accountId AND s.folderId=m.folderId) AS localCount,
        (SELECT k.coverUrl FROM saved_members s JOIN works k ON k.id=s.workId
          WHERE s.accountId=m.accountId AND s.folderId=m.folderId AND nullif(trim(k.coverUrl),'') IS NOT NULL
          ORDER BY s.rowid DESC LIMIT 1) AS coverUrl,
        (SELECT w.title FROM saved_members s JOIN works w ON w.id=s.workId
          WHERE s.accountId=m.accountId AND s.folderId=m.folderId AND w.mediaType='text'
          ORDER BY s.rowid DESC LIMIT 1) AS textTitle,
        (SELECT w.author FROM saved_members s JOIN works w ON w.id=s.workId
          WHERE s.accountId=m.accountId AND s.folderId=m.folderId AND w.mediaType='text'
          ORDER BY s.rowid DESC LIMIT 1) AS textAuthor
        FROM favorite_drawer_members m
        JOIN saved_folders f ON f.accountId=m.accountId AND f.id=m.folderId
        LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
        WHERE m.accountId=? AND m.drawerId=? AND coalesce(l.hiddenLocally,0)=0
        ORDER BY m.position, f.title, f.id`
      )
      .all(accountId, drawerId) as unknown as {
      id: string
      title: string
      localOnly: number | null
      localCount: number
      coverUrl: string | null
      textTitle: string | null
      textAuthor: string | null
    }[]
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      localCount: row.localCount,
      localOnly: !!row.localOnly,
      coverUrl: row.coverUrl ?? null,
      textCover: row.textTitle ? { title: row.textTitle, author: row.textAuthor ?? '' } : null
    }))
  }
  drawers(accountId: string): FavoriteDrawer[] {
    const rows = this.db
      .prepare(
        `SELECT d.folderId AS id, coalesce(l.localTitle,f.title) AS title,
        d.localMedia AS localMedia,
        d.container AS container,
        s.kind AS sourceKind, s.sourceId AS sourceId,
        (SELECT w.title FROM saved_members m JOIN works w ON w.id=m.workId
          WHERE m.accountId=d.accountId AND m.folderId=d.folderId AND w.mediaType='text'
          ORDER BY m.rowid DESC LIMIT 1) AS textTitle,
        (SELECT w.author FROM saved_members m JOIN works w ON w.id=m.workId
          WHERE m.accountId=d.accountId AND m.folderId=d.folderId AND w.mediaType='text'
          ORDER BY m.rowid DESC LIMIT 1) AS textAuthor
        FROM favorite_drawers d
        JOIN saved_folders f ON f.accountId=d.accountId AND f.id=d.folderId
        LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
        LEFT JOIN favorite_drawer_sources s ON s.accountId=d.accountId AND s.drawerId=d.folderId
        WHERE d.accountId=? AND coalesce(l.hiddenLocally,0)=0
        ORDER BY d.position, d.createdAt, f.title, f.id`
      )
      .all(accountId) as unknown as {
      id: string
      title: string
      localMedia: number | null
      container: number | null
      sourceKind: string | null
      sourceId: string | null
      textTitle: string | null
      textAuthor: string | null
    }[]
    return rows.map((row) => {
      const children = this.drawerChildren(accountId, row.id)
      const ids = [row.id, ...children.map((child) => child.id)]
      const placeholders = ids.map(() => '?').join(',')
      const totalCount = Number(
        (
          this.db
            .prepare(
              `SELECT count(DISTINCT workId) AS n FROM saved_members WHERE accountId=? AND folderId IN (${placeholders})`
            )
            .get(accountId, ...ids) as { n: number }
        ).n
      )
      const ownCount = Number(
        (
          this.db
            .prepare(
              `SELECT count(*) AS n FROM saved_members m
              WHERE m.accountId=? AND m.folderId=?
                AND NOT EXISTS (
                  SELECT 1 FROM favorite_drawer_members d
                  JOIN saved_members c ON c.accountId=d.accountId AND c.workId=m.workId AND c.folderId=d.folderId
                  WHERE d.accountId=m.accountId AND d.drawerId=m.folderId
                )`
            )
            .get(accountId, row.id) as { n: number }
        ).n
      )
      const coverUrl =
        (
          this.db
            .prepare(
              `SELECT k.coverUrl FROM saved_members m JOIN works k ON k.id=m.workId
              WHERE m.accountId=? AND m.folderId IN (${placeholders}) AND nullif(trim(k.coverUrl),'') IS NOT NULL
              ORDER BY m.rowid DESC LIMIT 1`
            )
            .get(accountId, ...ids) as { coverUrl: string } | undefined
        )?.coverUrl ?? null
      const ownCoverUrl =
        (
          this.db
            .prepare(
              `SELECT k.coverUrl FROM saved_members m JOIN works k ON k.id=m.workId
              WHERE m.accountId=? AND m.folderId=? AND nullif(trim(k.coverUrl),'') IS NOT NULL
              ORDER BY m.rowid DESC LIMIT 1`
            )
            .get(accountId, row.id) as { coverUrl: string } | undefined
        )?.coverUrl ?? null
      const importedContent = !!this.db
        .prepare(
          `SELECT 1 FROM saved_members m JOIN saved_items si ON si.accountId=m.accountId AND si.workId=m.workId
          WHERE m.accountId=? AND m.folderId IN (${placeholders}) AND si.origin='drawer-import' LIMIT 1`
        )
        .get(accountId, ...ids)
      return {
        id: row.id,
        title: row.title,
        coverUrl,
        ownCoverUrl,
        folderCount: children.length,
        ownCount,
        totalCount,
        source: row.sourceKind && row.sourceId ? { kind: row.sourceKind as 'mix', id: row.sourceId } : null,
        importedContent,
        container: !!row.container,
        localMedia: !!row.localMedia,
        textCover: row.textTitle ? { title: row.textTitle, author: row.textAuthor ?? '' } : null,
        children
      }
    })
  }
  drawerCreate(input: {
    accountId: string
    remoteId: string
    title: string
    folderId?: string | null
  }): FavoriteDrawer {
    return this.transaction(() => this.createDrawer(input))
  }
  private createDrawer(input: {
    accountId: string
    remoteId: string
    title: string
    folderId?: string | null
  }): FavoriteDrawer {
    const folders = this.folders(input.accountId, true)
    let drawerId: string
    const container = input.folderId ? 0 : 1
    if (input.folderId) {
      const folder = folders.find((entry) => entry.id === input.folderId)
      if (!folder) throw new AppError('FOLDER_CHANGED', '收藏夹已变化，请重新选择。')
      if (this.isDrawer(input.accountId, folder.id))
        throw new AppError('DRAWER_EXISTS', '这个收藏夹已经是抽屉了，请直接进入。')
      if (this.drawerOwner(input.accountId, folder.id))
        throw new AppError('DRAWER_FOLDER_USED', '这个收藏夹已在其他抽屉中，请先从原抽屉移除。')
      drawerId = folder.id
    } else {
      // A pure local container is never written back to the cloud.
      const title = input.title.trim()
      if (input.remoteId) this.verifyIdentity(input.accountId, input.remoteId)
      if (folders.some((folder) => folder.title === title))
        throw new AppError('FOLDER_EXISTS', '已有同名收藏夹，请直接选择它作为抽屉。')
      drawerId = `local-${randomUUID()}`
      const run = this.task(input.accountId)?.id ?? 'manual'
      this.db
        .prepare('INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)')
        .run(input.accountId, drawerId, title, run)
      this.db
        .prepare(
          'INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally) VALUES(?,?,NULL,1,1,1)'
        )
        .run(input.accountId, drawerId)
    }
    const position = Number(
      (
        this.db
          .prepare('SELECT coalesce(max(position),-1)+1 AS p FROM favorite_drawers WHERE accountId=?')
          .get(input.accountId) as { p: number }
      ).p
    )
    this.db
      .prepare(
        'INSERT INTO favorite_drawers(accountId,folderId,position,createdAt,container) VALUES(?,?,?,?,?)'
      )
      .run(input.accountId, drawerId, position, Date.now(), container)
    return this.drawers(input.accountId).find((entry) => entry.id === drawerId)!
  }
  /**
   * Imports works read from a Douyin collection into a local container drawer.
   * Without a drawerId the first call creates the container; later calls append
   * pages to the same drawer. Imported works are tagged in saved_items so they
   * never count as cloud favorites or get queued for writeback.
   */
  drawerImport(input: {
    accountId: string
    remoteId: string
    title?: string | null
    drawerId?: string | null
    source?: { kind: 'mix'; id: string } | null
    works: Work[]
  }): { drawer: FavoriteDrawer; added: number; skipped: number } {
    return this.transaction(() => {
      let drawerId = input.drawerId ?? null
      if (!drawerId) {
        const title = (input.title ?? '').trim()
        if (!title) throw new AppError('INVALID_INPUT', '缺少抽屉名称。')
        drawerId = this.createDrawer({
          accountId: input.accountId,
          remoteId: input.remoteId,
          title,
          folderId: null
        }).id
      } else {
        const row = this.db
          .prepare('SELECT container FROM favorite_drawers WHERE accountId=? AND folderId=?')
          .get(input.accountId, drawerId) as { container: number } | undefined
        if (!row) throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
        if (!row.container) throw new AppError('INVALID_INPUT', '只能向本地容器抽屉导入合集。')
      }
      if (input.source) {
        if (input.source.kind !== 'mix' || !/^\d{1,30}$/.test(input.source.id))
          throw new AppError('INVALID_INPUT', '合集来源无效。')
        const now = Date.now()
        this.db
          .prepare(
            `INSERT INTO favorite_drawer_sources(accountId,drawerId,kind,sourceId,createdAt,updatedAt) VALUES(?,?,?,?,?,?)
            ON CONFLICT(accountId,drawerId) DO UPDATE SET kind=excluded.kind,sourceId=excluded.sourceId,updatedAt=excluded.updatedAt`
          )
          .run(input.accountId, drawerId, input.source.kind, input.source.id, now, now)
      }
      const run = this.task(input.accountId)?.id ?? 'manual'
      const member = this.db.prepare(
        'INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)'
      )
      let added = 0,
        skipped = 0
      for (const work of input.works) {
        this.writeWork(input.accountId, work, 'drawer-import')
        if (Number(member.run(input.accountId, drawerId, work.id, run).changes)) added++
        else skipped++
      }
      return {
        drawer: this.drawers(input.accountId).find((entry) => entry.id === drawerId)!,
        added,
        skipped
      }
    })
  }
  /**
   * Creates local-media drawers and their subfolders up front so the drawer
   * cards can render immediately; works are added later in the background.
   */
  localFolderRegister(input: {
    accountId: string
    remoteId: string
    folders: { title: string; children: string[] }[]
  }): { drawers: { id: string; childIds: string[] }[] } {
    return this.transaction(() => {
      const created: { id: string; childIds: string[] }[] = []
      const run = 'local'
      for (const folder of input.folders) {
        const title = this.uniqueDrawerTitle(input.accountId, folder.title)
        const drawer = this.createDrawer({
          accountId: input.accountId,
          remoteId: input.remoteId,
          title,
          folderId: null
        })
        const drawerId = drawer.id
        this.db
          .prepare('UPDATE favorite_drawers SET localMedia=1 WHERE accountId=? AND folderId=?')
          .run(input.accountId, drawerId)
        this.db
          .prepare('UPDATE favorite_folder_links SET localMedia=1 WHERE accountId=? AND localId=?')
          .run(input.accountId, drawerId)
        const childIds: string[] = []
        let position = 0
        for (const childTitle of folder.children) {
          const childId = `local-${randomUUID()}`
          this.db
            .prepare('INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)')
            .run(input.accountId, childId, childTitle.trim().slice(0, 30) || '未命名文件夹', run)
          this.db
            .prepare(
              'INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localMedia) VALUES(?,?,NULL,1,1,1,1)'
            )
            .run(input.accountId, childId)
          this.db
            .prepare(
              'INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)'
            )
            .run(input.accountId, drawerId, childId, position++)
          childIds.push(childId)
        }
        created.push({ id: drawerId, childIds })
      }
      return { drawers: created }
    })
  }
  /** Adds local works to one already-registered local-media folder. */
  localFolderAddWorks(input: { accountId: string; folderId: string; works: LocalMediaWorkEntry[] }): {
    added: number
  } {
    return this.transaction(() => {
      const link = this.db
        .prepare('SELECT localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?')
        .get(input.accountId, input.folderId) as { localMedia: number } | undefined
      if (!link?.localMedia) throw new AppError('FOLDER_CHANGED', '本地视频夹已变化，请重新读取。')
      const member = this.db.prepare(
        'INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)'
      )
      let added = 0
      for (const entry of input.works) {
        this.writeWork(input.accountId, entry.work, 'local-import')
        this.writeLocalWork(entry)
        if (Number(member.run(input.accountId, input.folderId, entry.work.id, 'local').changes)) added++
      }
      return { added }
    })
  }
  /**
   * Resolves the original folder behind a local-media drawer so it can be
   * rescanned. Fresh imports keep paths in local_works; when the drawer itself
   * has no works (only subfolders), the root is the parent of a child path.
   */
  localFolderSource(input: { accountId: string; drawerId: string }): {
    id: string
    title: string
    path: string
    children: { id: string; title: string; path: string | null }[]
  } | null {
    const row = this.db
      .prepare(
        `SELECT d.folderId AS id, coalesce(l.localTitle,f.title) AS title
        FROM favorite_drawers d
        JOIN saved_folders f ON f.accountId=d.accountId AND f.id=d.folderId
        LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
        WHERE d.accountId=? AND d.folderId=? AND coalesce(l.localMedia,0)=1
          AND coalesce(l.hiddenLocally,0)=0`
      )
      .get(input.accountId, input.drawerId) as { id: string; title: string } | undefined
    if (!row) return null
    const folderPaths = (folderId: string) =>
      (
        this.db
          .prepare(
            `SELECT DISTINCT lw.folderPath FROM saved_members s
            JOIN local_works lw ON lw.workId=s.workId
            WHERE s.accountId=? AND s.folderId=?`
          )
          .all(input.accountId, folderId) as { folderPath: string }[]
      ).map((entry) => entry.folderPath)
    const children = this.drawerChildren(input.accountId, row.id).map((child) => ({
      id: child.id,
      title: child.title,
      path: folderPaths(child.id)[0] ?? null
    }))
    const childPath = children.find((child) => child.path)?.path ?? null
    const root = folderPaths(row.id)[0] ?? (childPath ? parentFolderPath(childPath) : null)
    if (!root) return null
    return { ...row, path: root, children }
  }
  /**
   * Incrementally syncs a local-media drawer with a fresh folder scan. Works
   * are matched by their file paths: unchanged works keep their id, cover and
   * playback progress; a gallery whose files were regrouped keeps the old work
   * with the largest overlap (e.g. `_1.._20` absorbing a stray `__16`); only
   * new files create works and only vanished files remove them. Subfolders are
   * matched by title so kept folders keep their id too.
   */
  localFolderSync(input: {
    accountId: string
    drawerId: string
    rootPath: string
    works: ScannedLocalWork[]
    children: { title: string; path: string; works: ScannedLocalWork[] }[]
  }): {
    added: number
    updated: number
    removed: number
    covers: { workId: string; sourcePath: string }[]
  } {
    return this.transaction(() => {
      const accountId = input.accountId
      const link = this.db
        .prepare('SELECT localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?')
        .get(accountId, input.drawerId) as { localMedia: number } | undefined
      if (!link?.localMedia) throw new AppError('DRAWER_CHANGED', '本地视频夹已变化，请重新读取。')
      const run = 'local'
      const childrenBefore = this.db
        .prepare(
          `SELECT m.folderId AS id, f.title AS title
          FROM favorite_drawer_members m
          JOIN saved_folders f ON f.accountId=m.accountId AND f.id=m.folderId
          WHERE m.accountId=? AND m.drawerId=?`
        )
        .all(accountId, input.drawerId) as { id: string; title: string }[]
      const childByTitle = new Map<string, string>()
      for (const child of childrenBefore) childByTitle.set(child.title, child.id)
      const targets: { folderId: string; folderPath: string; works: ScannedLocalWork[] }[] = []
      const keptChildIds = new Set<string>()
      for (const child of input.children) {
        const title = child.title.trim().slice(0, 30) || '未命名文件夹'
        let folderId = childByTitle.get(title)
        if (folderId && keptChildIds.has(folderId)) folderId = undefined
        if (!folderId) {
          folderId = `local-${randomUUID()}`
          this.db
            .prepare('INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)')
            .run(accountId, folderId, title, run)
          this.db
            .prepare(
              'INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localMedia) VALUES(?,?,NULL,1,1,1,1)'
            )
            .run(accountId, folderId)
        }
        keptChildIds.add(folderId)
        targets.push({ folderId, folderPath: child.path, works: child.works })
      }
      const removedChildIds = childrenBefore.map((child) => child.id).filter((id) => !keptChildIds.has(id))
      const removedChildWorkIds = removedChildIds.length
        ? (
            this.db
              .prepare(
                `SELECT DISTINCT workId FROM saved_members WHERE accountId=? AND folderId IN (${removedChildIds
                  .map(() => '?')
                  .join(',')})`
              )
              .all(accountId, ...removedChildIds) as { workId: string }[]
          ).map((row) => row.workId)
        : []
      // Rebuild drawer membership in scan order; kept subfolders keep their id.
      this.db
        .prepare('DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=?')
        .run(accountId, input.drawerId)
      let position = 0
      for (const target of targets) {
        this.db
          .prepare(
            'INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)'
          )
          .run(accountId, input.drawerId, target.folderId, position++)
      }
      for (const folderId of removedChildIds) {
        this.db
          .prepare('DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?')
          .run(accountId, folderId)
        for (const table of ['favorite_write_ops', 'favorite_folder_overrides', 'favorite_member_overrides'])
          this.db.prepare(`DELETE FROM ${table} WHERE accountId=? AND folderId=?`).run(accountId, folderId)
        this.db
          .prepare('DELETE FROM favorite_drawer_members WHERE accountId=? AND folderId=?')
          .run(accountId, folderId)
        this.db
          .prepare('DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?')
          .run(accountId, folderId)
        this.db.prepare('DELETE FROM saved_folders WHERE accountId=? AND id=?').run(accountId, folderId)
      }
      const keepFolderIds = [input.drawerId, ...targets.map((target) => target.folderId)]
      const existingRows = (
        this.db
          .prepare(
            `SELECT s.folderId AS folderId, lw.workId AS workId, lw.mediaKind AS mediaKind,
            lw.videoPath AS videoPath, lw.videoPaths AS videoPaths, lw.imagePaths AS imagePaths,
            lw.textPath AS textPath
            FROM saved_members s JOIN local_works lw ON lw.workId=s.workId
            WHERE s.accountId=? AND s.folderId IN (${keepFolderIds.map(() => '?').join(',')})`
          )
          .all(accountId, ...keepFolderIds) as {
          folderId: string
          workId: string
          mediaKind: 'video' | 'gallery' | 'text'
          videoPath: string | null
          videoPaths: string | null
          imagePaths: string | null
          textPath: string | null
        }[]
      ).map((row) => ({
        folderId: row.folderId,
        workId: row.workId,
        kind: row.mediaKind,
        files: storedWorkFiles(row.mediaKind, row.videoPath, row.videoPaths, row.imagePaths, row.textPath)
      }))
      const existingByFolder = new Map<string, typeof existingRows>()
      for (const row of existingRows) {
        const list = existingByFolder.get(row.folderId) ?? []
        list.push(row)
        existingByFolder.set(row.folderId, list)
      }
      const workFromScan = (id: string, scanned: ScannedLocalWork): Work => ({
        id,
        title: scanned.title.slice(0, 500) || '未命名作品',
        author: scanned.author.slice(0, 500),
        authorId: scanned.authorId,
        authorUrl: null,
        publishedAt: scanned.publishedAt,
        coverUrl: scannedWorkCoverUrl(scanned.kind, id),
        mediaType: scanned.kind,
        isLive: false,
        durationMs: 0,
        awemeType: scanned.kind === 'gallery' ? 68 : null,
        diggCount: null
      })
      const covers: { workId: string; sourcePath: string }[] = []
      const removed: { workId: string; folderId: string }[] = []
      for (const workId of removedChildWorkIds) removed.push({ workId, folderId: '' })
      let added = 0
      let updated = 0
      const syncFolder = (folderId: string, folderPath: string, scannedWorks: ScannedLocalWork[]) => {
        const existing = existingByFolder.get(folderId) ?? []
        const matched = new Set<string>()
        for (const scanned of scannedWorks) {
          const scanFiles = scannedWorkFiles(scanned)
          const scanSet = new Set(scanFiles)
          let best: { workId: string; overlap: number; first: string | null } | null = null
          for (const candidate of existing) {
            if (matched.has(candidate.workId) || candidate.kind !== scanned.kind) continue
            const overlap = candidate.files.filter((file) => scanSet.has(file)).length
            if (overlap <= 0) continue
            if (!best || overlap > best.overlap)
              best = { workId: candidate.workId, overlap, first: candidate.files[0] ?? null }
          }
          const videoPaths = scanned.kind === 'video' ? scanFiles : []
          const imagePaths = scanned.kind === 'gallery' ? scanFiles : []
          const textPath = scanned.kind === 'text' ? (scanned.textPath ?? null) : null
          if (best) {
            matched.add(best.workId)
            this.writeWork(accountId, workFromScan(best.workId, scanned), 'local-import')
            this.db
              .prepare(
                `UPDATE local_works SET mediaKind=?,videoPath=?,videoPaths=?,imagePaths=?,textPath=?,folderPath=?,scannedAt=? WHERE workId=?`
              )
              .run(
                scanned.kind,
                scanned.videoPath ?? videoPaths[0] ?? null,
                JSON.stringify(videoPaths),
                JSON.stringify(imagePaths),
                textPath,
                folderPath,
                Date.now(),
                best.workId
              )
            const nextFirst = scanFiles[0] ?? null
            // Galleries show their first image directly and need no thumbnail.
            if (nextFirst && nextFirst !== best.first && scanned.kind === 'video')
              covers.push({ workId: best.workId, sourcePath: nextFirst })
            updated++
            continue
          }
          const workId = `local-${randomUUID()}`
          this.writeWork(accountId, workFromScan(workId, scanned), 'local-import')
          this.db
            .prepare('INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)')
            .run(accountId, folderId, workId, run)
          this.db
            .prepare(
              `INSERT INTO local_works(workId,mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath,folderPath,scannedAt)
              VALUES(?,?,?,?,?,?,NULL,?,?)`
            )
            .run(
              workId,
              scanned.kind,
              scanned.videoPath ?? videoPaths[0] ?? null,
              JSON.stringify(videoPaths),
              JSON.stringify(imagePaths),
              textPath,
              folderPath,
              Date.now()
            )
          const nextFirst = scanFiles[0] ?? null
          if (nextFirst && scanned.kind === 'video') covers.push({ workId, sourcePath: nextFirst })
          added++
        }
        for (const candidate of existing) {
          if (matched.has(candidate.workId)) continue
          removed.push({ workId: candidate.workId, folderId })
        }
      }
      syncFolder(input.drawerId, input.rootPath, input.works)
      for (const target of targets) syncFolder(target.folderId, target.folderPath, target.works)
      const removeMember = this.db.prepare(
        'DELETE FROM saved_members WHERE accountId=? AND folderId=? AND workId=?'
      )
      for (const entry of removed) {
        if (entry.folderId) removeMember.run(accountId, entry.folderId, entry.workId)
      }
      const stillReferenced = this.db.prepare(
        'SELECT 1 FROM saved_members WHERE accountId=? AND workId=? LIMIT 1'
      )
      const dropItem = this.db.prepare('DELETE FROM saved_items WHERE accountId=? AND workId=?')
      const dropWork = this.db.prepare(
        'DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)'
      )
      let removedCount = 0
      for (const workId of new Set(removed.map((entry) => entry.workId))) {
        if (stillReferenced.get(accountId, workId)) continue
        dropItem.run(accountId, workId)
        if (workId.startsWith('local-')) dropWork.run(workId)
        removedCount++
      }
      return { added, updated, removed: removedCount, covers }
    })
  }
  /** Stores the thumbnail generated for a synced local work after the scan transaction. */
  localWorkCover(input: { workId: string; coverPath: string | null }): null {
    this.db.prepare('UPDATE local_works SET coverPath=? WHERE workId=?').run(input.coverPath, input.workId)
    return null
  }
  /**
   * Imports scanned local folders as local-media drawers. Each folder becomes
   * a drawer, its direct subfolders become local favorite folders inside it.
   * Works keep their file paths in local_works and never touch cloud writeback.
   */
  localFolderImport(input: { accountId: string; remoteId: string; folders: LocalMediaFolderEntry[] }): {
    drawers: FavoriteDrawer[]
  } {
    return this.transaction(() => {
      const created: string[] = []
      const run = 'local'
      const addWork = (folderId: string, entry: LocalMediaWorkEntry) => {
        this.writeWork(input.accountId, entry.work, 'local-import')
        this.writeLocalWork(entry)
        this.db
          .prepare('INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)')
          .run(input.accountId, folderId, entry.work.id, run)
      }
      for (const folder of input.folders) {
        const title = this.uniqueDrawerTitle(input.accountId, folder.title)
        const drawer = this.createDrawer({
          accountId: input.accountId,
          remoteId: input.remoteId,
          title,
          folderId: null
        })
        const drawerId = drawer.id
        this.db
          .prepare('UPDATE favorite_drawers SET localMedia=1 WHERE accountId=? AND folderId=?')
          .run(input.accountId, drawerId)
        this.db
          .prepare('UPDATE favorite_folder_links SET localMedia=1 WHERE accountId=? AND localId=?')
          .run(input.accountId, drawerId)
        for (const work of folder.works) addWork(drawerId, work)
        let position = 0
        for (const child of folder.children) {
          const childId = `local-${randomUUID()}`
          this.db
            .prepare('INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)')
            .run(input.accountId, childId, child.title.trim().slice(0, 30) || '未命名文件夹', run)
          this.db
            .prepare(
              'INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localMedia) VALUES(?,?,NULL,1,1,1,1)'
            )
            .run(input.accountId, childId)
          this.db
            .prepare(
              'INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)'
            )
            .run(input.accountId, drawerId, childId, position++)
          for (const work of child.works) addWork(childId, work)
        }
        created.push(drawerId)
      }
      return {
        drawers: this.drawers(input.accountId).filter((drawer) => created.includes(drawer.id))
      }
    })
  }
  /** Appends a numeric suffix when a local drawer title is already taken. */
  private uniqueDrawerTitle(accountId: string, raw: string): string {
    const base = (raw.trim() || '本地视频夹').slice(0, 30)
    const titles = new Set(this.folders(accountId, true).map((folder) => folder.title))
    if (!titles.has(base)) return base
    for (let index = 2; index < 1000; index++) {
      const suffix = ` (${index})`
      const candidate = `${base.slice(0, 30 - suffix.length)}${suffix}`
      if (!titles.has(candidate)) return candidate
    }
    return `${base.slice(0, 20)} ${Date.now()}`
  }
  /** Stores the file paths behind a local work so the app protocol can serve them. */
  private writeLocalWork(entry: LocalMediaWorkEntry): void {
    const videoPaths = entry.videoPaths ?? (entry.videoPath ? [entry.videoPath] : [])
    this.db
      .prepare(
        `INSERT INTO local_works(workId,mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath,folderPath,scannedAt)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(workId) DO UPDATE SET mediaKind=excluded.mediaKind,videoPath=excluded.videoPath,
          videoPaths=excluded.videoPaths,imagePaths=excluded.imagePaths,textPath=excluded.textPath,
          coverPath=excluded.coverPath,folderPath=excluded.folderPath,scannedAt=excluded.scannedAt`
      )
      .run(
        entry.work.id,
        entry.kind,
        entry.videoPath ?? videoPaths[0] ?? null,
        JSON.stringify(videoPaths),
        JSON.stringify(entry.imagePaths),
        entry.textPath ?? null,
        entry.coverPath ?? null,
        entry.folderPath,
        Date.now()
      )
  }
  /**
   * Removes local-media works from a local folder without touching the cloud.
   * Works that are no longer in any folder lose their saved_items row; local
   * works that no queue still references are deleted from works and disk index.
   */
  removeLocalMediaWorks(input: { accountId: string; folderId: string; workIds: string[] }): {
    folderId: string
    removed: number
  } {
    return this.transaction(() => {
      const folder = this.folders(input.accountId, true).find((entry) => entry.id === input.folderId)
      if (!folder || !folder.localMedia)
        throw new AppError('FOLDER_CHANGED', '本地视频夹已变化，请重新读取。')
      const removeMember = this.db.prepare(
        'DELETE FROM saved_members WHERE accountId=? AND folderId=? AND workId=?'
      )
      const stillReferenced = this.db.prepare(
        'SELECT 1 FROM saved_members WHERE accountId=? AND workId=? LIMIT 1'
      )
      const dropItem = this.db.prepare('DELETE FROM saved_items WHERE accountId=? AND workId=?')
      const dropWork = this.db.prepare(
        'DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)'
      )
      let removed = 0
      for (const workId of [...new Set(input.workIds)]) {
        const changed = Number(removeMember.run(input.accountId, input.folderId, workId).changes)
        if (!changed) continue
        removed++
        if (stillReferenced.get(input.accountId, workId)) continue
        dropItem.run(input.accountId, workId)
        if (workId.startsWith('local-')) dropWork.run(workId)
      }
      return { folderId: input.folderId, removed }
    })
  }
  /** Returns the collection a drawer was imported from, when one was recorded. */
  drawerSource(input: { accountId: string; drawerId: string }): { kind: 'mix'; id: string } | null {
    const row = this.db
      .prepare('SELECT kind,sourceId FROM favorite_drawer_sources WHERE accountId=? AND drawerId=?')
      .get(input.accountId, input.drawerId) as { kind: string; sourceId: string } | undefined
    return row?.kind === 'mix' ? { kind: 'mix', id: row.sourceId } : null
  }
  /**
   * Removes a container drawer's own local folder and the works it imported.
   * Works no other folder still holds lose their favorite mark and are dropped
   * once nothing else references them; child folders only lose their grouping.
   */
  private deleteDrawerContainer(accountId: string, drawerId: string): void {
    const workIds = (
      this.db
        .prepare('SELECT workId FROM saved_members WHERE accountId=? AND folderId=?')
        .all(accountId, drawerId) as { workId: string }[]
    ).map((row) => row.workId)
    for (const sql of [
      'DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?',
      'DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=?',
      'DELETE FROM favorite_drawer_sources WHERE accountId=? AND drawerId=?',
      'DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?',
      'DELETE FROM favorite_folder_overrides WHERE accountId=? AND folderId=?',
      'DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?',
      'DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?',
      'DELETE FROM saved_members WHERE accountId=? AND folderId=?',
      'DELETE FROM saved_folders WHERE accountId=? AND id=?'
    ]) {
      this.db.prepare(sql).run(accountId, drawerId)
    }
    // Deleting a drawer deletes its works outright, including copies that also
    // appear in the likes list or in other folders.
    if (workIds.length === 0) return
    const doomed = new Set(workIds)
    const placeholders = workIds.map(() => '?').join(',')
    const queueIds = (
      this.db
        .prepare(`SELECT DISTINCT queueId FROM playback_items WHERE workId IN (${placeholders})`)
        .all(...workIds) as { queueId: string }[]
    ).map((row) => row.queueId)
    const queues = queueIds.map((queueId) => {
      const items = this.db
        .prepare('SELECT rowid AS rid, workId FROM playback_items WHERE queueId=? ORDER BY position')
        .all(queueId) as { rid: number; workId: string }[]
      const current = this.db
        .prepare('SELECT currentIndex FROM playback_queues WHERE id=?')
        .get(queueId) as { currentIndex: number } | undefined
      return { queueId, items, currentIndex: Math.max(0, current?.currentIndex ?? 0) }
    })
    for (const workId of workIds) {
      for (const sql of [
        'DELETE FROM playback_items WHERE workId=?',
        'DELETE FROM favorite_member_overrides WHERE workId=?',
        'DELETE FROM saved_members WHERE workId=?',
        'DELETE FROM saved_items WHERE workId=?',
        'DELETE FROM liked_order WHERE workId=?',
        'DELETE FROM account_items WHERE workId=?',
        'DELETE FROM cover_refresh_completed WHERE workId=?',
        'DELETE FROM local_works WHERE workId=?',
        'DELETE FROM works WHERE id=?'
      ]) {
        this.db.prepare(sql).run(workId)
      }
    }
    for (const queue of queues) {
      const currentWork = queue.items[queue.currentIndex]?.workId
      const kept = queue.items.filter((item) => !doomed.has(item.workId))
      kept.forEach((item, index) => {
        this.db
          .prepare('UPDATE playback_items SET position=? WHERE rowid=?')
          .run(-index - 1, item.rid)
      })
      kept.forEach((item, index) => {
        this.db.prepare('UPDATE playback_items SET position=? WHERE rowid=?').run(index, item.rid)
      })
      const found =
        currentWork === undefined ? -1 : kept.findIndex((item) => item.workId === currentWork)
      const nextIndex = found >= 0 ? found : Math.min(queue.currentIndex, Math.max(kept.length - 1, 0))
      this.db
        .prepare('UPDATE playback_queues SET currentIndex=?, total=?, updatedAt=? WHERE id=?')
        .run(nextIndex, kept.length, Date.now(), queue.queueId)
    }
  }
  drawerDelete(input: { accountId: string; drawerId: string }): { drawerId: string; title: string } {
    return this.transaction(() => {
      const drawer = this.drawers(input.accountId).find((entry) => entry.id === input.drawerId)
      if (!drawer) throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
      if (drawer.localMedia) {
        this.deleteLocalMediaDrawer(input.accountId, input.drawerId)
        return { drawerId: input.drawerId, title: drawer.title }
      }
      if (drawer.container) {
        this.deleteDrawerContainer(input.accountId, input.drawerId)
        return { drawerId: input.drawerId, title: drawer.title }
      }
      this.db
        .prepare('DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?')
        .run(input.accountId, input.drawerId)
      // Remove the empty local container that was created only for this drawer.
      const folder = this.folders(input.accountId, true).find((entry) => entry.id === input.drawerId)
      if (
        folder &&
        folder.managedLocally &&
        folder.localOnly &&
        folder.localCount === 0 &&
        (folder.pendingWrites ?? 0) === 0
      ) {
        for (const table of ['favorite_write_ops', 'favorite_folder_overrides', 'favorite_member_overrides'])
          this.db
            .prepare(`DELETE FROM ${table} WHERE accountId=? AND folderId=?`)
            .run(input.accountId, folder.id)
        this.db
          .prepare('DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?')
          .run(input.accountId, folder.id)
        this.db
          .prepare('DELETE FROM saved_folders WHERE accountId=? AND id=?')
          .run(input.accountId, folder.id)
      }
      return { drawerId: input.drawerId, title: drawer.title }
    })
  }
  /**
   * Removes local-media folders (the drawer and its local subfolders) and the
   * local works no member still references. Regular favorite folders are never
   * passed here: deleting a drawer only ungroups them.
   */
  private deleteLocalMediaFolders(accountId: string, folderIds: string[]): void {
    const workIds = new Set<string>()
    for (const folderId of folderIds) {
      for (const row of this.db
        .prepare('SELECT workId FROM saved_members WHERE accountId=? AND folderId=?')
        .all(accountId, folderId) as { workId: string }[]) {
        workIds.add(row.workId)
      }
    }
    for (const folderId of folderIds) {
      this.db
        .prepare('DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?')
        .run(accountId, folderId)
      for (const table of ['favorite_write_ops', 'favorite_folder_overrides', 'favorite_member_overrides']) {
        this.db.prepare(`DELETE FROM ${table} WHERE accountId=? AND folderId=?`).run(accountId, folderId)
      }
      this.db
        .prepare('DELETE FROM favorite_drawer_members WHERE accountId=? AND folderId=?')
        .run(accountId, folderId)
      this.db
        .prepare('DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?')
        .run(accountId, folderId)
      // saved_members cascades from saved_folders.
      this.db.prepare('DELETE FROM saved_folders WHERE accountId=? AND id=?').run(accountId, folderId)
    }
    const stillReferenced = this.db.prepare(
      'SELECT 1 FROM saved_members WHERE accountId=? AND workId=? LIMIT 1'
    )
    const dropItem = this.db.prepare('DELETE FROM saved_items WHERE accountId=? AND workId=?')
    const dropWork = this.db.prepare(
      'DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)'
    )
    for (const workId of workIds) {
      if (stillReferenced.get(accountId, workId)) continue
      dropItem.run(accountId, workId)
      if (workId.startsWith('local-')) dropWork.run(workId)
    }
  }
  /** Removes a local-media drawer; its local subfolders go with it, regular folders only ungroup. */
  private deleteLocalMediaDrawer(accountId: string, drawerId: string): void {
    const childIds = (
      this.db
        .prepare(
          `SELECT m.folderId FROM favorite_drawer_members m
          JOIN favorite_folder_links l ON l.accountId=m.accountId AND l.localId=m.folderId
          WHERE m.accountId=? AND m.drawerId=? AND coalesce(l.localMedia,0)=1`
        )
        .all(accountId, drawerId) as { folderId: string }[]
    ).map((row) => row.folderId)
    this.deleteLocalMediaFolders(accountId, [drawerId, ...childIds])
  }
  /**
   * Renames a pure local container drawer. Drawers backed by a regular
   * favorite folder are renamed through the folder channels instead.
   */
  drawerRename(input: { accountId: string; drawerId: string; title: string }): FavoriteDrawer {
    return this.transaction(() => {
      const drawer = this.drawers(input.accountId).find((entry) => entry.id === input.drawerId)
      if (!drawer) throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
      const title = input.title.trim()
      if (!title) throw new AppError('INVALID_TITLE', '抽屉名称不能为空。')
      if (
        this.folders(input.accountId, true).some(
          (entry) => entry.id !== input.drawerId && entry.title === title
        )
      )
        throw new AppError('FOLDER_EXISTS', '已有同名收藏夹或抽屉，请选择其他名称。')
      this.db
        .prepare('UPDATE saved_folders SET title=? WHERE accountId=? AND id=?')
        .run(title, input.accountId, input.drawerId)
      this.db
        .prepare('UPDATE favorite_folder_links SET localTitle=? WHERE accountId=? AND localId=?')
        .run(title, input.accountId, input.drawerId)
      return this.drawers(input.accountId).find((entry) => entry.id === input.drawerId)!
    })
  }
  drawerAddFolders(input: { accountId: string; drawerId: string; folderIds: string[] }): FavoriteDrawer {
    return this.transaction(() => {
      const drawer = this.drawers(input.accountId).find((entry) => entry.id === input.drawerId)
      if (!drawer) throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
      const folders = this.folders(input.accountId, true)
      const existing = new Set(drawer.children.map((child) => child.id))
      let position = Number(
        (
          this.db
            .prepare(
              'SELECT coalesce(max(position),-1)+1 AS p FROM favorite_drawer_members WHERE accountId=? AND drawerId=?'
            )
            .get(input.accountId, input.drawerId) as { p: number }
        ).p
      )
      for (const folderId of input.folderIds) {
        if (folderId === input.drawerId) throw new AppError('DRAWER_SELF', '不能把抽屉自身添加为子收藏夹。')
        const folder = folders.find((entry) => entry.id === folderId)
        if (!folder) throw new AppError('FOLDER_CHANGED', '收藏夹已变化，请重新读取。')
        if (existing.has(folderId)) continue
        if (this.isDrawer(input.accountId, folderId))
          throw new AppError('DRAWER_NESTED', '不能把另一个抽屉作为子收藏夹。')
        const owner = this.drawerOwner(input.accountId, folderId)
        if (owner && owner !== input.drawerId)
          throw new AppError(
            'DRAWER_FOLDER_USED',
            `收藏夹“${folder.title}”已在其他抽屉中，请先从原抽屉移除。`
          )
        this.db
          .prepare(
            'INSERT OR IGNORE INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)'
          )
          .run(input.accountId, input.drawerId, folderId, position++)
        existing.add(folderId)
      }
      return this.drawers(input.accountId).find((entry) => entry.id === input.drawerId)!
    })
  }
  drawerRemoveFolders(input: { accountId: string; drawerId: string; folderIds: string[] }): FavoriteDrawer {
    return this.transaction(() => {
      if (!this.isDrawer(input.accountId, input.drawerId))
        throw new AppError('DRAWER_CHANGED', '抽屉已变化，请重新读取。')
      const remove = this.db.prepare(
        'DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=? AND folderId=?'
      )
      const link = this.db.prepare(
        'SELECT localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?'
      )
      for (const folderId of input.folderIds) {
        // A local-media subfolder has no other home (it is hidden from the
        // favorites page); removing it from the drawer drops its local index.
        const media = link.get(input.accountId, folderId) as { localMedia: number } | undefined
        if (media?.localMedia) this.deleteLocalMediaFolders(input.accountId, [folderId])
        else remove.run(input.accountId, input.drawerId, folderId)
      }
      return this.drawers(input.accountId).find((entry) => entry.id === input.drawerId)!
    })
  }
  queueWrite(input: {
    accountId: string
    remoteId: string
    kind: 'favorite-add' | 'folder-add' | 'folder-remove'
    folderId?: string
    workId?: string
  }): null {
    return this.transaction(() => {
      if (input.remoteId) this.verifyIdentity(input.accountId, input.remoteId)
      const folderId = input.folderId ?? ''
      const workId = input.workId ?? ''
      if (input.kind !== 'favorite-add' && !folderId)
        throw new AppError('INVALID_INPUT', '收藏夹写回缺少收藏夹标识。')
      if (
        (input.kind === 'favorite-add' || input.kind === 'folder-add' || input.kind === 'folder-remove') &&
        !workId
      )
        throw new AppError('INVALID_INPUT', '作品写回缺少作品标识。')
      if (input.kind === 'folder-add') {
        const link = this.db
          .prepare('SELECT localOnly FROM favorite_folder_links WHERE accountId=? AND localId=?')
          .get(input.accountId, folderId)
        if (link?.localOnly)
          this.queue(
            input.accountId,
            'folder-create',
            folderId,
            '',
            String(
              this.db
                .prepare('SELECT title FROM saved_folders WHERE accountId=? AND id=?')
                .get(input.accountId, folderId)?.title ?? ''
            ),
            false
          )
      }
      this.queue(input.accountId, input.kind, folderId, workId)
      return null
    })
  }
  writeOps(accountId: string): {
    id: number
    kind: 'favorite-add' | 'folder-add' | 'folder-remove' | 'folder-create'
    folderId: string | null
    workId: string | null
    title: string | null
    private: boolean | null
  }[] {
    return this.db
      .prepare(
        `SELECT id,kind,nullif(folderId,'') AS folderId,nullif(workId,'') AS workId,
        CASE WHEN kind='folder-create' THEN title ELSE NULL END AS title,
        CASE WHEN kind='folder-create' THEN isPrivate ELSE NULL END AS private
        FROM favorite_write_ops WHERE accountId=? ORDER BY id`
      )
      .all(accountId) as unknown as ReturnType<FavoritesStore['writeOps']>
  }
  writePending(accountId: string): number {
    const containers = new Set(
      (
        this.db
          .prepare('SELECT folderId FROM favorite_drawers WHERE accountId=? AND container=1')
          .all(accountId) as { folderId: string }[]
      ).map((row) => row.folderId)
    )
    const operations = this.writeOps(accountId).filter(
      (operation) => !operation.folderId || !containers.has(operation.folderId)
    )
    const queued = new Set(
      operations.map(
        (operation) => `${operation.kind}\u0000${operation.folderId ?? ''}\u0000${operation.workId ?? ''}`
      )
    )
    let pending = operations.length
    for (const folder of this.folders(accountId).filter((entry) => entry.localOnly)) {
      const createKey = `folder-create\u0000${folder.id}\u0000`
      if (!queued.has(createKey)) {
        queued.add(createKey)
        pending++
      }
      const members = this.db
        .prepare('SELECT workId FROM saved_members WHERE accountId=? AND folderId=?')
        .all(accountId, folder.id) as { workId: string }[]
      for (const member of members) {
        const addKey = `folder-add\u0000${folder.id}\u0000${member.workId}`
        if (!queued.has(addKey)) {
          queued.add(addKey)
          pending++
        }
      }
    }
    const addMissing = (query: string, key: (row: Record<string, string>) => string) => {
      for (const row of this.db.prepare(query).all(accountId) as Record<string, string>[]) {
        const operationKey = key(row)
        if (!queued.has(operationKey)) {
          queued.add(operationKey)
          pending++
        }
      }
    }
    addMissing(
      'SELECT workId FROM favorite_default_overrides WHERE accountId=? AND synced=0',
      (row) => `favorite-add\u0000\u0000${row.workId}`
    )
    addMissing(
      `SELECT o.folderId,o.workId FROM favorite_member_overrides o
      WHERE o.accountId=? AND o.desired=1 AND o.synced=0
        AND NOT EXISTS (SELECT 1 FROM favorite_drawers d
          WHERE d.accountId=o.accountId AND d.folderId=o.folderId AND d.container=1)`,
      (row) => `folder-add\u0000${row.folderId}\u0000${row.workId}`
    )
    return pending
  }
  /**
   * The same queue that writePending counts, expanded into displayable rows.
   * Rows already in favorite_write_ops come first; locally staged changes that
   * will be queued by the next writeback are marked queued=false.
   */
  writebackPending(accountId: string): { total: number; items: PendingFavoriteWrite[] } {
    const items = new Map<string, PendingFavoriteWrite>()
    const add = (item: PendingFavoriteWrite) => {
      const key = `${item.kind}\u0000${item.folderId ?? ''}\u0000${item.workId ?? ''}`
      if (!items.has(key)) items.set(key, item)
    }
    const queued = this.db
      .prepare(
        `SELECT w.kind,nullif(w.folderId,'') AS folderId,nullif(w.workId,'') AS workId,
        nullif(w.title,'') AS createTitle,
        sf.title AS folderTitle,k.title AS workTitle,k.author,k.coverUrl
        FROM favorite_write_ops w
        LEFT JOIN saved_folders sf ON sf.accountId=w.accountId AND sf.id=w.folderId
        LEFT JOIN works k ON k.id=w.workId
        WHERE w.accountId=? AND NOT EXISTS (SELECT 1 FROM favorite_drawers d
          WHERE d.accountId=w.accountId AND d.folderId=w.folderId AND d.container=1)
        ORDER BY w.id`
      )
      .all(accountId) as unknown as {
      kind: PendingFavoriteWrite['kind']
      folderId: string | null
      workId: string | null
      createTitle: string | null
      folderTitle: string | null
      workTitle: string | null
      author: string | null
      coverUrl: string | null
    }[]
    for (const row of queued)
      add({
        kind: row.kind,
        folderId: row.folderId,
        folderTitle: row.createTitle ?? row.folderTitle,
        workId: row.workId,
        workTitle: row.workTitle,
        author: row.author,
        coverUrl: row.coverUrl,
        queued: true
      })
    for (const folder of this.folders(accountId).filter((entry) => entry.localOnly)) {
      add({
        kind: 'folder-create',
        folderId: folder.id,
        folderTitle: folder.title,
        workId: null,
        workTitle: null,
        author: null,
        coverUrl: folder.coverUrl ?? null,
        queued: false
      })
      const members = this.db
        .prepare(
          `SELECT m.workId,k.title AS workTitle,k.author,k.coverUrl
          FROM saved_members m LEFT JOIN works k ON k.id=m.workId
          WHERE m.accountId=? AND m.folderId=? ORDER BY m.workId`
        )
        .all(accountId, folder.id) as unknown as {
        workId: string
        workTitle: string | null
        author: string | null
        coverUrl: string | null
      }[]
      for (const member of members)
        add({
          kind: 'folder-add',
          folderId: folder.id,
          folderTitle: folder.title,
          workId: member.workId,
          workTitle: member.workTitle,
          author: member.author,
          coverUrl: member.coverUrl,
          queued: false
        })
    }
    const defaults = this.db
      .prepare(
        `SELECT o.workId,k.title AS workTitle,k.author,k.coverUrl
        FROM favorite_default_overrides o LEFT JOIN works k ON k.id=o.workId
        WHERE o.accountId=? AND o.synced=0 ORDER BY o.workId`
      )
      .all(accountId) as unknown as {
      workId: string
      workTitle: string | null
      author: string | null
      coverUrl: string | null
    }[]
    for (const row of defaults)
      add({
        kind: 'favorite-add',
        folderId: null,
        folderTitle: null,
        workId: row.workId,
        workTitle: row.workTitle,
        author: row.author,
        coverUrl: row.coverUrl,
        queued: false
      })
    const memberships = this.db
      .prepare(
        `SELECT o.folderId,o.workId,sf.title AS folderTitle,k.title AS workTitle,k.author,k.coverUrl
        FROM favorite_member_overrides o
        LEFT JOIN saved_folders sf ON sf.accountId=o.accountId AND sf.id=o.folderId
        LEFT JOIN works k ON k.id=o.workId
        WHERE o.accountId=? AND o.desired=1 AND o.synced=0
          AND NOT EXISTS (SELECT 1 FROM favorite_drawers d
            WHERE d.accountId=o.accountId AND d.folderId=o.folderId AND d.container=1)`
      )
      .all(accountId) as unknown as {
      folderId: string
      workId: string
      folderTitle: string | null
      workTitle: string | null
      author: string | null
      coverUrl: string | null
    }[]
    for (const row of memberships)
      add({
        kind: 'folder-add',
        folderId: row.folderId,
        folderTitle: row.folderTitle,
        workId: row.workId,
        workTitle: row.workTitle,
        author: row.author,
        coverUrl: row.coverUrl,
        queued: false
      })
    const order: Record<PendingFavoriteWrite['kind'], number> = {
      'folder-create': 0,
      'favorite-add': 1,
      'folder-add': 2,
      'folder-remove': 3
    }
    const all = [...items.values()].sort(
      (a, b) =>
        order[a.kind] - order[b.kind] ||
        (a.folderTitle ?? '').localeCompare(b.folderTitle ?? '', 'zh') ||
        (a.workTitle ?? a.workId ?? '').localeCompare(b.workTitle ?? b.workId ?? '', 'zh')
    )
    // Bound the IPC payload; the dialog shows the total separately.
    return { total: all.length, items: all.slice(0, 200) }
  }
  folderWorkIds(input: { accountId: string; folderId: string }): string[] {
    // Drawer containers are not in folders() but their members are readable.
    if (!this.folders(input.accountId, true).some((folder) => folder.id === input.folderId))
      throw new AppError('FOLDER_CHANGED', '收藏夹已变化，请重新读取。')
    return (
      this.db
        .prepare('SELECT workId FROM saved_members WHERE accountId=? AND folderId=?')
        .all(input.accountId, input.folderId) as { workId: string }[]
    ).map(({ workId }) => workId)
  }
  /** Memberships added locally that the cloud has never confirmed. */
  folderUnsyncedWorkIds(input: { accountId: string; folderId: string }): string[] {
    return (
      this.db
        .prepare(
          `SELECT workId FROM favorite_member_overrides
          WHERE accountId=? AND folderId=? AND desired=1 AND synced=0`
        )
        .all(input.accountId, input.folderId) as { workId: string }[]
    ).map(({ workId }) => workId)
  }
  /** How many of the given works each folder already contains. */
  folderMemberships(input: { accountId: string; workIds: string[] }): { folderId: string; count: number }[] {
    const workIds = [...new Set(input.workIds)]
    if (!workIds.length) return []
    return this.db
      .prepare(
        `SELECT folderId,count(*) AS count FROM saved_members
        WHERE accountId=? AND workId IN (${workIds.map(() => '?').join(',')})
        GROUP BY folderId`
      )
      .all(input.accountId, ...workIds) as { folderId: string; count: number }[]
  }
  /**
   * Visible local works of a folder, used by the read-only writeback diff.
   * Works the platform confirmed unavailable stay in saved_members but are
   * hidden here: the cloud listing never returns them, so comparing them
   * would report them as differences that can never be written back.
   */
  folderWorks(input: { accountId: string; folderId: string }): Work[] {
    if (!this.folders(input.accountId).some((folder) => folder.id === input.folderId))
      throw new AppError('FOLDER_CHANGED', '收藏夹已变化，请重新读取。')
    return (
      this.db
        .prepare(
          `SELECT w.* FROM saved_members m JOIN works w ON w.id=m.workId
          WHERE m.accountId=? AND m.folderId=? AND w.unavailableAt IS NULL
          ORDER BY w.publishedAt DESC,w.id DESC`
        )
        .all(input.accountId, input.folderId) as unknown as Work[]
    ).map((work) => ({ ...work, isLive: !!work.isLive }))
  }
  stageLocalFolders(input: {
    accountId: string
    remoteId: string
    folderIds?: string[]
    includeDefault?: boolean
  }): number {
    return this.transaction(() => {
      this.verifyIdentity(input.accountId, input.remoteId)
      // Containers are not in folders(), so a container id can never be selected.
      const knownFolders = new Set(this.folders(input.accountId).map((folder) => folder.id))
      const selectedFolders = input.folderIds
        ? new Set(input.folderIds.filter((id) => knownFolders.has(id)))
        : knownFolders
      for (const folder of this.folders(input.accountId).filter(
        (entry) => entry.localOnly && selectedFolders.has(entry.id)
      )) {
        this.queue(input.accountId, 'folder-create', folder.id, '', folder.title, !!folder.private)
        const members = this.db
          .prepare('SELECT workId FROM saved_members WHERE accountId=? AND folderId=?')
          .all(input.accountId, folder.id) as { workId: string }[]
        for (const member of members) this.queue(input.accountId, 'folder-add', folder.id, member.workId)
      }
      const defaults = this.db
        .prepare('SELECT workId FROM favorite_default_overrides WHERE accountId=? AND synced=0')
        .all(input.accountId) as { workId: string }[]
      const selectedMemberWorkIds = new Set(
        (
          this.db
            .prepare(
              `SELECT DISTINCT folderId,workId FROM favorite_member_overrides
              WHERE accountId=? AND desired=1 AND synced=0`
            )
            .all(input.accountId) as { folderId: string; workId: string }[]
        )
          .filter((item) => selectedFolders.has(item.folderId))
          .map((item) => item.workId)
      )
      for (const item of defaults)
        if (input.includeDefault || selectedMemberWorkIds.has(item.workId))
          this.queue(input.accountId, 'favorite-add', '', item.workId)
      const members = this.db
        .prepare(
          `SELECT folderId,workId FROM favorite_member_overrides
          WHERE accountId=? AND desired=1 AND synced=0`
        )
        .all(input.accountId) as { folderId: string; workId: string }[]
      for (const member of members)
        if (selectedFolders.has(member.folderId))
          this.queue(input.accountId, 'folder-add', member.folderId, member.workId)
      return this.writeOps(input.accountId).length
    })
  }
  writeComplete(accountId: string, operationId: number): null {
    return this.transaction(() => {
      const operation = this.db
        .prepare('SELECT kind,folderId,workId FROM favorite_write_ops WHERE accountId=? AND id=?')
        .get(accountId, operationId) as { kind: string; folderId: string; workId: string } | undefined
      if (operation?.kind === 'favorite-add')
        this.db
          .prepare('UPDATE favorite_default_overrides SET synced=1 WHERE accountId=? AND workId=?')
          .run(accountId, operation.workId)
      if (operation?.kind === 'folder-add')
        this.db
          .prepare(
            'UPDATE favorite_member_overrides SET synced=1 WHERE accountId=? AND folderId=? AND workId=? AND desired=1'
          )
          .run(accountId, operation.folderId, operation.workId)
      this.db.prepare('DELETE FROM favorite_write_ops WHERE accountId=? AND id=?').run(accountId, operationId)
      return null
    })
  }
  setRemoteCount(input: {
    accountId: string
    accountRemoteId: string
    folderId: string
    folderRemoteId: string
    remoteCount: number
    remoteReadCount?: number
  }): null {
    return this.transaction(() => {
      this.verifyIdentity(input.accountId, input.accountRemoteId)
      const folder = this.folders(input.accountId).find(
        (entry) => entry.id === input.folderId && entry.remoteId === input.folderRemoteId
      )
      if (!folder) throw new AppError('FOLDER_CHANGED', '收藏夹已变化，请重新核对。')
      if (input.remoteReadCount === undefined)
        this.db
          .prepare('UPDATE saved_folders SET remoteCount=? WHERE accountId=? AND id=?')
          .run(Math.max(0, Math.trunc(input.remoteCount)), input.accountId, input.folderId)
      else
        this.db
          .prepare('UPDATE saved_folders SET remoteCount=?,remoteReadCount=? WHERE accountId=? AND id=?')
          .run(
            Math.max(0, Math.trunc(input.remoteCount)),
            Math.max(0, Math.trunc(input.remoteReadCount)),
            input.accountId,
            input.folderId
          )
      return null
    })
  }
  linkFolder(input: {
    accountId: string
    folderId: string
    remoteId: string
    title?: string
    remoteCount?: number
    private?: boolean
  }): null {
    return this.transaction(() => {
      const collision = this.db
        .prepare('SELECT localId FROM favorite_folder_links WHERE accountId=? AND remoteId=? AND localId<>?')
        .get(input.accountId, input.remoteId, input.folderId)
      if (collision) {
        const previousId = String(collision.localId)
        this.db
          .prepare(
            `INSERT INTO saved_members(accountId,folderId,workId,seenRun)
            SELECT accountId,?,workId,seenRun FROM saved_members WHERE accountId=? AND folderId=?
            ON CONFLICT(accountId,folderId,workId) DO NOTHING`
          )
          .run(input.folderId, input.accountId, previousId)
        this.db
          .prepare(
            `INSERT OR IGNORE INTO favorite_member_overrides(accountId,folderId,workId,desired)
            SELECT accountId,?,workId,desired FROM favorite_member_overrides WHERE accountId=? AND folderId=?`
          )
          .run(input.folderId, input.accountId, previousId)
        this.db
          .prepare('DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?')
          .run(input.accountId, previousId)
        this.db
          .prepare(
            `UPDATE favorite_write_ops SET folderId=?
            WHERE accountId=? AND folderId=? AND NOT EXISTS(
              SELECT 1 FROM favorite_write_ops current
              WHERE current.accountId=? AND current.folderId=? AND current.kind=favorite_write_ops.kind AND current.workId=favorite_write_ops.workId
            )`
          )
          .run(input.folderId, input.accountId, previousId, input.accountId, input.folderId)
        this.db
          .prepare('DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?')
          .run(input.accountId, previousId)
        this.mergeDrawerReferences(input.accountId, previousId, input.folderId)
        this.db
          .prepare('DELETE FROM saved_folders WHERE accountId=? AND id=?')
          .run(input.accountId, previousId)
        this.db
          .prepare('DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?')
          .run(input.accountId, previousId)
      }
      this.db
        .prepare(
          `INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localTitle,hiddenLocally)
          VALUES(?,?,?,0,?,0,NULL,0)
          ON CONFLICT(accountId,localId) DO UPDATE SET
          remoteId=excluded.remoteId,localOnly=0,isPrivate=excluded.isPrivate,localTitle=NULL`
        )
        .run(input.accountId, input.folderId, input.remoteId, +!!input.private)
      this.db
        .prepare(
          `UPDATE saved_folders SET title=coalesce(?,title),remoteCount=coalesce(?,remoteCount)
          WHERE accountId=? AND id=?`
        )
        .run(input.title ?? null, input.remoteCount ?? null, input.accountId, input.folderId)
      return null
    })
  }
  /**
   * linkFolder merges a duplicate local folder record (previousId) into the
   * kept record (folderId) when both resolve to the same cloud folder. Move
   * drawer grouping onto the kept record first so no drawer is left pointing
   * at the row that is about to be deleted.
   */
  private mergeDrawerReferences(accountId: string, previousId: string, folderId: string): void {
    const previousDrawer = this.db
      .prepare('SELECT position,createdAt,container FROM favorite_drawers WHERE accountId=? AND folderId=?')
      .get(accountId, previousId) as { position: number; createdAt: number; container: number } | undefined
    if (previousDrawer) {
      const children = this.db
        .prepare('SELECT folderId,position FROM favorite_drawer_members WHERE accountId=? AND drawerId=?')
        .all(accountId, previousId) as { folderId: string; position: number }[]
      const targetDrawer = this.db
        .prepare('SELECT 1 FROM favorite_drawers WHERE accountId=? AND folderId=?')
        .get(accountId, folderId)
      const insertChild = this.db.prepare(
        'INSERT OR IGNORE INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)'
      )
      if (targetDrawer) {
        // Both records are drawers: fold the old drawer's children into the kept one.
        for (const child of children)
          if (child.folderId !== folderId)
            insertChild.run(accountId, folderId, child.folderId, child.position)
        this.db
          .prepare('DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?')
          .run(accountId, previousId)
      } else {
        // Deleting the old drawer row cascades its children, so recreate the
        // drawer on the kept record and re-add them. Keeping its container flag
        // preserves whether the drawer stays local-only.
        this.db
          .prepare('DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?')
          .run(accountId, previousId)
        this.db
          .prepare(
            'INSERT INTO favorite_drawers(accountId,folderId,position,createdAt,container) VALUES(?,?,?,?,?)'
          )
          .run(
            accountId,
            folderId,
            previousDrawer.position,
            previousDrawer.createdAt,
            previousDrawer.container
          )
        for (const child of children)
          if (child.folderId !== folderId)
            insertChild.run(accountId, folderId, child.folderId, child.position)
      }
    }
    // The old record may itself have been a child folder of another drawer.
    const owner = this.db
      .prepare('SELECT drawerId FROM favorite_drawer_members WHERE accountId=? AND folderId=?')
      .get(accountId, previousId) as { drawerId: string } | undefined
    if (!owner) return
    this.db
      .prepare('DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=? AND folderId=?')
      .run(accountId, owner.drawerId, previousId)
    const targetUsed = this.db
      .prepare('SELECT 1 FROM favorite_drawer_members WHERE accountId=? AND folderId=?')
      .get(accountId, folderId)
    const targetIsDrawer = this.db
      .prepare('SELECT 1 FROM favorite_drawers WHERE accountId=? AND folderId=?')
      .get(accountId, folderId)
    if (targetUsed || targetIsDrawer) return
    const position = Number(
      (
        this.db
          .prepare(
            'SELECT coalesce(max(position),-1)+1 AS p FROM favorite_drawer_members WHERE accountId=? AND drawerId=?'
          )
          .get(accountId, owner.drawerId) as { p: number }
      ).p
    )
    this.db
      .prepare(
        'INSERT OR IGNORE INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)'
      )
      .run(accountId, owner.drawerId, folderId, position)
  }
  private queue(
    accountId: string,
    kind: string,
    folderId: string,
    workId: string,
    title = '',
    isPrivate = false
  ): void {
    this.db
      .prepare(
        `INSERT INTO favorite_write_ops(accountId,kind,folderId,workId,title,isPrivate,createdAt)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(accountId,kind,folderId,workId)
        DO UPDATE SET title=excluded.title,isPrivate=excluded.isPrivate`
      )
      .run(accountId, kind, folderId, workId, title, +isPrivate, Date.now())
  }
  status(accountId: string, workId: string): { collected: boolean; synced: boolean } {
    // Collection imports are local drawer content, never a cloud favorite.
    const collected = !!this.db
      .prepare("SELECT 1 FROM saved_items WHERE accountId=? AND workId=? AND origin='favorite'")
      .get(accountId, workId)
    const override = this.db
      .prepare('SELECT synced FROM favorite_default_overrides WHERE accountId=? AND workId=?')
      .get(accountId, workId) as { synced: number } | undefined
    return {
      collected,
      synced: override ? !!override.synced : collected
    }
  }
  private verifyIdentity(accountId: string, remoteId: string): void {
    if (this.db.prepare('SELECT remoteId FROM accounts WHERE id=?').get(accountId)?.remoteId !== remoteId)
      throw new AppError('IDENTITY_MISMATCH', '账号身份已变化，收藏结果未写入其他账号。')
  }
  private remember(accountId: string, folder: FavoriteFolder): void {
    // A paused sync may finish later. Preserve this explicitly confirmed change
    // when that older scan prunes entries it did not encounter.
    const run = this.task(accountId)?.id ?? 'manual'
    this.db
      .prepare(
        `INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,?,?)
      ON CONFLICT(accountId,id) DO UPDATE SET title=excluded.title,remoteCount=max(saved_folders.remoteCount,excluded.remoteCount),seenRun=excluded.seenRun`
      )
      .run(accountId, folder.id, folder.title, folder.remoteCount, run)
  }
  rememberFolder(accountId: string, remoteId: string, folder: FavoriteFolder): FavoriteFolder {
    return this.transaction(() => {
      this.verifyIdentity(accountId, remoteId)
      this.remember(accountId, folder)
      this.db
        .prepare(
          `INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally)
          VALUES(?,?,?,?,?,?)
          ON CONFLICT(accountId,localId) DO UPDATE SET
          remoteId=coalesce(excluded.remoteId,favorite_folder_links.remoteId),
          localOnly=min(favorite_folder_links.localOnly,excluded.localOnly),isPrivate=excluded.isPrivate,
          managedLocally=max(favorite_folder_links.managedLocally,excluded.managedLocally)`
        )
        .run(
          accountId,
          folder.id,
          folder.remoteId ?? (folder.localOnly ? null : folder.id),
          +!!folder.localOnly,
          +!!folder.private,
          +(!!folder.managedLocally || !!folder.localOnly)
        )
      return {
        ...folder,
        localCount: this.folders(accountId).find((entry) => entry.id === folder.id)!.localCount
      }
    })
  }
  confirm(input: {
    accountId: string
    remoteId: string
    work: Work
    folder?: FavoriteFolder
    queueWrite?: boolean
    queueFavoriteAdd?: boolean
    favoriteAddIntent?: boolean
    /** The caller already confirmed this change with the platform. */
    synced?: boolean
  }): null {
    return this.transaction(() => {
      if (input.remoteId) this.verifyIdentity(input.accountId, input.remoteId)
      const work = input.work
      // Confirmed favorites come from a detail response; only fill a missing
      // cover so the portrait list cover and its cache entry stay in place.
      const stored = this.db.prepare('SELECT coverUrl FROM works WHERE id=?').get(work.id)?.coverUrl
      const coverUrl = typeof stored === 'string' && stored.trim() ? null : work.coverUrl
      this.db
        .prepare(
          `INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId,authorUrl,durationMs,awemeType,diggCount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=coalesce(excluded.coverUrl,works.coverUrl),mediaType=CASE WHEN works.mediaType='text' THEN 'text' ELSE excluded.mediaType END,isLive=excluded.isLive,authorId=coalesce(excluded.authorId,works.authorId),authorUrl=coalesce(excluded.authorUrl,works.authorUrl),durationMs=CASE WHEN excluded.durationMs>0 THEN excluded.durationMs ELSE works.durationMs END,awemeType=coalesce(excluded.awemeType,works.awemeType),diggCount=coalesce(excluded.diggCount,works.diggCount)`
        )
        .run(
          work.id,
          work.title,
          work.author,
          work.publishedAt,
          coverUrl,
          work.mediaType,
          +work.isLive,
          work.authorId ?? null,
          work.authorUrl ?? null,
          work.durationMs ?? 0,
          work.awemeType ?? null,
          work.diggCount ?? null
        )
      this.db
        .prepare('INSERT OR IGNORE INTO saved_items(accountId,workId,firstSeen) VALUES(?,?,?)')
        .run(input.accountId, work.id, Date.now())
      if (input.folder) {
        this.remember(input.accountId, input.folder)
        this.db
          .prepare(
            `INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(accountId,localId) DO UPDATE SET
            remoteId=coalesce(excluded.remoteId,favorite_folder_links.remoteId),
            localOnly=min(favorite_folder_links.localOnly,excluded.localOnly),isPrivate=excluded.isPrivate,
            managedLocally=max(favorite_folder_links.managedLocally,excluded.managedLocally)`
          )
          .run(
            input.accountId,
            input.folder.id,
            input.folder.remoteId ?? (input.folder.localOnly ? null : input.folder.id),
            +!!input.folder.localOnly,
            +!!input.folder.private,
            +(!!input.folder.managedLocally || !!input.folder.localOnly)
          )
        const task = this.task(input.accountId)
        this.db
          .prepare(
            `INSERT INTO saved_members VALUES(?,?,?,?) ON CONFLICT(accountId,folderId,workId) DO UPDATE SET seenRun=excluded.seenRun`
          )
          .run(input.accountId, input.folder.id, work.id, task?.id ?? 'manual')
        if (task) this.state.seen(task.id, input.accountId, input.folder.id, work.id, '', true)
        this.db
          .prepare(
            `INSERT INTO favorite_member_overrides(accountId,folderId,workId,desired,synced,updatedAt) VALUES(?,?,?,1,?,?)
            ON CONFLICT(accountId,folderId,workId) DO UPDATE SET desired=1,synced=excluded.synced,updatedAt=excluded.updatedAt`
          )
          .run(input.accountId, input.folder.id, work.id, input.synced ? 1 : 0, Date.now())
        if (input.queueWrite) {
          const link = this.db
            .prepare('SELECT localOnly FROM favorite_folder_links WHERE accountId=? AND localId=?')
            .get(input.accountId, input.folder.id)
          if (link?.localOnly)
            this.queue(
              input.accountId,
              'folder-create',
              input.folder.id,
              '',
              input.folder.title,
              !!input.folder.private
            )
          this.queue(input.accountId, 'folder-add', input.folder.id, work.id)
        }
      }
      if (input.favoriteAddIntent) {
        this.db
          .prepare(
            `INSERT INTO favorite_default_overrides(accountId,workId,synced) VALUES(?,?,?)
            ON CONFLICT(accountId,workId) DO UPDATE SET synced=excluded.synced`
          )
          .run(input.accountId, work.id, input.synced ? 1 : 0)
      }
      if (input.queueFavoriteAdd) this.queue(input.accountId, 'favorite-add', '', work.id)
      return null
    })
  }
  forgetFolderWork(input: {
    accountId: string
    remoteId: string
    folderId: string
    workId: string
    /** The caller already removed the cloud copy (or no cloud copy exists). */
    synced?: boolean
  }): null {
    return this.transaction(() => {
      if (input.remoteId) this.verifyIdentity(input.accountId, input.remoteId)
      const result = this.db
        .prepare('DELETE FROM saved_members WHERE accountId=? AND folderId=? AND workId=?')
        .run(input.accountId, input.folderId, input.workId)
      if (result.changes)
        this.db
          .prepare('UPDATE saved_folders SET remoteCount=max(0,remoteCount-1) WHERE accountId=? AND id=?')
          .run(input.accountId, input.folderId)
      // Any queued add for this membership is obsolete now; leaving it would let a
      // later writeback silently add the work back to the folder.
      this.db
        .prepare(
          "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=? AND workId=? AND kind='folder-add'"
        )
        .run(input.accountId, input.folderId, input.workId)
      // Keep the removal intent so a later sync cannot silently re-add a work
      // that is still present in the cloud because the remote write failed.
      this.db
        .prepare(
          `INSERT INTO favorite_member_overrides(accountId,folderId,workId,desired,synced,updatedAt) VALUES(?,?,?,0,?,?)
          ON CONFLICT(accountId,folderId,workId) DO UPDATE SET desired=0,synced=excluded.synced,updatedAt=excluded.updatedAt`
        )
        .run(input.accountId, input.folderId, input.workId, input.synced === false ? 0 : 1, Date.now())
      return null
    })
  }
  start(
    accountId: string,
    id: string,
    mode: 'sync' | 'update' = 'sync',
    stage: 'all' | 'folders' | 'folder' = 'all',
    folderId?: string | null
  ): FavoritesTask {
    if (mode === 'sync' && stage === 'folder') {
      if (!folderId) throw new AppError('INVALID_INPUT', '缺少要同步的收藏夹。')
      return this.startFolder(accountId, id, folderId)
    }
    const previous = this.task(accountId, mode)
    if (previous && previous.status !== 'completed') {
      // An explicit "sync folders" request always re-reads the collection list
      // instead of resuming a task that may already be past that stage (or in
      // the invalid folder stage without a folder id).
      if (mode === 'sync' && stage === 'folders') {
        return this.transaction(() => {
          this.db
            .prepare(
              "UPDATE saved_tasks SET stage='folders',folderId=NULL,cursor='0',status='running',reason=NULL,errorCode=NULL,targetFolderId=NULL,updatedAt=? WHERE id=?"
            )
            .run(Date.now(), previous.id)
          // Re-verify every folder's contents. Trusting jobs completed by an
          // earlier run would leave local memberships stale whenever the cloud
          // changed after that run, which is what users see as count mismatches.
          const jobs = this.db.prepare('SELECT folderId FROM saved_jobs WHERE taskId=?').all(previous.id) as {
            folderId: string
          }[]
          for (const job of jobs) {
            this.db
              .prepare("UPDATE saved_jobs SET completed=0,cursor='0' WHERE taskId=? AND folderId=?")
              .run(previous.id, job.folderId)
            this.db
              .prepare(
                'UPDATE saved_job_meta SET deferred=0,incomplete=0,reason=NULL,errorCode=NULL,scanId=? WHERE taskId=? AND folderId=?'
              )
              .run(randomUUID(), previous.id, job.folderId)
          }
          this.db
            .prepare('UPDATE saved_task_meta SET incomplete=0,skipped=0,partial=0 WHERE taskId=?')
            .run(previous.id)
          this.db
            .prepare("UPDATE saved_scan_members SET scanId='' WHERE taskId=? AND manual=0")
            .run(previous.id)
          this.db.prepare('DELETE FROM saved_item_scans WHERE taskId=?').run(previous.id)
          this.db.prepare('DELETE FROM saved_cursors WHERE taskId=?').run(previous.id)
          this.state.touch(previous.id)
          return this.task(accountId, mode)!
        })
      }
      if (mode === 'sync')
        this.db.prepare('UPDATE saved_tasks SET targetFolderId=NULL WHERE id=?').run(previous.id)
      return this.update(accountId, previous.id, 'running', null, null, mode)
    }
    if (mode === 'update') {
      this.db.prepare('DELETE FROM saved_updates WHERE accountId=?').run(accountId)
      this.db
        .prepare(
          "INSERT INTO saved_updates(accountId,id,cursor,status,updatedAt) VALUES(?,?,'0','running',?)"
        )
        .run(accountId, id, Date.now())
      return this.task(accountId, mode)!
    }
    this.db.prepare('DELETE FROM saved_tasks WHERE accountId=?').run(accountId)
    this.db
      .prepare(
        `INSERT INTO saved_tasks(accountId,id,stage,cursor,status,updatedAt) VALUES(?,?,?,'0','running',?)`
      )
      .run(accountId, id, stage, Date.now())
    this.state.touch(id)
    return this.task(accountId)!
  }
  /**
   * Revisits one cloud-backed folder only. Its job is reset and re-read while
   * every other job keeps its progress and deferred state, so other known
   * issues stay visible and interrupted folders are not resumed unexpectedly.
   */
  private startFolder(accountId: string, id: string, folderId: string): FavoritesTask {
    return this.transaction(() => {
      const link = this.db
        .prepare(
          'SELECT remoteId,localOnly,localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?'
        )
        .get(accountId, folderId) as
        | { remoteId: string | null; localOnly: number; localMedia: number }
        | undefined
      const remoteId = link && !link.localOnly && !link.localMedia ? link.remoteId : null
      if (!remoteId)
        throw new AppError('INVALID_INPUT', '这个收藏夹只在本机，没有可同步的云端收藏夹。')
      const previous = this.task(accountId)
      const taskId = previous?.id ?? id
      if (previous)
        this.db
          .prepare(
            "UPDATE saved_tasks SET stage='folder',folderId=?,cursor='0',status='running',reason=NULL,errorCode=NULL,targetFolderId=?,updatedAt=? WHERE id=?"
          )
          .run(remoteId, remoteId, Date.now(), previous.id)
      else {
        this.db.prepare('DELETE FROM saved_tasks WHERE accountId=?').run(accountId)
        this.db
          .prepare(
            "INSERT INTO saved_tasks(accountId,id,stage,folderId,cursor,status,targetFolderId,updatedAt) VALUES(?,?,'folder',?,'0','running',?,?)"
          )
          .run(accountId, taskId, remoteId, remoteId, Date.now())
      }
      this.db
        .prepare(
          'INSERT OR IGNORE INTO saved_jobs(taskId,folderId,position) VALUES(?,?,(SELECT coalesce(max(position),-1)+1 FROM saved_jobs WHERE taskId=?))'
        )
        .run(taskId, remoteId, taskId)
      this.db
        .prepare('INSERT OR IGNORE INTO saved_job_meta(taskId,folderId,scanId) VALUES(?,?,?)')
        .run(taskId, remoteId, randomUUID())
      this.db
        .prepare("UPDATE saved_jobs SET completed=0,cursor='0' WHERE taskId=? AND folderId=?")
        .run(taskId, remoteId)
      this.db
        .prepare(
          'UPDATE saved_job_meta SET deferred=0,incomplete=0,emptyConfirm=0,reason=NULL,errorCode=NULL,scanId=? WHERE taskId=? AND folderId=?'
        )
        .run(randomUUID(), taskId, remoteId)
      this.db
        .prepare("UPDATE saved_scan_members SET scanId='' WHERE taskId=? AND folderId=? AND manual=0")
        .run(taskId, remoteId)
      this.db
        .prepare('DELETE FROM saved_cursors WHERE taskId=? AND scope=?')
        .run(taskId, `folder:${remoteId}`)
      this.db
        .prepare('UPDATE saved_task_meta SET incomplete=0,skipped=0,partial=0 WHERE taskId=?')
        .run(taskId)
      this.state.touch(taskId)
      return this.task(accountId)!
    })
  }
  update(
    accountId: string,
    taskId: string,
    status: FavoritesTask['status'],
    reason: string | null,
    errorCode: string | null = null,
    mode: 'sync' | 'update' = 'sync'
  ): FavoritesTask {
    const task = this.task(accountId, mode)
    if (!task || task.id !== taskId) throw new AppError('TASK_CHANGED', '收藏同步任务已变化，请重新读取。')
    if (task.status === 'completed' && status === 'running')
      throw new AppError('NO_MORE', '本轮同步已完成，请重新同步。')
    if (task.status === 'partial' && status !== 'running') return task
    if (task.status === 'partial' && status === 'running') {
      return this.transaction(() => {
        if (mode === 'update') {
          this.db.prepare("UPDATE saved_updates SET cursor='0',incomplete=0,skipped=0 WHERE id=?").run(taskId)
          this.db.prepare('DELETE FROM saved_update_cursors WHERE taskId=?').run(taskId)
        } else {
          const jobs = this.db
            .prepare('SELECT folderId FROM saved_job_meta WHERE taskId=? AND deferred=1')
            .all(taskId)
          for (const job of jobs) {
            this.state.importManual(taskId)
            this.db
              .prepare(
                'UPDATE saved_job_meta SET deferred=0,incomplete=0,scanId=?,reason=NULL,errorCode=NULL WHERE taskId=? AND folderId=?'
              )
              .run(randomUUID(), taskId, job.folderId!)
            this.db
              .prepare("UPDATE saved_jobs SET cursor='0',completed=0 WHERE taskId=? AND folderId=?")
              .run(taskId, job.folderId!)
            this.db
              .prepare("UPDATE saved_scan_members SET scanId='' WHERE taskId=? AND folderId=? AND manual=0")
              .run(taskId, job.folderId!)
            this.db
              .prepare('DELETE FROM saved_cursors WHERE taskId=? AND scope=?')
              .run(taskId, `folder:${job.folderId}`)
          }
          if (task.incomplete) {
            this.db
              .prepare("DELETE FROM saved_cursors WHERE taskId=? AND scope IN ('all:','folders:')")
              .run(taskId)
            this.db.prepare('DELETE FROM saved_item_scans WHERE taskId=?').run(taskId)
            this.db
              .prepare("UPDATE saved_tasks SET stage='all',folderId=NULL,cursor='0' WHERE id=?")
              .run(taskId)
            this.db.prepare('UPDATE saved_task_meta SET incomplete=0,skipped=0 WHERE taskId=?').run(taskId)
          } else {
            // Clear the stale partial flag before advancing; advance() re-derives it.
            this.state.partial(taskId, false)
            this.advance(taskId)
          }
        }
        // Advancing may already have confirmed that nothing remains. Never force
        // a finished task back to running with an empty folder stage.
        const advanced = this.task(accountId, mode)!
        if (mode !== 'update' && advanced.status === 'completed') return advanced
        this.db
          .prepare(
            `UPDATE ${mode === 'update' ? 'saved_updates' : 'saved_tasks'} SET status='running',reason=NULL,errorCode=NULL,updatedAt=? WHERE id=?`
          )
          .run(Date.now(), taskId)
        if (mode !== 'update') this.state.touch(taskId)
        return this.task(accountId, mode)!
      })
    }
    if (task.status !== 'completed')
      this.db
        .prepare(
          `UPDATE ${mode === 'update' ? 'saved_updates' : 'saved_tasks'} SET status=?,reason=?,errorCode=?,updatedAt=? WHERE id=?`
        )
        .run(
          mode !== 'update' && status === 'partial' ? 'paused' : status,
          reason,
          errorCode,
          Date.now(),
          taskId
        )
    if (mode !== 'update') {
      this.state.partial(taskId, status === 'partial')
      this.state.touch(taskId)
    }
    return this.task(accountId, mode)!
  }
  private advance(taskId: string): void {
    const target =
      (
        this.db.prepare('SELECT targetFolderId FROM saved_tasks WHERE id=?').get(taskId) as
          | { targetFolderId: string | null }
          | undefined
      )?.targetFolderId ?? null
    const next = this.db
      .prepare(
        'SELECT j.folderId,j.cursor FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) WHERE taskId=? AND j.completed=0 AND m.deferred=0 AND (? IS NULL OR j.folderId=?) ORDER BY j.position LIMIT 1'
      )
      .get(taskId, target, target)
    const warning = !!this.db
      .prepare(
        'SELECT 1 FROM saved_task_meta WHERE taskId=? AND incomplete<>0 UNION ALL SELECT 1 FROM saved_job_meta WHERE taskId=? AND deferred=1 LIMIT 1'
      )
      .get(taskId, taskId)
    const checkpoint = !next && warning ? this.state.legacyCheckpoint(taskId) : null
    // Never leave a non-completed task in the folder stage without a folder id:
    // folder items cannot be requested without `collects_id`.
    const stage = checkpoint?.stage ?? (next ? 'folder' : 'folders')
    this.db
      .prepare(
        'UPDATE saved_tasks SET stage=?,folderId=?,cursor=?,status=?,reason=?,errorCode=?,updatedAt=? WHERE id=?'
      )
      .run(
        stage,
        checkpoint?.folderId ?? next?.folderId ?? null,
        checkpoint?.cursor ?? next?.cursor ?? '0',
        next ? 'running' : warning ? 'paused' : 'completed',
        next
          ? null
          : warning
            ? '可处理的收藏夹已同步；部分条目或收藏夹待复查，原有分类已保留。'
            : '收藏作品和收藏夹均已同步到平台返回末尾。',
        !next && warning ? 'PARTIAL_SYNC' : null,
        Date.now(),
        taskId
      )
    this.state.partial(taskId, !next && warning)
    // A single-folder run ends here; later resumes may read any pending folder.
    if (!next) this.db.prepare('UPDATE saved_tasks SET targetFolderId=NULL WHERE id=?').run(taskId)
    this.state.touch(taskId)
  }
  defer(input: {
    accountId: string
    taskId: string
    folderId: string
    requestCursor: string
    reason: string
    errorCode: string
  }): FavoritesTask {
    return this.transaction(() => {
      const task = this.task(input.accountId)
      if (
        !task ||
        task.id !== input.taskId ||
        task.status !== 'running' ||
        task.stage !== 'folder' ||
        task.folderId !== input.folderId ||
        task.cursor !== input.requestCursor
      )
        throw new AppError('TASK_CHANGED', '收藏夹任务已变化，旧结果未提交。')
      this.db
        .prepare(
          'UPDATE saved_job_meta SET deferred=1,incomplete=1,reason=?,errorCode=? WHERE taskId=? AND folderId=?'
        )
        .run(input.reason, input.errorCode, task.id, task.folderId)
      const localFolderId = String(
        this.db
          .prepare('SELECT localId FROM favorite_folder_links WHERE accountId=? AND remoteId=?')
          .get(input.accountId, task.folderId)?.localId ?? task.folderId
      )
      this.state.protect(task.id, input.accountId, localFolderId)
      this.advance(task.id)
      return this.task(input.accountId)!
    })
  }
  /**
   * With cloud writeback enabled the favorites library mirrors the cloud:
   * after a clean full scan of the favorites list, works the cloud no longer
   * returns leave the local library (and, through the foreign key, every
   * folder membership). Unavailable works and works with pending writeback
   * stay, so an empty reply cannot erase them by accident.
   */
  private mirrorFavorites(accountId: string, taskId: string): void {
    this.db
      .prepare(
        `DELETE FROM saved_items
        WHERE accountId=? AND origin='favorite'
          AND NOT EXISTS(SELECT 1 FROM saved_item_scans s WHERE s.taskId=? AND s.accountId=saved_items.accountId AND s.workId=saved_items.workId)
          AND NOT EXISTS(SELECT 1 FROM favorite_default_overrides o WHERE o.accountId=saved_items.accountId AND o.workId=saved_items.workId AND o.synced=0)
          AND NOT EXISTS(SELECT 1 FROM favorite_write_ops w WHERE w.accountId=saved_items.accountId AND w.workId=saved_items.workId)
          AND NOT EXISTS(SELECT 1 FROM works k WHERE k.id=saved_items.workId AND k.unavailableAt IS NOT NULL)`
      )
      .run(accountId, taskId)
  }
  private writeWork(
    accountId: string,
    work: Work,
    origin: 'favorite' | 'drawer-import' | 'local-import' = 'favorite'
  ): number {
    const stored = this.db.prepare('SELECT coverUrl FROM works WHERE id=?').get(work.id)?.coverUrl
    this.db
      .prepare(
        "INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId,authorUrl,durationMs,awemeType,diggCount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=coalesce(excluded.coverUrl,works.coverUrl),mediaType=CASE WHEN works.mediaType='text' THEN 'text' ELSE excluded.mediaType END,isLive=excluded.isLive,authorId=coalesce(excluded.authorId,works.authorId),authorUrl=coalesce(excluded.authorUrl,works.authorUrl),durationMs=CASE WHEN excluded.durationMs>0 THEN excluded.durationMs ELSE works.durationMs END,awemeType=coalesce(excluded.awemeType,works.awemeType),diggCount=coalesce(excluded.diggCount,works.diggCount)"
      )
      .run(
        work.id,
        work.title,
        work.author,
        work.publishedAt,
        keptCoverUrl(typeof stored === 'string' ? stored : null, work.coverUrl),
        work.mediaType,
        +work.isLive,
        work.authorId ?? null,
        work.authorUrl ?? null,
        work.durationMs ?? 0,
        work.awemeType ?? null,
        work.diggCount ?? null
      )
    // A work returned by a favorites list scan is reachable again: drop the
    // unavailable mark so the list shows it without a separate detail check.
    this.db
      .prepare(
        'UPDATE works SET unavailableAt=NULL,unavailableCoverCached=0 WHERE id=? AND unavailableAt IS NOT NULL'
      )
      .run(work.id)
    return Number(
      this.db
        .prepare('INSERT OR IGNORE INTO saved_items(accountId,workId,firstSeen,origin) VALUES(?,?,?,?)')
        .run(accountId, work.id, Date.now(), origin).changes
    )
  }
  private saveUpdate(input: FavoritesPage): FavoritesTask {
    return this.transaction(() => {
      const task = this.task(input.accountId, 'update')
      if (
        !task ||
        task.id !== input.taskId ||
        task.status !== 'running' ||
        task.cursor !== (input.checkpointCursor ?? input.requestCursor)
      )
        throw new AppError('TASK_CHANGED', '收藏更新断点已变化，本页未保存。')
      this.verifyIdentity(input.accountId, input.remoteId)
      const known =
        !!input.items?.length &&
        !input.skipped?.length &&
        input.items.every(
          (item) =>
            !!this.db
              .prepare('SELECT 1 FROM saved_items WHERE accountId=? AND workId=?')
              .get(input.accountId, item.id)
        )
      const traversed = input.traversedCursors ?? [input.requestCursor]
      if (
        !traversed.length ||
        traversed.length > 6 ||
        traversed[0] !== task.cursor ||
        traversed.at(-1) !== input.requestCursor ||
        new Set(traversed).size !== traversed.length ||
        (input.hasMore &&
          (traversed.includes(input.cursor) ||
            this.db
              .prepare('SELECT 1 FROM saved_update_cursors WHERE taskId=? AND cursor=?')
              .get(task.id, input.cursor)))
      )
        throw new AppError('CURSOR_STALLED', '收藏更新游标重复或探查范围无效。')
      if (input.hasMore && !input.items?.length && !input.skipped?.length)
        throw new AppError('EMPTY_PAGE', '收藏更新返回异常空页，断点未推进。')
      for (const cursor of traversed)
        this.db.prepare('INSERT OR IGNORE INTO saved_update_cursors VALUES(?,?)').run(task.id, cursor)
      let added = 0
      for (const item of input.items ?? []) added += this.writeWork(input.accountId, item)
      const incomplete = task.incomplete || input.skipped?.length || input.incomplete ? 1 : 0
      const done = !input.hasMore || known
      this.db
        .prepare(
          'UPDATE saved_updates SET cursor=?,status=?,pages=pages+1,received=received+?,added=added+?,incomplete=?,skipped=skipped+?,reason=?,errorCode=?,updatedAt=? WHERE id=?'
        )
        .run(
          input.cursor,
          done ? (incomplete ? 'partial' : 'completed') : 'running',
          input.received ?? input.items?.length ?? 0,
          added,
          incomplete,
          input.skipped?.length ?? 0,
          done
            ? incomplete
              ? '收藏新增已更新，部分异常条目待复查。'
              : '收藏新增已更新，历史同步断点保留。'
            : null,
          done && incomplete ? 'PARTIAL_SYNC' : null,
          Date.now(),
          task.id
        )
      return this.task(input.accountId, 'update')!
    })
  }
  save(input: FavoritesPage): FavoritesTask {
    if (input.mode === 'update') return this.saveUpdate(input)
    return this.transaction(() => {
      const task = this.task(input.accountId)
      if (
        !task ||
        task.id !== input.taskId ||
        task.status !== 'running' ||
        task.stage !== input.stage ||
        task.folderId !== input.folderId ||
        task.cursor !== (input.checkpointCursor ?? input.requestCursor)
      )
        throw new AppError('TASK_CHANGED', '收藏同步范围或断点已变化，本页未保存。')
      if (
        this.db.prepare('SELECT remoteId FROM accounts WHERE id=?').get(input.accountId)?.remoteId !==
        input.remoteId
      )
        throw new AppError('IDENTITY_MISMATCH', '账号身份已变化，本页未保存。')
      const scope = task.stage + ':' + (task.folderId ?? '')
      const localFolderId =
        task.stage === 'folder'
          ? String(
              this.db
                .prepare('SELECT localId FROM favorite_folder_links WHERE accountId=? AND remoteId=?')
                .get(input.accountId, task.folderId)?.localId ?? task.folderId
            )
          : null
      const traversed = input.traversedCursors ?? [input.requestCursor]
      if (
        !traversed.length ||
        traversed.length > 6 ||
        traversed[0] !== task.cursor ||
        traversed.at(-1) !== input.requestCursor ||
        new Set(traversed).size !== traversed.length
      )
        throw new AppError('CURSOR_STALLED', '收藏空页探查范围无效，原断点保留。')
      if (
        input.hasMore &&
        (traversed.includes(input.cursor) ||
          this.db
            .prepare('SELECT 1 FROM saved_cursors WHERE taskId=? AND scope=? AND cursor=?')
            .get(task.id, scope, input.cursor))
      )
        throw new AppError('CURSOR_STALLED', '收藏分页游标重复，已保留断点。')
      if (input.hasMore && !(input.items?.length || input.folders?.length || input.skipped?.length))
        throw new AppError('INVALID_RESPONSE', '收藏接口返回异常空页，进度未推进。')
      for (const cursor of traversed)
        this.db.prepare('INSERT OR IGNORE INTO saved_cursors VALUES(?,?,?)').run(task.id, scope, cursor)
      const incomplete = !!input.skipped?.length || !!input.incomplete
      if (incomplete) {
        if (task.stage === 'folder')
          this.db
            .prepare('UPDATE saved_job_meta SET incomplete=1 WHERE taskId=? AND folderId=?')
            .run(task.id, task.folderId)
        else
          this.db
            .prepare('UPDATE saved_task_meta SET incomplete=incomplete|? WHERE taskId=?')
            .run(task.stage === 'all' ? 1 : 2, task.id)
        if (task.stage === 'folder') this.state.protect(task.id, input.accountId, localFolderId!)
        if (task.stage === 'folders')
          this.db
            .prepare('UPDATE saved_folders SET seenRun=? WHERE accountId=?')
            .run(task.id, input.accountId)
      }
      let added = 0
      const memberRun = task.stage === 'folder' ? this.memberRun(input.accountId, task.folderId!) : ''
      const folderSyncedAt =
        task.stage === 'folder'
          ? Number(
              this.db
                .prepare('SELECT syncedAt FROM saved_folders WHERE accountId=? AND id=?')
                .get(input.accountId, localFolderId)?.syncedAt ?? 0
            )
          : 0
      for (const work of input.items ?? []) {
        added += this.writeWork(input.accountId, work)
        if (task.stage === 'all')
          this.db
            .prepare('INSERT OR IGNORE INTO saved_item_scans(taskId,accountId,workId) VALUES(?,?,?)')
            .run(task.id, input.accountId, work.id)
        if (task.stage === 'folder') {
          const memberOverride = this.db
            .prepare(
              'SELECT desired,synced,updatedAt FROM favorite_member_overrides WHERE accountId=? AND folderId=? AND workId=?'
            )
            .get(input.accountId, localFolderId, work.id) as
            { desired: number; synced: number; updatedAt: number } | undefined
          // A local removal wins while it is newer than the last confirmed sync.
          // Once the cloud re-adds the work after that sync, the cloud wins instead.
          const staleRemoval =
            memberOverride?.desired === 0 &&
            memberOverride.synced === 1 &&
            memberOverride.updatedAt > 0 &&
            memberOverride.updatedAt <= folderSyncedAt
          if (memberOverride?.desired === 0 && !staleRemoval) continue
          if (staleRemoval)
            this.db
              .prepare('DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=? AND workId=?')
              .run(input.accountId, localFolderId, work.id)
          this.db
            .prepare(
              'INSERT INTO saved_members VALUES(?,?,?,?) ON CONFLICT(accountId,folderId,workId) DO UPDATE SET seenRun=excluded.seenRun'
            )
            .run(input.accountId, localFolderId, work.id, task.id)
          this.state.seen(
            task.id,
            input.accountId,
            localFolderId!,
            work.id,
            memberRun,
            memberOverride?.desired === 1
          )
        }
      }
      for (const folder of input.folders ?? []) {
        const linked = this.db
          .prepare(
            'SELECT localId,localTitle,hiddenLocally FROM favorite_folder_links WHERE accountId=? AND remoteId=?'
          )
          .get(input.accountId, folder.id)
        if (linked?.hiddenLocally) continue
        const localId = String(linked?.localId ?? folder.id)
        const title = String(linked?.localTitle ?? folder.title)
        this.db
          .prepare(
            'INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,?,?) ON CONFLICT(accountId,id) DO UPDATE SET title=excluded.title,remoteCount=excluded.remoteCount,seenRun=excluded.seenRun'
          )
          .run(input.accountId, localId, title, folder.remoteCount, task.id)
        this.db
          .prepare(
            `INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,hiddenLocally)
            VALUES(?,?,?,0,?,0,0)
            ON CONFLICT(accountId,localId) DO UPDATE SET remoteId=excluded.remoteId,localOnly=0,isPrivate=excluded.isPrivate`
          )
          .run(input.accountId, localId, folder.id, +!!folder.private)
        this.db
          .prepare(
            'INSERT OR IGNORE INTO saved_jobs(taskId,folderId,position) VALUES(?,?,(SELECT count(*) FROM saved_jobs WHERE taskId=?))'
          )
          .run(task.id, folder.id, task.id)
        this.db
          .prepare('INSERT OR IGNORE INTO saved_job_meta(taskId,folderId,scanId) VALUES(?,?,?)')
          .run(task.id, folder.id, randomUUID())
      }
      this.db
        .prepare(
          'UPDATE saved_tasks SET cursor=?,pages=pages+1,received=received+?,added=added+?,reason=NULL,errorCode=NULL,updatedAt=? WHERE id=?'
        )
        .run(input.cursor, input.received ?? input.items?.length ?? 0, added, Date.now(), task.id)
      this.db
        .prepare('UPDATE saved_task_meta SET skipped=skipped+? WHERE taskId=?')
        .run(input.skipped?.length ?? 0, task.id)
      if (!input.hasMore) {
        if (task.stage === 'all') {
          if (input.syncFavorites && !(this.state.read(task.id).incomplete & 1))
            this.mirrorFavorites(input.accountId, task.id)
          this.db.prepare('DELETE FROM saved_item_scans WHERE taskId=?').run(task.id)
          this.db.prepare("UPDATE saved_tasks SET stage='folders',cursor='0' WHERE id=?").run(task.id)
        } else {
          if (task.stage === 'folders') {
            if (!(this.state.read(task.id).incomplete & 2))
              this.db
                .prepare(
                  `DELETE FROM saved_folders WHERE accountId=? AND seenRun<>?
                  AND id NOT IN (SELECT localId FROM favorite_folder_links WHERE accountId=? AND localOnly=1)
                  AND id NOT IN (SELECT folderId FROM favorite_write_ops WHERE accountId=? AND folderId<>'')`
                )
                .run(input.accountId, task.id, input.accountId, input.accountId)
            this.db
              .prepare(
                'DELETE FROM favorite_folder_links WHERE accountId=? AND localOnly=0 AND hiddenLocally=0 AND localId NOT IN (SELECT id FROM saved_folders WHERE accountId=?)'
              )
              .run(input.accountId, input.accountId)
            this.db
              .prepare(
                `DELETE FROM saved_jobs WHERE taskId=? AND NOT EXISTS(
                SELECT 1 FROM saved_folders f LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
                WHERE f.accountId=? AND coalesce(l.remoteId,f.id)=saved_jobs.folderId)`
              )
              .run(task.id, input.accountId)
          } else {
            const meta = this.db
              .prepare('SELECT incomplete,emptyConfirm FROM saved_job_meta WHERE taskId=? AND folderId=?')
              .get(task.id, task.folderId) as { incomplete: number; emptyConfirm: number } | undefined
            // Only visible cloud-backed members can be lost by accepting an
            // empty reply. Unavailable works are never returned by the cloud
            // folder listing, and locally added works (desired=1) are kept by
            // the completion rules below, so neither contradicts an empty page.
            const cloudVisible = Number(
              this.db
                .prepare(
                  `SELECT count(*) AS total FROM saved_members m
                  JOIN works w ON w.id=m.workId
                  WHERE m.accountId=? AND m.folderId=? AND w.unavailableAt IS NULL
                    AND NOT EXISTS(SELECT 1 FROM favorite_member_overrides o
                      WHERE o.accountId=m.accountId AND o.folderId=m.folderId AND o.workId=m.workId AND o.desired=1)`
                )
                .get(input.accountId, localFolderId)?.total ?? 0
            )
            const emptyPage =
              task.cursor === '0' && !input.items?.length && !input.skipped?.length && !input.incomplete
            if (emptyPage) {
              // A single empty reply that contradicts visible cloud-backed
              // members may be a temporary platform answer. Keep everything
              // once, then accept a second empty reply for the same folder.
              if (cloudVisible > 0 && !meta?.emptyConfirm)
                this.db
                  .prepare(
                    'UPDATE saved_job_meta SET incomplete=1,emptyConfirm=1 WHERE taskId=? AND folderId=?'
                  )
                  .run(task.id, task.folderId)
              else
                this.db
                  .prepare(
                    'UPDATE saved_job_meta SET incomplete=0,emptyConfirm=0 WHERE taskId=? AND folderId=?'
                  )
                  .run(task.id, task.folderId)
            } else
              this.db
                .prepare('UPDATE saved_job_meta SET emptyConfirm=0 WHERE taskId=? AND folderId=?')
                .run(task.id, task.folderId)
            const dirty = !!this.db
              .prepare('SELECT incomplete FROM saved_job_meta WHERE taskId=? AND folderId=?')
              .get(task.id, task.folderId)?.incomplete
            if (dirty) this.state.protect(task.id, input.accountId, localFolderId!)
            if (!dirty) {
              // A locally added work that the cloud no longer has, after that
              // addition was already confirmed by an earlier sync, follows the
              // cloud. The inverse (cloud re-adds a locally removed work) is
              // handled per item above.
              this.db
                .prepare(
                  `DELETE FROM favorite_member_overrides
                  WHERE accountId=? AND folderId=? AND desired=1 AND synced=1
                    AND updatedAt>0 AND updatedAt<=?
                    AND workId NOT IN (
                      SELECT workId FROM saved_scan_members WHERE taskId=? AND folderId=? AND scanId=?
                    )`
                )
                .run(input.accountId, localFolderId, folderSyncedAt, task.id, localFolderId, memberRun)
              this.db
                .prepare(
                  `INSERT INTO saved_members(accountId,folderId,workId,seenRun)
                  SELECT o.accountId,o.folderId,o.workId,? FROM favorite_member_overrides o
                  JOIN saved_items i ON i.accountId=o.accountId AND i.workId=o.workId
                  WHERE o.accountId=? AND o.folderId=? AND o.desired=1
                  ON CONFLICT(accountId,folderId,workId) DO UPDATE SET seenRun=excluded.seenRun`
                )
                .run(task.id, input.accountId, localFolderId)
              this.state.importManual(task.id)
              this.db
                .prepare(
                  `DELETE FROM saved_members WHERE accountId=? AND folderId=?
                  AND NOT EXISTS(SELECT 1 FROM saved_scan_members s WHERE s.taskId=? AND s.accountId=saved_members.accountId AND s.folderId=saved_members.folderId AND s.workId=saved_members.workId AND (s.scanId=? OR s.manual=1))
                  AND NOT EXISTS(SELECT 1 FROM works w WHERE w.id=saved_members.workId AND w.unavailableAt IS NOT NULL)`
                )
                .run(input.accountId, localFolderId, task.id, memberRun)
              this.db
                .prepare('UPDATE saved_folders SET syncedAt=? WHERE accountId=? AND id=?')
                .run(Date.now(), input.accountId, localFolderId)
            }
            this.db
              .prepare(
                'UPDATE saved_job_meta SET deferred=?,reason=?,errorCode=? WHERE taskId=? AND folderId=?'
              )
              .run(
                dirty ? 1 : 0,
                dirty ? '本轮存在异常条目或空页，旧分类保留，等待复查。' : null,
                dirty ? 'INCOMPLETE_FOLDER' : null,
                task.id,
                task.folderId
              )
            this.db
              .prepare('UPDATE saved_jobs SET completed=?,cursor=? WHERE taskId=? AND folderId=?')
              .run(dirty ? 0 : 1, input.cursor, task.id, task.folderId)
          }
          this.advance(task.id)
        }
      } else if (task.stage === 'folder')
        this.db
          .prepare('UPDATE saved_jobs SET cursor=? WHERE taskId=? AND folderId=?')
          .run(input.cursor, task.id, task.folderId)
      this.state.touch(task.id)
      return this.task(input.accountId)!
    })
  }
}
