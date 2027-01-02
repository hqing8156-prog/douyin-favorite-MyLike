//! Unlike task read surface (`unlikeTask`, `unlikeHistory`, `unlikeItems`).
//! Mutations are tracked in the S2 handoff backlog.

use crate::{query_int, query_opt, query_rows, s, sql_err, Storage};
use mylike_core::AppError;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

fn task(st: &Storage, account_id: &str, task_id: Option<&str>) -> Result<Option<Value>, AppError> {
    let row = match task_id {
        Some(id) => query_opt(
            &st.conn,
            "SELECT * FROM unlike_tasks WHERE accountId=? AND id=? ORDER BY createdAt DESC,rowid DESC LIMIT 1",
            params![account_id, id],
        )?,
        None => query_opt(
            &st.conn,
            "SELECT * FROM unlike_tasks WHERE accountId=? ORDER BY createdAt DESC,rowid DESC LIMIT 1",
            [account_id],
        )?,
    };
    let Some(row) = row else {
        if task_id.is_some() {
            return Err(AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"));
        }
        return Ok(None);
    };
    let id = row["id"].as_str().unwrap_or("").to_string();
    let counts = query_rows(
        &st.conn,
        "SELECT status,count(*) AS n FROM unlike_items WHERE taskId=? GROUP BY status",
        [&id],
    )?;
    let mut task = row;
    if let Value::Object(map) = &mut task {
        map.insert("total".into(), json!(0));
        for key in ["pending", "inflight", "success", "failed", "unknown"] {
            map.insert(key.into(), json!(0));
        }
        let mut total = 0i64;
        for c in counts {
            let status = c["status"].as_str().unwrap_or("");
            let n = c["n"].as_i64().unwrap_or(0);
            if ["pending", "inflight", "success", "failed", "unknown"].contains(&status) {
                map.insert(status.to_string(), json!(n));
            }
            total += n;
        }
        map.insert("total".into(), json!(total));
    }
    Ok(Some(task))
}

pub fn unlike_task(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let task_id = input.get("taskId").and_then(Value::as_str);
    Ok(task(st, account_id, task_id)?.unwrap_or(Value::Null))
}

pub fn unlike_history(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let ids = query_rows(
        &st.conn,
        "SELECT id FROM unlike_tasks WHERE accountId=? ORDER BY createdAt DESC,rowid DESC LIMIT 50",
        [account_id],
    )?;
    let mut out = Vec::new();
    for row in ids {
        if let Some(id) = row["id"].as_str() {
            if let Some(t) = task(st, account_id, Some(id))? {
                out.push(t);
            }
        }
    }
    Ok(Value::Array(out))
}

pub fn unlike_items(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let task_id = s(input, "taskId")?;
    let Some(found) = task(st, account_id, Some(task_id))? else {
        return Err(AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"));
    };
    let id = found["id"].as_str().unwrap_or("").to_string();
    let issues_only = input
        .get("issuesOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)?;
    let offset = input
        .get("offset")
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)?;
    let sql = if issues_only {
        "SELECT position,workId,title,status,reason,errorCode FROM unlike_items WHERE taskId=? AND status IN ('failed','unknown') ORDER BY position LIMIT ? OFFSET ?"
    } else {
        "SELECT position,workId,title,status,reason,errorCode FROM unlike_items WHERE taskId=? ORDER BY position LIMIT ? OFFSET ?"
    };
    let items = query_rows(&st.conn, sql, params![&id, limit, offset])?;
    let total = if issues_only {
        query_int(
            &st.conn,
            "SELECT count(*) AS n FROM unlike_items WHERE taskId=? AND status IN ('failed','unknown')",
            [&id],
        )?
    } else {
        found["total"].as_i64().unwrap_or(0)
    };
    Ok(json!({ "items": items, "total": total }))
}

#[allow(dead_code)]
fn _quiet(st: &Storage, sql: &str) -> Result<Option<i64>, AppError> {
    st.conn
        .query_row(sql, [], |r| r.get(0))
        .optional()
        .map_err(sql_err)
}

// ---------------------------------------------------------------------------
// Write surface (`unlikeCreate/Update/Next/Reserve/Finish/Skip/DropUnsynced/Resolve`)
// ---------------------------------------------------------------------------

fn item(st: &Storage, account_id: &str, task_id: &str, work_id: &str) -> Result<Value, AppError> {
    task(st, account_id, Some(task_id))?;
    let row = query_opt(
        &st.conn,
        "SELECT * FROM unlike_items WHERE taskId=? AND workId=?",
        params![task_id, work_id],
    )?;
    row.ok_or_else(|| AppError::new("WORK_NOT_FOUND", "作品不属于这个任务。"))
}

fn delete_orphan_work(st: &Storage, work_id: &str) -> Result<(), AppError> {
    st.conn
        .execute(
            "DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM playback_items WHERE workId=?) AND NOT EXISTS(SELECT 1 FROM saved_items WHERE workId=?)",
            params![work_id, work_id, work_id, work_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn remove_work(
    st: &Storage,
    account_id: &str,
    work_id: &str,
    source: &str,
) -> Result<(), AppError> {
    if source == "favorites" {
        st.conn
            .execute(
                "UPDATE saved_folders SET remoteCount=max(0,remoteCount-1) WHERE accountId=? AND id IN (SELECT folderId FROM saved_members WHERE accountId=? AND workId=?)",
                params![account_id, account_id, work_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "DELETE FROM favorite_member_overrides WHERE accountId=? AND workId=?",
                params![account_id, work_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "DELETE FROM favorite_write_ops WHERE accountId=? AND workId=?",
                params![account_id, work_id],
            )
            .map_err(sql_err)?;
    }
    let table = if source == "favorites" {
        "saved_items"
    } else {
        "account_items"
    };
    st.conn
        .execute(
            &format!("DELETE FROM {table} WHERE accountId=? AND workId=?"),
            params![account_id, work_id],
        )
        .map_err(sql_err)?;
    delete_orphan_work(st, work_id)
}

fn remove_local(st: &Storage, account_id: &str, work_id: &str) -> Result<(), AppError> {
    for sql in [
        "DELETE FROM favorite_default_overrides WHERE accountId=? AND workId=?",
        "DELETE FROM favorite_member_overrides WHERE accountId=? AND workId=?",
        "DELETE FROM favorite_write_ops WHERE accountId=? AND workId=?",
        "DELETE FROM saved_items WHERE accountId=? AND workId=?",
    ] {
        st.conn
            .execute(sql, params![account_id, work_id])
            .map_err(sql_err)?;
    }
    delete_orphan_work(st, work_id)
}

fn has_unresolved(
    st: &Storage,
    account_id: &str,
    work_id: &str,
    source: &str,
) -> Result<bool, AppError> {
    let found = query_opt(
        &st.conn,
        "SELECT 1 FROM unlike_items i JOIN unlike_tasks t ON t.id=i.taskId WHERE t.accountId=? AND i.workId=? AND t.source=? AND i.status IN ('unknown','inflight')",
        params![account_id, work_id, source],
    )?;
    Ok(found.is_some())
}

fn unlike_create(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let id = s(input, "id")?.to_string();
    let mode = s(input, "mode")?.to_string();
    let source = input
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("likes")
        .to_string();
    let work_ids: Vec<String> = input
        .get("workIds")
        .and_then(Value::as_array)
        .ok_or_else(AppError::invalid_input)?
        .iter()
        .filter_map(|v| v.as_str().map(String::from))
        .collect();
    st.tx(|st| {
        if source != "likes" && source != "favorites" {
            return Err(AppError::new("INVALID_TARGETS", "不支持的操作来源。"));
        }
        let table = if source == "favorites" { "saved_items" } else { "account_items" };
        let remote: Option<String> = st
            .conn
            .query_row("SELECT remoteId FROM accounts WHERE id=?", [&account_id], |r| r.get(0))
            .optional()
            .map_err(sql_err)?
            .flatten();
        let Some(remote_id) = remote.filter(|v| !v.is_empty()) else {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验当前账号身份。"));
        };
        let running = query_opt(
            &st.conn,
            "SELECT 1 FROM unlike_tasks WHERE accountId=? AND status='running'",
            [&account_id],
        )?;
        if running.is_some() {
            return Err(AppError::new("BUSY", "已有取消点赞或收藏任务正在运行。"));
        }
        let mut ids: Vec<String> = Vec::new();
        for id in work_ids {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        if ids.is_empty() || ids.len() > 1000 || (mode == "single" && ids.len() != 1) {
            return Err(AppError::new("INVALID_TARGETS", "单条操作只能选择一条；批量操作一次最多 1000 条。"));
        }
        let mut rows: Vec<(String, String)> = Vec::new();
        for work_id in &ids {
            if has_unresolved(st, &account_id, work_id, &source)? {
                return Err(AppError::new(
                    "UNRESOLVED_WRITE",
                    "所选作品存在结果未知的历史请求，请先到任务详情重新核验。",
                ));
            }
            let origin = if source == "favorites" { " AND a.origin='favorite'" } else { "" };
            let sql = format!(
                "SELECT w.title FROM works w JOIN {table} a ON a.workId=w.id WHERE a.accountId=? AND w.id=?{origin}"
            );
            let found = query_opt(&st.conn, &sql, params![&account_id, work_id])?;
            let Some(row) = found else {
                let imported = source == "favorites"
                    && query_opt(
                        &st.conn,
                        "SELECT 1 FROM saved_items WHERE accountId=? AND workId=?",
                        params![&account_id, work_id],
                    )?
                    .is_some();
                return Err(AppError::new(
                    "WORK_NOT_FOUND",
                    if imported {
                        "所选作品是从合集导入的，并没有收藏到抖音，无法取消收藏。"
                    } else {
                        "部分作品已不在当前本地列表，请刷新选择。"
                    },
                ));
            };
            rows.push((work_id.clone(), row["title"].as_str().unwrap_or("").to_string()));
        }
        let now = crate::now_ms();
        st.conn
            .execute(
                "INSERT INTO unlike_tasks(id,accountId,mode,remoteId,status,reason,errorCode,createdAt,updatedAt,source) VALUES(?,?,?,?,'running',NULL,NULL,?,?,?)",
                params![&id, &account_id, &mode, &remote_id, now, now, &source],
            )
            .map_err(sql_err)?;
        for (index, (work_id, title)) in rows.iter().enumerate() {
            st.conn
                .execute(
                    "INSERT INTO unlike_items VALUES(?,?,?,?,'pending',NULL,NULL,?)",
                    params![&id, index as i64, work_id, title, now],
                )
                .map_err(sql_err)?;
        }
        Ok(task(st, &account_id, Some(&id))?.unwrap_or(Value::Null))
    })
}

fn unlike_update(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let status = s(input, "status")?.to_string();
    let reason = input.get("reason").and_then(Value::as_str);
    let error_code = input.get("errorCode").and_then(Value::as_str);
    let found = task(st, &account_id, Some(&task_id))?
        .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
    if status == "running" {
        let remote: Option<String> = st
            .conn
            .query_row(
                "SELECT remoteId FROM accounts WHERE id=?",
                [&account_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?
            .flatten();
        if remote.as_deref() != found["remoteId"].as_str() {
            return Err(AppError::new(
                "IDENTITY_MISMATCH",
                "任务账号身份发生变化，不能继续。",
            ));
        }
        if found["pending"].as_i64().unwrap_or(0) == 0 {
            return Err(AppError::new(
                "NO_PENDING",
                "没有未发送项；结果未知项需要单独核验。",
            ));
        }
        let other = query_opt(
            &st.conn,
            "SELECT 1 FROM unlike_tasks WHERE accountId=? AND id<>? AND status='running'",
            params![&account_id, &task_id],
        )?;
        if other.is_some() {
            return Err(AppError::new("BUSY", "请先停止当前任务。"));
        }
    }
    st.conn
        .execute(
            "UPDATE unlike_tasks SET status=?,reason=?,errorCode=?,updatedAt=? WHERE id=?",
            params![&status, reason, error_code, crate::now_ms(), &task_id],
        )
        .map_err(sql_err)?;
    Ok(task(st, &account_id, Some(&task_id))?.unwrap_or(Value::Null))
}

fn unlike_next(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let task_id = s(input, "taskId")?;
    let found = task(st, account_id, Some(task_id))?
        .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
    if found["status"].as_str() != Some("running") {
        return Ok(Value::Null);
    }
    let favorites = found["source"].as_str() == Some("favorites");
    let table = if favorites {
        "saved_items"
    } else {
        "account_items"
    };
    let platform_seen = if favorites { "0" } else { "a.platformSeen" };
    let sql = format!(
        "SELECT i.*,{platform_seen} AS platformSeen FROM unlike_items i LEFT JOIN {table} a ON a.accountId=? AND a.workId=i.workId WHERE i.taskId=? AND i.status='pending' ORDER BY i.position LIMIT 1"
    );
    let id = found["id"].as_str().unwrap_or("");
    let row = query_opt(&st.conn, &sql, params![account_id, id])?;
    Ok(match row {
        Some(mut result) => {
            let seen = result["platformSeen"].as_i64() == Some(1);
            if let Value::Object(map) = &mut result {
                map.insert("platformSeen".into(), Value::Bool(seen));
            }
            result
        }
        None => Value::Null,
    })
}

fn unlike_reserve(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let work_id = s(input, "workId")?.to_string();
    st.tx(|st| {
        let found = task(st, &account_id, Some(&task_id))?
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
        let row = item(st, &account_id, &task_id, &work_id)?;
        let favorites = found["source"].as_str() == Some("favorites");
        let table = if favorites { "saved_items" } else { "account_items" };
        if found["status"].as_str() != Some("running") || row["status"].as_str() != Some("pending") {
            return Err(AppError::new("TASK_CHANGED", "任务或目标状态已变化，未发送请求。"));
        }
        let remote: Option<String> = st
            .conn
            .query_row("SELECT remoteId FROM accounts WHERE id=?", [&account_id], |r| r.get(0))
            .optional()
            .map_err(sql_err)?
            .flatten();
        if remote.as_deref() != found["remoteId"].as_str() {
            return Err(AppError::new("IDENTITY_MISMATCH", "操作账号身份已变化。"));
        }
        let origin = if favorites { " AND origin='favorite'" } else { "" };
        let exists = query_opt(
            &st.conn,
            &format!("SELECT 1 FROM {table} WHERE accountId=? AND workId=?{origin}"),
            params![&account_id, &work_id],
        )?;
        if exists.is_none() {
            return Err(AppError::new("WORK_NOT_FOUND", "作品已从本地列表移除，未发送请求。"));
        }
        let source = found["source"].as_str().unwrap_or("likes");
        if has_unresolved(st, &account_id, &work_id, source)? {
            return Err(AppError::new("UNRESOLVED_WRITE", "历史请求结果未知，未重复发送。"));
        }
        st.conn
            .execute(
                "UPDATE unlike_items SET status='inflight',reason=NULL,errorCode=NULL,updatedAt=? WHERE taskId=? AND workId=?",
                params![crate::now_ms(), &task_id, &work_id],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    })
}

fn unlike_finish(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let work_id = s(input, "workId")?.to_string();
    let status = s(input, "status")?.to_string();
    let reason = input.get("reason").and_then(Value::as_str);
    let error_code = input.get("errorCode").and_then(Value::as_str);
    st.tx(|st| {
        let row = item(st, &account_id, &task_id, &work_id)?;
        if row["status"].as_str() != Some("inflight") {
            return Err(AppError::new("TASK_CHANGED", "此请求结果已保存，不能覆盖。"));
        }
        st.conn
            .execute(
                "UPDATE unlike_items SET status=?,reason=?,errorCode=?,updatedAt=? WHERE taskId=? AND workId=?",
                params![&status, reason, error_code, crate::now_ms(), &task_id, &work_id],
            )
            .map_err(sql_err)?;
        if status == "success" {
            let found = task(st, &account_id, Some(&task_id))?
                .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
            let source = found["source"].as_str().unwrap_or("likes").to_string();
            remove_work(st, &account_id, &work_id, &source)?;
        }
        Ok(task(st, &account_id, Some(&task_id))?.unwrap_or(Value::Null))
    })
}

fn unlike_skip(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let work_id = s(input, "workId")?.to_string();
    let reason = s(input, "reason")?.to_string();
    st.tx(|st| {
        let found = task(st, &account_id, Some(&task_id))?
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
        let row = item(st, &account_id, &task_id, &work_id)?;
        if found["source"].as_str() != Some("favorites")
            || found["status"].as_str() != Some("running")
            || row["status"].as_str() != Some("pending")
        {
            return Err(AppError::new("TASK_CHANGED", "条目已变化，不能覆盖已发送的请求。"));
        }
        st.conn
            .execute(
                "UPDATE unlike_items SET status='failed',errorCode='ITEM_SKIPPED',reason=?,updatedAt=? WHERE taskId=? AND workId=?",
                params![&reason, crate::now_ms(), &task_id, &work_id],
            )
            .map_err(sql_err)?;
        Ok(task(st, &account_id, Some(&task_id))?.unwrap_or(Value::Null))
    })
}

fn unlike_drop_unsynced(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let work_id = s(input, "workId")?.to_string();
    let reason = s(input, "reason")?.to_string();
    st.tx(|st| {
        let found = task(st, &account_id, Some(&task_id))?
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
        let row = item(st, &account_id, &task_id, &work_id)?;
        if found["source"].as_str() != Some("favorites")
            || found["status"].as_str() != Some("running")
            || row["status"].as_str() != Some("pending")
        {
            return Err(AppError::new("TASK_CHANGED", "任务或目标状态已变化，未移除本地记录。"));
        }
        let unsynced = query_opt(
            &st.conn,
            "SELECT 1 FROM favorite_default_overrides WHERE accountId=? AND workId=? AND synced=0
             UNION ALL
             SELECT 1 FROM favorite_write_ops WHERE accountId=? AND workId=? AND kind='favorite-add'
             LIMIT 1",
            params![&account_id, &work_id, &account_id, &work_id],
        )?;
        let confirmed = query_opt(
            &st.conn,
            "SELECT 1 FROM favorite_default_overrides WHERE accountId=? AND workId=? AND synced=1
             UNION ALL
             SELECT 1 FROM favorite_member_overrides WHERE accountId=? AND workId=? AND synced=1
             UNION ALL
             SELECT 1 FROM saved_scan_members WHERE accountId=? AND workId=? AND scanId<>''
             LIMIT 1",
            params![&account_id, &work_id, &account_id, &work_id, &account_id, &work_id],
        )?;
        if unsynced.is_none() || confirmed.is_some() {
            return Ok(json!({ "removed": false }));
        }
        st.conn
            .execute(
                "UPDATE unlike_items SET status='success',reason=?,errorCode=NULL,updatedAt=? WHERE taskId=? AND workId=?",
                params![&reason, crate::now_ms(), &task_id, &work_id],
            )
            .map_err(sql_err)?;
        remove_local(st, &account_id, &work_id)?;
        Ok(json!({ "removed": true }))
    })
}

fn unlike_resolve(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let work_id = s(input, "workId")?.to_string();
    let liked = crate::bool_of(input, "liked");
    st.tx(|st| {
        let found = task(st, &account_id, Some(&task_id))?
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
        let favorites = found["source"].as_str() == Some("favorites");
        let label = if favorites { "收藏" } else { "点赞" };
        let row = item(st, &account_id, &task_id, &work_id)?;
        if row["status"].as_str() != Some("unknown") {
            return Err(AppError::new("TASK_CHANGED", "此条目已不处于结果未知状态。"));
        }
        let status = if liked { "failed" } else { "success" };
        let reason = if liked {
            format!("已核验仍为{label}；如需再次操作，请重新选择并确认。")
        } else {
            format!("已核验当前未{label}，已同步移除本地条目。")
        };
        let error_code = if liked {
            Some(if favorites { "VERIFIED_COLLECTED" } else { "VERIFIED_LIKED" })
        } else {
            None
        };
        st.conn
            .execute(
                "UPDATE unlike_items SET status=?,reason=?,errorCode=?,updatedAt=? WHERE taskId=? AND workId=?",
                params![status, &reason, error_code, crate::now_ms(), &task_id, &work_id],
            )
            .map_err(sql_err)?;
        if !liked {
            let source = found["source"].as_str().unwrap_or("likes").to_string();
            remove_work(st, &account_id, &work_id, &source)?;
        }
        let resolved = task(st, &account_id, Some(&task_id))?
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在或账号已变化。"))?;
        let resolved_unknown = resolved["unknown"].as_i64().unwrap_or(0);
        let resolved_inflight = resolved["inflight"].as_i64().unwrap_or(0);
        if resolved_unknown == 0 && resolved_inflight == 0 {
            let pending = resolved["pending"].as_i64().unwrap_or(0);
            let failed = resolved["failed"].as_i64().unwrap_or(0);
            let task_status = found["status"].as_str().unwrap_or("");
            let status_out = if pending != 0 {
                if task_status == "stopped" { "stopped" } else { "paused" }
            } else {
                "completed"
            };
            let reason_out = if pending != 0 {
                "检查已完成，可以继续处理剩余内容。"
            } else if failed != 0 {
                "检查已完成，部分操作未完成；如需再次操作，请重新选择并确认。"
            } else {
                "检查已完成，操作结果已保存。"
            };
            st.conn
                .execute(
                    "UPDATE unlike_tasks SET status=?,errorCode=NULL,reason=?,updatedAt=? WHERE id=? AND accountId=?",
                    params![status_out, reason_out, crate::now_ms(), &task_id, &account_id],
                )
                .map_err(sql_err)?;
        }
        Ok(task(st, &account_id, Some(&task_id))?.unwrap_or(Value::Null))
    })
}

pub fn call(st: &mut Storage, method: &str, input: &Value) -> Result<Value, AppError> {
    match method {
        "unlikeTask" => unlike_task(st, input),
        "unlikeHistory" => unlike_history(st, input),
        "unlikeItems" => unlike_items(st, input),
        "unlikeCreate" => unlike_create(st, input),
        "unlikeUpdate" => unlike_update(st, input),
        "unlikeNext" => unlike_next(st, input),
        "unlikeReserve" => unlike_reserve(st, input),
        "unlikeFinish" => unlike_finish(st, input),
        "unlikeSkip" => unlike_skip(st, input),
        "unlikeDropUnsynced" => unlike_drop_unsynced(st, input),
        "unlikeResolve" => unlike_resolve(st, input),
        _ => Err(AppError::invalid_input()),
    }
}
