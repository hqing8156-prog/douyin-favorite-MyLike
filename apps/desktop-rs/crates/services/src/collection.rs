//! `main/collection.ts` + `main/collection-policy.ts`: the durable like-list
//! collection task (checkpoint, cursor traversal, tail confirmation, segment
//! recycling, pause/resume/stop).

use crate::task::CancelToken;
use crate::traits::{Check, Clock, CloudClient, EventSink, Identity, Lane, Store};
use mylike_core::AppError;
use mylike_douyin::read_recovery::{EmptyPageTraversal, EndConfirmation, PageProgress};
use mylike_douyin::recovery::{read_recovery, ReadRecoverySource, RecoveryActivity};
use mylike_douyin::{Operation, RequestOptions};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

/// `collection-policy.ts` — shared by likes and favorites.
#[derive(Debug, Clone, Copy)]
pub struct CollectionPolicy {
    pub interval: i64,
    pub retry: i64,
    pub pages_per_segment: i64,
    pub segment_ms: i64,
    pub cooldown: i64,
}

impl Default for CollectionPolicy {
    fn default() -> Self {
        Self {
            interval: 800,
            retry: 3000,
            pages_per_segment: 24,
            segment_ms: 180_000,
            cooldown: 1500,
        }
    }
}

const NO_AVAILABLE_ITEMS: &str =
    "平台暂未返回可采集内容，可能是临时限制或内容不可访问，尚未确认末尾。断点已保留，请稍后继续。";

/// `collection.ts` `originText(origin)` — label for a full scan's origin.
fn origin_text(origin: Option<&str>) -> &'static str {
    match origin {
        Some("rescan") => "重新扫描列表",
        Some("like-order") => "补齐点赞顺序",
        _ => "完整采集",
    }
}

#[derive(Default)]
struct State {
    current: Option<Value>,
    token: Option<CancelToken>,
    handle: Option<tokio::task::JoinHandle<()>>,
    activity: Option<String>,
    page_times: Vec<i64>,
    started_at: i64,
    estimated_pages: Option<i64>,
}

pub struct CollectionService {
    store: Arc<dyn Store>,
    cloud: Arc<dyn CloudClient>,
    identity: Arc<dyn Identity>,
    sink: Arc<dyn EventSink>,
    lane: Arc<dyn Lane>,
    clock: Arc<dyn Clock>,
    policy: CollectionPolicy,
    state: Mutex<State>,
    on_full_traversal_complete: Option<Arc<dyn Fn(&str) + Send + Sync>>,
}

impl CollectionService {
    pub fn new(
        store: Arc<dyn Store>,
        cloud: Arc<dyn CloudClient>,
        identity: Arc<dyn Identity>,
        sink: Arc<dyn EventSink>,
        lane: Arc<dyn Lane>,
        clock: Arc<dyn Clock>,
        policy: CollectionPolicy,
    ) -> Self {
        Self {
            store,
            cloud,
            identity,
            sink,
            lane,
            clock,
            policy,
            state: Mutex::new(State::default()),
            on_full_traversal_complete: None,
        }
    }

    pub fn on_full_traversal_complete(mut self, hook: Arc<dyn Fn(&str) + Send + Sync>) -> Self {
        self.on_full_traversal_complete = Some(hook);
        self
    }

    pub fn running(&self) -> bool {
        self.state.lock().unwrap().handle.is_some()
    }

    pub fn activity(&self) -> Option<String> {
        self.state.lock().unwrap().activity.clone()
    }

    /// Timing and size estimate for the running task; `null` when idle.
    pub fn progress(&self) -> Value {
        let state = self.state.lock().unwrap();
        if state.handle.is_none() {
            return Value::Null;
        }
        let recent: Vec<i64> = state
            .page_times
            .iter()
            .rev()
            .take(12)
            .rev()
            .copied()
            .collect();
        let page_ms = if recent.len() >= 2 {
            Some((recent[recent.len() - 1] - recent[0]) / (recent.len() as i64 - 1))
        } else {
            None
        };
        json!({
            "startedAt": state.started_at,
            "pageMs": page_ms,
            "estimatedPages": state.estimated_pages,
        })
    }

    fn estimate(&self, account_id: &str) -> Option<i64> {
        let info = self
            .store
            .call("collectionEstimate", json!({ "accountId": account_id }))
            .ok()?;
        let likes = info["likes"].as_i64().unwrap_or(0);
        let from_likes = if likes > 0 { (likes + 17) / 18 } else { 0 };
        let last = info["lastFullPages"].as_i64().unwrap_or(0);
        let pages = from_likes.max(last);
        if pages > 0 {
            Some(pages)
        } else {
            None
        }
    }

    fn launch(self: &Arc<Self>, task: Value, estimated_pages: Option<i64>) {
        let token = CancelToken::new();
        {
            let mut state = self.state.lock().unwrap();
            state.current = Some(task.clone());
            state.page_times.clear();
            state.started_at = self.clock.now_ms();
            state.estimated_pages = estimated_pages;
            state.token = Some(token.clone());
        }
        let service = self.clone();
        let handle = tokio::spawn(async move {
            service.clone().collect(task, token).await;
            let finished = {
                let mut state = service.state.lock().unwrap();
                let finished = state.current.clone();
                state.activity = None;
                state.page_times.clear();
                state.estimated_pages = None;
                state.handle = None;
                state.token = None;
                finished
            };
            service.sink.changed(false);
            // After a completed full traversal the like list was read end to
            // end; the availability check may take over.
            if let Some(finished) = finished {
                if finished["status"] == "completed" && finished["mode"] == "full" {
                    if let Some(hook) = &service.on_full_traversal_complete {
                        hook(finished["accountId"].as_str().unwrap_or(""));
                    }
                }
            }
        });
        self.state.lock().unwrap().handle = Some(handle);
        self.sink.changed(false);
    }

    /// `start(accountId, mode, origin)` — returns the durable task row.
    pub async fn start(
        self: &Arc<Self>,
        account_id: &str,
        mode: &str,
        origin: Option<&str>,
    ) -> Result<Value, AppError> {
        if self.running() {
            return Err(AppError::new("BUSY", "请先暂停或停止现有采集任务。"));
        }
        self.cloud.assert_available(account_id, Operation::Likes)?;
        let previous = self
            .store
            .call("collection", json!({ "accountId": account_id }))?;
        let previous_status = previous["status"].as_str().unwrap_or("");
        if mode == "update" && !previous.is_null() && previous_status != "completed" {
            let task_id = previous["id"].as_str().unwrap_or("").to_string();
            return self.control(account_id, &task_id, "resume").await;
        }
        if mode == "incremental"
            && previous["mode"].as_str() == Some("incremental")
            && previous_status != "completed"
        {
            let task_id = previous["id"].as_str().unwrap_or("").to_string();
            return self.control(account_id, &task_id, "resume").await;
        }
        let estimated = self.estimate(account_id);
        let task = self.store.call(
            "startCollection",
            json!({
                "accountId": account_id,
                "id": mylike_core::uuid_v4(),
                "mode": mode,
                "origin": origin,
            }),
        )?;
        self.launch(task.clone(), estimated);
        Ok(task)
    }

    pub async fn control(
        self: &Arc<Self>,
        account_id: &str,
        task_id: &str,
        action: &str,
    ) -> Result<Value, AppError> {
        if action == "resume" {
            if self.running() {
                return Err(AppError::new("BUSY", "采集任务正在收口，请稍后继续。"));
            }
            self.cloud.assert_available(account_id, Operation::Likes)?;
            let estimated = self.estimate(account_id);
            let task = self.store.call(
                "updateCollection",
                json!({
                    "accountId": account_id,
                    "taskId": task_id,
                    "status": "running",
                    "reason": Value::Null,
                }),
            )?;
            self.launch(task.clone(), estimated);
            return Ok(task);
        }
        let owns = {
            let state = self.state.lock().unwrap();
            let current = state.current.clone();
            let owns = current
                .as_ref()
                .map(|task| {
                    task["id"].as_str() == Some(task_id)
                        && task["accountId"].as_str() == Some(account_id)
                })
                .unwrap_or(false);
            if owns {
                if let Some(token) = &state.token {
                    token.cancel();
                }
                if state.activity.as_deref() == Some("requesting") {
                    self.cloud.cancel();
                }
            }
            owns
        };
        let task = self.store.call(
            "updateCollection",
            json!({
                "accountId": account_id,
                "taskId": task_id,
                "status": if action == "pause" { "paused" } else { "stopped" },
                "reason": if action == "pause" {
                    "已暂停，可继续已保存进度。"
                } else {
                    "已停止，不会自动重启；仍可手动继续。"
                },
            }),
        )?;
        if owns {
            self.join().await;
        }
        self.sink.changed(false);
        Ok(task)
    }

    pub async fn pause(self: &Arc<Self>) {
        let current = self.state.lock().unwrap().current.clone();
        if self.running() {
            if let Some(task) = current {
                let account_id = task["accountId"].as_str().unwrap_or("").to_string();
                let task_id = task["id"].as_str().unwrap_or("").to_string();
                let _ = self.control(&account_id, &task_id, "pause").await;
            }
        }
    }

    /// Waits for the running loop to finish (tests and `stopRequest`).
    pub async fn join(&self) {
        let handle = self.state.lock().unwrap().handle.take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    fn set_activity(&self, activity: &str) {
        self.state.lock().unwrap().activity = Some(activity.to_string());
        self.sink.changed(false);
    }

    async fn collect(self: Arc<Self>, initial: Value, token: CancelToken) {
        let mut progress = PageProgress::new();
        let mut ending = EndConfirmation::new();
        let mut traversal = EmptyPageTraversal::new(initial["cursor"].as_str().unwrap_or("0"));
        let mut task = initial;
        let mut retries = 0i64;
        let mut segment_pages = 0i64;
        let mut segment_start = self.clock.now_ms();
        let valid = || token.check();

        if task["mode"].as_str() == Some("full") {
            let origin_label = origin_text(task["origin"].as_str());
            self.sink.log(&format!(
                "开始完整扫描（来源：{origin_label}），起始断点 {}。",
                task["cursor"].as_str().unwrap_or("0")
            ));
        }

        while !token.is_cancelled() && task["status"].as_str() == Some("running") {
            let step = self
                .step(
                    &mut task,
                    &mut progress,
                    &mut ending,
                    &mut traversal,
                    &mut retries,
                    &mut segment_pages,
                    &mut segment_start,
                    &token,
                )
                .await;
            match step {
                Ok(saved) => {
                    let committed = saved.is_some();
                    if let Some(saved) = saved {
                        if task["mode"].as_str() == Some("full") {
                            let added: Vec<String> = saved["addedWorkIds"]
                                .as_array()
                                .map(|items| {
                                    items
                                        .iter()
                                        .filter_map(|v| v.as_str().map(str::to_string))
                                        .collect()
                                })
                                .unwrap_or_default();
                            if !added.is_empty() {
                                self.sink.log(&format!(
                                    "第 {} 页：新增 {} 条作品：{}",
                                    saved["pages"].as_i64().unwrap_or(0),
                                    added.len(),
                                    added.join(", ")
                                ));
                            }
                            if saved["status"].as_str() == Some("completed") {
                                let unfillable = saved["unfillableWorkIds"]
                                    .as_array()
                                    .cloned()
                                    .unwrap_or_default();
                                let traversal_added = saved["traversalAddedWorkIds"]
                                    .as_array()
                                    .cloned()
                                    .unwrap_or_default();
                                let render = |values: &[Value]| -> String {
                                    values
                                        .iter()
                                        .filter_map(|v| v.as_str())
                                        .collect::<Vec<_>>()
                                        .join(", ")
                                };
                                self.sink.log(&format!(
                                    "完整扫描结束（{}）：共 {} 页，扫描 {} 条，新增 {} 条；无法补齐点赞顺序的作品 {} 条{}；本次新增整合进待检测的作品 {} 条{}",
                                    origin_text(task["origin"].as_str()),
                                    saved["pages"].as_i64().unwrap_or(0),
                                    saved["received"].as_i64().unwrap_or(0),
                                    saved["added"].as_i64().unwrap_or(0),
                                    unfillable.len(),
                                    if unfillable.is_empty() {
                                        String::new()
                                    } else {
                                        format!("：{}", render(&unfillable))
                                    },
                                    traversal_added.len(),
                                    if traversal_added.is_empty() {
                                        String::new()
                                    } else {
                                        format!("：{}", render(&traversal_added))
                                    },
                                ));
                            }
                        }
                        self.state
                            .lock()
                            .unwrap()
                            .page_times
                            .push(self.clock.now_ms());
                        task = saved;
                        traversal = EmptyPageTraversal::new(task["cursor"].as_str().unwrap_or("0"));
                        retries = 0;
                    }
                    self.state.lock().unwrap().current = Some(task.clone());
                    segment_pages += 1;
                    self.sink.changed(false);
                    if task["status"].as_str() == Some("running") {
                        let wait = if committed {
                            self.policy.interval
                        } else {
                            self.policy.retry
                        };
                        token.wait(wait).await;
                    }
                }
                Err(error) => {
                    if token.is_cancelled() {
                        return;
                    }
                    ending.reset();
                    traversal = EmptyPageTraversal::new(task["cursor"].as_str().unwrap_or("0"));
                    let recovery = read_recovery(
                        ReadRecoverySource::Likes,
                        error.code,
                        retries,
                        self.policy.retry,
                        self.cloud.visible(),
                    );
                    if let Some(recovery) = recovery {
                        self.set_activity(match recovery.activity {
                            RecoveryActivity::Waiting => "waiting",
                            RecoveryActivity::Cooling => "cooling",
                        });
                        if recovery.rebuild {
                            let _guard = self
                                .lane
                                .enter(task["accountId"].as_str().unwrap_or(""), true)
                                .await;
                            if valid().is_err() {
                                return;
                            }
                            self.cloud.release();
                        }
                        retries += 1;
                        token.wait(recovery.delay).await;
                        continue;
                    }
                    let reason = if matches!(error.code, "EMPTY_PAGE" | "EMPTY_RESPONSE") {
                        NO_AVAILABLE_ITEMS.to_string()
                    } else {
                        error.message.clone()
                    };
                    let error_code = if matches!(
                        error.code,
                        "EMPTY_PAGE" | "EMPTY_RESPONSE" | "EMPTY_PAGE_LIMIT"
                    ) {
                        "NO_AVAILABLE_ITEMS"
                    } else {
                        error.code
                    };
                    if self
                        .store
                        .call(
                            "updateCollection",
                            json!({
                                "accountId": task["accountId"],
                                "taskId": task["id"],
                                "status": "paused",
                                "reason": reason,
                                "errorCode": error_code,
                            }),
                        )
                        .is_err()
                    {
                        self.sink
                            .log("[MyLike] Collection paused; progress could not be updated.");
                    } else if task["mode"].as_str() == Some("full") {
                        self.sink.log(&format!(
                            "扫描暂停：{}（断点 {}）。",
                            error.message,
                            task["cursor"].as_str().unwrap_or("0")
                        ));
                    }
                    return;
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn step(
        &self,
        task: &mut Value,
        progress: &mut PageProgress,
        ending: &mut EndConfirmation,
        traversal: &mut EmptyPageTraversal,
        retries: &mut i64,
        segment_pages: &mut i64,
        segment_start: &mut i64,
        token: &CancelToken,
    ) -> Result<Option<Value>, AppError> {
        let account_id = task["accountId"].as_str().unwrap_or("").to_string();
        self.cloud.assert_available(&account_id, Operation::Likes)?;
        let recycled = *segment_pages >= self.policy.pages_per_segment
            || self.clock.now_ms() - *segment_start >= self.policy.segment_ms;
        if recycled {
            self.set_activity("recycling");
            let _guard = self.lane.enter(&account_id, true).await?;
            token.check()?;
            if !self.cloud.visible() {
                self.cloud.release();
            }
            drop(_guard);
            token.wait(self.policy.cooldown).await;
            token.check()?;
            *segment_pages = 0;
            *segment_start = self.clock.now_ms();
        }
        self.set_activity("waiting");
        let _guard = self.lane.enter(&account_id, true).await?;
        let check = Check::from_token(token);
        check.call()?;
        self.set_activity("requesting");
        let result = async {
            let account = self.identity.identity(&account_id, check.clone()).await?;
            check.call()?;
            let mut parameters = BTreeMap::new();
            parameters.insert(
                "sec_user_id".into(),
                account["remoteId"].as_str().unwrap_or("").to_string(),
            );
            parameters.insert("max_cursor".into(), traversal.cursor().to_string());
            parameters.insert("min_cursor".into(), "0".into());
            parameters.insert("count".into(), "18".into());
            parameters.insert("publish_video_strategy_type".into(), "2".into());
            parameters.insert("pc_client_type".into(), "1".into());
            let raw = self
                .cloud
                .request(
                    &account_id,
                    Operation::Likes,
                    parameters,
                    RequestOptions::default(),
                )
                .await?;
            check.call()?;
            let page = mylike_douyin::parse::parse_liked_page(&raw, true)?;
            let ids: Vec<String> = page["items"]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item["id"].as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let has_more = page["hasMore"].as_bool().unwrap_or(false);
            let confirmed = ending.check(
                &format!(
                    "{}:{}",
                    task["phase"].as_str().unwrap_or(""),
                    traversal.cursor()
                ),
                &ids,
                has_more,
            )?;
            if has_more && ids.is_empty() {
                traversal.check(page["cursor"].as_str().unwrap_or(""))?;
                self.set_activity("probing");
                return Ok::<Option<Value>, AppError>(None);
            }
            if !confirmed {
                self.set_activity("confirming");
                self.sink.record(
                    &account_id,
                    json!({
                        "kind": "task",
                        "message": "喜欢采集收到结束标记，稍后在同一断点再次确认。",
                    }),
                );
                self.sink.changed(false);
                return Ok(None);
            }
            progress.check(task["phase"].as_str().unwrap_or(""), &ids, has_more)?;
            let mut input = Map::new();
            input.insert("accountId".into(), json!(account_id));
            input.insert("taskId".into(), task["id"].clone());
            input.insert(
                "remoteId".into(),
                account["remoteId"].as_str().unwrap_or("").into(),
            );
            input.insert("checkpointCursor".into(), task["cursor"].clone());
            input.insert("requestCursor".into(), json!(traversal.cursor()));
            input.insert("traversedCursors".into(), json!(traversal.requests()));
            input.insert("items".into(), page["items"].clone());
            input.insert("cursor".into(), page["cursor"].clone());
            input.insert("hasMore".into(), json!(has_more));
            let saved = self
                .store
                .call("saveCollectionPage", Value::Object(input))?;
            self.sink.changed(true);
            Ok(Some(saved))
        }
        .await;
        if self.activity().as_deref() != Some("confirming")
            && self.activity().as_deref() != Some("probing")
        {
            self.set_activity("waiting");
        }
        let _ = retries;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::{
        FakeCloud, FakeStore, FixedIdentity, ManualClock, NoopSink, RecordingSink,
    };

    const ACC: &str = "account-a";

    fn task_row(status: &str, cursor: &str, mode: &str) -> Value {
        json!({
            "accountId": ACC,
            "id": "task-1",
            "mode": mode,
            "phase": "backfill",
            "status": status,
            "cursor": cursor,
            "pages": 0,
            "received": 0,
            "added": 0,
        })
    }

    fn likes_page(ids: &[&str], cursor: &str, has_more: bool) -> Value {
        json!({
            "status_code": 0,
            "has_more": if has_more { 1 } else { 0 },
            "max_cursor": cursor,
            "aweme_list": ids.iter().map(|id| json!({
                "aweme_id": id,
                "desc": format!("work-{id}"),
                "create_time": 1_700_000_000,
                "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA1234" },
                "video": { "duration": 12000 },
                "statistics": { "digg_count": 5 }
            })).collect::<Vec<_>>(),
        })
    }

    struct Harness {
        service: Arc<CollectionService>,
        store: Arc<FakeStore>,
        cloud: Arc<FakeCloud>,
        sink: Arc<RecordingSink>,
    }

    fn harness(policy: CollectionPolicy) -> Harness {
        let store = Arc::new(FakeStore::new());
        let cloud = Arc::new(FakeCloud::new());
        let sink = Arc::new(RecordingSink::new());
        let clock = Arc::new(ManualClock::new(1_000));
        let service = Arc::new(CollectionService::new(
            store.clone(),
            cloud.clone(),
            Arc::new(FixedIdentity::remote(ACC, "remote-a")),
            sink.clone(),
            Arc::new(crate::traits::DirectLane),
            clock,
            policy,
        ));
        Harness {
            service,
            store,
            cloud,
            sink,
        }
    }

    fn fast_policy() -> CollectionPolicy {
        CollectionPolicy {
            interval: 1,
            retry: 1,
            pages_per_segment: 100,
            segment_ms: 1_000_000,
            cooldown: 1,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn collects_pages_until_the_platform_reports_the_end() {
        let h = harness(fast_policy());
        h.store
            .on_value("collection", Value::Null)
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("startCollection", |_| Ok(task_row("running", "0", "full")))
            .on("saveCollectionPage", |input| {
                let mut row = task_row("running", input["cursor"].as_str().unwrap_or("0"), "full");
                row["pages"] = json!(1);
                row["addedWorkIds"] = json!([]);
                row["status"] = json!(if input["hasMore"] == json!(false) {
                    "completed"
                } else {
                    "running"
                });
                Ok(row)
            });
        h.cloud
            .reply(Operation::Likes, likes_page(&["1"], "10", true));
        h.cloud
            .reply(Operation::Likes, likes_page(&["2"], "20", false));

        let task = h.service.start(ACC, "full", None).await.unwrap();
        assert_eq!(task["status"], "running");
        h.service.join().await;

        let saved = h.store.calls_of("saveCollectionPage");
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0]["requestCursor"], "0");
        assert_eq!(saved[0]["traversedCursors"], json!(["0"]));
        assert_eq!(saved[1]["requestCursor"], "10");
        // The terminal page needs a second identical reply before the end is
        // confirmed (`EndConfirmation`), so three platform reads happen.
        assert_eq!(h.cloud.calls_of(Operation::Likes).len(), 3);
        assert!(h.sink.committed_count() >= 2);
        assert!(!h.service.running());
    }

    #[tokio::test(start_paused = true)]
    async fn resumes_an_unfinished_update_instead_of_starting_a_new_task() {
        let h = harness(fast_policy());
        h.store
            .on_value(
                "collection",
                json!({ "id": "task-1", "accountId": ACC, "status": "paused", "cursor": "5" }),
            )
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("updateCollection", |_| {
                Ok(task_row("running", "5", "update"))
            })
            .on("saveCollectionPage", |_| {
                let mut row = task_row("completed", "9", "update");
                row["addedWorkIds"] = json!([]);
                Ok(row)
            });
        h.cloud
            .reply(Operation::Likes, likes_page(&["7"], "9", false));
        h.service.start(ACC, "update", None).await.unwrap();
        h.service.join().await;
        assert!(h.store.calls_of("startCollection").is_empty());
        assert_eq!(h.store.calls_of("updateCollection").len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn bounds_retries_and_pauses_with_the_original_cursor() {
        let h = harness(fast_policy());
        h.store
            .on_value("collection", Value::Null)
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("startCollection", |_| Ok(task_row("running", "0", "full")))
            .on("updateCollection", |input| {
                let mut row = task_row("paused", "0", "full");
                row["reason"] = input["reason"].clone();
                row["errorCode"] = input["errorCode"].clone();
                Ok(row)
            });
        h.cloud
            .fail(Operation::Likes, AppError::new("TIMEOUT", "超时"));
        h.cloud
            .fail(Operation::Likes, AppError::new("TIMEOUT", "超时"));
        h.cloud
            .fail(Operation::Likes, AppError::new("TIMEOUT", "超时"));

        h.service.start(ACC, "full", None).await.unwrap();
        h.service.join().await;

        // likes recovery allows two retries, then the task pauses.
        assert_eq!(h.cloud.calls_of(Operation::Likes).len(), 3);
        let updates = h.store.calls_of("updateCollection");
        assert_eq!(updates.len(), 1);
        assert_eq!(updates[0]["status"], "paused");
        assert_eq!(updates[0]["errorCode"], "TIMEOUT");
    }

    #[tokio::test(start_paused = true)]
    async fn empty_pages_map_to_no_available_items() {
        let h = harness(fast_policy());
        h.store
            .on_value("collection", Value::Null)
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("startCollection", |_| Ok(task_row("running", "0", "full")))
            .on("updateCollection", |input| {
                let mut row = task_row("paused", "0", "full");
                row["reason"] = input["reason"].clone();
                row["errorCode"] = input["errorCode"].clone();
                Ok(row)
            });
        for _ in 0..4 {
            h.cloud
                .fail(Operation::Likes, AppError::new("EMPTY_PAGE", "空页"));
        }
        h.service.start(ACC, "full", None).await.unwrap();
        h.service.join().await;
        let updates = h.store.calls_of("updateCollection");
        assert_eq!(updates[0]["errorCode"], "NO_AVAILABLE_ITEMS");
        assert!(updates[0]["reason"]
            .as_str()
            .unwrap()
            .contains("断点已保留"));
    }

    #[tokio::test(start_paused = true)]
    async fn pause_stops_the_loop_and_updates_the_task() {
        let h = harness(CollectionPolicy {
            interval: 10_000,
            retry: 10_000,
            ..fast_policy()
        });
        h.store
            .on_value("collection", Value::Null)
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("startCollection", |_| Ok(task_row("running", "0", "full")))
            .on("saveCollectionPage", |_| {
                let mut row = task_row("running", "10", "full");
                row["addedWorkIds"] = json!([]);
                Ok(row)
            })
            .on("updateCollection", |input| {
                let mut row = task_row(input["status"].as_str().unwrap_or("paused"), "10", "full");
                row["reason"] = input["reason"].clone();
                Ok(row)
            });
        h.cloud
            .reply(Operation::Likes, likes_page(&["1"], "10", true));

        h.service.start(ACC, "full", None).await.unwrap();
        // Let the first page commit, then pause while the loop waits.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        let task = h.service.control(ACC, "task-1", "pause").await.unwrap();
        assert_eq!(task["status"], "paused");
        assert!(!h.service.running());
    }

    #[tokio::test(start_paused = true)]
    async fn rejects_a_second_start_while_running() {
        let h = harness(CollectionPolicy {
            interval: 10_000,
            retry: 10_000,
            ..fast_policy()
        });
        h.store
            .on_value("collection", Value::Null)
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("startCollection", |_| Ok(task_row("running", "0", "full")))
            .on("saveCollectionPage", |_| {
                let mut row = task_row("running", "10", "full");
                row["addedWorkIds"] = json!([]);
                Ok(row)
            })
            .on("updateCollection", |_| Ok(task_row("paused", "10", "full")));
        h.cloud
            .reply(Operation::Likes, likes_page(&["1"], "10", true));
        h.service.start(ACC, "full", None).await.unwrap();
        let error = h.service.start(ACC, "full", None).await.unwrap_err();
        assert_eq!(error.code, "BUSY");
        let _ = h.service.control(ACC, "task-1", "stop").await;
    }

    #[tokio::test(start_paused = true)]
    async fn unavailable_engine_blocks_before_any_request() {
        let h = harness(fast_policy());
        h.cloud.set_unavailable(Some(
            AppError::new("RATE_LIMITED", "限流").with_retry_at(1234),
        ));
        let error = h.service.start(ACC, "full", None).await.unwrap_err();
        assert_eq!(error.code, "RATE_LIMITED");
        assert_eq!(error.retry_at, Some(1234));
        assert_eq!(h.cloud.call_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn notifies_after_a_completed_full_traversal_only() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let h = harness(fast_policy());
        let service = h.service.clone();
        let hook = {
            let seen = seen.clone();
            Arc::new(move |account: &str| seen.lock().unwrap().push(account.to_string()))
        };
        // Rebuild the service with the hook.
        let store = h.store.clone();
        let cloud = h.cloud.clone();
        let sink: Arc<dyn EventSink> = Arc::new(NoopSink);
        let service = Arc::new(
            CollectionService::new(
                store.clone(),
                cloud.clone(),
                Arc::new(FixedIdentity::remote(ACC, "remote-a")),
                sink,
                Arc::new(crate::traits::DirectLane),
                Arc::new(ManualClock::new(1_000)),
                fast_policy(),
            )
            .on_full_traversal_complete(hook),
        );
        drop(service_inner(service.clone()));
        store
            .on_value("collection", Value::Null)
            .on_value(
                "collectionEstimate",
                json!({ "likes": 0, "lastFullPages": Value::Null }),
            )
            .on("startCollection", |_| Ok(task_row("running", "0", "full")))
            .on("saveCollectionPage", |_| {
                let mut row = task_row("completed", "9", "full");
                row["addedWorkIds"] = json!([]);
                row["unfillableWorkIds"] = json!([]);
                row["traversalAddedWorkIds"] = json!([]);
                Ok(row)
            });
        cloud.reply(Operation::Likes, likes_page(&["1"], "9", false));
        service.start(ACC, "full", None).await.unwrap();
        service.join().await;
        assert_eq!(seen.lock().unwrap().as_slice(), [ACC]);
    }

    #[tokio::test(start_paused = true)]
    async fn logs_full_scan_completion_with_the_origin_label() {
        for (origin, label) in [
            (Value::Null, "完整采集"),
            (json!("rescan"), "重新扫描列表"),
            (json!("like-order"), "补齐点赞顺序"),
        ] {
            let h = harness(fast_policy());
            let row_origin = origin.clone();
            h.store
                .on_value("collection", Value::Null)
                .on_value(
                    "collectionEstimate",
                    json!({ "likes": 0, "lastFullPages": Value::Null }),
                )
                .on("startCollection", move |_| {
                    let mut row = task_row("running", "0", "full");
                    row["origin"] = row_origin.clone();
                    Ok(row)
                })
                .on("saveCollectionPage", |_| {
                    let mut row = task_row("completed", "9", "full");
                    row["pages"] = json!(3);
                    row["received"] = json!(30);
                    row["added"] = json!(4);
                    row["addedWorkIds"] = json!([]);
                    row["unfillableWorkIds"] = json!(["9001"]);
                    row["traversalAddedWorkIds"] = json!(["9002", "9003"]);
                    Ok(row)
                });
            h.cloud
                .reply(Operation::Likes, likes_page(&["1"], "9", false));
            h.service.start(ACC, "full", None).await.unwrap();
            h.service.join().await;

            let logs = h.sink.logs();
            let line = logs
                .iter()
                .find(|line| line.starts_with("完整扫描结束"))
                .unwrap_or_else(|| panic!("missing completion log for {origin}: {logs:?}"));
            assert_eq!(
                line,
                &format!(
                    "完整扫描结束（{label}）：共 3 页，扫描 30 条，新增 4 条；无法补齐点赞顺序的作品 1 条：9001；本次新增整合进待检测的作品 2 条：9002, 9003"
                )
            );
        }
    }

    fn service_inner(service: Arc<CollectionService>) -> Arc<CollectionService> {
        service
    }
}
