import { FavoritesStore, favoritesMigration } from './favorites'
import { FavoriteState, favoriteStateSchema } from './favorite-state'
import {
  clearLikedOrderTailExtra,
  ensureLikedFallback,
  likedOrderJoin,
  likedOrderSchema,
  likedOrderSort,
  recordLikedOrder,
  recordLikedOrderGeneration,
  recordLikedOrderTailExtra,
  recordLikedOrderUnfillable
} from './liked-order'
import { RuntimeEventsStore } from './runtime-events'
import { purgeAccountRows, purgeAccountBackups } from './account-purge'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type {
  Account,
  AuthorIdRefreshCheckpoint,
  CollectionTask,
  CoverRefreshCheckpoint,
  DurationRefreshCheckpoint,
  Filter,
  Query,
  TailCheckCheckpoint,
  UnavailableRefreshCheckpoint,
  Work
} from '../../shared/contracts'
import { MAX_BATCH_SIZE } from '../../shared/contracts'
import { keptCoverUrl } from '../../shared/media-url'
import type { Inputs, Replies } from './protocol'
import { AppError } from '../errors'
import { PlaybackStore } from './playback'
import { UnlikeStore } from './unlike'
import { appPreferencesSchema } from '../../shared/preferences'
import { resolveBackupDir } from '../backup-dir'
import { titleSortKey } from '../../shared/title-sort-key'

/** A pasted list of platform or local work IDs (space, comma or newline separated) is matched exactly as a set. */
function searchIdList(search: string): string[] | null {
  const tokens = search.split(/[\s,，、;；]+/).filter(Boolean)
  if (
    tokens.length < 2 ||
    !tokens.every((token) => /^\d{10,30}$/.test(token) || /^local-[0-9a-fA-F-]{36}$/.test(token))
  )
    return null
  return [...new Set(tokens)]
}

/**
 * Searching by platform ID (work ID, author ID or a pasted list of either) is
 * deliberate: show the matches even when unavailable works are hidden.
 */
function isPlatformIdSearch(search: string): boolean {
  const tokens = search.split(/[\s,，、;；]+/).filter(Boolean)
  return (
    tokens.length > 0 &&
    tokens.every((token) => /^\d{10,30}$/.test(token) || /^(?=.*[A-Za-z])[A-Za-z0-9_-]{8,200}$/.test(token))
  )
}

/** Author ID that is missing or not a valid sec_uid. */
const MISSING_AUTHOR_ID_SQL =
  "(w.authorId IS NULL OR trim(w.authorId)='' OR length(w.authorId) NOT BETWEEN 8 AND 200 OR w.authorId GLOB '*[^A-Za-z0-9_-]*')"
/**
 * Works whose detail fields are still incomplete. Works the platform already
 * reported as unavailable can never supply their fields, so queries that
 * request details for them filter those works out. The cover backfill is the
 * exception: it may still cache a cover the unavailable work already has.
 */
const MISSING_DETAIL_SQL = `(
  w.id NOT LIKE 'local-%'
  AND (
    ${MISSING_AUTHOR_ID_SQL}
    OR w.coverUrl IS NULL OR trim(w.coverUrl)=''
    OR (w.mediaType='video' AND w.durationMs<=0)
    OR w.diggCount IS NULL
  )
)`

export class Store {
  private readonly db: DatabaseSync
  private readonly events: RuntimeEventsStore
  private readonly favorites: FavoritesStore
  private readonly playback: PlaybackStore
  private readonly unlike: UnlikeStore
  constructor(private readonly file: string) {
    this.db = new DatabaseSync(file)
    this.db.function('title_key', (title) => titleSortKey(String(title ?? '')))
    this.events = new RuntimeEventsStore(this.db)
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
      const version = this.db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (version.user_version > 30) throw new Error('Database version is newer than this application')
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
      if (version.user_version > 0 && version.user_version < 6) {
        this.backup('before-v6')
      }
      if (version.user_version === 6) this.backup('before-v7')
      if (!version.user_version)
        this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, remoteId TEXT UNIQUE, nickname TEXT, avatarUrl TEXT, createdAt INTEGER NOT NULL);
      CREATE TABLE works (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, publishedAt INTEGER NOT NULL, coverUrl TEXT, mediaType TEXT NOT NULL, isLive INTEGER NOT NULL);
      CREATE TABLE account_items (accountId TEXT NOT NULL REFERENCES accounts(id), workId TEXT NOT NULL REFERENCES works(id), firstSeen INTEGER NOT NULL, PRIMARY KEY(accountId, workId));
      CREATE INDEX works_published ON works(publishedAt DESC, id);
      CREATE TABLE checkpoints (accountId TEXT PRIMARY KEY REFERENCES accounts(id), cursor TEXT NOT NULL, hasMore INTEGER NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version=1;
      COMMIT;
    `)
      if (version.user_version < 2)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE collection_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id), id TEXT NOT NULL UNIQUE,
            mode TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
            cursor TEXT NOT NULL, backfillCursor TEXT,
            pages INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL DEFAULT 0,
            reason TEXT, errorCode TEXT, updatedAt INTEGER NOT NULL
          );
          CREATE TABLE collection_cursors (taskId TEXT NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE, phase TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(taskId,phase,cursor));
          PRAGMA user_version=2;
          COMMIT;
        `)
      if (version.user_version < 3)
        this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE INDEX IF NOT EXISTS account_items_work ON account_items(workId);
        CREATE INDEX IF NOT EXISTS account_items_collected ON account_items(accountId,firstSeen DESC,workId DESC);
        PRAGMA user_version=3;
        COMMIT;
      `)
      if (version.user_version < 4)
        this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE playback_queues(id TEXT PRIMARY KEY,accountId TEXT NOT NULL UNIQUE REFERENCES accounts(id),mode TEXT NOT NULL,currentIndex INTEGER NOT NULL,total INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,seconds REAL NOT NULL DEFAULT 0,slide INTEGER NOT NULL DEFAULT 0,musicSeconds REAL NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,progressSequence INTEGER NOT NULL DEFAULT 0,updatedAt INTEGER NOT NULL);
        CREATE TABLE playback_items(queueId TEXT NOT NULL REFERENCES playback_queues(id) ON DELETE CASCADE,position INTEGER NOT NULL,workId TEXT NOT NULL REFERENCES works(id),PRIMARY KEY(queueId,position));
        CREATE INDEX playback_items_work ON playback_items(workId);
        PRAGMA user_version=4;
        COMMIT;
      `)
      if (version.user_version < 5)
        this.db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE accounts ADD COLUMN lastVerifiedAt INTEGER;
        ALTER TABLE account_items ADD COLUMN platformSeen INTEGER NOT NULL DEFAULT 1;
        CREATE TABLE unlike_tasks(id TEXT PRIMARY KEY,accountId TEXT NOT NULL REFERENCES accounts(id),mode TEXT NOT NULL,remoteId TEXT NOT NULL,status TEXT NOT NULL,reason TEXT,errorCode TEXT,createdAt INTEGER NOT NULL,updatedAt INTEGER NOT NULL);
        CREATE INDEX unlike_tasks_account ON unlike_tasks(accountId,createdAt DESC,id);
        CREATE TABLE unlike_items(taskId TEXT NOT NULL REFERENCES unlike_tasks(id) ON DELETE CASCADE,position INTEGER NOT NULL,workId TEXT NOT NULL,title TEXT NOT NULL,status TEXT NOT NULL,errorCode TEXT,reason TEXT,updatedAt INTEGER NOT NULL,PRIMARY KEY(taskId,workId),UNIQUE(taskId,position));
        CREATE INDEX unlike_items_status ON unlike_items(taskId,status,position);
        CREATE INDEX unlike_items_work ON unlike_items(workId,status);
        PRAGMA user_version=5;
        COMMIT;
      `)
      if (version.user_version < 6) this.db.exec('BEGIN IMMEDIATE; ' + favoritesMigration + ' COMMIT;')
      if (version.user_version < 7)
        this.db.exec(
          "BEGIN IMMEDIATE; ALTER TABLE unlike_tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'likes' CHECK(source IN ('likes','favorites')); PRAGMA user_version=7; COMMIT;"
        )
      if (version.user_version < 8) {
        this.db.exec('BEGIN IMMEDIATE;')
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all() as { name: string }[]
        if (!workColumns.some(({ name }) => name === 'authorId'))
          this.db.exec('ALTER TABLE works ADD COLUMN authorId TEXT;')
        this.db.exec('PRAGMA user_version=8; COMMIT;')
      }
      if (version.user_version < 9)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE cover_refresh_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            workIds TEXT NOT NULL,
            nextIndex INTEGER NOT NULL,
            updated INTEGER NOT NULL,
            failed INTEGER NOT NULL,
            lastRequestAt INTEGER NOT NULL,
            pauseReason TEXT CHECK(pauseReason IS NULL OR pauseReason IN ('verification','limited','manual')),
            updatedAt INTEGER NOT NULL
          );
          PRAGMA user_version=9;
          COMMIT;
        `)
      if (version.user_version < 10)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE cover_refresh_completed (
            accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY(accountId,workId)
          );
          PRAGMA user_version=10;
          COMMIT;
        `)
      if (version.user_version < 11) {
        this.db.exec('BEGIN IMMEDIATE;')
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all() as { name: string }[]
        if (!workColumns.some(({ name }) => name === 'durationMs'))
          this.db.exec('ALTER TABLE works ADD COLUMN durationMs INTEGER NOT NULL DEFAULT 0;')
        this.db.exec('PRAGMA user_version=11; COMMIT;')
      }
      if (version.user_version < 12)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS duration_refresh_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            workIds TEXT NOT NULL,
            nextIndex INTEGER NOT NULL,
            updated INTEGER NOT NULL,
            failed INTEGER NOT NULL,
            lastRequestAt INTEGER NOT NULL,
            pauseReason TEXT CHECK(pauseReason IS NULL OR pauseReason IN ('verification','limited','manual')),
            updatedAt INTEGER NOT NULL
          );
          PRAGMA user_version=12;
          COMMIT;
        `)
      if (version.user_version < 13)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS author_id_refresh_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            workIds TEXT NOT NULL,
            nextIndex INTEGER NOT NULL,
            updated INTEGER NOT NULL,
            failed INTEGER NOT NULL,
            lastRequestAt INTEGER NOT NULL,
            pauseReason TEXT CHECK(pauseReason IS NULL OR pauseReason IN ('verification','limited','manual')),
            updatedAt INTEGER NOT NULL
          );
          PRAGMA user_version=13;
          COMMIT;
        `)
      if (version.user_version < 14) {
        this.db.exec('BEGIN IMMEDIATE;')
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all() as { name: string }[]
        if (!workColumns.some(({ name }) => name === 'awemeType'))
          this.db.exec('ALTER TABLE works ADD COLUMN awemeType INTEGER;')
        this.db.exec('PRAGMA user_version=14; COMMIT;')
      }
      if (version.user_version < 16) {
        this.db.exec('BEGIN IMMEDIATE;')
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all() as { name: string }[]
        if (!workColumns.some(({ name }) => name === 'authorUrl'))
          this.db.exec('ALTER TABLE works ADD COLUMN authorUrl TEXT;')
        this.db.exec('PRAGMA user_version=16; COMMIT;')
      }
      if (version.user_version < 17)
        this.db.exec(`
          BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS text_scan_scanned;
          PRAGMA user_version=17;
          COMMIT;
        `)
      if (version.user_version < 18)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS favorite_drawers (
            accountId TEXT NOT NULL,
            folderId TEXT NOT NULL,
            position INTEGER NOT NULL DEFAULT 0,
            createdAt INTEGER NOT NULL,
            PRIMARY KEY (accountId, folderId),
            FOREIGN KEY (accountId, folderId) REFERENCES saved_folders(accountId, id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS favorite_drawer_members (
            accountId TEXT NOT NULL,
            drawerId TEXT NOT NULL,
            folderId TEXT NOT NULL,
            position INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (accountId, drawerId, folderId),
            UNIQUE (accountId, folderId),
            FOREIGN KEY (accountId, drawerId) REFERENCES favorite_drawers(accountId, folderId) ON DELETE CASCADE,
            FOREIGN KEY (accountId, folderId) REFERENCES saved_folders(accountId, id) ON DELETE CASCADE
          );
          PRAGMA user_version=18;
          COMMIT;
        `)
      if (version.user_version < 19) {
        this.db.exec('BEGIN IMMEDIATE;')
        const drawerColumns = this.db.prepare('PRAGMA table_info(favorite_drawers)').all() as {
          name: string
        }[]
        if (!drawerColumns.some(({ name }) => name === 'container'))
          this.db.exec('ALTER TABLE favorite_drawers ADD COLUMN container INTEGER NOT NULL DEFAULT 0;')
        this.db.exec('PRAGMA user_version=19; COMMIT;')
      }
      if (version.user_version < 20) {
        this.db.exec('BEGIN IMMEDIATE;')
        const queueColumns = this.db.prepare('PRAGMA table_info(playback_items)').all() as {
          name: string
        }[]
        if (!queueColumns.some(({ name }) => name === 'basePosition'))
          this.db.exec(
            'ALTER TABLE playback_items ADD COLUMN basePosition INTEGER NOT NULL DEFAULT 0; UPDATE playback_items SET basePosition=position;'
          )
        this.db.exec('PRAGMA user_version=20; COMMIT;')
      }
      if (version.user_version < 21) {
        // Distinguishes cloud favorites from works imported out of a collection
        // into a drawer, so imports never inflate favorite counts or writes.
        this.db.exec('BEGIN IMMEDIATE;')
        const savedColumns = this.db.prepare('PRAGMA table_info(saved_items)').all() as {
          name: string
        }[]
        if (!savedColumns.some(({ name }) => name === 'origin'))
          this.db.exec("ALTER TABLE saved_items ADD COLUMN origin TEXT NOT NULL DEFAULT 'favorite';")
        this.db.exec('PRAGMA user_version=21; COMMIT;')
      }
      if (version.user_version < 22) {
        // Remembers which Douyin collection a drawer was imported from so it
        // can pull in newly added works later.
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS favorite_drawer_sources (
            accountId TEXT NOT NULL,
            drawerId TEXT NOT NULL,
            kind TEXT NOT NULL,
            sourceId TEXT NOT NULL,
            createdAt INTEGER NOT NULL,
            updatedAt INTEGER NOT NULL,
            PRIMARY KEY (accountId, drawerId),
            FOREIGN KEY (accountId, drawerId) REFERENCES favorite_drawers(accountId, folderId) ON DELETE CASCADE
          );
          PRAGMA user_version=22;
          COMMIT;
        `)
      }
      if (version.user_version < 23) {
        // Stores the public like count so the library can be ordered by it.
        this.db.exec('BEGIN IMMEDIATE;')
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all() as { name: string }[]
        if (!workColumns.some(({ name }) => name === 'diggCount'))
          this.db.exec('ALTER TABLE works ADD COLUMN diggCount INTEGER;')
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS works_digg ON works(diggCount DESC, publishedAt DESC, id DESC); PRAGMA user_version=23; COMMIT;'
        )
      }
      if (version.user_version < 24) {
        // Remembers works the detail endpoint reported as unavailable, and whether
        // their cover was still cached at that moment for the optional filter.
        this.db.exec('BEGIN IMMEDIATE;')
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all() as { name: string }[]
        if (!workColumns.some(({ name }) => name === 'unavailableAt'))
          this.db.exec('ALTER TABLE works ADD COLUMN unavailableAt INTEGER;')
        if (!workColumns.some(({ name }) => name === 'unavailableCoverCached'))
          this.db.exec('ALTER TABLE works ADD COLUMN unavailableCoverCached INTEGER NOT NULL DEFAULT 0;')
        this.db.exec('PRAGMA user_version=24; COMMIT;')
      }
      if (version.user_version < 25)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS unavailable_refresh_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            workIds TEXT NOT NULL,
            nextIndex INTEGER NOT NULL,
            updated INTEGER NOT NULL,
            stillUnavailable INTEGER NOT NULL,
            failed INTEGER NOT NULL,
            lastRequestAt INTEGER NOT NULL,
            pauseReason TEXT CHECK(pauseReason IS NULL OR pauseReason IN ('verification','limited','manual')),
            updatedAt INTEGER NOT NULL
          );
          PRAGMA user_version=25;
          COMMIT;
        `)
      if (version.user_version < 26)
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE IF NOT EXISTS liked_order_tail_tasks (
            accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
            workIds TEXT NOT NULL,
            nextIndex INTEGER NOT NULL,
            unavailable INTEGER NOT NULL,
            failed INTEGER NOT NULL,
            lastRequestAt INTEGER NOT NULL,
            pauseReason TEXT CHECK(pauseReason IS NULL OR pauseReason IN ('verification','limited','manual')),
            updatedAt INTEGER NOT NULL
          );
          PRAGMA user_version=26;
          COMMIT;
        `)
      if (version.user_version < 27) {
        // Local video folders: the file paths behind each local work and the
        // marker that keeps their folders out of cloud writeback.
        this.db.exec('BEGIN IMMEDIATE;')
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS local_works (
            workId TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
            mediaKind TEXT NOT NULL CHECK(mediaKind IN ('video','gallery')),
            videoPath TEXT,
            imagePaths TEXT NOT NULL DEFAULT '[]',
            coverPath TEXT,
            folderPath TEXT NOT NULL,
            scannedAt INTEGER NOT NULL
          );
        `)
        const drawerColumns = this.db.prepare('PRAGMA table_info(favorite_drawers)').all() as {
          name: string
        }[]
        if (!drawerColumns.some(({ name }) => name === 'localMedia'))
          this.db.exec('ALTER TABLE favorite_drawers ADD COLUMN localMedia INTEGER NOT NULL DEFAULT 0;')
        this.db.exec('PRAGMA user_version=27; COMMIT;')
      }
      if (version.user_version < 28) {
        // Same-name video files are stored as one video work with ordered parts.
        this.db.exec('BEGIN IMMEDIATE;')
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS local_works (
            workId TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
            mediaKind TEXT NOT NULL CHECK(mediaKind IN ('video','gallery')),
            videoPath TEXT,
            videoPaths TEXT NOT NULL DEFAULT '[]',
            imagePaths TEXT NOT NULL DEFAULT '[]',
            coverPath TEXT,
            folderPath TEXT NOT NULL,
            scannedAt INTEGER NOT NULL
          );
        `)
        const localColumns = this.db.prepare('PRAGMA table_info(local_works)').all() as {
          name: string
        }[]
        if (!localColumns.some(({ name }) => name === 'videoPaths'))
          this.db.exec("ALTER TABLE local_works ADD COLUMN videoPaths TEXT NOT NULL DEFAULT '[]';")
        this.db.exec('PRAGMA user_version=28; COMMIT;')
      }
      if (version.user_version < 29) {
        // Text works imported from a link: their article markdown stays local
        // so the reading view never needs the signed source address again.
        this.db.exec('BEGIN IMMEDIATE;')
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS local_books (
            workId TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
            remoteId TEXT,
            markdown TEXT NOT NULL,
            sourceUrl TEXT,
            importedAt INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS local_books_remote ON local_books(remoteId);
        `)
        const drawerColumns = this.db.prepare('PRAGMA table_info(favorite_drawers)').all() as {
          name: string
        }[]
        if (!drawerColumns.some(({ name }) => name === 'localBooks'))
          this.db.exec('ALTER TABLE favorite_drawers ADD COLUMN localBooks INTEGER NOT NULL DEFAULT 0;')
        this.db.exec('PRAGMA user_version=29; COMMIT;')
      }
      if (version.user_version < 30) {
        // Local folders may hold EPUB/text/markdown files read by Folio: the
        // local_works kind learns 'text' and keeps the file path. SQLite cannot
        // alter a CHECK constraint, so the table is rebuilt with every row kept.
        this.db.exec('BEGIN IMMEDIATE;')
        this.db.exec(`
          CREATE TABLE local_works_next (
            workId TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
            mediaKind TEXT NOT NULL CHECK(mediaKind IN ('video','gallery','text')),
            videoPath TEXT,
            videoPaths TEXT NOT NULL DEFAULT '[]',
            imagePaths TEXT NOT NULL DEFAULT '[]',
            textPath TEXT,
            coverPath TEXT,
            folderPath TEXT NOT NULL,
            scannedAt INTEGER NOT NULL
          );
          INSERT INTO local_works_next(workId,mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath,folderPath,scannedAt)
            SELECT workId,mediaKind,videoPath,videoPaths,imagePaths,NULL,coverPath,folderPath,scannedAt FROM local_works;
          DROP TABLE local_works;
          ALTER TABLE local_works_next RENAME TO local_works;
        `)
        this.db.exec('PRAGMA user_version=30; COMMIT;')
      }
      // Startup recovery writes only mark interrupted work; they are
      // idempotent and re-derived on the next launch, so WAL NORMAL avoids one
      // disk flush per statement while the schema handshake and migrations above
      // keep FULL durability. Normal writes below restore FULL before returning.
      this.db.exec('PRAGMA synchronous=NORMAL;')
      this.db.exec('BEGIN IMMEDIATE; ' + favoriteStateSchema + likedOrderSchema + ' COMMIT;')
      const favoriteState = new FavoriteState(this.db)
      const favoriteTasks = this.db.prepare('SELECT id FROM saved_tasks').all()
      for (const task of favoriteTasks) favoriteState.ensure(String(task.id))
      const interrupted = this.db
        .prepare(
          "SELECT accountId,'喜欢采集' AS label FROM collection_tasks WHERE status='running' UNION ALL SELECT accountId,'收藏同步' FROM saved_tasks WHERE status='running' UNION ALL SELECT accountId,'收藏更新' FROM saved_updates WHERE status='running' UNION ALL SELECT accountId,CASE source WHEN 'favorites' THEN '取消收藏' ELSE '取消点赞' END FROM unlike_tasks WHERE status='running'"
        )
        .all()
      this.db
        .prepare(
          "UPDATE saved_tasks SET status='paused',reason='应用已中断，可继续已保存的收藏断点。',errorCode='INTERRUPTED' WHERE status='running'"
        )
        .run()
      for (const task of favoriteTasks) favoriteState.touch(String(task.id))
      this.favorites = new FavoritesStore(this.db, this.transaction.bind(this))
      this.db.exec(
        "UPDATE saved_updates SET status='paused',reason='应用已中断，可继续收藏更新。',errorCode='INTERRUPTED' WHERE status='running'"
      )
      this.db.exec(
        "BEGIN IMMEDIATE; UPDATE unlike_items SET status='unknown',errorCode='INTERRUPTED',reason='应用退出前请求结果未确认，未自动重发。' WHERE status='inflight'; UPDATE unlike_tasks SET status='paused',errorCode='INTERRUPTED',reason='任务已中断；仅可继续未发送项。' WHERE status='running'; COMMIT;"
      )
      this.db
        .prepare(
          "UPDATE collection_tasks SET status='paused',reason='应用退出或中断；可继续已保存进度。',errorCode='INTERRUPTED',updatedAt=? WHERE status='running'"
        )
        .run(Date.now())
      this.playback = new PlaybackStore(this.db, this.filter.bind(this), this.transaction.bind(this))
      this.unlike = new UnlikeStore(this.db, this.transaction.bind(this))
      for (const row of interrupted) {
        try {
          this.events.append(String(row.accountId), {
            kind: 'task',
            message: `${row.label}因上次应用中断而暂停，已恢复已保存进度；未确认写入不会自动重发。`,
            code: 'INTERRUPTED'
          })
        } catch {
          console.error('[MyLike] Interrupted task retained; runtime record could not be saved.')
        }
      }
      this.db.exec('PRAGMA synchronous=FULL;')
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  private backupDirectory(): string {
    const userData = dirname(this.file)
    try {
      const value = this.db.prepare("SELECT value FROM settings WHERE key='application'").get()?.value
      if (!value) return resolveBackupDir('', userData)
      const preferences = appPreferencesSchema.parse(JSON.parse(String(value)))
      return resolveBackupDir(preferences.backupPath, userData)
    } catch {
      return resolveBackupDir('', userData)
    }
  }
  private backup(reason: string): string {
    const backups = this.backupDirectory()
    mkdirSync(backups, { recursive: true })
    // Includes committed WAL contents, unlike copying only the DB file.
    const fileName = `${reason}-${Date.now()}-${randomUUID()}.sqlite`
    const temporary = join(backups, `${fileName}.tmp`)
    try {
      this.db.prepare('VACUUM INTO ?').run(temporary)
      renameSync(temporary, join(backups, fileName))
    } finally {
      try {
        unlinkSync(temporary)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return fileName
  }
  private account(id: string): Account {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as Account | undefined
    if (!row) throw new AppError('ACCOUNT_NOT_FOUND', '账号不存在，请重新选择。')
    return row
  }
  private collection(accountId: string): CollectionTask | null {
    const row = this.db
      .prepare('SELECT * FROM collection_tasks WHERE accountId=?')
      .get(accountId) as unknown as CollectionTask | undefined
    if (!row) return null
    const origin = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(`collectionOrigin:${accountId}`)?.value
    return {
      ...row,
      origin: origin === 'like-order' || origin === 'rescan' ? origin : null,
      tailCursor: this.tailCursor(accountId)
    }
  }
  private tailCursor(accountId: string): string | null {
    const value = this.db
      .prepare('SELECT value FROM settings WHERE key=?')
      .get(`collectionTail:${accountId}`)?.value
    return typeof value === 'string' && /^\d{1,30}$/.test(value) ? value : null
  }
  private task(accountId: string, taskId: string): CollectionTask {
    const task = this.collection(accountId)
    if (!task || task.id !== taskId) throw new AppError('TASK_CHANGED', '任务已变化，请刷新后重试。')
    return task
  }
  private transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  private savePage(input: Inputs['savePage']): Replies['savePage'] {
    if (this.account(input.accountId).remoteId !== input.remoteId)
      throw new AppError('IDENTITY_MISMATCH', '账号身份发生变化，本页未保存。')
    const work = this.db.prepare(
      "INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId,authorUrl,durationMs,awemeType,diggCount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=coalesce(excluded.coverUrl,works.coverUrl),mediaType=CASE WHEN works.mediaType='text' THEN 'text' ELSE excluded.mediaType END,isLive=excluded.isLive,authorId=coalesce(excluded.authorId,works.authorId),authorUrl=coalesce(excluded.authorUrl,works.authorUrl),durationMs=CASE WHEN excluded.durationMs>0 THEN excluded.durationMs ELSE works.durationMs END,awemeType=coalesce(excluded.awemeType,works.awemeType),diggCount=coalesce(excluded.diggCount,works.diggCount)"
    )
    const member = this.db.prepare(
      'INSERT OR IGNORE INTO account_items(accountId,workId,firstSeen,platformSeen) VALUES(?,?,?,1)'
    )
    const proof = this.db.prepare('SELECT platformSeen FROM account_items WHERE accountId=? AND workId=?')
    const storedCover = this.db.prepare('SELECT coverUrl FROM works WHERE id=?')
    const mark = this.db.prepare(
      'UPDATE account_items SET platformSeen=1 WHERE accountId=? AND workId=? AND platformSeen=0'
    )
    // A work returned by the likes list again is reachable again: drop the
    // unavailable mark so the list shows it without a separate detail check.
    const restoreVisible = this.db.prepare(
      'UPDATE works SET unavailableAt=NULL,unavailableCoverCached=0 WHERE id=? AND unavailableAt IS NOT NULL'
    )
    const previous = new Map<string, boolean>()
    let added = 0
    const addedWorkIds: string[] = []
    for (const item of input.items) {
      if (!previous.has(item.id))
        previous.set(item.id, proof.get(input.accountId, item.id)?.platformSeen === 1)
      const stored = storedCover.get(item.id)?.coverUrl
      work.run(
        item.id,
        item.title,
        item.author,
        item.publishedAt,
        keptCoverUrl(typeof stored === 'string' ? stored : null, item.coverUrl),
        item.mediaType,
        +item.isLive,
        item.authorId ?? null,
        item.authorUrl ?? null,
        item.durationMs ?? 0,
        item.awemeType ?? null,
        item.diggCount ?? null
      )
      const inserted = Number(member.run(input.accountId, item.id, Date.now()).changes)
      if (inserted) {
        added++
        addedWorkIds.push(item.id)
      }
      mark.run(input.accountId, item.id)
      restoreVisible.run(item.id)
    }
    if (!input.preserveCheckpoint)
      this.db
        .prepare(
          'INSERT INTO checkpoints VALUES(?,?,?) ON CONFLICT(accountId) DO UPDATE SET cursor=excluded.cursor,hasMore=excluded.hasMore'
        )
        .run(input.accountId, input.cursor, +input.hasMore)
    return {
      received: input.items.length,
      added,
      addedWorkIds,
      cursor: input.cursor,
      hasMore: input.hasMore,
      previouslyCollected: [...previous.values()].filter(Boolean).length
    }
  }
  call<K extends keyof Inputs>(method: K, input: Inputs[K]): Replies[K] {
    const kind = ['startCollection', 'updateCollection', 'saveCollectionPage'].includes(method)
      ? '喜欢采集'
      : ['favoritesStart', 'favoritesUpdate', 'favoritesSave', 'favoritesDefer'].includes(method)
        ? '收藏同步'
        : ['unlikeCreate', 'unlikeUpdate'].includes(method)
          ? '取消点赞'
          : null
    const accountId = (input as { accountId?: string } | undefined)?.accountId
    const task = () =>
      kind === '喜欢采集'
        ? this.collection(accountId!)
        : kind === '收藏同步'
          ? this.favorites.task(accountId!, (input as { mode?: 'sync' | 'update' }).mode)
          : this.unlike.call('unlikeTask', { accountId: accountId! })
    const before = kind ? task() : null
    const result = this.dispatch(method, input) as Replies[K]
    if (kind && accountId) {
      try {
        const after = task()
        const end =
          ['saveCollectionPage', 'favoritesSave'].includes(method) &&
          (input as { hasMore?: boolean }).hasMore === false
        const collectionInput = input as Inputs['favoritesSave']
        const uncertainScope =
          method === 'favoritesSave' &&
          ((collectionInput.stage === 'folder' &&
            !!this.db
              .prepare('SELECT deferred FROM saved_job_meta WHERE taskId=? AND folderId=?')
              .get(collectionInput.taskId, collectionInput.folderId)?.deferred) ||
            (collectionInput.stage === 'all' && !!((after as { incomplete?: number })?.incomplete! & 1)) ||
            (collectionInput.stage === 'folders' && !!((after as { incomplete?: number })?.incomplete! & 2)))
        if (
          end &&
          after?.status === 'completed' &&
          !(input as { incomplete?: boolean }).incomplete &&
          !(input as { skipped?: unknown[] }).skipped?.length &&
          !uncertainScope
        ) {
          const favorites = kind === '收藏同步'
          const label = favorites
            ? (input as { mode?: string }).mode === 'update'
              ? '收藏更新'
              : '收藏同步'
            : '喜欢采集'
          this.events.append(accountId, {
            kind: 'task',
            code: 'END_CONFIRMED',
            operation: favorites ? 'favorites' : 'likes',
            message: `${label}已确认触底，本轮新增 ${'added' in after ? after.added : 0} 条。`
          })
        } else if (
          after?.errorCode &&
          (after.id !== before?.id ||
            after.status !== before?.status ||
            after.errorCode !== before?.errorCode)
        ) {
          this.events.append(accountId, {
            kind: 'task',
            message:
              `${'source' in after && after.source === 'favorites' ? '取消收藏' : kind === '收藏同步' && (input as { mode?: string }).mode === 'update' ? '收藏更新' : kind}${after.status === 'partial' ? '部分完成' : '异常中断'}${after.reason ? `：${after.reason}` : ''}`.slice(
                0,
                600
              ),
            code: after.errorCode,
            operation:
              kind === '喜欢采集'
                ? 'likes'
                : kind === '收藏同步'
                  ? before && 'stage' in before && before.stage === 'folder'
                    ? 'folderItems'
                    : before && 'stage' in before && before.stage === 'folders'
                      ? 'folders'
                      : 'favorites'
                  : 'source' in after && after.source === 'favorites'
                    ? 'favoriteRemove'
                    : 'unlike'
          })
        }
      } catch {
        console.error('[MyLike] Task outcome saved; runtime record could not be saved.')
      }
    }
    return result
  }
  private dispatch(method: keyof Inputs, input: any): unknown {
    switch (method) {
      case 'snapshot': {
        // One worker round trip for the whole first-screen payload. Account
        // scoped reads still resolve the active account the same way as before.
        const accounts = this.call('accounts', undefined)
        const active = this.call('setting', { key: 'activeAccount' })
        const theme = this.call('setting', { key: 'theme' })
        const activeAccountId = accounts.some((a) => a.id === active) ? active : (accounts[0]?.id ?? null)
        return {
          accounts,
          active,
          theme,
          activeAccountId,
          favoriteWritePending: activeAccountId ? this.favorites.writePending(activeAccountId) : 0,
          coverRefreshCheckpoint: activeAccountId
            ? this.call('coverRefreshCheckpoint', { accountId: activeAccountId })
            : null,
          durationRefreshCheckpoint: activeAccountId
            ? this.call('durationRefreshCheckpoint', { accountId: activeAccountId })
            : null,
          authorIdRefreshCheckpoint: activeAccountId
            ? this.call('authorIdRefreshCheckpoint', { accountId: activeAccountId })
            : null,
          authorIdRefreshStats: activeAccountId
            ? this.call('missingAuthorIdStats', { accountId: activeAccountId })
            : null,
          unavailableRefreshCheckpoint: activeAccountId
            ? this.call('unavailableRefreshCheckpoint', { accountId: activeAccountId })
            : null,
          unavailableRefreshStats: activeAccountId
            ? this.call('unavailableRefreshStats', { accountId: activeAccountId })
            : null,
          tailCheckCheckpoint: activeAccountId
            ? this.call('tailCheckCheckpoint', { accountId: activeAccountId })
            : null,
          tailCheckStats: activeAccountId
            ? this.call('tailCheckStats', { accountId: activeAccountId })
            : null,
          aiAssignmentStats: activeAccountId
            ? this.call('aiAssignmentStats', { accountId: activeAccountId })
            : { likes: 0, favorites: 0 },
          collection: activeAccountId ? this.call('collection', { accountId: activeAccountId }) : null,
          unlikeTask: activeAccountId ? this.call('unlikeTask', { accountId: activeAccountId }) : null,
          favoritesTask: activeAccountId ? this.call('favoritesTask', { accountId: activeAccountId }) : null,
          favoritesUpdate: activeAccountId
            ? this.call('favoritesTask', { accountId: activeAccountId, mode: 'update' })
            : null,
          queueState: activeAccountId ? this.call('queueState', { accountId: activeAccountId }) : null,
          playbackPreferences: this.call('playbackPreferences', {}),
          appPreferences: this.call('appPreferences', {})
        }
      }
      case 'runtimeEvents':
        return this.events.read(input.accountId)
      case 'appendRuntimeEvent':
        return this.events.append(input.accountId, input.event)
      case 'appPreferences': {
        if (input.preferences) {
          const current = this.call('appPreferences', {})
          const preferences = appPreferencesSchema.parse({ ...current, ...input.preferences })
          this.db
            .prepare(
              "INSERT INTO settings VALUES('application',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
            )
            .run(JSON.stringify(preferences))
          return preferences
        }
        const value = this.db.prepare("SELECT value FROM settings WHERE key='application'").get()?.value
        try {
          return appPreferencesSchema.parse(value ? JSON.parse(String(value)) : {})
        } catch {
          throw new AppError('SETTINGS_ERROR', '通用设置无法读取，原设置已保留。')
        }
      }
      case 'windowState': {
        if (input.state) {
          this.db
            .prepare(
              "INSERT INTO settings VALUES('window',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
            )
            .run(JSON.stringify(input.state))
          return input.state
        }
        const value = this.db.prepare("SELECT value FROM settings WHERE key='window'").get()?.value
        try {
          return value ? JSON.parse(String(value)) : null
        } catch {
          return null
        }
      }
      case 'checkDatabase': {
        const integrity = this.db.prepare('PRAGMA quick_check').all()
        const references = this.db.prepare('PRAGMA foreign_key_check').all()
        const issues = integrity.filter((row) => row.quick_check !== 'ok').length + references.length
        return { ok: issues === 0, issues, checkedAt: Date.now() }
      }
      case 'favoritesTask':
        return this.favorites.task(input.accountId, input.mode)
      case 'favoriteFolders':
        return this.favorites.folders(input.accountId, input.includeContainers)
      case 'favoriteHiddenFolderIds':
        return this.favorites.hiddenRemoteFolderIds(input.accountId)
      case 'favoriteLocalFolderCreate':
        return this.favorites.localFolderCreate(input)
      case 'favoriteLocalFolderEdit':
        return this.favorites.localFolderEdit(input)
      case 'favoriteLocalFolderDelete':
        return this.favorites.localFolderDelete(input)
      case 'favoriteDrawers':
        return this.favorites.drawers(input.accountId)
      case 'favoriteDrawerCreate':
        return this.favorites.drawerCreate(input)
      case 'favoriteDrawerDelete':
        return this.favorites.drawerDelete(input)
      case 'favoriteDrawerRename':
        return this.favorites.drawerRename(input)
      case 'favoriteDrawerAddFolders':
        return this.favorites.drawerAddFolders(input)
      case 'favoriteDrawerRemoveFolders':
        return this.favorites.drawerRemoveFolders(input)
      case 'favoriteDrawerImport':
        return this.favorites.drawerImport(input)
      case 'favoriteLocalFolderImport':
        return this.favorites.localFolderImport(input)
      case 'localFolderRegister':
        return this.favorites.localFolderRegister(input)
      case 'localFolderAddWorks':
        return this.favorites.localFolderAddWorks(input)
      case 'localFolderSource':
        return this.favorites.localFolderSource(input)
      case 'localFolderSync':
        return this.favorites.localFolderSync(input)
      case 'localWorkCover':
        return this.favorites.localWorkCover(input)
      case 'importTextBook':
        return this.favorites.importTextBook(input)
      case 'localBookMedia': {
        const row = this.db.prepare('SELECT markdown FROM local_books WHERE workId=?').get(input.workId) as
          { markdown: string } | undefined
        return row ? { markdown: row.markdown } : null
      }
      case 'favoriteLocalMediaRemoveWorks':
        return this.favorites.removeLocalMediaWorks(input)
      case 'localWorkDuration': {
        const duration = Math.round(input.durationMs)
        if (!input.workId.startsWith('local-') || duration <= 0 || duration > 86_400_000) return null
        this.db
          .prepare("UPDATE works SET durationMs=? WHERE id=? AND mediaType='video'")
          .run(duration, input.workId)
        return null
      }
      case 'localWorkMedia': {
        const row = this.db
          .prepare(
            'SELECT mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath FROM local_works WHERE workId=?'
          )
          .get(input.workId) as
          | {
              mediaKind: 'video' | 'gallery' | 'text'
              videoPath: string | null
              videoPaths: string
              imagePaths: string
              textPath: string | null
              coverPath: string | null
            }
          | undefined
        if (!row) return null
        const parsePaths = (raw: string): string[] => {
          try {
            const parsed = JSON.parse(raw)
            return Array.isArray(parsed)
              ? parsed.filter((value): value is string => typeof value === 'string')
              : []
          } catch {
            return []
          }
        }
        const imagePaths = parsePaths(row.imagePaths)
        let videoPaths = parsePaths(row.videoPaths)
        if (!videoPaths.length && row.videoPath) videoPaths = [row.videoPath]
        return {
          kind: row.mediaKind,
          videoPath: row.videoPath ?? videoPaths[0] ?? null,
          videoPaths,
          imagePaths,
          textPath: row.textPath ?? null,
          coverPath: row.coverPath ?? null
        }
      }
      case 'favoriteDrawerSource':
        return this.favorites.drawerSource(input)
      case 'favoriteFoldersReconcile':
        return this.favorites.reconcileFolders(input)
      case 'favoriteCloudFolderEdit':
        return this.favorites.cloudFolderEdit(input)
      case 'favoriteCloudFolderDelete':
        return this.favorites.cloudFolderDelete(input)
      case 'favoriteQueueWrite':
        return this.favorites.queueWrite(input)
      case 'favoriteWritePending':
        return this.favorites.writePending(input.accountId)
      case 'favoriteWritebackPending':
        return this.favorites.writebackPending(input.accountId)
      case 'favoriteFolderWorkIds':
        return this.favorites.folderWorkIds(input)
      case 'favoriteFolderUnsyncedWorkIds':
        return this.favorites.folderUnsyncedWorkIds(input)
      case 'favoriteFolderMemberships':
        return this.favorites.folderMemberships(input)
      case 'favoriteFolderWorks':
        return this.favorites.folderWorks(input)
      case 'favoriteStageLocalFolders':
        return this.favorites.stageLocalFolders(input)
      case 'favoriteWriteOps':
        return this.favorites.writeOps(input.accountId)
      case 'favoriteWriteComplete':
        return this.favorites.writeComplete(input.accountId, input.operationId)
      case 'favoriteFolderSetRemoteCount':
        return this.favorites.setRemoteCount(input)
      case 'favoriteLinkFolder':
        return this.favorites.linkFolder(input)
      case 'favoriteStatus':
        this.account(input.accountId)
        return this.favorites.status(input.accountId, input.workId)
      case 'favoriteRememberFolder':
        return this.favorites.rememberFolder(input.accountId, input.remoteId, input.folder)
      case 'favoriteConfirm':
        return this.favorites.confirm(input)
      case 'favoriteForgetFolderWork':
        return this.favorites.forgetFolderWork(input)
      case 'aiAssignmentSave': {
        const statement = this.db.prepare(
          `INSERT INTO ai_assignments(accountId,source,workId,category,updatedAt) VALUES(?,?,?,?,?)
          ON CONFLICT(accountId,source,workId,category) DO UPDATE SET updatedAt=excluded.updatedAt`
        )
        const at = Date.now()
        this.transaction(() => {
          for (const item of input.items)
            statement.run(input.accountId, input.source, item.workId, item.category, at)
        })
        return input.items.length
      }
      case 'aiAssignmentClear':
        return Number(
          this.db
            .prepare('DELETE FROM ai_assignments WHERE accountId=? AND source=?')
            .run(input.accountId, input.source).changes
        )
      case 'aiAssignmentPending':
        return this.db
          .prepare(
            'SELECT workId,category FROM ai_assignments WHERE accountId=? AND source=? ORDER BY category,workId'
          )
          .all(input.accountId, input.source) as { workId: string; category: string }[]
      case 'aiAssignmentComplete':
        this.db
          .prepare('DELETE FROM ai_assignments WHERE accountId=? AND source=? AND workId=? AND category=?')
          .run(input.accountId, input.source, input.workId, input.category)
        return null
      case 'aiAssignmentStats': {
        const rows = this.db
          .prepare('SELECT source,count(*) AS total FROM ai_assignments WHERE accountId=? GROUP BY source')
          .all(input.accountId) as { source: string; total: number }[]
        const stats = { likes: 0, favorites: 0 }
        for (const row of rows) {
          if (row.source === 'likes') stats.likes = Number(row.total)
          else if (row.source === 'favorites') stats.favorites = Number(row.total)
        }
        return stats
      }
      case 'unclassifiedWorkIds': {
        if (input.source !== 'likes' && input.source !== 'favorites')
          throw new AppError('INVALID_INPUT', '未知的作品来源。')
        // Collection imports are not part of the cloud favorite classification.
        const origin = input.source === 'favorites' ? " AND i.origin='favorite'" : ''
        return (
          this.db
            .prepare(
              `SELECT i.workId FROM ${input.source === 'likes' ? 'account_items' : 'saved_items'} i WHERE i.accountId=?${origin}
              AND NOT EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=i.accountId AND m.workId=i.workId)`
            )
            .all(input.accountId) as { workId: string }[]
        ).map((row) => row.workId)
      }
      case 'workCover': {
        const row = this.db.prepare('SELECT coverUrl FROM works WHERE id=?').get(input.workId) as
          { coverUrl: string | null } | undefined
        return row?.coverUrl ?? null
      }
      case 'setWorkAvailability': {
        const row = this.db
          .prepare('SELECT unavailableAt,unavailableCoverCached FROM works WHERE id=?')
          .get(input.workId) as { unavailableAt: number | null; unavailableCoverCached: number } | undefined
        if (!row) return false
        if (input.unavailable) {
          if (row.unavailableAt != null) {
            if (!!row.unavailableCoverCached === input.coverCached) return false
            this.db
              .prepare('UPDATE works SET unavailableCoverCached=? WHERE id=?')
              .run(+input.coverCached, input.workId)
            return true
          }
          this.db
            .prepare('UPDATE works SET unavailableAt=?,unavailableCoverCached=? WHERE id=?')
            .run(input.at, +input.coverCached, input.workId)
          return true
        }
        if (row.unavailableAt == null) return false
        this.db
          .prepare('UPDATE works SET unavailableAt=NULL,unavailableCoverCached=0 WHERE id=?')
          .run(input.workId)
        return true
      }
      case 'clearUnavailableCovers': {
        this.db
          .prepare(
            'UPDATE works SET unavailableCoverCached=0 WHERE unavailableAt IS NOT NULL AND unavailableCoverCached<>0'
          )
          .run()
        return null
      }
      case 'unfillableLikes': {
        this.account(input.accountId)
        return Number(
          (
            this.db
              .prepare(
                `SELECT count(*) AS n FROM account_items a
                JOIN liked_order_unfillable u ON u.accountId=a.accountId AND u.workId=a.workId
                WHERE a.accountId=? AND NOT EXISTS(
                  SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId
                )`
              )
              .get(input.accountId) as { n: number }
          ).n
        )
      }
      case 'worksByIds': {
        if (!input.workIds.length) return []
        return this.db
          .prepare(
            `SELECT id,title,author,authorId,authorUrl,publishedAt,coverUrl,mediaType,isLive,durationMs,awemeType,diggCount FROM works
            WHERE id IN (${input.workIds.map(() => '?').join(',')})`
          )
          .all(...input.workIds) as unknown as Work[]
      }
      case 'missingCoverWorks': {
        this.account(input.accountId)
        // Unlike the detail-field backfills this keeps unavailable works: a
        // cover address that still works can be cached without requesting the
        // detail endpoint, keeping their covers visible in the library.
        // Gallery and text covers are signed for about two weeks, so a month
        // of headroom picks up every short-lived address exactly once; the
        // caller skips covers already on disk, and long-lived video addresses
        // stay out of the list.
        const refreshBefore = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60
        return this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType
            FROM works w
            WHERE w.id NOT LIKE 'local-%' AND (
                (
                  (w.coverUrl IS NULL OR trim(w.coverUrl)='' OR w.isLive=1)
                  AND NOT EXISTS(
                    SELECT 1 FROM cover_refresh_completed c
                    WHERE c.accountId=? AND c.workId=w.id
                  )
                )
                OR (
                  instr(coalesce(w.coverUrl,''),'x-expires=')>0
                  AND CAST(substr(w.coverUrl, instr(w.coverUrl,'x-expires=')+10, 10) AS INTEGER) < ?
                )
              )
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC
            LIMIT ? OFFSET ?`
          )
          .all(input.accountId, refreshBefore, input.accountId, input.accountId, input.limit, input.offset)
          .map((row) => ({ ...row, isLive: !!row.isLive })) as unknown as Work[]
      }
      case 'expiringCoverWorks': {
        this.account(input.accountId)
        // Short-lived signed covers (gallery and text images) expire after
        // about two weeks. Returning the ones that expire soon lets the app
        // download and keep them while their signature still works.
        const now = Math.floor(Date.now() / 1000)
        const before = now + 30 * 24 * 60 * 60
        return this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType
            FROM works w
            WHERE w.id NOT LIKE 'local-%' AND w.coverUrl IS NOT NULL AND trim(w.coverUrl)<>''
              AND instr(w.coverUrl,'x-expires=')>0
              AND CAST(substr(w.coverUrl, instr(w.coverUrl,'x-expires=')+10, 10) AS INTEGER) BETWEEN ? AND ?
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC
            LIMIT ? OFFSET ?`
          )
          .all(now, before, input.accountId, input.accountId, input.limit, input.offset)
          .map((row) => ({
            ...(row as object),
            isLive: !!(row as { isLive: number }).isLive
          })) as unknown as Work[]
      }
      case 'missingDurationWorks': {
        this.account(input.accountId)
        // Works already marked unavailable can never supply a duration, so
        // they stay out of the duration sync; recovery is handled by the
        // unavailable refresh task.
        return this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType
            FROM works w
            WHERE w.mediaType='video' AND w.durationMs<=0
              AND w.id NOT LIKE 'local-%'
              AND w.unavailableAt IS NULL
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC
            LIMIT ? OFFSET ?`
          )
          .all(input.accountId, input.accountId, input.limit, input.offset)
          .map((row) => ({ ...row, isLive: !!row.isLive })) as unknown as Work[]
      }
      // Temporarily widened: the author-ID backfill also repairs cover, video
      // duration, like count and author profile links from the same detail response.
      case 'missingAuthorIdWorks': {
        this.account(input.accountId)
        return this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType,w.diggCount
            FROM works w
            WHERE ${MISSING_DETAIL_SQL}
              AND w.unavailableAt IS NULL
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC
            LIMIT ? OFFSET ?`
          )
          .all(input.accountId, input.accountId, input.limit, input.offset)
          .map((row) => ({ ...row, isLive: !!row.isLive })) as unknown as Work[]
      }
      case 'missingAuthorIdStats': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            `SELECT count(*) AS total,
                sum(CASE WHEN ${MISSING_AUTHOR_ID_SQL} THEN 1 ELSE 0 END) AS authorId,
                sum(CASE WHEN w.coverUrl IS NULL OR trim(w.coverUrl)='' THEN 1 ELSE 0 END) AS cover,
                sum(CASE WHEN w.mediaType='video' AND w.durationMs<=0 THEN 1 ELSE 0 END) AS duration,
                sum(CASE WHEN w.diggCount IS NULL THEN 1 ELSE 0 END) AS diggCount
              FROM works w
              WHERE ${MISSING_DETAIL_SQL}
                AND w.unavailableAt IS NULL
                AND (
                  EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                  OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
                )`
          )
          .get(input.accountId, input.accountId) as
          | {
              total: number
              authorId: number | null
              cover: number | null
              duration: number | null
              diggCount: number | null
            }
          | undefined
        return {
          total: Number(row?.total ?? 0),
          authorId: Number(row?.authorId ?? 0),
          cover: Number(row?.cover ?? 0),
          duration: Number(row?.duration ?? 0),
          diggCount: Number(row?.diggCount ?? 0)
        }
      }
      case 'authorIdRefreshCheckpoint': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            'SELECT workIds,nextIndex,updated,failed,lastRequestAt,pauseReason FROM author_id_refresh_tasks WHERE accountId=?'
          )
          .get(input.accountId) as
          | {
              workIds: string
              nextIndex: number
              updated: number
              failed: number
              lastRequestAt: number
              pauseReason: AuthorIdRefreshCheckpoint['pauseReason']
            }
          | undefined
        if (!row) return null
        let workIds: unknown
        try {
          workIds = JSON.parse(row.workIds)
        } catch {
          throw new AppError('DATABASE_CORRUPT', '作者 ID 补全断点无法读取；数据库中的进度已保留。')
        }
        if (
          !Array.isArray(workIds) ||
          workIds.some((id: unknown) => typeof id !== 'string' || !/^\d{1,30}$/.test(id)) ||
          new Set(workIds).size !== workIds.length ||
          !Number.isInteger(row.nextIndex) ||
          row.nextIndex < 0 ||
          row.nextIndex > workIds.length ||
          !Number.isInteger(row.updated) ||
          row.updated < 0 ||
          !Number.isInteger(row.failed) ||
          row.failed < 0 ||
          !Number.isSafeInteger(row.lastRequestAt) ||
          row.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(row.pauseReason)
        )
          throw new AppError('DATABASE_CORRUPT', '作者 ID 补全断点无效；数据库中的进度已保留。')
        return { accountId: input.accountId, ...row, workIds } as AuthorIdRefreshCheckpoint
      }
      case 'saveAuthorIdRefreshCheckpoint': {
        const checkpoint = input.checkpoint
        this.account(checkpoint.accountId)
        if (
          checkpoint.workIds.some((id: string) => !/^\d{1,30}$/.test(id)) ||
          new Set(checkpoint.workIds).size !== checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.nextIndex) ||
          checkpoint.nextIndex < 0 ||
          checkpoint.nextIndex > checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.updated) ||
          checkpoint.updated < 0 ||
          !Number.isInteger(checkpoint.failed) ||
          checkpoint.failed < 0 ||
          !Number.isSafeInteger(checkpoint.lastRequestAt) ||
          checkpoint.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(checkpoint.pauseReason)
        )
          throw new AppError('INVALID_INPUT', '作者 ID 补全断点无效，未保存。')
        this.db
          .prepare(
            `INSERT INTO author_id_refresh_tasks(accountId,workIds,nextIndex,updated,failed,lastRequestAt,pauseReason,updatedAt)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(accountId) DO UPDATE SET
            workIds=excluded.workIds,nextIndex=excluded.nextIndex,updated=excluded.updated,
            failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,
            updatedAt=excluded.updatedAt`
          )
          .run(
            checkpoint.accountId,
            JSON.stringify(checkpoint.workIds),
            checkpoint.nextIndex,
            checkpoint.updated,
            checkpoint.failed,
            checkpoint.lastRequestAt,
            checkpoint.pauseReason,
            Date.now()
          )
        return null
      }
      case 'deleteAuthorIdRefreshCheckpoint':
        this.account(input.accountId)
        this.db.prepare('DELETE FROM author_id_refresh_tasks WHERE accountId=?').run(input.accountId)
        return null
      case 'unavailableWorks': {
        this.account(input.accountId)
        return this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType,w.diggCount
            FROM works w
            WHERE w.unavailableAt IS NOT NULL
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.unavailableAt DESC,w.id DESC
            LIMIT ? OFFSET ?`
          )
          .all(input.accountId, input.accountId, input.limit, input.offset)
          .map((row) => ({ ...row, isLive: !!(row as { isLive: number }).isLive })) as unknown as Work[]
      }
      case 'unavailableRefreshStats': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            `SELECT count(*) AS total FROM works w
            WHERE w.unavailableAt IS NOT NULL
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )`
          )
          .get(input.accountId, input.accountId) as { total: number } | undefined
        return { total: Number(row?.total ?? 0) }
      }
      case 'unavailableRefreshCheckpoint': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            'SELECT workIds,nextIndex,updated,stillUnavailable,failed,lastRequestAt,pauseReason FROM unavailable_refresh_tasks WHERE accountId=?'
          )
          .get(input.accountId) as
          | {
              workIds: string
              nextIndex: number
              updated: number
              stillUnavailable: number
              failed: number
              lastRequestAt: number
              pauseReason: UnavailableRefreshCheckpoint['pauseReason']
            }
          | undefined
        if (!row) return null
        let workIds: unknown
        try {
          workIds = JSON.parse(row.workIds)
        } catch {
          throw new AppError('DATABASE_CORRUPT', '不可见作品复检断点无法读取；数据库中的进度已保留。')
        }
        if (
          !Array.isArray(workIds) ||
          workIds.some((id: unknown) => typeof id !== 'string' || !/^\d{1,30}$/.test(id)) ||
          new Set(workIds).size !== workIds.length ||
          !Number.isInteger(row.nextIndex) ||
          row.nextIndex < 0 ||
          row.nextIndex > workIds.length ||
          !Number.isInteger(row.updated) ||
          row.updated < 0 ||
          !Number.isInteger(row.stillUnavailable) ||
          row.stillUnavailable < 0 ||
          !Number.isInteger(row.failed) ||
          row.failed < 0 ||
          !Number.isSafeInteger(row.lastRequestAt) ||
          row.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(row.pauseReason)
        )
          throw new AppError('DATABASE_CORRUPT', '不可见作品复检断点无效；数据库中的进度已保留。')
        return { accountId: input.accountId, ...row, workIds } as UnavailableRefreshCheckpoint
      }
      case 'saveUnavailableRefreshCheckpoint': {
        const checkpoint = input.checkpoint
        this.account(checkpoint.accountId)
        if (
          checkpoint.workIds.some((id: string) => !/^\d{1,30}$/.test(id)) ||
          new Set(checkpoint.workIds).size !== checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.nextIndex) ||
          checkpoint.nextIndex < 0 ||
          checkpoint.nextIndex > checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.updated) ||
          checkpoint.updated < 0 ||
          !Number.isInteger(checkpoint.stillUnavailable) ||
          checkpoint.stillUnavailable < 0 ||
          !Number.isInteger(checkpoint.failed) ||
          checkpoint.failed < 0 ||
          !Number.isSafeInteger(checkpoint.lastRequestAt) ||
          checkpoint.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(checkpoint.pauseReason)
        )
          throw new AppError('INVALID_INPUT', '不可见作品复检断点无效，未保存。')
        this.db
          .prepare(
            `INSERT INTO unavailable_refresh_tasks(accountId,workIds,nextIndex,updated,stillUnavailable,failed,lastRequestAt,pauseReason,updatedAt)
            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(accountId) DO UPDATE SET
            workIds=excluded.workIds,nextIndex=excluded.nextIndex,updated=excluded.updated,
            stillUnavailable=excluded.stillUnavailable,failed=excluded.failed,
            lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,updatedAt=excluded.updatedAt`
          )
          .run(
            checkpoint.accountId,
            JSON.stringify(checkpoint.workIds),
            checkpoint.nextIndex,
            checkpoint.updated,
            checkpoint.stillUnavailable,
            checkpoint.failed,
            checkpoint.lastRequestAt,
            checkpoint.pauseReason,
            Date.now()
          )
        return null
      }
      case 'deleteUnavailableRefreshCheckpoint':
        this.account(input.accountId)
        this.db.prepare('DELETE FROM unavailable_refresh_tasks WHERE accountId=?').run(input.accountId)
        return null
      case 'likedOrderTailVisible': {
        this.account(input.accountId)
        return this.db
          .prepare(
            `SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType,w.diggCount
            FROM account_items a JOIN works w ON w.id=a.workId
            WHERE a.accountId=? AND w.unavailableAt IS NULL
              AND (NOT EXISTS(SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId)
                OR EXISTS(SELECT 1 FROM liked_order_tail_extra e WHERE e.accountId=a.accountId AND e.workId=a.workId))
              AND NOT EXISTS(SELECT 1 FROM liked_order_tail_confirmed c WHERE c.accountId=a.accountId AND c.workId=a.workId)
            ORDER BY w.id DESC
            LIMIT ? OFFSET ?`
          )
          .all(input.accountId, input.limit, input.offset)
          .map((row) => ({ ...row, isLive: !!(row as { isLive: number }).isLive })) as unknown as Work[]
      }
      case 'tailCheckStats': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            `SELECT count(*) AS total FROM account_items a JOIN works w ON w.id=a.workId
            WHERE a.accountId=? AND w.unavailableAt IS NULL
              AND (NOT EXISTS(SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId)
                OR EXISTS(SELECT 1 FROM liked_order_tail_extra e WHERE e.accountId=a.accountId AND e.workId=a.workId))
              AND NOT EXISTS(SELECT 1 FROM liked_order_tail_confirmed c WHERE c.accountId=a.accountId AND c.workId=a.workId)`
          )
          .get(input.accountId) as { total: number } | undefined
        return { total: Number(row?.total ?? 0) }
      }
      case 'tailCheckCheckpoint': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            'SELECT workIds,nextIndex,unavailable,failed,lastRequestAt,pauseReason FROM liked_order_tail_tasks WHERE accountId=?'
          )
          .get(input.accountId) as
          | {
              workIds: string
              nextIndex: number
              unavailable: number
              failed: number
              lastRequestAt: number
              pauseReason: TailCheckCheckpoint['pauseReason']
            }
          | undefined
        if (!row) return null
        let workIds: unknown
        try {
          workIds = JSON.parse(row.workIds)
        } catch {
          throw new AppError('DATABASE_CORRUPT', '队尾作品检查断点无法读取；数据库中的进度已保留。')
        }
        if (
          !Array.isArray(workIds) ||
          workIds.some((id: unknown) => typeof id !== 'string' || !/^\d{1,30}$/.test(id)) ||
          new Set(workIds).size !== workIds.length ||
          !Number.isInteger(row.nextIndex) ||
          row.nextIndex < 0 ||
          row.nextIndex > workIds.length ||
          !Number.isInteger(row.unavailable) ||
          row.unavailable < 0 ||
          !Number.isInteger(row.failed) ||
          row.failed < 0 ||
          !Number.isSafeInteger(row.lastRequestAt) ||
          row.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(row.pauseReason)
        )
          throw new AppError('DATABASE_CORRUPT', '队尾作品检查断点无效；数据库中的进度已保留。')
        return { accountId: input.accountId, ...row, workIds } as TailCheckCheckpoint
      }
      case 'saveTailCheckCheckpoint': {
        const checkpoint = input.checkpoint
        this.account(checkpoint.accountId)
        if (
          checkpoint.workIds.some((id: string) => !/^\d{1,30}$/.test(id)) ||
          new Set(checkpoint.workIds).size !== checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.nextIndex) ||
          checkpoint.nextIndex < 0 ||
          checkpoint.nextIndex > checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.unavailable) ||
          checkpoint.unavailable < 0 ||
          !Number.isInteger(checkpoint.failed) ||
          checkpoint.failed < 0 ||
          !Number.isSafeInteger(checkpoint.lastRequestAt) ||
          checkpoint.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(checkpoint.pauseReason)
        )
          throw new AppError('INVALID_INPUT', '队尾作品检查断点无效，未保存。')
        this.db
          .prepare(
            `INSERT INTO liked_order_tail_tasks(accountId,workIds,nextIndex,unavailable,failed,lastRequestAt,pauseReason,updatedAt)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(accountId) DO UPDATE SET
            workIds=excluded.workIds,nextIndex=excluded.nextIndex,unavailable=excluded.unavailable,
            failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,
            updatedAt=excluded.updatedAt`
          )
          .run(
            checkpoint.accountId,
            JSON.stringify(checkpoint.workIds),
            checkpoint.nextIndex,
            checkpoint.unavailable,
            checkpoint.failed,
            checkpoint.lastRequestAt,
            checkpoint.pauseReason,
            Date.now()
          )
        return null
      }
      case 'deleteTailCheckCheckpoint':
        this.account(input.accountId)
        this.db.prepare('DELETE FROM liked_order_tail_tasks WHERE accountId=?').run(input.accountId)
        return null
      case 'markTailCheckConfirmed':
        this.account(input.accountId)
        this.db
          .prepare(
            'INSERT OR IGNORE INTO liked_order_tail_confirmed(accountId,workId,confirmedAt) VALUES(?,?,?)'
          )
          .run(input.accountId, input.workId, Date.now())
        return null
      case 'clearTailCheckConfirmed':
        this.account(input.accountId)
        this.db.prepare('DELETE FROM liked_order_tail_confirmed WHERE accountId=?').run(input.accountId)
        return null
      case 'durationRefreshCheckpoint': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            'SELECT workIds,nextIndex,updated,failed,lastRequestAt,pauseReason FROM duration_refresh_tasks WHERE accountId=?'
          )
          .get(input.accountId) as
          | {
              workIds: string
              nextIndex: number
              updated: number
              failed: number
              lastRequestAt: number
              pauseReason: DurationRefreshCheckpoint['pauseReason']
            }
          | undefined
        if (!row) return null
        let workIds: unknown
        try {
          workIds = JSON.parse(row.workIds)
        } catch {
          throw new AppError('DATABASE_CORRUPT', '视频时长同步断点无法读取；数据库中的进度已保留。')
        }
        if (
          !Array.isArray(workIds) ||
          workIds.some((id: unknown) => typeof id !== 'string' || !/^\d{1,30}$/.test(id)) ||
          new Set(workIds).size !== workIds.length ||
          !Number.isInteger(row.nextIndex) ||
          row.nextIndex < 0 ||
          row.nextIndex > workIds.length ||
          !Number.isInteger(row.updated) ||
          row.updated < 0 ||
          !Number.isInteger(row.failed) ||
          row.failed < 0 ||
          !Number.isSafeInteger(row.lastRequestAt) ||
          row.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(row.pauseReason)
        )
          throw new AppError('DATABASE_CORRUPT', '视频时长同步断点无效；数据库中的进度已保留。')
        return { accountId: input.accountId, ...row, workIds } as DurationRefreshCheckpoint
      }
      case 'saveDurationRefreshCheckpoint': {
        const checkpoint = input.checkpoint
        this.account(checkpoint.accountId)
        if (
          checkpoint.workIds.some((id: string) => !/^\d{1,30}$/.test(id)) ||
          new Set(checkpoint.workIds).size !== checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.nextIndex) ||
          checkpoint.nextIndex < 0 ||
          checkpoint.nextIndex > checkpoint.workIds.length ||
          !Number.isInteger(checkpoint.updated) ||
          checkpoint.updated < 0 ||
          !Number.isInteger(checkpoint.failed) ||
          checkpoint.failed < 0 ||
          !Number.isSafeInteger(checkpoint.lastRequestAt) ||
          checkpoint.lastRequestAt < 0 ||
          ![null, 'verification', 'limited', 'manual'].includes(checkpoint.pauseReason)
        )
          throw new AppError('INVALID_INPUT', '视频时长同步断点无效，未保存。')
        this.db
          .prepare(
            `INSERT INTO duration_refresh_tasks(accountId,workIds,nextIndex,updated,failed,lastRequestAt,pauseReason,updatedAt)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(accountId) DO UPDATE SET
            workIds=excluded.workIds,nextIndex=excluded.nextIndex,updated=excluded.updated,
            failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,
            updatedAt=excluded.updatedAt`
          )
          .run(
            checkpoint.accountId,
            JSON.stringify(checkpoint.workIds),
            checkpoint.nextIndex,
            checkpoint.updated,
            checkpoint.failed,
            checkpoint.lastRequestAt,
            checkpoint.pauseReason,
            Date.now()
          )
        return null
      }
      case 'deleteDurationRefreshCheckpoint':
        this.account(input.accountId)
        this.db.prepare('DELETE FROM duration_refresh_tasks WHERE accountId=?').run(input.accountId)
        return null
      case 'coverRefreshCheckpoint': {
        this.account(input.accountId)
        const row = this.db
          .prepare(
            'SELECT workIds,nextIndex,updated,failed,lastRequestAt,pauseReason FROM cover_refresh_tasks WHERE accountId=?'
          )
          .get(input.accountId) as
          | {
              workIds: string
              nextIndex: number
              updated: number
              failed: number
              lastRequestAt: number
              pauseReason: CoverRefreshCheckpoint['pauseReason']
            }
          | undefined
        if (!row) return null
        let workIds: unknown
        try {
          workIds = JSON.parse(row.workIds)
        } catch {
          throw new AppError('DATABASE_CORRUPT', '封面补全断点无法读取；数据库中的进度已保留。')
        }
        if (
          !Array.isArray(workIds) ||
          workIds.some((id: unknown) => typeof id !== 'string' || !/^\d{1,30}$/.test(id)) ||
          !Number.isInteger(row.nextIndex) ||
          row.nextIndex < 0 ||
          row.nextIndex > workIds.length
        )
          throw new AppError('DATABASE_CORRUPT', '封面补全断点无效；数据库中的进度已保留。')
        return { accountId: input.accountId, ...row, workIds } as CoverRefreshCheckpoint
      }
      case 'saveCoverRefreshCheckpoint': {
        const checkpoint = input.checkpoint
        this.account(checkpoint.accountId)
        if (
          checkpoint.workIds.some((id: string) => !/^\d{1,30}$/.test(id)) ||
          !Number.isInteger(checkpoint.nextIndex) ||
          checkpoint.nextIndex < 0 ||
          checkpoint.nextIndex > checkpoint.workIds.length
        )
          throw new AppError('INVALID_INPUT', '封面补全断点无效，未保存。')
        this.db
          .prepare(
            `INSERT INTO cover_refresh_tasks(accountId,workIds,nextIndex,updated,failed,lastRequestAt,pauseReason,updatedAt)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(accountId) DO UPDATE SET
            workIds=excluded.workIds,nextIndex=excluded.nextIndex,updated=excluded.updated,
            failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,
            updatedAt=excluded.updatedAt`
          )
          .run(
            checkpoint.accountId,
            JSON.stringify(checkpoint.workIds),
            checkpoint.nextIndex,
            checkpoint.updated,
            checkpoint.failed,
            checkpoint.lastRequestAt,
            checkpoint.pauseReason,
            Date.now()
          )
        return null
      }
      case 'deleteCoverRefreshCheckpoint':
        this.account(input.accountId)
        this.db.prepare('DELETE FROM cover_refresh_tasks WHERE accountId=?').run(input.accountId)
        return null
      case 'coverRefreshMarkCompleted':
        this.account(input.accountId)
        return this.transaction(() => {
          const insert = this.db.prepare(
            `INSERT OR IGNORE INTO cover_refresh_completed(accountId,workId,updatedAt)
            SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM works WHERE id=?)`
          )
          const updatedAt = Date.now()
          for (const workId of input.workIds) insert.run(input.accountId, workId, updatedAt, workId)
          return null
        })
      case 'coverRefreshFallbackSave':
        // The stored cover was missing or its signed link had expired. Detail
        // responses are the only remaining source, so replace the address and
        // mark the work done; the caller caches the image right away.
        return this.transaction(() => {
          this.account(input.accountId)
          this.db.prepare('UPDATE works SET coverUrl=? WHERE id=?').run(input.work.coverUrl, input.work.id)
          this.db
            .prepare(
              `INSERT OR IGNORE INTO cover_refresh_completed(accountId,workId,updatedAt)
              SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM works WHERE id=?)`
            )
            .run(input.accountId, input.work.id, Date.now(), input.work.id)
          return null
        })
      case 'invalidateCoverUrl':
        // A stored address can keep a valid signature yet disappear from the
        // CDN (HTTP 404). Clearing it puts the work back into missingCoverWorks
        // so the next cover refresh asks the detail endpoint for a fresh one.
        return this.transaction(() => {
          this.db
            .prepare(
              `DELETE FROM cover_refresh_completed WHERE workId IN
                (SELECT id FROM works WHERE coverUrl=?)`
            )
            .run(input.url)
          return this.db.prepare('UPDATE works SET coverUrl=NULL WHERE coverUrl=?').run(input.url)
        })
      case 'updateWork':
        // Detail responses only fill an empty cover: the collection list stays
        // the source of the stored (portrait) cover so the cache key is stable.
        this.db
          .prepare(
            `UPDATE works SET title=?,author=?,publishedAt=?,coverUrl=CASE WHEN coverUrl IS NULL OR trim(coverUrl)='' THEN ? ELSE coverUrl END,mediaType=CASE WHEN ?='text' OR mediaType='text' THEN 'text' ELSE ? END,isLive=?,authorId=coalesce(?,authorId),authorUrl=coalesce(?,authorUrl),durationMs=CASE WHEN ?>0 THEN ? ELSE durationMs END,awemeType=coalesce(?,awemeType),diggCount=coalesce(?,diggCount) WHERE id=?`
          )
          .run(
            input.work.title,
            input.work.author,
            input.work.publishedAt,
            input.work.coverUrl,
            input.work.mediaType,
            input.work.mediaType,
            +input.work.isLive,
            input.work.authorId ?? null,
            input.work.authorUrl ?? null,
            input.work.durationMs ?? 0,
            input.work.durationMs ?? 0,
            input.work.awemeType ?? null,
            input.work.diggCount ?? null,
            input.work.id
          )
        return null
      case 'favoritesStart':
        this.account(input.accountId)
        return this.favorites.start(input.accountId, input.id, input.mode, input.stage, input.folderId)
      case 'favoritesDefer':
        return this.favorites.defer(input)
      case 'favoritesUpdate':
        return this.favorites.update(
          input.accountId,
          input.taskId,
          input.status,
          input.reason,
          input.errorCode,
          input.mode
        )
      case 'favoritesSave':
        return this.favorites.save({
          ...input,
          syncFavorites: this.call('appPreferences', {}).syncFavoritesToCloud
        })
      case 'accounts':
        return this.db.prepare('SELECT * FROM accounts ORDER BY createdAt, id').all()
      case 'createAccount': {
        this.db
          .prepare('INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?)')
          .run(input.id, input.name, Date.now())
        return this.account(input.id)
      }
      case 'bindAccount': {
        const old = this.account(input.accountId)
        if (old.remoteId && old.remoteId !== input.remoteId)
          throw new AppError(
            'IDENTITY_MISMATCH',
            '窗口登录的身份与这个账号不一致，请重新登录或添加正确的账号。'
          )
        const other = this.db
          .prepare('SELECT id FROM accounts WHERE remoteId=? AND id<>?')
          .get(input.remoteId, input.accountId)
        if (other)
          throw new AppError('DUPLICATE_ACCOUNT', '这个抖音身份已经绑定其他本地账号，请切换到已有账号。')
        this.db
          .prepare('UPDATE accounts SET remoteId=?,nickname=?,avatarUrl=?,lastVerifiedAt=? WHERE id=?')
          .run(input.remoteId, input.nickname, input.avatarUrl, Date.now(), input.accountId)
        return this.account(input.accountId)
      }
      case 'renameAccount':
        this.account(input.accountId)
        this.db.prepare('UPDATE accounts SET name=? WHERE id=?').run(input.name, input.accountId)
        return this.account(input.accountId)
      case 'clearAccountAuth':
        this.account(input.accountId)
        this.db.prepare('UPDATE accounts SET lastVerifiedAt=NULL WHERE id=?').run(input.accountId)
        return null
      case 'backup':
        return { fileName: this.backup(input.reason) }
      case 'removeAccount': {
        this.account(input.accountId)
        purgeAccountBackups(this.backupDirectory(), input.accountId)
        this.db.exec('PRAGMA secure_delete=ON')
        this.transaction(() => purgeAccountRows(this.db, input.accountId))
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return null
      }
      case 'setting': {
        if (input.value !== undefined)
          this.db
            .prepare(
              'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
            )
            .run(input.key, input.value)
        return (
          (
            this.db.prepare('SELECT value FROM settings WHERE key=?').get(input.key) as
              { value: string } | undefined
          )?.value ?? null
        )
      }
      case 'checkpoint': {
        const row = this.db
          .prepare('SELECT cursor,hasMore FROM checkpoints WHERE accountId=?')
          .get(input.accountId) as { cursor: string; hasMore: number } | undefined
        return row ? { cursor: row.cursor, hasMore: !!row.hasMore } : null
      }
      case 'savePage':
        return this.transaction(() => this.savePage(input))
      case 'collection':
        return this.collection(input.accountId)
      case 'collectionEstimate': {
        this.account(input.accountId)
        const likes = Number(
          (
            this.db
              .prepare('SELECT count(*) AS n FROM account_items WHERE accountId=?')
              .get(input.accountId) as { n: number }
          ).n
        )
        const value = this.db
          .prepare('SELECT value FROM settings WHERE key=?')
          .get(`collectionFullPages:${input.accountId}`)?.value
        return {
          likes,
          lastFullPages: typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : null
        }
      }
      case 'startCollection':
        return this.transaction(() => {
          this.account(input.accountId)
          const previous = this.collection(input.accountId)
          if (previous?.status === 'running') throw new AppError('BUSY', '采集任务正在运行。')
          const tail = input.mode === 'recheck' ? this.tailCursor(input.accountId) : null
          if (input.mode === 'recheck') {
            if (previous && previous.status !== 'completed')
              throw new AppError('TASK_INCOMPLETE', '请先完成当前任务，再复查末尾。')
            if (this.call('checkpoint', { accountId: input.accountId })?.hasMore)
              throw new AppError('TASK_INCOMPLETE', '请先继续历史采集，再复查末尾。')
            if (tail === null) throw new AppError('NO_CHECKPOINT', '当前没有可复查的末尾记录。')
          }
          // An interrupted head already contains this run's new works. Keep
          // its cursor, otherwise restarting at zero could stop on those rows.
          if (input.mode === 'incremental' && previous?.phase === 'head' && previous.status !== 'completed') {
            this.db
              .prepare(
                "UPDATE collection_tasks SET mode='incremental',status='running',reason=NULL,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?"
              )
              .run(Date.now(), input.accountId, previous.id)
            return this.collection(input.accountId)!
          }
          if (input.mode === 'update' && previous && previous.status !== 'completed')
            throw new AppError('TASK_INCOMPLETE', '请继续未完成任务，或使用更新检查新增。')
          let saved = this.call('checkpoint', { accountId: input.accountId })
          if (
            input.mode === 'incremental' &&
            previous?.phase === 'backfill' &&
            previous.status !== 'completed'
          ) {
            // Preserve even a full traversal paused before its first page.
            this.db
              .prepare(
                'INSERT INTO checkpoints VALUES(?,?,1) ON CONFLICT(accountId) DO UPDATE SET cursor=excluded.cursor,hasMore=1'
              )
              .run(input.accountId, previous.cursor)
            saved = { cursor: previous.cursor, hasMore: true }
          }
          const resumeBackfill = input.mode === 'update' && previous?.mode === 'incremental' && saved?.hasMore
          const head = input.mode === 'incremental' || (input.mode === 'update' && saved && !resumeBackfill)
          this.db.prepare('DELETE FROM collection_tasks WHERE accountId=?').run(input.accountId)
          // A new full traversal starts its own set of works added during this
          // traversal; they are added to the tail check when the scan ends.
          if (input.mode === 'full') clearLikedOrderTailExtra(this.db, input.accountId)
          const origin =
            input.mode === 'full' && (input.origin === 'like-order' || input.origin === 'rescan')
              ? input.origin
              : null
          if (origin)
            this.db
              .prepare(
                'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
              )
              .run(`collectionOrigin:${input.accountId}`, origin)
          else this.db.prepare('DELETE FROM settings WHERE key=?').run(`collectionOrigin:${input.accountId}`)
          this.db
            .prepare(
              'INSERT INTO collection_tasks(accountId,id,mode,phase,status,cursor,backfillCursor,updatedAt) VALUES(?,?,?,?,?,?,?,?)'
            )
            .run(
              input.accountId,
              input.id,
              input.mode,
              head ? 'head' : 'backfill',
              'running',
              tail ?? (resumeBackfill ? saved!.cursor : '0'),
              input.mode !== 'full' && saved?.hasMore ? saved.cursor : null,
              Date.now()
            )
          return this.collection(input.accountId)!
        })
      case 'updateCollection': {
        const task = this.task(input.accountId, input.taskId)
        if (input.status === 'paused' && task.status !== 'running') return task
        if (input.status === 'running' && task.status === 'completed')
          throw new AppError('NO_MORE', '本轮任务已经结束，可使用更新检查新增。')
        if (task.status !== 'completed')
          this.db
            .prepare(
              'UPDATE collection_tasks SET status=?,reason=?,errorCode=?,updatedAt=?,mode=coalesce(?,mode) WHERE accountId=? AND id=?'
            )
            .run(
              input.status,
              input.reason,
              input.errorCode ?? null,
              Date.now(),
              input.mode ?? null,
              input.accountId,
              input.taskId
            )
        return this.collection(input.accountId)!
      }
      case 'saveCollectionPage':
        return this.transaction(() => {
          const task = this.task(input.accountId, input.taskId)
          const anchor = input.checkpointCursor ?? input.requestCursor
          const cursors: string[] = input.traversedCursors ?? [input.requestCursor]
          if (task.status !== 'running' || task.cursor !== anchor)
            throw new AppError('CANCELLED', '任务已暂停或断点已变化，本页未保存。')
          if (
            !cursors.length ||
            cursors.length > 6 ||
            cursors[0] !== anchor ||
            cursors.at(-1) !== input.requestCursor ||
            new Set(cursors).size !== cursors.length ||
            cursors.some(
              (cursor) =>
                typeof cursor !== 'string' ||
                !/^\d{1,30}$/.test(cursor) ||
                this.db
                  .prepare('SELECT 1 FROM collection_cursors WHERE taskId=? AND phase=? AND cursor=?')
                  .get(task.id, task.phase, cursor)
            )
          )
            throw new AppError('CURSOR_STALLED', '分页探查路径无效或出现循环，原断点未推进。')
          if (
            input.hasMore &&
            (!input.items.length ||
              cursors.includes(input.cursor) ||
              this.db
                .prepare('SELECT 1 FROM collection_cursors WHERE taskId=? AND phase=? AND cursor=?')
                .get(task.id, task.phase, input.cursor))
          )
            throw new AppError('CURSOR_STALLED', '出现重复游标或异常空页，已暂停且未推进断点。')
          for (const cursor of cursors)
            this.db.prepare('INSERT INTO collection_cursors VALUES(?,?,?)').run(task.id, task.phase, cursor)
          const result = this.savePage({
            ...input,
            preserveCheckpoint: task.phase === 'head' && (input.hasMore || task.backfillCursor !== null)
          })
          recordLikedOrder(this.db, task, input.items)
          if (task.mode === 'full') recordLikedOrderTailExtra(this.db, task.accountId, result.addedWorkIds)
          let phase = task.phase,
            cursor = input.cursor,
            status: CollectionTask['status'] = 'running',
            reason: string | null = null
          const incrementalReason =
            task.backfillCursor !== null
              ? '新增更新已完成；历史采集断点已保留，可继续历史采集。'
              : '新增更新已完成。'
          if (!input.hasMore && task.phase === 'head' && task.mode === 'update' && task.backfillCursor) {
            phase = 'backfill'
            cursor = task.backfillCursor
          } else if (!input.hasMore) {
            status = 'completed'
            reason = task.mode === 'incremental' ? incrementalReason : '平台已返回列表末尾。'
            if (task.phase === 'backfill')
              this.db
                .prepare(
                  'INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
                )
                .run(`collectionTail:${task.accountId}`, input.requestCursor)
          } else if (
            phase === 'head' &&
            input.items.length &&
            result.previouslyCollected === new Set(input.items.map((item: { id: string }) => item.id)).size
          ) {
            if (task.mode === 'incremental') {
              status = 'completed'
              reason = incrementalReason
            } else if (task.backfillCursor) {
              phase = 'backfill'
              cursor = task.backfillCursor
            } else {
              status = 'completed'
              reason = '本页均已收录，本轮新增检查结束。'
            }
          }
          this.db
            .prepare(
              'UPDATE collection_tasks SET phase=?,cursor=?,status=?,pages=pages+1,received=received+?,added=added+?,reason=?,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?'
            )
            .run(
              phase,
              cursor,
              status,
              result.received,
              result.added,
              reason,
              Date.now(),
              task.accountId,
              task.id
            )
          // A finished like-order traversal (stored as full mode) saw the whole
          // likes list, so works still without an order cannot be filled from
          // the list and stop counting as pending.
          let unfillableWorkIds: string[] = []
          let traversalAddedWorkIds: string[] = []
          if (status === 'completed' && task.mode === 'full') {
            recordLikedOrderGeneration(this.db, task.id, task.accountId)
            recordLikedOrderUnfillable(this.db, task.accountId)
            unfillableWorkIds = (
              this.db
                .prepare(
                  `SELECT a.workId AS id FROM account_items a
                  WHERE a.accountId=? AND NOT EXISTS(
                    SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId
                  ) ORDER BY a.workId`
                )
                .all(task.accountId) as { id: string }[]
            ).map((row) => row.id)
            traversalAddedWorkIds = (
              this.db
                .prepare('SELECT workId AS id FROM liked_order_tail_extra WHERE accountId=? ORDER BY workId')
                .all(task.accountId) as { id: string }[]
            ).map((row) => row.id)
            this.db
              .prepare(
                'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
              )
              .run(`collectionFullPages:${task.accountId}`, String(task.pages + 1))
          }
          return {
            ...this.collection(input.accountId)!,
            addedWorkIds: result.addedWorkIds,
            unfillableWorkIds,
            traversalAddedWorkIds
          }
        })
      case 'query':
        return this.query(input)
      case 'libraryOverview': {
        this.account(input.accountId)
        const scope = this.filter({
          accountId: input.accountId,
          search: '',
          mediaType: 'all',
          year: null,
          month: null,
          sort: 'collected',
          direction: 'desc',
          source: 'all'
        })
        const counts = this.db
          .prepare(
            `SELECT count(*) AS total,coalesce(sum(w.mediaType='video'),0) AS videos,coalesce(sum(w.mediaType='gallery'),0) AS galleries,coalesce(sum(w.mediaType='gallery' AND w.isLive=1),0) AS live ${scope.from}`
          )
          .get(...scope.params)!
        const recent = this.db
          .prepare(`SELECT w.* ${scope.from} ${scope.order} LIMIT 4`)
          .all(...scope.params)
          .map((row) => ({ ...row, isLive: !!row.isLive }))
        const sources = this.db
          .prepare(
            `SELECT
          (SELECT count(*) FROM account_items WHERE accountId=?) AS likes,
          (SELECT count(*) FROM saved_items WHERE accountId=? AND origin='favorite') AS favorites,
          (SELECT count(*) FROM account_items a JOIN saved_items s ON a.accountId=s.accountId AND a.workId=s.workId WHERE a.accountId=? AND s.origin='favorite') AS overlap,
          (SELECT count(*) FROM saved_folders WHERE accountId=?) AS folders`
          )
          .get(input.accountId, input.accountId, input.accountId, input.accountId)!
        const years = this.db
          .prepare(
            `SELECT CASE WHEN w.publishedAt>0 THEN CAST(strftime('%Y',w.publishedAt,'unixepoch','localtime') AS INTEGER) ELSE NULL END AS year,
            count(*) AS count ${scope.from} GROUP BY year ORDER BY year DESC`
          )
          .all(...scope.params)
        const monthScope = input.year
          ? this.filter({
              accountId: input.accountId,
              search: '',
              mediaType: 'all',
              year: input.year,
              month: null,
              sort: 'collected',
              direction: 'desc',
              source: 'all'
            })
          : null
        const months = monthScope
          ? this.db
              .prepare(
                `SELECT CAST(strftime('%m',w.publishedAt,'unixepoch','localtime') AS INTEGER) AS month,
                count(*) AS count ${monthScope.from} GROUP BY month ORDER BY month`
              )
              .all(...monthScope.params)
          : undefined
        const authors = this.db
          .prepare(
            `SELECT w.authorId, max(w.author) AS name, count(*) AS total,
              sum(w.mediaType='video') AS videos,
              sum(w.mediaType='gallery') AS galleries,
              sum(w.mediaType='text') AS texts
            FROM account_items a JOIN works w ON w.id=a.workId
            WHERE a.accountId=? AND trim(coalesce(w.authorId,''))<>''
            GROUP BY w.authorId
            HAVING count(*)>=3
            ORDER BY total DESC, name COLLATE NOCASE, w.authorId`
          )
          .all(input.accountId)
        return { accountId: input.accountId, ...counts, ...sources, years, months, recent, authors }
      }
      case 'matchingIds': {
        this.account(input.accountId)
        const { from, params, order } = this.filter(input)
        const rows = this.db.prepare(`SELECT w.id ${from} ${order} LIMIT ?`).all(...params, MAX_BATCH_SIZE)
        return rows.map((row) => String(row.id))
      }
      case 'deleteLocal': {
        this.account(input.accountId)
        const ids = [...new Set<string>(input.workIds)]
        if (ids.length >= 20) this.backup('before-local-delete')
        return this.transaction(() => {
          const remove = this.db.prepare('DELETE FROM account_items WHERE accountId=? AND workId=?')
          const orphan = this.db.prepare(
            'DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM playback_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM saved_items WHERE workId=?)'
          )
          let removed = 0
          for (const id of ids) {
            removed += Number(remove.run(input.accountId, id).changes)
            orphan.run(id, id, id, id)
          }
          return { removed }
        })
      }
      case 'sqliteVersion':
        return (this.db.prepare('SELECT sqlite_version() AS version').get() as { version: string }).version
      case 'close':
        this.db.close()
        return null
      case 'queueState':
      case 'queueCreate':
      case 'queueMode':
      case 'queueResume':
      case 'queueMove':
      case 'queueProgress':
      case 'queueEnd':
      case 'queueReplay':
      case 'queueDismiss':
      case 'queueItems':
      case 'playbackPreferences':
        return this.playback.call(method, input)
      case 'unlikeTask':
      case 'favoriteWriteGuard':
      case 'unlikeHistory':
      case 'unlikeItems':
      case 'unlikeCreate':
      case 'unlikeUpdate':
      case 'unlikeNext':
      case 'unlikeReserve':
      case 'unlikeFinish':
      case 'unlikeSkip':
      case 'unlikeDropUnsynced':
      case 'unlikeResolve':
        return this.unlike.call(method, input)
    }
  }
  private filter(query: Filter): {
    from: string
    params: (string | number)[]
    order: string
    liked: boolean
  } {
    const clauses = ['a.accountId=?'],
      params: (string | number)[] = [query.accountId]
    const preferences = this.call('appPreferences', {})
    const searchingById = Boolean(query.search && isPlatformIdSearch(query.search))
    if (preferences.hideUnavailableWorks && !searchingById) {
      // Including cached covers hides every unavailable work; otherwise works
      // whose cover is still cached stay visible.
      clauses.push(
        preferences.hideUnavailableIncludeCovers
          ? 'w.unavailableAt IS NULL'
          : '(w.unavailableAt IS NULL OR w.unavailableCoverCached=1)'
      )
    }
    if (query.search) {
      const ids = searchIdList(query.search)
      if (ids) {
        const groups: string[] = []
        for (let index = 0; index < ids.length; index += 500) {
          const chunk = ids.slice(index, index + 500)
          groups.push(`w.id IN (${chunk.map(() => '?').join(',')})`)
          params.push(...chunk)
        }
        clauses.push(`(${groups.join(' OR ')})`)
      } else {
        clauses.push(
          "(instr(lower(w.id),lower(?))>0 OR instr(lower(w.title),lower(?))>0 OR instr(lower(w.author),lower(?))>0 OR instr(lower(coalesce(w.authorId,'')),lower(?))>0 OR (trim(coalesce(w.title,''))='' AND instr('未命名作品',lower(?))>0) OR (w.id LIKE 'local-%' AND EXISTS(SELECT 1 FROM local_works lw WHERE lw.workId=w.id AND (instr(lower(coalesce(lw.videoPath,'')),lower(?))>0 OR instr(lower(coalesce(lw.videoPaths,'')),lower(?))>0 OR instr(lower(coalesce(lw.imagePaths,'')),lower(?))>0 OR instr(lower(coalesce(lw.textPath,'')),lower(?))>0))))"
        )
        params.push(
          query.search,
          query.search,
          query.search,
          query.search,
          query.search,
          query.search,
          query.search,
          query.search,
          query.search
        )
      }
    }
    if (query.durationGreaterThanMs !== undefined && query.durationGreaterThanMs !== null) {
      clauses.push("w.mediaType='video' AND w.durationMs>?")
      params.push(query.durationGreaterThanMs)
    }
    if (query.mediaType !== 'all') {
      clauses.push('w.mediaType=?')
      params.push(query.mediaType)
    }
    if (query.year !== null) {
      clauses.push('w.publishedAt>=? AND w.publishedAt<?')
      params.push(
        new Date(query.year, query.month ? query.month - 1 : 0, 1).getTime() / 1000,
        new Date(query.year + (query.month ? 0 : 1), query.month ?? 0, 1).getTime() / 1000
      )
    } else if (query.month) {
      clauses.push("cast(strftime('%m',w.publishedAt,'unixepoch','localtime') AS INTEGER)=?")
      params.push(query.month)
    }
    const includeFolders = [
      ...new Set([...(query.folderId ? [query.folderId] : []), ...(query.folderIds ?? [])])
    ]
    let excludeFolders = [...new Set(query.excludeFolderIds ?? [])]
    if (query.search && query.searchIncludesExcludedFolders && excludeFolders.length) {
      // 抽屉视图搜索时覆盖全部子收藏夹，而不是只搜抽屉本体。
      for (const id of excludeFolders) if (!includeFolders.includes(id)) includeFolders.push(id)
      excludeFolders = []
    }
    const intersectFolders = [...new Set(query.intersectFolderIds ?? [])]
    if (includeFolders.length || excludeFolders.length || intersectFolders.length) {
      if (query.source !== 'favorites') throw new AppError('INVALID_INPUT', '收藏夹筛选需要收藏来源。')
      if (includeFolders.length) {
        clauses.push(
          `EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=a.accountId AND m.workId=w.id AND m.folderId IN (${includeFolders.map(() => '?').join(',')}))`
        )
        params.push(...includeFolders)
      }
      if (excludeFolders.length) {
        clauses.push(
          `NOT EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=a.accountId AND m.workId=w.id AND m.folderId IN (${excludeFolders.map(() => '?').join(',')}))`
        )
        params.push(...excludeFolders)
      }
      for (const folderId of intersectFolders) {
        clauses.push(
          'EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=a.accountId AND m.workId=w.id AND m.folderId=?)'
        )
        params.push(folderId)
      }
    }
    const folderScoped = includeFolders.length > 0 || excludeFolders.length > 0 || intersectFolders.length > 0
    const table =
      query.source === 'favorites'
        ? folderScoped
          ? 'saved_items'
          : "(SELECT * FROM saved_items WHERE origin='favorite')"
        : query.source === 'all'
          ? "(SELECT accountId,workId,max(firstSeen) AS firstSeen FROM (SELECT accountId,workId,firstSeen FROM account_items UNION ALL SELECT accountId,workId,firstSeen FROM saved_items WHERE origin='favorite') GROUP BY accountId,workId)"
          : 'account_items'
    const liked =
      query.sort === 'liked' && (!query.source || query.source === 'likes' || query.source === 'favorites')
    if (liked) ensureLikedFallback(this.db, query.accountId)
    const from = `FROM works w JOIN ${table} a ON a.workId=w.id ${liked ? likedOrderJoin : ''} WHERE ${clauses.join(' AND ')}`
    return {
      from,
      params,
      liked,
      order: liked
        ? likedOrderSort(query.direction)
        : query.sort === 'digg'
          ? query.direction === 'asc'
            ? 'ORDER BY (w.diggCount IS NULL),w.diggCount,w.publishedAt,w.id'
            : 'ORDER BY coalesce(w.diggCount,-1) DESC,w.publishedAt DESC,w.id DESC'
          : query.sort === 'collected'
            ? query.direction === 'asc'
              ? 'ORDER BY a.firstSeen,w.id'
              : 'ORDER BY a.firstSeen DESC,w.id DESC'
            : query.sort === 'duration'
              ? query.direction === 'asc'
                ? 'ORDER BY (w.durationMs IS NULL OR w.durationMs<=0),w.durationMs,w.publishedAt,w.id'
                : 'ORDER BY coalesce(w.durationMs,0) DESC,w.publishedAt DESC,w.id DESC'
              : query.sort === 'name'
                ? query.direction === 'asc'
                  ? "ORDER BY (trim(w.title)=''),title_key(w.title),w.title,w.id"
                  : "ORDER BY (trim(w.title)=''),title_key(w.title) DESC,w.title DESC,w.id DESC"
                : query.direction === 'asc'
                  ? 'ORDER BY w.publishedAt,w.id'
                  : 'ORDER BY w.publishedAt DESC,w.id DESC'
    }
  }
  private query(query: Query): Replies['query'] {
    const { from, params, order, liked } = this.filter(query)
    const counts = this.db
      .prepare(
        `SELECT count(*) AS n${
          liked
            ? ',count(l.workId) AS ranked,coalesce(sum(CASE WHEN l.workId IS NULL AND u.workId IS NOT NULL THEN 1 ELSE 0 END),0) AS unfillable'
            : ''
        } ${from}`
      )
      .get(...params) as { n: number; ranked?: number; unfillable?: number }
    const total = counts.n
    const orderInfo =
      counts.ranked === undefined
        ? {}
        : { unrankedLikes: Math.max(0, total - counts.ranked - (counts.unfillable ?? 0)) }
    const items = this.db
      .prepare(`SELECT w.* ${from} ${order} LIMIT ? OFFSET ?`)
      .all(...params, query.limit, query.offset)
      .map((row) => ({ ...row, isLive: !!row.isLive }))
    const yearScope = this.filter({
      ...query,
      search: '',
      mediaType: 'all',
      durationGreaterThanMs: null,
      year: null,
      month: null
    })
    const years = this.db
      .prepare(
        `SELECT DISTINCT cast(strftime('%Y',w.publishedAt,'unixepoch','localtime') AS INTEGER) AS year ${yearScope.from} ORDER BY year DESC`
      )
      .all(...yearScope.params)
      .map((row) => Number(row.year))
      .filter((year) => year >= 2000)
    return { items, total, ...orderInfo, years } as Replies['query']
  }
}
