//! Handlers for the library / playback / media / comments / danmaku commands
//! (`application.ts` F and E groups).

use crate::state::{AppState, CommentScope, MediaScope};
use mylike_core::AppError;
use mylike_douyin::{Operation, RequestOptions};
use mylike_services::maintenance::metadata_bytes;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

impl AppState {
    pub(crate) async fn handle_query(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        self.store.call("query", input.clone())
    }

    pub(crate) async fn handle_library_overview(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        let mut overview = self.store.call("libraryOverview", input.clone())?;
        let bytes = metadata_bytes(&self.config.user_data)?;
        if let Value::Object(map) = &mut overview {
            map.insert("metadataBytes".into(), json!(bytes));
        }
        Ok(overview)
    }

    pub(crate) async fn handle_matching_ids(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.store.call("matchingIds", input.clone())
    }

    pub(crate) async fn handle_delete_local(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let request = input.clone();
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                let result = app.store.call("deleteLocal", request)?;
                app.library_changed();
                Ok(result)
            })
        })
        .await
    }

    pub(crate) async fn handle_queue_write(
        self: &Arc<Self>,
        command: &str,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let command = command.to_string();
        let request = input.clone();
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                let result = app.store.call(&command, request)?;
                if command != "queueProgress" {
                    // The media cache only keeps what playback still needs: the
                    // current work and the next one. Advancing to C drops B.
                    if let Some(cache) = &app.media_cache {
                        cache.retain_works(queued_work_ids(&result));
                        let cache = cache.clone();
                        if let Ok(handle) = tokio::runtime::Handle::try_current() {
                            handle.spawn(async move {
                                cache.prune_unretained().await;
                            });
                        }
                    }
                    if command == "queueCreate" || command == "queueDismiss" {
                        app.bump_media_epoch();
                    }
                    let queue_id = result["queueId"].as_str().unwrap_or("").to_string();
                    let revision = result["revision"].as_i64().unwrap_or(0);
                    let work_id = result
                        .get("work")
                        .and_then(|work| work.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let completed = result["completed"].as_bool().unwrap_or(false);
                    let result_account = result["accountId"].as_str().unwrap_or("").to_string();
                    let cancel_comments = app.with_state(|state| {
                        state
                            .active_comments
                            .as_mut()
                            .map(|comments| {
                                let stale = comments.queue_id != queue_id
                                    || comments.revision != revision
                                    || command == "queueDismiss";
                                if stale {
                                    comments.cancelled = true;
                                }
                                stale
                            })
                            .unwrap_or(false)
                    });
                    if cancel_comments {
                        app.engine.cancel();
                    }
                    let cancel_media = app.with_state(|state| {
                        state
                            .active_media
                            .as_mut()
                            .map(|media| {
                                // A prefetched next item becomes the current
                                // item when advancing: keep that read alive.
                                let keep = media.account_id == result_account
                                    && media.queue_id.as_deref() == Some(queue_id.as_str())
                                    && media.work_id == work_id
                                    && !completed;
                                if !keep {
                                    media.cancelled = true;
                                }
                                !keep
                            })
                            .unwrap_or(false)
                    });
                    if cancel_media {
                        app.engine.cancel();
                    }
                    app.changed();
                }
                Ok(result)
            })
        })
        .await
    }

    pub(crate) async fn handle_queue_items(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        self.store.call("queueItems", input.clone())
    }

    pub(crate) async fn handle_cancel_media(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let queue_id = input["queueId"].as_str().unwrap_or("").to_string();
        let revision = input["revision"].as_i64().unwrap_or(0);
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                let queue = app
                    .store
                    .call("queueState", json!({ "accountId": account_id }))?;
                if queue.is_null()
                    || queue["queueId"].as_str() != Some(queue_id.as_str())
                    || queue["revision"].as_i64() != Some(revision)
                {
                    return Err(AppError::new("QUEUE_CHANGED", "播放会话已变化。"));
                }
                app.bump_media_epoch();
                let had_scope = app.with_state(|state| {
                    if let Some(comments) = state.active_comments.as_mut() {
                        comments.cancelled = true;
                    }
                    state.active_media.is_some() || state.active_comments.is_some()
                });
                if had_scope {
                    app.engine.cancel();
                }
                Ok(Value::Null)
            })
        })
        .await
    }

    pub(crate) async fn handle_playback_preferences(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let preferences = self.store.call("playbackPreferences", input.clone())?;
        self.changed();
        Ok(preferences)
    }

    // ------------------------------------------------------------------- media

    pub(crate) async fn handle_media(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let work_id = input["workId"].as_str().unwrap_or("").to_string();
        let playback = input.get("playback").cloned();
        let epoch = self.media_epoch();
        let app = self.clone();
        let run_account = account_id.clone();
        self.run(&account_id, false, move |check| {
            Box::pin(async move {
                let account_id = run_account;
                let queue_id = playback
                    .as_ref()
                    .and_then(|scope| scope.get("queueId"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let cancelled = Arc::new(AtomicBool::new(false));
                let guard = {
                    let app = app.clone();
                    let cancelled = cancelled.clone();
                    let check = check.clone();
                    move || -> Result<(), AppError> {
                        check.call()?;
                        if app.media_epoch() != epoch || cancelled.load(Ordering::SeqCst) {
                            return Err(AppError::new(
                                "CANCELLED",
                                "已切换播放目标，旧取链已取消。",
                            ));
                        }
                        Ok(())
                    }
                };
                let validate_queue = {
                    let app = app.clone();
                    let account_id = account_id.clone();
                    let work_id = work_id.clone();
                    let playback = playback.clone();
                    move || -> crate::BoxFuture<'static, Result<(), AppError>> {
                        let app = app.clone();
                        let account_id = account_id.clone();
                        let work_id = work_id.clone();
                        let playback = playback.clone();
                        Box::pin(async move {
                            let Some(scope) = playback.as_ref() else {
                                return Ok(());
                            };
                            let queue = app
                                .store
                                .call("queueState", json!({ "accountId": account_id }))?;
                            let wanted_queue = scope["queueId"].as_str().unwrap_or("");
                            let wanted_revision = scope["revision"].as_i64().unwrap_or(0);
                            let queue_revision = queue["revision"].as_i64().unwrap_or(0);
                            let current = queue
                                .get("work")
                                .and_then(|work| work.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let next = queue
                                .get("next")
                                .and_then(|next| next.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let completed = queue["completed"].as_bool().unwrap_or(false);
                            let same_revision = queue_revision == wanted_revision
                                && (current == work_id || next == work_id);
                            let advanced = queue_revision > wanted_revision
                                && current == work_id
                                && !completed;
                            if queue.is_null()
                                || queue["queueId"].as_str() != Some(wanted_queue)
                                || !(same_revision || advanced)
                            {
                                return Err(AppError::new(
                                    "QUEUE_CHANGED",
                                    "播放目标已变化，旧取链已丢弃。",
                                ));
                            }
                            Ok(())
                        })
                    }
                };

                guard()?;
                validate_queue().await?;
                guard()?;

                let local_media = app
                    .store
                    .call("localWorkMedia", json!({ "workId": work_id }))?;
                if !local_media.is_null() {
                    return local_media_branch(&app, &work_id, &local_media, &guard).await;
                }

                if let Some(cache) = &app.media_cache {
                    if let Some(caption) = cache.cached_article(&work_id) {
                        let works = app
                            .store
                            .call("worksByIds", json!({ "workIds": [work_id.clone()] }))?;
                        let work = works.as_array().and_then(|items| items.first()).cloned();
                        if let Some(mut work) = work {
                            if work["mediaType"].as_str() == Some("text") {
                                guard()?;
                                if let Value::Object(map) = &mut work {
                                    map.insert("isLive".into(), json!(false));
                                }
                                return Ok(json!({
                                    "work": work,
                                    "caption": caption,
                                    "videos": [],
                                    "images": [],
                                    "music": Value::Null,
                                }));
                            }
                        }
                    }
                }

                app.with_state(|state| {
                    state.active_media = Some(MediaScope {
                        account_id: account_id.clone(),
                        work_id: work_id.clone(),
                        queue_id: queue_id.clone(),
                        cancelled: false,
                    });
                });
                let mut parameters = BTreeMap::new();
                parameters.insert("aweme_id".into(), work_id.clone());
                parameters.insert("publish_video_strategy_type".into(), "2".into());
                parameters.insert("pc_client_type".into(), "1".into());
                let result = remote_media_branch(
                    &app,
                    &account_id,
                    &work_id,
                    parameters,
                    &guard,
                    &validate_queue,
                )
                .await;
                app.with_state(|state| state.active_media = None);
                result
            })
        })
        .await
    }

    // ---------------------------------------------------------------- comments

    pub(crate) async fn handle_comments(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let work_id = input["workId"].as_str().unwrap_or("").to_string();
        let queue_id = input["queueId"].as_str().unwrap_or("").to_string();
        let revision = input["revision"].as_i64().unwrap_or(0);
        let comment_id = input
            .get("commentId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let cursor = input["cursor"].as_str().unwrap_or("0").to_string();
        let operation = if comment_id.is_some() {
            Operation::CommentReplies
        } else {
            Operation::Comments
        };
        let app = self.clone();
        let run_account = account_id.clone();
        self.run(&account_id, false, move |check| {
            Box::pin(async move {
                let account_id = run_account;
                let scope = Arc::new(Mutex::new(CommentScope {
                    queue_id: queue_id.clone(),
                    revision,
                    cancelled: false,
                }));
                let assert_scope = {
                    let app = app.clone();
                    let scope = scope.clone();
                    let account_id = account_id.clone();
                    let work_id = work_id.clone();
                    let queue_id = queue_id.clone();
                    let check = check.clone();
                    move || -> crate::BoxFuture<'static, Result<(), AppError>> {
                        let app = app.clone();
                        let scope = scope.clone();
                        let account_id = account_id.clone();
                        let work_id = work_id.clone();
                        let queue_id = queue_id.clone();
                        let check = check.clone();
                        Box::pin(async move {
                            check.call()?;
                            if scope.lock().unwrap_or_else(|p| p.into_inner()).cancelled {
                                return Err(AppError::new(
                                    "CANCELLED",
                                    "作品已切换，旧评论请求已取消。",
                                ));
                            }
                            let queue = app
                                .store
                                .call("queueState", json!({ "accountId": account_id }))?;
                            let current = queue
                                .get("work")
                                .and_then(|work| work.get("id"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if queue.is_null()
                                || queue["queueId"].as_str() != Some(queue_id.as_str())
                                || queue["revision"].as_i64() != Some(revision)
                                || current != work_id
                            {
                                return Err(AppError::new(
                                    "QUEUE_CHANGED",
                                    "作品已切换，请重新加载评论。",
                                ));
                            }
                            Ok(())
                        })
                    }
                };

                assert_scope().await?;
                app.engine.assert_available(&account_id, operation)?;
                app.with_state(|state| {
                    state.active_comments = Some(CommentScope {
                        queue_id: queue_id.clone(),
                        revision,
                        cancelled: false,
                    });
                });
                let result = async {
                    app.identity_account(&account_id, &check).await?;
                    assert_scope().await?;
                    let mut parameters = BTreeMap::new();
                    parameters.insert("cursor".into(), cursor.clone());
                    parameters.insert("count".into(), "20".into());
                    parameters.insert("item_type".into(), "0".into());
                    match &comment_id {
                        Some(comment_id) => {
                            parameters.insert("item_id".into(), work_id.clone());
                            parameters.insert("comment_id".into(), comment_id.clone());
                        }
                        None => {
                            parameters.insert("aweme_id".into(), work_id.clone());
                            parameters.insert("insert_ids".into(), String::new());
                            parameters.insert("rcFT".into(), String::new());
                        }
                    }
                    assert_scope().await?;
                    let data = app
                        .engine
                        .request(
                            &account_id,
                            operation,
                            parameters,
                            RequestOptions::default(),
                        )
                        .await?;
                    assert_scope().await?;
                    mylike_douyin::parse::parse_comment_page(&data, &work_id, &cursor)
                }
                .await;
                app.with_state(|state| {
                    if state
                        .active_comments
                        .as_ref()
                        .map(|comments| {
                            comments.queue_id == queue_id && comments.revision == revision
                        })
                        .unwrap_or(false)
                    {
                        state.active_comments = None;
                    }
                });
                result
            })
        })
        .await
    }

    // ----------------------------------------------------------------- danmaku

    pub(crate) async fn handle_danmaku(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let work_id = input["workId"].as_str().unwrap_or("").to_string();
        let token = input["token"].as_str().unwrap_or("").to_string();
        let duration_ms = input["durationMs"].as_i64().unwrap_or(0);
        let start = input["start"].as_i64().unwrap_or(0);
        let end = input["end"].as_i64().unwrap_or(0);
        // Danmaku windows are fetched while playback continues, so they skip
        // the global busy flag and only take a turn in the request lane.
        let _guard = self.lane.enter(&account_id, true).await?;
        if self.closing() {
            return Err(AppError::new("CLOSING", "应用正在退出，未发送新的请求。"));
        }
        self.active(&account_id).await?;
        let mut parameters = BTreeMap::new();
        parameters.insert("group_id".into(), work_id.clone());
        parameters.insert("item_id".into(), work_id.clone());
        parameters.insert("start_time".into(), start.to_string());
        parameters.insert("end_time".into(), end.to_string());
        parameters.insert("duration".into(), duration_ms.to_string());
        parameters.insert("authentication_token".into(), token);
        let data = self
            .engine
            .request(
                &account_id,
                Operation::Danmaku,
                parameters,
                RequestOptions::default(),
            )
            .await?;
        mylike_douyin::parse::parse_danmaku(&data, &work_id, start, end)
    }
}

async fn local_media_branch(
    app: &Arc<AppState>,
    work_id: &str,
    local_media: &Value,
    guard: &impl Fn() -> Result<(), AppError>,
) -> Result<Value, AppError> {
    let works = app
        .store
        .call("worksByIds", json!({ "workIds": [work_id] }))?;
    let mut work = works
        .as_array()
        .and_then(|items| items.first())
        .cloned()
        .ok_or_else(|| AppError::new("WORK_NOT_FOUND", "本地作品已不存在，请重新扫描文件夹。"))?;
    guard()?;
    let encoded = encode_uri_component(work_id);
    if local_media["kind"].as_str() == Some("text") {
        let text_path = local_media["textPath"].as_str().map(str::to_string);
        let info = text_path
            .as_ref()
            .and_then(|path| std::fs::metadata(path).ok())
            .filter(|info| info.is_file());
        let Some(info) = info else {
            return Err(AppError::new(
                "WORK_NOT_FOUND",
                format!(
                    "找不到本地文字作品文件{}，请确认磁盘上的文件仍在。",
                    text_path
                        .as_ref()
                        .map(|path| format!("：{path}"))
                        .unwrap_or_default()
                ),
            ));
        };
        guard()?;
        let name = text_path
            .as_ref()
            .and_then(|path| path.rsplit(['/', '\\']).next())
            .unwrap_or("")
            .to_string();
        let modified = info
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0);
        if let Value::Object(map) = &mut work {
            map.insert("isLive".into(), json!(false));
        }
        return Ok(json!({
            "work": work,
            "caption": "",
            "textBook": {
                "url": app.config.origin.local_book(&encoded),
                "name": name,
                "fingerprint": format!("{}-{}", info.len(), modified),
            },
            "videos": [],
            "images": [],
            "music": Value::Null,
        }));
    }
    let video_parts: Vec<String> = if local_media["kind"].as_str() == Some("video") {
        local_media["videoPaths"]
            .as_array()
            .map(|paths| {
                (0..paths.len())
                    .map(|index| app.config.origin.local_video(&encoded, index))
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let images: Vec<Value> = if local_media["kind"].as_str() == Some("gallery") {
        local_media["imagePaths"]
            .as_array()
            .map(|paths| {
                (0..paths.len())
                    .map(|index| {
                        json!({
                            "url": app.config.origin.local_image(&encoded, index),
                            "liveUrl": Value::Null,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let live = work["isLive"].as_bool().unwrap_or(false);
    if let Value::Object(map) = &mut work {
        map.insert("isLive".into(), json!(live));
    }
    let mut out = Map::new();
    out.insert("work".into(), work);
    out.insert("caption".into(), json!(""));
    out.insert(
        "videos".into(),
        json!(video_parts.iter().take(1).cloned().collect::<Vec<_>>()),
    );
    if video_parts.len() > 1 {
        out.insert("videoParts".into(), json!(video_parts));
    }
    out.insert("images".into(), Value::Array(images));
    out.insert("music".into(), Value::Null);
    Ok(Value::Object(out))
}

async fn remote_media_branch(
    app: &Arc<AppState>,
    account_id: &str,
    work_id: &str,
    parameters: BTreeMap<String, String>,
    guard: &impl Fn() -> Result<(), AppError>,
    validate_queue: &impl Fn() -> crate::BoxFuture<'static, Result<(), AppError>>,
) -> Result<Value, AppError> {
    let raw = app
        .engine
        .request(
            account_id,
            Operation::Detail,
            parameters,
            RequestOptions::default(),
        )
        .await?;
    let mut media = mylike_douyin::parse::parse_media(&raw)?;
    guard()?;
    if media["work"]["id"].as_str() != Some(work_id) {
        return Err(AppError::new(
            "INVALID_RESPONSE",
            "作品详情与请求目标不一致。",
        ));
    }
    if media["caption"].as_str().unwrap_or("").trim().is_empty() {
        let stored = app
            .store
            .call("worksByIds", json!({ "workIds": [work_id] }))?
            .as_array()
            .and_then(|items| items.first())
            .cloned();
        guard()?;
        let stored_text =
            stored.as_ref().and_then(|work| work["mediaType"].as_str()) == Some("text");
        if media["work"]["mediaType"].as_str() == Some("text") || stored_text {
            return Err(AppError::new(
                "CONTENT_UNAVAILABLE",
                "平台没有返回这个文字作品的正文，作品可能已删除或不可访问。",
            ));
        }
    }
    app.store
        .call("updateWork", json!({ "work": media["work"] }))?;
    app.library_changed();
    validate_queue().await?;
    guard()?;
    if let Some(cache) = &app.media_cache {
        if let Some(local) = cache.local_urls(&media) {
            if let Value::Object(map) = &mut media {
                map.insert("local".into(), local);
            }
        }
        cache.cache_work(account_id, &media).await;
    }
    Ok(media)
}

/// Works whose cached media playback still needs: the current work, plus the
/// next one while the queue is not completed.
fn queued_work_ids(queue: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    if let Some(work_id) = queue["work"]["id"].as_str() {
        ids.push(work_id.to_string());
    }
    if !queue["completed"].as_bool().unwrap_or(false) {
        if let Some(next_id) = queue["next"]["id"].as_str() {
            if !ids.iter().any(|id| id == next_id) {
                ids.push(next_id.to_string());
            }
        }
    }
    ids
}

/// `encodeURIComponent` for the local protocol path segments.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uri_component_encoding_matches_javascript() {
        assert_eq!(encode_uri_component("123"), "123");
        assert_eq!(encode_uri_component("local-abc"), "local-abc");
        assert_eq!(encode_uri_component("a b"), "a%20b");
        assert_eq!(encode_uri_component("a/b"), "a%2Fb");
    }

    #[test]
    fn queued_work_ids_keep_the_current_and_next_work_only() {
        let playing = json!({ "work": { "id": "B" }, "next": { "id": "C" }, "completed": false });
        assert_eq!(queued_work_ids(&playing), vec!["B", "C"]);

        let last = json!({ "work": { "id": "D" }, "next": Value::Null, "completed": false });
        assert_eq!(queued_work_ids(&last), vec!["D"]);

        let completed = json!({ "work": { "id": "C" }, "next": { "id": "D" }, "completed": true });
        assert_eq!(queued_work_ids(&completed), vec!["C"]);

        // A single-work queue never lists the current work twice.
        let single = json!({ "work": { "id": "A" }, "next": Value::Null, "completed": false });
        assert_eq!(queued_work_ids(&single), vec!["A"]);
    }
}
