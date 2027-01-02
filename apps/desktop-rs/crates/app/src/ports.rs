//! Narrow ports the application layer needs from the shell / engine.
//!
//! `mylike-app` must stay Tauri-free and unit-testable, so everything the
//! command layer touches outside `mylike-services` goes through a trait here.
//! `src-tauri` (S5b) supplies the real implementations; the tests use fakes.

use mylike_core::AppError;
use mylike_douyin::authentication::{AuthBoxFuture, AuthHost};
use mylike_douyin::engine::{AttentionFn, AvailabilityFn, ObserverFn};
use mylike_douyin::page_state::{AccessTarget, InteractionKind, PageState};
use mylike_douyin::recovery::RecoveryState;
use mylike_douyin::{DouyinEngine, EngineSnapshot, EngineStatus, Operation, RequestOptions};
use mylike_services::accounts::AccountEngine;
use mylike_services::traits::{CloudClient, Lane, LaneGuard};
use mylike_services::BoxFuture;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

/// Everything `Application` needs from `DouyinEngine` beyond the service-layer
/// [`CloudClient`].
pub trait EnginePort: Send + Sync {
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError>;
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>>;
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState>;
    fn recovery_target(&self, account_id: &str) -> Option<AccessTarget>;
    fn snapshot(&self) -> EngineSnapshot;
    fn page_state<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, PageState>;
    fn show<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
    fn hide(&self, account_id: &str);
    fn allow_attention(&self);
    fn dismiss_attention(&self, account_id: &str);
    fn require_attention(&self, account_id: &str, kind: InteractionKind, target: AccessTarget);
    fn set_interaction(&self, kind: Option<InteractionKind>);
    fn cancel_recovery(&self, account_id: &str);
    fn cancel(&self);
    fn release(&self);
    fn visible(&self) -> bool;
    fn clear_caches<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
    fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
    fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
    fn open_author_profile<'a>(
        &'a self,
        account_id: &'a str,
        author_id: Option<&'a str>,
        author_url: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AppError>>;
    fn set_observer(&self, observer: Option<ObserverFn>);
    fn set_attention_handler(&self, handler: Option<AttentionFn>);
    fn set_availability_handler(&self, handler: Option<AvailabilityFn>);
}

/// Adapter for the real engine.
pub struct DouyinEnginePort {
    engine: Arc<DouyinEngine>,
}

impl DouyinEnginePort {
    pub fn new(engine: Arc<DouyinEngine>) -> Self {
        Self { engine }
    }
    pub fn engine(&self) -> &Arc<DouyinEngine> {
        &self.engine
    }
}

impl EnginePort for DouyinEnginePort {
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError> {
        DouyinEngine::assert_available(&self.engine, account_id, operation)
    }
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        DouyinEngine::request(&self.engine, account_id, operation, parameters, options)
    }
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        DouyinEngine::recovery(&self.engine, account_id)
    }
    fn recovery_target(&self, account_id: &str) -> Option<AccessTarget> {
        DouyinEngine::recovery_target(&self.engine, account_id)
    }
    fn snapshot(&self) -> EngineSnapshot {
        DouyinEngine::snapshot(&self.engine)
    }
    fn page_state<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, PageState> {
        let engine = self.engine.clone();
        let account = account_id.to_string();
        Box::pin(async move { DouyinEngine::page_state(&engine, &account).await })
    }
    fn show<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        let engine = self.engine.clone();
        let account = account_id.to_string();
        Box::pin(async move { DouyinEngine::show(&engine, &account).await })
    }
    fn hide(&self, account_id: &str) {
        DouyinEngine::hide(&self.engine, account_id);
    }
    fn allow_attention(&self) {
        DouyinEngine::allow_attention(&self.engine);
    }
    fn dismiss_attention(&self, account_id: &str) {
        DouyinEngine::dismiss_attention(&self.engine, account_id);
    }
    fn require_attention(&self, account_id: &str, kind: InteractionKind, target: AccessTarget) {
        DouyinEngine::require_attention(&self.engine, account_id, kind, target);
    }
    fn set_interaction(&self, kind: Option<InteractionKind>) {
        DouyinEngine::set_interaction(&self.engine, kind);
    }
    fn cancel_recovery(&self, account_id: &str) {
        DouyinEngine::cancel_recovery(&self.engine, account_id);
    }
    fn cancel(&self) {
        DouyinEngine::release(&self.engine);
    }
    fn release(&self) {
        DouyinEngine::release(&self.engine);
    }
    fn visible(&self) -> bool {
        DouyinEngine::snapshot(&self.engine).status == EngineStatus::Visible
    }
    fn clear_caches<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        let engine = self.engine.clone();
        let account = account_id.to_string();
        Box::pin(async move { DouyinEngine::clear_caches(&engine, &account).await })
    }
    fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        let engine = self.engine.clone();
        let account = account_id.to_string();
        Box::pin(async move { DouyinEngine::logout(&engine, &account).await })
    }
    fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        let engine = self.engine.clone();
        let account = account_id.to_string();
        Box::pin(async move { DouyinEngine::purge_account(&engine, &account).await })
    }
    fn open_author_profile<'a>(
        &'a self,
        account_id: &'a str,
        author_id: Option<&'a str>,
        author_url: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AppError>> {
        DouyinEngine::open_author_profile(&self.engine, account_id, author_id, author_url)
    }
    fn set_observer(&self, observer: Option<ObserverFn>) {
        DouyinEngine::set_observer(&self.engine, observer);
    }
    fn set_attention_handler(&self, handler: Option<AttentionFn>) {
        DouyinEngine::set_attention_handler(&self.engine, handler);
    }
    fn set_availability_handler(&self, handler: Option<AvailabilityFn>) {
        DouyinEngine::set_availability_handler(&self.engine, handler);
    }
}

/// [`CloudClient`] view of an [`EnginePort`], so every service can be built
/// from the same engine handle the command layer uses.
pub struct EngineCloud {
    engine: Arc<dyn EnginePort>,
}

impl EngineCloud {
    pub fn new(engine: Arc<dyn EnginePort>) -> Self {
        Self { engine }
    }
}

impl CloudClient for EngineCloud {
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError> {
        self.engine.assert_available(account_id, operation)
    }
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        self.engine
            .request(account_id, operation, parameters, options)
    }
    fn cancel(&self) {
        self.engine.cancel();
    }
    fn release(&self) {
        self.engine.release();
    }
    fn visible(&self) -> bool {
        self.engine.visible()
    }
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        self.engine.recovery(account_id)
    }
}

/// [`AccountEngine`] view of an [`EnginePort`] for `AccountService`.
pub struct EngineAccounts {
    engine: Arc<dyn EnginePort>,
}

impl EngineAccounts {
    pub fn new(engine: Arc<dyn EnginePort>) -> Self {
        Self { engine }
    }
}

impl AccountEngine for EngineAccounts {
    fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        self.engine.logout(account_id)
    }
    fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        self.engine.purge_account(account_id)
    }
}

/// [`AuthHost`] view of an [`EnginePort`] for `Authentication`.
pub struct EngineAuthHost {
    engine: Arc<dyn EnginePort>,
}

impl EngineAuthHost {
    pub fn new(engine: Arc<dyn EnginePort>) -> Self {
        Self { engine }
    }
}

impl AuthHost for EngineAuthHost {
    fn show<'a>(&'a self, account_id: &'a str) -> AuthBoxFuture<'a, Result<(), AppError>> {
        self.engine.show(account_id)
    }
    fn hide(&self, account_id: &str) {
        self.engine.hide(account_id);
    }
    fn set_interaction(&self, kind: Option<InteractionKind>) {
        self.engine.set_interaction(kind);
    }
    fn page_state<'a>(&'a self, account_id: &'a str) -> AuthBoxFuture<'a, PageState> {
        self.engine.page_state(account_id)
    }
    fn cancel_recovery(&self, account_id: &str) {
        self.engine.cancel_recovery(account_id);
    }
}

// ---------------------------------------------------------------------------
// Cover cache
// ---------------------------------------------------------------------------

/// `Application`'s `cacheCover` / `cachedCover` constructor arguments.
pub trait CoverCache: Send + Sync {
    /// Downloads and stores one cover; errors are per-work failures.
    fn cache<'a>(
        &'a self,
        remote: &'a str,
        account_id: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AppError>>;
    /// Whether a local cache file already exists for this address.
    fn cached<'a>(&'a self, remote: &'a str) -> BoxFuture<'a, Result<bool, AppError>>;
}

// ---------------------------------------------------------------------------
// Request lane
// ---------------------------------------------------------------------------

/// `RequestLane` (`src/main/request-lane.ts`) reduced to what `Application`
/// needs on top of the service-layer [`Lane`]: `pending` and `idle`.
pub trait AppLane: Lane {
    fn pending(&self) -> bool;
    fn idle<'a>(&'a self) -> BoxFuture<'a, ()>;
}

/// Per-account serial lane that also reports `pending` / `idle`, mirroring
/// `RequestLane`'s "one platform request at a time" contract.
#[derive(Default)]
pub struct SerialAppLane {
    slots: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    active: Arc<AtomicUsize>,
    notify: Arc<tokio::sync::Notify>,
}

impl SerialAppLane {
    pub fn new() -> Self {
        Self::default()
    }

    fn slot(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut slots = self.slots.lock().unwrap_or_else(|p| p.into_inner());
        slots
            .entry(account_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }
}

impl Lane for SerialAppLane {
    fn enter<'a>(
        &'a self,
        account_id: &'a str,
        _background: bool,
    ) -> BoxFuture<'a, Result<LaneGuard, AppError>> {
        let slot = self.slot(account_id);
        let active = self.active.clone();
        let notify = self.notify.clone();
        Box::pin(async move {
            active.fetch_add(1, Ordering::SeqCst);
            let guard = slot.lock_owned().await;
            Ok(LaneGuard::new(move || {
                drop(guard);
                active.fetch_sub(1, Ordering::SeqCst);
                notify.notify_waiters();
            }))
        })
    }
}

impl AppLane for SerialAppLane {
    fn pending(&self) -> bool {
        self.active.load(Ordering::SeqCst) > 0
    }

    fn idle<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            loop {
                let notified = self.notify.notified();
                if self.active.load(Ordering::SeqCst) == 0 {
                    return;
                }
                notified.await;
            }
        })
    }
}

/// Never serializes and never reports pending work (unit tests that do not
/// exercise the lane).
#[derive(Debug, Default, Clone, Copy)]
pub struct DirectAppLane;

impl Lane for DirectAppLane {
    fn enter<'a>(
        &'a self,
        _account_id: &'a str,
        _background: bool,
    ) -> BoxFuture<'a, Result<LaneGuard, AppError>> {
        Box::pin(async { Ok(LaneGuard::noop()) })
    }
}

impl AppLane for DirectAppLane {
    fn pending(&self) -> bool {
        false
    }
    fn idle<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }
}

/// Local video cover production owned by the shell (thumbnail queue for
/// local works). `mylike-app` only reports rescans; the shell decides how
/// covers are produced and cached.
pub trait LocalCoverService: Send + Sync {
    /// Forgets remembered failures after a rescan so covers are tried again.
    fn retry(&self);
    /// Queues a cover for a work whose first video file changed.
    fn prefetch(&self, work_id: &str, source_path: &str);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn serial_lane_reports_pending_until_the_guard_drops() {
        let lane = Arc::new(SerialAppLane::new());
        assert!(!lane.pending());
        let guard = lane.enter("a", false).await.unwrap();
        assert!(lane.pending());
        // A second account is a different slot but still counts as pending.
        let other = lane.enter("b", false).await.unwrap();
        assert!(lane.pending());
        drop(other);
        drop(guard);
        assert!(!lane.pending());
        lane.idle().await;
    }

    #[tokio::test]
    async fn serial_lane_serializes_one_account() {
        let lane = Arc::new(SerialAppLane::new());
        let first = lane.enter("a", false).await.unwrap();
        let lane2 = lane.clone();
        let waiter = tokio::spawn(async move { lane2.enter("a", false).await.unwrap() });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
        drop(first);
        let second = waiter.await.unwrap();
        drop(second);
        assert!(!lane.pending());
    }
}
