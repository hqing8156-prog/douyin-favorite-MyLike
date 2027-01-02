//! `main/favorites.ts`: the favourites sync task (all / folders / folder stages,
//! deferred folders, bounded retries, pause/resume/stop and the read-only probe).

use crate::collection::CollectionPolicy;
use crate::task::CancelToken;
use crate::traits::{Check, Clock, CloudClient, EventSink, Identity, Lane, Store};
use mylike_core::AppError;
use mylike_douyin::read_recovery::{EmptyPageTraversal, EndConfirmation, PageProgress};
use mylike_douyin::recovery::{read_recovery, ReadRecoverySource, RecoveryActivity};
use mylike_douyin::{Operation, RequestOptions};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

const DEFERRABLE: [&str; 8] = [
    "INVALID_RESPONSE",
    "UPSTREAM_CHANGED",
    "API_REJECTED",
    "EMPTY_PAGE",
    "EMPTY_RESPONSE",
    "EMPTY_PAGE_LIMIT",
    "CURSOR_STALLED",
    "END_UNCONFIRMED",
];

#[derive(Default)]
struct State {
    current: Option<Value>,
    token: Option<CancelToken>,
    handle: Option<tokio::task::JoinHandle<()>>,
    activity: Option<String>,
}

pub struct FavoritesService {
    store: Arc<dyn Store>,
    cloud: Arc<dyn CloudClient>,
    identity: Arc<dyn Identity>,
    sink: Arc<dyn EventSink>,
    lane: Arc<dyn Lane>,
    clock: Arc<dyn Clock>,
    policy: CollectionPolicy,
    state: Mutex<State>,
}

impl FavoritesService {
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
        }
    }

    pub fn running(&self) -> bool {
        self.state.lock().unwrap().handle.is_some()
    }

    pub fn activity(&self) -> Option<String> {
        self.state.lock().unwrap().activity.clone()
    }

    fn set_activity(&self, activity: &str) {
        self.state.lock().unwrap().activity = Some(activity.to_string());
        self.sink.changed(false);
    }

    fn read_operation(task: &Value, mode: &str) -> Operation {
        if mode == "update" || task.is_null() || task["status"].as_str() == Some("completed") {
            return Operation::Favorites;
        }
        if task["status"].as_str() == Some("partial") {
            let incomplete = task["incomplete"].as_i64().unwrap_or(0) != 0
                || task["incomplete"].as_bool().unwrap_or(false);
            if incomplete {
                return Operation::Favorites;
            }
            let deferred = task["foldersDeferred"].as_i64().unwrap_or(0) != 0
                || task["foldersDeferred"].as_bool().unwrap_or(false);
            return if deferred {
                Operation::FolderItems
            } else {
                Operation::Favorites
            };
        }
        match task["stage"].as_str() {
            Some("folder") => Operation::FolderItems,
            Some("folders") => Operation::Folders,
            _ => Operation::Favorites,
        }
    }

    fn parameters(cursor: &str, folder_id: Option<&str>) -> BTreeMap<String, String> {
        let mut parameters = BTreeMap::new();
        parameters.insert("cursor".into(), cursor.to_string());
        parameters.insert("count".into(), "20".into());
        if let Some(folder_id) = folder_id {
            parameters.insert("collects_id".into(), folder_id.to_string());
        }
        parameters
    }

    pub async fn start(
        self: &Arc<Self>,
        account_id: &str,
        mode: &str,
        stage: &str,
        folder_id: Option<&str>,
    ) -> Result<Value, AppError> {
        if self.running() {
            return Err(AppError::new("BUSY", "请先暂停现有收藏同步任务。"));
        }
        let previous = self.store.call(
            "favoritesTask",
            json!({ "accountId": account_id, "mode": mode }),
        )?;
        let operation = if stage == "folder" {
            Operation::FolderItems
        } else if stage == "folders"
            && (previous.is_null() || previous["status"].as_str() == Some("completed"))
        {
            Operation::Folders
        } else {
            Self::read_operation(&previous, mode)
        };
        self.cloud.assert_available(account_id, operation)?;
        let mut input = Map::new();
        input.insert("accountId".into(), json!(account_id));
        input.insert("id".into(), json!(mylike_core::uuid_v4()));
        input.insert("mode".into(), json!(mode));
        if mode == "sync" {
            input.insert("stage".into(), json!(stage));
            if stage == "folder" {
                input.insert("folderId".into(), json!(folder_id));
            }
        }
        let task = self.store.call("favoritesStart", Value::Object(input))?;
        self.launch(task.clone());
        Ok(task)
    }

    pub async fn control(
        self: &Arc<Self>,
        account_id: &str,
        task_id: &str,
        action: &str,
        mode: &str,
    ) -> Result<Value, AppError> {
        if action == "resume" && self.running() {
            return Err(AppError::new("BUSY", "收藏同步正在收口，请稍后继续。"));
        }
        if action == "resume" {
            let previous = self.store.call(
                "favoritesTask",
                json!({ "accountId": account_id, "mode": mode }),
            )?;
            if previous["id"].as_str() == Some(task_id) {
                self.cloud
                    .assert_available(account_id, Self::read_operation(&previous, mode))?;
            }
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
            if owns && action != "resume" {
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
            "favoritesUpdate",
            json!({
                "accountId": account_id,
                "taskId": task_id,
                "mode": mode,
                "status": match action {
                    "resume" => "running",
                    "pause" => "paused",
                    _ => "stopped",
                },
                "reason": if action == "resume" {
                    Value::Null
                } else {
                    json!("收藏同步已暂停，可继续已保存的分页和收藏夹进度。")
                },
            }),
        )?;
        if action == "resume" {
            self.launch(task.clone());
        } else if owns {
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
                let mode = task["mode"].as_str().unwrap_or("sync").to_string();
                let _ = self.control(&account_id, &task_id, "pause", &mode).await;
            }
        }
    }

    pub async fn join(&self) {
        let handle = self.state.lock().unwrap().handle.take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    /// Read-only probe of the current checkpoint (`favoritesProbe`).
    ///
    /// Runs inside the caller's `Application.run` guard (the lane is already
    /// held there), so the caller supplies the cancellation `check` and this
    /// method only stops at the same points as the TS `check()` calls.
    pub async fn probe(&self, account_id: &str, check: Check) -> Result<Value, AppError> {
        if self.running() {
            return Err(AppError::new(
                "BUSY",
                "请先暂停收藏任务，再检查当前收藏断点。",
            ));
        }
        let task = self
            .store
            .call("favoritesTask", json!({ "accountId": account_id }))?;
        let resumable = !task.is_null()
            && !matches!(task["status"].as_str(), Some("completed") | Some("partial"));
        let stage = if resumable {
            task["stage"].as_str().unwrap_or("all").to_string()
        } else {
            "all".to_string()
        };
        let operation = match stage.as_str() {
            "folders" => Operation::Folders,
            "folder" => Operation::FolderItems,
            _ => Operation::Favorites,
        };
        self.cloud.assert_available(account_id, operation)?;
        let account = self.identity.identity(account_id, check.clone()).await?;
        check.call()?;
        if operation == Operation::FolderItems && task["folderId"].as_str().is_none() {
            return Err(AppError::new(
                "TASK_CHANGED",
                "收藏夹检查缺少收藏夹标识；请先重新同步收藏夹。",
            ));
        }
        let cursor = task["cursor"].as_str().unwrap_or("0");
        let folder_id = task["folderId"].as_str();
        let mut parameters = Self::parameters(cursor, folder_id);
        if operation == Operation::Folders {
            if let Some(remote) = account["remoteId"].as_str() {
                parameters.insert("sec_user_id".into(), remote.to_string());
            }
        }
        let raw = self
            .cloud
            .request(account_id, operation, parameters, RequestOptions::default())
            .await?;
        check.call()?;
        let page = if stage == "folders" {
            mylike_douyin::parse::parse_favorite_folders(&raw, true)?
        } else {
            mylike_douyin::parse::parse_favorites_page(&raw, true)?
        };
        let skipped = page["skipped"].as_array().map(|a| a.len()).unwrap_or(0);
        let count = if page.get("folders").is_some() {
            page["folders"].as_array().map(|a| a.len()).unwrap_or(0)
        } else {
            page["items"].as_array().map(|a| a.len()).unwrap_or(0)
        };
        let has_more = page["hasMore"].as_bool().unwrap_or(false);
        let received = page["received"].as_i64().unwrap_or(count as i64);
        if skipped > 0 || (has_more && count == 0 && received == 0) {
            self.sink.record(
                account_id,
                json!({
                    "kind": "task",
                    "operation": operation.as_str(),
                    "code": if skipped > 0 { "INVALID_ITEMS" } else { "EMPTY_PAGE" },
                    "message": format!(
                        "收藏只读检查：{}；未保存内容或推进断点。",
                        if skipped > 0 {
                            format!("发现 {skipped} 条异常作品")
                        } else {
                            "空列表仍有下一页".to_string()
                        }
                    ),
                }),
            );
        }
        Ok(json!({
            "stage": stage,
            "count": count,
            "skipped": skipped,
            "hasMore": has_more,
        }))
    }

    fn launch(self: &Arc<Self>, task: Value) {
        let token = CancelToken::new();
        {
            let mut state = self.state.lock().unwrap();
            state.current = Some(task.clone());
            state.token = Some(token.clone());
        }
        let service = self.clone();
        let handle = tokio::spawn(async move {
            service.clone().collect(task, token).await;
            {
                let mut state = service.state.lock().unwrap();
                state.handle = None;
                state.token = None;
                state.activity = None;
            }
            service.sink.changed(false);
        });
        self.state.lock().unwrap().handle = Some(handle);
        self.sink.changed(false);
    }

    async fn collect(self: Arc<Self>, initial: Value, token: CancelToken) {
        let mut progress = PageProgress::new();
        let mut ending = EndConfirmation::new();
        let mut traversal = EmptyPageTraversal::new(initial["cursor"].as_str().unwrap_or("0"));
        let mut folder_failures = 0i64;
        let mut task = initial;
        let mut retries = 0i64;
        let mut pages = 0i64;
        let mut started = self.clock.now_ms();
        let check = Check::from_token(&token);

        while !token.is_cancelled() && task["status"].as_str() == Some("running") {
            let operation = match task["stage"].as_str() {
                Some("folders") => Operation::Folders,
                Some("folder") => Operation::FolderItems,
                _ => Operation::Favorites,
            };
            let account_id = task["accountId"].as_str().unwrap_or("").to_string();
            let step = self
                .step(
                    &mut task,
                    operation,
                    &mut progress,
                    &mut ending,
                    &mut traversal,
                    &mut pages,
                    &mut started,
                    &token,
                )
                .await;
            match step {
                Ok(saved) => {
                    let committed = saved.is_some();
                    if let Some(saved) = saved {
                        if task["stage"].as_str() == Some("folder")
                            && saved["folderId"] != task["folderId"]
                            && !saved["issues"]
                                .as_array()
                                .map(|issues| {
                                    issues
                                        .iter()
                                        .any(|issue| issue["folderId"] == task["folderId"])
                                })
                                .unwrap_or(false)
                        {
                            folder_failures = 0;
                        }
                        task = saved;
                        retries = 0;
                        traversal = EmptyPageTraversal::new(task["cursor"].as_str().unwrap_or("0"));
                    }
                    self.state.lock().unwrap().current = Some(task.clone());
                    pages += 1;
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
                    let recovery = read_recovery(
                        ReadRecoverySource::Favorites,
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
                            let _guard = self.lane.enter(&account_id, true).await;
                            if check.call().is_err() {
                                return;
                            }
                            self.cloud.release();
                        }
                        retries += 1;
                        token.wait(recovery.delay).await;
                        continue;
                    }
                    let folder_id = task["folderId"].as_str().map(str::to_string);
                    if task["mode"].as_str() != Some("update")
                        && task["stage"].as_str() == Some("folder")
                        && folder_id.is_some()
                        && DEFERRABLE.contains(&error.code)
                        && {
                            folder_failures += 1;
                            folder_failures < 3
                        }
                    {
                        let folder_id = folder_id.unwrap();
                        match self.store.call(
                            "favoritesDefer",
                            json!({
                                "accountId": account_id,
                                "taskId": task["id"],
                                "folderId": folder_id,
                                "requestCursor": task["cursor"],
                                "reason": error.message,
                                "errorCode": error.code,
                            }),
                        ) {
                            Ok(deferred) => {
                                task = deferred;
                                self.sink.record(
                                    &account_id,
                                    json!({
                                        "kind": "task",
                                        "operation": "folderItems",
                                        "code": "FOLDER_DEFERRED",
                                        "message": format!(
                                            "收藏夹 {folder_id} 暂缓同步：{} 已保留原有分类并继续其他收藏夹。",
                                            error.message
                                        ),
                                    }),
                                );
                                self.state.lock().unwrap().current = Some(task.clone());
                                retries = 0;
                                traversal =
                                    EmptyPageTraversal::new(task["cursor"].as_str().unwrap_or("0"));
                                self.sink.changed(true);
                                continue;
                            }
                            Err(_) => {
                                let _ = self.store.call(
                                    "favoritesUpdate",
                                    json!({
                                        "accountId": account_id,
                                        "taskId": task["id"],
                                        "status": "paused",
                                        "reason": "收藏夹异常状态未能保存，已停止后续请求并保留原断点。",
                                        "errorCode": "STORAGE_ERROR",
                                    }),
                                );
                                return;
                            }
                        }
                    }
                    let reason = if folder_failures >= 3 {
                        "连续多个收藏夹异常，可能为平台整体故障，已暂停并保留各夹断点。".to_string()
                    } else {
                        error.message.clone()
                    };
                    if self
                        .store
                        .call(
                            "favoritesUpdate",
                            json!({
                                "accountId": account_id,
                                "taskId": task["id"],
                                "mode": task["mode"],
                                "status": "paused",
                                "reason": reason,
                                "errorCode": error.code,
                            }),
                        )
                        .is_err()
                    {
                        self.sink
                            .log("[MyLike] Favorites progress could not be updated.");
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
        operation: Operation,
        progress: &mut PageProgress,
        ending: &mut EndConfirmation,
        traversal: &mut EmptyPageTraversal,
        pages: &mut i64,
        started: &mut i64,
        token: &CancelToken,
    ) -> Result<Option<Value>, AppError> {
        let account_id = task["accountId"].as_str().unwrap_or("").to_string();
        self.cloud.assert_available(&account_id, operation)?;
        if operation == Operation::FolderItems && task["folderId"].as_str().is_none() {
            return Err(AppError::new(
                "TASK_CHANGED",
                "收藏夹任务缺少收藏夹标识，已暂停；请重新点击“同步收藏夹”。",
            ));
        }
        if *pages >= self.policy.pages_per_segment
            || self.clock.now_ms() - *started >= self.policy.segment_ms
        {
            self.set_activity("recycling");
            let _guard = self.lane.enter(&account_id, true).await?;
            token.check()?;
            if !self.cloud.visible() {
                self.cloud.release();
            }
            drop(_guard);
            token.wait(self.policy.cooldown).await;
            token.check()?;
            *pages = 0;
            *started = self.clock.now_ms();
        }
        self.set_activity("waiting");
        let _guard = self.lane.enter(&account_id, true).await?;
        let check = Check::from_token(token);
        check.call()?;
        self.set_activity("requesting");
        let result = async {
            let account = self.identity.identity(&account_id, check.clone()).await?;
            check.call()?;
            let folder_id = task["folderId"].as_str().map(str::to_string);
            let mut parameters = Self::parameters(traversal.cursor(), folder_id.as_deref());
            if operation == Operation::Folders {
                if let Some(remote) = account["remoteId"].as_str() {
                    parameters.insert("sec_user_id".into(), remote.to_string());
                }
            }
            let raw = self
                .cloud
                .request(
                    &account_id,
                    operation,
                    parameters,
                    RequestOptions::default(),
                )
                .await?;
            check.call()?;
            let page = if operation == Operation::Folders {
                mylike_douyin::parse::parse_favorite_folders(&raw, true)?
            } else {
                mylike_douyin::parse::parse_favorites_page(&raw, true)?
            };
            let is_folders = page.get("folders").is_some();
            let received = if is_folders {
                page["folders"].as_array().map(|a| a.len()).unwrap_or(0) as i64
            } else {
                page["received"].as_i64().unwrap_or(0)
            };
            let has_more = page["hasMore"].as_bool().unwrap_or(false);
            if has_more && received == 0 {
                traversal.check(page["cursor"].as_str().unwrap_or(""))?;
                self.set_activity("probing");
                return Ok::<Option<Value>, AppError>(None);
            }
            let ids: Vec<String> = if is_folders {
                page["folders"]
                    .as_array()
                    .map(|folders| {
                        folders
                            .iter()
                            .filter_map(|folder| folder["id"].as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default()
            } else {
                page["items"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item["id"].as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let scope = format!(
                "{}:{}:{}",
                task["stage"].as_str().unwrap_or(""),
                folder_id.clone().unwrap_or_default(),
                traversal.cursor()
            );
            if !ending.check(&scope, &ids, has_more)? {
                self.set_activity("confirming");
                self.sink.record(
                    &account_id,
                    json!({
                        "kind": "task",
                        "message": "收藏同步收到结束标记，稍后在同一断点再次确认。",
                    }),
                );
                self.sink.changed(false);
                return Ok(None);
            }
            progress.check(
                &format!(
                    "{}:{}",
                    task["stage"].as_str().unwrap_or(""),
                    folder_id.clone().unwrap_or_default()
                ),
                &ids,
                has_more,
            )?;
            let mut input = Map::new();
            input.insert("accountId".into(), json!(account_id));
            input.insert("taskId".into(), task["id"].clone());
            input.insert("mode".into(), task["mode"].clone());
            input.insert(
                "remoteId".into(),
                account["remoteId"].as_str().unwrap_or("").into(),
            );
            input.insert("stage".into(), task["stage"].clone());
            input.insert("folderId".into(), task["folderId"].clone());
            input.insert("requestCursor".into(), json!(traversal.cursor()));
            input.insert("checkpointCursor".into(), task["cursor"].clone());
            input.insert("traversedCursors".into(), json!(traversal.requests()));
            input.insert("items".into(), page["items"].clone());
            input.insert("folders".into(), page["folders"].clone());
            input.insert("skipped".into(), page["skipped"].clone());
            input.insert("received".into(), json!(received));
            input.insert("cursor".into(), page["cursor"].clone());
            input.insert("hasMore".into(), json!(has_more));
            input.insert("incomplete".into(), json!(traversal.requests().len() > 1));
            let saved = self.store.call("favoritesSave", Value::Object(input))?;
            self.sink.changed(true);
            Ok(Some(saved))
        }
        .await;
        if self.activity().as_deref() != Some("confirming")
            && self.activity().as_deref() != Some("probing")
        {
            self.set_activity("waiting");
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::{FakeCloud, FakeStore, FixedIdentity, ManualClock, RecordingSink};

    const ACC: &str = "account-a";

    fn task(stage: &str, status: &str, cursor: &str) -> Value {
        json!({
            "accountId": ACC,
            "id": "fav-1",
            "mode": "sync",
            "stage": stage,
            "status": status,
            "cursor": cursor,
            "folderId": Value::Null,
        })
    }

    fn favorites_page(ids: &[&str], cursor: &str, has_more: bool) -> Value {
        json!({
            "status_code": 0,
            "has_more": if has_more { 1 } else { 0 },
            "cursor": cursor,
            "aweme_list": ids.iter().map(|id| json!({
                "aweme_id": id,
                "desc": format!("work-{id}"),
                "create_time": 1_700_000_000,
                "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA1234" },
                "video": { "duration": 1000 },
                "statistics": { "digg_count": 1 }
            })).collect::<Vec<_>>(),
        })
    }

    fn folders_page(ids: &[&str], cursor: &str, has_more: bool) -> Value {
        json!({
            "status_code": 0,
            "has_more": if has_more { 1 } else { 0 },
            "cursor": cursor,
            "collects_list": ids.iter().map(|id| json!({
                "collects_id_str": id,
                "collects_name": format!("夹-{id}"),
                "aweme_count": 2,
                "status": 1
            })).collect::<Vec<_>>(),
        })
    }

    fn harness() -> (
        Arc<FavoritesService>,
        Arc<FakeStore>,
        Arc<FakeCloud>,
        Arc<RecordingSink>,
    ) {
        let store = Arc::new(FakeStore::new());
        let cloud = Arc::new(FakeCloud::new());
        let sink = Arc::new(RecordingSink::new());
        let service = Arc::new(FavoritesService::new(
            store.clone(),
            cloud.clone(),
            Arc::new(FixedIdentity::remote(ACC, "remote-a")),
            sink.clone(),
            Arc::new(crate::traits::DirectLane),
            Arc::new(ManualClock::new(1_000)),
            CollectionPolicy {
                interval: 1,
                retry: 1,
                pages_per_segment: 100,
                segment_ms: 1_000_000,
                cooldown: 1,
            },
        ));
        (service, store, cloud, sink)
    }

    #[tokio::test(start_paused = true)]
    async fn syncs_the_default_favourites_list_to_the_end() {
        let (service, store, cloud, _sink) = harness();
        store
            .on_value("favoritesTask", Value::Null)
            .on("favoritesStart", |_| Ok(task("all", "running", "0")))
            .on("favoritesSave", |input| {
                let mut row = task("all", "running", input["cursor"].as_str().unwrap_or("0"));
                row["status"] = json!(if input["hasMore"] == json!(false) {
                    "completed"
                } else {
                    "running"
                });
                Ok(row)
            });
        cloud.reply(Operation::Favorites, favorites_page(&["1"], "10", true));
        cloud.reply(Operation::Favorites, favorites_page(&["2"], "20", false));
        service.start(ACC, "sync", "all", None).await.unwrap();
        service.join().await;
        let saved = store.calls_of("favoritesSave");
        assert_eq!(saved.len(), 2);
        assert_eq!(saved[0]["requestCursor"], "0");
        assert_eq!(saved[1]["requestCursor"], "10");
        assert_eq!(saved[0]["remoteId"], "remote-a");
    }

    #[tokio::test(start_paused = true)]
    async fn defers_a_broken_folder_and_continues() {
        let (service, store, cloud, sink) = harness();
        store
            .on_value("favoritesTask", Value::Null)
            .on("favoritesStart", |_| {
                let mut row = task("folder", "running", "0");
                row["folderId"] = json!("9007199254740993999");
                Ok(row)
            })
            .on("favoritesSave", |_| Ok(task("folder", "completed", "0")))
            .on("favoritesDefer", |input| {
                let mut row = task("folder", "running", "0");
                row["folderId"] = json!("other-folder");
                row["deferred"] = json!(input["folderId"]);
                Ok(row)
            });
        cloud.fail(
            Operation::FolderItems,
            AppError::new("INVALID_RESPONSE", "收藏夹返回异常"),
        );
        service
            .start(ACC, "sync", "folder", Some("9007199254740993999"))
            .await
            .unwrap();
        service.join().await;
        let defers = store.calls_of("favoritesDefer");
        assert!(!defers.is_empty());
        // The folder id stays a string: it exceeds 2^53.
        assert_eq!(defers[0]["folderId"], "9007199254740993999");
        assert!(sink
            .events()
            .iter()
            .any(|(_, event)| event["code"] == "FOLDER_DEFERRED"));
    }

    #[tokio::test(start_paused = true)]
    async fn pauses_after_three_consecutive_folder_failures() {
        let (service, store, cloud, _sink) = harness();
        store
            .on_value("favoritesTask", Value::Null)
            .on("favoritesStart", |_| {
                let mut row = task("folder", "running", "0");
                row["folderId"] = json!("folder-1");
                Ok(row)
            })
            .on("favoritesDefer", |_| {
                let mut row = task("folder", "running", "0");
                row["folderId"] = json!("folder-1");
                Ok(row)
            })
            .on("favoritesUpdate", |input| {
                let mut row = task("folder", input["status"].as_str().unwrap_or("paused"), "0");
                row["folderId"] = json!("folder-1");
                row["reason"] = input["reason"].clone();
                Ok(row)
            });
        cloud.fail(
            Operation::FolderItems,
            AppError::new("API_REJECTED", "平台拒绝"),
        );
        service
            .start(ACC, "sync", "folder", Some("folder-1"))
            .await
            .unwrap();
        service.join().await;
        let updates = store.calls_of("favoritesUpdate");
        assert_eq!(updates.last().unwrap()["status"], "paused");
        assert!(updates.last().unwrap()["reason"]
            .as_str()
            .unwrap()
            .contains("连续多个收藏夹异常"));
    }

    #[tokio::test(start_paused = true)]
    async fn retries_a_temporary_network_failure_once() {
        let (service, store, cloud, _sink) = harness();
        store
            .on_value("favoritesTask", Value::Null)
            .on("favoritesStart", |_| Ok(task("all", "running", "0")))
            .on("favoritesSave", |_| Ok(task("all", "completed", "5")));
        cloud.fail(
            Operation::Favorites,
            AppError::new("NETWORK_ERROR", "网络错误"),
        );
        cloud.reply(Operation::Favorites, favorites_page(&["1"], "5", false));
        service.start(ACC, "sync", "all", None).await.unwrap();
        service.join().await;
        // One network failure is retried once; the terminal page is then read
        // twice before the end marker is confirmed.
        assert_eq!(cloud.calls_of(Operation::Favorites).len(), 3);
        assert_eq!(store.calls_of("favoritesSave").len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn probe_reads_without_saving() {
        let (service, store, cloud, _sink) = harness();
        store.on_value(
            "favoritesTask",
            json!({ "accountId": ACC, "status": "running", "stage": "all", "cursor": "0" }),
        );
        cloud.reply(Operation::Favorites, favorites_page(&["1", "2"], "5", true));
        let result = service.probe(ACC, Check::noop()).await.unwrap();
        assert_eq!(result["stage"], "all");
        assert_eq!(result["count"], 2);
        assert_eq!(result["hasMore"], true);
        assert!(store.calls_of("favoritesSave").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn probe_stops_before_the_request_when_the_guard_cancels() {
        let (service, store, cloud, _sink) = harness();
        store.on_value(
            "favoritesTask",
            json!({ "accountId": ACC, "status": "running", "stage": "all", "cursor": "0" }),
        );
        cloud.reply(Operation::Favorites, favorites_page(&["1", "2"], "5", true));
        let check = Check::new(|| Err(AppError::new("CANCELLED", "操作已停止，旧结果已丢弃。")));
        let error = service.probe(ACC, check).await.unwrap_err();
        assert_eq!(error.code, "CANCELLED");
        assert!(
            cloud.calls_of(Operation::Favorites).is_empty(),
            "the guarded probe must not send the request once check() fails"
        );
        assert!(store.calls_of("favoritesSave").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn probe_discards_the_response_when_the_guard_cancels_after_the_request() {
        let (service, store, cloud, sink) = harness();
        store.on_value(
            "favoritesTask",
            json!({ "accountId": ACC, "status": "running", "stage": "all", "cursor": "0" }),
        );
        cloud.reply(Operation::Favorites, favorites_page(&["1", "2"], "5", true));
        // First check (after identity) passes; the second (after the request)
        // fails: the stale page must not be reported or returned.
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        let check = Check::new(move || {
            if counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                Ok(())
            } else {
                Err(AppError::new("CANCELLED", "操作已停止，旧结果已丢弃。"))
            }
        });
        let error = service.probe(ACC, check).await.unwrap_err();
        assert_eq!(error.code, "CANCELLED");
        assert_eq!(cloud.calls_of(Operation::Favorites).len(), 1);
        assert!(store.calls_of("favoritesSave").is_empty());
        assert!(sink.events().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn folders_stage_uses_the_account_sec_uid() {
        let (service, store, cloud, _sink) = harness();
        store
            .on_value("favoritesTask", Value::Null)
            .on("favoritesStart", |_| Ok(task("folders", "running", "0")))
            .on("favoritesSave", |_| Ok(task("folders", "completed", "0")));
        cloud.reply(
            Operation::Folders,
            folders_page(&["7706577855416948507"], "0", false),
        );
        service.start(ACC, "sync", "folders", None).await.unwrap();
        service.join().await;
        let calls = cloud.calls_of(Operation::Folders);
        assert_eq!(calls[0]["sec_user_id"], "remote-a");
        let saved = store.calls_of("favoritesSave");
        assert_eq!(saved[0]["folders"][0]["id"], "7706577855416948507");
    }
}
