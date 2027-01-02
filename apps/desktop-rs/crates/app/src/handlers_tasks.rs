//! Handlers for the collection / favourites-sync / un-like commands
//! (`application.ts` B-group).

use crate::state::AppState;
use mylike_core::AppError;
use mylike_douyin::{Operation, RequestOptions};
use mylike_services::traits::EventSink;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

impl AppState {
    /// `favoriteReadOperation(accountId, mode, probe)`.
    pub(crate) async fn favorite_read_operation(
        &self,
        account_id: &str,
        mode: &str,
        probe: bool,
    ) -> Result<Operation, AppError> {
        let task = self.store.call(
            "favoritesTask",
            json!({ "accountId": account_id, "mode": mode }),
        )?;
        let status = task["status"].as_str().unwrap_or("");
        if mode == "update"
            || task.is_null()
            || status == "completed"
            || (probe && status == "partial")
        {
            return Ok(Operation::Favorites);
        }
        if status == "partial" {
            let truthy = |value: Option<&Value>| {
                value
                    .map(|value| {
                        value.as_bool().unwrap_or(false) || value.as_i64().unwrap_or(0) != 0
                    })
                    .unwrap_or(false)
            };
            let incomplete = truthy(task.get("incomplete"));
            let deferred = truthy(task.get("foldersDeferred"));
            return Ok(if incomplete || !deferred {
                Operation::Favorites
            } else {
                Operation::FolderItems
            });
        }
        Ok(match task["stage"].as_str() {
            Some("folders") => Operation::Folders,
            Some("folder") => Operation::FolderItems,
            _ => Operation::Favorites,
        })
    }

    // ------------------------------------------------------------- collection

    pub(crate) async fn handle_collection_start(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let mode = input["mode"].as_str().unwrap_or("update").to_string();
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                app.assert_available(&account_id, &[Operation::Likes])?;
                if app.unlike.running() || app.favorites.running() {
                    return Err(AppError::new(
                        "BUSY",
                        "请先停止其他采集或取消点赞 / 收藏任务。",
                    ));
                }
                let (mode, origin) = if mode == "like-order" {
                    ("full".to_string(), Some("like-order"))
                } else {
                    (mode, None)
                };
                app.collection.start(&account_id, &mode, origin).await
            })
        })
        .await
    }

    pub(crate) async fn handle_collection_control(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let task_id = input["taskId"].as_str().unwrap_or("").to_string();
        let action = input["action"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        if action == "resume" {
            if self.unlike.running() || self.favorites.running() {
                return Err(AppError::new("BUSY", "请先停止取消点赞 / 收藏任务。"));
            }
            let app = self.clone();
            return self
                .exclusive(move || {
                    Box::pin(async move {
                        app.assert_available(&account_id, &[Operation::Likes])?;
                        if app.unlike.running() || app.favorites.running() {
                            return Err(AppError::new(
                                "BUSY",
                                "请先停止收藏同步或取消点赞 / 收藏任务。",
                            ));
                        }
                        app.collection.control(&account_id, &task_id, &action).await
                    })
                })
                .await;
        }
        self.collection
            .control(&account_id, &task_id, &action)
            .await
    }

    pub(crate) async fn handle_collect_page(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let keep_checkpoint = input["continue"].as_bool().unwrap_or(false);
        self.active(&account_id).await?;
        self.assert_available(&account_id, &[Operation::Likes])?;
        if self.collection.running() || self.favorites.running() {
            return Err(AppError::new("BUSY", "请先暂停自动采集，再进行单页检查。"));
        }
        let app = self.clone();
        let run_account = account_id.clone();
        self.run(&account_id, false, move |check| {
            Box::pin(async move {
                let account_id = run_account;
                let account = app.identity_account(&account_id, &check).await?;
                check.call()?;
                let saved = app
                    .store
                    .call("checkpoint", json!({ "accountId": account_id }))?;
                let checkpoint = if keep_checkpoint {
                    saved.clone()
                } else {
                    Value::Null
                };
                let has_more = checkpoint
                    .get("hasMore")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !checkpoint.is_null() && !has_more {
                    return Err(AppError::new(
                        "NO_MORE",
                        "当前断点已到列表末尾；可从头采集检查新增。",
                    ));
                }
                let cursor = checkpoint
                    .get("cursor")
                    .and_then(Value::as_str)
                    .unwrap_or("0")
                    .to_string();
                let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
                let mut parameters = BTreeMap::new();
                parameters.insert("sec_user_id".into(), remote_id.clone());
                parameters.insert("max_cursor".into(), cursor.clone());
                parameters.insert("min_cursor".into(), "0".into());
                parameters.insert("count".into(), "18".into());
                parameters.insert("publish_video_strategy_type".into(), "2".into());
                parameters.insert("pc_client_type".into(), "1".into());
                let raw = app
                    .engine
                    .request(
                        &account_id,
                        Operation::Likes,
                        parameters,
                        RequestOptions::default(),
                    )
                    .await?;
                let page = mylike_douyin::parse::parse_liked_page(&raw, false)?;
                check.call()?;
                if page["hasMore"].as_bool().unwrap_or(false)
                    && page["cursor"].as_str() == Some(cursor.as_str())
                {
                    return Err(AppError::new(
                        "CURSOR_STALLED",
                        "分页游标没有前进，已停止以避免重复空转。",
                    ));
                }
                let saved_has_more = saved
                    .get("hasMore")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let mut request = json!({
                    "accountId": account_id,
                    "remoteId": remote_id,
                    "preserveCheckpoint": !keep_checkpoint && saved_has_more,
                });
                if let Value::Object(map) = &page {
                    for (key, value) in map {
                        request[key.clone()] = value.clone();
                    }
                }
                let result = app.store.call("savePage", request)?;
                app.bump_library_revision();
                app.sink.record(
                    &account_id,
                    json!({
                        "kind": "task",
                        "message": format!(
                            "单页检查完成：接收 {} 条，新增 {} 条。",
                            result["received"].as_i64().unwrap_or(0),
                            result["added"].as_i64().unwrap_or(0)
                        ),
                    }),
                );
                app.changed();
                Ok(result)
            })
        })
        .await
    }

    pub(crate) async fn handle_runtime_events(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        self.store
            .call("runtimeEvents", json!({ "accountId": account_id }))
    }

    // -------------------------------------------------------------- favourites

    pub(crate) async fn handle_favorites_start(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let mode = input
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("sync")
            .to_string();
        let stage = input
            .get("stage")
            .and_then(Value::as_str)
            .map(str::to_string);
        let folder_id = input
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                let operation = match stage.as_deref() {
                    Some("folders") => Operation::Folders,
                    Some("folder") => Operation::FolderItems,
                    _ => {
                        app.favorite_read_operation(&account_id, &mode, false)
                            .await?
                    }
                };
                app.assert_available(&account_id, &[operation])?;
                if app.collection.running() || app.unlike.running() {
                    return Err(AppError::new(
                        "BUSY",
                        "请先暂停喜欢采集或取消点赞 / 收藏任务。",
                    ));
                }
                let stage = stage.unwrap_or_else(|| "all".to_string());
                app.favorites
                    .start(&account_id, &mode, &stage, folder_id.as_deref())
                    .await
            })
        })
        .await
    }

    pub(crate) async fn handle_favorites_probe(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        let operation = self
            .favorite_read_operation(&account_id, "sync", true)
            .await?;
        self.assert_available(&account_id, &[operation])?;
        if self.collection.running() || self.unlike.running() || self.favorites.running() {
            return Err(AppError::new("BUSY", "请先暂停自动任务，再进行收藏检查。"));
        }
        let app = self.clone();
        let run_account = account_id.clone();
        self.run(&account_id, false, move |check| {
            Box::pin(async move { app.favorites.probe(&run_account, check).await })
        })
        .await
    }

    pub(crate) async fn handle_favorites_control(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let task_id = input["taskId"].as_str().unwrap_or("").to_string();
        let action = input["action"].as_str().unwrap_or("").to_string();
        let mode = input
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("sync")
            .to_string();
        self.active(&account_id).await?;
        if action == "resume" {
            if self.collection.running() || self.unlike.running() {
                return Err(AppError::new(
                    "BUSY",
                    "请先暂停喜欢采集或取消点赞 / 收藏任务。",
                ));
            }
            let app = self.clone();
            return self
                .exclusive(move || {
                    Box::pin(async move {
                        let operation = app
                            .favorite_read_operation(&account_id, &mode, false)
                            .await?;
                        app.assert_available(&account_id, &[operation])?;
                        if app.collection.running() || app.unlike.running() {
                            return Err(AppError::new("BUSY", "其他任务正在运行。"));
                        }
                        app.favorites
                            .control(&account_id, &task_id, &action, &mode)
                            .await
                    })
                })
                .await;
        }
        self.favorites
            .control(&account_id, &task_id, &action, &mode)
            .await
    }

    // ------------------------------------------------------------------ unlike

    fn unlike_operations(source: &str) -> Vec<Operation> {
        if source == "favorites" {
            vec![Operation::Detail, Operation::FavoriteRemove]
        } else {
            vec![Operation::Unlike]
        }
    }

    pub(crate) async fn handle_unlike_start(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let work_ids: Vec<String> = input["workIds"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let mode = input["mode"].as_str().unwrap_or("single").to_string();
        let source = input["source"].as_str().unwrap_or("likes").to_string();
        self.active(&account_id).await?;
        self.assert_available(&account_id, &Self::unlike_operations(&source))?;
        self.collection.pause().await;
        self.favorites.pause().await;
        self.favorite_actions.idle(false);
        self.lane.idle().await;
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                if app.lane.pending() || app.collection.running() || app.favorites.running() {
                    return Err(AppError::new("BUSY", "请等待当前页面请求结束。"));
                }
                app.assert_available(&account_id, &Self::unlike_operations(&source))?;
                app.unlike
                    .start(&account_id, &work_ids, &mode, &source)
                    .await
            })
        })
        .await
    }

    pub(crate) async fn handle_unlike_control(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let task_id = input["taskId"].as_str().unwrap_or("").to_string();
        let action = input["action"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        let task = self.store.call(
            "unlikeTask",
            json!({ "accountId": account_id, "taskId": task_id }),
        )?;
        let source = task["source"].as_str().unwrap_or("likes").to_string();
        if action == "resume" {
            self.assert_available(&account_id, &Self::unlike_operations(&source))?;
            self.collection.pause().await;
            self.favorites.pause().await;
            self.favorite_actions.idle(false);
            self.lane.idle().await;
            let app = self.clone();
            return self
                .exclusive(move || {
                    Box::pin(async move {
                        app.active(&account_id).await?;
                        if app.lane.pending() || app.collection.running() || app.favorites.running()
                        {
                            return Err(AppError::new("BUSY", "请等待当前页面请求结束。"));
                        }
                        app.assert_available(&account_id, &Self::unlike_operations(&source))?;
                        app.unlike.resume(&account_id, &task_id).await
                    })
                })
                .await;
        }
        if task["status"].as_str() == Some("running") {
            self.unlike.stop().await;
        }
        let refreshed = self.store.call(
            "unlikeTask",
            json!({ "accountId": account_id, "taskId": task_id }),
        )?;
        if refreshed["status"].as_str() != Some("stopped") {
            let mut request = input.clone();
            request["status"] = json!("stopped");
            request["reason"] = json!("已停止后续未发送项。");
            self.store.call("unlikeUpdate", request)?;
        }
        self.changed();
        self.store.call(
            "unlikeTask",
            json!({ "accountId": account_id, "taskId": task_id }),
        )
    }

    pub(crate) async fn handle_unlike_read(
        self: &Arc<Self>,
        method: &str,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        self.store.call(method, input.clone())
    }

    pub(crate) async fn handle_unlike_verify(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let task_id = input["taskId"].as_str().unwrap_or("").to_string();
        let work_id = input["workId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.assert_available(&account_id, &[Operation::Detail])?;
        self.unlike.verify(&account_id, &task_id, &work_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ports::AppLane;
    use crate::testing::{build, ACCOUNT};
    use std::sync::{Mutex, Weak};

    fn identity_reply() -> Value {
        json!({
            "user": {
                "sec_uid": "MS4wLjABAAAA_test_identity",
                "nickname": "测试账号",
                "avatar_thumb": { "url_list": [] }
            }
        })
    }

    fn favorites_page() -> Value {
        json!({
            "status_code": 0,
            "has_more": 0,
            "cursor": "5",
            "aweme_list": [{
                "aweme_id": "1",
                "desc": "work-1",
                "create_time": 1_700_000_000,
                "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA1234" },
                "video": { "duration": 1000 },
                "statistics": { "digg_count": 1 }
            }],
        })
    }

    fn task_row() -> Value {
        json!({
            "accountId": ACCOUNT,
            "id": "task-1",
            "mode": "sync",
            "status": "running",
            "stage": "all",
            "cursor": "0",
        })
    }

    #[tokio::test]
    async fn favorites_probe_runs_inside_the_run_guard() {
        let harness = build();
        let slot: Arc<Mutex<Option<Weak<AppState>>>> = Arc::new(Mutex::new(None));
        let observed: Arc<Mutex<Vec<(bool, bool)>>> = Arc::new(Mutex::new(Vec::new()));
        {
            let slot = slot.clone();
            let observed = observed.clone();
            harness.store.set("favoritesTask", move |_| {
                if let Some(app) = slot.lock().unwrap().as_ref().and_then(Weak::upgrade) {
                    observed
                        .lock()
                        .unwrap()
                        .push((app.busy(), app.lane.pending()));
                }
                Ok(task_row())
            });
        }
        *slot.lock().unwrap() = Some(Arc::downgrade(&harness.app));
        harness
            .engine
            .reply(Operation::SelfProfile, identity_reply());
        harness.engine.reply(Operation::Favorites, favorites_page());

        let result = harness
            .app
            .handle_favorites_probe(&json!({ "accountId": ACCOUNT }))
            .await
            .unwrap();
        assert_eq!(result["stage"], "all");
        assert_eq!(result["count"], 1);
        assert_eq!(result["hasMore"], false);
        // The first read is the pre-run operation lookup; the second one runs
        // inside `run` with the busy flag set and the lane held.
        assert_eq!(
            *observed.lock().unwrap(),
            vec![(false, false), (true, true)]
        );
        assert!(!harness.app.busy());
        assert!(!harness.app.lane.pending());
        assert_eq!(harness.engine.operations(), vec!["self", "favorites"]);
    }

    #[tokio::test]
    async fn favorites_probe_obeys_the_closing_gate_inside_run() {
        let harness = build();
        harness.store.set("favoritesTask", |_| Ok(task_row()));
        harness.app.set_closing(true);
        let error = harness
            .app
            .handle_favorites_probe(&json!({ "accountId": ACCOUNT }))
            .await
            .unwrap_err();
        assert_eq!(error.code, "CLOSING");
        assert!(harness.engine.operations().is_empty());
        assert!(!harness.app.busy());
        assert!(!harness.app.lane.pending());
    }

    #[tokio::test]
    async fn favorites_probe_discards_a_stale_result_after_an_epoch_change() {
        let harness = build();
        let slot: Arc<Mutex<Option<Weak<AppState>>>> = Arc::new(Mutex::new(None));
        {
            let slot = slot.clone();
            harness.store.set("favoritesTask", move |_| {
                if let Some(app) = slot.lock().unwrap().as_ref().and_then(Weak::upgrade) {
                    // Bump the epoch once the probe is inside the run guard.
                    if app.busy() {
                        app.bump_epoch();
                    }
                }
                Ok(task_row())
            });
        }
        *slot.lock().unwrap() = Some(Arc::downgrade(&harness.app));
        harness
            .engine
            .reply(Operation::SelfProfile, identity_reply());
        harness.engine.reply(Operation::Favorites, favorites_page());

        let error = harness
            .app
            .handle_favorites_probe(&json!({ "accountId": ACCOUNT }))
            .await
            .unwrap_err();
        assert_eq!(error.code, "CANCELLED");
        // Identity was requested, but the stale probe never sent the
        // favourites request.
        assert_eq!(harness.engine.operations(), vec!["self"]);
        assert!(!harness.app.busy());
        assert!(!harness.app.lane.pending());
    }
}
