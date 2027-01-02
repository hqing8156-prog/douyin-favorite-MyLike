//! Playback store: `playback.ts` — queue state, items, mutations and preferences.

use crate::query::{build_filter, title_sort_key};
use crate::{bool_of, now_ms, opt_s, query_opt, query_rows, s, sql_err, with_live_bool, Storage};
use mylike_core::playback::read_playback_preferences;
use mylike_core::AppError;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

fn queue_row(st: &Storage, account_id: &str) -> Result<Option<Value>, AppError> {
    query_opt(
        &st.conn,
        "SELECT * FROM playback_queues WHERE accountId=?",
        [account_id],
    )
}

fn work_at(st: &Storage, queue_id: &str, index: i64) -> Result<Value, AppError> {
    let row = query_opt(
        &st.conn,
        "SELECT w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? AND q.position=?",
        params![queue_id, index],
    )?;
    Ok(row.map(with_live_bool).unwrap_or(Value::Null))
}

fn state(st: &Storage, row: &Value) -> Result<Value, AppError> {
    let queue_id = row["id"].as_str().unwrap_or("");
    let current_index = row["currentIndex"].as_i64().unwrap_or(0);
    let work = work_at(st, queue_id, current_index)?;
    if work.is_null() {
        return Err(AppError::new(
            "STORAGE_ERROR",
            "队列内容无法读取，原数据已保留。",
        ));
    }
    let next = work_at(st, queue_id, current_index + 1)?;
    Ok(json!({
        "queueId": queue_id,
        "accountId": row["accountId"],
        "revision": row["revision"],
        "mode": row["mode"],
        "source": row["source"],
        "index": current_index,
        "total": row["total"],
        "completed": row["completed"].as_i64().unwrap_or(0) != 0,
        "position": {
            "seconds": row["seconds"],
            "slide": row["slide"],
            "musicSeconds": row["musicSeconds"],
        },
        "work": work,
        "next": next,
    }))
}

pub fn queue_state(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    match queue_row(st, account_id)? {
        Some(row) => state(st, &row),
        None => Ok(Value::Null),
    }
}

pub fn queue_items(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let queue_id = s(input, "queueId")?;
    let Some(row) = queue_row(st, account_id)? else {
        return Err(AppError::new(
            "QUEUE_CHANGED",
            "播放队列已变化，旧操作已忽略。",
        ));
    };
    if row["id"].as_str() != Some(queue_id) {
        return Err(AppError::new(
            "QUEUE_CHANGED",
            "播放队列已变化，旧操作已忽略。",
        ));
    }
    let limit = input
        .get("limit")
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)?;
    let offset = input
        .get("offset")
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)?;
    let rows = query_rows(
        &st.conn,
        "SELECT q.position,w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? ORDER BY q.position LIMIT ? OFFSET ?",
        params![queue_id, limit, offset],
    )?;
    let mut items = Vec::new();
    for mut row in rows {
        let index = row["position"].as_i64().unwrap_or(0);
        if let Value::Object(map) = &mut row {
            map.remove("position");
        }
        items.push(json!({ "index": index, "work": with_live_bool(row) }));
    }
    let total = row["total"].as_i64().unwrap_or(0);
    Ok(json!({ "items": items, "total": total }))
}

fn row_for(
    st: &Storage,
    account_id: &str,
    queue_id: Option<&str>,
    revision: Option<i64>,
) -> Result<Value, AppError> {
    let row = queue_row(st, account_id)?;
    let changed = || AppError::new("QUEUE_CHANGED", "播放队列已变化，旧操作已忽略。");
    let Some(row) = row else {
        return Err(changed());
    };
    if let Some(qid) = queue_id {
        if row["id"].as_str() != Some(qid) {
            return Err(changed());
        }
    }
    if let Some(rev) = revision {
        if row["revision"].as_i64() != Some(rev) {
            return Err(changed());
        }
    }
    Ok(row)
}

pub fn playback_preferences(st: &Storage, input: &Value) -> Result<Value, AppError> {
    if let Some(prefs) = input.get("preferences").filter(|v| !v.is_null()) {
        let value = mylike_core::playback::parse_playback_preferences(prefs)
            .ok_or_else(AppError::storage_error)?;
        st.conn
            .execute(
                "INSERT INTO settings(key,value) VALUES('playback',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [value.to_string()],
            )
            .map_err(sql_err)?;
        return Ok(value);
    }
    let stored: Option<String> = st
        .conn
        .query_row("SELECT value FROM settings WHERE key='playback'", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(sql_err)?;
    let raw: Value = match stored {
        Some(text) => serde_json::from_str::<Value>(&text)
            .map_err(|_| AppError::new("SETTINGS_ERROR", "播放设置无法读取，原设置已保留。"))?,
        None => json!({}),
    };
    read_playback_preferences(&raw)
        .ok_or_else(|| AppError::new("SETTINGS_ERROR", "播放设置无法读取，原设置已保留。"))
}

fn position_json(input: &Value) -> Result<(f64, i64, f64), AppError> {
    let p = input.get("position").ok_or_else(AppError::invalid_input)?;
    let seconds = p
        .get("seconds")
        .and_then(Value::as_f64)
        .ok_or_else(AppError::invalid_input)?;
    let slide = p
        .get("slide")
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)?;
    let music = p
        .get("musicSeconds")
        .and_then(Value::as_f64)
        .ok_or_else(AppError::invalid_input)?;
    Ok((seconds, slide, music))
}

fn shuffle<T>(items: &mut [T]) {
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    static STATE: AtomicU64 = AtomicU64::new(0);
    let mut seed = {
        let n = now_ms() as u64;
        let c = STATE.fetch_add(1, AtomicOrdering::Relaxed);
        n ^ (c.wrapping_mul(0x9e3779b97f4a7c15)) ^ ((std::process::id() as u64) << 32)
    };
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let len = items.len();
    for i in (1..len).rev() {
        let j = (next() % (i as u64 + 1)) as usize;
        items.swap(i, j);
    }
}

fn queue_create(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let source = input.get("source").ok_or_else(AppError::invalid_input)?;
    let mode = s(input, "mode")?;
    let start_work_id = opt_s(input, "startWorkId");
    st.tx(|st| {
        let mut ids: Vec<String> = Vec::new();
        if source.get("type").and_then(Value::as_str) == Some("filter") {
            let mut filter = source.get("filter").cloned().unwrap_or_else(|| json!({}));
            if let Value::Object(map) = &mut filter {
                map.insert("accountId".into(), json!(account_id));
            }
            let scope = build_filter(st, &filter)?;
            let sql = format!("SELECT w.id {} {} LIMIT 100001", scope.from, scope.order);
            let rows = query_rows(&st.conn, &sql, rusqlite::params_from_iter(scope.params.iter()))?;
            ids = rows.iter().map(|r| r["id"].as_str().unwrap_or("").to_string()).collect();
        } else {
            let src = source.get("source").and_then(Value::as_str).unwrap_or("likes");
            let table = if src == "favorites" { "saved_items" } else { "account_items" };
            let sort = source.get("sort").and_then(Value::as_str).unwrap_or("published");
            let direction = source.get("direction").and_then(Value::as_str).unwrap_or("desc");
            let liked = sort == "liked";
            if liked {
                crate::query::liked_order::ensure_liked_fallback(&st.conn, &account_id)?;
            }
            let extra = if liked { ",k.anchorRank,k.side,k.basis,k.timeValue" } else { "" };
            let join = if liked { crate::query::liked_order::liked_order_join() } else { "" };
            let sql = format!(
                "SELECT w.id,w.title,w.publishedAt,w.diggCount,w.durationMs,a.firstSeen{extra} FROM works w JOIN {table} a ON a.workId=w.id {join} WHERE a.accountId=? AND w.id=?"
            );
            let raw_ids: Vec<String> = source
                .get("ids")
                .and_then(Value::as_array)
                .ok_or_else(AppError::invalid_input)?
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect();
            let mut unique: Vec<String> = Vec::new();
            for id in raw_ids {
                if !unique.contains(&id) {
                    unique.push(id);
                }
            }
            #[derive(Clone)]
            struct Row {
                id: String,
                title: String,
                published_at: i64,
                digg: Option<i64>,
                duration: Option<i64>,
                first_seen: i64,
                anchor_rank: Option<i64>,
                side: Option<i64>,
                basis: Option<i64>,
                time_value: Option<i64>,
            }
            let mut rows: Vec<Row> = Vec::new();
            for id in &unique {
                let found = query_opt(&st.conn, &sql, params![&account_id, id])?
                    .ok_or_else(|| AppError::new("WORK_NOT_FOUND", "部分条目已不在当前账号列表，请刷新选择。"))?;
                rows.push(Row {
                    id: found["id"].as_str().unwrap_or("").to_string(),
                    title: found["title"].as_str().unwrap_or("").to_string(),
                    published_at: found["publishedAt"].as_i64().unwrap_or(0),
                    digg: found["diggCount"].as_i64(),
                    duration: found["durationMs"].as_i64(),
                    first_seen: found["firstSeen"].as_i64().unwrap_or(0),
                    anchor_rank: found["anchorRank"].as_i64(),
                    side: found["side"].as_i64(),
                    basis: found["basis"].as_i64(),
                    time_value: found["timeValue"].as_i64(),
                });
            }
            let asc = direction == "asc";
            let dir: i64 = if asc { 1 } else { -1 };
            let by_value = |x: Option<i64>, y: Option<i64>| -> i64 {
                match (x, y) {
                    (None, None) => 0,
                    (None, Some(_)) => 1,
                    (Some(_), None) => -1,
                    (Some(a), Some(b)) => (a - b) * dir,
                }
            };
            let by_title = |x: &str, y: &str| -> i64 {
                let kx = title_sort_key(x);
                let ky = title_sort_key(y);
                if kx.is_empty() && ky.is_empty() {
                    return 0;
                }
                if kx.is_empty() {
                    return 1;
                }
                if ky.is_empty() {
                    return -1;
                }
                if kx == ky { 0 } else if kx < ky { -1 * dir } else { dir }
            };
            let by_liked_desc = |a: &Row, b: &Row| -> i64 {
                let rank = a.anchor_rank.unwrap_or(0) - b.anchor_rank.unwrap_or(0);
                if rank != 0 {
                    return rank;
                }
                let side = a.side.unwrap_or(0) - b.side.unwrap_or(0);
                if side != 0 {
                    return side;
                }
                let basis = a.basis.unwrap_or(0) - b.basis.unwrap_or(0);
                if basis != 0 {
                    return basis;
                }
                let time = b.time_value.unwrap_or(0) - a.time_value.unwrap_or(0);
                if time != 0 {
                    return time;
                }
                if a.id < b.id { 1 } else if a.id > b.id { -1 } else { 0 }
            };
            rows.sort_by(|a, b| {
                if liked {
                    let order = by_liked_desc(a, b);
                    if order != 0 {
                        let cmp = if asc { -order } else { order };
                        return cmp.cmp(&0);
                    }
                }
                let primary = match sort {
                    "digg" => by_value(a.digg, b.digg),
                    "collected" => by_value(Some(a.first_seen), Some(b.first_seen)),
                    "duration" => by_value(a.duration.filter(|v| *v != 0), b.duration.filter(|v| *v != 0)),
                    "name" => by_title(&a.title, &b.title),
                    _ => by_value(Some(a.published_at), Some(b.published_at)),
                };
                if primary != 0 {
                    return primary.cmp(&0);
                }
                let tie = if a.id < b.id { 1 } else if a.id > b.id { -1 } else { 0 };
                let cmp = tie * -dir;
                cmp.cmp(&0)
            });
            ids = rows.into_iter().map(|r| r.id).collect();
        }
        if ids.is_empty() {
            return Err(AppError::new("EMPTY_QUEUE", "当前范围没有可播放的条目。"));
        }
        if ids.len() > 100000 {
            return Err(AppError::new("QUEUE_TOO_LARGE", "一次最多播放 10 万条，请缩小筛选范围。"));
        }
        if let Some(start) = start_work_id {
            if !ids.iter().any(|id| id == start) {
                return Err(AppError::new("WORK_NOT_FOUND", "点播作品已不在当前筛选范围，请刷新后重试。"));
            }
        }
        if mode == "shuffle" {
            shuffle(&mut ids);
            if let Some(start) = start_work_id {
                if let Some(pos) = ids.iter().position(|id| id == start) {
                    ids.remove(pos);
                }
                ids.insert(0, start.to_string());
            }
        } else if mode == "reverse" {
            ids.reverse();
        }
        let id = mylike_core::uuid_v4();
        let index = match start_work_id {
            Some(start) => ids.iter().position(|x| x == start).map(|i| i as i64).unwrap_or(-1),
            None => 0,
        };
        st.conn
            .execute("DELETE FROM playback_queues WHERE accountId=?", [&account_id])
            .map_err(sql_err)?;
        let queue_source = if source.get("type").and_then(Value::as_str) == Some("filter") {
            source
                .get("filter")
                .and_then(|f| f.get("source"))
                .and_then(Value::as_str)
                .unwrap_or("likes")
                .to_string()
        } else {
            source.get("source").and_then(Value::as_str).unwrap_or("likes").to_string()
        };
        st.conn
            .execute(
                "INSERT INTO playback_queues(id,accountId,mode,currentIndex,total,updatedAt,source) VALUES(?,?,?,?,?,?,?)",
                params![&id, &account_id, mode, index, ids.len() as i64, now_ms(), &queue_source],
            )
            .map_err(sql_err)?;
        for (position, work_id) in ids.iter().enumerate() {
            st.conn
                .execute(
                    "INSERT INTO playback_items(queueId,position,workId,basePosition) VALUES(?,?,?,?)",
                    params![&id, position as i64, work_id, position as i64],
                )
                .map_err(sql_err)?;
        }
        st.conn
            .execute_batch(
                "DELETE FROM works WHERE NOT EXISTS(SELECT 1 FROM account_items a WHERE a.workId=works.id) AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id) AND NOT EXISTS(SELECT 1 FROM saved_items s WHERE s.workId=works.id)",
            )
            .map_err(sql_err)?;
        let row = row_for(st, &account_id, Some(&id), None)?;
        state(st, &row)
    })
}

fn queue_mode(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let queue_id = s(input, "queueId")?.to_string();
    let mode = s(input, "mode")?.to_string();
    st.tx(|st| {
        let row = row_for(st, &account_id, Some(&queue_id), None)?;
        if row["mode"].as_str() == Some(mode.as_str()) {
            return state(st, &row);
        }
        let row_id = row["id"].as_str().unwrap_or("").to_string();
        let items_rows = query_rows(
            &st.conn,
            "SELECT workId,basePosition FROM playback_items WHERE queueId=? ORDER BY position",
            [&row_id],
        )?;
        let items: Vec<(String, i64)> = items_rows
            .iter()
            .map(|r| {
                (
                    r["workId"].as_str().unwrap_or("").to_string(),
                    r["basePosition"].as_i64().unwrap_or(0),
                )
            })
            .collect();
        let current_index = row["currentIndex"].as_i64().unwrap_or(0) as usize;
        let current_work = items.get(current_index).map(|(w, _)| w.clone());
        let mut order = items.clone();
        order.sort_by_key(|(_, base)| *base);
        if mode == "reverse" {
            order.reverse();
        } else if mode == "shuffle" {
            shuffle(&mut order);
        }
        st.conn
            .execute(
                "UPDATE playback_items SET position=-position-1 WHERE queueId=?",
                [&row_id],
            )
            .map_err(sql_err)?;
        for (index, (work_id, _)) in order.iter().enumerate() {
            st.conn
                .execute(
                    "UPDATE playback_items SET position=? WHERE queueId=? AND workId=?",
                    params![index as i64, &row_id, work_id],
                )
                .map_err(sql_err)?;
        }
        let index = match current_work {
            Some(work) => order.iter().position(|(w, _)| *w == work).unwrap_or(0) as i64,
            None => 0,
        };
        st.conn
            .execute(
                "UPDATE playback_queues SET mode=?,currentIndex=?,updatedAt=? WHERE id=?",
                params![&mode, index, now_ms(), &row_id],
            )
            .map_err(sql_err)?;
        let updated = row_for(st, &account_id, Some(&row_id), None)?;
        state(st, &updated)
    })
}

fn queue_update(st: &mut Storage, method: &str, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let queue_id = s(input, "queueId")?.to_string();
    st.tx(|st| {
        let revision = if method == "queueResume" || method == "queueMove" {
            None
        } else {
            Some(input.get("revision").and_then(Value::as_i64).ok_or_else(AppError::invalid_input)?)
        };
        let row = row_for(st, &account_id, Some(&queue_id), revision)?;
        let row_id = row["id"].as_str().unwrap_or("").to_string();
        let mut index = row["currentIndex"].as_i64().unwrap_or(0);
        let mut seconds = row["seconds"].as_f64().unwrap_or(0.0);
        let mut slide = row["slide"].as_i64().unwrap_or(0);
        let mut music_seconds = row["musicSeconds"].as_f64().unwrap_or(0.0);
        let mut completed = row["completed"].as_i64().unwrap_or(0);
        let mut revision_out = row["revision"].as_i64().unwrap_or(0);
        let mut sequence = row["progressSequence"].as_i64().unwrap_or(0);
        match method {
            "queueProgress" => {
                let seq = input.get("sequence").and_then(Value::as_i64).ok_or_else(AppError::invalid_input)?;
                if seq <= sequence || completed != 0 {
                    return state(st, &row);
                }
                let (s, sl, m) = position_json(input)?;
                seconds = s;
                slide = sl;
                music_seconds = m;
                sequence = seq;
            }
            "queueResume" => {
                if completed != 0 {
                    return Err(AppError::new("QUEUE_FINISHED", "本轮已播放完毕，可以重新创建队列。"));
                }
                revision_out += 1;
                sequence = 0;
            }
            "queueMove" => {
                let target = input.get("target").ok_or_else(AppError::invalid_input)?;
                index = match target {
                    Value::String(t) if t == "next" => index + 1,
                    Value::String(t) if t == "previous" => index - 1,
                    Value::Number(n) => n.as_i64().ok_or_else(AppError::invalid_input)?,
                    _ => return Err(AppError::invalid_input()),
                };
                let total = row["total"].as_i64().unwrap_or(0);
                if index < 0 || index >= total {
                    return Err(AppError::new("QUEUE_BOUNDARY", "已经到达队列边界。"));
                }
                seconds = 0.0;
                slide = 0;
                music_seconds = 0.0;
                sequence = 0;
                completed = 0;
                revision_out += 1;
            }
            "queueReplay" => {
                seconds = 0.0;
                slide = 0;
                music_seconds = 0.0;
                sequence = 0;
                completed = 0;
                revision_out += 1;
            }
            "queueDismiss" => {
                completed = 1;
                revision_out += 1;
            }
            "queueEnd" => {
                let advance = bool_of(input, "advance");
                let total = row["total"].as_i64().unwrap_or(0);
                if advance && index + 1 < total {
                    index += 1;
                    seconds = 0.0;
                    slide = 0;
                    music_seconds = 0.0;
                    completed = 0;
                } else {
                    completed = 1;
                    let (s, sl, m) = position_json(input)?;
                    seconds = s;
                    slide = sl;
                    music_seconds = m;
                }
                revision_out += 1;
                sequence = 0;
            }
            _ => return Err(AppError::invalid_input()),
        }
        st.conn
            .execute(
                "UPDATE playback_queues SET currentIndex=?,seconds=?,slide=?,musicSeconds=?,completed=?,revision=?,progressSequence=?,updatedAt=? WHERE id=? AND accountId=?",
                params![index, seconds, slide, music_seconds, completed, revision_out, sequence, now_ms(), &row_id, &account_id],
            )
            .map_err(sql_err)?;
        let updated = row_for(st, &account_id, Some(&row_id), None)?;
        state(st, &updated)
    })
}

pub fn call(st: &mut Storage, method: &str, input: &Value) -> Result<Value, AppError> {
    match method {
        "queueState" => queue_state(st, input),
        "queueItems" => queue_items(st, input),
        "playbackPreferences" => playback_preferences(st, input),
        "queueCreate" => queue_create(st, input),
        "queueMode" => queue_mode(st, input),
        "queueResume" | "queueMove" | "queueProgress" | "queueEnd" | "queueReplay"
        | "queueDismiss" => queue_update(st, method, input),
        _ => Err(AppError::invalid_input()),
    }
}
