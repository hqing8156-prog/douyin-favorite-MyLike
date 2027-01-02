//! MyLike SQLite storage layer — Rust port of `apps/desktop/src/main/storage/*.ts`.
//!
//! Public surface: a single `Storage::call(method, input) -> Result<Value, AppError>`
//! mirroring the TS worker protocol (`protocol.ts` Inputs/Replies). JSON field names,
//! `null`/omitted semantics, error codes and messages follow the TypeScript source.

pub mod collection;
pub mod favorites;
pub mod favorites_task;
pub mod favorites_write;
pub mod playback;
pub mod purge;
pub mod query;
pub mod runtime_events;
pub mod schema;
pub mod tables;
pub mod unlike;

use mylike_core::{kept_cover_url, AppError, AppPreferences, ResourceOrigin};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OptionalExtension, Row};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Open/migration failure (TS `Store` constructor throws plain Errors here).
#[derive(Debug)]
pub enum OpenError {
    VersionTooNew(i64),
    Sqlite(String),
    Io(String),
}

impl std::fmt::Display for OpenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpenError::VersionTooNew(v) => {
                write!(f, "Database version is newer than this application")
            }
            OpenError::Sqlite(e) => write!(f, "sqlite: {e}"),
            OpenError::Io(e) => write!(f, "io: {e}"),
        }
    }
}
impl std::error::Error for OpenError {}
impl From<rusqlite::Error> for OpenError {
    fn from(e: rusqlite::Error) -> Self {
        OpenError::Sqlite(e.to_string())
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sql_err(e: rusqlite::Error) -> AppError {
    AppError::new(
        "STORAGE_ERROR",
        format!("数据库操作失败，原数据已保留，请检查磁盘与文件权限。({e})"),
    )
}

// ---------------------------------------------------------------------------
// JSON row helpers
// ---------------------------------------------------------------------------

/// Convert a row to a JSON object using column names. `isLive` is coerced to a
/// bool (TS maps `!!row.isLive`), every other column keeps its SQLite type.
pub fn row_json(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut map = Map::new();
    let names: Vec<String> = row.as_ref().column_names().map(|s| s.to_string()).collect();
    for (i, name) in names.iter().enumerate() {
        let value = match row.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => json!(n),
            ValueRef::Real(f) => json!(f),
            ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
            ValueRef::Blob(b) => Value::String(String::from_utf8_lossy(b).into_owned()),
        };
        map.insert(name.clone(), value);
    }
    Ok(Value::Object(map))
}

/// Coerce an `isLive` column to bool, mirroring TS `{...row, isLive: !!row.isLive}`.
pub fn with_live_bool(mut v: Value) -> Value {
    if let Value::Object(map) = &mut v {
        if let Some(live) = map.get("isLive").and_then(Value::as_i64) {
            map.insert("isLive".into(), Value::Bool(live != 0));
        }
    }
    v
}

pub fn query_rows<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> Result<Vec<Value>, AppError> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    let rows = stmt.query_map(params, row_json).map_err(sql_err)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(sql_err)?);
    }
    Ok(out)
}

pub fn query_opt<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> Result<Option<Value>, AppError> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    stmt.query_row(params, row_json).optional().map_err(sql_err)
}

pub fn query_int<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> Result<i64, AppError> {
    let mut stmt = conn.prepare(sql).map_err(sql_err)?;
    stmt.query_row(params, |r| r.get::<_, i64>(0))
        .map_err(sql_err)
}

// Input accessors -----------------------------------------------------------

pub fn s<'a>(input: &'a Value, key: &str) -> Result<&'a str, AppError> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(AppError::invalid_input)
}

pub fn opt_s<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

pub fn i64_of(input: &Value, key: &str) -> Result<i64, AppError> {
    input
        .get(key)
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)
}

pub fn opt_i64(input: &Value, key: &str) -> Option<i64> {
    input.get(key).and_then(Value::as_i64)
}

pub fn bool_of(input: &Value, key: &str) -> bool {
    input.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// `Number.isInteger` + range validation for checkpoints.
fn is_nonneg_int_in(v: i64, max: i64) -> bool {
    v >= 0 && v <= max
}

fn valid_pause_reason(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => ["verification", "limited", "manual"].contains(&s.as_str()),
        _ => false,
    }
}

fn validate_work_ids(v: &Value, unique_required: bool) -> Result<Vec<String>, ()> {
    let arr = v.as_array().ok_or(())?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let id = item.as_str().ok_or(())?;
        if !is_numeric_work_id(id) {
            return Err(());
        }
        out.push(id.to_string());
    }
    if unique_required {
        let mut set = std::collections::HashSet::new();
        if out.iter().any(|id| !set.insert(id)) {
            return Err(());
        }
    }
    Ok(out)
}

pub fn is_numeric_work_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 30 && id.bytes().all(|b| b.is_ascii_digit())
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

pub struct Storage {
    conn: Connection,
    file: PathBuf,
    pub origin: ResourceOrigin,
}

impl Storage {
    /// Open an existing MyLike database, migrating it exactly like the TS `Store`
    /// constructor (schema versions 1..=30, backups before v6/v7, startup recovery).
    pub fn open(path: impl AsRef<Path>, origin: ResourceOrigin) -> Result<Self, OpenError> {
        let file = path.as_ref().to_path_buf();
        if let Some(parent) = file.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| OpenError::Io(e.to_string()))?;
            }
        }
        let mut conn = Connection::open(&file)?;
        conn.create_scalar_function(
            "title_key",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8
                | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let title: Option<String> = ctx.get(0)?;
                Ok(query::title_sort_key(&title.unwrap_or_default()))
            },
        )?;
        conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;")?;
        let version = conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))?;
        if version > schema::MAX_SCHEMA_VERSION {
            return Err(OpenError::VersionTooNew(version));
        }
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")?;
        let mut storage = Storage { conn, file, origin };
        if version > 0 && version < 6 {
            storage.backup("before-v6").map_err(OpenError::Sqlite)?;
        }
        if version == 6 {
            storage.backup("before-v7").map_err(OpenError::Sqlite)?;
        }
        storage.migrate(version)?;
        storage.normalize_local_cover_urls()?;
        Ok(storage)
    }

    /// Local works imported by the Electron shell stored their cover as
    /// `mylike://local/cover/<id>`. WebView2 can only load the HTTP origin the
    /// Rust shell serves, so rewrite those addresses for the running shell;
    /// Electron never reopens the database after this has run.
    fn normalize_local_cover_urls(&self) -> Result<(), OpenError> {
        const LEGACY_PREFIX: &str = "mylike://local/cover/";
        let current = self.origin.local_cover("");
        if current == LEGACY_PREFIX {
            return Ok(());
        }
        let has_legacy: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM works WHERE coverUrl LIKE 'mylike://local/cover/%')",
            [],
            |row| row.get(0),
        )?;
        if !has_legacy {
            return Ok(());
        }
        self.conn.execute(
            "UPDATE works SET coverUrl = ?1 || substr(coverUrl, ?2) WHERE coverUrl LIKE 'mylike://local/cover/%'",
            rusqlite::params![current, LEGACY_PREFIX.len() as i64 + 1],
        )?;
        Ok(())
    }

    pub fn file(&self) -> &Path {
        &self.file
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    fn migrate(&mut self, version: i64) -> Result<(), OpenError> {
        use schema::*;
        let c = &self.conn;
        if version == 0 {
            c.execute_batch(V1)?;
        }
        if version < 2 {
            c.execute_batch(V2)?;
        }
        if version < 3 {
            c.execute_batch(V3)?;
        }
        if version < 4 {
            c.execute_batch(V4)?;
        }
        if version < 5 {
            c.execute_batch(V5)?;
        }
        if version < 6 {
            c.execute_batch(&format!("BEGIN IMMEDIATE; {FAVORITES_MIGRATION} COMMIT;"))?;
        }
        if version < 7 {
            c.execute_batch(V7)?;
        }
        if version < 8 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "works", "authorId")? {
                c.execute_batch("ALTER TABLE works ADD COLUMN authorId TEXT;")?;
            }
            c.execute_batch("PRAGMA user_version=8; COMMIT;")?;
        }
        if version < 9 {
            c.execute_batch(V9)?;
        }
        if version < 10 {
            c.execute_batch(V10)?;
        }
        if version < 11 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "works", "durationMs")? {
                c.execute_batch(
                    "ALTER TABLE works ADD COLUMN durationMs INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            c.execute_batch("PRAGMA user_version=11; COMMIT;")?;
        }
        if version < 12 {
            c.execute_batch(V12)?;
        }
        if version < 13 {
            c.execute_batch(V13)?;
        }
        if version < 14 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "works", "awemeType")? {
                c.execute_batch("ALTER TABLE works ADD COLUMN awemeType INTEGER;")?;
            }
            c.execute_batch("PRAGMA user_version=14; COMMIT;")?;
        }
        if version < 16 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "works", "authorUrl")? {
                c.execute_batch("ALTER TABLE works ADD COLUMN authorUrl TEXT;")?;
            }
            c.execute_batch("PRAGMA user_version=16; COMMIT;")?;
        }
        if version < 17 {
            c.execute_batch(V17)?;
        }
        if version < 18 {
            c.execute_batch(V18)?;
        }
        if version < 19 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "favorite_drawers", "container")? {
                c.execute_batch(
                    "ALTER TABLE favorite_drawers ADD COLUMN container INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            c.execute_batch("PRAGMA user_version=19; COMMIT;")?;
        }
        if version < 20 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "playback_items", "basePosition")? {
                c.execute_batch(
                    "ALTER TABLE playback_items ADD COLUMN basePosition INTEGER NOT NULL DEFAULT 0; UPDATE playback_items SET basePosition=position;",
                )?;
            }
            c.execute_batch("PRAGMA user_version=20; COMMIT;")?;
        }
        if version < 21 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "saved_items", "origin")? {
                c.execute_batch(
                    "ALTER TABLE saved_items ADD COLUMN origin TEXT NOT NULL DEFAULT 'favorite';",
                )?;
            }
            c.execute_batch("PRAGMA user_version=21; COMMIT;")?;
        }
        if version < 22 {
            c.execute_batch(V22)?;
        }
        if version < 23 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "works", "diggCount")? {
                c.execute_batch("ALTER TABLE works ADD COLUMN diggCount INTEGER;")?;
            }
            c.execute_batch(
                "CREATE INDEX IF NOT EXISTS works_digg ON works(diggCount DESC, publishedAt DESC, id DESC); PRAGMA user_version=23; COMMIT;",
            )?;
        }
        if version < 24 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            if !has_column(c, "works", "unavailableAt")? {
                c.execute_batch("ALTER TABLE works ADD COLUMN unavailableAt INTEGER;")?;
            }
            if !has_column(c, "works", "unavailableCoverCached")? {
                c.execute_batch("ALTER TABLE works ADD COLUMN unavailableCoverCached INTEGER NOT NULL DEFAULT 0;")?;
            }
            c.execute_batch("PRAGMA user_version=24; COMMIT;")?;
        }
        if version < 25 {
            c.execute_batch(V25)?;
        }
        if version < 26 {
            c.execute_batch(V26)?;
        }
        if version < 27 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            c.execute_batch(V27_LOCAL_WORKS)?;
            if !has_column(c, "favorite_drawers", "localMedia")? {
                c.execute_batch("ALTER TABLE favorite_drawers ADD COLUMN localMedia INTEGER NOT NULL DEFAULT 0;")?;
            }
            c.execute_batch("PRAGMA user_version=27; COMMIT;")?;
        }
        if version < 28 {
            c.execute_batch("BEGIN IMMEDIATE;")?;
            c.execute_batch(V28_LOCAL_WORKS)?;
            if !has_column(c, "local_works", "videoPaths")? {
                c.execute_batch(
                    "ALTER TABLE local_works ADD COLUMN videoPaths TEXT NOT NULL DEFAULT '[]';",
                )?;
            }
            c.execute_batch("PRAGMA user_version=28; COMMIT;")?;
        }
        if version < 30 {
            c.execute_batch(&format!(
                "BEGIN IMMEDIATE; {V30_LOCAL_WORKS} PRAGMA user_version=30; COMMIT;"
            ))?;
        }

        c.execute_batch("PRAGMA synchronous=NORMAL;")?;
        c.execute_batch(&format!(
            "BEGIN IMMEDIATE; {FAVORITE_STATE_SCHEMA} {LIKED_ORDER_SCHEMA} COMMIT;"
        ))?;

        // FavoritesStore constructor and FavoriteState.ensure/startup recovery.
        favorites::init_schema_and_state(c)?;
        query::liked_order::clear_caches();

        let interrupted = query_rows(
            c,
            "SELECT accountId,'喜欢采集' AS label FROM collection_tasks WHERE status='running' UNION ALL SELECT accountId,'收藏同步' FROM saved_tasks WHERE status='running' UNION ALL SELECT accountId,'收藏更新' FROM saved_updates WHERE status='running' UNION ALL SELECT accountId,CASE source WHEN 'favorites' THEN '取消收藏' ELSE '取消点赞' END AS label FROM unlike_tasks WHERE status='running'",
            [],
        )
        .unwrap_or_default();

        // Startup recovery: idempotent marks for interrupted tasks.
        c.execute_batch(
            "UPDATE saved_tasks SET status='paused',reason='应用已中断，可继续已保存的收藏断点。',errorCode='INTERRUPTED' WHERE status='running'",
        )?;
        favorites::touch_saved_tasks(c)?;
        c.execute_batch(
            "UPDATE saved_updates SET status='paused',reason='应用已中断，可继续收藏更新。',errorCode='INTERRUPTED' WHERE status='running'",
        )?;
        c.execute_batch(
            "BEGIN IMMEDIATE; UPDATE unlike_items SET status='unknown',errorCode='INTERRUPTED',reason='应用退出前请求结果未确认，未自动重发。' WHERE status='inflight'; UPDATE unlike_tasks SET status='paused',errorCode='INTERRUPTED',reason='任务已中断；仅可继续未发送项。' WHERE status='running'; COMMIT;",
        )?;
        c.execute(
            "UPDATE collection_tasks SET status='paused',reason='应用退出或中断；可继续已保存进度。',errorCode='INTERRUPTED',updatedAt=? WHERE status='running'",
            [now_ms()],
        )?;
        for row in &interrupted {
            let account_id = row["accountId"].as_str().unwrap_or("");
            let label = row["label"].as_str().unwrap_or("");
            let _ = runtime_events::append_event(
                self,
                account_id,
                &json!({
                    "kind": "task",
                    "message": format!("{label}因上次应用中断而暂停，已恢复已保存进度；未确认写入不会自动重发。"),
                    "code": "INTERRUPTED",
                }),
            );
        }
        c.execute_batch("PRAGMA synchronous=FULL;")?;
        Ok(())
    }

    // ---- backup helpers ---------------------------------------------------

    pub(crate) fn backup_directory_public(&self) -> String {
        self.backup_directory()
    }

    fn backup_directory(&self) -> String {
        let user_data = self
            .file
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_default();
        let prefs = self.read_app_preferences().unwrap_or_default();
        resolve_backup_dir(&prefs.backup_path, &user_data)
    }

    pub fn backup(&self, reason: &str) -> Result<String, String> {
        let backups = self.backup_directory();
        std::fs::create_dir_all(&backups).map_err(|e| e.to_string())?;
        let stamp = now_ms();
        let rand: u64 = {
            use std::sync::atomic::{AtomicU64, Ordering};
            static N: AtomicU64 = AtomicU64::new(0);
            let n = N.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0);
            nanos.wrapping_mul(6364136223846793005).wrapping_add(n)
        };
        let file_name = format!("{reason}-{stamp}-{:016x}.sqlite", rand);
        let target = Path::new(&backups).join(&file_name);
        let temporary = Path::new(&backups).join(format!("{file_name}.tmp"));
        let temp_str = temporary.to_string_lossy().replace('\'', "''");
        self.conn
            .execute(&format!("VACUUM INTO '{temp_str}'"), [])
            .map_err(|e| e.to_string())?;
        match std::fs::rename(&temporary, &target) {
            Ok(()) => Ok(file_name),
            Err(e) => {
                let _ = std::fs::remove_file(&temporary);
                Err(e.to_string())
            }
        }
    }

    pub fn read_app_preferences(&self) -> Result<AppPreferences, AppError> {
        let value: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key='application'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        match value {
            None => AppPreferences::parse(&json!({})),
            Some(text) => match serde_json::from_str::<Value>(&text) {
                Ok(v) => AppPreferences::parse(&v),
                Err(_) => Err(AppError::new(
                    "SETTINGS_ERROR",
                    "通用设置无法读取，原设置已保留。",
                )),
            },
        }
    }

    /// `this.account(id)` helper.
    pub fn account_row(&self, id: &str) -> Result<Value, AppError> {
        query_opt(&self.conn, "SELECT * FROM accounts WHERE id=?", [id])?
            .ok_or_else(AppError::account_not_found)
    }

    // ---- dispatch ---------------------------------------------------------

    /// Mirrors `appPreferences` (`settings` key `application`).
    pub fn app_preferences(&self, input: &Value) -> Result<Value, AppError> {
        if let Some(patch) = input.get("preferences").filter(|v| !v.is_null()) {
            let current = self
                .read_app_preferences()
                .map_err(|_| AppError::new("SETTINGS_ERROR", "通用设置无法读取，原设置已保留。"))?;
            // TS: zod parse failure is not an AppError -> worker maps it to STORAGE_ERROR.
            let merged = AppPreferences::patch(&current.to_value(), patch)
                .map_err(|_| AppError::storage_error())?;
            let text =
                serde_json::to_string(&merged.to_value()).map_err(|_| AppError::storage_error())?;
            self.conn
                .execute(
                    "INSERT INTO settings VALUES('application',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [&text],
                )
                .map_err(sql_err)?;
            Ok(merged.to_value())
        } else {
            Ok(self.read_app_preferences()?.to_value())
        }
    }

    /// Main entry: `Storage::call(method, input)`.
    ///
    /// Mirrors `Store.call`: task-mutating methods get a runtime-event record
    /// appended when the task outcome changed.
    pub fn call(&mut self, method: &str, input: Value) -> Result<Value, AppError> {
        let kind = match method {
            "startCollection" | "updateCollection" | "saveCollectionPage" => Some("喜欢采集"),
            "favoritesStart" | "favoritesUpdate" | "favoritesSave" | "favoritesDefer" => {
                Some("收藏同步")
            }
            "unlikeCreate" | "unlikeUpdate" => Some("取消点赞"),
            _ => None,
        };
        let account_id = input
            .get("accountId")
            .and_then(Value::as_str)
            .map(String::from);
        let before = match (kind, &account_id) {
            (Some(k), Some(acc)) => self.task_snapshot(k, acc, &input)?,
            _ => None,
        };
        let result = self.dispatch(method, input.clone())?;
        if let (Some(kind_label), Some(account_id)) = (kind, account_id) {
            let _ =
                self.record_task_outcome(method, kind_label, &account_id, &input, before.clone());
        }
        Ok(result)
    }

    fn task_snapshot(
        &self,
        kind: &str,
        account_id: &str,
        input: &Value,
    ) -> Result<Option<Value>, AppError> {
        match kind {
            "喜欢采集" => self.collection_task(account_id),
            "收藏同步" => {
                let mode = input.get("mode").and_then(Value::as_str).unwrap_or("sync");
                favorites_task::task(self, account_id, mode)
            }
            _ => {
                let value = unlike::unlike_task(self, &json!({ "accountId": account_id }))?;
                Ok(if value.is_null() { None } else { Some(value) })
            }
        }
    }

    fn record_task_outcome(
        &self,
        method: &str,
        kind_label: &str,
        account_id: &str,
        input: &Value,
        before: Option<Value>,
    ) -> Result<(), ()> {
        let task_fn = |st: &Storage| -> Result<Option<Value>, AppError> {
            match kind_label {
                "喜欢采集" => st.collection_task(account_id),
                "收藏同步" => {
                    let mode = input.get("mode").and_then(Value::as_str).unwrap_or("sync");
                    favorites_task::task(st, account_id, mode)
                }
                _ => {
                    let value = unlike::unlike_task(st, &json!({ "accountId": account_id }))?;
                    Ok(if value.is_null() { None } else { Some(value) })
                }
            }
        };
        let after = task_fn(self).map_err(|_| ())?;
        let Some(after) = after else { return Ok(()) };
        let before = before.unwrap_or(Value::Null);
        let end = ["saveCollectionPage", "favoritesSave"].contains(&method)
            && input.get("hasMore").and_then(Value::as_bool) == Some(false);
        let mut uncertain_scope = false;
        if method == "favoritesSave" {
            let stage = input.get("stage").and_then(Value::as_str).unwrap_or("");
            if stage == "folder" {
                let deferred = query_opt(
                    &self.conn,
                    "SELECT deferred FROM saved_job_meta WHERE taskId=? AND folderId=?",
                    rusqlite::params![
                        input.get("taskId").and_then(Value::as_str).unwrap_or(""),
                        input.get("folderId").and_then(Value::as_str).unwrap_or("")
                    ],
                )
                .ok()
                .flatten()
                .and_then(|r| r["deferred"].as_i64())
                .unwrap_or(0)
                    != 0;
                uncertain_scope = deferred;
            } else if stage == "all" {
                uncertain_scope = after["incomplete"].as_i64().unwrap_or(0) & 1 != 0;
            } else if stage == "folders" {
                uncertain_scope = after["incomplete"].as_i64().unwrap_or(0) & 2 != 0;
            }
        }
        let no_skipped = input
            .get("skipped")
            .and_then(Value::as_array)
            .map(|a| a.is_empty())
            .unwrap_or(true);
        if end
            && after["status"].as_str() == Some("completed")
            && !input
                .get("incomplete")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            && no_skipped
            && !uncertain_scope
        {
            let favorites = kind_label == "收藏同步";
            let label = if favorites {
                if input.get("mode").and_then(Value::as_str) == Some("update") {
                    "收藏更新"
                } else {
                    "收藏同步"
                }
            } else {
                "喜欢采集"
            };
            let added = after.get("added").and_then(Value::as_i64).unwrap_or(0);
            let _ = runtime_events::append_event(
                self,
                account_id,
                &json!({
                    "kind": "task",
                    "code": "END_CONFIRMED",
                    "operation": if favorites { "favorites" } else { "likes" },
                    "message": format!("{label}已确认触底，本轮新增 {added} 条。"),
                }),
            );
            return Ok(());
        }
        let error_code = after["errorCode"].as_str().unwrap_or("");
        if !error_code.is_empty()
            && (after["id"] != before["id"]
                || after["status"] != before["status"]
                || after["errorCode"] != before["errorCode"])
        {
            let source_is_favorites =
                after.get("source").and_then(Value::as_str) == Some("favorites");
            let prefix = if source_is_favorites {
                "取消收藏"
            } else if kind_label == "收藏同步"
                && input.get("mode").and_then(Value::as_str) == Some("update")
            {
                "收藏更新"
            } else {
                kind_label
            };
            let tail = if after["status"].as_str() == Some("partial") {
                "部分完成"
            } else {
                "异常中断"
            };
            let reason_part = match after["reason"].as_str() {
                Some(reason) if !reason.is_empty() => format!("：{reason}"),
                _ => String::new(),
            };
            let message: String = format!("{prefix}{tail}{reason_part}")
                .chars()
                .take(600)
                .collect();
            let operation = match kind_label {
                "喜欢采集" => "likes",
                "收藏同步" => match before.get("stage").and_then(Value::as_str) {
                    Some("folder") => "folderItems",
                    Some("folders") => "folders",
                    _ => "favorites",
                },
                _ => {
                    if source_is_favorites {
                        "favoriteRemove"
                    } else {
                        "unlike"
                    }
                }
            };
            let _ = runtime_events::append_event(
                self,
                account_id,
                &json!({
                    "kind": "task",
                    "message": message,
                    "code": error_code,
                    "operation": operation,
                }),
            );
        }
        Ok(())
    }

    fn dispatch(&mut self, method: &str, input: Value) -> Result<Value, AppError> {
        match method {
            "appPreferences" => self.app_preferences(&input),
            "windowState" => self.window_state(&input),
            "checkDatabase" => self.check_database(),
            "setting" => self.setting(&input),
            "accounts" => Ok(Value::Array(query_rows(
                &self.conn,
                "SELECT * FROM accounts ORDER BY createdAt, id",
                [],
            )?)),
            "createAccount" => self.create_account(&input),
            "bindAccount" => self.bind_account(&input),
            "renameAccount" => self.rename_account(&input),
            "clearAccountAuth" => self.clear_account_auth(&input),
            "backup" => {
                let reason = s(&input, "reason")?;
                let file_name = self.backup(reason).map_err(|_| AppError::storage_error())?;
                Ok(json!({ "fileName": file_name }))
            }
            "checkpoint" => {
                let row = query_opt(
                    &self.conn,
                    "SELECT cursor,hasMore FROM checkpoints WHERE accountId=?",
                    [s(&input, "accountId")?],
                )?;
                Ok(match row {
                    Some(v) => {
                        json!({ "cursor": v["cursor"], "hasMore": v["hasMore"].as_i64().unwrap_or(0) != 0 })
                    }
                    None => Value::Null,
                })
            }
            "savePage" => self.tx(|s| s.save_page(&input)),
            "collection" => Ok(self
                .collection_task(s(&input, "accountId")?)?
                .unwrap_or(Value::Null)),
            "collectionEstimate" => self.collection_estimate(&input),
            "updateWork" => self.update_work(&input),
            "setWorkAvailability" => self.set_work_availability(&input),
            "clearUnavailableCovers" => {
                self.conn
                    .execute(
                        "UPDATE works SET unavailableCoverCached=0 WHERE unavailableAt IS NOT NULL AND unavailableCoverCached<>0",
                        [],
                    )
                    .map_err(sql_err)?;
                Ok(Value::Null)
            }
            "workCover" => {
                let row = query_opt(
                    &self.conn,
                    "SELECT coverUrl FROM works WHERE id=?",
                    [s(&input, "workId")?],
                )?;
                Ok(match row {
                    Some(v) => v["coverUrl"].clone(),
                    None => Value::Null,
                })
            }
            "worksByIds" => self.works_by_ids(&input),
            "unfillableLikes" => self.unfillable_likes(&input),
            "missingCoverWorks" => self.missing_cover_works(&input).map(live_array),
            "expiringCoverWorks" => self.expiring_cover_works(&input).map(live_array),
            "missingDurationWorks" => self.missing_duration_works(&input).map(live_array),
            "missingAuthorIdWorks" => self.missing_author_id_works(&input).map(live_array),
            "missingAuthorIdStats" => self.missing_author_id_stats(&input),
            "unavailableWorks" => self.unavailable_works(&input).map(live_array),
            "unavailableRefreshStats" => self.unavailable_refresh_stats(&input),
            "likedOrderTailVisible" => self.liked_order_tail_visible(&input).map(live_array),
            "tailCheckStats" => self.tail_check_stats(&input),
            "coverRefreshMarkCompleted" => self.cover_refresh_mark_completed(&input),
            "coverRefreshFallbackSave" => self.cover_refresh_fallback_save(&input),
            "invalidateCoverUrl" => self.invalidate_cover_url(&input),
            "localWorkDuration" => self.local_work_duration(&input),
            "localWorkMedia" => self.local_work_media(&input),
            "aiAssignmentSave" => self.ai_assignment_save(&input),
            "aiAssignmentClear" => self.ai_assignment_clear(&input),
            "aiAssignmentPending" => self.ai_assignment_pending(&input),
            "aiAssignmentComplete" => self.ai_assignment_complete(&input),
            "aiAssignmentStats" => self.ai_assignment_stats(&input),
            "unclassifiedWorkIds" => self.unclassified_work_ids(&input),
            "query" => query::query(self, &input),
            "libraryOverview" => query::library_overview(self, &input),
            "matchingIds" => query::matching_ids(self, &input),
            "deleteLocal" => self.delete_local(&input),
            "sqliteVersion" => {
                let v: String = self
                    .conn
                    .query_row("SELECT sqlite_version()", [], |r| r.get(0))
                    .map_err(sql_err)?;
                Ok(Value::String(v))
            }
            "close" => {
                // Connection closes when Storage is dropped; TS closes explicitly.
                Ok(Value::Null)
            }
            // Favorites (read surface).
            "favoriteFolders" => favorites::folders(
                self,
                s(&input, "accountId")?,
                bool_of(&input, "includeContainers"),
            ),
            "favoriteHiddenFolderIds" => {
                favorites::hidden_folder_ids(self, s(&input, "accountId")?)
            }
            "favoriteDrawers" => favorites::drawers(self, s(&input, "accountId")?),
            "favoriteFolderWorkIds" => favorites::folder_work_ids(self, &input),
            "favoriteFolderUnsyncedWorkIds" => favorites::folder_unsynced_work_ids(self, &input),
            "favoriteFolderMemberships" => favorites::folder_memberships(self, &input),
            "favoriteFolderWorks" => favorites::folder_works(self, &input),
            "favoriteDrawerSource" => favorites::drawer_source(self, &input),
            "favoriteStatus" => {
                self.account_row(s(&input, "accountId")?)?;
                favorites::status(self, s(&input, "accountId")?, s(&input, "workId")?)
            }
            "favoriteWriteGuard" => tables::favorite_write_guard(self, &input),
            // Checkpoints.
            "durationRefreshCheckpoint" => {
                tables::get_checkpoint(self, &input, tables::CheckpointKind::Duration)
            }
            "saveDurationRefreshCheckpoint" => {
                tables::save_checkpoint(self, &input, tables::CheckpointKind::Duration)
            }
            "deleteDurationRefreshCheckpoint" => {
                tables::delete_checkpoint(self, &input, tables::CheckpointKind::Duration)
            }
            "authorIdRefreshCheckpoint" => {
                tables::get_checkpoint(self, &input, tables::CheckpointKind::AuthorId)
            }
            "saveAuthorIdRefreshCheckpoint" => {
                tables::save_checkpoint(self, &input, tables::CheckpointKind::AuthorId)
            }
            "deleteAuthorIdRefreshCheckpoint" => {
                tables::delete_checkpoint(self, &input, tables::CheckpointKind::AuthorId)
            }
            "unavailableRefreshCheckpoint" => {
                tables::get_checkpoint(self, &input, tables::CheckpointKind::Unavailable)
            }
            "saveUnavailableRefreshCheckpoint" => {
                tables::save_checkpoint(self, &input, tables::CheckpointKind::Unavailable)
            }
            "deleteUnavailableRefreshCheckpoint" => {
                tables::delete_checkpoint(self, &input, tables::CheckpointKind::Unavailable)
            }
            "tailCheckCheckpoint" => {
                tables::get_checkpoint(self, &input, tables::CheckpointKind::Tail)
            }
            "saveTailCheckCheckpoint" => {
                tables::save_checkpoint(self, &input, tables::CheckpointKind::Tail)
            }
            "deleteTailCheckCheckpoint" => {
                tables::delete_checkpoint(self, &input, tables::CheckpointKind::Tail)
            }
            "coverRefreshCheckpoint" => {
                tables::get_checkpoint(self, &input, tables::CheckpointKind::Cover)
            }
            "saveCoverRefreshCheckpoint" => {
                tables::save_checkpoint(self, &input, tables::CheckpointKind::Cover)
            }
            "deleteCoverRefreshCheckpoint" => {
                tables::delete_checkpoint(self, &input, tables::CheckpointKind::Cover)
            }
            "markTailCheckConfirmed" => {
                self.account_row(s(&input, "accountId")?)?;
                self.conn
                    .execute(
                        "INSERT OR IGNORE INTO liked_order_tail_confirmed(accountId,workId,confirmedAt) VALUES(?,?,?)",
                        rusqlite::params![s(&input, "accountId")?, s(&input, "workId")?, now_ms()],
                    )
                    .map_err(sql_err)?;
                Ok(Value::Null)
            }
            "clearTailCheckConfirmed" => {
                self.account_row(s(&input, "accountId")?)?;
                self.conn
                    .execute(
                        "DELETE FROM liked_order_tail_confirmed WHERE accountId=?",
                        [s(&input, "accountId")?],
                    )
                    .map_err(sql_err)?;
                Ok(Value::Null)
            }
            // Playback (read + write + preferences).
            "queueState"
            | "queueCreate"
            | "queueMode"
            | "queueResume"
            | "queueMove"
            | "queueProgress"
            | "queueEnd"
            | "queueReplay"
            | "queueDismiss"
            | "queueItems"
            | "playbackPreferences" => playback::call(self, method, &input),
            // Unlike tasks (read + write).
            "unlikeTask" | "unlikeHistory" | "unlikeItems" | "unlikeCreate" | "unlikeUpdate"
            | "unlikeNext" | "unlikeReserve" | "unlikeFinish" | "unlikeSkip"
            | "unlikeDropUnsynced" | "unlikeResolve" => unlike::call(self, method, &input),
            // Collection task.
            "startCollection" | "updateCollection" | "saveCollectionPage" => {
                collection::call(self, method, &input)
            }
            // Favorites task state machine.
            "favoritesTask" | "favoritesStart" | "favoritesDefer" | "favoritesUpdate"
            | "favoritesSave" => favorites_task::call(self, method, &input),
            // Favorites write surface.
            "favoriteLocalFolderCreate"
            | "favoriteLocalFolderEdit"
            | "favoriteLocalFolderDelete"
            | "favoriteCloudFolderEdit"
            | "favoriteCloudFolderDelete"
            | "favoriteFoldersReconcile"
            | "favoriteDrawerCreate"
            | "favoriteDrawerImport"
            | "favoriteDrawerDelete"
            | "favoriteDrawerRename"
            | "favoriteDrawerAddFolders"
            | "favoriteDrawerRemoveFolders"
            | "localFolderRegister"
            | "localFolderAddWorks"
            | "localFolderSource"
            | "localFolderSync"
            | "localWorkCover"
            | "favoriteLocalFolderImport"
            | "favoriteLocalMediaRemoveWorks"
            | "favoriteQueueWrite"
            | "favoriteWritePending"
            | "favoriteWritebackPending"
            | "favoriteStageLocalFolders"
            | "favoriteWriteOps"
            | "favoriteWriteComplete"
            | "favoriteFolderSetRemoteCount"
            | "favoriteLinkFolder"
            | "favoriteRememberFolder"
            | "favoriteConfirm"
            | "favoriteForgetFolderWork" => favorites_write::call(self, method, &input),
            // Snapshot / runtime events / account removal.
            "snapshot" => self.snapshot(),
            "runtimeEvents" => runtime_events::runtime_events(self, &input),
            "appendRuntimeEvent" => runtime_events::append_runtime_event(self, &input),
            "removeAccount" => purge::remove_account(self, &input),
            other => Err(AppError::new(
                "NOT_IMPLEMENTED",
                format!("storage method not ported yet: {other}"),
            )),
        }
    }

    /// One round trip for the whole first-screen payload (`snapshot`).
    fn snapshot(&self) -> Result<Value, AppError> {
        let accounts = query_rows(
            &self.conn,
            "SELECT * FROM accounts ORDER BY createdAt, id",
            [],
        )?;
        let active = self.setting(&json!({ "key": "activeAccount" }))?;
        let theme = self.setting(&json!({ "key": "theme" }))?;
        let active_account_id: Option<String> = match active.as_str() {
            Some(active_id) if accounts.iter().any(|a| a["id"].as_str() == Some(active_id)) => {
                Some(active_id.to_string())
            }
            _ => accounts
                .first()
                .and_then(|a| a["id"].as_str().map(String::from)),
        };
        let id_input = active_account_id
            .as_ref()
            .map(|id| json!({ "accountId": id }));
        let favorite_write_pending = match &active_account_id {
            Some(id) => favorites_write::write_pending(self, id)?,
            None => 0,
        };
        let checkpoint =
            |kind: tables::CheckpointKind, id_input: &Option<Value>| -> Result<Value, AppError> {
                match id_input {
                    Some(input) => tables::get_checkpoint(self, input, kind),
                    None => Ok(Value::Null),
                }
            };
        let cover_cp = checkpoint(tables::CheckpointKind::Cover, &id_input)?;
        let duration_cp = checkpoint(tables::CheckpointKind::Duration, &id_input)?;
        let author_cp = checkpoint(tables::CheckpointKind::AuthorId, &id_input)?;
        let unavailable_cp = checkpoint(tables::CheckpointKind::Unavailable, &id_input)?;
        let tail_cp = checkpoint(tables::CheckpointKind::Tail, &id_input)?;
        let author_stats = match &id_input {
            Some(input) => self.missing_author_id_stats(input)?,
            None => Value::Null,
        };
        let unavailable_stats = match &id_input {
            Some(input) => self.unavailable_refresh_stats(input)?,
            None => Value::Null,
        };
        let tail_stats = match &id_input {
            Some(input) => self.tail_check_stats(input)?,
            None => Value::Null,
        };
        let ai_stats = match &id_input {
            Some(input) => self.ai_assignment_stats(input)?,
            None => json!({ "likes": 0, "favorites": 0 }),
        };
        let collection = match &active_account_id {
            Some(id) => self.collection_task(id)?.unwrap_or(Value::Null),
            None => Value::Null,
        };
        let unlike_task = match &id_input {
            Some(input) => unlike::unlike_task(self, input)?,
            None => Value::Null,
        };
        let favorites_task_value = match &active_account_id {
            Some(id) => favorites_task::task(self, id, "sync")?.unwrap_or(Value::Null),
            None => Value::Null,
        };
        let favorites_update = match &active_account_id {
            Some(id) => favorites_task::task(self, id, "update")?.unwrap_or(Value::Null),
            None => Value::Null,
        };
        let queue_state = match &id_input {
            Some(input) => playback::queue_state(self, input)?,
            None => Value::Null,
        };
        let playback_preferences = playback::playback_preferences(self, &json!({}))?;
        let app_preferences = self.app_preferences(&json!({}))?;
        Ok(json!({
            "accounts": Value::Array(accounts),
            "active": active,
            "theme": theme,
            "activeAccountId": active_account_id,
            "favoriteWritePending": favorite_write_pending,
            "coverRefreshCheckpoint": cover_cp,
            "durationRefreshCheckpoint": duration_cp,
            "authorIdRefreshCheckpoint": author_cp,
            "authorIdRefreshStats": author_stats,
            "unavailableRefreshCheckpoint": unavailable_cp,
            "unavailableRefreshStats": unavailable_stats,
            "tailCheckCheckpoint": tail_cp,
            "tailCheckStats": tail_stats,
            "aiAssignmentStats": ai_stats,
            "collection": collection,
            "unlikeTask": unlike_task,
            "favoritesTask": favorites_task_value,
            "favoritesUpdate": favorites_update,
            "queueState": queue_state,
            "playbackPreferences": playback_preferences,
            "appPreferences": app_preferences,
        }))
    }

    /// Run `action` inside `BEGIN IMMEDIATE ... COMMIT` with rollback on error.
    pub fn tx<T>(
        &mut self,
        action: impl FnOnce(&mut Storage) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        self.conn
            .execute_batch("BEGIN IMMEDIATE")
            .map_err(sql_err)?;
        match action(self) {
            Ok(v) => {
                self.conn.execute_batch("COMMIT").map_err(sql_err)?;
                Ok(v)
            }
            Err(e) => {
                let _ = self.conn.execute_batch("ROLLBACK");
                Err(e)
            }
        }
    }

    // ---- simple methods ----------------------------------------------------

    fn window_state(&self, input: &Value) -> Result<Value, AppError> {
        if let Some(state) = input.get("state").filter(|v| !v.is_null()) {
            self.conn
                .execute(
                    "INSERT INTO settings VALUES('window',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [state.to_string()],
                )
                .map_err(sql_err)?;
            return Ok(state.clone());
        }
        let value: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key='window'", [], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)?;
        Ok(value
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .unwrap_or(Value::Null))
    }

    fn check_database(&self) -> Result<Value, AppError> {
        let integrity = query_rows(&self.conn, "PRAGMA quick_check", [])?;
        let issues_integrity = integrity
            .iter()
            .filter(|row| row.get("quick_check").and_then(Value::as_str) != Some("ok"))
            .count();
        let references = query_rows(&self.conn, "PRAGMA foreign_key_check", [])?;
        let issues = (issues_integrity + references.len()) as i64;
        Ok(json!({ "ok": issues == 0, "issues": issues, "checkedAt": now_ms() }))
    }

    fn setting(&self, input: &Value) -> Result<Value, AppError> {
        let key = s(input, "key")?;
        if let Some(value) = input.get("value").filter(|v| !v.is_null()) {
            let text = value.as_str().ok_or_else(AppError::invalid_input)?;
            self.conn
                .execute(
                    "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    [key, text],
                )
                .map_err(sql_err)?;
        }
        let value: Option<String> = self
            .conn
            .query_row("SELECT value FROM settings WHERE key=?", [key], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)?;
        Ok(value.map(Value::String).unwrap_or(Value::Null))
    }

    fn create_account(&self, input: &Value) -> Result<Value, AppError> {
        let id = s(input, "id")?;
        let name = s(input, "name")?;
        self.conn
            .execute(
                "INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?)",
                rusqlite::params![id, name, now_ms()],
            )
            .map_err(sql_err)?;
        self.account_row(id)
    }

    fn bind_account(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        let remote_id = s(input, "remoteId")?;
        let nickname = s(input, "nickname")?;
        let avatar_url = input.get("avatarUrl").and_then(Value::as_str);
        let old = self.account_row(account_id)?;
        if let Some(old_remote) = old["remoteId"].as_str() {
            if !old_remote.is_empty() && old_remote != remote_id {
                return Err(AppError::new(
                    "IDENTITY_MISMATCH",
                    "窗口登录的身份与这个账号不一致，请重新登录或添加正确的账号。",
                ));
            }
        }
        let other: Option<String> = self
            .conn
            .query_row(
                "SELECT id FROM accounts WHERE remoteId=? AND id<>?",
                rusqlite::params![remote_id, account_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if other.is_some() {
            return Err(AppError::new(
                "DUPLICATE_ACCOUNT",
                "这个抖音身份已经绑定其他本地账号，请切换到已有账号。",
            ));
        }
        self.conn
            .execute(
                "UPDATE accounts SET remoteId=?,nickname=?,avatarUrl=?,lastVerifiedAt=? WHERE id=?",
                rusqlite::params![remote_id, nickname, avatar_url, now_ms(), account_id],
            )
            .map_err(sql_err)?;
        self.account_row(account_id)
    }

    fn rename_account(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        self.conn
            .execute(
                "UPDATE accounts SET name=? WHERE id=?",
                rusqlite::params![s(input, "name")?, account_id],
            )
            .map_err(sql_err)?;
        self.account_row(account_id)
    }

    fn clear_account_auth(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        self.conn
            .execute(
                "UPDATE accounts SET lastVerifiedAt=NULL WHERE id=?",
                [account_id],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    }

    pub(crate) fn collection_task(&self, account_id: &str) -> Result<Option<Value>, AppError> {
        let mut row = match query_opt(
            &self.conn,
            "SELECT * FROM collection_tasks WHERE accountId=?",
            [account_id],
        )? {
            Some(v) => v,
            None => return Ok(None),
        };
        let origin: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [format!("collectionOrigin:{account_id}")],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        let origin_value = match origin.as_deref() {
            Some("like-order") => json!("like-order"),
            Some("rescan") => json!("rescan"),
            _ => Value::Null,
        };
        let tail: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [format!("collectionTail:{account_id}")],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        let tail_value = tail
            .filter(|v| is_numeric_work_id(v))
            .map(Value::String)
            .unwrap_or(Value::Null);
        if let Value::Object(map) = &mut row {
            map.insert("origin".into(), origin_value);
            map.insert("tailCursor".into(), tail_value);
        }
        Ok(Some(row))
    }

    fn collection_estimate(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let likes = query_int(
            &self.conn,
            "SELECT count(*) FROM account_items WHERE accountId=?",
            [account_id],
        )?;
        let value: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [format!("collectionFullPages:{account_id}")],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        let last = value
            .filter(|v| !v.is_empty() && v.len() <= 6 && v.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|v| v.parse::<i64>().ok())
            .map(Value::from)
            .unwrap_or(Value::Null);
        Ok(json!({ "likes": likes, "lastFullPages": last }))
    }

    fn update_work(&self, input: &Value) -> Result<Value, AppError> {
        let work = input.get("work").ok_or_else(AppError::invalid_input)?;
        let media_type = s(work, "mediaType")?;
        let duration = opt_i64(work, "durationMs").unwrap_or(0);
        self.conn
            .execute(
                "UPDATE works SET title=?,author=?,publishedAt=?,coverUrl=CASE WHEN coverUrl IS NULL OR trim(coverUrl)='' THEN ? ELSE coverUrl END,mediaType=CASE WHEN ?='text' OR mediaType='text' THEN 'text' ELSE ? END,isLive=?,authorId=coalesce(?,authorId),authorUrl=coalesce(?,authorUrl),durationMs=CASE WHEN ?>0 THEN ? ELSE durationMs END,awemeType=coalesce(?,awemeType),diggCount=coalesce(?,diggCount) WHERE id=?",
                rusqlite::params![
                    s(work, "title")?,
                    s(work, "author")?,
                    i64_of(work, "publishedAt")?,
                    work.get("coverUrl").and_then(Value::as_str),
                    media_type,
                    media_type,
                    if bool_of(work, "isLive") { 1 } else { 0 },
                    opt_s(work, "authorId"),
                    opt_s(work, "authorUrl"),
                    duration,
                    duration,
                    opt_i64(work, "awemeType"),
                    opt_i64(work, "diggCount"),
                    s(work, "id")?,
                ],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    }

    fn set_work_availability(&self, input: &Value) -> Result<Value, AppError> {
        let work_id = s(input, "workId")?;
        let row = query_opt(
            &self.conn,
            "SELECT unavailableAt,unavailableCoverCached FROM works WHERE id=?",
            [work_id],
        )?;
        let Some(row) = row else {
            return Ok(Value::Bool(false));
        };
        let unavailable = bool_of(input, "unavailable");
        let cover_cached = bool_of(input, "coverCached");
        if unavailable {
            if !row["unavailableAt"].is_null() {
                if (row["unavailableCoverCached"].as_i64().unwrap_or(0) != 0) == cover_cached {
                    return Ok(Value::Bool(false));
                }
                self.conn
                    .execute(
                        "UPDATE works SET unavailableCoverCached=? WHERE id=?",
                        rusqlite::params![if cover_cached { 1 } else { 0 }, work_id],
                    )
                    .map_err(sql_err)?;
                return Ok(Value::Bool(true));
            }
            self.conn
                .execute(
                    "UPDATE works SET unavailableAt=?,unavailableCoverCached=? WHERE id=?",
                    rusqlite::params![
                        i64_of(input, "at")?,
                        if cover_cached { 1 } else { 0 },
                        work_id
                    ],
                )
                .map_err(sql_err)?;
            return Ok(Value::Bool(true));
        }
        if row["unavailableAt"].is_null() {
            return Ok(Value::Bool(false));
        }
        self.conn
            .execute(
                "UPDATE works SET unavailableAt=NULL,unavailableCoverCached=0 WHERE id=?",
                [work_id],
            )
            .map_err(sql_err)?;
        Ok(Value::Bool(true))
    }

    fn works_by_ids(&self, input: &Value) -> Result<Value, AppError> {
        let ids = input
            .get("workIds")
            .and_then(Value::as_array)
            .ok_or_else(AppError::invalid_input)?;
        if ids.is_empty() {
            return Ok(json!([]));
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let sql = format!(
            "SELECT id,title,author,authorId,authorUrl,publishedAt,coverUrl,mediaType,isLive,durationMs,awemeType,diggCount FROM works WHERE id IN ({placeholders})"
        );
        let params: Vec<String> = ids
            .iter()
            .map(|v| v.as_str().unwrap_or("").to_string())
            .collect();
        Ok(Value::Array(query_rows(
            &self.conn,
            &sql,
            rusqlite::params_from_iter(params),
        )?))
    }

    fn unfillable_likes(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let n = query_int(
            &self.conn,
            "SELECT count(*) AS n FROM account_items a JOIN liked_order_unfillable u ON u.accountId=a.accountId AND u.workId=a.workId WHERE a.accountId=? AND NOT EXISTS(SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId)",
            [account_id],
        )?;
        Ok(json!(n))
    }

    fn delete_local(&mut self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?.to_string();
        self.account_row(&account_id)?;
        let mut ids: Vec<String> = input
            .get("workIds")
            .and_then(Value::as_array)
            .ok_or_else(AppError::invalid_input)?
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
        let mut seen = std::collections::HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        if ids.len() >= 20 {
            self.backup("before-local-delete")
                .map_err(|_| AppError::storage_error())?;
        }
        self.tx(|st| {
            let mut removed = 0i64;
            for id in &ids {
                removed += st
                    .conn
                    .execute(
                        "DELETE FROM account_items WHERE accountId=? AND workId=?",
                        rusqlite::params![&account_id, id],
                    )
                    .map_err(sql_err)? as i64;
                st.conn
                    .execute(
                        "DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM playback_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM saved_items WHERE workId=?)",
                        rusqlite::params![id, id, id, id],
                    )
                    .map_err(sql_err)?;
            }
            Ok(json!({ "removed": removed }))
        })
    }

    // ---- maintenance backfill queries -------------------------------------

    const MISSING_AUTHOR_ID_SQL: &'static str =
        "(w.authorId IS NULL OR trim(w.authorId)='' OR length(w.authorId) NOT BETWEEN 8 AND 200 OR w.authorId GLOB '*[^A-Za-z0-9_-]*')";
    const MISSING_DETAIL_SQL: &'static str = "(w.id NOT LIKE 'local-%' AND ((w.authorId IS NULL OR trim(w.authorId)='' OR length(w.authorId) NOT BETWEEN 8 AND 200 OR w.authorId GLOB '*[^A-Za-z0-9_-]*') OR w.coverUrl IS NULL OR trim(w.coverUrl)='' OR (w.mediaType='video' AND w.durationMs<=0) OR w.diggCount IS NULL))";

    fn missing_cover_works(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let refresh_before = now_ms() / 1000 + 30 * 24 * 60 * 60;
        Ok(Value::Array(query_rows(
            &self.conn,
            "SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType
            FROM works w
            WHERE w.id NOT LIKE 'local-%' AND (
                (
                  (w.coverUrl IS NULL OR trim(w.coverUrl)='' OR w.isLive=1)
                  AND NOT EXISTS(SELECT 1 FROM cover_refresh_completed c WHERE c.accountId=? AND c.workId=w.id)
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
            LIMIT ? OFFSET ?",
            rusqlite::params![account_id, refresh_before, account_id, account_id, i64_of(input, "limit")?, i64_of(input, "offset")?],
        )?))
    }

    fn expiring_cover_works(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let now = now_ms() / 1000;
        let before = now + 30 * 24 * 60 * 60;
        Ok(Value::Array(query_rows(
            &self.conn,
            "SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType
            FROM works w
            WHERE w.id NOT LIKE 'local-%' AND w.coverUrl IS NOT NULL AND trim(w.coverUrl)<>''
              AND instr(w.coverUrl,'x-expires=')>0
              AND CAST(substr(w.coverUrl, instr(w.coverUrl,'x-expires=')+10, 10) AS INTEGER) BETWEEN ? AND ?
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC
            LIMIT ? OFFSET ?",
            rusqlite::params![now, before, account_id, account_id, i64_of(input, "limit")?, i64_of(input, "offset")?],
        )?))
    }

    fn missing_duration_works(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        Ok(Value::Array(query_rows(
            &self.conn,
            "SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType
            FROM works w
            WHERE w.mediaType='video' AND w.durationMs<=0
              AND w.id NOT LIKE 'local-%'
              AND w.unavailableAt IS NULL
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC
            LIMIT ? OFFSET ?",
            rusqlite::params![account_id, account_id, i64_of(input, "limit")?, i64_of(input, "offset")?],
        )?))
    }

    fn missing_author_id_works(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let sql = format!(
            "SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType,w.diggCount
            FROM works w
            WHERE {} AND w.unavailableAt IS NULL
              AND (
                EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id)
              )
            ORDER BY w.publishedAt DESC,w.id DESC LIMIT ? OFFSET ?",
            Self::MISSING_DETAIL_SQL
        );
        Ok(Value::Array(query_rows(
            &self.conn,
            &sql,
            rusqlite::params![
                account_id,
                account_id,
                i64_of(input, "limit")?,
                i64_of(input, "offset")?
            ],
        )?))
    }

    fn missing_author_id_stats(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let sql = format!(
            "SELECT count(*) AS total,
                sum(CASE WHEN {} THEN 1 ELSE 0 END) AS authorId,
                sum(CASE WHEN w.coverUrl IS NULL OR trim(w.coverUrl)='' THEN 1 ELSE 0 END) AS cover,
                sum(CASE WHEN w.mediaType='video' AND w.durationMs<=0 THEN 1 ELSE 0 END) AS duration,
                sum(CASE WHEN w.diggCount IS NULL THEN 1 ELSE 0 END) AS diggCount
              FROM works w
              WHERE {} AND w.unavailableAt IS NULL
                AND (EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                  OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id))",
            Self::MISSING_AUTHOR_ID_SQL, Self::MISSING_DETAIL_SQL
        );
        let row = query_opt(&self.conn, &sql, rusqlite::params![account_id, account_id])?
            .unwrap_or_else(|| json!({}));
        Ok(json!({
            "total": row["total"].as_i64().unwrap_or(0),
            "authorId": row["authorId"].as_i64().unwrap_or(0),
            "cover": row["cover"].as_i64().unwrap_or(0),
            "duration": row["duration"].as_i64().unwrap_or(0),
            "diggCount": row["diggCount"].as_i64().unwrap_or(0),
        }))
    }

    fn unavailable_works(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        Ok(Value::Array(query_rows(
            &self.conn,
            "SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType,w.diggCount
            FROM works w
            WHERE w.unavailableAt IS NOT NULL
              AND (EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id)
                OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id))
            ORDER BY w.unavailableAt DESC,w.id DESC LIMIT ? OFFSET ?",
            rusqlite::params![account_id, account_id, i64_of(input, "limit")?, i64_of(input, "offset")?],
        )?))
    }

    fn unavailable_refresh_stats(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let total = query_int(
            &self.conn,
            "SELECT count(*) AS total FROM works w WHERE w.unavailableAt IS NOT NULL AND (EXISTS(SELECT 1 FROM account_items a WHERE a.accountId=? AND a.workId=w.id) OR EXISTS(SELECT 1 FROM saved_items s WHERE s.accountId=? AND s.workId=w.id))",
            rusqlite::params![account_id, account_id],
        )?;
        Ok(json!({ "total": total }))
    }

    fn liked_order_tail_visible(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        Ok(Value::Array(query_rows(
            &self.conn,
            "SELECT w.id,w.title,w.author,w.authorId,w.authorUrl,w.publishedAt,w.coverUrl,w.mediaType,w.isLive,w.durationMs,w.awemeType,w.diggCount
            FROM account_items a JOIN works w ON w.id=a.workId
            WHERE a.accountId=? AND w.unavailableAt IS NULL
              AND (NOT EXISTS(SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId)
                OR EXISTS(SELECT 1 FROM liked_order_tail_extra e WHERE e.accountId=a.accountId AND e.workId=a.workId))
              AND NOT EXISTS(SELECT 1 FROM liked_order_tail_confirmed c WHERE c.accountId=a.accountId AND c.workId=a.workId)
            ORDER BY w.id DESC LIMIT ? OFFSET ?",
            rusqlite::params![account_id, i64_of(input, "limit")?, i64_of(input, "offset")?],
        )?))
    }

    fn tail_check_stats(&self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        self.account_row(account_id)?;
        let total = query_int(
            &self.conn,
            "SELECT count(*) AS total FROM account_items a JOIN works w ON w.id=a.workId
            WHERE a.accountId=? AND w.unavailableAt IS NULL
              AND (NOT EXISTS(SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId)
                OR EXISTS(SELECT 1 FROM liked_order_tail_extra e WHERE e.accountId=a.accountId AND e.workId=a.workId))
              AND NOT EXISTS(SELECT 1 FROM liked_order_tail_confirmed c WHERE c.accountId=a.accountId AND c.workId=a.workId)",
            [account_id],
        )?;
        Ok(json!({ "total": total }))
    }

    fn cover_refresh_mark_completed(&mut self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?.to_string();
        self.account_row(&account_id)?;
        let ids: Vec<String> = input
            .get("workIds")
            .and_then(Value::as_array)
            .ok_or_else(AppError::invalid_input)?
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect();
        self.tx(|st| {
            let at = now_ms();
            for work_id in &ids {
                st.conn
                    .execute(
                        "INSERT OR IGNORE INTO cover_refresh_completed(accountId,workId,updatedAt) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM works WHERE id=?)",
                        rusqlite::params![&account_id, work_id, at, work_id],
                    )
                    .map_err(sql_err)?;
            }
            Ok(Value::Null)
        })
    }

    fn cover_refresh_fallback_save(&mut self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?.to_string();
        let work = input
            .get("work")
            .ok_or_else(AppError::invalid_input)?
            .clone();
        self.tx(|st| {
            st.account_row(&account_id)?;
            let work_id = s(&work, "id")?;
            st.conn
                .execute(
                    "UPDATE works SET coverUrl=? WHERE id=?",
                    rusqlite::params![work.get("coverUrl").and_then(Value::as_str), work_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO cover_refresh_completed(accountId,workId,updatedAt) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM works WHERE id=?)",
                    rusqlite::params![&account_id, work_id, now_ms(), work_id],
                )
                .map_err(sql_err)?;
            Ok(Value::Null)
        })
    }

    fn invalidate_cover_url(&mut self, input: &Value) -> Result<Value, AppError> {
        let url = s(input, "url")?.to_string();
        self.tx(|st| {
            st.conn
                .execute(
                    "DELETE FROM cover_refresh_completed WHERE workId IN (SELECT id FROM works WHERE coverUrl=?)",
                    [&url],
                )
                .map_err(sql_err)?;
            st.conn
                .execute("UPDATE works SET coverUrl=NULL WHERE coverUrl=?", [&url])
                .map_err(sql_err)?;
            Ok(Value::Null)
        })
    }

    fn local_work_duration(&self, input: &Value) -> Result<Value, AppError> {
        let work_id = s(input, "workId")?;
        if !work_id.starts_with("local-") {
            return Ok(Value::Null);
        }
        let raw = input
            .get("durationMs")
            .and_then(Value::as_f64)
            .ok_or_else(AppError::invalid_input)?;
        let duration = raw.round() as i64;
        if duration <= 0 || duration > 86_400_000 {
            return Ok(Value::Null);
        }
        self.conn
            .execute(
                "UPDATE works SET durationMs=? WHERE id=? AND mediaType='video'",
                rusqlite::params![duration, work_id],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    }

    fn local_work_media(&self, input: &Value) -> Result<Value, AppError> {
        let row = query_opt(
            &self.conn,
            "SELECT mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath FROM local_works WHERE workId=?",
            [s(input, "workId")?],
        )?;
        let Some(row) = row else {
            return Ok(Value::Null);
        };
        let parse_paths = |val: &Value| -> Vec<String> {
            serde_json::from_str::<Value>(val.as_str().unwrap_or(""))
                .ok()
                .and_then(|v| {
                    v.as_array().map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                })
                .unwrap_or_default()
        };
        let image_paths = parse_paths(&row["imagePaths"]);
        let mut video_paths = parse_paths(&row["videoPaths"]);
        let single_video = row["videoPath"].as_str().map(String::from);
        if video_paths.is_empty() {
            if let Some(v) = &single_video {
                video_paths = vec![v.clone()];
            }
        }
        let video_path = single_video.or_else(|| video_paths.first().cloned());
        Ok(json!({
            "kind": row["mediaKind"],
            "videoPath": video_path,
            "videoPaths": video_paths,
            "imagePaths": image_paths,
            "textPath": row["textPath"],
            "coverPath": row["coverPath"],
        }))
    }

    fn ai_assignment_save(&mut self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?.to_string();
        let source = s(input, "source")?.to_string();
        let items = input
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        self.tx(|st| {
            let at = now_ms();
            for item in &items {
                st.conn
                    .execute(
                        "INSERT INTO ai_assignments(accountId,source,workId,category,updatedAt) VALUES(?,?,?,?,?)
                        ON CONFLICT(accountId,source,workId,category) DO UPDATE SET updatedAt=excluded.updatedAt",
                        rusqlite::params![&account_id, &source, s(item, "workId")?, s(item, "category")?, at],
                    )
                    .map_err(sql_err)?;
            }
            Ok(Value::from(items.len() as i64))
        })
    }

    fn ai_assignment_clear(&self, input: &Value) -> Result<Value, AppError> {
        let n = self
            .conn
            .execute(
                "DELETE FROM ai_assignments WHERE accountId=? AND source=?",
                rusqlite::params![s(input, "accountId")?, s(input, "source")?],
            )
            .map_err(sql_err)?;
        Ok(Value::from(n as i64))
    }

    fn ai_assignment_pending(&self, input: &Value) -> Result<Value, AppError> {
        Ok(Value::Array(query_rows(
            &self.conn,
            "SELECT workId,category FROM ai_assignments WHERE accountId=? AND source=? ORDER BY category,workId",
            rusqlite::params![s(input, "accountId")?, s(input, "source")?],
        )?))
    }

    fn ai_assignment_complete(&self, input: &Value) -> Result<Value, AppError> {
        self.conn
            .execute(
                "DELETE FROM ai_assignments WHERE accountId=? AND source=? AND workId=? AND category=?",
                rusqlite::params![s(input, "accountId")?, s(input, "source")?, s(input, "workId")?, s(input, "category")?],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    }

    fn ai_assignment_stats(&self, input: &Value) -> Result<Value, AppError> {
        let rows = query_rows(
            &self.conn,
            "SELECT source,count(*) AS total FROM ai_assignments WHERE accountId=? GROUP BY source",
            [s(input, "accountId")?],
        )?;
        let mut likes = 0;
        let mut favorites = 0;
        for row in rows {
            let total = row["total"].as_i64().unwrap_or(0);
            match row["source"].as_str() {
                Some("likes") => likes = total,
                Some("favorites") => favorites = total,
                _ => {}
            }
        }
        Ok(json!({ "likes": likes, "favorites": favorites }))
    }

    fn unclassified_work_ids(&self, input: &Value) -> Result<Value, AppError> {
        let source = s(input, "source")?;
        if source != "likes" && source != "favorites" {
            return Err(AppError::new("INVALID_INPUT", "未知的作品来源。"));
        }
        let table = if source == "likes" {
            "account_items"
        } else {
            "saved_items"
        };
        let origin = if source == "favorites" {
            " AND i.origin='favorite'"
        } else {
            ""
        };
        let sql = format!(
            "SELECT i.workId FROM {table} i WHERE i.accountId=?{origin} AND NOT EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=i.accountId AND m.workId=i.workId)"
        );
        let rows = query_rows(&self.conn, &sql, [s(input, "accountId")?])?;
        Ok(Value::Array(
            rows.into_iter().map(|r| r["workId"].clone()).collect(),
        ))
    }

    // ---- savePage (likes list page ingestion) ------------------------------

    pub(crate) fn save_page(&mut self, input: &Value) -> Result<Value, AppError> {
        let account_id = s(input, "accountId")?;
        let remote_id = s(input, "remoteId")?;
        let account = self.account_row(account_id)?;
        if account["remoteId"].as_str() != Some(remote_id) {
            return Err(AppError::new(
                "IDENTITY_MISMATCH",
                "账号身份发生变化，本页未保存。",
            ));
        }
        let items = input
            .get("items")
            .and_then(Value::as_array)
            .ok_or_else(AppError::invalid_input)?
            .clone();
        let cursor = s(input, "cursor")?;
        let has_more = bool_of(input, "hasMore");
        let preserve = bool_of(input, "preserveCheckpoint");

        let mut previous: std::collections::HashMap<String, bool> =
            std::collections::HashMap::new();
        let mut added = 0i64;
        let mut added_ids: Vec<Value> = Vec::new();
        let now = now_ms();
        for item in &items {
            let id = s(item, "id")?;
            if !previous.contains_key(id) {
                let seen: Option<i64> = self
                    .conn
                    .query_row(
                        "SELECT platformSeen FROM account_items WHERE accountId=? AND workId=?",
                        rusqlite::params![account_id, id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(sql_err)?;
                previous.insert(id.to_string(), seen == Some(1));
            }
            let stored_cover: Option<String> = self
                .conn
                .query_row("SELECT coverUrl FROM works WHERE id=?", [id], |r| {
                    r.get::<_, Option<String>>(0)
                })
                .optional()
                .map_err(sql_err)?
                .flatten();
            let cover = kept_cover_url(
                stored_cover.as_deref(),
                item.get("coverUrl").and_then(Value::as_str),
                now,
            );
            self.conn
                .execute(
                    "INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId,authorUrl,durationMs,awemeType,diggCount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=coalesce(excluded.coverUrl,works.coverUrl),mediaType=CASE WHEN works.mediaType='text' THEN 'text' ELSE excluded.mediaType END,isLive=excluded.isLive,authorId=coalesce(excluded.authorId,works.authorId),authorUrl=coalesce(excluded.authorUrl,works.authorUrl),durationMs=CASE WHEN excluded.durationMs>0 THEN excluded.durationMs ELSE works.durationMs END,awemeType=coalesce(excluded.awemeType,works.awemeType),diggCount=coalesce(excluded.diggCount,works.diggCount)",
                    rusqlite::params![
                        id,
                        s(item, "title")?,
                        s(item, "author")?,
                        i64_of(item, "publishedAt")?,
                        cover,
                        s(item, "mediaType")?,
                        if bool_of(item, "isLive") { 1 } else { 0 },
                        opt_s(item, "authorId"),
                        opt_s(item, "authorUrl"),
                        opt_i64(item, "durationMs").unwrap_or(0),
                        opt_i64(item, "awemeType"),
                        opt_i64(item, "diggCount"),
                    ],
                )
                .map_err(sql_err)?;
            let inserted = self
                .conn
                .execute(
                    "INSERT OR IGNORE INTO account_items(accountId,workId,firstSeen,platformSeen) VALUES(?,?,?,1)",
                    rusqlite::params![account_id, id, now],
                )
                .map_err(sql_err)?;
            if inserted > 0 {
                added += 1;
                added_ids.push(Value::String(id.to_string()));
            }
            self.conn
                .execute(
                    "UPDATE account_items SET platformSeen=1 WHERE accountId=? AND workId=? AND platformSeen=0",
                    rusqlite::params![account_id, id],
                )
                .map_err(sql_err)?;
            self.conn
                .execute(
                    "UPDATE works SET unavailableAt=NULL,unavailableCoverCached=0 WHERE id=? AND unavailableAt IS NOT NULL",
                    [id],
                )
                .map_err(sql_err)?;
        }
        if !preserve {
            self.conn
                .execute(
                    "INSERT INTO checkpoints VALUES(?,?,?) ON CONFLICT(accountId) DO UPDATE SET cursor=excluded.cursor,hasMore=excluded.hasMore",
                    rusqlite::params![account_id, cursor, if has_more { 1 } else { 0 }],
                )
                .map_err(sql_err)?;
        }
        let previously = previous.values().filter(|v| **v).count() as i64;
        Ok(json!({
            "received": items.len() as i64,
            "added": added,
            "addedWorkIds": added_ids,
            "cursor": cursor,
            "hasMore": has_more,
            "previouslyCollected": previously,
        }))
    }
}

pub fn live_array(v: Value) -> Value {
    match v {
        Value::Array(items) => Value::Array(items.into_iter().map(with_live_bool).collect()),
        other => other,
    }
}

fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, rusqlite::Error> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

/// `resolveBackupDir`: custom path only counts when absolute.
pub fn resolve_backup_dir(value: &str, user_data: &Path) -> String {
    let trimmed = value.trim();
    let is_abs = trimmed.starts_with('/')
        || trimmed.starts_with("\\\\")
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && (trimmed.as_bytes()[2] == b'\\' || trimmed.as_bytes()[2] == b'/'));
    if !trimmed.is_empty() && is_abs {
        trimmed.to_string()
    } else {
        user_data.join("backups").to_string_lossy().into_owned()
    }
}
