//! Handlers for the five metadata maintenance tasks and their stop commands
//! (`application.ts:1281-2499`).
//!
//! The shared driver owns the checkpoint / pause / stop / result bookkeeping
//! (`recovery`); each task only supplies the per-work step.

use crate::recovery::{
    deferred_count, deferred_work_ids, failure_reason, format_work_id_list, pause_reason,
    FailureReasons, MaintenanceKind, MaintenanceResult, MaintenanceTask, ABORT_CODES,
};
use crate::state::AppState;
use mylike_core::{media_url_expired, AppError};
use mylike_douyin::{Operation, RequestOptions};
use mylike_services::traits::EventSink;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

const PAGE: usize = 120;
const COVER_REFRESH_REQUEST_INTERVAL_MS: i64 = 1_000;
const COVER_DOWNLOAD_INTERVAL_MS: i64 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ItemOutcome {
    /// The work is no longer in the missing list.
    Skip,
    Updated,
    StillUnavailable,
    Unavailable,
    Failed,
}

impl AppState {
    fn maintenance_task(&self, kind: MaintenanceKind) -> MaintenanceTask {
        self.with_state(|state| match kind {
            MaintenanceKind::Cover => state.cover_refresh.clone(),
            MaintenanceKind::Duration => state.duration_refresh.clone(),
            MaintenanceKind::AuthorId => state.author_id_refresh.clone(),
            MaintenanceKind::Unavailable => state.unavailable_refresh.clone(),
            MaintenanceKind::TailCheck => state.tail_check.clone(),
        })
    }

    pub(crate) fn any_maintenance_running(&self) -> bool {
        self.with_state(|state| {
            state.cover_refresh.running
                || state.duration_refresh.running
                || state.author_id_refresh.running
                || state.unavailable_refresh.running
                || state.tail_check.running
        })
    }

    fn begin_maintenance(&self, kind: MaintenanceKind, account_id: &str, progress: Value) {
        self.with_state(|state| {
            let task = match kind {
                MaintenanceKind::Cover => &mut state.cover_refresh,
                MaintenanceKind::Duration => &mut state.duration_refresh,
                MaintenanceKind::AuthorId => &mut state.author_id_refresh,
                MaintenanceKind::Unavailable => &mut state.unavailable_refresh,
                MaintenanceKind::TailCheck => &mut state.tail_check,
            };
            task.begin(account_id, progress);
        });
    }

    fn finish_maintenance(&self, kind: MaintenanceKind) {
        self.with_state(|state| {
            let task = match kind {
                MaintenanceKind::Cover => &mut state.cover_refresh,
                MaintenanceKind::Duration => &mut state.duration_refresh,
                MaintenanceKind::AuthorId => &mut state.author_id_refresh,
                MaintenanceKind::Unavailable => &mut state.unavailable_refresh,
                MaintenanceKind::TailCheck => &mut state.tail_check,
            };
            task.finish();
        });
    }

    fn patch_progress(&self, kind: MaintenanceKind, patch: Value) {
        self.with_state(|state| {
            let task = match kind {
                MaintenanceKind::Cover => &mut state.cover_refresh,
                MaintenanceKind::Duration => &mut state.duration_refresh,
                MaintenanceKind::AuthorId => &mut state.author_id_refresh,
                MaintenanceKind::Unavailable => &mut state.unavailable_refresh,
                MaintenanceKind::TailCheck => &mut state.tail_check,
            };
            if let (Some(Value::Object(progress)), Value::Object(patch)) =
                (&mut task.progress, patch)
            {
                for (key, value) in patch {
                    progress.insert(key, value);
                }
            }
        });
    }

    fn stop_requested(&self, kind: MaintenanceKind) -> bool {
        self.with_state(|state| match kind {
            MaintenanceKind::Cover => state.cover_refresh.stop_requested,
            MaintenanceKind::Duration => state.duration_refresh.stop_requested,
            MaintenanceKind::AuthorId => state.author_id_refresh.stop_requested,
            MaintenanceKind::Unavailable => state.unavailable_refresh.stop_requested,
            MaintenanceKind::TailCheck => state.tail_check.stop_requested,
        })
    }

    /// `stopMissingCovers` / `stopVideoDurationSync` / `stopMissingAuthorIds` /
    /// `stopUnavailableRefresh` / `stopTailCheck`.
    pub(crate) async fn handle_stop_maintenance(
        self: &Arc<Self>,
        input: &Value,
        which: &str,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let stopped = self.with_state(|state| match which {
            "cover" => state.cover_refresh.request_stop(&account_id),
            "duration" => state.duration_refresh.request_stop(&account_id),
            "authorId" => state.author_id_refresh.request_stop(&account_id),
            "unavailable" => state.unavailable_refresh.request_stop(&account_id),
            _ => state.tail_check.request_stop(&account_id),
        });
        if stopped {
            self.changed();
        }
        Ok(Value::Null)
    }

    async fn list_pages(&self, method: &str, account_id: &str) -> Result<Vec<Value>, AppError> {
        let mut works: Vec<Value> = Vec::new();
        let mut offset = 0usize;
        loop {
            let page = self.store.call(
                method,
                json!({ "accountId": account_id, "offset": offset, "limit": PAGE }),
            )?;
            let items = page.as_array().cloned().unwrap_or_default();
            let length = items.len();
            works.extend(items);
            if length < PAGE {
                break;
            }
            offset += PAGE;
        }
        Ok(works)
    }

    async fn detail_media(
        self: &Arc<Self>,
        account_id: &str,
        work_id: &str,
        check: &crate::Check,
    ) -> Result<Value, AppError> {
        let _guard = self.lane.enter(account_id, true).await?;
        let mut parameters = BTreeMap::new();
        parameters.insert("aweme_id".into(), work_id.to_string());
        parameters.insert("publish_video_strategy_type".into(), "2".into());
        parameters.insert("pc_client_type".into(), "1".into());
        let raw = self
            .engine
            .request(
                account_id,
                Operation::Detail,
                parameters,
                RequestOptions::default(),
            )
            .await?;
        check.call()?;
        let media = mylike_douyin::parse::parse_media(&raw)?;
        if media["work"]["id"].as_str() != Some(work_id) {
            return Err(AppError::new(
                "INVALID_RESPONSE",
                "作品详情与请求目标不一致。",
            ));
        }
        Ok(media)
    }

    pub(crate) async fn save_work_availability(
        self: &Arc<Self>,
        work_id: &str,
        available: bool,
    ) -> Result<(), AppError> {
        let cover_url = if available {
            Value::Null
        } else {
            self.store.call("workCover", json!({ "workId": work_id }))?
        };
        let cover_cached = if !available {
            match (self.covers.as_ref(), cover_url.as_str()) {
                (Some(covers), Some(url)) if !url.is_empty() => {
                    covers.cached(url).await.unwrap_or(false)
                }
                _ => false,
            }
        } else {
            false
        };
        let changed = self.store.call(
            "setWorkAvailability",
            json!({
                "workId": work_id,
                "unavailable": !available,
                "coverCached": cover_cached,
                "at": self.clock.now_ms(),
            }),
        )?;
        if changed.as_bool().unwrap_or(false) && !self.closing() {
            self.library_changed();
        }
        Ok(())
    }

    /// Shared checkpoint driver for duration / authorId / unavailable / tail.
    #[allow(clippy::too_many_arguments)]
    async fn drive_checkpoint_task<F>(
        self: &Arc<Self>,
        kind: MaintenanceKind,
        account_id: &str,
        mut task: Value,
        per_item: F,
    ) -> Result<(Value, MaintenanceResult), AppError>
    where
        F: Fn(
                Arc<AppState>,
                String,
                String,
            ) -> crate::BoxFuture<'static, Result<ItemOutcome, AppError>>
            + Send
            + Sync
            + Clone
            + 'static,
    {
        let work_ids: Vec<String> = task["workIds"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let total = work_ids.len() as i64;
        let mut result = MaintenanceResult {
            total,
            ..MaintenanceResult::default()
        };
        let mut reasons = FailureReasons::new();
        let failed_before = task["failed"].as_i64().unwrap_or(0);
        let updated_before = task["updated"].as_i64().unwrap_or(0);
        let still_before = task["stillUnavailable"].as_i64().unwrap_or(0);
        let unavailable_before = task["unavailable"].as_i64().unwrap_or(0);
        let mut deferred = 0i64;
        let mut needs_verification = false;

        for index in (task["nextIndex"].as_i64().unwrap_or(0) as usize)..work_ids.len() {
            if self.stop_requested(kind) {
                task["nextIndex"] = json!(index);
                task["pauseReason"] = json!("manual");
                self.store
                    .call(kind.save_method(), json!({ "checkpoint": task }))?;
                self.patch_progress(
                    kind,
                    json!({
                        "current": index,
                        "status": "paused",
                        "pauseReason": "manual",
                    }),
                );
                deferred = total - index as i64;
                self.changed();
                break;
            }
            let last_request = task["lastRequestAt"].as_i64().unwrap_or(0);
            let wait = COVER_REFRESH_REQUEST_INTERVAL_MS - (self.clock.now_ms() - last_request);
            if wait > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(wait as u64)).await;
            }
            if self.stop_requested(kind) {
                task["nextIndex"] = json!(index);
                task["pauseReason"] = json!("manual");
                self.store
                    .call(kind.save_method(), json!({ "checkpoint": task }))?;
                self.patch_progress(
                    kind,
                    json!({
                        "current": index,
                        "status": "paused",
                        "pauseReason": "manual",
                    }),
                );
                deferred = total - index as i64;
                self.changed();
                break;
            }

            let work_id = work_ids[index].clone();
            let app = self.clone();
            let account = account_id.to_string();
            let id = work_id.clone();
            let per_item = per_item.clone();
            let outcome = self
                .run_background(account_id, move |_check| {
                    Box::pin(async move { per_item(app, account, id).await })
                })
                .await;
            task["lastRequestAt"] = json!(self.clock.now_ms());

            let outcome = match outcome {
                Ok(outcome) => outcome,
                Err(error) => {
                    if ABORT_CODES.contains(&error.code) {
                        return Err(error);
                    }
                    if error.code == "CONTENT_UNAVAILABLE"
                        && matches!(
                            kind,
                            MaintenanceKind::Unavailable | MaintenanceKind::TailCheck
                        )
                    {
                        if kind == MaintenanceKind::TailCheck {
                            self.save_work_availability(&work_id, false).await?;
                        }
                        let mut patch = json!({ "current": index + 1 });
                        if kind == MaintenanceKind::Unavailable {
                            task["stillUnavailable"] =
                                json!(task["stillUnavailable"].as_i64().unwrap_or(0) + 1);
                            patch["stillUnavailable"] = task["stillUnavailable"].clone();
                        } else {
                            task["unavailable"] =
                                json!(task["unavailable"].as_i64().unwrap_or(0) + 1);
                            patch["unavailable"] = task["unavailable"].clone();
                        }
                        task["nextIndex"] = json!(index + 1);
                        task["pauseReason"] = Value::Null;
                        self.store
                            .call(kind.save_method(), json!({ "checkpoint": task }))?;
                        self.patch_progress(kind, patch);
                        self.changed();
                        self.logs.append(
                            kind.log_file(),
                            &format!(
                                "{} {} {}/{}，作品 {}。",
                                crate::cover_precache::iso_timestamp(self.clock.now_ms()),
                                if kind == MaintenanceKind::Unavailable {
                                    "仍不可见"
                                } else {
                                    "队尾作品不可见"
                                },
                                index + 1,
                                total,
                                work_id
                            ),
                        );
                        continue;
                    }
                    if let Some(reason) = pause_reason(error.code) {
                        task["nextIndex"] = json!(index);
                        needs_verification = reason == "verification";
                        task["pauseReason"] = json!(reason);
                        self.store
                            .call(kind.save_method(), json!({ "checkpoint": task }))?;
                        self.patch_progress(
                            kind,
                            json!({
                                "current": index,
                                "status": "paused",
                                "pauseReason": reason,
                            }),
                        );
                        deferred = total - index as i64;
                        self.changed();
                        break;
                    }
                    task["failed"] = json!(task["failed"].as_i64().unwrap_or(0) + 1);
                    reasons.record(failure_reason(&error));
                    task["nextIndex"] = json!(index + 1);
                    task["pauseReason"] = Value::Null;
                    self.store
                        .call(kind.save_method(), json!({ "checkpoint": task }))?;
                    self.patch_progress(
                        kind,
                        json!({
                            "current": index + 1,
                            "failed": task["failed"],
                        }),
                    );
                    self.changed();
                    self.logs.append(
                        kind.log_file(),
                        &format!(
                            "{} 作品失败 {}/{}，作品 {}，{}: {}\n",
                            crate::cover_precache::iso_timestamp(self.clock.now_ms()),
                            index + 1,
                            total,
                            work_id,
                            error.code,
                            error.message
                        ),
                    );
                    continue;
                }
            };

            match outcome {
                ItemOutcome::Skip => {}
                ItemOutcome::Updated => {
                    task["updated"] = json!(task["updated"].as_i64().unwrap_or(0) + 1);
                }
                ItemOutcome::StillUnavailable => {
                    task["stillUnavailable"] =
                        json!(task["stillUnavailable"].as_i64().unwrap_or(0) + 1);
                }
                ItemOutcome::Unavailable => {
                    task["unavailable"] = json!(task["unavailable"].as_i64().unwrap_or(0) + 1);
                }
                ItemOutcome::Failed => {
                    task["failed"] = json!(task["failed"].as_i64().unwrap_or(0) + 1);
                    reasons.record("详情未提供可补齐的字段");
                }
            }
            task["nextIndex"] = json!(index + 1);
            task["pauseReason"] = Value::Null;
            self.store
                .call(kind.save_method(), json!({ "checkpoint": task }))?;
            self.patch_progress(
                kind,
                json!({
                    "current": index + 1,
                    "updated": task["updated"],
                    "failed": task["failed"],
                    "stillUnavailable": task["stillUnavailable"],
                    "unavailable": task["unavailable"],
                }),
            );
            self.changed();
        }

        let next_index = task["nextIndex"].as_i64().unwrap_or(0);
        let completed = next_index >= total;
        if completed {
            self.store
                .call(kind.delete_method(), json!({ "accountId": account_id }))?;
        }
        let stopped = self.stop_requested(kind);
        // duration / authorId report the absolute `updated`; the unavailable
        // recheck reports this run's delta (`application.ts` result shapes).
        result.updated = match kind {
            MaintenanceKind::Duration | MaintenanceKind::AuthorId => {
                task["updated"].as_i64().unwrap_or(0)
            }
            _ => task["updated"].as_i64().unwrap_or(0) - updated_before,
        };
        result.failed = task["failed"].as_i64().unwrap_or(0) - failed_before;
        result.still_unavailable = task["stillUnavailable"].as_i64().unwrap_or(0) - still_before;
        result.unavailable = task["unavailable"].as_i64().unwrap_or(0) - unavailable_before;
        result.deferred = deferred_count(completed, deferred, total, next_index);
        result.needs_verification = needs_verification;
        result.stopped = stopped;
        result.failure_reasons = reasons;
        Ok((task, result))
    }

    // ------------------------------------------------------- duration refresh

    pub(crate) async fn handle_sync_video_durations(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let kind = MaintenanceKind::Duration;
        if self.any_maintenance_running() {
            return Err(AppError::new("BUSY", "另一个元数据补全任务正在运行。"));
        }
        let progress = json!({
            "accountId": account_id,
            "current": 0,
            "total": 0,
            "updated": 0,
            "failed": 0,
            "status": "running",
            "pauseReason": Value::Null,
            "stopping": false,
        });
        self.begin_maintenance(kind, &account_id, progress);
        let outcome = self.run_duration_task(&account_id).await;
        self.finish_maintenance(kind);
        self.changed();
        outcome
    }

    async fn run_duration_task(self: &Arc<Self>, account_id: &str) -> Result<Value, AppError> {
        let kind = MaintenanceKind::Duration;
        let app = self.clone();
        let account = account_id.to_string();
        self.run_background(account_id, move |check| {
            Box::pin(async move {
                app.favorites.pause().await;
                app.collection.pause().await;
                app.identity_account(&account, &check).await?;
                let checkpoint = app
                    .store
                    .call("durationRefreshCheckpoint", json!({ "accountId": account }))?;
                let works = app.list_pages("missingDurationWorks", &account).await?;
                app.patch_progress(kind, json!({ "total": works.len() }));
                app.changed();
                if checkpoint.is_null() && works.is_empty() {
                    return Ok(MaintenanceResult::empty().to_value(kind));
                }
                let task = if checkpoint.is_null() {
                    json!({
                        "accountId": account,
                        "workIds": works.iter().map(|work| work["id"].clone()).collect::<Vec<_>>(),
                        "nextIndex": 0,
                        "updated": 0,
                        "failed": 0,
                        "lastRequestAt": app.clock.now_ms(),
                        "pauseReason": Value::Null,
                    })
                } else {
                    checkpoint
                };
                let mut task = task;
                app.patch_progress(
                    kind,
                    json!({
                        "total": task["workIds"].as_array().map(|ids| ids.len()).unwrap_or(0),
                        "current": task["nextIndex"],
                        "updated": task["updated"],
                        "failed": task["failed"],
                        "pauseReason": Value::Null,
                    }),
                );
                app.store
                    .call(kind.save_method(), json!({ "checkpoint": task }))?;
                task["pauseReason"] = Value::Null;
                app.changed();

                let missing: Vec<String> = works
                    .iter()
                    .filter_map(|work| work["id"].as_str().map(str::to_string))
                    .collect();
                let per_item = move |app: Arc<AppState>, account: String, work_id: String| {
                    let missing = missing.clone();
                    Box::pin(async move {
                        if !missing.contains(&work_id) {
                            return Ok(ItemOutcome::Skip);
                        }
                        let check = crate::Check::noop();
                        let media = app.detail_media(&account, &work_id, &check).await?;
                        let duration = media["work"]["durationMs"].as_i64().unwrap_or(0);
                        if duration > 0 {
                            app.store
                                .call("updateWork", json!({ "work": media["work"] }))?;
                            Ok(ItemOutcome::Updated)
                        } else {
                            Ok(ItemOutcome::Failed)
                        }
                    })
                        as crate::BoxFuture<'static, Result<ItemOutcome, AppError>>
                };
                let (task, result) = app
                    .drive_checkpoint_task(kind, &account, task, per_item)
                    .await?;
                if task["nextIndex"].as_i64().unwrap_or(0)
                    >= task["workIds"]
                        .as_array()
                        .map(|ids| ids.len() as i64)
                        .unwrap_or(0)
                    && task["updated"].as_i64().unwrap_or(0) > 0
                {
                    app.bump_library_revision();
                }
                let deferred_ids = deferred_work_ids(&task);
                app.logs.append(
                    kind.log_file(),
                    &format!(
                        "{} {}：未同步 {} 条（失败 {} 条，待处理 {} 条{}）；失败原因：{}。\n",
                        crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                        if result.stopped {
                            "手动停止"
                        } else if result.deferred > 0 {
                            "稍后继续"
                        } else {
                            "同步结束"
                        },
                        result.failed + result.deferred,
                        result.failed,
                        result.deferred,
                        if deferred_ids.is_empty() {
                            String::new()
                        } else {
                            format!("，待处理作品：{}", format_work_id_list(&deferred_ids, 100))
                        },
                        result.failure_reasons.summary()
                    ),
                );
                Ok(result.to_value(kind))
            })
        })
        .await
    }

    // ------------------------------------------------------ author id refresh

    pub(crate) async fn handle_sync_missing_author_ids(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let kind = MaintenanceKind::AuthorId;
        if self.any_maintenance_running() {
            return Err(AppError::new("BUSY", "另一个元数据补全任务正在运行。"));
        }
        let progress = json!({
            "accountId": account_id,
            "current": 0,
            "total": 0,
            "updated": 0,
            "failed": 0,
            "status": "running",
            "pauseReason": Value::Null,
            "stopping": false,
        });
        self.begin_maintenance(kind, &account_id, progress);
        let outcome = self.run_author_id_task(&account_id).await;
        self.finish_maintenance(kind);
        self.changed();
        outcome
    }

    async fn run_author_id_task(self: &Arc<Self>, account_id: &str) -> Result<Value, AppError> {
        let kind = MaintenanceKind::AuthorId;
        let app = self.clone();
        let account = account_id.to_string();
        self.run_background(account_id, move |check| {
            Box::pin(async move {
                app.favorites.pause().await;
                app.collection.pause().await;
                app.identity_account(&account, &check).await?;
                let checkpoint = app
                    .store
                    .call("authorIdRefreshCheckpoint", json!({ "accountId": account }))?;
                let works = app.list_pages("missingAuthorIdWorks", &account).await?;
                app.patch_progress(kind, json!({ "total": works.len() }));
                app.changed();
                if works.is_empty() {
                    if !checkpoint.is_null() {
                        app.store
                            .call(kind.delete_method(), json!({ "accountId": account }))?;
                    }
                    return Ok(MaintenanceResult::empty().to_value(kind));
                }
                // Rebuild the queue from the current missing list instead of
                // resuming an old checkpoint.
                let mut task = json!({
                    "accountId": account,
                    "workIds": works.iter().map(|work| work["id"].clone()).collect::<Vec<_>>(),
                    "nextIndex": 0,
                    "updated": 0,
                    "failed": 0,
                    "lastRequestAt": app.clock.now_ms(),
                    "pauseReason": Value::Null,
                });
                app.patch_progress(
                    kind,
                    json!({
                        "total": task["workIds"].as_array().map(|ids| ids.len()).unwrap_or(0),
                        "current": 0,
                        "updated": 0,
                        "failed": 0,
                        "pauseReason": Value::Null,
                    }),
                );
                app.store
                    .call(kind.save_method(), json!({ "checkpoint": task }))?;
                app.changed();

                let by_id: BTreeMap<String, Value> = works
                    .iter()
                    .filter_map(|work| work["id"].as_str().map(|id| (id.to_string(), work.clone())))
                    .collect();
                let per_item = move |app: Arc<AppState>, account: String, work_id: String| {
                    let by_id = by_id.clone();
                    Box::pin(async move {
                        let Some(before) = by_id.get(&work_id).cloned() else {
                            return Ok(ItemOutcome::Skip);
                        };
                        let check = crate::Check::noop();
                        let media = app.detail_media(&account, &work_id, &check).await?;
                        app.store
                            .call("updateWork", json!({ "work": media["work"] }))?;
                        let had_author_id = before["authorId"]
                            .as_str()
                            .map(|id| {
                                (8..=200).contains(&id.len())
                                    && id.bytes().all(|b| {
                                        b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
                                    })
                            })
                            .unwrap_or(false);
                        let had_cover = before["coverUrl"]
                            .as_str()
                            .map(|url| !url.trim().is_empty())
                            .unwrap_or(false);
                        let had_duration = before["durationMs"].as_i64().unwrap_or(0) > 0;
                        let had_author_url = before["authorUrl"]
                            .as_str()
                            .map(|url| !url.trim().is_empty())
                            .unwrap_or(false);
                        let had_digg = !before["diggCount"].is_null();
                        let filled = (media["work"]["authorId"].as_str().is_some()
                            && !had_author_id)
                            || (media["work"]["coverUrl"].as_str().is_some() && !had_cover)
                            || (media["work"]["durationMs"].as_i64().unwrap_or(0) > 0
                                && !had_duration)
                            || (media["work"]["authorUrl"].as_str().is_some() && !had_author_url)
                            || (!media["work"]["diggCount"].is_null() && !had_digg);
                        if filled {
                            app.bump_library_revision();
                            Ok(ItemOutcome::Updated)
                        } else {
                            Ok(ItemOutcome::Failed)
                        }
                    })
                        as crate::BoxFuture<'static, Result<ItemOutcome, AppError>>
                };
                let (task, result) = app
                    .drive_checkpoint_task(kind, &account, task, per_item)
                    .await?;
                let deferred_ids = deferred_work_ids(&task);
                app.logs.append(
                    kind.log_file(),
                    &format!(
                        "{} {}：未补齐 {} 条（失败 {} 条，待处理 {} 条{}）；失败原因：{}。\n",
                        crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                        if result.stopped {
                            "手动停止"
                        } else if result.deferred > 0 {
                            "稍后继续"
                        } else {
                            "补全结束"
                        },
                        result.failed + result.deferred,
                        result.failed,
                        result.deferred,
                        if deferred_ids.is_empty() {
                            String::new()
                        } else {
                            format!("，待处理作品：{}", format_work_id_list(&deferred_ids, 100))
                        },
                        result.failure_reasons.summary()
                    ),
                );
                Ok(result.to_value(kind))
            })
        })
        .await
    }

    // -------------------------------------------------- unavailable refresh

    pub(crate) async fn handle_refresh_unavailable(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let kind = MaintenanceKind::Unavailable;
        if self.any_maintenance_running() {
            return Err(AppError::new("BUSY", "另一个元数据补全任务正在运行。"));
        }
        let progress = json!({
            "accountId": account_id,
            "current": 0,
            "total": 0,
            "updated": 0,
            "stillUnavailable": 0,
            "failed": 0,
            "status": "running",
            "pauseReason": Value::Null,
            "stopping": false,
        });
        self.begin_maintenance(kind, &account_id, progress);
        let outcome = self.run_unavailable_task(&account_id).await;
        self.finish_maintenance(kind);
        self.changed();
        outcome
    }

    async fn run_unavailable_task(self: &Arc<Self>, account_id: &str) -> Result<Value, AppError> {
        let kind = MaintenanceKind::Unavailable;
        let app = self.clone();
        let account = account_id.to_string();
        self.run_background(account_id, move |check| {
            Box::pin(async move {
                app.favorites.pause().await;
                app.collection.pause().await;
                app.identity_account(&account, &check).await?;
                let checkpoint = app
                    .store
                    .call("unavailableRefreshCheckpoint", json!({ "accountId": account }))?;
                let works = app.list_pages("unavailableWorks", &account).await?;
                app.patch_progress(kind, json!({ "total": works.len() }));
                app.changed();
                if checkpoint.is_null() && works.is_empty() {
                    app.logs.append(
                        kind.log_file(),
                        &format!(
                            "{} 复检结束：没有标记为不可见的作品。\n",
                            crate::cover_precache::iso_timestamp(app.clock.now_ms())
                        ),
                    );
                    return Ok(MaintenanceResult::empty().to_value(kind));
                }
                let mut task = if checkpoint.is_null() {
                    json!({
                        "accountId": account,
                        "workIds": works.iter().map(|work| work["id"].clone()).collect::<Vec<_>>(),
                        "nextIndex": 0,
                        "updated": 0,
                        "stillUnavailable": 0,
                        "failed": 0,
                        "lastRequestAt": app.clock.now_ms(),
                        "pauseReason": Value::Null,
                    })
                } else {
                    checkpoint
                };
                app.patch_progress(
                    kind,
                    json!({
                        "total": task["workIds"].as_array().map(|ids| ids.len()).unwrap_or(0),
                        "current": task["nextIndex"],
                        "updated": task["updated"],
                        "stillUnavailable": task["stillUnavailable"],
                        "failed": task["failed"],
                        "pauseReason": Value::Null,
                    }),
                );
                app.store
                    .call(kind.save_method(), json!({ "checkpoint": task }))?;
                task["pauseReason"] = Value::Null;
                app.changed();

                let per_item = |app: Arc<AppState>, account: String, work_id: String| {
                    Box::pin(async move {
                        let check = crate::Check::noop();
                        let media = app.detail_media(&account, &work_id, &check).await?;
                        app.store
                            .call("updateWork", json!({ "work": media["work"] }))?;
                        app.store.call(
                            "setWorkAvailability",
                            json!({
                                "workId": work_id,
                                "unavailable": false,
                                "coverCached": false,
                                "at": app.clock.now_ms(),
                            }),
                        )?;
                        app.bump_library_revision();
                        Ok(ItemOutcome::Updated)
                    }) as crate::BoxFuture<'static, Result<ItemOutcome, AppError>>
                };
                let (task, result) = app
                    .drive_checkpoint_task(kind, &account, task, per_item)
                    .await?;
                let deferred_ids = deferred_work_ids(&task);
                app.logs.append(
                    kind.log_file(),
                    &format!(
                        "{} {}：恢复可见 {} 条，仍不可见 {} 条，失败 {} 条，待处理 {} 条{}；失败原因：{}。\n",
                        crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                        if result.stopped {
                            "手动停止"
                        } else if result.deferred > 0 {
                            "稍后继续"
                        } else {
                            "复检结束"
                        },
                        result.updated,
                        result.still_unavailable,
                        result.failed,
                        result.deferred,
                        if deferred_ids.is_empty() {
                            String::new()
                        } else {
                            format!("（待处理作品：{}）", format_work_id_list(&deferred_ids, 100))
                        },
                        result.failure_reasons.summary()
                    ),
                );
                Ok(result.to_value(kind))
            })
        })
        .await
    }

    // ------------------------------------------------------------- tail check

    pub(crate) async fn handle_start_tail_check(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let kind = MaintenanceKind::TailCheck;
        if self.any_maintenance_running() {
            return Err(AppError::new("BUSY", "另一个元数据补全任务正在运行。"));
        }
        let progress = json!({
            "accountId": account_id,
            "current": 0,
            "total": 0,
            "unavailable": 0,
            "failed": 0,
            "status": "running",
            "pauseReason": Value::Null,
            "stopping": false,
        });
        self.begin_maintenance(kind, &account_id, progress);
        let outcome = self.run_tail_check_task(&account_id, false).await;
        self.finish_maintenance(kind);
        self.changed();
        outcome
    }

    /// `startTailCheck(accountId, { fresh })` — the collection service calls
    /// this with `fresh: true` after a completed full traversal.
    pub(crate) async fn start_tail_check_fresh(
        self: &Arc<Self>,
        account_id: &str,
    ) -> Result<Value, AppError> {
        let kind = MaintenanceKind::TailCheck;
        if self.any_maintenance_running() {
            return Err(AppError::new("BUSY", "另一个元数据补全任务正在运行。"));
        }
        let progress = json!({
            "accountId": account_id,
            "current": 0,
            "total": 0,
            "unavailable": 0,
            "failed": 0,
            "status": "running",
            "pauseReason": Value::Null,
            "stopping": false,
        });
        self.begin_maintenance(kind, account_id, progress);
        let outcome = self.run_tail_check_task(account_id, true).await;
        self.finish_maintenance(kind);
        self.changed();
        outcome
    }

    async fn run_tail_check_task(
        self: &Arc<Self>,
        account_id: &str,
        fresh: bool,
    ) -> Result<Value, AppError> {
        let kind = MaintenanceKind::TailCheck;
        let app = self.clone();
        let account = account_id.to_string();
        self.run_background(account_id, move |check| {
            Box::pin(async move {
                app.favorites.pause().await;
                app.collection.pause().await;
                app.identity_account(&account, &check).await?;
                let mut checkpoint = app
                    .store
                    .call("tailCheckCheckpoint", json!({ "accountId": account }))?;
                if fresh {
                    app.store
                        .call("clearTailCheckConfirmed", json!({ "accountId": account }))?;
                    if !checkpoint.is_null() {
                        app.store
                            .call(kind.delete_method(), json!({ "accountId": account }))?;
                        checkpoint = Value::Null;
                    }
                }
                let mut works: Vec<Value> = Vec::new();
                if checkpoint.is_null() {
                    works = app.list_pages("likedOrderTailVisible", &account).await?;
                    app.patch_progress(kind, json!({ "total": works.len() }));
                    app.changed();
                }
                if checkpoint.is_null() && works.is_empty() {
                    app.logs.append(
                        kind.log_file(),
                        &format!(
                            "{} 队尾检查结束：没有待检查的队尾作品。\n",
                            crate::cover_precache::iso_timestamp(app.clock.now_ms())
                        ),
                    );
                    return Ok(MaintenanceResult::empty().to_value(kind));
                }
                let mut task = if checkpoint.is_null() {
                    json!({
                        "accountId": account,
                        "workIds": works.iter().map(|work| work["id"].clone()).collect::<Vec<_>>(),
                        "nextIndex": 0,
                        "unavailable": 0,
                        "failed": 0,
                        "lastRequestAt": app.clock.now_ms(),
                        "pauseReason": Value::Null,
                    })
                } else {
                    checkpoint
                };
                app.patch_progress(
                    kind,
                    json!({
                        "total": task["workIds"].as_array().map(|ids| ids.len()).unwrap_or(0),
                        "current": task["nextIndex"],
                        "unavailable": task["unavailable"],
                        "failed": task["failed"],
                        "pauseReason": Value::Null,
                    }),
                );
                app.store
                    .call(kind.save_method(), json!({ "checkpoint": task }))?;
                task["pauseReason"] = Value::Null;
                app.changed();

                let per_item = |app: Arc<AppState>, account: String, work_id: String| {
                    Box::pin(async move {
                        let check = crate::Check::noop();
                        let media = app.detail_media(&account, &work_id, &check).await?;
                        app.store
                            .call("updateWork", json!({ "work": media["work"] }))?;
                        app.save_work_availability(&work_id, true).await?;
                        app.store.call(
                            "markTailCheckConfirmed",
                            json!({ "accountId": account, "workId": work_id }),
                        )?;
                        Ok(ItemOutcome::Updated)
                    }) as crate::BoxFuture<'static, Result<ItemOutcome, AppError>>
                };
                let (task, result) = app
                    .drive_checkpoint_task(kind, &account, task, per_item)
                    .await?;
                let deferred_ids = deferred_work_ids(&task);
                app.logs.append(
                    kind.log_file(),
                    &format!(
                        "{} {}：检查 {} 条，确认不可见 {} 条，失败 {} 条，待处理 {} 条；失败原因：{}。\n",
                        crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                        if result.stopped {
                            "手动停止"
                        } else if result.deferred > 0 {
                            "稍后继续"
                        } else {
                            "队尾检查结束"
                        },
                        result.total - result.deferred,
                        result.unavailable,
                        result.failed,
                        result.deferred,
                        result.failure_reasons.summary()
                    ),
                );
                let _ = deferred_ids;
                Ok(result.to_value(kind))
            })
        })
        .await
    }

    // ----------------------------------------------------------- cover refresh

    pub(crate) async fn handle_fetch_missing_covers(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let _kind = MaintenanceKind::Cover;
        if self.any_maintenance_running() {
            return Err(AppError::new("BUSY", "另一个元数据补全任务正在运行。"));
        }
        let Some(covers) = self.covers.clone() else {
            return Err(AppError::new(
                "INVALID_STATE",
                "封面缓存未启用，无法下载封面。",
            ));
        };
        self.with_state(|state| {
            state.cover_refresh.running = true;
            state.cover_refresh.account_id = Some(account_id.clone());
            state.cover_refresh.stop_requested = false;
        });
        let outcome = self.run_cover_task(&account_id, covers).await;
        self.with_state(|state| {
            state.cover_refresh.running = false;
            state.cover_refresh.account_id = None;
            state.cover_refresh.stop_requested = false;
        });
        self.changed();
        outcome
    }

    async fn run_cover_task(
        self: &Arc<Self>,
        account_id: &str,
        covers: Arc<dyn crate::ports::CoverCache>,
    ) -> Result<Value, AppError> {
        let kind = MaintenanceKind::Cover;
        let app = self.clone();
        let account = account_id.to_string();
        self.run_background(account_id, move |check| {
            Box::pin(async move {
                let previous = app
                    .with_state(|state| state.cover_refresh_task.clone())
                    .filter(|task| task["accountId"].as_str() == Some(account.as_str()))
                    .or(app
                        .store
                        .call("coverRefreshCheckpoint", json!({ "accountId": account }))
                        .ok());
                if let Some(previous) = &previous {
                    if previous["failed"].as_i64().unwrap_or(0) == 0
                        && previous["nextIndex"].as_i64().unwrap_or(0) > 0
                    {
                        let completed: Vec<Value> = match previous.get("works") {
                            Some(Value::Array(works)) => works
                                .iter()
                                .take(previous["nextIndex"].as_i64().unwrap_or(0) as usize)
                                .map(|work| work["id"].clone())
                                .collect(),
                            _ => previous["workIds"]
                                .as_array()
                                .map(|ids| {
                                    ids.iter()
                                        .take(previous["nextIndex"].as_i64().unwrap_or(0) as usize)
                                        .cloned()
                                        .collect()
                                })
                                .unwrap_or_default(),
                        };
                        app.store.call(
                            "coverRefreshMarkCompleted",
                            json!({ "accountId": account, "workIds": completed }),
                        )?;
                    }
                }
                let previous_total = previous
                    .as_ref()
                    .and_then(|task| match task.get("works") {
                        Some(Value::Array(works)) => Some(works.len()),
                        _ => task.get("workIds").and_then(Value::as_array).map(|ids| ids.len()),
                    })
                    .unwrap_or(0);

                let mut works: Vec<Value> = Vec::new();
                let mut offset = 0usize;
                loop {
                    check.call()?;
                    let page = app.store.call(
                        "missingCoverWorks",
                        json!({ "accountId": account, "offset": offset, "limit": PAGE }),
                    )?;
                    let items = page.as_array().cloned().unwrap_or_default();
                    let length = items.len();
                    for work in items {
                        let url = work["coverUrl"].as_str().unwrap_or("");
                        if !url.is_empty() && covers.cached(url).await.unwrap_or(false) {
                            continue;
                        }
                        works.push(work);
                    }
                    if length < PAGE {
                        break;
                    }
                    offset += PAGE;
                }

                let mut task = json!({
                    "accountId": account,
                    "works": works,
                    "nextIndex": 0,
                    "updated": previous.as_ref().and_then(|task| task["updated"].as_i64()).unwrap_or(0),
                    "failed": previous.as_ref().and_then(|task| task["failed"].as_i64()).unwrap_or(0),
                    "lastRequestAt": previous.as_ref().and_then(|task| task["lastRequestAt"].as_i64()).unwrap_or(0),
                    "pauseReason": Value::Null,
                });
                app.with_state(|state| state.cover_refresh_task = Some(task.clone()));
                let total = task["works"].as_array().map(|items| items.len()).unwrap_or(0);
                app.logs.append(
                    kind.log_file(),
                    &format!(
                        "{} {}，累计已获取 {} 张，失败 {} 条。",
                        crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                        if previous.is_some() {
                            format!(
                                "刷新断点：上次进度 {}/{}，剩余待处理 {total} 条",
                                previous
                                    .as_ref()
                                    .and_then(|task| task["nextIndex"].as_i64())
                                    .unwrap_or(0),
                                previous_total
                            )
                        } else {
                            format!("开始获取：待处理 {total} 条")
                        },
                        task["updated"].as_i64().unwrap_or(0),
                        task["failed"].as_i64().unwrap_or(0)
                    ),
                );
                if total == 0 {
                    app.with_state(|state| state.cover_refresh_task = None);
                    app.store
                        .call(kind.delete_method(), json!({ "accountId": account }))?;
                    app.changed();
                    return Ok(json!({
                        "total": 0,
                        "updated": 0,
                        "failed": 0,
                        "failureReasons": [],
                        "deferred": 0,
                        "needsVerification": false,
                        "stopped": false,
                    }));
                }
                let save = |task: &Value| {
                    let checkpoint = json!({
                        "accountId": task["accountId"],
                        "workIds": task["works"].as_array().map(|works| works.iter().map(|work| work["id"].clone()).collect::<Vec<_>>()).unwrap_or_default(),
                        "nextIndex": task["nextIndex"],
                        "updated": task["updated"],
                        "failed": task["failed"],
                        "lastRequestAt": task["lastRequestAt"],
                        "pauseReason": task["pauseReason"],
                    });
                    app.store
                        .call("saveCoverRefreshCheckpoint", json!({ "checkpoint": checkpoint }))
                };
                save(&task)?;
                app.changed();

                let mut reasons = FailureReasons::new();
                let updated_before = task["updated"].as_i64().unwrap_or(0);
                let failed_before = task["failed"].as_i64().unwrap_or(0);
                let mut deferred = 0i64;
                let mut needs_verification = false;
                let mut fallbacks = 0i64;
                let mut index = task["nextIndex"].as_i64().unwrap_or(0) as usize;
                while index < total {
                    let work = task["works"][index].clone();
                    let work_id = work["id"].as_str().unwrap_or("").to_string();
                    if app.stop_requested(kind) {
                        task["pauseReason"] = json!("manual");
                        save(&task)?;
                        break;
                    }
                    let last_request = task["lastRequestAt"].as_i64().unwrap_or(0);
                    let wait = COVER_DOWNLOAD_INTERVAL_MS - (app.clock.now_ms() - last_request);
                    if wait > 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(wait as u64)).await;
                    }
                    if app.stop_requested(kind) {
                        task["pauseReason"] = json!("manual");
                        save(&task)?;
                        break;
                    }
                    check.call()?;
                    let mut pause_after_current = false;
                    let outcome: Result<(), AppError> = async {
                        let url = work["coverUrl"].as_str().unwrap_or("").trim().to_string();
                        let usable = !url.is_empty() && !media_url_expired(&url, app.clock.now_ms());
                        let mut need_detail = !usable;
                        if usable {
                            if let Err(error) = covers.cache(&url, Some(&account)).await {
                                if error.code == "CANCELLED" {
                                    return Err(error);
                                }
                                need_detail = true;
                                app.logs.append(
                                    kind.log_file(),
                                    &format!(
                                        "{} 作品 {work_id} 原封面下载失败（{}），改用详情接口获取封面。",
                                        crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                                        error.message
                                    ),
                                );
                            }
                        }
                        if need_detail {
                            let wait = COVER_REFRESH_REQUEST_INTERVAL_MS
                                - (app.clock.now_ms() - task["lastRequestAt"].as_i64().unwrap_or(0));
                            if wait > 0 {
                                tokio::time::sleep(std::time::Duration::from_millis(wait as u64))
                                    .await;
                            }
                            check.call()?;
                            let media = app.detail_media(&account, &work_id, &check).await?;
                            let cover = media["work"]["coverUrl"].as_str().unwrap_or("");
                            if cover.is_empty() {
                                return Err(AppError::new(
                                    "INVALID_RESPONSE",
                                    "详情未提供封面地址",
                                ));
                            }
                            covers.cache(cover, Some(&account)).await?;
                            app.store.call(
                                "coverRefreshFallbackSave",
                                json!({ "accountId": account, "work": media["work"] }),
                            )?;
                            fallbacks += 1;
                        }
                        task["updated"] = json!(task["updated"].as_i64().unwrap_or(0) + 1);
                        Ok(())
                    }
                    .await;
                    if let Err(error) = outcome {
                        if error.code == "CANCELLED" {
                            return Err(error);
                        }
                        if let Some(reason) = pause_reason(error.code) {
                            deferred = (total - index) as i64;
                            needs_verification = reason == "verification";
                            task["pauseReason"] = json!(reason);
                            pause_after_current = true;
                            app.logs.append(
                                kind.log_file(),
                                &format!(
                                    "{} 暂停于 {}/{}，作品 {work_id}，错误 {}：{}",
                                    crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                                    index + 1,
                                    total,
                                    error.code,
                                    error.message
                                ),
                            );
                            app.sink.record(
                                &account,
                                json!({
                                    "kind": "task",
                                    "operation": "coverRefresh",
                                    "message": if needs_verification {
                                        format!("需要在抖音窗口完成登录或验证；已获取 {} 张封面，完成后可继续，当前作品会重试。", task["updated"].as_i64().unwrap_or(0))
                                    } else {
                                        format!("抖音暂时限制详情读取，已获取 {} 张封面，剩余 {deferred} 条待稍后继续。", task["updated"].as_i64().unwrap_or(0))
                                    },
                                    "code": error.code,
                                }),
                            );
                        } else {
                            task["failed"] = json!(task["failed"].as_i64().unwrap_or(0) + 1);
                            reasons.record(failure_reason(&error));
                            app.logs.append(
                                kind.log_file(),
                                &format!(
                                    "{} 作品失败 {}/{}，作品 {work_id}，{}: {}",
                                    crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                                    index + 1,
                                    total,
                                    error.code,
                                    error.message
                                ),
                            );
                        }
                    }
                    task["lastRequestAt"] = json!(app.clock.now_ms());
                    if pause_after_current {
                        break;
                    }
                    task["nextIndex"] = json!(index + 1);
                    // The snapshot reads the live task stored in state, so mirror
                    // the counters as they move; only the counters are touched to
                    // avoid cloning the whole works list on every item.
                    app.with_state(|state| {
                        if let Some(live) = state.cover_refresh_task.as_mut() {
                            if live["accountId"] == task["accountId"] {
                                live["nextIndex"] = task["nextIndex"].clone();
                                live["updated"] = task["updated"].clone();
                                live["failed"] = task["failed"].clone();
                                live["lastRequestAt"] = task["lastRequestAt"].clone();
                            }
                        }
                    });
                    app.changed();
                    save(&task)?;
                    index += 1;
                    if app.stop_requested(kind) {
                        task["pauseReason"] = json!("manual");
                        save(&task)?;
                        app.logs.append(
                            kind.log_file(),
                            &format!(
                                "{} 手动停止于 {}/{}，已获取 {} 张，失败 {} 条。",
                                crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                                task["nextIndex"].as_i64().unwrap_or(0),
                                total,
                                task["updated"].as_i64().unwrap_or(0),
                                task["failed"].as_i64().unwrap_or(0)
                            ),
                        );
                        break;
                    }
                }

                let next_index = task["nextIndex"].as_i64().unwrap_or(0);
                let completed = next_index >= total as i64;
                if task["updated"].as_i64().unwrap_or(0) > 0 {
                    app.bump_library_revision();
                }
                if completed {
                    let summary = reasons.summary();
                    let fallback_note = if fallbacks > 0 {
                        format!("，其中 {fallbacks} 张用了详情接口的备用封面")
                    } else {
                        String::new()
                    };
                    let message = format!(
                        "封面补全结束：本轮检查 {total} 条，获取 {} 张{fallback_note}，失败 {} 条；失败原因：{summary}。",
                        task["updated"].as_i64().unwrap_or(0) - updated_before,
                        task["failed"].as_i64().unwrap_or(0) - failed_before
                    );
                    app.logs.append(
                        kind.log_file(),
                        &format!(
                            "{} 获取结束：{}",
                            crate::cover_precache::iso_timestamp(app.clock.now_ms()),
                            message
                        ),
                    );
                    app.sink.record(
                        &account,
                        json!({
                            "kind": "task",
                            "operation": "coverRefresh",
                            "message": message,
                        }),
                    );
                    app.with_state(|state| state.cover_refresh_task = None);
                    app.store
                        .call(kind.delete_method(), json!({ "accountId": account }))?;
                }
                app.changed();
                Ok(json!({
                    "total": total,
                    "updated": task["updated"].as_i64().unwrap_or(0) - updated_before,
                    "failed": task["failed"].as_i64().unwrap_or(0) - failed_before,
                    "failureReasons": reasons.to_value(),
                    "deferred": if completed {
                        0
                    } else if deferred > 0 {
                        deferred
                    } else {
                        (total as i64 - next_index).max(0)
                    },
                    "needsVerification": needs_verification,
                    "stopped": !completed && task["pauseReason"].as_str() == Some("manual"),
                }))
            })
        })
        .await
    }
}
