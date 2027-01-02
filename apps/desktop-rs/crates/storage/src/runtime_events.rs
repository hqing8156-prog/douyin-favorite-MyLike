//! Runtime events store (`storage/runtime-events.ts`).

use crate::{now_ms, query_opt, sql_err, Storage};
use mylike_core::runtime_events::{
    compact, parse_event_array, parse_runtime_event, runtime_event_category,
};
use mylike_core::AppError;
use rusqlite::OptionalExtension;
use serde_json::Value;

fn read_events(st: &Storage, account_id: &str) -> Result<Vec<Value>, AppError> {
    if query_opt(&st.conn, "SELECT 1 FROM accounts WHERE id=?", [account_id])?.is_none() {
        return Err(AppError::new("ACCOUNT_NOT_FOUND", "账号不存在。"));
    }
    let stored: Option<String> = st
        .conn
        .query_row(
            "SELECT value FROM settings WHERE key=?",
            [format!("runtime:{account_id}")],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql_err)?;
    let Some(text) = stored else {
        return Ok(Vec::new());
    };
    let invalid = || AppError::new("LOG_READ_FAILED", "运行记录读取失败，请重试。");
    let raw: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    let events = parse_event_array(&raw).ok_or_else(invalid)?;
    Ok(compact(&events))
}

pub fn append_event(st: &Storage, account_id: &str, input_event: &Value) -> Result<(), AppError> {
    let events = read_events(st, account_id)?;
    let mut with_id = match input_event.as_object() {
        Some(map) => map.clone(),
        None => return Err(AppError::storage_error()),
    };
    with_id.insert("id".into(), Value::String(mylike_core::uuid_v4()));
    with_id.insert("time".into(), Value::from(now_ms()));
    // `{ ...input, id, time }`: id/time must validate and other fields pass schema.
    let event = parse_runtime_event(&Value::Object(with_id)).ok_or_else(AppError::storage_error)?;
    if runtime_event_category(&event).is_none() {
        return Ok(());
    }
    let mut all = events.clone();
    all.push(event);
    let retained = compact(&all);
    if retained == events {
        return Ok(());
    }
    let text = serde_json::to_string(&retained).map_err(|_| AppError::storage_error())?;
    st.conn
        .execute(
            "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            rusqlite::params![format!("runtime:{account_id}"), text],
        )
        .map_err(sql_err)?;
    Ok(())
}

pub fn runtime_events(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = crate::s(input, "accountId")?;
    Ok(Value::Array(read_events(st, account_id)?))
}

pub fn append_runtime_event(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = crate::s(input, "accountId")?;
    let event = input
        .get("event")
        .ok_or_else(|| AppError::storage_error())?;
    append_event(st, account_id, event)?;
    Ok(Value::Null)
}
