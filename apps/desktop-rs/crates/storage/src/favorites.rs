//! Favorites store: schema/state initialization and the read surface
//! (`folders`, `drawers`, membership queries, status). Write operations are
//! tracked in the S2 handoff backlog.

use crate::{bool_of, query_int, query_opt, query_rows, s, sql_err, with_live_bool, Storage};
use mylike_core::AppError;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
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

/// Port of `FavoritesStore` constructor alterations + `FavoriteState.ensure/touch`
/// executed at startup (`database.ts` lines 461-474).
pub fn init_schema_and_state(conn: &Connection) -> Result<(), crate::OpenError> {
    for (col, ddl) in [
        ("managedLocally", "ALTER TABLE favorite_folder_links ADD COLUMN managedLocally INTEGER NOT NULL DEFAULT 0"),
        ("localTitle", "ALTER TABLE favorite_folder_links ADD COLUMN localTitle TEXT"),
        ("hiddenLocally", "ALTER TABLE favorite_folder_links ADD COLUMN hiddenLocally INTEGER NOT NULL DEFAULT 0"),
        ("localMedia", "ALTER TABLE favorite_folder_links ADD COLUMN localMedia INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !has_column(conn, "favorite_folder_links", col)? {
            conn.execute_batch(ddl)?;
        }
    }
    if !has_column(conn, "favorite_folder_overrides", "synced")? {
        conn.execute_batch(
            "ALTER TABLE favorite_folder_overrides ADD COLUMN synced INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !has_column(conn, "favorite_member_overrides", "synced")? {
        conn.execute_batch(
            "ALTER TABLE favorite_member_overrides ADD COLUMN synced INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !has_column(conn, "favorite_member_overrides", "updatedAt")? {
        conn.execute_batch(
            "ALTER TABLE favorite_member_overrides ADD COLUMN updatedAt INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !has_column(conn, "saved_folders", "syncedAt")? {
        conn.execute_batch(
            "ALTER TABLE saved_folders ADD COLUMN syncedAt INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !has_column(conn, "saved_folders", "remoteReadCount")? {
        conn.execute_batch("ALTER TABLE saved_folders ADD COLUMN remoteReadCount INTEGER")?;
    }
    conn.execute_batch(
        "UPDATE favorite_folder_links SET managedLocally=1 WHERE managedLocally=0 AND (localOnly=1 OR localId LIKE 'local-%');
         INSERT OR IGNORE INTO favorite_folder_links(accountId,localId,remoteId,localOnly) SELECT accountId,id,id,0 FROM saved_folders;",
    )?;
    if !has_column(conn, "saved_job_meta", "emptyConfirm")? {
        conn.execute_batch(
            "ALTER TABLE saved_job_meta ADD COLUMN emptyConfirm INTEGER NOT NULL DEFAULT 0",
        )?;
    }
    if !has_column(conn, "saved_tasks", "targetFolderId")? {
        conn.execute_batch("ALTER TABLE saved_tasks ADD COLUMN targetFolderId TEXT")?;
    }
    conn.execute(
        "UPDATE saved_tasks SET stage='folders',folderId=NULL,cursor='0',status='paused',reason='收藏夹任务阶段无效，已重置为重新同步收藏夹列表。',errorCode='STAGE_INVALID',updatedAt=? WHERE stage='folder' AND folderId IS NULL AND status<>'completed'",
        [crate::now_ms()],
    )?;

    // FavoriteState.ensure for every saved task, then touch after status updates.
    let ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM saved_tasks")?;
        let mut out = Vec::new();
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            out.push(r.get::<_, String>(0)?);
        }
        out
    };
    for id in &ids {
        favorite_state_ensure(conn, id)?;
    }
    Ok(())
}

/// Called by database.ts after startup paused running saved tasks.
pub fn touch_saved_tasks(conn: &Connection) -> Result<(), crate::OpenError> {
    let ids: Vec<String> = {
        let mut stmt = conn.prepare("SELECT id FROM saved_tasks")?;
        let mut out = Vec::new();
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            out.push(r.get::<_, String>(0)?);
        }
        out
    };
    for id in &ids {
        favorite_state_touch(conn, id)?;
    }
    Ok(())
}

fn task_stamp(conn: &Connection, task_id: &str) -> rusqlite::Result<String> {
    let row = query_opt(conn, "SELECT * FROM saved_tasks WHERE id=?", [task_id])
        .map_err(|_| rusqlite::Error::InvalidQuery)?;
    Ok(match row {
        Some(v) => v.to_string(),
        None => String::new(),
    })
}

pub(crate) fn reader_meta(
    conn: &Connection,
    task_id: &str,
) -> rusqlite::Result<(i64, i64, i64, String)> {
    conn.query_row(
        "SELECT incomplete,skipped,partial,stamp FROM saved_task_meta WHERE taskId=?",
        [task_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )
    .optional()
    .map(|o| o.unwrap_or((0, 0, 0, String::new())))
}

pub(crate) fn favorite_state_ensure(conn: &Connection, task_id: &str) -> rusqlite::Result<()> {
    let previous = reader_meta(conn, task_id)?;
    let stamp = task_stamp(conn, task_id)?;
    if previous.3 == stamp {
        return Ok(());
    }
    conn.execute_batch("SAVEPOINT favorite_state_reconcile")?;
    let result = (|| -> rusqlite::Result<()> {
        conn.execute("DELETE FROM saved_scan_members WHERE taskId=?", [task_id])?;
        conn.execute("DELETE FROM saved_job_meta WHERE taskId=?", [task_id])?;
        conn.execute(
            "INSERT INTO saved_task_meta(taskId,stamp) VALUES(?,?) ON CONFLICT(taskId) DO UPDATE SET incomplete=0,skipped=0,partial=0,stamp=excluded.stamp",
            params![task_id, stamp],
        )?;
        conn.execute(
            "INSERT INTO saved_job_meta(taskId,folderId,scanId) SELECT taskId,folderId,taskId FROM saved_jobs WHERE taskId=?",
            [task_id],
        )?;
        conn.execute(
            "INSERT INTO saved_scan_members(taskId,accountId,folderId,workId,scanId)
            SELECT t.id,m.accountId,m.folderId,m.workId,t.id FROM saved_members m JOIN saved_tasks t ON t.accountId=m.accountId
            WHERE t.id=? AND m.seenRun=t.id",
            [task_id],
        )?;
        Ok(())
    })();
    match result {
        Ok(()) => conn.execute_batch("RELEASE favorite_state_reconcile"),
        Err(e) => {
            let _ = conn.execute_batch(
                "ROLLBACK TO favorite_state_reconcile; RELEASE favorite_state_reconcile",
            );
            Err(e)
        }
    }
}

pub(crate) fn favorite_state_touch(conn: &Connection, task_id: &str) -> rusqlite::Result<()> {
    let stamp = task_stamp(conn, task_id)?;
    conn.execute(
        "INSERT INTO saved_task_meta(taskId,stamp) VALUES(?,?) ON CONFLICT(taskId) DO UPDATE SET stamp=excluded.stamp",
        params![task_id, stamp],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Read surface
// ---------------------------------------------------------------------------

pub fn folders(
    st: &Storage,
    account_id: &str,
    include_containers: bool,
) -> Result<Value, AppError> {
    let sql = format!(
        "SELECT f.id,l.remoteId,l.localOnly,l.managedLocally,l.localMedia,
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
        WHERE f.accountId=? AND coalesce(l.hiddenLocally,0)=0{}
        ORDER BY title,f.id",
        if include_containers { "" } else { " AND d.folderId IS NULL AND coalesce(l.localMedia,0)=0" }
    );
    let rows = query_rows(&st.conn, &sql, [account_id])?;
    let out: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            let is_private = row["isPrivate"].as_i64().unwrap_or(0) != 0;
            json!({
                "id": row["id"],
                "remoteId": if row["remoteId"].is_null() { Value::Null } else { row["remoteId"].clone() },
                "localOnly": row["localOnly"].as_i64().unwrap_or(0) != 0,
                "managedLocally": row["managedLocally"].as_i64().unwrap_or(0) != 0,
                "localMedia": row["localMedia"].as_i64().unwrap_or(0) != 0,
                "title": row["title"],
                "remoteCount": row["remoteCount"],
                "remoteReadCount": if row["remoteReadCount"].is_null() { Value::Null } else { row["remoteReadCount"].clone() },
                "isPrivate": row["isPrivate"],
                "localCount": row["localCount"],
                "visibleLocalCount": row["visibleLocalCount"],
                "coverUrl": row["coverUrl"],
                "pendingWrites": row["pendingWrites"],
                "private": is_private,
            })
        })
        .collect();
    Ok(Value::Array(out))
}

pub fn hidden_folder_ids(st: &Storage, account_id: &str) -> Result<Value, AppError> {
    let rows = query_rows(
        &st.conn,
        "SELECT remoteId FROM favorite_folder_links WHERE accountId=? AND hiddenLocally=1 AND remoteId IS NOT NULL",
        [account_id],
    )?;
    Ok(Value::Array(
        rows.into_iter().map(|r| r["remoteId"].clone()).collect(),
    ))
}

pub(crate) fn drawer_children(
    st: &Storage,
    account_id: &str,
    drawer_id: &str,
) -> Result<Vec<Value>, AppError> {
    let rows = query_rows(
        &st.conn,
        "SELECT m.folderId AS id,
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
        ORDER BY m.position, f.title, f.id",
        params![account_id, drawer_id],
    )?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let text_cover = match row["textTitle"].as_str() {
                Some(title) => json!({ "title": title, "author": row["textAuthor"].as_str().unwrap_or("") }),
                None => Value::Null,
            };
            json!({
                "id": row["id"],
                "title": row["title"],
                "localCount": row["localCount"],
                "localOnly": row["localOnly"].as_i64().unwrap_or(0) != 0,
                "coverUrl": if row["coverUrl"].is_null() { Value::Null } else { row["coverUrl"].clone() },
                "textCover": text_cover,
            })
        })
        .collect())
}

pub fn drawers(st: &Storage, account_id: &str) -> Result<Value, AppError> {
    let rows = query_rows(
        &st.conn,
        "SELECT d.folderId AS id, coalesce(l.localTitle,f.title) AS title,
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
        ORDER BY d.position, d.createdAt, f.title, f.id",
        [account_id],
    )?;
    let mut out = Vec::new();
    for row in rows {
        let drawer_id = row["id"].as_str().unwrap_or("").to_string();
        let children = drawer_children(st, account_id, &drawer_id)?;
        let mut ids: Vec<Value> = vec![json!(drawer_id)];
        for child in &children {
            ids.push(child["id"].clone());
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let id_params: Vec<String> = ids
            .iter()
            .map(|v| v.as_str().unwrap_or("").to_string())
            .collect();
        let mut params_all: Vec<rusqlite::types::Value> =
            vec![rusqlite::types::Value::Text(account_id.to_string())];
        params_all.extend(
            id_params
                .iter()
                .map(|s| rusqlite::types::Value::Text(s.clone())),
        );
        let total_count = query_int(
            &st.conn,
            &format!(
                "SELECT count(DISTINCT workId) AS n FROM saved_members WHERE accountId=? AND folderId IN ({placeholders})"
            ),
            rusqlite::params_from_iter(params_all.iter()),
        )?;
        let own_count = query_int(
            &st.conn,
            "SELECT count(*) AS n FROM saved_members m
              WHERE m.accountId=? AND m.folderId=?
                AND NOT EXISTS (
                  SELECT 1 FROM favorite_drawer_members d
                  JOIN saved_members c ON c.accountId=d.accountId AND c.workId=m.workId AND c.folderId=d.folderId
                  WHERE d.accountId=m.accountId AND d.drawerId=m.folderId
                )",
            params![account_id, &drawer_id],
        )?;
        let cover_sql = format!(
            "SELECT k.coverUrl FROM saved_members m JOIN works k ON k.id=m.workId
              WHERE m.accountId=? AND m.folderId IN ({placeholders}) AND nullif(trim(k.coverUrl),'') IS NOT NULL
              ORDER BY m.rowid DESC LIMIT 1"
        );
        let cover = query_opt(
            &st.conn,
            &cover_sql,
            rusqlite::params_from_iter(params_all.iter()),
        )?;
        let own_cover = query_opt(
            &st.conn,
            "SELECT k.coverUrl FROM saved_members m JOIN works k ON k.id=m.workId
              WHERE m.accountId=? AND m.folderId=? AND nullif(trim(k.coverUrl),'') IS NOT NULL
              ORDER BY m.rowid DESC LIMIT 1",
            params![account_id, &drawer_id],
        )?;
        let imported_sql = format!(
            "SELECT 1 FROM saved_members m JOIN saved_items si ON si.accountId=m.accountId AND si.workId=m.workId
          WHERE m.accountId=? AND m.folderId IN ({placeholders}) AND si.origin='drawer-import' LIMIT 1"
        );
        let imported = query_opt(
            &st.conn,
            &imported_sql,
            rusqlite::params_from_iter(params_all.iter()),
        )?
        .is_some();
        let source = match (row["sourceKind"].as_str(), row["sourceId"].as_str()) {
            (Some(kind), Some(id)) if !kind.is_empty() && !id.is_empty() => {
                json!({ "kind": kind, "id": id })
            }
            _ => Value::Null,
        };
        let text_cover = match row["textTitle"].as_str() {
            Some(title) => {
                json!({ "title": title, "author": row["textAuthor"].as_str().unwrap_or("") })
            }
            None => Value::Null,
        };
        out.push(json!({
            "id": drawer_id,
            "title": row["title"],
            "coverUrl": if cover.as_ref().map(|c| c["coverUrl"].is_null()).unwrap_or(true) { Value::Null } else { cover.unwrap()["coverUrl"].clone() },
            "ownCoverUrl": if own_cover.as_ref().map(|c| c["coverUrl"].is_null()).unwrap_or(true) { Value::Null } else { own_cover.unwrap()["coverUrl"].clone() },
            "folderCount": children.len(),
            "ownCount": own_count,
            "totalCount": total_count,
            "source": source,
            "importedContent": imported,
            "container": row["container"].as_i64().unwrap_or(0) != 0,
            "localMedia": row["localMedia"].as_i64().unwrap_or(0) != 0,
            "textCover": text_cover,
            "children": children,
        }));
    }
    Ok(Value::Array(out))
}

pub fn folder_work_ids(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let folder_id = s(input, "folderId")?;
    let folders = folders(st, account_id, true)?;
    let exists = folders
        .as_array()
        .map(|arr| arr.iter().any(|f| f["id"].as_str() == Some(folder_id)))
        .unwrap_or(false);
    if !exists {
        return Err(AppError::folder_changed());
    }
    let rows = query_rows(
        &st.conn,
        "SELECT workId FROM saved_members WHERE accountId=? AND folderId=?",
        params![account_id, folder_id],
    )?;
    Ok(Value::Array(
        rows.into_iter().map(|r| r["workId"].clone()).collect(),
    ))
}

pub fn folder_unsynced_work_ids(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let rows = query_rows(
        &st.conn,
        "SELECT workId FROM favorite_member_overrides WHERE accountId=? AND folderId=? AND desired=1 AND synced=0",
        params![s(input, "accountId")?, s(input, "folderId")?],
    )?;
    Ok(Value::Array(
        rows.into_iter().map(|r| r["workId"].clone()).collect(),
    ))
}

pub fn folder_memberships(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let mut ids: Vec<String> = Vec::new();
    if let Some(arr) = input.get("workIds").and_then(Value::as_array) {
        for v in arr.iter().filter_map(Value::as_str) {
            if !ids.iter().any(|x| x == v) {
                ids.push(v.to_string());
            }
        }
    }
    if ids.is_empty() {
        return Ok(json!([]));
    }
    let placeholders = vec!["?"; ids.len()].join(",");
    let sql = format!(
        "SELECT folderId,count(*) AS count FROM saved_members WHERE accountId=? AND workId IN ({placeholders}) GROUP BY folderId"
    );
    let mut params_all: Vec<rusqlite::types::Value> =
        vec![rusqlite::types::Value::Text(account_id.to_string())];
    params_all.extend(ids.into_iter().map(rusqlite::types::Value::Text));
    Ok(Value::Array(query_rows(
        &st.conn,
        &sql,
        rusqlite::params_from_iter(params_all.iter()),
    )?))
}

pub fn folder_works(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let folder_id = s(input, "folderId")?;
    let visible = folders(st, account_id, false)?;
    let exists = visible
        .as_array()
        .map(|arr| arr.iter().any(|f| f["id"].as_str() == Some(folder_id)))
        .unwrap_or(false);
    if !exists {
        return Err(AppError::folder_changed());
    }
    Ok(Value::Array(
        query_rows(
            &st.conn,
            "SELECT w.* FROM saved_members m JOIN works w ON w.id=m.workId
          WHERE m.accountId=? AND m.folderId=? AND w.unavailableAt IS NULL
          ORDER BY w.publishedAt DESC,w.id DESC",
            params![account_id, folder_id],
        )?
        .into_iter()
        .map(with_live_bool)
        .collect(),
    ))
}

pub fn drawer_source(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let row = query_opt(
        &st.conn,
        "SELECT kind,sourceId FROM favorite_drawer_sources WHERE accountId=? AND drawerId=?",
        params![s(input, "accountId")?, s(input, "drawerId")?],
    )?;
    Ok(match row {
        Some(v) => json!({ "kind": v["kind"], "id": v["sourceId"] }),
        None => Value::Null,
    })
}

pub fn status(st: &Storage, account_id: &str, work_id: &str) -> Result<Value, AppError> {
    let collected: Option<i64> = st
        .conn
        .query_row(
            "SELECT 1 FROM saved_items WHERE accountId=? AND workId=? AND origin='favorite'",
            params![account_id, work_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_err)?;
    let synced_override: Option<i64> = st
        .conn
        .query_row(
            "SELECT synced FROM favorite_default_overrides WHERE accountId=? AND workId=?",
            params![account_id, work_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_err)?;
    let collected = collected.is_some();
    Ok(json!({
        "collected": collected,
        "synced": match synced_override { Some(s) => s != 0, None => collected },
    }))
}

// Suppress unused warnings for helpers used only in later phases.
#[allow(dead_code)]
fn _unused(input: &Value) -> bool {
    bool_of(input, "x")
}
