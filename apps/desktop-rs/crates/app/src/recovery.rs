//! `application-recovery`: the pure part of `Application`'s maintenance tasks —
//! checkpoint → `snapshot()` progress, pause classification, failure-reason
//! bookkeeping and result shapes.
//!
//! Everything here is a pure function over JSON so it can be driven by fakes
//! (`tests/recovery_spec.rs`); the request loops live in `handlers_maintenance`.

use mylike_core::AppError;
use serde_json::{json, Map, Value};

/// Errors that pause a metadata task instead of failing one work
/// (`application.ts` cover / duration / authorId / unavailable / tail loops).
pub const PAUSE_CODES: &[&str] = &[
    "RATE_LIMITED",
    "UPSTREAM_RISK_CONTROL",
    "AUTH_REQUIRED",
    "VERIFICATION_REQUIRED",
    "NETWORK_ERROR",
    "TIMEOUT",
    "BROWSER_NOT_READY",
    "BROWSER_CRASHED",
    "PAGE_CHANGED",
];

/// The subset of [`PAUSE_CODES`] that needs the user to finish a login /
/// verification in the Douyin window.
pub const VERIFICATION_CODES: &[&str] = &["AUTH_REQUIRED", "VERIFICATION_REQUIRED"];

/// Codes that must abort the whole task instead of counting as one failure.
pub const ABORT_CODES: &[&str] = &["CANCELLED", "CLOSING"];

/// `pauseReason` for a platform refusal, or `None` when the error only fails
/// the current work.
pub fn pause_reason(code: &str) -> Option<&'static str> {
    if !PAUSE_CODES.contains(&code) {
        return None;
    }
    Some(if VERIFICATION_CODES.contains(&code) {
        "verification"
    } else {
        "limited"
    })
}

/// `maintenanceFailureReason(error)`.
pub fn failure_reason(error: &AppError) -> String {
    format!("{}：{}", error.code, error.message)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailureReason {
    pub reason: String,
    pub count: i64,
}

/// `recordMaintenanceFailure` — one bucket per reason, insertion ordered.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct FailureReasons {
    entries: Vec<FailureReason>,
}

impl FailureReasons {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn record(&mut self, reason: impl Into<String>) {
        let reason = reason.into();
        match self.entries.iter_mut().find(|entry| entry.reason == reason) {
            Some(entry) => entry.count += 1,
            None => self.entries.push(FailureReason { reason, count: 1 }),
        }
    }
    /// `maintenanceFailureReasons(reasons)`.
    pub fn to_value(&self) -> Value {
        Value::Array(
            self.entries
                .iter()
                .map(|entry| json!({ "reason": entry.reason, "count": entry.count }))
                .collect(),
        )
    }
    /// `maintenanceFailureSummary(reasons)`.
    pub fn summary(&self) -> String {
        if self.entries.is_empty() {
            return "无".to_string();
        }
        self.entries
            .iter()
            .map(|entry| format!("{} {} 条", entry.reason, entry.count))
            .collect::<Vec<_>>()
            .join("；")
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// `formatWorkIdList(ids, limit = 100)`.
pub fn format_work_id_list(ids: &[String], limit: usize) -> String {
    if ids.len() <= limit {
        return ids.join("、");
    }
    format!("{}……等共 {} 条", ids[..limit].join("、"), ids.len())
}

/// Which of the five metadata tasks a progress row belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaintenanceKind {
    Cover,
    Duration,
    AuthorId,
    Unavailable,
    TailCheck,
}

impl MaintenanceKind {
    pub fn task_name(self) -> &'static str {
        match self {
            MaintenanceKind::Cover => "coverRefresh",
            MaintenanceKind::Duration => "durationRefresh",
            MaintenanceKind::AuthorId => "authorIdRefresh",
            MaintenanceKind::Unavailable => "unavailableRefresh",
            MaintenanceKind::TailCheck => "tailCheck",
        }
    }
    pub fn checkpoint_method(self) -> &'static str {
        match self {
            MaintenanceKind::Cover => "coverRefreshCheckpoint",
            MaintenanceKind::Duration => "durationRefreshCheckpoint",
            MaintenanceKind::AuthorId => "authorIdRefreshCheckpoint",
            MaintenanceKind::Unavailable => "unavailableRefreshCheckpoint",
            MaintenanceKind::TailCheck => "tailCheckCheckpoint",
        }
    }
    pub fn save_method(self) -> &'static str {
        match self {
            MaintenanceKind::Cover => "saveCoverRefreshCheckpoint",
            MaintenanceKind::Duration => "saveDurationRefreshCheckpoint",
            MaintenanceKind::AuthorId => "saveAuthorIdRefreshCheckpoint",
            MaintenanceKind::Unavailable => "saveUnavailableRefreshCheckpoint",
            MaintenanceKind::TailCheck => "saveTailCheckCheckpoint",
        }
    }
    pub fn delete_method(self) -> &'static str {
        match self {
            MaintenanceKind::Cover => "deleteCoverRefreshCheckpoint",
            MaintenanceKind::Duration => "deleteDurationRefreshCheckpoint",
            MaintenanceKind::AuthorId => "deleteAuthorIdRefreshCheckpoint",
            MaintenanceKind::Unavailable => "deleteUnavailableRefreshCheckpoint",
            MaintenanceKind::TailCheck => "deleteTailCheckCheckpoint",
        }
    }
    pub fn log_file(self) -> &'static str {
        match self {
            MaintenanceKind::Cover => "cover-refresh.log",
            MaintenanceKind::Duration => "duration-refresh.log",
            MaintenanceKind::AuthorId => "author-id-refresh.log",
            MaintenanceKind::Unavailable => "unavailable-refresh.log",
            MaintenanceKind::TailCheck => "like-order.log",
        }
    }
}

fn number(value: &Value, key: &str) -> i64 {
    value.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn work_ids(checkpoint: &Value) -> Vec<String> {
    checkpoint
        .get("workIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// `coverRefreshSnapshot` — the in-memory task wins over the stored
/// checkpoint, and a live run reports its own `pauseReason`.
pub fn cover_refresh_progress(
    account_id: Option<&str>,
    live_task: Option<&Value>,
    live_task_account: Option<&str>,
    running: bool,
    running_account: Option<&str>,
    checkpoint: &Value,
) -> Value {
    let Some(account_id) = account_id else {
        return Value::Null;
    };
    let task = match live_task {
        Some(task) if live_task_account == Some(account_id) => task,
        _ => {
            if checkpoint.is_null() {
                return Value::Null;
            }
            checkpoint
        }
    };
    if task.is_null() {
        return Value::Null;
    }
    let total = match task.get("works").and_then(Value::as_array) {
        Some(works) => works.len() as i64,
        None => work_ids(task).len() as i64,
    };
    let running = running && running_account == Some(account_id);
    let pause_reason = task.get("pauseReason").cloned().unwrap_or(Value::Null);
    json!({
        "accountId": account_id,
        "current": number(task, "nextIndex"),
        "total": total,
        "updated": number(task, "updated"),
        "failed": number(task, "failed"),
        "status": if running { "running" } else { "paused" },
        "pauseReason": if running {
            pause_reason
        } else if pause_reason.is_null() {
            json!("interrupted")
        } else {
            pause_reason
        },
    })
}

/// `durationRefreshSnapshot` / `authorIdRefreshSnapshot` /
/// `unavailableRefreshSnapshot` / `tailCheckSnapshot` — a live progress row for
/// this account wins, otherwise the stored checkpoint is reported as paused.
pub fn checkpoint_progress(
    kind: MaintenanceKind,
    account_id: Option<&str>,
    live: Option<&Value>,
    checkpoint: &Value,
) -> Value {
    let Some(account_id) = account_id else {
        return Value::Null;
    };
    if let Some(progress) = live {
        if progress.get("accountId").and_then(Value::as_str) == Some(account_id) {
            return progress.clone();
        }
    }
    if checkpoint.is_null() {
        return Value::Null;
    }
    let mut out = Map::new();
    out.insert("accountId".into(), json!(account_id));
    out.insert("current".into(), json!(number(checkpoint, "nextIndex")));
    out.insert("total".into(), json!(work_ids(checkpoint).len() as i64));
    match kind {
        MaintenanceKind::TailCheck => {
            out.insert(
                "unavailable".into(),
                json!(number(checkpoint, "unavailable")),
            );
        }
        MaintenanceKind::Unavailable => {
            out.insert("updated".into(), json!(number(checkpoint, "updated")));
            out.insert(
                "stillUnavailable".into(),
                json!(number(checkpoint, "stillUnavailable")),
            );
        }
        _ => {
            out.insert("updated".into(), json!(number(checkpoint, "updated")));
        }
    }
    out.insert("failed".into(), json!(number(checkpoint, "failed")));
    out.insert("status".into(), json!("paused"));
    let pause_reason = checkpoint
        .get("pauseReason")
        .cloned()
        .unwrap_or(Value::Null);
    out.insert(
        "pauseReason".into(),
        if pause_reason.is_null() {
            json!("interrupted")
        } else {
            pause_reason
        },
    );
    out.insert("stopping".into(), json!(false));
    Value::Object(out)
}

/// Running / stop-requested state of one metadata task.
#[derive(Debug, Default, Clone)]
pub struct MaintenanceTask {
    pub running: bool,
    pub stop_requested: bool,
    pub account_id: Option<String>,
    pub progress: Option<Value>,
}

impl MaintenanceTask {
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks a run as started for `account_id` (TS sets `running = true` and
    /// clears the stop flag before the loop).
    pub fn begin(&mut self, account_id: &str, progress: Value) {
        self.running = true;
        self.stop_requested = false;
        self.account_id = Some(account_id.to_string());
        self.progress = Some(progress);
    }

    /// `stopX(accountId)` — only a run of the same account is stopped.
    pub fn request_stop(&mut self, account_id: &str) -> bool {
        if !self.running || self.account_id.as_deref() != Some(account_id) {
            return false;
        }
        self.stop_requested = true;
        if let Some(Value::Object(progress)) = &mut self.progress {
            progress.insert("stopping".into(), json!(true));
        }
        true
    }

    pub fn finish(&mut self) {
        self.running = false;
        self.stop_requested = false;
        self.account_id = None;
        self.progress = None;
    }
}

/// Result row of the five metadata tasks.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct MaintenanceResult {
    pub total: i64,
    pub updated: i64,
    pub still_unavailable: i64,
    pub unavailable: i64,
    pub failed: i64,
    pub failure_reasons: FailureReasons,
    pub deferred: i64,
    pub needs_verification: bool,
    pub stopped: bool,
}

impl MaintenanceResult {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn to_value(&self, kind: MaintenanceKind) -> Value {
        let mut out = Map::new();
        out.insert("total".into(), json!(self.total));
        match kind {
            MaintenanceKind::TailCheck => {
                out.insert("unavailable".into(), json!(self.unavailable));
            }
            MaintenanceKind::Unavailable => {
                out.insert("updated".into(), json!(self.updated));
                out.insert("stillUnavailable".into(), json!(self.still_unavailable));
            }
            _ => {
                out.insert("updated".into(), json!(self.updated));
            }
        }
        out.insert("failed".into(), json!(self.failed));
        out.insert("failureReasons".into(), self.failure_reasons.to_value());
        out.insert("deferred".into(), json!(self.deferred));
        out.insert("needsVerification".into(), json!(self.needs_verification));
        out.insert("stopped".into(), json!(self.stopped));
        Value::Object(out)
    }
}

/// `deferred = completed ? 0 : deferred || workIds.length - nextIndex`.
pub fn deferred_count(completed: bool, deferred: i64, total: i64, next_index: i64) -> i64 {
    if completed {
        return 0;
    }
    if deferred > 0 {
        deferred
    } else {
        (total - next_index).max(0)
    }
}

/// Work ids still queued after a pause (`task.workIds.slice(task.nextIndex)`).
pub fn deferred_work_ids(checkpoint: &Value) -> Vec<String> {
    let ids = work_ids(checkpoint);
    let next = number(checkpoint, "nextIndex").max(0) as usize;
    ids.into_iter().skip(next).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkpoint(work_ids: &[&str], next_index: i64, pause_reason: Value) -> Value {
        json!({
            "accountId": "a",
            "workIds": work_ids,
            "nextIndex": next_index,
            "updated": 3,
            "failed": 1,
            "stillUnavailable": 2,
            "unavailable": 4,
            "lastRequestAt": 0,
            "pauseReason": pause_reason,
        })
    }

    #[test]
    fn pause_classification_matches_the_task_loops() {
        assert_eq!(pause_reason("RATE_LIMITED"), Some("limited"));
        assert_eq!(pause_reason("UPSTREAM_RISK_CONTROL"), Some("limited"));
        assert_eq!(pause_reason("AUTH_REQUIRED"), Some("verification"));
        assert_eq!(pause_reason("VERIFICATION_REQUIRED"), Some("verification"));
        assert_eq!(pause_reason("INVALID_RESPONSE"), None);
        assert_eq!(pause_reason("CANCELLED"), None);
    }

    #[test]
    fn failure_reasons_are_bucketed_in_insertion_order() {
        let mut reasons = FailureReasons::new();
        assert_eq!(reasons.summary(), "无");
        reasons.record("INVALID_RESPONSE：解析失败");
        reasons.record("详情未提供有效视频时长");
        reasons.record("INVALID_RESPONSE：解析失败");
        assert_eq!(
            reasons.to_value(),
            json!([
                { "reason": "INVALID_RESPONSE：解析失败", "count": 2 },
                { "reason": "详情未提供有效视频时长", "count": 1 }
            ])
        );
        assert_eq!(
            reasons.summary(),
            "INVALID_RESPONSE：解析失败 2 条；详情未提供有效视频时长 1 条"
        );
        assert_eq!(
            failure_reason(&AppError::new("WRITE_UNCONFIRMED", "未确认")),
            "WRITE_UNCONFIRMED：未确认"
        );
    }

    #[test]
    fn work_id_lists_are_truncated_like_the_log_lines() {
        let ids: Vec<String> = (0..3).map(|index| index.to_string()).collect();
        assert_eq!(format_work_id_list(&ids, 100), "0、1、2");
        let many: Vec<String> = (0..101).map(|index| index.to_string()).collect();
        let formatted = format_work_id_list(&many, 100);
        assert!(formatted.ends_with("……等共 101 条"));
        assert!(formatted.starts_with("0、1、2、"));
    }

    #[test]
    fn cover_progress_prefers_the_live_task_and_reports_running_state() {
        let stored = checkpoint(&["1", "2"], 1, Value::Null);
        let live = json!({
            "accountId": "a",
            "works": [{ "id": "1" }, { "id": "2" }, { "id": "3" }],
            "nextIndex": 2,
            "updated": 5,
            "failed": 0,
            "pauseReason": null
        });
        // No account → null, exactly like `if (!accountId) return null`.
        assert_eq!(
            cover_refresh_progress(None, None, None, false, None, &stored),
            Value::Null
        );
        // Live task of another account falls back to the checkpoint.
        let from_checkpoint =
            cover_refresh_progress(Some("a"), Some(&live), Some("b"), false, None, &stored);
        assert_eq!(from_checkpoint["total"], 2);
        assert_eq!(from_checkpoint["status"], "paused");
        assert_eq!(from_checkpoint["pauseReason"], "interrupted");
        // Live task of this account wins and uses its `works` length.
        let running =
            cover_refresh_progress(Some("a"), Some(&live), Some("a"), true, Some("a"), &stored);
        assert_eq!(running["total"], 3);
        assert_eq!(running["current"], 2);
        assert_eq!(running["status"], "running");
        assert_eq!(running["pauseReason"], Value::Null);
        // A run of another account still reports paused for this one.
        let other_run =
            cover_refresh_progress(Some("a"), Some(&live), Some("a"), true, Some("b"), &stored);
        assert_eq!(other_run["status"], "paused");
        // No live task and no checkpoint → null.
        assert_eq!(
            cover_refresh_progress(Some("a"), None, None, false, None, &Value::Null),
            Value::Null
        );
    }

    #[test]
    fn checkpoint_progress_shapes_match_each_task() {
        let stored = checkpoint(&["1", "2", "3"], 1, json!("limited"));
        let duration = checkpoint_progress(MaintenanceKind::Duration, Some("a"), None, &stored);
        assert_eq!(duration["current"], 1);
        assert_eq!(duration["total"], 3);
        assert_eq!(duration["updated"], 3);
        assert_eq!(duration["failed"], 1);
        assert_eq!(duration["status"], "paused");
        assert_eq!(duration["pauseReason"], "limited");
        assert_eq!(duration["stopping"], false);
        assert!(duration.get("stillUnavailable").is_none());

        let unavailable =
            checkpoint_progress(MaintenanceKind::Unavailable, Some("a"), None, &stored);
        assert_eq!(unavailable["stillUnavailable"], 2);

        let tail = checkpoint_progress(MaintenanceKind::TailCheck, Some("a"), None, &stored);
        assert_eq!(tail["unavailable"], 4);
        assert!(tail.get("updated").is_none());

        // A live row for this account wins verbatim.
        let live = json!({ "accountId": "a", "status": "running", "stopping": true });
        assert_eq!(
            checkpoint_progress(MaintenanceKind::Duration, Some("a"), Some(&live), &stored),
            live
        );
        // A live row of another account is ignored.
        let other = json!({ "accountId": "b", "status": "running" });
        assert_eq!(
            checkpoint_progress(MaintenanceKind::Duration, Some("a"), Some(&other), &stored)
                ["status"],
            "paused"
        );
        assert_eq!(
            checkpoint_progress(MaintenanceKind::Duration, None, None, &stored),
            Value::Null
        );
        assert_eq!(
            checkpoint_progress(MaintenanceKind::Duration, Some("a"), None, &Value::Null),
            Value::Null
        );
    }

    #[test]
    fn task_flags_follow_the_stop_semantics() {
        let mut task = MaintenanceTask::new();
        assert!(!task.request_stop("a"));
        task.begin("a", json!({ "accountId": "a", "stopping": false }));
        assert!(task.running);
        assert!(!task.request_stop("b"));
        assert!(task.request_stop("a"));
        assert!(task.stop_requested);
        assert_eq!(task.progress.as_ref().unwrap()["stopping"], true);
        task.finish();
        assert!(!task.running);
        assert!(task.progress.is_none());
    }

    #[test]
    fn result_shapes_and_deferred_counts() {
        let mut result = MaintenanceResult::empty();
        result.total = 5;
        result.updated = 2;
        result.failed = 1;
        result.deferred = deferred_count(false, 0, 5, 3);
        assert_eq!(result.deferred, 2);
        assert_eq!(deferred_count(true, 4, 5, 3), 0);
        assert_eq!(deferred_count(false, 4, 5, 3), 4);

        let value = result.to_value(MaintenanceKind::Duration);
        assert_eq!(value["total"], 5);
        assert_eq!(value["updated"], 2);
        assert_eq!(value["failed"], 1);
        assert_eq!(value["failureReasons"], json!([]));
        assert_eq!(value["deferred"], 2);
        assert_eq!(value["needsVerification"], false);
        assert_eq!(value["stopped"], false);

        let tail = MaintenanceResult {
            unavailable: 3,
            ..MaintenanceResult::empty()
        }
        .to_value(MaintenanceKind::TailCheck);
        assert_eq!(tail["unavailable"], 3);
        assert!(tail.get("updated").is_none());
    }

    #[test]
    fn deferred_work_ids_skip_the_finished_prefix() {
        let stored = checkpoint(&["1", "2", "3"], 1, Value::Null);
        assert_eq!(
            deferred_work_ids(&stored),
            vec!["2".to_string(), "3".to_string()]
        );
    }

    #[test]
    fn storage_method_names_follow_the_checkpoint_tables() {
        assert_eq!(
            MaintenanceKind::Cover.checkpoint_method(),
            "coverRefreshCheckpoint"
        );
        assert_eq!(
            MaintenanceKind::Duration.save_method(),
            "saveDurationRefreshCheckpoint"
        );
        assert_eq!(
            MaintenanceKind::Unavailable.delete_method(),
            "deleteUnavailableRefreshCheckpoint"
        );
        assert_eq!(MaintenanceKind::TailCheck.log_file(), "like-order.log");
        assert_eq!(MaintenanceKind::AuthorId.task_name(), "authorIdRefresh");
    }
}
