//! Favorites sync/update task state machine (`storage/favorites.ts` tail).

use crate::favorites::{favorite_state_ensure, favorite_state_touch, reader_meta};
use crate::favorites_write::write_work;
use crate::{bool_of, now_ms, query_opt, query_rows, s, sql_err, Storage};
use mylike_core::{uuid_v4, AppError};
use rusqlite::params;
use serde_json::{json, Value};

/// Current sync task id for `saved_tasks` (or `None`).
pub(crate) fn current_task_id(st: &Storage, account_id: &str) -> Result<Option<String>, AppError> {
    Ok(query_opt(
        &st.conn,
        "SELECT id FROM saved_tasks WHERE accountId=?",
        [account_id],
    )?
    .and_then(|row| row["id"].as_str().map(String::from)))
}

pub(crate) fn state_touch(st: &Storage, task_id: &str) -> Result<(), AppError> {
    favorite_state_touch(&st.conn, task_id).map_err(sql_err)
}

fn state_partial(st: &Storage, task_id: &str, value: bool) -> Result<(), AppError> {
    st.conn
        .execute(
            "UPDATE saved_task_meta SET partial=? WHERE taskId=?",
            params![if value { 1 } else { 0 }, task_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

pub(crate) fn state_seen(
    st: &Storage,
    task_id: &str,
    account_id: &str,
    folder_id: &str,
    work_id: &str,
    scan_id: &str,
    manual: bool,
) -> Result<(), AppError> {
    st.conn
        .execute(
            "INSERT INTO saved_scan_members VALUES(?,?,?,?,?,?)
      ON CONFLICT(taskId,folderId,workId) DO UPDATE SET scanId=CASE WHEN excluded.manual=1 THEN saved_scan_members.scanId ELSE excluded.scanId END,manual=max(saved_scan_members.manual,excluded.manual)",
            params![task_id, account_id, folder_id, work_id, scan_id, if manual { 1 } else { 0 }],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn state_protect(
    st: &Storage,
    task_id: &str,
    account_id: &str,
    folder_id: &str,
) -> Result<(), AppError> {
    st.conn
        .execute(
            "INSERT OR IGNORE INTO saved_scan_members(taskId,accountId,folderId,workId)
      SELECT ?,accountId,folderId,workId FROM saved_members WHERE accountId=? AND folderId=?",
            params![task_id, account_id, folder_id],
        )
        .map_err(sql_err)?;
    st.conn
        .execute(
            "UPDATE saved_members SET seenRun=? WHERE accountId=? AND folderId=?",
            params![task_id, account_id, folder_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn state_import_manual(st: &Storage, task_id: &str) -> Result<(), AppError> {
    st.conn
        .execute(
            "INSERT OR IGNORE INTO saved_scan_members(taskId,accountId,folderId,workId,manual)
      SELECT t.id,m.accountId,m.folderId,m.workId,1 FROM saved_members m JOIN saved_tasks t ON t.accountId=m.accountId
      WHERE t.id=? AND m.seenRun=t.id",
            [task_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn state_legacy_checkpoint(
    st: &Storage,
    task_id: &str,
) -> Result<(String, Option<String>, String), AppError> {
    let (incomplete, _skipped, _partial, _stamp) =
        reader_meta(&st.conn, task_id).map_err(sql_err)?;
    if incomplete & 1 != 0 {
        return Ok(("all".into(), None, "0".into()));
    }
    if incomplete & 2 != 0 {
        return Ok(("folders".into(), None, "0".into()));
    }
    let job = query_opt(
        &st.conn,
        "SELECT j.folderId FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) WHERE j.taskId=? AND m.deferred=1 ORDER BY j.position LIMIT 1",
        [task_id],
    )?;
    Ok(match job {
        Some(row) => (
            "folder".into(),
            row["folderId"].as_str().map(String::from),
            "0".into(),
        ),
        None => ("all".into(), None, "0".into()),
    })
}

/// `FavoritesStore.task(accountId, mode)`.
pub fn task(st: &Storage, account_id: &str, mode: &str) -> Result<Option<Value>, AppError> {
    if mode == "update" {
        let row = query_opt(
            &st.conn,
            "SELECT * FROM saved_updates WHERE accountId=?",
            [account_id],
        )?;
        return Ok(row.map(|mut value| {
            if let Value::Object(map) = &mut value {
                map.insert("mode".into(), json!("update"));
                map.insert("stage".into(), json!("all"));
                map.insert("folderId".into(), Value::Null);
                map.insert("folderTitle".into(), Value::Null);
                map.insert("foldersTotal".into(), json!(0));
                map.insert("foldersDone".into(), json!(0));
                map.insert("foldersDeferred".into(), json!(0));
            }
            value
        }));
    }
    let Some(mut row) = query_opt(
        &st.conn,
        "SELECT * FROM saved_tasks WHERE accountId=?",
        [account_id],
    )?
    else {
        return Ok(None);
    };
    let row_id = row["id"].as_str().unwrap_or("").to_string();
    favorite_state_ensure(&st.conn, &row_id).map_err(sql_err)?;
    let (incomplete, skipped, partial, _stamp) = reader_meta(&st.conn, &row_id).map_err(sql_err)?;
    let counts = query_opt(
        &st.conn,
        "SELECT count(*) AS foldersTotal,coalesce(sum(j.completed),0) AS foldersDone,coalesce(sum(m.deferred),0) AS foldersDeferred FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) WHERE taskId=?",
        [&row_id],
    )?
    .unwrap_or_else(|| json!({ "foldersTotal": 0, "foldersDone": 0, "foldersDeferred": 0 }));
    let issues = query_rows(
        &st.conn,
        "SELECT j.folderId,coalesce(f.title,j.folderId) AS title,m.reason,m.errorCode FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) LEFT JOIN saved_folders f ON f.accountId=? AND f.id=j.folderId WHERE j.taskId=? AND m.deferred=1 ORDER BY j.position",
        params![account_id, &row_id],
    )?;
    let folder_title: Value = match row["folderId"].as_str() {
        Some(folder_id) => {
            let found = query_opt(
                &st.conn,
                "SELECT coalesce(f.title,l.localTitle,l.remoteId) AS title
                FROM favorite_folder_links l
                LEFT JOIN saved_folders f ON f.accountId=l.accountId AND f.id=l.localId
                WHERE l.accountId=? AND l.remoteId=?",
                params![account_id, folder_id],
            )?;
            found
                .and_then(|f| f["title"].as_str().map(String::from))
                .map(Value::String)
                .unwrap_or_else(|| json!(folder_id))
        }
        None => Value::Null,
    };
    if let Value::Object(map) = &mut row {
        for (key, value) in counts.as_object().cloned().unwrap_or_default() {
            map.insert(key, value);
        }
        map.insert("folderTitle".into(), folder_title);
        map.insert("incomplete".into(), json!(incomplete));
        map.insert("skipped".into(), json!(skipped));
        if partial != 0 {
            map.insert("status".into(), json!("partial"));
        }
        map.insert("mode".into(), json!(mode));
        map.insert("issues".into(), Value::Array(issues));
    }
    Ok(Some(row))
}

fn advance(st: &Storage, task_id: &str) -> Result<(), AppError> {
    let target: Option<String> = query_opt(
        &st.conn,
        "SELECT targetFolderId FROM saved_tasks WHERE id=?",
        [task_id],
    )?
    .and_then(|row| row["targetFolderId"].as_str().map(String::from));
    let next = query_opt(
        &st.conn,
        "SELECT j.folderId,j.cursor FROM saved_jobs j JOIN saved_job_meta m USING(taskId,folderId) WHERE taskId=? AND j.completed=0 AND m.deferred=0 AND (? IS NULL OR j.folderId=?) ORDER BY j.position LIMIT 1",
        params![task_id, target.as_deref(), target.as_deref()],
    )?;
    let warning = query_opt(
        &st.conn,
        "SELECT 1 FROM saved_task_meta WHERE taskId=? AND incomplete<>0 UNION ALL SELECT 1 FROM saved_job_meta WHERE taskId=? AND deferred=1 LIMIT 1",
        params![task_id, task_id],
    )?
    .is_some();
    let checkpoint = if next.is_none() && warning {
        Some(state_legacy_checkpoint(st, task_id)?)
    } else {
        None
    };
    let stage = checkpoint
        .as_ref()
        .map(|(stage, _, _)| stage.clone())
        .unwrap_or_else(|| {
            if next.is_some() {
                "folder".into()
            } else {
                "folders".into()
            }
        });
    let folder_id: Option<String> = checkpoint
        .as_ref()
        .and_then(|(_, folder, _)| folder.clone())
        .or_else(|| {
            next.as_ref()
                .and_then(|n| n["folderId"].as_str().map(String::from))
        });
    let cursor: String = checkpoint
        .as_ref()
        .map(|(_, _, cursor)| cursor.clone())
        .or_else(|| {
            next.as_ref()
                .and_then(|n| n["cursor"].as_str().map(String::from))
        })
        .unwrap_or_else(|| "0".into());
    let status = if next.is_some() {
        "running"
    } else if warning {
        "paused"
    } else {
        "completed"
    };
    let reason: Option<&str> = if next.is_some() {
        None
    } else if warning {
        Some("可处理的收藏夹已同步；部分条目或收藏夹待复查，原有分类已保留。")
    } else {
        Some("收藏作品和收藏夹均已同步到平台返回末尾。")
    };
    let error_code: Option<&str> = if next.is_none() && warning {
        Some("PARTIAL_SYNC")
    } else {
        None
    };
    st.conn
        .execute(
            "UPDATE saved_tasks SET stage=?,folderId=?,cursor=?,status=?,reason=?,errorCode=?,updatedAt=? WHERE id=?",
            params![stage, folder_id, cursor, status, reason, error_code, now_ms(), task_id],
        )
        .map_err(sql_err)?;
    state_partial(st, task_id, next.is_none() && warning)?;
    if next.is_none() {
        st.conn
            .execute(
                "UPDATE saved_tasks SET targetFolderId=NULL WHERE id=?",
                [task_id],
            )
            .map_err(sql_err)?;
    }
    state_touch(st, task_id)?;
    Ok(())
}

fn mirror_favorites(st: &Storage, account_id: &str, task_id: &str) -> Result<(), AppError> {
    st.conn
        .execute(
            "DELETE FROM saved_items
        WHERE accountId=? AND origin='favorite'
          AND NOT EXISTS(SELECT 1 FROM saved_item_scans s WHERE s.taskId=? AND s.accountId=saved_items.accountId AND s.workId=saved_items.workId)
          AND NOT EXISTS(SELECT 1 FROM favorite_default_overrides o WHERE o.accountId=saved_items.accountId AND o.workId=saved_items.workId AND o.synced=0)
          AND NOT EXISTS(SELECT 1 FROM favorite_write_ops w WHERE w.accountId=saved_items.accountId AND w.workId=saved_items.workId)
          AND NOT EXISTS(SELECT 1 FROM works k WHERE k.id=saved_items.workId AND k.unavailableAt IS NOT NULL)",
            params![account_id, task_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn start_folder(
    st: &mut Storage,
    account_id: &str,
    id: &str,
    folder_id: &str,
) -> Result<Value, AppError> {
    let task_id = id.to_string();
    st.tx(|st| {
        let link = query_opt(
            &st.conn,
            "SELECT remoteId,localOnly,localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?",
            params![account_id, folder_id],
        )?;
        let remote_id: Option<String> = link.and_then(|l| {
            if l["localOnly"].as_i64().unwrap_or(0) != 0 || l["localMedia"].as_i64().unwrap_or(0) != 0 {
                None
            } else {
                l["remoteId"].as_str().map(String::from)
            }
        });
        let Some(remote_id) = remote_id else {
            return Err(AppError::new("INVALID_INPUT", "这个收藏夹只在本机，没有可同步的云端收藏夹。"));
        };
        let previous = task(st, account_id, "sync")?;
        let task_id = previous
            .as_ref()
            .and_then(|p| p["id"].as_str().map(String::from))
            .unwrap_or(task_id);
        match &previous {
            Some(prev) => {
                st.conn
                    .execute(
                        "UPDATE saved_tasks SET stage='folder',folderId=?,cursor='0',status='running',reason=NULL,errorCode=NULL,targetFolderId=?,updatedAt=? WHERE id=?",
                        params![&remote_id, &remote_id, now_ms(), prev["id"].as_str().unwrap_or("")],
                    )
                    .map_err(sql_err)?;
            }
            None => {
                st.conn
                    .execute("DELETE FROM saved_tasks WHERE accountId=?", [account_id])
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "INSERT INTO saved_tasks(accountId,id,stage,folderId,cursor,status,targetFolderId,updatedAt) VALUES(?,?,'folder',?,'0','running',?,?)",
                        params![account_id, &task_id, &remote_id, &remote_id, now_ms()],
                    )
                    .map_err(sql_err)?;
            }
        }
        st.conn
            .execute(
                "INSERT OR IGNORE INTO saved_jobs(taskId,folderId,position) VALUES(?,?,(SELECT coalesce(max(position),-1)+1 FROM saved_jobs WHERE taskId=?))",
                params![&task_id, &remote_id, &task_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "INSERT OR IGNORE INTO saved_job_meta(taskId,folderId,scanId) VALUES(?,?,?)",
                params![&task_id, &remote_id, uuid_v4()],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE saved_jobs SET completed=0,cursor='0' WHERE taskId=? AND folderId=?",
                params![&task_id, &remote_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE saved_job_meta SET deferred=0,incomplete=0,emptyConfirm=0,reason=NULL,errorCode=NULL,scanId=? WHERE taskId=? AND folderId=?",
                params![uuid_v4(), &task_id, &remote_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE saved_scan_members SET scanId='' WHERE taskId=? AND folderId=? AND manual=0",
                params![&task_id, &remote_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "DELETE FROM saved_cursors WHERE taskId=? AND scope=?",
                params![&task_id, format!("folder:{remote_id}")],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE saved_task_meta SET incomplete=0,skipped=0,partial=0 WHERE taskId=?",
                [&task_id],
            )
            .map_err(sql_err)?;
        state_touch(st, &task_id)?;
        Ok(task(st, account_id, "sync")?.unwrap_or(Value::Null))
    })
}

pub fn start(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let id = s(input, "id")?.to_string();
    let mode = input
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("sync")
        .to_string();
    let stage = input
        .get("stage")
        .and_then(Value::as_str)
        .unwrap_or("all")
        .to_string();
    let folder_id = input
        .get("folderId")
        .and_then(Value::as_str)
        .map(String::from);
    if mode == "sync" && stage == "folder" {
        let Some(folder_id) = folder_id else {
            return Err(AppError::new("INVALID_INPUT", "缺少要同步的收藏夹。"));
        };
        return start_folder(st, &account_id, &id, &folder_id);
    }
    let previous = task(st, &account_id, &mode)?;
    if let Some(prev) = &previous {
        if prev["status"].as_str() != Some("completed") {
            let prev_id = prev["id"].as_str().unwrap_or("").to_string();
            if mode == "sync" && stage == "folders" {
                return st.tx(|st| {
                    st.conn
                        .execute(
                            "UPDATE saved_tasks SET stage='folders',folderId=NULL,cursor='0',status='running',reason=NULL,errorCode=NULL,targetFolderId=NULL,updatedAt=? WHERE id=?",
                            params![now_ms(), &prev_id],
                        )
                        .map_err(sql_err)?;
                    let jobs = query_rows(
                        &st.conn,
                        "SELECT folderId FROM saved_jobs WHERE taskId=?",
                        [&prev_id],
                    )?;
                    for job in jobs {
                        let fid = job["folderId"].as_str().unwrap_or("").to_string();
                        st.conn
                            .execute(
                                "UPDATE saved_jobs SET completed=0,cursor='0' WHERE taskId=? AND folderId=?",
                                params![&prev_id, &fid],
                            )
                            .map_err(sql_err)?;
                        st.conn
                            .execute(
                                "UPDATE saved_job_meta SET deferred=0,incomplete=0,reason=NULL,errorCode=NULL,scanId=? WHERE taskId=? AND folderId=?",
                                params![uuid_v4(), &prev_id, &fid],
                            )
                            .map_err(sql_err)?;
                    }
                    st.conn
                        .execute(
                            "UPDATE saved_task_meta SET incomplete=0,skipped=0,partial=0 WHERE taskId=?",
                            [&prev_id],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "UPDATE saved_scan_members SET scanId='' WHERE taskId=? AND manual=0",
                            [&prev_id],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute("DELETE FROM saved_item_scans WHERE taskId=?", [&prev_id])
                        .map_err(sql_err)?;
                    st.conn
                        .execute("DELETE FROM saved_cursors WHERE taskId=?", [&prev_id])
                        .map_err(sql_err)?;
                    state_touch(st, &prev_id)?;
                    Ok(task(st, &account_id, &mode)?.unwrap_or(Value::Null))
                });
            }
            if mode == "sync" {
                st.conn
                    .execute(
                        "UPDATE saved_tasks SET targetFolderId=NULL WHERE id=?",
                        [&prev_id],
                    )
                    .map_err(sql_err)?;
            }
            return update(st, &account_id, &prev_id, "running", None, None, &mode);
        }
    }
    if mode == "update" {
        st.conn
            .execute("DELETE FROM saved_updates WHERE accountId=?", [&account_id])
            .map_err(sql_err)?;
        st.conn
            .execute(
                "INSERT INTO saved_updates(accountId,id,cursor,status,updatedAt) VALUES(?,?,'0','running',?)",
                params![&account_id, &id, now_ms()],
            )
            .map_err(sql_err)?;
        return Ok(task(st, &account_id, "update")?.unwrap_or(Value::Null));
    }
    st.conn
        .execute("DELETE FROM saved_tasks WHERE accountId=?", [&account_id])
        .map_err(sql_err)?;
    st.conn
        .execute(
            "INSERT INTO saved_tasks(accountId,id,stage,cursor,status,updatedAt) VALUES(?,?,?,'0','running',?)",
            params![&account_id, &id, &stage, now_ms()],
        )
        .map_err(sql_err)?;
    state_touch(st, &id)?;
    Ok(task(st, &account_id, "sync")?.unwrap_or(Value::Null))
}

pub fn update(
    st: &mut Storage,
    account_id: &str,
    task_id: &str,
    status: &str,
    reason: Option<&str>,
    error_code: Option<&str>,
    mode: &str,
) -> Result<Value, AppError> {
    let found = task(st, account_id, mode)?;
    let Some(found) = found else {
        return Err(AppError::new(
            "TASK_CHANGED",
            "收藏同步任务已变化，请重新读取。",
        ));
    };
    if found["id"].as_str() != Some(task_id) {
        return Err(AppError::new(
            "TASK_CHANGED",
            "收藏同步任务已变化，请重新读取。",
        ));
    }
    let task_status = found["status"].as_str().unwrap_or("").to_string();
    if task_status == "completed" && status == "running" {
        return Err(AppError::new("NO_MORE", "本轮同步已完成，请重新同步。"));
    }
    if task_status == "partial" && status != "running" {
        return Ok(found);
    }
    let target_table = if mode == "update" {
        "saved_updates"
    } else {
        "saved_tasks"
    };
    if task_status == "partial" && status == "running" {
        let advanced = st.tx(|st| {
            if mode == "update" {
                st.conn
                    .execute("UPDATE saved_updates SET cursor='0',incomplete=0,skipped=0 WHERE id=?", [task_id])
                    .map_err(sql_err)?;
                st.conn
                    .execute("DELETE FROM saved_update_cursors WHERE taskId=?", [task_id])
                    .map_err(sql_err)?;
            } else {
                let jobs = query_rows(
                    &st.conn,
                    "SELECT folderId FROM saved_job_meta WHERE taskId=? AND deferred=1",
                    [task_id],
                )?;
                for job in &jobs {
                    let fid = job["folderId"].as_str().unwrap_or("").to_string();
                    state_import_manual(st, task_id)?;
                    st.conn
                        .execute(
                            "UPDATE saved_job_meta SET deferred=0,incomplete=0,scanId=?,reason=NULL,errorCode=NULL WHERE taskId=? AND folderId=?",
                            params![uuid_v4(), task_id, &fid],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "UPDATE saved_jobs SET cursor='0',completed=0 WHERE taskId=? AND folderId=?",
                            params![task_id, &fid],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "UPDATE saved_scan_members SET scanId='' WHERE taskId=? AND folderId=? AND manual=0",
                            params![task_id, &fid],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "DELETE FROM saved_cursors WHERE taskId=? AND scope=?",
                            params![task_id, format!("folder:{fid}")],
                        )
                        .map_err(sql_err)?;
                }
                if found["incomplete"].as_i64().unwrap_or(0) != 0 {
                    st.conn
                        .execute(
                            "DELETE FROM saved_cursors WHERE taskId=? AND scope IN ('all:','folders:')",
                            [task_id],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute("DELETE FROM saved_item_scans WHERE taskId=?", [task_id])
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "UPDATE saved_tasks SET stage='all',folderId=NULL,cursor='0' WHERE id=?",
                            [task_id],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute("UPDATE saved_task_meta SET incomplete=0,skipped=0 WHERE taskId=?", [task_id])
                        .map_err(sql_err)?;
                } else {
                    state_partial(st, task_id, false)?;
                    advance(st, task_id)?;
                }
            }
            let advanced = task(st, account_id, mode)?.unwrap_or(Value::Null);
            if mode != "update" && advanced["status"].as_str() == Some("completed") {
                return Ok(advanced);
            }
            st.conn
                .execute(
                    &format!(
                        "UPDATE {target_table} SET status='running',reason=NULL,errorCode=NULL,updatedAt=? WHERE id=?"
                    ),
                    params![now_ms(), task_id],
                )
                .map_err(sql_err)?;
            if mode != "update" {
                state_touch(st, task_id)?;
            }
            Ok(task(st, account_id, mode)?.unwrap_or(Value::Null))
        })?;
        return Ok(advanced);
    }
    if task_status != "completed" {
        let stored_status = if mode != "update" && status == "partial" {
            "paused"
        } else {
            status
        };
        st.conn
            .execute(
                &format!("UPDATE {target_table} SET status=?,reason=?,errorCode=?,updatedAt=? WHERE id=?"),
                params![stored_status, reason, error_code, now_ms(), task_id],
            )
            .map_err(sql_err)?;
    }
    if mode != "update" {
        state_partial(st, task_id, status == "partial")?;
        state_touch(st, task_id)?;
    }
    Ok(task(st, account_id, mode)?.unwrap_or(Value::Null))
}

pub fn defer(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    let request_cursor = s(input, "requestCursor")?.to_string();
    let reason = s(input, "reason")?.to_string();
    let error_code = s(input, "errorCode")?.to_string();
    st.tx(|st| {
        let found = task(st, &account_id, "sync")?;
        let valid = match &found {
            Some(t) => {
                t["id"].as_str() == Some(task_id.as_str())
                    && t["status"].as_str() == Some("running")
                    && t["stage"].as_str() == Some("folder")
                    && t["folderId"].as_str() == Some(folder_id.as_str())
                    && t["cursor"].as_str() == Some(request_cursor.as_str())
            }
            None => false,
        };
        if !valid {
            return Err(AppError::new("TASK_CHANGED", "收藏夹任务已变化，旧结果未提交。"));
        }
        st.conn
            .execute(
                "UPDATE saved_job_meta SET deferred=1,incomplete=1,reason=?,errorCode=? WHERE taskId=? AND folderId=?",
                params![&reason, &error_code, &task_id, &folder_id],
            )
            .map_err(sql_err)?;
        let local_folder_id: String = query_opt(
            &st.conn,
            "SELECT localId FROM favorite_folder_links WHERE accountId=? AND remoteId=?",
            params![&account_id, &folder_id],
        )?
        .and_then(|row| row["localId"].as_str().map(String::from))
        .unwrap_or_else(|| folder_id.clone());
        state_protect(st, &task_id, &account_id, &local_folder_id)?;
        advance(st, &task_id)?;
        Ok(task(st, &account_id, "sync")?.unwrap_or(Value::Null))
    })
}

fn save_update(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let request_cursor = s(input, "requestCursor")?.to_string();
    let cursor = s(input, "cursor")?.to_string();
    let has_more = bool_of(input, "hasMore");
    let remote_id = s(input, "remoteId")?.to_string();
    let items: Vec<Value> = input
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let skipped = input
        .get("skipped")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let checkpoint_cursor = input
        .get("checkpointCursor")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| request_cursor.clone());
    let traversed: Vec<String> = match input.get("traversedCursors").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .map(|v| {
                v.as_str()
                    .map(String::from)
                    .unwrap_or_else(|| "\u{1}".into())
            })
            .collect(),
        None => vec![request_cursor.clone()],
    };
    st.tx(|st| {
        let found = task(st, &account_id, "update")?;
        let Some(found) = found else {
            return Err(AppError::new("TASK_CHANGED", "收藏更新断点已变化，本页未保存。"));
        };
        if found["id"].as_str() != Some(task_id.as_str())
            || found["status"].as_str() != Some("running")
            || found["cursor"].as_str() != Some(checkpoint_cursor.as_str())
        {
            return Err(AppError::new("TASK_CHANGED", "收藏更新断点已变化，本页未保存。"));
        }
        crate::favorites_write::verify_identity(st, &account_id, &remote_id)?;
        let mut known = !items.is_empty() && skipped.is_empty();
        if known {
            for item in &items {
                let work_id = item["id"].as_str().unwrap_or("");
                let exists = query_opt(
                    &st.conn,
                    "SELECT 1 FROM saved_items WHERE accountId=? AND workId=?",
                    params![&account_id, work_id],
                )?;
                if exists.is_none() {
                    known = false;
                    break;
                }
            }
        }
        let mut distinct = std::collections::HashSet::new();
        let path_valid = !traversed.is_empty()
            && traversed.len() <= 6
            && traversed[0] == found["cursor"].as_str().unwrap_or("")
            && traversed.last().map(String::as_str) == Some(request_cursor.as_str())
            && traversed.iter().all(|c| distinct.insert(c.clone()));
        let seen_next = if has_more {
            if traversed.iter().any(|c| *c == cursor) {
                true
            } else {
                query_opt(
                    &st.conn,
                    "SELECT 1 FROM saved_update_cursors WHERE taskId=? AND cursor=?",
                    params![&task_id, &cursor],
                )?
                .is_some()
            }
        } else {
            false
        };
        if !path_valid || seen_next {
            return Err(AppError::new("CURSOR_STALLED", "收藏更新游标重复或探查范围无效。"));
        }
        if has_more && items.is_empty() && skipped.is_empty() {
            return Err(AppError::new("EMPTY_PAGE", "收藏更新返回异常空页，断点未推进。"));
        }
        for c in &traversed {
            st.conn
                .execute("INSERT OR IGNORE INTO saved_update_cursors VALUES(?,?)", params![&task_id, c])
                .map_err(sql_err)?;
        }
        let mut added = 0i64;
        for item in &items {
            if write_work(st, &account_id, item, "favorite")? {
                added += 1;
            }
        }
        let incomplete = if found["incomplete"].as_i64().unwrap_or(0) != 0
            || !skipped.is_empty()
            || bool_of(input, "incomplete")
        {
            1
        } else {
            0
        };
        let done = !has_more || known;
        let received = input
            .get("received")
            .and_then(Value::as_i64)
            .unwrap_or(items.len() as i64);
        let reason: Option<&str> = if done {
            Some(if incomplete != 0 {
                "收藏新增已更新，部分异常条目待复查。"
            } else {
                "收藏新增已更新，历史同步断点保留。"
            })
        } else {
            None
        };
        let error_code: Option<&str> = if done && incomplete != 0 { Some("PARTIAL_SYNC") } else { None };
        st.conn
            .execute(
                "UPDATE saved_updates SET cursor=?,status=?,pages=pages+1,received=received+?,added=added+?,incomplete=?,skipped=skipped+?,reason=?,errorCode=?,updatedAt=? WHERE id=?",
                params![
                    &cursor,
                    if done {
                        if incomplete != 0 { "partial" } else { "completed" }
                    } else {
                        "running"
                    },
                    received,
                    added,
                    incomplete,
                    skipped.len() as i64,
                    reason,
                    error_code,
                    now_ms(),
                    &task_id,
                ],
            )
            .map_err(sql_err)?;
        Ok(task(st, &account_id, "update")?.unwrap_or(Value::Null))
    })
}

pub fn save(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    if input.get("mode").and_then(Value::as_str) == Some("update") {
        return save_update(st, input);
    }
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    let stage_in = input
        .get("stage")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let folder_in = input
        .get("folderId")
        .and_then(Value::as_str)
        .map(String::from);
    let request_cursor = s(input, "requestCursor")?.to_string();
    let cursor = s(input, "cursor")?.to_string();
    let has_more = bool_of(input, "hasMore");
    let items: Vec<Value> = input
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let input_folders: Vec<Value> = input
        .get("folders")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let skipped_len = input
        .get("skipped")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0) as i64;
    let checkpoint_cursor = input
        .get("checkpointCursor")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| request_cursor.clone());
    let traversed: Vec<String> = match input.get("traversedCursors").and_then(Value::as_array) {
        Some(arr) => arr
            .iter()
            .map(|v| {
                v.as_str()
                    .map(String::from)
                    .unwrap_or_else(|| "\u{1}".into())
            })
            .collect(),
        None => vec![request_cursor.clone()],
    };
    st.tx(|st| {
        let found = task(st, &account_id, "sync")?;
        let Some(found) = found else {
            return Err(AppError::new("TASK_CHANGED", "收藏同步范围或断点已变化，本页未保存。"));
        };
        if found["id"].as_str() != Some(task_id.as_str())
            || found["status"].as_str() != Some("running")
            || found["stage"].as_str() != Some(stage_in.as_str())
            || found["folderId"].as_str() != folder_in.as_deref()
            || found["cursor"].as_str() != Some(checkpoint_cursor.as_str())
        {
            return Err(AppError::new("TASK_CHANGED", "收藏同步范围或断点已变化，本页未保存。"));
        }
        let remote: Option<String> = query_opt(&st.conn, "SELECT remoteId FROM accounts WHERE id=?", [&account_id])?
            .and_then(|row| row["remoteId"].as_str().map(String::from));
        if remote.as_deref() != Some(remote_id.as_str()) {
            return Err(AppError::new("IDENTITY_MISMATCH", "账号身份已变化，本页未保存。"));
        }
        let task_stage = found["stage"].as_str().unwrap_or("").to_string();
        let task_folder = found["folderId"].as_str().map(String::from);
        let scope = format!("{}:{}", task_stage, task_folder.as_deref().unwrap_or(""));
        let local_folder_id: Option<String> = if task_stage == "folder" {
            let mapped = query_opt(
                &st.conn,
                "SELECT localId FROM favorite_folder_links WHERE accountId=? AND remoteId=?",
                params![&account_id, task_folder.as_deref().unwrap_or("")],
            )?
            .and_then(|row| row["localId"].as_str().map(String::from));
            Some(mapped.unwrap_or_else(|| task_folder.clone().unwrap_or_default()))
        } else {
            None
        };
        let mut distinct = std::collections::HashSet::new();
        let path_valid = !traversed.is_empty()
            && traversed.len() <= 6
            && traversed[0] == found["cursor"].as_str().unwrap_or("")
            && traversed.last().map(String::as_str) == Some(request_cursor.as_str())
            && traversed.iter().all(|c| distinct.insert(c.clone()));
        if !path_valid {
            return Err(AppError::new("CURSOR_STALLED", "收藏空页探查范围无效，原断点保留。"));
        }
        let seen_next = if has_more {
            if traversed.iter().any(|c| *c == cursor) {
                true
            } else {
                query_opt(
                    &st.conn,
                    "SELECT 1 FROM saved_cursors WHERE taskId=? AND scope=? AND cursor=?",
                    params![&task_id, &scope, &cursor],
                )?
                .is_some()
            }
        } else {
            false
        };
        if seen_next {
            return Err(AppError::new("CURSOR_STALLED", "收藏分页游标重复，已保留断点。"));
        }
        if has_more && items.is_empty() && input_folders.is_empty() && skipped_len == 0 {
            return Err(AppError::new("INVALID_RESPONSE", "收藏接口返回异常空页，进度未推进。"));
        }
        for c in &traversed {
            st.conn
                .execute("INSERT OR IGNORE INTO saved_cursors VALUES(?,?,?)", params![&task_id, &scope, c])
                .map_err(sql_err)?;
        }
        let incomplete = skipped_len > 0 || bool_of(input, "incomplete");
        let folder_id_str = task_folder.clone().unwrap_or_default();
        if incomplete {
            if task_stage == "folder" {
                st.conn
                    .execute(
                        "UPDATE saved_job_meta SET incomplete=1 WHERE taskId=? AND folderId=?",
                        params![&task_id, &folder_id_str],
                    )
                    .map_err(sql_err)?;
            } else {
                st.conn
                    .execute(
                        "UPDATE saved_task_meta SET incomplete=incomplete|? WHERE taskId=?",
                        params![if task_stage == "all" { 1 } else { 2 }, &task_id],
                    )
                    .map_err(sql_err)?;
            }
            if task_stage == "folder" {
                state_protect(st, &task_id, &account_id, local_folder_id.as_deref().unwrap_or(""))?;
            }
            if task_stage == "folders" {
                st.conn
                    .execute(
                        "UPDATE saved_folders SET seenRun=? WHERE accountId=?",
                        params![&task_id, &account_id],
                    )
                    .map_err(sql_err)?;
            }
        }
        let mut added = 0i64;
        let member_run: String = if task_stage == "folder" {
            query_opt(
                &st.conn,
                "SELECT coalesce(nullif(j.scanId,''),t.id) AS marker FROM saved_tasks t LEFT JOIN saved_job_meta j ON j.taskId=t.id AND j.folderId=? WHERE t.accountId=?",
                params![task_folder.as_deref().unwrap_or(""), &account_id],
            )?
            .and_then(|row| row["marker"].as_str().map(String::from))
            .unwrap_or_else(|| "manual".into())
        } else {
            String::new()
        };
        let folder_synced_at: i64 = if task_stage == "folder" {
            query_opt(
                &st.conn,
                "SELECT syncedAt FROM saved_folders WHERE accountId=? AND id=?",
                params![&account_id, local_folder_id.as_deref().unwrap_or("")],
            )?
            .and_then(|row| row["syncedAt"].as_i64())
            .unwrap_or(0)
        } else {
            0
        };
        let local_folder = local_folder_id.clone().unwrap_or_default();
        for work in &items {
            if write_work(st, &account_id, work, "favorite")? {
                added += 1;
            }
            let work_id = work["id"].as_str().unwrap_or("").to_string();
            if task_stage == "all" {
                st.conn
                    .execute(
                        "INSERT OR IGNORE INTO saved_item_scans(taskId,accountId,workId) VALUES(?,?,?)",
                        params![&task_id, &account_id, &work_id],
                    )
                    .map_err(sql_err)?;
            }
            if task_stage == "folder" {
                let member_override = query_opt(
                    &st.conn,
                    "SELECT desired,synced,updatedAt FROM favorite_member_overrides WHERE accountId=? AND folderId=? AND workId=?",
                    params![&account_id, &local_folder, &work_id],
                )?;
                let desired = member_override.as_ref().and_then(|m| m["desired"].as_i64()).unwrap_or(-1);
                let synced = member_override.as_ref().and_then(|m| m["synced"].as_i64()).unwrap_or(0);
                let updated_at = member_override.as_ref().and_then(|m| m["updatedAt"].as_i64()).unwrap_or(0);
                let stale_removal = desired == 0 && synced == 1 && updated_at > 0 && updated_at <= folder_synced_at;
                if desired == 0 && !stale_removal {
                    continue;
                }
                if stale_removal {
                    st.conn
                        .execute(
                            "DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=? AND workId=?",
                            params![&account_id, &local_folder, &work_id],
                        )
                        .map_err(sql_err)?;
                }
                st.conn
                    .execute(
                        "INSERT INTO saved_members VALUES(?,?,?,?) ON CONFLICT(accountId,folderId,workId) DO UPDATE SET seenRun=excluded.seenRun",
                        params![&account_id, &local_folder, &work_id, &task_id],
                    )
                    .map_err(sql_err)?;
                state_seen(st, &task_id, &account_id, &local_folder, &work_id, &member_run, desired == 1)?;
            }
        }
        for folder in &input_folders {
            let folder_remote = folder["id"].as_str().unwrap_or("").to_string();
            let linked = query_opt(
                &st.conn,
                "SELECT localId,localTitle,hiddenLocally FROM favorite_folder_links WHERE accountId=? AND remoteId=?",
                params![&account_id, &folder_remote],
            )?;
            if linked.as_ref().map(|l| l["hiddenLocally"].as_i64().unwrap_or(0) != 0).unwrap_or(false) {
                continue;
            }
            let local_id = linked
                .as_ref()
                .and_then(|l| l["localId"].as_str().map(String::from))
                .unwrap_or_else(|| folder_remote.clone());
            let title = linked
                .as_ref()
                .and_then(|l| l["localTitle"].as_str().map(String::from))
                .unwrap_or_else(|| folder["title"].as_str().unwrap_or("").to_string());
            st.conn
                .execute(
                    "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,?,?) ON CONFLICT(accountId,id) DO UPDATE SET title=excluded.title,remoteCount=excluded.remoteCount,seenRun=excluded.seenRun",
                    params![&account_id, &local_id, &title, folder["remoteCount"].as_i64().unwrap_or(0), &task_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,hiddenLocally)
            VALUES(?,?,?,0,?,0,0)
            ON CONFLICT(accountId,localId) DO UPDATE SET remoteId=excluded.remoteId,localOnly=0,isPrivate=excluded.isPrivate",
                    params![&account_id, &local_id, &folder_remote, if bool_of(folder, "private") { 1 } else { 0 }],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO saved_jobs(taskId,folderId,position) VALUES(?,?,(SELECT count(*) FROM saved_jobs WHERE taskId=?))",
                    params![&task_id, &folder_remote, &task_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO saved_job_meta(taskId,folderId,scanId) VALUES(?,?,?)",
                    params![&task_id, &folder_remote, uuid_v4()],
                )
                .map_err(sql_err)?;
        }
        let received = input.get("received").and_then(Value::as_i64).unwrap_or(items.len() as i64);
        st.conn
            .execute(
                "UPDATE saved_tasks SET cursor=?,pages=pages+1,received=received+?,added=added+?,reason=NULL,errorCode=NULL,updatedAt=? WHERE id=?",
                params![&cursor, received, added, now_ms(), &task_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE saved_task_meta SET skipped=skipped+? WHERE taskId=?",
                params![skipped_len, &task_id],
            )
            .map_err(sql_err)?;
        if !has_more {
            if task_stage == "all" {
                let incomplete_meta = reader_meta(&st.conn, &task_id).map_err(sql_err)?.0;
                if bool_of(input, "syncFavorites") && incomplete_meta & 1 == 0 {
                    mirror_favorites(st, &account_id, &task_id)?;
                }
                st.conn
                    .execute("DELETE FROM saved_item_scans WHERE taskId=?", [&task_id])
                    .map_err(sql_err)?;
                st.conn
                    .execute("UPDATE saved_tasks SET stage='folders',cursor='0' WHERE id=?", [&task_id])
                    .map_err(sql_err)?;
            } else {
                if task_stage == "folders" {
                    let incomplete_meta = reader_meta(&st.conn, &task_id).map_err(sql_err)?.0;
                    if incomplete_meta & 2 == 0 {
                        st.conn
                            .execute(
                                "DELETE FROM saved_folders WHERE accountId=? AND seenRun<>?
                  AND id NOT IN (SELECT localId FROM favorite_folder_links WHERE accountId=? AND localOnly=1)
                  AND id NOT IN (SELECT folderId FROM favorite_write_ops WHERE accountId=? AND folderId<>'')",
                                params![&account_id, &task_id, &account_id, &account_id],
                            )
                            .map_err(sql_err)?;
                    }
                    st.conn
                        .execute(
                            "DELETE FROM favorite_folder_links WHERE accountId=? AND localOnly=0 AND hiddenLocally=0 AND localId NOT IN (SELECT id FROM saved_folders WHERE accountId=?)",
                            params![&account_id, &account_id],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "DELETE FROM saved_jobs WHERE taskId=? AND NOT EXISTS(
                SELECT 1 FROM saved_folders f LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
                WHERE f.accountId=? AND coalesce(l.remoteId,f.id)=saved_jobs.folderId)",
                            params![&task_id, &account_id],
                        )
                        .map_err(sql_err)?;
                } else {
                    let meta = query_opt(
                        &st.conn,
                        "SELECT incomplete,emptyConfirm FROM saved_job_meta WHERE taskId=? AND folderId=?",
                        params![&task_id, &folder_id_str],
                    )?;
                    let meta_incomplete = meta.as_ref().and_then(|m| m["incomplete"].as_i64()).unwrap_or(0);
                    let meta_empty_confirm = meta.as_ref().and_then(|m| m["emptyConfirm"].as_i64()).unwrap_or(0);
                    let cloud_visible: i64 = query_opt(
                        &st.conn,
                        "SELECT count(*) AS total FROM saved_members m
                  JOIN works w ON w.id=m.workId
                  WHERE m.accountId=? AND m.folderId=? AND w.unavailableAt IS NULL
                    AND NOT EXISTS(SELECT 1 FROM favorite_member_overrides o
                      WHERE o.accountId=m.accountId AND o.folderId=m.folderId AND o.workId=m.workId AND o.desired=1)",
                        params![&account_id, &local_folder],
                    )?
                    .and_then(|r| r["total"].as_i64())
                    .unwrap_or(0);
                    let task_cursor_now = found["cursor"].as_str().unwrap_or("");
                    let empty_page = task_cursor_now == "0"
                        && items.is_empty()
                        && skipped_len == 0
                        && !bool_of(input, "incomplete");
                    if empty_page {
                        if cloud_visible > 0 && meta_empty_confirm == 0 {
                            st.conn
                                .execute(
                                    "UPDATE saved_job_meta SET incomplete=1,emptyConfirm=1 WHERE taskId=? AND folderId=?",
                                    params![&task_id, &folder_id_str],
                                )
                                .map_err(sql_err)?;
                        } else {
                            st.conn
                                .execute(
                                    "UPDATE saved_job_meta SET incomplete=0,emptyConfirm=0 WHERE taskId=? AND folderId=?",
                                    params![&task_id, &folder_id_str],
                                )
                                .map_err(sql_err)?;
                        }
                    } else {
                        st.conn
                            .execute(
                                "UPDATE saved_job_meta SET emptyConfirm=0 WHERE taskId=? AND folderId=?",
                                params![&task_id, &folder_id_str],
                            )
                            .map_err(sql_err)?;
                    }
                    let dirty: i64 = query_opt(
                        &st.conn,
                        "SELECT incomplete FROM saved_job_meta WHERE taskId=? AND folderId=?",
                        params![&task_id, &folder_id_str],
                    )?
                    .and_then(|r| r["incomplete"].as_i64())
                    .unwrap_or(0);
                    if dirty != 0 {
                        state_protect(st, &task_id, &account_id, &local_folder)?;
                    }
                    if dirty == 0 {
                        st.conn
                            .execute(
                                "DELETE FROM favorite_member_overrides
                  WHERE accountId=? AND folderId=? AND desired=1 AND synced=1
                    AND updatedAt>0 AND updatedAt<=?
                    AND workId NOT IN (
                      SELECT workId FROM saved_scan_members WHERE taskId=? AND folderId=? AND scanId=?
                    )",
                                params![&account_id, &local_folder, folder_synced_at, &task_id, &local_folder, &member_run],
                            )
                            .map_err(sql_err)?;
                        st.conn
                            .execute(
                                "INSERT INTO saved_members(accountId,folderId,workId,seenRun)
                  SELECT o.accountId,o.folderId,o.workId,? FROM favorite_member_overrides o
                  JOIN saved_items i ON i.accountId=o.accountId AND i.workId=o.workId
                  WHERE o.accountId=? AND o.folderId=? AND o.desired=1
                  ON CONFLICT(accountId,folderId,workId) DO UPDATE SET seenRun=excluded.seenRun",
                                params![&task_id, &account_id, &local_folder],
                            )
                            .map_err(sql_err)?;
                        state_import_manual(st, &task_id)?;
                        st.conn
                            .execute(
                                "DELETE FROM saved_members WHERE accountId=? AND folderId=?
                  AND NOT EXISTS(SELECT 1 FROM saved_scan_members s WHERE s.taskId=? AND s.accountId=saved_members.accountId AND s.folderId=saved_members.folderId AND s.workId=saved_members.workId AND (s.scanId=? OR s.manual=1))
                  AND NOT EXISTS(SELECT 1 FROM works w WHERE w.id=saved_members.workId AND w.unavailableAt IS NOT NULL)",
                                params![&account_id, &local_folder, &task_id, &member_run],
                            )
                            .map_err(sql_err)?;
                        st.conn
                            .execute(
                                "UPDATE saved_folders SET syncedAt=? WHERE accountId=? AND id=?",
                                params![now_ms(), &account_id, &local_folder],
                            )
                            .map_err(sql_err)?;
                    }
                    st.conn
                        .execute(
                            "UPDATE saved_job_meta SET deferred=?,reason=?,errorCode=? WHERE taskId=? AND folderId=?",
                            params![
                                if dirty != 0 { 1 } else { 0 },
                                if dirty != 0 { Some("本轮存在异常条目或空页，旧分类保留，等待复查。") } else { None },
                                if dirty != 0 { Some("INCOMPLETE_FOLDER") } else { None },
                                &task_id,
                                &folder_id_str,
                            ],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "UPDATE saved_jobs SET completed=?,cursor=? WHERE taskId=? AND folderId=?",
                            params![if dirty != 0 { 0 } else { 1 }, &cursor, &task_id, &folder_id_str],
                        )
                        .map_err(sql_err)?;
                }
                advance(st, &task_id)?;
            }
        } else if task_stage == "folder" {
            st.conn
                .execute(
                    "UPDATE saved_jobs SET cursor=? WHERE taskId=? AND folderId=?",
                    params![&cursor, &task_id, &folder_id_str],
                )
                .map_err(sql_err)?;
        }
        state_touch(st, &task_id)?;
        Ok(task(st, &account_id, "sync")?.unwrap_or(Value::Null))
    })
}

pub fn call(st: &mut Storage, method: &str, input: &Value) -> Result<Value, AppError> {
    match method {
        "favoritesTask" => {
            let account_id = s(input, "accountId")?;
            let mode = input.get("mode").and_then(Value::as_str).unwrap_or("sync");
            Ok(task(st, account_id, mode)?.unwrap_or(Value::Null))
        }
        "favoritesStart" => start(st, input),
        "favoritesDefer" => defer(st, input),
        "favoritesUpdate" => {
            let account_id = s(input, "accountId")?.to_string();
            let task_id = s(input, "taskId")?.to_string();
            let status = s(input, "status")?.to_string();
            let reason = input
                .get("reason")
                .and_then(Value::as_str)
                .map(String::from);
            let error_code = input
                .get("errorCode")
                .and_then(Value::as_str)
                .map(String::from);
            let mode = input
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("sync")
                .to_string();
            update(
                st,
                &account_id,
                &task_id,
                &status,
                reason.as_deref(),
                error_code.as_deref(),
                &mode,
            )
        }
        "favoritesSave" => save(st, input),
        _ => Err(AppError::invalid_input()),
    }
}
