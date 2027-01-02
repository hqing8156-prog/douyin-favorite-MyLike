//! Real WebView2 smoke for S3 (run with `--features webview`).
//!
//! Reuses the logged-in probe profiles (`%APPDATA%\mylike-rs-spike\profiles\douyin-probe`
//! for the main account and `douyin-probe-2` for the small account):
//!   cargo run -p mylike-douyin --features webview --example webview_smoke
//! Environment:
//!   MYLIKE_NO_SANDBOX=1        restricted/agent sessions only (probe pitfall 1)
//!   MYLIKE_SMOKE_USER_DATA     root containing `profiles/<account>` (default spike dir)
//!   MYLIKE_SMOKE_WRITE=0       skip small-account write smoke
//!   MYLIKE_SMOKE_REPORT        output JSON path (default target/s3-smoke-report.json)

use mylike_core::AppError;
use mylike_douyin::engine::{DouyinEngine, EngineConfig, RequestOptions};
use mylike_douyin::parse::{
    parse_comment_page, parse_danmaku, parse_favorite_folder, parse_favorite_folders,
    parse_favorite_state, parse_favorites_page, parse_identity, parse_liked_page, parse_media,
    parse_mix_list, parse_mix_page, parse_work, parse_write_result,
};
use mylike_douyin::webview::TauriHostFactory;
use mylike_douyin::{Operation, PageRequest};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn param_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

fn error_json(error: &AppError) -> Value {
    let mut map = Map::new();
    map.insert("code".into(), json!(error.code));
    map.insert("message".into(), json!(error.message));
    if let Some(rule) = error.rule {
        map.insert("rule".into(), json!(rule));
    }
    if let Some(retry_at) = error.retry_at {
        map.insert("retryAt".into(), json!(retry_at));
    }
    Value::Object(map)
}

async fn run_step<F>(
    engine: &DouyinEngine,
    account: &str,
    name: &str,
    operation: Operation,
    params: &[(&str, &str)],
    validate: F,
) -> (bool, Value)
where
    F: FnOnce(&Value) -> Result<Value, AppError>,
{
    let started = now_ms();
    let result = engine
        .request(
            account,
            operation,
            param_map(params),
            RequestOptions::default(),
        )
        .await;
    let duration_ms = now_ms() - started;
    match result {
        Ok(data) => match validate(&data) {
            Ok(summary) => {
                let mut map = Map::new();
                map.insert("name".into(), json!(name));
                map.insert("ok".into(), json!(true));
                map.insert("ms".into(), json!(duration_ms));
                if let Value::Object(summary) = summary {
                    for (key, value) in summary {
                        map.insert(key, value);
                    }
                }
                (true, Value::Object(map))
            }
            Err(error) => {
                let mut map = Map::new();
                map.insert("name".into(), json!(name));
                map.insert("ok".into(), json!(false));
                map.insert("ms".into(), json!(duration_ms));
                map.insert("error".into(), error_json(&error));
                (false, Value::Object(map))
            }
        },
        Err(error) => {
            let mut map = Map::new();
            map.insert("name".into(), json!(name));
            map.insert("ok".into(), json!(false));
            map.insert("ms".into(), json!(duration_ms));
            map.insert("error".into(), error_json(&error));
            eprintln!("[s3-smoke] step {name} failed: {error}");
            (false, Value::Object(map))
        }
    }
}

fn summary_object(pairs: Vec<(&str, Value)>) -> Value {
    let mut map = Map::new();
    for (key, value) in pairs {
        map.insert(key.to_string(), value);
    }
    Value::Object(map)
}

struct Smoke {
    engine: DouyinEngine,
    report: Map<String, Value>,
    steps: Vec<Value>,
    read_ok: bool,
    write_ok: bool,
    write_skipped: bool,
    r4_fetch_ok: Option<bool>,
}

impl Smoke {
    async fn step<F>(
        &mut self,
        account: &str,
        name: &str,
        operation: Operation,
        params: &[(&str, &str)],
        validate: F,
    ) -> Option<Value>
    where
        F: FnOnce(&Value) -> Result<Value, AppError>,
    {
        let (ok, report) = run_step(&self.engine, account, name, operation, params, validate).await;
        eprintln!(
            "[s3-smoke] {name}: {} ({})",
            if ok { "ok" } else { "FAIL" },
            report
                .get("ms")
                .and_then(Value::as_i64)
                .map(|ms| format!("{ms}ms"))
                .unwrap_or_default()
        );
        self.steps.push(report);
        if !ok {
            self.read_ok = false;
        }
        Some(self.steps.last().unwrap().clone())
    }

    async fn request_raw(
        &self,
        account: &str,
        operation: Operation,
        params: &[(&str, &str)],
    ) -> Result<Value, AppError> {
        self.engine
            .request(
                account,
                operation,
                param_map(params),
                RequestOptions::default(),
            )
            .await
    }
}

fn value_str(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn value_i64(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

async fn first_id_from_likes(engine: &DouyinEngine, account: &str) -> Option<String> {
    let data = engine
        .request(
            account,
            Operation::Likes,
            param_map(&[("max_cursor", "0"), ("count", "20")]),
            RequestOptions::default(),
        )
        .await
        .ok()?;
    let page = parse_liked_page(&data, true).ok()?;
    page.get("items")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

async fn smoke_writes(smoke: &mut Smoke, small_account: &str, small_sec_uid: &str) -> bool {
    let mut ok = true;
    let stamp = now_ms() % 1_000_000;
    let folder_name = format!("rs-s3-{stamp:06}");
    let created = smoke
        .request_raw(
            small_account,
            Operation::FavoriteFolderCreate,
            &[
                ("action", "1"),
                ("collects_name", &folder_name),
                ("secret", "0"),
                ("version_code", "230000"),
                ("version_name", "23.0.0"),
            ],
        )
        .await;
    let folder_id = match created {
        Ok(data) => match parse_write_result(&data).and_then(|_| {
            let info = data
                .get("collects_info")
                .cloned()
                .ok_or_else(|| AppError::new("INVALID_RESPONSE", "collects_info missing"))?;
            let folder = parse_favorite_folder(&info)?;
            folder
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| AppError::new("INVALID_RESPONSE", "collects id missing"))
        }) {
            Ok(id) => Some(id),
            Err(error) => {
                eprintln!("[s3-smoke] folderCreate failed: {error}");
                smoke.steps.push(
                    json!({ "name": "folderCreate", "ok": false, "error": error_json(&error) }),
                );
                None
            }
        },
        Err(error) => {
            eprintln!("[s3-smoke] folderCreate request failed: {error}");
            smoke
                .steps
                .push(json!({ "name": "folderCreate", "ok": false, "error": error_json(&error) }));
            None
        }
    };
    let mut folder_verified = false;
    if let Some(folder_id) = folder_id {
        for _ in 0..6 {
            let listed = smoke
                .request_raw(
                    small_account,
                    Operation::Folders,
                    &[
                        ("sec_user_id", small_sec_uid),
                        ("cursor", "0"),
                        ("count", "20"),
                    ],
                )
                .await
                .ok()
                .and_then(|data| parse_favorite_folders(&data, true).ok())
                .map(|page| {
                    page.get("folders")
                        .and_then(Value::as_array)
                        .map(|folders| {
                            folders.iter().any(|f| {
                                f.get("id").and_then(Value::as_str) == Some(folder_id.as_str())
                            })
                        })
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            if listed {
                folder_verified = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
        smoke.steps.push(json!({
            "name": "folderCreateVerify",
            "ok": folder_verified,
            "folderId": folder_id,
            "folderName": folder_name
        }));
        let deleted = smoke
            .request_raw(
                small_account,
                Operation::FavoriteFolderCreate,
                &[
                    ("action", "2"),
                    ("collects_id", &folder_id),
                    ("version_code", "230000"),
                    ("version_name", "23.0.0"),
                ],
            )
            .await;
        let mut delete_ok = deleted
            .as_ref()
            .map(|data| parse_write_result(data).is_ok())
            .unwrap_or(false);
        let mut delete_verified = false;
        if delete_ok {
            for _ in 0..6 {
                let absent = smoke
                    .request_raw(
                        small_account,
                        Operation::Folders,
                        &[
                            ("sec_user_id", small_sec_uid),
                            ("cursor", "0"),
                            ("count", "20"),
                        ],
                    )
                    .await
                    .ok()
                    .and_then(|data| parse_favorite_folders(&data, true).ok())
                    .map(|page| {
                        page.get("folders")
                            .and_then(Value::as_array)
                            .map(|folders| {
                                !folders.iter().any(|f| {
                                    f.get("id").and_then(Value::as_str) == Some(folder_id.as_str())
                                })
                            })
                            .unwrap_or(false)
                    })
                    .unwrap_or(false);
                if absent {
                    delete_verified = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
        }
        delete_ok = delete_ok && delete_verified;
        smoke.steps.push(json!({
            "name": "folderDelete",
            "ok": delete_ok,
            "verified": delete_verified,
            "error": deleted.err().map(|e| error_json(&e))
        }));
        ok = ok && folder_verified && delete_ok;
    } else {
        ok = false;
    }

    // Optional net-zero collect cycle on a work the small account has not collected.
    let mut candidate: Option<(String, String)> = None;
    if let Ok(likes) = smoke
        .request_raw(
            small_account,
            Operation::Likes,
            &[("max_cursor", "0"), ("count", "20")],
        )
        .await
    {
        if let Ok(page) = parse_liked_page(&likes, true) {
            let ids: Vec<String> = page
                .get("items")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            item.get("id").and_then(Value::as_str).map(str::to_string)
                        })
                        .take(5)
                        .collect()
                })
                .unwrap_or_default();
            for id in ids {
                if let Ok(detail) = smoke
                    .request_raw(small_account, Operation::Detail, &[("aweme_id", &id)])
                    .await
                {
                    if let Ok(state) = parse_favorite_state(&detail, &id) {
                        if state.get("collected").and_then(Value::as_bool) == Some(false) {
                            let aweme_type =
                                value_str(&state, "type").unwrap_or_else(|| "0".into());
                            candidate = Some((id, aweme_type));
                            break;
                        }
                    }
                }
            }
        }
    }
    let Some((work_id, aweme_type)) = candidate else {
        smoke.steps.push(json!({
            "name": "favoriteCollectCycle",
            "ok": false,
            "note": "no uncollected candidate work in first liked page"
        }));
        return false;
    };
    let add = smoke
        .request_raw(
            small_account,
            Operation::FavoriteAdd,
            &[("aweme_id", &work_id), ("aweme_type", &aweme_type)],
        )
        .await;
    let add_ack = add
        .as_ref()
        .map(|data| parse_write_result(data).is_ok())
        .unwrap_or(false);
    let mut collected_seen = false;
    let mut limited = false;
    if add_ack {
        for _ in 0..8 {
            if let Ok(detail) = smoke
                .request_raw(small_account, Operation::Detail, &[("aweme_id", &work_id)])
                .await
            {
                if let Ok(state) = parse_favorite_state(&detail, &work_id) {
                    if state.get("collected").and_then(Value::as_bool) == Some(true) {
                        collected_seen = true;
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
        if !collected_seen {
            limited = true;
        }
    }
    let mut remove_ok = false;
    let mut remove_verified = false;
    if collected_seen {
        let removed = smoke
            .request_raw(
                small_account,
                Operation::FavoriteRemove,
                &[("aweme_id", &work_id), ("aweme_type", &aweme_type)],
            )
            .await;
        remove_ok = removed
            .as_ref()
            .map(|data| parse_write_result(data).is_ok())
            .unwrap_or(false);
        if remove_ok {
            for _ in 0..8 {
                if let Ok(detail) = smoke
                    .request_raw(small_account, Operation::Detail, &[("aweme_id", &work_id)])
                    .await
                {
                    if let Ok(state) = parse_favorite_state(&detail, &work_id) {
                        if state.get("collected").and_then(Value::as_bool) == Some(false) {
                            remove_verified = true;
                            break;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
        }
    }
    smoke.steps.push(json!({
        "name": "favoriteCollectCycle",
        "ok": add_ack && collected_seen && remove_ok && remove_verified,
        "workId": work_id,
        "awemeType": aweme_type,
        "addAck": add_ack,
        "collectedSeen": collected_seen,
        "removeAck": remove_ok,
        "removeVerified": remove_verified,
        "silentlyLimited": limited,
        "addError": add.err().map(|e| error_json(&e))
    }));
    ok = ok && add_ack && collected_seen && remove_ok && remove_verified;
    ok
}

async fn run_smoke(app: tauri::AppHandle) -> Value {
    let user_data = std::env::var("MYLIKE_SMOKE_USER_DATA")
        .ok()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var("APPDATA")
                .map(|appdata| PathBuf::from(appdata).join("mylike-rs-spike"))
                .unwrap_or_else(|_| std::env::temp_dir().join("mylike-rs-spike"))
        });
    let main_account = std::env::var("MYLIKE_SMOKE_MAIN_ACCOUNT")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "douyin-probe".to_string());
    let small_account = std::env::var("MYLIKE_SMOKE_SMALL_ACCOUNT")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "douyin-probe-2".to_string());
    let config = EngineConfig {
        poll_interval_ms: 500,
        request_timeout_ms: 12_000,
        wall_timeout_ms: 13_500,
        page_ready_timeout_ms: 45_000,
        page_ready_poll_ms: 250,
        probe_page_state_timeout_ms: 1_500,
        idle_release_ms: 0,
        watch_interval_ms: 1_200,
        max_attempts: 1,
        user_data_dir: user_data,
    };
    let factory = Arc::new(TauriHostFactory::new(app));
    let engine = DouyinEngine::new(factory, config, Arc::new(|| {}));
    let mut smoke = Smoke {
        engine,
        report: Map::new(),
        steps: Vec::new(),
        read_ok: true,
        write_ok: false,
        write_skipped: false,
        r4_fetch_ok: None,
    };

    // 1) identity (main)
    let mut sec_uid = String::new();
    smoke
        .step(&main_account, "self", Operation::SelfProfile, &[], |data| {
            let identity = parse_identity(data)?;
            Ok(summary_object(vec![
                (
                    "secUid",
                    Value::String(
                        identity
                            .get("remoteId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    ),
                ),
                (
                    "nickname",
                    Value::String(
                        identity
                            .get("nickname")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    ),
                ),
            ]))
        })
        .await;
    if let Some(step) = smoke.steps.last() {
        if let Some(value) = step.get("secUid").and_then(Value::as_str) {
            sec_uid = value.to_string();
        }
    }

    // 2) likes (page 1)
    let mut liked_work_id: Option<String> = None;
    let _ = smoke
        .step(
            &main_account,
            "likes",
            Operation::Likes,
            &[("max_cursor", "0"), ("count", "20")],
            |data| {
                let page = parse_liked_page(data, false)?;
                let items = page
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let first = items
                    .first()
                    .and_then(|item| item.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ok(summary_object(vec![
                    ("items", json!(items.len())),
                    (
                        "hasMore",
                        page.get("hasMore").cloned().unwrap_or(Value::Null),
                    ),
                    ("cursor", page.get("cursor").cloned().unwrap_or(Value::Null)),
                    ("firstId", json!(first)),
                ]))
            },
        )
        .await;
    if let Some(step) = smoke.steps.last() {
        liked_work_id = step
            .get("firstId")
            .and_then(Value::as_str)
            .map(str::to_string);
    }

    // 3) favorites (POST)
    let _ = smoke
        .step(
            &main_account,
            "favorites",
            Operation::Favorites,
            &[("cursor", "0"), ("count", "20")],
            |data| {
                let page = parse_favorites_page(data, false)?;
                Ok(summary_object(vec![
                    (
                        "received",
                        page.get("received").cloned().unwrap_or(Value::Null),
                    ),
                    (
                        "hasMore",
                        page.get("hasMore").cloned().unwrap_or(Value::Null),
                    ),
                    ("cursor", page.get("cursor").cloned().unwrap_or(Value::Null)),
                ]))
            },
        )
        .await;

    // 4) folders
    let mut folder_id: Option<String> = None;
    let _ = smoke
        .step(
            &main_account,
            "folders",
            Operation::Folders,
            &[("sec_user_id", &sec_uid), ("cursor", "0"), ("count", "20")],
            |data| {
                let page = parse_favorite_folders(data, false)?;
                let folders = page
                    .get("folders")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let first = folders
                    .first()
                    .and_then(|folder| folder.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ok(summary_object(vec![
                    ("folders", json!(folders.len())),
                    (
                        "hasMore",
                        page.get("hasMore").cloned().unwrap_or(Value::Null),
                    ),
                    ("cursor", page.get("cursor").cloned().unwrap_or(Value::Null)),
                    ("firstId", json!(first)),
                ]))
            },
        )
        .await;
    if let Some(step) = smoke.steps.last() {
        folder_id = step
            .get("firstId")
            .and_then(Value::as_str)
            .map(str::to_string);
    }

    // 5) folderItems
    let mut folder_work_id: Option<String> = None;
    if let Some(folder_id) = folder_id.clone() {
        let _ = smoke
            .step(
                &main_account,
                "folderItems",
                Operation::FolderItems,
                &[
                    ("collects_id", &folder_id),
                    ("cursor", "0"),
                    ("count", "20"),
                ],
                |data| {
                    let page = parse_favorites_page(data, false)?;
                    let items = page
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let first = items
                        .first()
                        .and_then(|item| item.get("id"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    Ok(summary_object(vec![
                        ("items", json!(items.len())),
                        (
                            "hasMore",
                            page.get("hasMore").cloned().unwrap_or(Value::Null),
                        ),
                        ("firstId", json!(first)),
                    ]))
                },
            )
            .await;
        if let Some(step) = smoke.steps.last() {
            folder_work_id = step
                .get("firstId")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    } else {
        smoke.read_ok = false;
        smoke
            .steps
            .push(json!({ "name": "folderItems", "ok": false, "error": "no folder id" }));
    }

    // 6) mixList
    let mut mix_id: Option<String> = None;
    let _ = smoke
        .step(
            &main_account,
            "mixList",
            Operation::MixList,
            &[("cursor", "0"), ("count", "20")],
            |data| {
                let page = parse_mix_list(data, false)?;
                let mixes = page
                    .get("mixes")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let first = mixes
                    .first()
                    .and_then(|mix| mix.get("mixId"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ok(summary_object(vec![
                    ("mixes", json!(mixes.len())),
                    (
                        "hasMore",
                        page.get("hasMore").cloned().unwrap_or(Value::Null),
                    ),
                    ("firstId", json!(first)),
                ]))
            },
        )
        .await;
    if let Some(step) = smoke.steps.last() {
        mix_id = step
            .get("firstId")
            .and_then(Value::as_str)
            .map(str::to_string);
    }

    // 7) mixItems
    if let Some(mix_id) = mix_id.clone() {
        let _ = smoke
            .step(
                &main_account,
                "mixItems",
                Operation::MixItems,
                &[("mix_id", &mix_id), ("cursor", "0"), ("count", "20")],
                |data| {
                    let page = parse_mix_page(data, &mix_id, false)?;
                    let items = page
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    Ok(summary_object(vec![
                        ("items", json!(items.len())),
                        (
                            "hasMore",
                            page.get("hasMore").cloned().unwrap_or(Value::Null),
                        ),
                        (
                            "received",
                            page.get("received").cloned().unwrap_or(Value::Null),
                        ),
                    ]))
                },
            )
            .await;
    } else {
        smoke.read_ok = false;
        smoke
            .steps
            .push(json!({ "name": "mixItems", "ok": false, "error": "no mix id" }));
    }

    // 8) detail (pick first liked work, else folder item)
    let work_id = liked_work_id
        .clone()
        .or(folder_work_id.clone())
        .unwrap_or_else(|| "7724752144720465186".to_string());
    let mut danmaku_token: Option<String> = None;
    let mut cover_url: Option<String> = None;
    let mut duration_ms: i64 = 0;
    let _ = smoke
        .step(
            &main_account,
            "detail",
            Operation::Detail,
            &[("aweme_id", &work_id)],
            |data| {
                let media = parse_media(data)?;
                let work = media.get("work").cloned().unwrap_or(Value::Null);
                let token = media
                    .get("danmaku")
                    .and_then(|d| d.get("token"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let duration = media
                    .get("danmaku")
                    .and_then(|d| d.get("durationMs"))
                    .and_then(Value::as_i64)
                    .or_else(|| work.get("durationMs").and_then(Value::as_i64))
                    .unwrap_or(0);
                Ok(summary_object(vec![
                    ("awemeId", work.get("id").cloned().unwrap_or(Value::Null)),
                    ("durationMs", json!(duration)),
                    (
                        "hasVideo",
                        json!(!media
                            .get("videos")
                            .and_then(Value::as_array)
                            .map(|v| v.is_empty())
                            .unwrap_or(true)),
                    ),
                    ("danmakuToken", json!(token.is_some())),
                    (
                        "caption",
                        json!(media
                            .get("caption")
                            .and_then(Value::as_str)
                            .map(|c| c.chars().take(40).collect::<String>())),
                    ),
                ]))
            },
        )
        .await;
    if let Some(step) = smoke.steps.last() {
        duration_ms = step.get("durationMs").and_then(Value::as_i64).unwrap_or(0);
    }
    if let Ok(data) = smoke
        .request_raw(&main_account, Operation::Detail, &[("aweme_id", &work_id)])
        .await
    {
        if let Ok(media) = parse_media(&data) {
            danmaku_token = media
                .get("danmaku")
                .and_then(|d| d.get("token"))
                .and_then(Value::as_str)
                .map(str::to_string);
            cover_url = media
                .get("work")
                .and_then(|work| work.get("coverUrl"))
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    // R4 conclusion probe: page-context fetch of a signed CDN cover (no cookies needed, but CORS applies).
    if let Some(cover_url) = cover_url {
        let host = url::Url::parse(&cover_url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .unwrap_or_default();
        let started = now_ms();
        match smoke.engine.fetch_bytes(&main_account, &cover_url).await {
            Ok(response) => {
                let ok = (200..300).contains(&response.status) && !response.bytes.is_empty();
                smoke.steps.push(json!({
                    "name": "fetchBytes",
                    "ok": ok,
                    "ms": now_ms() - started,
                    "host": host,
                    "status": response.status,
                    "contentType": response.content_type,
                    "bytes": response.bytes.len()
                }));
                eprintln!(
                    "[s3-smoke] fetchBytes: {} status={} bytes={} host={}",
                    if ok { "ok" } else { "FAIL" },
                    response.status,
                    response.bytes.len(),
                    host
                );
                smoke.r4_fetch_ok = Some(ok);
            }
            Err(error) => {
                smoke.r4_fetch_ok = Some(false);
                smoke.steps.push(json!({
                    "name": "fetchBytes",
                    "ok": false,
                    "ms": now_ms() - started,
                    "host": host,
                    "error": error_json(&error)
                }));
                eprintln!("[s3-smoke] fetchBytes: FAIL host={host} {error}");
            }
        }
    }

    // 9) comments
    let mut comment_id: Option<String> = None;
    let _ = smoke
        .step(
            &main_account,
            "comments",
            Operation::Comments,
            &[
                ("aweme_id", &work_id),
                ("cursor", "0"),
                ("count", "20"),
                ("item_type", "0"),
                ("insert_ids", ""),
                ("rcFT", ""),
            ],
            |data| {
                let page = parse_comment_page(data, &work_id, "0")?;
                let items = page
                    .get("items")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let with_replies = items
                    .iter()
                    .find(|item| item.get("replies").and_then(Value::as_i64).unwrap_or(0) > 0)
                    .and_then(|item| item.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let first = items
                    .first()
                    .and_then(|item| item.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ok(summary_object(vec![
                    ("items", json!(items.len())),
                    (
                        "nextCursor",
                        page.get("nextCursor").cloned().unwrap_or(Value::Null),
                    ),
                    ("withRepliesId", json!(with_replies)),
                    ("firstId", json!(first)),
                ]))
            },
        )
        .await;
    if let Some(step) = smoke.steps.last() {
        comment_id = step
            .get("withRepliesId")
            .and_then(Value::as_str)
            .or_else(|| step.get("firstId").and_then(Value::as_str))
            .map(str::to_string);
    }

    // 10) commentReplies
    if let Some(comment_id) = comment_id.clone() {
        let _ = smoke
            .step(
                &main_account,
                "commentReplies",
                Operation::CommentReplies,
                &[
                    ("item_id", &work_id),
                    ("comment_id", &comment_id),
                    ("cursor", "0"),
                    ("count", "20"),
                    ("item_type", "0"),
                ],
                |data| {
                    let page = parse_comment_page(data, &work_id, "0")?;
                    let items = page
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    Ok(summary_object(vec![
                        ("replies", json!(items.len())),
                        (
                            "nextCursor",
                            page.get("nextCursor").cloned().unwrap_or(Value::Null),
                        ),
                    ]))
                },
            )
            .await;
    } else {
        smoke.read_ok = false;
        smoke
            .steps
            .push(json!({ "name": "commentReplies", "ok": false, "error": "no comment id" }));
    }

    // 11) danmaku (first 32s window)
    if let Some(token) = danmaku_token.clone() {
        let duration = if duration_ms > 0 { duration_ms } else { 32_000 };
        let end = duration.min(32_000).to_string();
        let duration_text = duration.to_string();
        let _ = smoke
            .step(
                &main_account,
                "danmaku",
                Operation::Danmaku,
                &[
                    ("app_name", "aweme"),
                    ("format", "json"),
                    ("group_id", &work_id),
                    ("item_id", &work_id),
                    ("start_time", "0"),
                    ("end_time", &end),
                    ("duration", &duration_text),
                    ("authentication_token", &token),
                ],
                |data| {
                    let page = parse_danmaku(data, &work_id, 0, end.parse().unwrap_or(32_000))?;
                    let items = page
                        .get("items")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    Ok(summary_object(vec![
                        ("items", json!(items.len())),
                        ("total", page.get("total").cloned().unwrap_or(Value::Null)),
                    ]))
                },
            )
            .await;
    } else {
        smoke.read_ok = false;
        smoke
            .steps
            .push(json!({ "name": "danmaku", "ok": false, "error": "no danmaku token" }));
    }

    // 12) multi-account isolation (small account identity while main window is still open)
    let mut small_sec_uid = String::new();
    let (isolation_ok, isolation_report) = run_step(
        &smoke.engine,
        &small_account,
        "isolation",
        Operation::SelfProfile,
        &[],
        |data| {
            let identity = parse_identity(data)?;
            Ok(summary_object(vec![
                (
                    "secUid",
                    identity.get("remoteId").cloned().unwrap_or(Value::Null),
                ),
                (
                    "nickname",
                    identity.get("nickname").cloned().unwrap_or(Value::Null),
                ),
            ]))
        },
    )
    .await;
    if let Some(value) = isolation_report.get("secUid").and_then(Value::as_str) {
        small_sec_uid = value.to_string();
    }
    let isolation_ok = isolation_ok
        && !sec_uid.is_empty()
        && !small_sec_uid.is_empty()
        && sec_uid != small_sec_uid;
    smoke.steps.push(json!({
        "name": "isolation",
        "ok": isolation_ok,
        "mainSecUid": sec_uid,
        "smallSecUid": small_sec_uid,
        "sameAccount": sec_uid == small_sec_uid
    }));
    eprintln!(
        "[s3-smoke] isolation: {} (sameAccount={})",
        if isolation_ok { "ok" } else { "FAIL" },
        sec_uid == small_sec_uid
    );

    // 13) small-account write smoke (folder create/delete + net-zero collect cycle)
    let write_enabled = std::env::var("MYLIKE_SMOKE_WRITE")
        .map(|v| v != "0")
        .unwrap_or(true);
    if write_enabled && !small_sec_uid.is_empty() {
        smoke.write_ok = smoke_writes(&mut smoke, &small_account, &small_sec_uid).await;
    } else {
        smoke.write_skipped = true;
    }

    smoke.engine.release();
    let ok = smoke.read_ok && isolation_ok && (smoke.write_skipped || smoke.write_ok);
    smoke.report.insert("ok".into(), json!(ok));
    smoke.report.insert("readOk".into(), json!(smoke.read_ok));
    smoke
        .report
        .insert("isolationOk".into(), json!(isolation_ok));
    smoke
        .report
        .insert("writeSkipped".into(), json!(smoke.write_skipped));
    smoke
        .report
        .insert("r4FetchOk".into(), json!(smoke.r4_fetch_ok));
    smoke.report.insert("writeOk".into(), json!(smoke.write_ok));
    smoke.report.insert("finishedAt".into(), json!(now_ms()));
    smoke
        .report
        .insert("mainAccount".into(), json!(main_account));
    smoke
        .report
        .insert("smallAccount".into(), json!(small_account));
    smoke
        .report
        .insert("steps".into(), Value::Array(smoke.steps));
    Value::Object(smoke.report)
}

fn main() {
    let report_path = std::env::var("MYLIKE_SMOKE_REPORT")
        .ok()
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("target").join("s3-smoke-report.json"));
    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let report = run_smoke(handle.clone()).await;
                let ok = report.get("ok").and_then(Value::as_bool).unwrap_or(false);
                if let Some(parent) = report_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(
                    &report_path,
                    serde_json::to_string_pretty(&report).unwrap_or_default(),
                );
                eprintln!("[s3-smoke] done ok={ok} report={}", report_path.display());
                handle.exit(if ok { 0 } else { 1 });
            });
            Ok(())
        })
        .run(tauri::generate_context!("tauri.conf.json"))
        .expect("run tauri smoke");
}

#[allow(dead_code)]
fn _keep_imports() {
    let _: Option<PageRequest> = None;
    let _ = parse_work;
    let _ = value_i64;
    let _ = value_str;
    let _ = first_id_from_likes;
}
