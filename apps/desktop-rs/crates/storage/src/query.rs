//! `query` / `libraryOverview` / `matchingIds` and the shared `filter()` builder,
//! plus `liked-order.ts` fallback ordering.

use crate::{live_array, now_ms, opt_i64, query_opt, query_rows, s, sql_err, Storage};
use mylike_core::AppError;
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

pub const MAX_BATCH_SIZE: i64 = 1000;

/// `titleSortKey` from `shared/title-sort-key.ts`, delegated to
/// [`mylike_core::pinyin::title_sort_key`] (pinyin-pro parity table, R7).
pub fn title_sort_key(title: &str) -> String {
    mylike_core::pinyin::title_sort_key(title)
}
/// A first-seen day with at least this many unordered works uses publish time instead.
pub const LIKED_FALLBACK_BATCH: usize = 50;

// ---------------------------------------------------------------------------
// liked-order.ts
// ---------------------------------------------------------------------------

pub mod liked_order {
    use super::*;

    static SIGNATURES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

    pub fn clear_caches() {
        if let Ok(mut guard) = SIGNATURES.lock() {
            *guard = Some(HashMap::new());
        }
    }

    fn cache_get(account: &str, signature: &str) -> bool {
        let mut guard = match SIGNATURES.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        let map = guard.get_or_insert_with(HashMap::new);
        if map.get(account).map(String::as_str) == Some(signature) {
            true
        } else {
            map.insert(account.to_string(), signature.to_string());
            false
        }
    }

    pub fn liked_order_join() -> &'static str {
        "LEFT JOIN liked_order l ON l.accountId=a.accountId AND l.workId=a.workId LEFT JOIN liked_order_unfillable u ON u.accountId=a.accountId AND u.workId=a.workId LEFT JOIN liked_fallback_keys k ON k.accountId=a.accountId AND k.workId=a.workId"
    }

    pub fn liked_order_sort(direction: &str) -> &'static str {
        if direction == "asc" {
            "ORDER BY k.anchorRank DESC,k.side DESC,k.basis DESC,k.timeValue ASC,w.id ASC"
        } else {
            "ORDER BY k.anchorRank,k.side,k.basis,k.timeValue DESC,w.id DESC"
        }
    }

    pub fn liked_order_generation(
        conn: &Connection,
        account_id: &str,
    ) -> Result<Option<i64>, AppError> {
        let marker: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [format!("likedOrderGeneration:{account_id}")],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if let Some(text) = marker {
            if !text.is_empty()
                && text
                    .trim_start_matches('-')
                    .bytes()
                    .all(|b| b.is_ascii_digit())
            {
                if let Ok(v) = text.parse::<i64>() {
                    return Ok(Some(v));
                }
            }
        }
        let largest: Option<i64> = conn
            .query_row(
                "SELECT generation FROM liked_order WHERE accountId=? GROUP BY generation ORDER BY count(*) DESC, generation DESC LIMIT 1",
                [account_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        Ok(largest)
    }

    fn fallback_signature(
        conn: &Connection,
        account_id: &str,
        generation: Option<i64>,
    ) -> Result<String, AppError> {
        let order = query_opt(
            conn,
            "SELECT count(*) AS c,coalesce(sum(position),0) AS ps,coalesce(sum(generation),0) AS gs FROM liked_order WHERE accountId=?",
            [account_id],
        )?
        .unwrap_or_else(|| json!({}));
        let likes = query_opt(
            conn,
            "SELECT count(*) AS c,coalesce(sum(firstSeen % 1000003),0) AS s,coalesce(sum((firstSeen / 1000003) % 1000003),0) AS s2 FROM account_items WHERE accountId=?",
            [account_id],
        )?
        .unwrap_or_else(|| json!({}));
        let saved = query_opt(
            conn,
            "SELECT count(*) AS c,coalesce(sum(firstSeen % 1000003),0) AS s,coalesce(sum((firstSeen / 1000003) % 1000003),0) AS s2 FROM saved_items WHERE accountId=?",
            [account_id],
        )?
        .unwrap_or_else(|| json!({}));
        let works = query_opt(
            conn,
            "SELECT count(*) AS c,coalesce(sum(w.publishedAt % 1000003),0) AS s,coalesce(sum((w.publishedAt / 1000003) % 1000003),0) AS s2
            FROM works w WHERE EXISTS(SELECT 1 FROM account_items x WHERE x.accountId=? AND x.workId=w.id)
              OR EXISTS(SELECT 1 FROM saved_items y WHERE y.accountId=? AND y.workId=w.id)",
            [account_id, account_id],
        )?
        .unwrap_or_else(|| json!({}));
        let n = |v: &Value, k: &str| v.get(k).and_then(Value::as_i64).unwrap_or(0).to_string();
        Ok([
            generation
                .map(|g| g.to_string())
                .unwrap_or_else(|| "null".into()),
            n(&order, "c"),
            n(&order, "ps"),
            n(&order, "gs"),
            n(&likes, "c"),
            n(&likes, "s"),
            n(&likes, "s2"),
            n(&saved, "c"),
            n(&saved, "s"),
            n(&saved, "s2"),
            n(&works, "c"),
            n(&works, "s"),
            n(&works, "s2"),
        ]
        .join("|"))
    }

    struct Anchor {
        rank: usize,
        t: i64,
    }

    fn nearest_anchor(anchors: &[Anchor], t: i64) -> Option<usize> {
        if anchors.is_empty() {
            return None;
        }
        let (mut lo, mut hi) = (0usize, anchors.len());
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if anchors[mid].t < t {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        let mut candidates: Vec<&Anchor> = Vec::new();
        if lo > 0 {
            candidates.push(&anchors[lo - 1]);
        }
        if lo < anchors.len() {
            candidates.push(&anchors[lo]);
        }
        candidates.sort_by(|a, b| {
            (a.t - t)
                .abs()
                .cmp(&(b.t - t).abs())
                .then(a.rank.cmp(&b.rank))
        });
        candidates.first().map(|a| a.rank)
    }

    fn local_day(conn: &Connection, ms: i64) -> String {
        conn.query_row(
            "SELECT strftime('%Y-%m-%d', ?1, 'unixepoch', 'localtime')",
            [ms / 1000],
            |r| r.get::<_, String>(0),
        )
        .unwrap_or_default()
    }

    /// `ensureLikedFallback`: rebuild `liked_fallback_keys` for the account when
    /// its order/timestamps signature changed.
    pub fn ensure_liked_fallback(conn: &Connection, account_id: &str) -> Result<(), AppError> {
        let generation = liked_order_generation(conn, account_id)?;
        let signature = fallback_signature(conn, account_id, generation)?;
        if cache_get(account_id, &signature) {
            return Ok(());
        }
        let universe = query_rows(
            conn,
            "SELECT u.workId AS workId,u.firstSeen AS firstSeen,w.publishedAt AS publishedAt
            FROM (SELECT workId,min(firstSeen) AS firstSeen FROM (
              SELECT workId,firstSeen FROM account_items WHERE accountId=?
              UNION ALL SELECT workId,firstSeen FROM saved_items WHERE accountId=?
            ) GROUP BY workId) u JOIN works w ON w.id=u.workId",
            [account_id, account_id],
        )?;
        let ordered: Vec<(String, i64, i64, i64)> = match generation {
            None => Vec::new(),
            Some(g) => query_rows(
                conn,
                "SELECT l.workId AS workId,l.position AS position,w.publishedAt AS publishedAt,ai.firstSeen AS firstSeen
                FROM liked_order l JOIN works w ON w.id=l.workId
                JOIN account_items ai ON ai.accountId=l.accountId AND ai.workId=l.workId
                WHERE l.accountId=? AND l.generation>=?
                ORDER BY l.generation DESC,l.position ASC",
                rusqlite::params![account_id, g],
            )?
            .into_iter()
            .map(|r| {
                (
                    r["workId"].as_str().unwrap_or("").to_string(),
                    r["position"].as_i64().unwrap_or(0),
                    r["publishedAt"].as_i64().unwrap_or(0),
                    r["firstSeen"].as_i64().unwrap_or(0),
                )
            })
            .collect(),
        };
        #[derive(Clone, Copy)]
        struct Key {
            anchor_rank: i64,
            side: i64,
            basis: i64,
            time_value: i64,
        }
        let mut keys: HashMap<String, Key> = HashMap::new();
        if ordered.is_empty() {
            for work in &universe {
                keys.insert(
                    work["workId"].as_str().unwrap_or("").to_string(),
                    Key {
                        anchor_rank: 0,
                        side: 1,
                        basis: 0,
                        time_value: work["publishedAt"].as_i64().unwrap_or(0),
                    },
                );
            }
        } else {
            let mut ordered_ids: HashSet<String> = HashSet::new();
            let mut publish_anchors: Vec<Anchor> = Vec::new();
            let mut seen_anchors: Vec<Anchor> = Vec::new();
            for (rank, (work_id, _pos, published, first_seen)) in ordered.iter().enumerate() {
                ordered_ids.insert(work_id.clone());
                keys.insert(
                    work_id.clone(),
                    Key {
                        anchor_rank: rank as i64,
                        side: 1,
                        basis: 0,
                        time_value: *published,
                    },
                );
                publish_anchors.push(Anchor {
                    rank,
                    t: *published,
                });
                seen_anchors.push(Anchor {
                    rank,
                    t: *first_seen,
                });
            }
            publish_anchors.sort_by(|a, b| a.t.cmp(&b.t).then(a.rank.cmp(&b.rank)));
            seen_anchors.sort_by(|a, b| a.t.cmp(&b.t).then(a.rank.cmp(&b.rank)));
            let mut day_counts: HashMap<String, usize> = HashMap::new();
            for work in &universe {
                let id = work["workId"].as_str().unwrap_or("");
                if ordered_ids.contains(id) {
                    continue;
                }
                let day = local_day(conn, work["firstSeen"].as_i64().unwrap_or(0));
                *day_counts.entry(day).or_insert(0) += 1;
            }
            for work in &universe {
                let id = work["workId"].as_str().unwrap_or("");
                if ordered_ids.contains(id) {
                    continue;
                }
                let first_seen = work["firstSeen"].as_i64().unwrap_or(0);
                let published = work["publishedAt"].as_i64().unwrap_or(0);
                let day = local_day(conn, first_seen);
                let use_publish =
                    day_counts.get(&day).copied().unwrap_or(0) >= LIKED_FALLBACK_BATCH;
                let time_value = if use_publish { published } else { first_seen };
                let anchors = if use_publish {
                    &publish_anchors
                } else {
                    &seen_anchors
                };
                let key = match nearest_anchor(anchors, time_value) {
                    None => Key {
                        anchor_rank: 0,
                        side: 1,
                        basis: if use_publish { 0 } else { 1 },
                        time_value,
                    },
                    Some(rank) => {
                        let anchor_t = anchors
                            .iter()
                            .find(|a| a.rank == rank)
                            .map(|a| a.t)
                            .unwrap_or(0);
                        Key {
                            anchor_rank: rank as i64,
                            side: if time_value > anchor_t {
                                0
                            } else if time_value < anchor_t {
                                2
                            } else {
                                1
                            },
                            basis: if use_publish { 0 } else { 1 },
                            time_value,
                        }
                    }
                };
                keys.insert(id.to_string(), key);
            }
        }
        conn.execute_batch("SAVEPOINT liked_fallback")
            .map_err(sql_err)?;
        let result = (|| -> Result<(), AppError> {
            conn.execute(
                "DELETE FROM liked_fallback_keys WHERE accountId=?",
                [account_id],
            )
            .map_err(sql_err)?;
            for work in &universe {
                let id = work["workId"].as_str().unwrap_or("");
                if let Some(k) = keys.get(id) {
                    conn.execute(
                        "INSERT INTO liked_fallback_keys(accountId,workId,anchorRank,side,basis,timeValue) VALUES(?,?,?,?,?,?)",
                        rusqlite::params![account_id, id, k.anchor_rank, k.side, k.basis, k.time_value],
                    )
                    .map_err(sql_err)?;
                }
            }
            Ok(())
        })();
        match result {
            Ok(()) => {
                conn.execute_batch("RELEASE liked_fallback")
                    .map_err(sql_err)?;
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK TO liked_fallback; RELEASE liked_fallback");
                return Err(e);
            }
        }
        Ok(())
    }

    pub fn record_liked_order_unfillable(
        conn: &Connection,
        account_id: &str,
    ) -> Result<(), AppError> {
        conn.execute(
            "DELETE FROM liked_order_unfillable WHERE accountId=?",
            [account_id],
        )
        .map_err(sql_err)?;
        conn.execute(
            "INSERT OR IGNORE INTO liked_order_unfillable(accountId,workId,recordedAt)
            SELECT a.accountId,a.workId,? FROM account_items a
            WHERE a.accountId=? AND NOT EXISTS(
              SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId
            )",
            rusqlite::params![now_ms(), account_id],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    pub fn clear_liked_order_tail_extra(
        conn: &Connection,
        account_id: &str,
    ) -> Result<(), AppError> {
        conn.execute(
            "DELETE FROM liked_order_tail_extra WHERE accountId=?",
            [account_id],
        )
        .map_err(sql_err)?;
        Ok(())
    }

    /// `recordLikedOrderGeneration`.
    pub fn record_liked_order_generation(conn: &Connection, task_id: &str, account_id: &str) {
        let generation: Option<i64> = conn
            .query_row(
                "SELECT generation FROM liked_order_progress WHERE taskId=? LIMIT 1",
                [task_id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if let Some(g) = generation {
            let _ = conn.execute(
                "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                rusqlite::params![format!("likedOrderGeneration:{account_id}"), g.to_string()],
            );
        }
    }

    /// `recordLikedOrderTailExtra`.
    pub fn record_liked_order_tail_extra(
        conn: &Connection,
        account_id: &str,
        work_ids: &[String],
    ) -> Result<(), AppError> {
        if work_ids.is_empty() {
            return Ok(());
        }
        let now = now_ms();
        for work_id in work_ids {
            conn.execute(
                "INSERT OR IGNORE INTO liked_order_tail_extra(accountId,workId,recordedAt) VALUES(?,?,?)",
                rusqlite::params![account_id, work_id, now],
            )
            .map_err(sql_err)?;
        }
        Ok(())
    }

    /// `recordLikedOrder`: `task` is the collection task row (needs `id`, `accountId`, `phase`, `mode`).
    pub fn record_liked_order(
        conn: &Connection,
        task: &Value,
        items: &[Value],
    ) -> Result<(), AppError> {
        if items.is_empty() {
            return Ok(());
        }
        let task_id = task["id"].as_str().unwrap_or("");
        let account_id = task["accountId"].as_str().unwrap_or("");
        let phase = task["phase"].as_str().unwrap_or("");
        let mode = task["mode"].as_str().unwrap_or("");
        let newest = phase == "head" || mode == "full";
        let run: Option<(i64, i64)> = conn
            .query_row(
                "SELECT generation,nextPosition FROM liked_order_progress WHERE taskId=? AND phase=?",
                rusqlite::params![task_id, phase],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql_err)?;
        let (generation, mut next_position) = match run {
            Some(v) => v,
            None => {
                let extreme: Option<i64> = conn
                    .query_row(
                        if newest {
                            "SELECT max(generation) FROM liked_order WHERE accountId=?"
                        } else {
                            "SELECT min(generation) FROM liked_order WHERE accountId=?"
                        },
                        [account_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(sql_err)?
                    .flatten();
                let generation = extreme.unwrap_or(0) + if newest { 1 } else { -1 };
                conn.execute(
                    "INSERT INTO liked_order_progress VALUES(?,?,?,0)",
                    rusqlite::params![task_id, phase, generation],
                )
                .map_err(sql_err)?;
                (generation, 0)
            }
        };
        for item in items {
            let work_id = item["id"].as_str().unwrap_or("");
            if newest {
                conn.execute(
                    "INSERT INTO liked_order VALUES(?,?,?,?) ON CONFLICT(accountId,workId) DO UPDATE SET generation=excluded.generation,position=excluded.position WHERE liked_order.generation<>excluded.generation",
                    rusqlite::params![account_id, work_id, generation, next_position],
                )
                .map_err(sql_err)?;
            } else {
                conn.execute(
                    "INSERT OR IGNORE INTO liked_order VALUES(?,?,?,?)",
                    rusqlite::params![account_id, work_id, generation, next_position],
                )
                .map_err(sql_err)?;
            }
            next_position += 1;
        }
        conn.execute(
            "UPDATE liked_order_progress SET nextPosition=? WHERE taskId=? AND phase=?",
            rusqlite::params![next_position, task_id, phase],
        )
        .map_err(sql_err)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// filter()
// ---------------------------------------------------------------------------

fn is_search_id_token(token: &str) -> bool {
    let numeric = (10..=30).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_digit());
    let local = token.len() == 42
        && token.starts_with("local-")
        && token[6..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-');
    numeric || local
}

fn search_id_list(search: &str) -> Option<Vec<String>> {
    let tokens: Vec<&str> = search
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、' | ';' | '；'))
        .filter(|t| !t.is_empty())
        .collect();
    if tokens.len() < 2 || !tokens.iter().all(|t| is_search_id_token(t)) {
        return None;
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for t in tokens {
        if seen.insert(t) {
            out.push(t.to_string());
        }
    }
    Some(out)
}

fn is_platform_id_search(search: &str) -> bool {
    let tokens: Vec<&str> = search
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | '、' | ';' | '；'))
        .filter(|t| !t.is_empty())
        .collect();
    !tokens.is_empty()
        && tokens.iter().all(|token| {
            let numeric =
                (10..=30).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_digit());
            let has_letter = token.bytes().any(|b| b.is_ascii_alphabetic());
            let sec = has_letter
                && (8..=200).contains(&token.len())
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
            numeric || sec
        })
}

pub struct FilterScope {
    pub from: String,
    pub params: Vec<SqlValue>,
    pub order: String,
    pub liked: bool,
}

fn q_str<'a>(input: &'a Value, key: &str, default: &'a str) -> &'a str {
    input.get(key).and_then(Value::as_str).unwrap_or(default)
}

fn q_opt_str<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

fn q_opt_i64(input: &Value, key: &str) -> Option<i64> {
    input.get(key).and_then(Value::as_i64)
}

fn local_epoch(conn: &Connection, spec: &str) -> Result<i64, AppError> {
    conn.query_row(
        "SELECT CAST(strftime('%s', ?1, 'utc') AS INTEGER)",
        [spec],
        |r| r.get(0),
    )
    .map_err(sql_err)
}

pub fn build_filter(st: &Storage, input: &Value) -> Result<FilterScope, AppError> {
    let conn = &st.conn;
    let account_id = s(input, "accountId")?;
    let search = q_str(input, "search", "");
    let media_type = q_str(input, "mediaType", "all");
    let year = q_opt_i64(input, "year");
    let month = q_opt_i64(input, "month");
    let sort = q_str(input, "sort", "published");
    let direction = q_str(input, "direction", "desc");
    let source = q_opt_str(input, "source");

    let mut clauses: Vec<String> = vec!["a.accountId=?".into()];
    let mut params: Vec<SqlValue> = vec![SqlValue::Text(account_id.to_string())];

    let preferences = st
        .read_app_preferences()
        .map_err(|_| AppError::new("SETTINGS_ERROR", "通用设置无法读取，原设置已保留。"))?;
    let searching_by_id = !search.is_empty() && is_platform_id_search(search);
    if preferences.hide_unavailable_works && !searching_by_id {
        clauses.push(if preferences.hide_unavailable_include_covers {
            "w.unavailableAt IS NULL".into()
        } else {
            "(w.unavailableAt IS NULL OR w.unavailableCoverCached=1)".into()
        });
    }
    if !search.is_empty() {
        if let Some(ids) = search_id_list(search) {
            let mut groups = Vec::new();
            for chunk in ids.chunks(500) {
                let placeholders = vec!["?"; chunk.len()].join(",");
                groups.push(format!("w.id IN ({placeholders})"));
                for id in chunk {
                    params.push(SqlValue::Text(id.clone()));
                }
            }
            clauses.push(format!("({})", groups.join(" OR ")));
        } else {
            clauses.push("(instr(lower(w.id),lower(?))>0 OR instr(lower(w.title),lower(?))>0 OR instr(lower(w.author),lower(?))>0 OR instr(lower(coalesce(w.authorId,'')),lower(?))>0 OR (trim(coalesce(w.title,''))='' AND instr('未命名作品',lower(?))>0) OR (w.id LIKE 'local-%' AND EXISTS(SELECT 1 FROM local_works lw WHERE lw.workId=w.id AND (instr(lower(coalesce(lw.videoPath,'')),lower(?))>0 OR instr(lower(coalesce(lw.videoPaths,'')),lower(?))>0 OR instr(lower(coalesce(lw.imagePaths,'')),lower(?))>0 OR instr(lower(coalesce(lw.textPath,'')),lower(?))>0))))".into());
            for _ in 0..9 {
                params.push(SqlValue::Text(search.to_string()));
            }
        }
    }
    if let Some(d) = q_opt_i64(input, "durationGreaterThanMs") {
        clauses.push("w.mediaType='video' AND w.durationMs>?".into());
        params.push(SqlValue::Integer(d));
    }
    if media_type != "all" {
        clauses.push("w.mediaType=?".into());
        params.push(SqlValue::Text(media_type.to_string()));
    }
    if let Some(y) = year {
        clauses.push("w.publishedAt>=? AND w.publishedAt<?".into());
        let (start, end) = match month {
            Some(m) => (
                format!("{y:04}-{m:02}-01 00:00:00"),
                if m == 12 {
                    format!("{:04}-01-01 00:00:00", y + 1)
                } else {
                    format!("{y:04}-{:02}-01 00:00:00", m + 1)
                },
            ),
            None => (
                format!("{y:04}-01-01 00:00:00"),
                format!("{:04}-01-01 00:00:00", y + 1),
            ),
        };
        params.push(SqlValue::Integer(local_epoch(conn, &start)?));
        params.push(SqlValue::Integer(local_epoch(conn, &end)?));
    } else if let Some(m) = month {
        clauses
            .push("cast(strftime('%m',w.publishedAt,'unixepoch','localtime') AS INTEGER)=?".into());
        params.push(SqlValue::Integer(m));
    }

    let mut include_folders: Vec<String> = Vec::new();
    let push_unique = |list: &mut Vec<String>, id: &str| {
        if !list.iter().any(|x| x == id) {
            list.push(id.to_string());
        }
    };
    if let Some(folder_id) = q_opt_str(input, "folderId") {
        push_unique(&mut include_folders, folder_id);
    }
    if let Some(arr) = input.get("folderIds").and_then(Value::as_array) {
        for v in arr.iter().filter_map(Value::as_str) {
            push_unique(&mut include_folders, v);
        }
    }
    let mut exclude_folders: Vec<String> = Vec::new();
    if let Some(arr) = input.get("excludeFolderIds").and_then(Value::as_array) {
        for v in arr.iter().filter_map(Value::as_str) {
            push_unique(&mut exclude_folders, v);
        }
    }
    if !search.is_empty()
        && input
            .get("searchIncludesExcludedFolders")
            .and_then(Value::as_bool)
            == Some(true)
        && !exclude_folders.is_empty()
    {
        for id in exclude_folders.clone() {
            push_unique(&mut include_folders, &id);
        }
        exclude_folders.clear();
    }
    let mut intersect_folders: Vec<String> = Vec::new();
    if let Some(arr) = input.get("intersectFolderIds").and_then(Value::as_array) {
        for v in arr.iter().filter_map(Value::as_str) {
            push_unique(&mut intersect_folders, v);
        }
    }
    if !include_folders.is_empty() || !exclude_folders.is_empty() || !intersect_folders.is_empty() {
        if source != Some("favorites") {
            return Err(AppError::new("INVALID_INPUT", "收藏夹筛选需要收藏来源。"));
        }
        if !include_folders.is_empty() {
            let placeholders = vec!["?"; include_folders.len()].join(",");
            clauses.push(format!(
                "EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=a.accountId AND m.workId=w.id AND m.folderId IN ({placeholders}))"
            ));
            for id in &include_folders {
                params.push(SqlValue::Text(id.clone()));
            }
        }
        if !exclude_folders.is_empty() {
            let placeholders = vec!["?"; exclude_folders.len()].join(",");
            clauses.push(format!(
                "NOT EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=a.accountId AND m.workId=w.id AND m.folderId IN ({placeholders}))"
            ));
            for id in &exclude_folders {
                params.push(SqlValue::Text(id.clone()));
            }
        }
        for folder_id in &intersect_folders {
            clauses.push("EXISTS(SELECT 1 FROM saved_members m WHERE m.accountId=a.accountId AND m.workId=w.id AND m.folderId=?)".into());
            params.push(SqlValue::Text(folder_id.clone()));
        }
    }
    let folder_scoped =
        !include_folders.is_empty() || !exclude_folders.is_empty() || !intersect_folders.is_empty();
    let table = match source {
        Some("favorites") if folder_scoped => "saved_items",
        Some("favorites") => "(SELECT * FROM saved_items WHERE origin='favorite')",
        Some("all") => "(SELECT accountId,workId,max(firstSeen) AS firstSeen FROM (SELECT accountId,workId,firstSeen FROM account_items UNION ALL SELECT accountId,workId,firstSeen FROM saved_items WHERE origin='favorite') GROUP BY accountId,workId)",
        _ => "account_items",
    };
    let liked = sort == "liked"
        && (source.is_none() || source == Some("likes") || source == Some("favorites"));
    if liked {
        liked_order::ensure_liked_fallback(conn, account_id)?;
    }
    let join = if liked {
        liked_order::liked_order_join()
    } else {
        ""
    };
    let from = format!(
        "FROM works w JOIN {table} a ON a.workId=w.id {join} WHERE {}",
        clauses.join(" AND ")
    );
    let order = if liked {
        liked_order::liked_order_sort(direction).to_string()
    } else {
        match sort {
            "digg" => {
                if direction == "asc" {
                    "ORDER BY (w.diggCount IS NULL),w.diggCount,w.publishedAt,w.id".into()
                } else {
                    "ORDER BY coalesce(w.diggCount,-1) DESC,w.publishedAt DESC,w.id DESC".into()
                }
            }
            "collected" => {
                if direction == "asc" {
                    "ORDER BY a.firstSeen,w.id".into()
                } else {
                    "ORDER BY a.firstSeen DESC,w.id DESC".into()
                }
            }
            "duration" => {
                if direction == "asc" {
                    "ORDER BY (w.durationMs IS NULL OR w.durationMs<=0),w.durationMs,w.publishedAt,w.id".into()
                } else {
                    "ORDER BY coalesce(w.durationMs,0) DESC,w.publishedAt DESC,w.id DESC".into()
                }
            }
            "name" => {
                if direction == "asc" {
                    "ORDER BY (trim(w.title)=''),title_key(w.title),w.title,w.id".into()
                } else {
                    "ORDER BY (trim(w.title)=''),title_key(w.title) DESC,w.title DESC,w.id DESC"
                        .into()
                }
            }
            _ => {
                if direction == "asc" {
                    "ORDER BY w.publishedAt,w.id".into()
                } else {
                    "ORDER BY w.publishedAt DESC,w.id DESC".into()
                }
            }
        }
    };
    Ok(FilterScope {
        from,
        params,
        order,
        liked,
    })
}

pub fn query(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let conn = &st.conn;
    let scope = build_filter(st, input)?;
    let count_sql = if scope.liked {
        format!(
            "SELECT count(*) AS n,count(l.workId) AS ranked,coalesce(sum(CASE WHEN l.workId IS NULL AND u.workId IS NOT NULL THEN 1 ELSE 0 END),0) AS unfillable {}",
            scope.from
        )
    } else {
        format!("SELECT count(*) AS n {}", scope.from)
    };
    let counts = query_opt(
        conn,
        &count_sql,
        rusqlite::params_from_iter(scope.params.iter()),
    )?
    .unwrap_or_else(|| json!({}));
    let total = counts["n"].as_i64().unwrap_or(0);
    let mut out = serde_json::Map::new();
    out.insert("total".into(), json!(total));
    if scope.liked {
        let ranked = counts["ranked"].as_i64().unwrap_or(0);
        let unfillable = counts["unfillable"].as_i64().unwrap_or(0);
        out.insert(
            "unrankedLikes".into(),
            json!((total - ranked - unfillable).max(0)),
        );
    }
    let limit = opt_i64(input, "limit").unwrap_or(60);
    let offset = opt_i64(input, "offset").unwrap_or(0);
    let item_sql = format!("SELECT w.* {} {} LIMIT ? OFFSET ?", scope.from, scope.order);
    let mut params: Vec<SqlValue> = scope.params.clone();
    params.push(SqlValue::Integer(limit));
    params.push(SqlValue::Integer(offset));
    let items = query_rows(conn, &item_sql, rusqlite::params_from_iter(params.iter()))?;
    out.insert("items".into(), live_array(Value::Array(items)));

    let mut year_input = input.clone();
    if let Value::Object(map) = &mut year_input {
        map.insert("search".into(), json!(""));
        map.insert("mediaType".into(), json!("all"));
        map.insert("durationGreaterThanMs".into(), Value::Null);
        map.insert("year".into(), Value::Null);
        map.insert("month".into(), Value::Null);
    }
    let year_scope = build_filter(st, &year_input)?;
    let year_sql = format!(
        "SELECT DISTINCT cast(strftime('%Y',w.publishedAt,'unixepoch','localtime') AS INTEGER) AS year {} ORDER BY year DESC",
        year_scope.from
    );
    let years: Vec<Value> = query_rows(
        conn,
        &year_sql,
        rusqlite::params_from_iter(year_scope.params.iter()),
    )?
    .into_iter()
    .filter_map(|row| row["year"].as_i64())
    .filter(|y| *y >= 2000)
    .map(Value::from)
    .collect();
    out.insert("years".into(), Value::Array(years));
    Ok(Value::Object(out))
}

pub fn matching_ids(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    st.account_row(account_id)?;
    let scope = build_filter(st, input)?;
    let sql = format!("SELECT w.id {} {} LIMIT ?", scope.from, scope.order);
    let mut params = scope.params.clone();
    params.push(SqlValue::Integer(MAX_BATCH_SIZE));
    let rows = query_rows(&st.conn, &sql, rusqlite::params_from_iter(params.iter()))?;
    Ok(Value::Array(
        rows.into_iter()
            .map(|r| Value::String(r["id"].as_str().unwrap_or("").to_string()))
            .collect(),
    ))
}

pub fn library_overview(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let conn = &st.conn;
    let account_id = s(input, "accountId")?;
    st.account_row(account_id)?;
    let base = json!({
        "accountId": account_id,
        "search": "",
        "mediaType": "all",
        "year": Value::Null,
        "month": Value::Null,
        "sort": "collected",
        "direction": "desc",
        "source": "all",
    });
    let scope = build_filter(st, &base)?;
    let counts_sql = format!(
        "SELECT count(*) AS total,coalesce(sum(w.mediaType='video'),0) AS videos,coalesce(sum(w.mediaType='gallery'),0) AS galleries,coalesce(sum(w.mediaType='gallery' AND w.isLive=1),0) AS live {}",
        scope.from
    );
    let counts = query_opt(
        conn,
        &counts_sql,
        rusqlite::params_from_iter(scope.params.iter()),
    )?
    .unwrap_or_else(|| json!({}));
    let recent_sql = format!("SELECT w.* {} {} LIMIT 4", scope.from, scope.order);
    let recent = live_array(Value::Array(query_rows(
        conn,
        &recent_sql,
        rusqlite::params_from_iter(scope.params.iter()),
    )?));
    let sources = query_opt(
        conn,
        "SELECT
          (SELECT count(*) FROM account_items WHERE accountId=?) AS likes,
          (SELECT count(*) FROM saved_items WHERE accountId=? AND origin='favorite') AS favorites,
          (SELECT count(*) FROM account_items a JOIN saved_items s ON a.accountId=s.accountId AND a.workId=s.workId WHERE a.accountId=? AND s.origin='favorite') AS overlap,
          (SELECT count(*) FROM saved_folders WHERE accountId=?) AS folders",
        [account_id, account_id, account_id, account_id],
    )?
    .unwrap_or_else(|| json!({}));
    let years_sql = format!(
        "SELECT CASE WHEN w.publishedAt>0 THEN CAST(strftime('%Y',w.publishedAt,'unixepoch','localtime') AS INTEGER) ELSE NULL END AS year, count(*) AS count {} GROUP BY year ORDER BY year DESC",
        scope.from
    );
    let years = query_rows(
        conn,
        &years_sql,
        rusqlite::params_from_iter(scope.params.iter()),
    )?;
    let months = match opt_i64(input, "year") {
        Some(year) => {
            let month_scope = build_filter(
                st,
                &json!({
                    "accountId": account_id,
                    "search": "",
                    "mediaType": "all",
                    "year": year,
                    "month": Value::Null,
                    "sort": "collected",
                    "direction": "desc",
                    "source": "all",
                }),
            )?;
            let sql = format!(
                "SELECT CAST(strftime('%m',w.publishedAt,'unixepoch','localtime') AS INTEGER) AS month, count(*) AS count {} GROUP BY month ORDER BY month",
                month_scope.from
            );
            Value::Array(query_rows(
                conn,
                &sql,
                rusqlite::params_from_iter(month_scope.params.iter()),
            )?)
        }
        None => Value::Null,
    };
    let authors = query_rows(
        conn,
        "SELECT w.authorId, max(w.author) AS name, count(*) AS total,
          sum(w.mediaType='video') AS videos,
          sum(w.mediaType='gallery') AS galleries,
          sum(w.mediaType='text') AS texts
        FROM account_items a JOIN works w ON w.id=a.workId
        WHERE a.accountId=? AND trim(coalesce(w.authorId,''))<>''
        GROUP BY w.authorId
        HAVING count(*)>=3
        ORDER BY total DESC, name COLLATE NOCASE, w.authorId",
        [account_id],
    )?;

    let mut out = serde_json::Map::new();
    out.insert("accountId".into(), json!(account_id));
    for key in ["total", "videos", "galleries", "live"] {
        out.insert(key.into(), counts.get(key).cloned().unwrap_or(json!(0)));
    }
    for key in ["likes", "favorites", "overlap", "folders"] {
        out.insert(key.into(), sources.get(key).cloned().unwrap_or(json!(0)));
    }
    out.insert("years".into(), Value::Array(years));
    if !months.is_null() {
        out.insert("months".into(), months);
    }
    out.insert("recent".into(), recent);
    out.insert("authors".into(), Value::Array(authors));
    Ok(Value::Object(out))
}
