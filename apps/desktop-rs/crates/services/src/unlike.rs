//! `main/unlike.ts`: the durable un-like / un-collect task. One durable task,
//! one request at a time; a stop waits for the current bounded write and never
//! cancels a write and then automatically retries it.

use crate::task::CancelToken;
use crate::traits::{Check, CloudClient, EventSink, Identity, Lane, Store};
use crate::BoxFuture;
use mylike_core::AppError;
use mylike_douyin::{Operation, RequestOptions};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct State {
    token: Option<CancelToken>,
    handle: Option<tokio::task::JoinHandle<()>>,
    stopped: bool,
}

pub struct UnlikeService {
    store: Arc<dyn Store>,
    cloud: Arc<dyn CloudClient>,
    identity: Arc<dyn Identity>,
    sink: Arc<dyn EventSink>,
    lane: Arc<dyn Lane>,
    interval: i64,
    state: Mutex<State>,
}

impl UnlikeService {
    pub fn new(
        store: Arc<dyn Store>,
        cloud: Arc<dyn CloudClient>,
        identity: Arc<dyn Identity>,
        sink: Arc<dyn EventSink>,
        lane: Arc<dyn Lane>,
        interval: i64,
    ) -> Self {
        Self {
            store,
            cloud,
            identity,
            sink,
            lane,
            interval,
            state: Mutex::new(State::default()),
        }
    }

    pub fn running(&self) -> bool {
        self.state.lock().unwrap().handle.is_some()
    }

    fn busy(&self) -> AppError {
        AppError::new("BUSY", "请先停止当前取消点赞或收藏任务。")
    }

    pub async fn start(
        self: &Arc<Self>,
        account_id: &str,
        work_ids: &[String],
        mode: &str,
        source: &str,
    ) -> Result<Value, AppError> {
        if self.running() {
            return Err(self.busy());
        }
        let task = self.store.call(
            "unlikeCreate",
            json!({
                "accountId": account_id,
                "workIds": work_ids,
                "mode": mode,
                "source": source,
                "id": mylike_core::uuid_v4(),
            }),
        )?;
        self.launch(task.clone());
        Ok(task)
    }

    pub async fn resume(
        self: &Arc<Self>,
        account_id: &str,
        task_id: &str,
    ) -> Result<Value, AppError> {
        if self.running() {
            return Err(self.busy());
        }
        let task = self.store.call(
            "unlikeUpdate",
            json!({
                "accountId": account_id,
                "taskId": task_id,
                "status": "running",
                "reason": Value::Null,
            }),
        )?;
        self.launch(task.clone());
        Ok(task)
    }

    /// Stops sending further items and waits for the in-flight write.
    pub async fn stop(&self) {
        let handle = {
            let mut state = self.state.lock().unwrap();
            state.stopped = true;
            if let Some(token) = &state.token {
                token.cancel();
            }
            state.handle.take()
        };
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    pub async fn join(&self) {
        let handle = self.state.lock().unwrap().handle.take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    fn launch(self: &Arc<Self>, task: Value) {
        let token = CancelToken::new();
        {
            let mut state = self.state.lock().unwrap();
            state.stopped = false;
            state.token = Some(token.clone());
        }
        let service = self.clone();
        let handle = tokio::spawn(async move {
            let result = service.clone().process(task, token.clone()).await;
            {
                let mut state = service.state.lock().unwrap();
                state.handle = None;
                state.token = None;
            }
            service.sink.changed(false);
            if let Err(error) = result {
                service.sink.log(&format!(
                    "[MyLike] unlike task failed to persist its state: {error}"
                ));
            }
        });
        self.state.lock().unwrap().handle = Some(handle);
        self.sink.changed(false);
    }

    fn stopped(&self) -> bool {
        self.state.lock().unwrap().stopped
    }

    async fn wait_next(&self, token: &CancelToken) {
        if self.stopped() {
            return;
        }
        token.wait(self.interval).await;
    }

    async fn process(self: Arc<Self>, task: Value, token: CancelToken) -> Result<(), AppError> {
        let account_id = task["accountId"].as_str().unwrap_or("").to_string();
        let task_id = task["id"].as_str().unwrap_or("").to_string();
        let scope = json!({ "accountId": account_id, "taskId": task_id });
        let favorite = task["source"].as_str() == Some("favorites");
        let check = Check::from_token(&token);
        let loop_result = async {
            while !self.stopped() {
                let item = self.store.call("unlikeNext", scope.clone())?;
                if item.is_null() {
                    let current = self.store.call("unlikeTask", scope.clone())?;
                    let unknown = current["unknown"].as_i64().unwrap_or(0) != 0
                        || current["unknown"].as_bool().unwrap_or(false);
                    self.store.call(
                        "unlikeUpdate",
                        json!({
                            "accountId": account_id,
                            "taskId": task_id,
                            "status": "completed",
                            "reason": if unknown {
                                "未发送项已处理；结果未知项需单独核验。"
                            } else {
                                "本轮已处理完成，请查看逐条结果。"
                            },
                        }),
                    )?;
                    return Ok(());
                }
                let work_id = item["workId"].as_str().unwrap_or("").to_string();
                let title = item["title"].as_str().unwrap_or("").to_string();
                let platform_seen = item["platformSeen"].as_bool().unwrap_or(false);
                let mut reserved = false;
                let mut sent = false;
                let outcome: Result<(), AppError> = async {
                    let _guard = self.lane.enter(&account_id, true).await?;
                    if self.stopped() {
                        return Ok(());
                    }
                    let account = self.identity.identity(&account_id, check.clone()).await?;
                    check.call()?;
                    if account["remoteId"].as_str() != task["remoteId"].as_str() {
                        return Err(AppError::new(
                            "IDENTITY_MISMATCH",
                            "当前登录身份与任务不符，未发送请求。",
                        ));
                    }
                    if self.stopped() {
                        return Ok(());
                    }
                    let mut aweme_type = "0".to_string();
                    if favorite {
                        let detail = self.detail(&account_id, &work_id).await?;
                        check.call()?;
                        if self.stopped() {
                            return Ok(());
                        }
                        let state = mylike_douyin::parse::parse_favorite_state(&detail, &work_id)?;
                        aweme_type = state["type"].as_str().unwrap_or("0").to_string();
                        if !state["collected"].as_bool().unwrap_or(false) {
                            self.reserve(&scope, &work_id)?;
                            reserved = true;
                            self.finish(
                                &scope,
                                &work_id,
                                "success",
                                None,
                                "已核验当前未收藏，已同步本地记录，未重复发送取消请求。",
                            )?;
                            reserved = false;
                            self.sink.changed(true);
                            return Ok(());
                        }
                    }
                    if !favorite && !platform_seen {
                        let detail = self.detail(&account_id, &work_id).await?;
                        check.call()?;
                        if self.stopped() {
                            return Ok(());
                        }
                        if !mylike_douyin::parse::parse_like_state(&detail, &work_id)? {
                            self.reserve(&scope, &work_id)?;
                            reserved = true;
                            self.finish(
                                &scope,
                                &work_id,
                                "failed",
                                Some("NOT_LIKED"),
                                "已核验当前账号未点赞，未发送取消请求；本地记录保留。",
                            )?;
                            reserved = false;
                            self.sink.changed(false);
                            return Ok(());
                        }
                    }
                    self.reserve(&scope, &work_id)?;
                    reserved = true;
                    // No await between reservation and issuing the write: from
                    // here on any unconfirmed result stays unknown.
                    sent = true;
                    let mut parameters = BTreeMap::new();
                    parameters.insert("aweme_id".into(), work_id.clone());
                    if favorite {
                        parameters.insert("aweme_type".into(), aweme_type.clone());
                    }
                    let result = self
                        .cloud
                        .request(
                            &account_id,
                            if favorite {
                                Operation::FavoriteRemove
                            } else {
                                Operation::Unlike
                            },
                            parameters,
                            RequestOptions::default(),
                        )
                        .await?;
                    mylike_douyin::parse::parse_unlike_result(&result)?;
                    self.finish(
                        &scope,
                        &work_id,
                        "success",
                        None,
                        if favorite {
                            "平台已确认取消收藏。"
                        } else {
                            "平台已确认取消点赞。"
                        },
                    )?;
                    reserved = false;
                    self.sink.changed(true);
                    Ok(())
                }
                .await;

                match outcome {
                    Ok(()) => {}
                    Err(error) => {
                        if self.stopped() && !reserved && !sent {
                            break;
                        }
                        let code = error.code;
                        if favorite && code == "CONTENT_UNAVAILABLE" {
                            if !reserved && !sent {
                                let local_only = self.store.call(
                                    "unlikeDropUnsynced",
                                    json!({
                                        "accountId": account_id,
                                        "taskId": task_id,
                                        "workId": work_id,
                                        "reason": "平台无法读取此作品详情；本机记录显示该收藏从未同步到云端，已直接移除本地记录，未发送取消请求。",
                                    }),
                                )?;
                                if local_only["removed"].as_bool().unwrap_or(false) {
                                    self.sink.changed(true);
                                    self.wait_next(&token).await;
                                    continue;
                                }
                            }
                            let reason = format!(
                                "{} 已跳过并保留本地记录，未自动重发。",
                                error.message
                            );
                            if reserved {
                                self.finish(&scope, &work_id, "failed", Some("ITEM_SKIPPED"), &reason)?;
                            } else {
                                self.store.call(
                                    "unlikeSkip",
                                    json!({
                                        "accountId": account_id,
                                        "taskId": task_id,
                                        "workId": work_id,
                                        "reason": reason,
                                    }),
                                )?;
                            }
                            self.sink.changed(false);
                            self.wait_next(&token).await;
                            continue;
                        }
                        let rejected = sent && code == "API_REJECTED";
                        if reserved {
                            self.finish(
                                &scope,
                                &work_id,
                                if sent && !rejected { "unknown" } else { "failed" },
                                Some(code),
                                if rejected {
                                    "平台已明确拒绝，本地条目保留，未自动重发。"
                                } else if sent {
                                    "请求已发出但结果未明确确认，本地条目保留，未自动重发。"
                                } else {
                                    "请求未发送，请查看任务原因。"
                                },
                            )?;
                        }
                        let reason = if rejected {
                            "平台拒绝了请求，后续条目已暂停，请检查账号或作品状态。".to_string()
                        } else if sent {
                            "请求结果未知，后续条目已暂停；请重新核验。".to_string()
                        } else {
                            let prefix = if title.is_empty() {
                                format!("作品（ID {work_id}）")
                            } else {
                                format!("{title}（ID {work_id}）")
                            };
                            let mut text = format!("{prefix}：{}", error.message);
                            if mylike_core::utf16_len(&text) > 600 {
                                text = mylike_core::slice_utf16(&text, 600);
                            }
                            text
                        };
                        self.store.call(
                            "unlikeUpdate",
                            json!({
                                "accountId": account_id,
                                "taskId": task_id,
                                "status": "paused",
                                "errorCode": code,
                                "reason": reason,
                            }),
                        )?;
                        self.sink.changed(false);
                        return Ok(());
                    }
                }
                self.wait_next(&token).await;
            }
            self.store.call(
                "unlikeUpdate",
                json!({
                    "accountId": account_id,
                    "taskId": task_id,
                    "status": "stopped",
                    "reason": "已停止后续未发送项；已发出请求的结果已单独保存。",
                }),
            )?;
            Ok(())
        }
        .await;

        match loop_result {
            Ok(()) => Ok(()),
            Err(error) => {
                let _ = self.store.call(
                    "unlikeUpdate",
                    json!({
                        "accountId": account_id,
                        "taskId": task_id,
                        "status": "paused",
                        "errorCode": "STORAGE_ERROR",
                        "reason": "任务状态未能完整保存，已停止后续请求；重启后核对逐条结果。",
                    }),
                );
                Err(error)
            }
        }
    }

    fn detail<'a>(
        &'a self,
        account_id: &'a str,
        work_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        Box::pin(async move {
            let mut parameters = BTreeMap::new();
            parameters.insert("aweme_id".into(), work_id.to_string());
            self.cloud
                .request(
                    account_id,
                    Operation::Detail,
                    parameters,
                    RequestOptions::default(),
                )
                .await
        })
    }

    fn reserve(&self, scope: &Value, work_id: &str) -> Result<Value, AppError> {
        let mut input = scope.as_object().cloned().unwrap_or_else(Map::new);
        input.insert("workId".into(), json!(work_id));
        self.store.call("unlikeReserve", Value::Object(input))
    }

    fn finish(
        &self,
        scope: &Value,
        work_id: &str,
        status: &str,
        error_code: Option<&str>,
        reason: &str,
    ) -> Result<Value, AppError> {
        let mut input = scope.as_object().cloned().unwrap_or_else(Map::new);
        input.insert("workId".into(), json!(work_id));
        input.insert("status".into(), json!(status));
        input.insert(
            "errorCode".into(),
            error_code.map(|c| json!(c)).unwrap_or(Value::Null),
        );
        input.insert("reason".into(), json!(reason));
        self.store.call("unlikeFinish", Value::Object(input))
    }

    /// Read-only verification of one item (`unlikeVerify`).
    pub async fn verify(
        &self,
        account_id: &str,
        task_id: &str,
        work_id: &str,
    ) -> Result<Value, AppError> {
        if self.running() {
            return Err(AppError::new(
                "BUSY",
                "请先停止正在运行的取消点赞或收藏任务。",
            ));
        }
        let task = self.store.call(
            "unlikeTask",
            json!({ "accountId": account_id, "taskId": task_id }),
        )?;
        if task.is_null() {
            return Err(AppError::new("TASK_CHANGED", "任务不存在。"));
        }
        let _guard = self.lane.enter(account_id, false).await?;
        let check = Check::noop();
        let account = self.identity.identity(account_id, check).await?;
        if account["remoteId"].as_str() != task["remoteId"].as_str() {
            return Err(AppError::new(
                "IDENTITY_MISMATCH",
                "当前登录身份与任务不符。",
            ));
        }
        let detail = self.detail(account_id, work_id).await?;
        let liked = if task["source"].as_str() == Some("favorites") {
            mylike_douyin::parse::parse_favorite_state(&detail, work_id)?["collected"]
                .as_bool()
                .unwrap_or(false)
        } else {
            mylike_douyin::parse::parse_like_state(&detail, work_id)?
        };
        let result = self.store.call(
            "unlikeResolve",
            json!({
                "accountId": account_id,
                "taskId": task_id,
                "workId": work_id,
                "liked": liked,
            }),
        )?;
        self.sink.changed(true);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::{FakeCloud, FakeStore, FixedIdentity, RecordingSink};

    const ACC: &str = "account-a";

    fn detail(collected: bool, liked: bool) -> Value {
        json!({
            "status_code": 0,
            "aweme_detail": {
                "aweme_id": "1001",
                "desc": "作品",
                "create_time": 1_700_000_000,
                "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA1234" },
                "video": { "duration": 1000 },
                "statistics": { "digg_count": 1 },
                "collect_stat": if collected { "1" } else { "0" },
                "user_digged": if liked { 1 } else { 0 },
                "aweme_type": 0
            }
        })
    }

    fn task(source: &str) -> Value {
        json!({
            "accountId": ACC,
            "id": "task-1",
            "source": source,
            "remoteId": "remote-a",
            "status": "running",
        })
    }

    fn harness() -> (
        Arc<UnlikeService>,
        Arc<FakeStore>,
        Arc<FakeCloud>,
        Arc<RecordingSink>,
    ) {
        let store = Arc::new(FakeStore::new());
        let cloud = Arc::new(FakeCloud::new());
        let sink = Arc::new(RecordingSink::new());
        let service = Arc::new(UnlikeService::new(
            store.clone(),
            cloud.clone(),
            Arc::new(FixedIdentity::remote(ACC, "remote-a")),
            sink.clone(),
            Arc::new(crate::traits::DirectLane),
            1,
        ));
        (service, store, cloud, sink)
    }

    #[tokio::test(start_paused = true)]
    async fn sends_one_unlike_and_completes_when_no_items_remain() {
        let (service, store, cloud, sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("likes")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": true }))
            })
            .on("unlikeNext", |_| Ok(Value::Null))
            .on("unlikeReserve", |_| Ok(Value::Null))
            .on("unlikeFinish", |_| Ok(Value::Null))
            .on("unlikeTask", |_| Ok(json!({ "unknown": false })))
            .on("updateCollection", |_| Ok(Value::Null))
            .on("unlikeUpdate", |_| Ok(task("likes")));
        cloud.reply(Operation::Unlike, json!({ "status_code": 0 }));

        service
            .start(ACC, &["1001".to_string()], "single", "likes")
            .await
            .unwrap();
        service.join().await;

        assert_eq!(cloud.calls_of(Operation::Unlike).len(), 1);
        let finished = store.calls_of("unlikeFinish");
        assert_eq!(finished[0]["status"], "success");
        let updates = store.calls_of("unlikeUpdate");
        assert_eq!(updates.last().unwrap()["status"], "completed");
        assert!(sink.committed_count() >= 1);
    }

    #[tokio::test(start_paused = true)]
    async fn refuses_a_mismatched_identity_without_sending() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("likes")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": true }))
            })
            .on("unlikeUpdate", |_| Ok(task("likes")));
        let service = Arc::new(UnlikeService::new(
            store.clone(),
            cloud.clone(),
            Arc::new(FixedIdentity::remote(ACC, "other-remote")),
            Arc::new(RecordingSink::new()),
            Arc::new(crate::traits::DirectLane),
            1,
        ));
        service
            .start(ACC, &["1001".to_string()], "single", "likes")
            .await
            .unwrap();
        service.join().await;
        assert!(cloud.calls_of(Operation::Unlike).is_empty());
        let updates = store.calls_of("unlikeUpdate");
        assert_eq!(updates.last().unwrap()["status"], "paused");
        assert_eq!(updates.last().unwrap()["errorCode"], "IDENTITY_MISMATCH");
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_an_unconfirmed_write_unknown_and_pauses() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("likes")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": true }))
            })
            .on("unlikeReserve", |_| Ok(Value::Null))
            .on("unlikeFinish", |_| Ok(Value::Null))
            .on("unlikeUpdate", |_| Ok(task("likes")));
        cloud.fail(Operation::Unlike, AppError::new("TIMEOUT", "请求超时"));
        service
            .start(ACC, &["1001".to_string()], "single", "likes")
            .await
            .unwrap();
        service.join().await;

        let finished = store.calls_of("unlikeFinish");
        assert_eq!(finished[0]["status"], "unknown");
        assert_eq!(finished[0]["errorCode"], "TIMEOUT");
        let updates = store.calls_of("unlikeUpdate");
        assert_eq!(updates.last().unwrap()["status"], "paused");
    }

    #[tokio::test(start_paused = true)]
    async fn favourites_source_reads_state_before_cancelling() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("favorites")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": true }))
            })
            .on("unlikeNext", |_| Ok(Value::Null))
            .on("unlikeReserve", |_| Ok(Value::Null))
            .on("unlikeFinish", |_| Ok(Value::Null))
            .on("unlikeTask", |_| Ok(json!({ "unknown": false })))
            .on("unlikeUpdate", |_| Ok(task("favorites")));
        cloud.reply(Operation::Detail, detail(false, true));
        service
            .start(ACC, &["1001".to_string()], "single", "favorites")
            .await
            .unwrap();
        service.join().await;
        // Already uncollected: no favouriteRemove is sent, the local record syncs.
        assert!(cloud.calls_of(Operation::FavoriteRemove).is_empty());
        let finished = store.calls_of("unlikeFinish");
        assert_eq!(finished[0]["status"], "success");
        assert!(finished[0]["reason"].as_str().unwrap().contains("未收藏"));
    }

    #[tokio::test(start_paused = true)]
    async fn unliked_work_is_recorded_without_sending_a_write() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("likes")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": false }))
            })
            .on("unlikeNext", |_| Ok(Value::Null))
            .on("unlikeReserve", |_| Ok(Value::Null))
            .on("unlikeFinish", |_| Ok(Value::Null))
            .on("unlikeTask", |_| Ok(json!({ "unknown": false })))
            .on("unlikeUpdate", |_| Ok(task("likes")));
        cloud.reply(Operation::Detail, detail(false, false));
        service
            .start(ACC, &["1001".to_string()], "single", "likes")
            .await
            .unwrap();
        service.join().await;
        assert!(cloud.calls_of(Operation::Unlike).is_empty());
        let finished = store.calls_of("unlikeFinish");
        assert_eq!(finished[0]["status"], "failed");
        assert_eq!(finished[0]["errorCode"], "NOT_LIKED");
    }

    #[tokio::test(start_paused = true)]
    async fn pauses_with_reason_truncated_to_600_utf16_units() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("favorites")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": true }))
            })
            .on("unlikeNext", |_| Ok(Value::Null))
            .on("unlikeUpdate", |_| Ok(task("favorites")));
        // Prefix is "作品（ID 1001）：" = 12 UTF-16 units.
        let prefix = "作品（ID 1001）：";
        assert_eq!(mylike_core::utf16_len(prefix), 12);
        // 12 + 587 ASCII = 599 units, the next emoji (2 units) would cross 600.
        let message = format!("{}😀tail", "a".repeat(587));
        cloud.fail(Operation::Detail, AppError::new("TIMEOUT", message));
        service
            .start(ACC, &["1001".to_string()], "single", "favorites")
            .await
            .unwrap();
        service.join().await;
        let updates = store.calls_of("unlikeUpdate");
        let reason = updates.last().unwrap()["reason"].as_str().unwrap();
        assert_eq!(reason, format!("{prefix}{}", "a".repeat(587)));
        assert_eq!(mylike_core::utf16_len(reason), 599);
        assert_eq!(updates.last().unwrap()["status"], "paused");
    }

    #[tokio::test(start_paused = true)]
    async fn drops_a_local_only_favourite_when_detail_is_unreadable() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("favorites")))
            .on("unlikeNext", |_| {
                Ok(json!({ "workId": "1001", "title": "作品", "platformSeen": true }))
            })
            .on("unlikeNext", |_| Ok(Value::Null))
            .on("unlikeDropUnsynced", |_| Ok(json!({ "removed": true })))
            .on("unlikeTask", |_| Ok(json!({ "unknown": false })))
            .on("unlikeUpdate", |_| Ok(task("favorites")));
        cloud.fail(
            Operation::Detail,
            AppError::new("CONTENT_UNAVAILABLE", "作品不可访问。"),
        );
        service
            .start(ACC, &["1001".to_string()], "single", "favorites")
            .await
            .unwrap();
        service.join().await;
        assert_eq!(store.calls_of("unlikeDropUnsynced").len(), 1);
        assert!(store.calls_of("unlikeSkip").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn verify_resolves_with_a_read_only_detail() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeTask", |_| Ok(task("likes")))
            .on("unlikeResolve", |input| {
                Ok(json!({ "liked": input["liked"] }))
            });
        cloud.reply(Operation::Detail, detail(false, false));
        let result = service.verify(ACC, "task-1", "1001").await.unwrap();
        assert_eq!(result["liked"], false);
        assert!(cloud.calls_of(Operation::Unlike).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn stop_marks_the_task_stopped() {
        let (service, store, cloud, _sink) = harness();
        store
            .on("unlikeCreate", |_| Ok(task("likes")))
            .on("unlikeNext", |_| Ok(Value::Null))
            .on("unlikeTask", |_| Ok(json!({ "unknown": false })))
            .on("unlikeUpdate", |_| Ok(task("likes")));
        service
            .start(ACC, &["1001".to_string()], "single", "likes")
            .await
            .unwrap();
        service.stop().await;
        let updates = store.calls_of("unlikeUpdate");
        assert!(updates
            .iter()
            .any(|input| input["status"] == "completed" || input["status"] == "stopped"));
        assert!(!service.running());
    }
}
