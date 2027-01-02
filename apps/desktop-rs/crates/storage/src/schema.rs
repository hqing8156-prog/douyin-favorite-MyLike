//! Schema migrations 1..=30 and additive tables.
//! SQL text matches `src/main/storage/database.ts`, `favorites.ts::favoritesMigration`,
//! `favorite-state.ts::favoriteStateSchema` and `liked-order.ts::likedOrderSchema`
//! byte-for-byte (modulo surrounding whitespace) so the on-disk schema stays identical.

pub const MAX_SCHEMA_VERSION: i64 = 30;

pub const V1: &str = r#"
BEGIN IMMEDIATE;
CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, remoteId TEXT UNIQUE, nickname TEXT, avatarUrl TEXT, createdAt INTEGER NOT NULL);
CREATE TABLE works (id TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, publishedAt INTEGER NOT NULL, coverUrl TEXT, mediaType TEXT NOT NULL, isLive INTEGER NOT NULL);
CREATE TABLE account_items (accountId TEXT NOT NULL REFERENCES accounts(id), workId TEXT NOT NULL REFERENCES works(id), firstSeen INTEGER NOT NULL, PRIMARY KEY(accountId, workId));
CREATE INDEX works_published ON works(publishedAt DESC, id);
CREATE TABLE checkpoints (accountId TEXT PRIMARY KEY REFERENCES accounts(id), cursor TEXT NOT NULL, hasMore INTEGER NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
PRAGMA user_version=1;
COMMIT;
"#;

pub const V2: &str = r#"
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
"#;

pub const V3: &str = r#"
BEGIN IMMEDIATE;
CREATE INDEX IF NOT EXISTS account_items_work ON account_items(workId);
CREATE INDEX IF NOT EXISTS account_items_collected ON account_items(accountId,firstSeen DESC,workId DESC);
PRAGMA user_version=3;
COMMIT;
"#;

pub const V4: &str = r#"
BEGIN IMMEDIATE;
CREATE TABLE playback_queues(id TEXT PRIMARY KEY,accountId TEXT NOT NULL UNIQUE REFERENCES accounts(id),mode TEXT NOT NULL,currentIndex INTEGER NOT NULL,total INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0,seconds REAL NOT NULL DEFAULT 0,slide INTEGER NOT NULL DEFAULT 0,musicSeconds REAL NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,progressSequence INTEGER NOT NULL DEFAULT 0,updatedAt INTEGER NOT NULL);
CREATE TABLE playback_items(queueId TEXT NOT NULL REFERENCES playback_queues(id) ON DELETE CASCADE,position INTEGER NOT NULL,workId TEXT NOT NULL REFERENCES works(id),PRIMARY KEY(queueId,position));
CREATE INDEX playback_items_work ON playback_items(workId);
PRAGMA user_version=4;
COMMIT;
"#;

pub const V5: &str = r#"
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
"#;

pub const FAVORITES_MIGRATION: &str = r#"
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
"#;

pub const V7: &str = "BEGIN IMMEDIATE; ALTER TABLE unlike_tasks ADD COLUMN source TEXT NOT NULL DEFAULT 'likes' CHECK(source IN ('likes','favorites')); PRAGMA user_version=7; COMMIT;";

pub const V9: &str = r#"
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
"#;

pub const V10: &str = r#"
BEGIN IMMEDIATE;
CREATE TABLE cover_refresh_completed (
  accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  updatedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId,workId)
);
PRAGMA user_version=10;
COMMIT;
"#;

pub const V12: &str = r#"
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
"#;

pub const V13: &str = r#"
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
"#;

pub const V17: &str = r#"
BEGIN IMMEDIATE;
DROP TABLE IF EXISTS text_scan_scanned;
PRAGMA user_version=17;
COMMIT;
"#;

pub const V18: &str = r#"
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
"#;

pub const V22: &str = r#"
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
"#;

pub const V25: &str = r#"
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
"#;

pub const V26: &str = r#"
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
"#;

pub const V27_LOCAL_WORKS: &str = r#"
CREATE TABLE IF NOT EXISTS local_works (
  workId TEXT PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  mediaKind TEXT NOT NULL CHECK(mediaKind IN ('video','gallery')),
  videoPath TEXT,
  imagePaths TEXT NOT NULL DEFAULT '[]',
  coverPath TEXT,
  folderPath TEXT NOT NULL,
  scannedAt INTEGER NOT NULL
);
"#;

pub const V28_LOCAL_WORKS: &str = r#"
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
"#;

pub const V30_LOCAL_WORKS: &str = r#"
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
"#;

pub const FAVORITE_STATE_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS saved_task_meta(
 taskId TEXT PRIMARY KEY REFERENCES saved_tasks(id) ON DELETE CASCADE,
 incomplete INTEGER NOT NULL DEFAULT 0,skipped INTEGER NOT NULL DEFAULT 0,
 partial INTEGER NOT NULL DEFAULT 0,stamp TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS saved_job_meta(
 taskId TEXT NOT NULL,folderId TEXT NOT NULL,deferred INTEGER NOT NULL DEFAULT 0,
 incomplete INTEGER NOT NULL DEFAULT 0,reason TEXT,errorCode TEXT,scanId TEXT NOT NULL,
 PRIMARY KEY(taskId,folderId),FOREIGN KEY(taskId,folderId) REFERENCES saved_jobs(taskId,folderId) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS saved_scan_members(
 taskId TEXT NOT NULL REFERENCES saved_tasks(id) ON DELETE CASCADE,accountId TEXT NOT NULL,
 folderId TEXT NOT NULL,workId TEXT NOT NULL,scanId TEXT NOT NULL DEFAULT '',manual INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(taskId,folderId,workId),FOREIGN KEY(accountId,folderId,workId) REFERENCES saved_members(accountId,folderId,workId) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS saved_item_scans(
 taskId TEXT NOT NULL REFERENCES saved_tasks(id) ON DELETE CASCADE,
 accountId TEXT NOT NULL,workId TEXT NOT NULL,
 PRIMARY KEY(taskId,accountId,workId));
CREATE TABLE IF NOT EXISTS saved_updates(
 accountId TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,id TEXT NOT NULL UNIQUE,
 cursor TEXT NOT NULL,status TEXT NOT NULL,pages INTEGER NOT NULL DEFAULT 0,received INTEGER NOT NULL DEFAULT 0,
 added INTEGER NOT NULL DEFAULT 0,incomplete INTEGER NOT NULL DEFAULT 0,skipped INTEGER NOT NULL DEFAULT 0,
 reason TEXT,errorCode TEXT,updatedAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS saved_update_cursors(taskId TEXT NOT NULL REFERENCES saved_updates(id) ON DELETE CASCADE,cursor TEXT NOT NULL,PRIMARY KEY(taskId,cursor));
CREATE TABLE IF NOT EXISTS favorite_folder_links(
 accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 localId TEXT NOT NULL,remoteId TEXT,localOnly INTEGER NOT NULL DEFAULT 0,isPrivate INTEGER NOT NULL DEFAULT 0,
 managedLocally INTEGER NOT NULL DEFAULT 0,localTitle TEXT,hiddenLocally INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(accountId,localId));
-- Legacy table: folder-level "clear" intent is no longer written. It stays so
-- released builds and existing databases keep working.
CREATE TABLE IF NOT EXISTS favorite_folder_overrides(
 accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,folderId TEXT NOT NULL,
 cleared INTEGER NOT NULL DEFAULT 0,synced INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(accountId,folderId));
CREATE TABLE IF NOT EXISTS favorite_member_overrides(
 accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,folderId TEXT NOT NULL,
 workId TEXT NOT NULL,desired INTEGER NOT NULL,synced INTEGER NOT NULL DEFAULT 0,
 updatedAt INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(accountId,folderId,workId));
CREATE TABLE IF NOT EXISTS ai_assignments(
 accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,source TEXT NOT NULL,
 workId TEXT NOT NULL,category TEXT NOT NULL,updatedAt INTEGER NOT NULL,
 PRIMARY KEY(accountId,source,workId,category));
CREATE TABLE IF NOT EXISTS favorite_default_overrides(
 accountId TEXT NOT NULL,workId TEXT NOT NULL,synced INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(accountId,workId),
 FOREIGN KEY(accountId,workId) REFERENCES saved_items(accountId,workId) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS favorite_write_ops(
 id INTEGER PRIMARY KEY AUTOINCREMENT,accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 kind TEXT NOT NULL,folderId TEXT NOT NULL DEFAULT '',workId TEXT NOT NULL DEFAULT '',
 title TEXT NOT NULL DEFAULT '',isPrivate INTEGER NOT NULL DEFAULT 0,createdAt INTEGER NOT NULL,
 UNIQUE(accountId,kind,folderId,workId));
"#;

pub const LIKED_ORDER_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS liked_order (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  generation INTEGER NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId),
  FOREIGN KEY(accountId, workId) REFERENCES account_items(accountId, workId) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS liked_order_position ON liked_order(accountId, generation DESC, position);
CREATE TABLE IF NOT EXISTS liked_order_progress (
  taskId TEXT NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  generation INTEGER NOT NULL,
  nextPosition INTEGER NOT NULL,
  PRIMARY KEY(taskId, phase)
);
CREATE TABLE IF NOT EXISTS liked_order_unfillable (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  recordedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
CREATE TABLE IF NOT EXISTS liked_order_tail_confirmed (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  confirmedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
CREATE TABLE IF NOT EXISTS liked_order_tail_extra (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  recordedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
CREATE TABLE IF NOT EXISTS liked_fallback_keys (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  anchorRank INTEGER NOT NULL,
  side INTEGER NOT NULL,
  basis INTEGER NOT NULL,
  timeValue INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
"#;
