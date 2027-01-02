//! Long-task plumbing shared by every service (`module-boundaries.md` §4.4):
//! `start(...)` returns immediately, the loop runs in a `tokio` task, state is
//! readable through `snapshot()`, and `pause` / `resume` / `cancel` are
//! cooperative through [`CancelToken`].

use mylike_core::AppError;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

/// Task names, aligned with the TS task table.
pub const TASK_NAMES: &[&str] = &[
    "collection",
    "unlike",
    "favorites",
    "coverRefresh",
    "durationRefresh",
    "authorIdRefresh",
    "unavailableRefresh",
    "tailCheck",
    "aiClassification",
    "favoriteSync",
    "drawerImport",
    "updateDownload",
    "senseVoiceDownload",
    "folioDownload",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskStatus {
    Idle,
    Running,
    Paused,
    Stopped,
    Completed,
    Failed,
}

impl TaskStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            TaskStatus::Idle => "idle",
            TaskStatus::Running => "running",
            TaskStatus::Paused => "paused",
            TaskStatus::Stopped => "stopped",
            TaskStatus::Completed => "completed",
            TaskStatus::Failed => "failed",
        }
    }
}

/// Cooperative cancellation + pause token shared by a task and its loop.
#[derive(Clone, Default)]
pub struct CancelToken {
    cancelled: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn pause(&self) {
        self.paused.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
        self.notify.notify_waiters();
    }
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::SeqCst)
    }
    /// `CANCELLED` once the task was stopped; loops call this between steps.
    pub fn check(&self) -> Result<(), AppError> {
        if self.is_cancelled() {
            return Err(AppError::new("CANCELLED", "任务已停止。"));
        }
        Ok(())
    }
    /// Sleeps for `ms`, returning early when the task is cancelled.
    pub async fn wait(&self, ms: i64) {
        if self.is_cancelled() || ms <= 0 {
            return;
        }
        let sleep = tokio::time::sleep(std::time::Duration::from_millis(ms as u64));
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => return,
                _ = self.notify.notified() => {
                    if self.is_cancelled() { return; }
                }
            }
        }
    }
    /// Waits while paused; returns `Err(CANCELLED)` when cancelled meanwhile.
    pub async fn wait_while_paused(&self) -> Result<(), AppError> {
        loop {
            self.check()?;
            if !self.is_paused() {
                return Ok(());
            }
            // Register the waiter before re-checking the flag: `resume()` uses
            // `notify_waiters()`, which only wakes already-registered waiters.
            // Checking first and calling `notified().await` afterwards can lose
            // the resume in between and leave the task parked forever.
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            self.check()?;
            if !self.is_paused() {
                return Ok(());
            }
            notified.await;
        }
    }
}

/// Handle returned by `start(...)`; carries the task id and its token.
#[derive(Clone)]
pub struct TaskHandle {
    pub id: String,
    pub name: String,
    pub account_id: String,
    pub token: CancelToken,
}

struct TaskEntry {
    id: String,
    name: String,
    account_id: String,
    status: TaskStatus,
    token: CancelToken,
    snapshot: Map<String, Value>,
}

/// Registry of running/finished tasks; S5 reads it for `snapshot()`.
#[derive(Default)]
pub struct TaskRegistry {
    tasks: Mutex<BTreeMap<String, TaskEntry>>,
}

impl TaskRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a task as running and returns its handle.
    pub fn start(&self, name: &str, account_id: &str, id: String) -> TaskHandle {
        let token = CancelToken::new();
        let entry = TaskEntry {
            id: id.clone(),
            name: name.to_string(),
            account_id: account_id.to_string(),
            status: TaskStatus::Running,
            token: token.clone(),
            snapshot: Map::new(),
        };
        self.tasks.lock().unwrap().insert(id.clone(), entry);
        TaskHandle {
            id,
            name: name.to_string(),
            account_id: account_id.to_string(),
            token,
        }
    }

    pub fn set_status(&self, id: &str, status: TaskStatus) {
        if let Some(entry) = self.tasks.lock().unwrap().get_mut(id) {
            entry.status = status;
        }
    }

    /// Merges fields into the task snapshot (`null` values are kept).
    pub fn patch(&self, id: &str, patch: Value) {
        if let Some(entry) = self.tasks.lock().unwrap().get_mut(id) {
            if let Value::Object(map) = patch {
                for (key, value) in map {
                    entry.snapshot.insert(key, value);
                }
            }
        }
    }

    pub fn snapshot_of(&self, id: &str) -> Option<Value> {
        let tasks = self.tasks.lock().unwrap();
        tasks.get(id).map(|entry| {
            let mut out = entry.snapshot.clone();
            out.insert("id".into(), json!(entry.id));
            out.insert("name".into(), json!(entry.name));
            out.insert("accountId".into(), json!(entry.account_id));
            out.insert("status".into(), json!(entry.status.as_str()));
            Value::Object(out)
        })
    }

    /// Latest snapshot for a task name (the most recently started one).
    pub fn snapshot(&self, name: &str) -> Option<Value> {
        let tasks = self.tasks.lock().unwrap();
        tasks
            .values()
            .filter(|entry| entry.name == name)
            .next_back()
            .and_then(|entry| {
                let mut out = entry.snapshot.clone();
                out.insert("id".into(), json!(entry.id));
                out.insert("name".into(), json!(entry.name));
                out.insert("accountId".into(), json!(entry.account_id));
                out.insert("status".into(), json!(entry.status.as_str()));
                Some(Value::Object(out))
            })
    }

    pub fn is_running(&self, name: &str) -> bool {
        self.tasks
            .lock()
            .unwrap()
            .values()
            .any(|entry| entry.name == name && entry.status == TaskStatus::Running)
    }

    pub fn token_of(&self, id: &str) -> Option<CancelToken> {
        self.tasks.lock().unwrap().get(id).map(|e| e.token.clone())
    }

    pub fn pause(&self, id: &str) -> Result<(), AppError> {
        let tasks = self.tasks.lock().unwrap();
        let entry = tasks
            .get(id)
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在。"))?;
        entry.token.pause();
        Ok(())
    }

    pub fn resume(&self, id: &str) -> Result<(), AppError> {
        let tasks = self.tasks.lock().unwrap();
        let entry = tasks
            .get(id)
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在。"))?;
        entry.token.resume();
        Ok(())
    }

    pub fn cancel(&self, id: &str) -> Result<(), AppError> {
        let tasks = self.tasks.lock().unwrap();
        let entry = tasks
            .get(id)
            .ok_or_else(|| AppError::new("TASK_CHANGED", "任务不存在。"))?;
        entry.token.cancel();
        Ok(())
    }

    /// Removes finished tasks so a new run can reuse the name.
    pub fn forget(&self, id: &str) {
        self.tasks.lock().unwrap().remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_tracks_status_and_snapshot() {
        let registry = TaskRegistry::new();
        let handle = registry.start("collection", "acc", "t1".into());
        assert!(registry.is_running("collection"));
        registry.patch(&handle.id, json!({ "pages": 3, "cursor": "12" }));
        let snapshot = registry.snapshot("collection").unwrap();
        assert_eq!(snapshot["pages"], 3);
        assert_eq!(snapshot["status"], "running");
        registry.set_status(&handle.id, TaskStatus::Completed);
        assert!(!registry.is_running("collection"));
        assert_eq!(registry.snapshot_of("t1").unwrap()["status"], "completed");
        assert!(registry.snapshot_of("missing").is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn cancel_token_interrupts_wait_and_reports_cancelled() {
        let token = CancelToken::new();
        token.cancel();
        assert!(token.check().is_err());
        // An already-cancelled token returns immediately instead of sleeping.
        token.wait(60_000).await;
    }

    #[tokio::test(start_paused = true)]
    async fn pause_blocks_until_resumed() {
        let token = CancelToken::new();
        token.pause();
        let waiter = {
            let token = token.clone();
            tokio::spawn(async move { token.wait_while_paused().await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        assert!(!waiter.is_finished());
        token.resume();
        waiter.await.unwrap().unwrap();
    }
}
