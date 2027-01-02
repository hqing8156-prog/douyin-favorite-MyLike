//! Like-collection task (`startCollection`, `updateCollection`, `saveCollectionPage`).

use crate::{bool_of, now_ms, opt_i64, opt_s, query_opt, query_rows, s, sql_err, Storage};
use mylike_core::AppError;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

fn tail_cursor(st: &Storage, account_id: &str) -> Result<Option<String>, AppError> {
    let value: Option<String> = st
        .conn
        .query_row(
            "SELECT value FROM settings WHERE key=?",
            [format!("collectionTail:{account_id}")],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_err)?;
    Ok(value.filter(|v| (1..=30).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_digit())))
}

fn saved_checkpoint(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let row = query_opt(
        &st.conn,
        "SELECT cursor,hasMore FROM checkpoints WHERE accountId=?",
        [s(input, "accountId")?],
    )?;
    Ok(match row {
        Some(v) => {
            json!({ "cursor": v["cursor"], "hasMore": v["hasMore"].as_i64().unwrap_or(0) != 0 })
        }
        None => Value::Null,
    })
}

fn task_for(st: &Storage, account_id: &str, task_id: &str) -> Result<Value, AppError> {
    let task = st.collection_task(account_id)?;
    match task {
        Some(t) if t["id"].as_str() == Some(task_id) => Ok(t),
        _ => Err(AppError::new("TASK_CHANGED", "任务已变化，请刷新后重试。")),
    }
}

fn start_collection(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let id = s(input, "id")?.to_string();
    let mode = s(input, "mode")?.to_string();
    let origin_input = input.get("origin").and_then(Value::as_str);
    st.tx(|st| {
        st.account_row(&account_id)?;
        let previous = st.collection_task(&account_id)?;
        if previous.as_ref().and_then(|p| p["status"].as_str()) == Some("running") {
            return Err(AppError::new("BUSY", "采集任务正在运行。"));
        }
        let tail = if mode == "recheck" { tail_cursor(st, &account_id)? } else { None };
        if mode == "recheck" {
            if let Some(prev) = &previous {
                if prev["status"].as_str() != Some("completed") {
                    return Err(AppError::new("TASK_INCOMPLETE", "请先完成当前任务，再复查末尾。"));
                }
            }
            let checkpoint = saved_checkpoint(st, &json!({ "accountId": account_id }))?;
            if checkpoint["hasMore"].as_bool() == Some(true) {
                return Err(AppError::new("TASK_INCOMPLETE", "请先继续历史采集，再复查末尾。"));
            }
            if tail.is_none() {
                return Err(AppError::new("NO_CHECKPOINT", "当前没有可复查的末尾记录。"));
            }
        }
        if mode == "incremental"
            && previous.as_ref().map(|p| p["phase"].as_str() == Some("head") && p["status"].as_str() != Some("completed")).unwrap_or(false)
        {
            let prev = previous.unwrap();
            st.conn
                .execute(
                    "UPDATE collection_tasks SET mode='incremental',status='running',reason=NULL,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?",
                    params![now_ms(), &account_id, s(&prev, "id")?],
                )
                .map_err(sql_err)?;
            return Ok(st.collection_task(&account_id)?.unwrap_or(Value::Null));
        }
        if mode == "update" {
            if let Some(prev) = &previous {
                if prev["status"].as_str() != Some("completed") {
                    return Err(AppError::new("TASK_INCOMPLETE", "请继续未完成任务，或使用更新检查新增。"));
                }
            }
        }
        let mut saved = saved_checkpoint(st, &json!({ "accountId": account_id }))?;
        if mode == "incremental"
            && previous.as_ref().map(|p| p["phase"].as_str() == Some("backfill") && p["status"].as_str() != Some("completed")).unwrap_or(false)
        {
            let prev = previous.as_ref().unwrap();
            st.conn
                .execute(
                    "INSERT INTO checkpoints VALUES(?,?,1) ON CONFLICT(accountId) DO UPDATE SET cursor=excluded.cursor,hasMore=1",
                    params![&account_id, s(prev, "cursor")?],
                )
                .map_err(sql_err)?;
            saved = json!({ "cursor": prev["cursor"], "hasMore": true });
        }
        let saved_has_more = saved["hasMore"].as_bool().unwrap_or(false);
        let resume_backfill = mode == "update"
            && previous.as_ref().and_then(|p| p["mode"].as_str()) == Some("incremental")
            && saved_has_more;
        let head = mode == "incremental" || (mode == "update" && !saved.is_null() && !resume_backfill);
        st.conn
            .execute("DELETE FROM collection_tasks WHERE accountId=?", [&account_id])
            .map_err(sql_err)?;
        if mode == "full" {
            crate::query::liked_order::clear_liked_order_tail_extra(&st.conn, &account_id)?;
        }
        let origin = if mode == "full" && matches!(origin_input, Some("like-order") | Some("rescan")) {
            origin_input
        } else {
            None
        };
        if let Some(origin) = origin {
            st.conn
                .execute(
                    "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    params![format!("collectionOrigin:{account_id}"), origin],
                )
                .map_err(sql_err)?;
        } else {
            st.conn
                .execute("DELETE FROM settings WHERE key=?", [format!("collectionOrigin:{account_id}")])
                .map_err(sql_err)?;
        }
        let prev_cursor = previous.as_ref().and_then(|p| p["cursor"].as_str().map(String::from));
        let cursor = match tail {
            Some(t) => t,
            None => {
                if resume_backfill {
                    prev_cursor.clone().unwrap_or_else(|| "0".into())
                } else {
                    "0".into()
                }
            }
        };
        let backfill_cursor: Option<String> = if mode != "full" && saved_has_more {
            saved["cursor"].as_str().map(String::from)
        } else {
            None
        };
        st.conn
            .execute(
                "INSERT INTO collection_tasks(accountId,id,mode,phase,status,cursor,backfillCursor,updatedAt) VALUES(?,?,?,?,?,?,?,?)",
                params![
                    &account_id,
                    &id,
                    &mode,
                    if head { "head" } else { "backfill" },
                    "running",
                    &cursor,
                    backfill_cursor,
                    now_ms()
                ],
            )
            .map_err(sql_err)?;
        Ok(st.collection_task(&account_id)?.unwrap_or(Value::Null))
    })
}

fn update_collection(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let status = s(input, "status")?.to_string();
    let reason = input.get("reason").and_then(Value::as_str);
    let error_code = input.get("errorCode").and_then(Value::as_str);
    let mode = input.get("mode").and_then(Value::as_str);
    let task = task_for(st, &account_id, &task_id)?;
    let task_status = task["status"].as_str().unwrap_or("").to_string();
    if status == "paused" && task_status != "running" {
        return Ok(task);
    }
    if status == "running" && task_status == "completed" {
        return Err(AppError::new(
            "NO_MORE",
            "本轮任务已经结束，可使用更新检查新增。",
        ));
    }
    if task_status != "completed" {
        st.conn
            .execute(
                "UPDATE collection_tasks SET status=?,reason=?,errorCode=?,updatedAt=?,mode=coalesce(?,mode) WHERE accountId=? AND id=?",
                params![&status, reason, error_code, now_ms(), mode, &account_id, &task_id],
            )
            .map_err(sql_err)?;
    }
    Ok(st.collection_task(&account_id)?.unwrap_or(Value::Null))
}

fn valid_cursor(cursor: &Value) -> bool {
    cursor
        .as_str()
        .map(|c| (1..=30).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_digit()))
        .unwrap_or(false)
}

fn cursor_seen(
    st: &Storage,
    task_id: &str,
    column: &str,
    phase: &str,
    cursor: &str,
) -> Result<bool, AppError> {
    let sql =
        format!("SELECT 1 FROM collection_cursors WHERE taskId=? AND {column}=? AND cursor=?");
    Ok(query_opt(&st.conn, &sql, params![task_id, phase, cursor])?.is_some())
}

fn save_collection_page(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let task_id = s(input, "taskId")?.to_string();
    let request_cursor = s(input, "requestCursor")?.to_string();
    st.tx(|st| {
        let task = task_for(st, &account_id, &task_id)?;
        let task_id = task["id"].as_str().unwrap_or("").to_string();
        let phase = task["phase"].as_str().unwrap_or("").to_string();
        let mode = task["mode"].as_str().unwrap_or("").to_string();
        let task_cursor = task["cursor"].as_str().unwrap_or("").to_string();
        let backfill_cursor = task["backfillCursor"].as_str().map(String::from);
        let anchor = input
            .get("checkpointCursor")
            .and_then(Value::as_str)
            .unwrap_or(&request_cursor)
            .to_string();
        let cursors: Vec<String> = match input.get("traversedCursors").and_then(Value::as_array) {
            Some(arr) => arr.iter().map(|v| v.as_str().unwrap_or("").to_string()).collect(),
            None => vec![request_cursor.clone()],
        };
        if task["status"].as_str() != Some("running") || task_cursor != anchor {
            return Err(AppError::new("CANCELLED", "任务已暂停或断点已变化，本页未保存。"));
        }
        let mut unique = std::collections::HashSet::new();
        let invalid_cursors = cursors.is_empty()
            || cursors.len() > 6
            || cursors[0] != anchor
            || cursors.last().map(String::as_str) != Some(request_cursor.as_str())
            || !cursors.iter().all(|c| unique.insert(c.clone()));
        if invalid_cursors {
            return Err(AppError::new("CURSOR_STALLED", "分页探查路径无效或出现循环，原断点未推进。"));
        }
        for cursor in &cursors {
            let valid = (1..=30).contains(&cursor.len()) && cursor.bytes().all(|b| b.is_ascii_digit());
            if !valid || cursor_seen(st, &task_id, "phase", &phase, cursor)? {
                return Err(AppError::new("CURSOR_STALLED", "分页探查路径无效或出现循环，原断点未推进。"));
            }
        }
        let items: Vec<Value> = input.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        let next_cursor = s(input, "cursor")?.to_string();
        let has_more = bool_of(input, "hasMore");
        if has_more
            && (items.is_empty()
                || cursors.iter().any(|c| *c == next_cursor)
                || cursor_seen(st, &task_id, "phase", &phase, &next_cursor)?)
        {
            return Err(AppError::new("CURSOR_STALLED", "出现重复游标或异常空页，已暂停且未推进断点。"));
        }
        for cursor in &cursors {
            st.conn
                .execute(
                    "INSERT INTO collection_cursors VALUES(?,?,?)",
                    params![&task_id, &phase, cursor],
                )
                .map_err(sql_err)?;
        }
        let mut save_input = input.clone();
        if let Value::Object(map) = &mut save_input {
            map.insert(
                "preserveCheckpoint".into(),
                json!(phase == "head" && (has_more || backfill_cursor.is_some())),
            );
        }
        let result = st.save_page(&save_input)?;
        crate::query::liked_order::record_liked_order(&st.conn, &task, &items)?;
        if mode == "full" {
            let added: Vec<String> = result["addedWorkIds"]
                .as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            crate::query::liked_order::record_liked_order_tail_extra(&st.conn, &account_id, &added)?;
        }
        let mut next_phase = phase.clone();
        let mut cursor_out = next_cursor.clone();
        let mut status = "running".to_string();
        let mut reason: Option<String> = None;
        let incremental_reason = if backfill_cursor.is_some() {
            "新增更新已完成；历史采集断点已保留，可继续历史采集。"
        } else {
            "新增更新已完成。"
        };
        if !has_more && phase == "head" && mode == "update" && backfill_cursor.is_some() {
            next_phase = "backfill".into();
            cursor_out = backfill_cursor.clone().unwrap_or_default();
        } else if !has_more {
            status = "completed".into();
            reason = Some(if mode == "incremental" {
                incremental_reason.to_string()
            } else {
                "平台已返回列表末尾。".into()
            });
            if phase == "backfill" {
                st.conn
                    .execute(
                        "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        params![format!("collectionTail:{account_id}"), &request_cursor],
                    )
                    .map_err(sql_err)?;
            }
        } else if phase == "head" && !items.is_empty() {
            let mut ids = std::collections::HashSet::new();
            for item in &items {
                ids.insert(item["id"].as_str().unwrap_or("").to_string());
            }
            if result["previouslyCollected"].as_i64().unwrap_or(-1) == ids.len() as i64 {
                if mode == "incremental" {
                    status = "completed".into();
                    reason = Some(incremental_reason.to_string());
                } else if backfill_cursor.is_some() {
                    next_phase = "backfill".into();
                    cursor_out = backfill_cursor.clone().unwrap_or_default();
                } else {
                    status = "completed".into();
                    reason = Some("本页均已收录，本轮新增检查结束。".into());
                }
            }
        }
        let received = result["received"].as_i64().unwrap_or(0);
        let added = result["added"].as_i64().unwrap_or(0);
        let pages = task["pages"].as_i64().unwrap_or(0);
        st.conn
            .execute(
                "UPDATE collection_tasks SET phase=?,cursor=?,status=?,pages=pages+1,received=received+?,added=added+?,reason=?,errorCode=NULL,updatedAt=? WHERE accountId=? AND id=?",
                params![
                    &next_phase,
                    &cursor_out,
                    &status,
                    received,
                    added,
                    reason.as_deref(),
                    now_ms(),
                    &account_id,
                    &task_id
                ],
            )
            .map_err(sql_err)?;
        let mut unfillable: Vec<Value> = Vec::new();
        let mut traversal_added: Vec<Value> = Vec::new();
        if status == "completed" && mode == "full" {
            crate::query::liked_order::record_liked_order_generation(&st.conn, &task_id, &account_id);
            crate::query::liked_order::record_liked_order_unfillable(&st.conn, &account_id)?;
            unfillable = query_rows(
                &st.conn,
                "SELECT a.workId AS id FROM account_items a
                  WHERE a.accountId=? AND NOT EXISTS(
                    SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId
                  ) ORDER BY a.workId",
                [&account_id],
            )?
            .into_iter()
            .map(|r| r["id"].clone())
            .collect();
            traversal_added = query_rows(
                &st.conn,
                "SELECT workId AS id FROM liked_order_tail_extra WHERE accountId=? ORDER BY workId",
                [&account_id],
            )?
            .into_iter()
            .map(|r| r["id"].clone())
            .collect();
            st.conn
                .execute(
                    "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    params![format!("collectionFullPages:{account_id}"), (pages + 1).to_string()],
                )
                .map_err(sql_err)?;
        }
        let mut out = st.collection_task(&account_id)?.unwrap_or_else(|| json!({}));
        if let Value::Object(map) = &mut out {
            map.insert("addedWorkIds".into(), result["addedWorkIds"].clone());
            map.insert("unfillableWorkIds".into(), Value::Array(unfillable));
            map.insert("traversalAddedWorkIds".into(), Value::Array(traversal_added));
        }
        Ok(out)
    })
}

pub fn call(st: &mut Storage, method: &str, input: &Value) -> Result<Value, AppError> {
    match method {
        "startCollection" => start_collection(st, input),
        "updateCollection" => update_collection(st, input),
        "saveCollectionPage" => save_collection_page(st, input),
        _ => Err(AppError::invalid_input()),
    }
}

// Keep helpers referenced for parity with TS validation branches.
#[allow(dead_code)]
fn _helpers(input: &Value) -> (Option<&str>, Option<i64>) {
    (opt_s(input, "mode"), opt_i64(input, "x"))
}
