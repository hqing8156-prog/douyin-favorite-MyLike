//! Maintenance checkpoints (duration / authorId / unavailable / tail / cover)
//! and the favorite write guard.

use crate::{is_numeric_work_id, query_opt, s, sql_err, Storage};
use mylike_core::AppError;
use rusqlite::params;
use serde_json::{json, Value};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CheckpointKind {
    Duration,
    AuthorId,
    Unavailable,
    Tail,
    Cover,
}

struct Spec {
    table: &'static str,
    count_field: Option<&'static str>,
    read_corrupt: &'static str,
    read_invalid: &'static str,
    save_invalid: &'static str,
    unique_required: bool,
}

fn spec(kind: CheckpointKind) -> Spec {
    match kind {
        CheckpointKind::Duration => Spec {
            table: "duration_refresh_tasks",
            count_field: Some("updated"),
            read_corrupt: "视频时长同步断点无法读取；数据库中的进度已保留。",
            read_invalid: "视频时长同步断点无效；数据库中的进度已保留。",
            save_invalid: "视频时长同步断点无效，未保存。",
            unique_required: true,
        },
        CheckpointKind::AuthorId => Spec {
            table: "author_id_refresh_tasks",
            count_field: Some("updated"),
            read_corrupt: "作者 ID 补全断点无法读取；数据库中的进度已保留。",
            read_invalid: "作者 ID 补全断点无效；数据库中的进度已保留。",
            save_invalid: "作者 ID 补全断点无效，未保存。",
            unique_required: true,
        },
        CheckpointKind::Unavailable => Spec {
            table: "unavailable_refresh_tasks",
            count_field: Some("stillUnavailable"),
            read_corrupt: "不可见作品复检断点无法读取；数据库中的进度已保留。",
            read_invalid: "不可见作品复检断点无效；数据库中的进度已保留。",
            save_invalid: "不可见作品复检断点无效，未保存。",
            unique_required: true,
        },
        CheckpointKind::Tail => Spec {
            table: "liked_order_tail_tasks",
            count_field: Some("unavailable"),
            read_corrupt: "队尾作品检查断点无法读取；数据库中的进度已保留。",
            read_invalid: "队尾作品检查断点无效；数据库中的进度已保留。",
            save_invalid: "队尾作品检查断点无效，未保存。",
            unique_required: true,
        },
        CheckpointKind::Cover => Spec {
            table: "cover_refresh_tasks",
            count_field: None,
            read_corrupt: "封面补全断点无法读取；数据库中的进度已保留。",
            read_invalid: "封面补全断点无效；数据库中的进度已保留。",
            save_invalid: "封面补全断点无效，未保存。",
            unique_required: false,
        },
    }
}

fn parse_work_ids(raw: &Value, unique_required: bool) -> Option<Vec<String>> {
    let arr = raw.as_array()?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let id = item.as_str()?;
        if !is_numeric_work_id(id) {
            return None;
        }
        out.push(id.to_string());
    }
    if unique_required {
        let mut set = std::collections::HashSet::new();
        if out.iter().any(|id| !set.insert(id)) {
            return None;
        }
    }
    Some(out)
}

fn validate_checkpoint(obj: &Value, sp: &Spec) -> Option<Vec<String>> {
    let ids = parse_work_ids(obj.get("workIds")?, sp.unique_required)?;
    let next_index = obj.get("nextIndex")?.as_i64()?;
    if next_index < 0 || next_index as usize > ids.len() {
        return None;
    }
    if let Some(field) = sp.count_field {
        let v = obj.get(field)?.as_i64()?;
        if v < 0 {
            return None;
        }
    }
    let failed = obj.get("failed")?.as_i64()?;
    if failed < 0 {
        return None;
    }
    let last = obj.get("lastRequestAt")?.as_i64()?;
    if last < 0 {
        return None;
    }
    match obj.get("pauseReason") {
        None | Some(Value::Null) => {}
        Some(Value::String(v)) if ["verification", "limited", "manual"].contains(&v.as_str()) => {}
        _ => return None,
    }
    Some(ids)
}

pub fn get_checkpoint(
    st: &Storage,
    input: &Value,
    kind: CheckpointKind,
) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    st.account_row(account_id)?;
    let sp = spec(kind);
    let cols = match kind {
        CheckpointKind::Duration | CheckpointKind::AuthorId | CheckpointKind::Cover => {
            "workIds,nextIndex,updated,failed,lastRequestAt,pauseReason"
        }
        CheckpointKind::Unavailable => {
            "workIds,nextIndex,updated,stillUnavailable,failed,lastRequestAt,pauseReason"
        }
        CheckpointKind::Tail => "workIds,nextIndex,unavailable,failed,lastRequestAt,pauseReason",
    };
    let sql = format!("SELECT {cols} FROM {} WHERE accountId=?", sp.table);
    let Some(row) = query_opt(&st.conn, &sql, [account_id])? else {
        return Ok(Value::Null);
    };
    let raw_ids = row["workIds"].as_str().unwrap_or("");
    let parsed: Value = match serde_json::from_str(raw_ids) {
        Ok(v) => v,
        Err(_) => return Err(AppError::new("DATABASE_CORRUPT", sp.read_corrupt)),
    };
    let ids_valid = parse_work_ids(&parsed, sp.unique_required).is_some();
    let next = row["nextIndex"].as_i64().unwrap_or(-1);
    let len_ok = parsed
        .as_array()
        .map(|a| next >= 0 && next as usize <= a.len())
        .unwrap_or(false);
    let count_ok = match sp.count_field {
        Some(field) => row[field].as_i64().map(|v| v >= 0).unwrap_or(false),
        None => true,
    };
    let rest_ok = ["failed", "lastRequestAt"]
        .iter()
        .all(|k| row[*k].as_i64().map(|v| v >= 0).unwrap_or(false));
    let pause_ok = match row.get("pauseReason") {
        None => true,
        Some(Value::Null) => true,
        Some(Value::String(v)) => ["verification", "limited", "manual"].contains(&v.as_str()),
        _ => false,
    };
    if !(ids_valid && len_ok && count_ok && rest_ok && pause_ok) {
        return Err(AppError::new("DATABASE_CORRUPT", sp.read_invalid));
    }
    let mut out = row;
    if let Value::Object(map) = &mut out {
        map.insert("accountId".into(), json!(account_id));
        map.insert("workIds".into(), parsed);
    }
    Ok(out)
}

pub fn save_checkpoint(
    st: &mut Storage,
    input: &Value,
    kind: CheckpointKind,
) -> Result<Value, AppError> {
    let sp = spec(kind);
    let checkpoint = input
        .get("checkpoint")
        .ok_or_else(AppError::invalid_input)?;
    let account_id = s(checkpoint, "accountId")?.to_string();
    st.account_row(&account_id)?;
    let Some(ids) = validate_checkpoint(checkpoint, &sp) else {
        return Err(AppError::new("INVALID_INPUT", sp.save_invalid));
    };
    let work_ids = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into());
    let next_index = checkpoint["nextIndex"].as_i64().unwrap_or(0);
    let failed = checkpoint["failed"].as_i64().unwrap_or(0);
    let last = checkpoint["lastRequestAt"].as_i64().unwrap_or(0);
    let pause = match checkpoint.get("pauseReason") {
        Some(Value::String(v)) => Some(v.clone()),
        _ => None,
    };
    let now = crate::now_ms();
    match kind {
        CheckpointKind::Duration | CheckpointKind::AuthorId | CheckpointKind::Cover => {
            let updated = checkpoint["updated"].as_i64().unwrap_or(0);
            let sql = format!(
                "INSERT INTO {}(accountId,workIds,nextIndex,updated,failed,lastRequestAt,pauseReason,updatedAt) VALUES(?,?,?,?,?,?,?,?)
                 ON CONFLICT(accountId) DO UPDATE SET workIds=excluded.workIds,nextIndex=excluded.nextIndex,updated=excluded.updated,failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,updatedAt=excluded.updatedAt",
                sp.table
            );
            st.conn
                .execute(
                    &sql,
                    params![account_id, work_ids, next_index, updated, failed, last, pause, now],
                )
                .map_err(sql_err)?;
        }
        CheckpointKind::Unavailable => {
            let updated = checkpoint["updated"].as_i64().unwrap_or(0);
            let still = checkpoint["stillUnavailable"].as_i64().unwrap_or(0);
            st.conn
                .execute(
                    "INSERT INTO unavailable_refresh_tasks(accountId,workIds,nextIndex,updated,stillUnavailable,failed,lastRequestAt,pauseReason,updatedAt) VALUES(?,?,?,?,?,?,?,?,?)
                     ON CONFLICT(accountId) DO UPDATE SET workIds=excluded.workIds,nextIndex=excluded.nextIndex,updated=excluded.updated,stillUnavailable=excluded.stillUnavailable,failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,updatedAt=excluded.updatedAt",
                    params![account_id, work_ids, next_index, updated, still, failed, last, pause, now],
                )
                .map_err(sql_err)?;
        }
        CheckpointKind::Tail => {
            let unavailable = checkpoint["unavailable"].as_i64().unwrap_or(0);
            st.conn
                .execute(
                    "INSERT INTO liked_order_tail_tasks(accountId,workIds,nextIndex,unavailable,failed,lastRequestAt,pauseReason,updatedAt) VALUES(?,?,?,?,?,?,?,?)
                     ON CONFLICT(accountId) DO UPDATE SET workIds=excluded.workIds,nextIndex=excluded.nextIndex,unavailable=excluded.unavailable,failed=excluded.failed,lastRequestAt=excluded.lastRequestAt,pauseReason=excluded.pauseReason,updatedAt=excluded.updatedAt",
                    params![account_id, work_ids, next_index, unavailable, failed, last, pause, now],
                )
                .map_err(sql_err)?;
        }
    }
    Ok(Value::Null)
}

pub fn delete_checkpoint(
    st: &Storage,
    input: &Value,
    kind: CheckpointKind,
) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    st.account_row(account_id)?;
    let sql = format!("DELETE FROM {} WHERE accountId=?", spec(kind).table);
    st.conn.execute(&sql, [account_id]).map_err(sql_err)?;
    Ok(Value::Null)
}

pub fn favorite_write_guard(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let hit: Option<i64> = st
        .conn
        .query_row(
            "SELECT 1 FROM unlike_items i JOIN unlike_tasks t ON t.id=i.taskId WHERE t.accountId=? AND t.source='favorites' AND i.workId=? AND i.status IN ('unknown','inflight')",
            params![s(input, "accountId")?, s(input, "workId")?],
            |r| r.get(0),
        )
        .ok();
    if hit.is_some() {
        return Err(AppError::new(
            "UNRESOLVED_WRITE",
            "此作品有结果未知的取消收藏请求，请先到连接与任务重新核验，再操作收藏。",
        ));
    }
    Ok(Value::Null)
}
