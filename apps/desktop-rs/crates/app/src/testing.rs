//! Test doubles for `mylike-app` (`cargo test -p mylike-app`, no network, no
//! WebView2, no Tauri).
//!
//! Covers every port the command layer touches: `Store`, `EnginePort`
//! (→ `CloudClient`), `EventSink`, `OsServices`, `PdfPrinter`,
//! `CookieProvider`, `HttpClient` and `CoverCache`.

use crate::ports::{CoverCache, EnginePort};
use crate::state::{AppConfig, AppDeps, AppState};
use mylike_core::AppError;
use mylike_douyin::engine::{AttentionFn, AvailabilityFn, ObserverFn};
use mylike_douyin::page_state::{AccessTarget, InteractionKind, PageState};
use mylike_douyin::recovery::RecoveryState;
use mylike_douyin::{EngineSnapshot, EngineStatus, Operation, RequestOptions};
use mylike_services::traits::{
    CookieProvider, FakeStore, HttpClient, HttpRequest, HttpResponse, ManualClock, OsServices,
    PdfPrinter, RecordingSink, ResponseHead, StreamEvent, StreamHandler,
};
use mylike_services::BoxFuture;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub const ACCOUNT: &str = "00000000-0000-4000-8000-000000000000";
pub const ACCOUNT_B: &str = "00000000-0000-4000-8000-000000000001";

/// Scripted [`EnginePort`].
#[derive(Default)]
pub struct FakeEngine {
    pub replies: Mutex<BTreeMap<String, Vec<Result<Value, AppError>>>>,
    pub calls: Mutex<Vec<(String, Operation, BTreeMap<String, String>, RequestOptions)>>,
    pub unavailable: Mutex<BTreeMap<String, AppError>>,
    pub recovery: Mutex<Vec<RecoveryState>>,
    pub recovery_target: Mutex<Option<AccessTarget>>,
    pub page_state: Mutex<PageState>,
    pub snapshot: Mutex<Option<EngineSnapshot>>,
    pub attention_allowed: AtomicUsize,
    pub dismissed: Mutex<Vec<String>>,
    pub required: Mutex<Vec<(String, InteractionKind)>>,
    pub shown: Mutex<Vec<String>>,
    pub hidden: Mutex<Vec<String>>,
    pub released: AtomicUsize,
    pub cancelled: AtomicUsize,
    pub cleared: Mutex<Vec<String>>,
    pub logged_out: Mutex<Vec<String>>,
    pub purged: Mutex<Vec<String>>,
    pub author_profiles: Mutex<Vec<(String, Option<String>, Option<String>)>>,
}

impl FakeEngine {
    pub fn new() -> Self {
        Self {
            page_state: Mutex::new(PageState {
                ready: true,
                captcha: false,
            }),
            ..Self::default()
        }
    }

    pub fn reply(&self, operation: Operation, value: Value) {
        self.push(operation, Ok(value));
    }

    pub fn fail(&self, operation: Operation, error: AppError) {
        self.push(operation, Err(error));
    }

    pub fn push(&self, operation: Operation, reply: Result<Value, AppError>) {
        self.replies
            .lock()
            .unwrap()
            .entry(operation.as_str().to_string())
            .or_default()
            .push(reply);
    }

    pub fn block(&self, operation: Operation, error: AppError) {
        self.unavailable
            .lock()
            .unwrap()
            .insert(operation.as_str().to_string(), error);
    }

    pub fn calls_of(&self, operation: Operation) -> Vec<BTreeMap<String, String>> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, op, _, _)| *op == operation)
            .map(|(_, _, params, _)| params.clone())
            .collect()
    }

    pub fn operations(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|(_, op, _, _)| op.as_str().to_string())
            .collect()
    }

    pub fn set_page_state(&self, state: PageState) {
        *self.page_state.lock().unwrap() = state;
    }
}

impl EnginePort for FakeEngine {
    fn assert_available(&self, _account_id: &str, operation: Operation) -> Result<(), AppError> {
        match self.unavailable.lock().unwrap().get(operation.as_str()) {
            Some(error) => Err(error.clone()),
            None => Ok(()),
        }
    }
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        self.calls
            .lock()
            .unwrap()
            .push((account_id.to_string(), operation, parameters, options));
        let mut replies = self.replies.lock().unwrap();
        let queue = replies.entry(operation.as_str().to_string()).or_default();
        if queue.len() > 1 {
            let reply = queue.remove(0);
            return Box::pin(async move { reply });
        }
        let reply = queue
            .first()
            .cloned()
            .unwrap_or_else(|| Err(AppError::new("EMPTY_RESPONSE", "fake engine has no reply")));
        Box::pin(async move { reply })
    }
    fn recovery(&self, _account_id: &str) -> Vec<RecoveryState> {
        self.recovery.lock().unwrap().clone()
    }
    fn recovery_target(&self, _account_id: &str) -> Option<AccessTarget> {
        self.recovery_target.lock().unwrap().clone()
    }
    fn snapshot(&self) -> EngineSnapshot {
        self.snapshot
            .lock()
            .unwrap()
            .clone()
            .unwrap_or(EngineSnapshot {
                status: EngineStatus::Stopped,
                account_id: None,
            })
    }
    fn page_state<'a>(&'a self, _account_id: &'a str) -> BoxFuture<'a, PageState> {
        let state = *self.page_state.lock().unwrap();
        Box::pin(async move { state })
    }
    fn show<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        self.shown.lock().unwrap().push(account_id.to_string());
        Box::pin(async { Ok(()) })
    }
    fn hide(&self, account_id: &str) {
        self.hidden.lock().unwrap().push(account_id.to_string());
    }
    fn allow_attention(&self) {
        self.attention_allowed.fetch_add(1, Ordering::SeqCst);
    }
    fn dismiss_attention(&self, account_id: &str) {
        self.dismissed.lock().unwrap().push(account_id.to_string());
    }
    fn require_attention(&self, account_id: &str, kind: InteractionKind, _target: AccessTarget) {
        self.required
            .lock()
            .unwrap()
            .push((account_id.to_string(), kind));
    }
    fn set_interaction(&self, _kind: Option<InteractionKind>) {}
    fn cancel_recovery(&self, _account_id: &str) {}
    fn cancel(&self) {
        self.cancelled.fetch_add(1, Ordering::SeqCst);
    }
    fn release(&self) {
        self.released.fetch_add(1, Ordering::SeqCst);
    }
    fn visible(&self) -> bool {
        self.snapshot().status == EngineStatus::Visible
    }
    fn clear_caches<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        self.cleared.lock().unwrap().push(account_id.to_string());
        Box::pin(async { Ok(()) })
    }
    fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        self.logged_out.lock().unwrap().push(account_id.to_string());
        Box::pin(async { Ok(()) })
    }
    fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        self.purged.lock().unwrap().push(account_id.to_string());
        Box::pin(async { Ok(()) })
    }
    fn open_author_profile<'a>(
        &'a self,
        account_id: &'a str,
        author_id: Option<&'a str>,
        author_url: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AppError>> {
        self.author_profiles.lock().unwrap().push((
            account_id.to_string(),
            author_id.map(str::to_string),
            author_url.map(str::to_string),
        ));
        Box::pin(async { Ok(()) })
    }
    fn set_observer(&self, _observer: Option<ObserverFn>) {}
    fn set_attention_handler(&self, _handler: Option<AttentionFn>) {}
    fn set_availability_handler(&self, _handler: Option<AvailabilityFn>) {}
}

/// Recording [`OsServices`].
#[derive(Default)]
pub struct FakeOs {
    pub opened: Mutex<Vec<String>>,
    pub revealed: Mutex<Vec<String>>,
    pub urls: Mutex<Vec<String>>,
    pub picked: Mutex<Option<String>>,
    pub clipboard: Mutex<Vec<String>>,
    pub notified: Mutex<Vec<(String, String)>>,
    pub fail_open: Mutex<bool>,
}

impl OsServices for FakeOs {
    fn open_path(&self, path: &str) -> Result<(), AppError> {
        self.opened.lock().unwrap().push(path.to_string());
        if *self.fail_open.lock().unwrap() {
            return Err(AppError::new(
                "OPEN_FOLDER_FAILED",
                "无法打开数据目录，请稍后重试。",
            ));
        }
        Ok(())
    }
    fn reveal_in_folder(&self, path: &str) -> Result<(), AppError> {
        self.revealed.lock().unwrap().push(path.to_string());
        Ok(())
    }
    fn open_url(&self, url: &str) -> Result<(), AppError> {
        self.urls.lock().unwrap().push(url.to_string());
        Ok(())
    }
    fn pick_directory(&self, _title: &str) -> Result<Option<String>, AppError> {
        Ok(self.picked.lock().unwrap().clone())
    }
    fn write_clipboard(&self, text: &str) -> Result<(), AppError> {
        self.clipboard.lock().unwrap().push(text.to_string());
        Ok(())
    }
    fn notify(&self, title: &str, body: &str) {
        self.notified
            .lock()
            .unwrap()
            .push((title.to_string(), body.to_string()));
    }
}

/// Recording [`PdfPrinter`].
#[derive(Default)]
pub struct FakePrinter {
    pub printed: Mutex<Vec<(String, String)>>,
}

impl PdfPrinter for FakePrinter {
    fn print_to_pdf(&self, html: &str, output: &Path) -> Result<(), AppError> {
        self.printed
            .lock()
            .unwrap()
            .push((html.to_string(), output.to_string_lossy().to_string()));
        Ok(())
    }
}

/// Fixed [`CookieProvider`].
pub struct FakeCookies {
    pub header: Option<String>,
}

impl CookieProvider for FakeCookies {
    fn cookie_header<'a>(
        &'a self,
        _account_id: &'a str,
        _url: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>> {
        let header = self.header.clone();
        Box::pin(async move { Ok(header) })
    }
}

/// Scripted [`HttpClient`].
#[derive(Default)]
pub struct FakeHttp {
    pub responses: Mutex<Vec<HttpResponse>>,
    pub requests: Mutex<Vec<HttpRequest>>,
}

impl FakeHttp {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn on(&self, response: HttpResponse) {
        self.responses.lock().unwrap().push(response);
    }
}

impl HttpClient for FakeHttp {
    fn get<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.requests.lock().unwrap().push(request);
        let response = {
            let mut responses = self.responses.lock().unwrap();
            if responses.len() > 1 {
                responses.remove(0)
            } else {
                responses.first().cloned().unwrap_or(HttpResponse {
                    status: 404,
                    content_type: None,
                    headers: Vec::new(),
                    body: b"missing".to_vec(),
                })
            }
        };
        Box::pin(async move { Ok(response) })
    }

    fn get_stream<'a>(
        &'a self,
        request: HttpRequest,
        mut on_event: StreamHandler<'a>,
    ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.requests.lock().unwrap().push(request);
        let mut responses = self.responses.lock().unwrap();
        let response = if responses.len() > 1 {
            responses.remove(0)
        } else {
            responses.first().cloned().unwrap_or(HttpResponse {
                status: 404,
                content_type: None,
                headers: Vec::new(),
                body: b"missing".to_vec(),
            })
        };
        Box::pin(async move {
            on_event(StreamEvent::Head(ResponseHead {
                status: response.status,
                content_type: response.content_type.clone(),
                headers: response.headers.clone(),
            }))
            .await?;
            if !response.body.is_empty() {
                on_event(StreamEvent::Chunk(&response.body)).await?;
            }
            Ok(HttpResponse {
                body: Vec::new(),
                ..response
            })
        })
    }
}

/// [`CoverCache`] double: remembers what was cached and can fail on demand.
#[derive(Default)]
pub struct FakeCovers {
    pub cached: Mutex<Vec<String>>,
    pub requested: Mutex<Vec<(String, Option<String>)>>,
    pub failures: Mutex<Vec<String>>,
}

impl FakeCovers {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn mark_cached(&self, url: &str) {
        self.cached.lock().unwrap().push(url.to_string());
    }
    pub fn fail_for(&self, url: &str) {
        self.failures.lock().unwrap().push(url.to_string());
    }
    pub fn requested(&self) -> Vec<(String, Option<String>)> {
        self.requested.lock().unwrap().clone()
    }
}

impl CoverCache for FakeCovers {
    fn cache<'a>(
        &'a self,
        remote: &'a str,
        account_id: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AppError>> {
        self.requested
            .lock()
            .unwrap()
            .push((remote.to_string(), account_id.map(str::to_string)));
        if self
            .failures
            .lock()
            .unwrap()
            .iter()
            .any(|url| url == remote)
        {
            return Box::pin(async {
                Err(AppError::new(
                    "MEDIA_DOWNLOAD_FAILED",
                    "封面下载失败（HTTP 403）。",
                ))
            });
        }
        self.cached.lock().unwrap().push(remote.to_string());
        Box::pin(async { Ok(()) })
    }
    fn cached<'a>(&'a self, remote: &'a str) -> BoxFuture<'a, Result<bool, AppError>> {
        let found = self.cached.lock().unwrap().iter().any(|url| url == remote);
        Box::pin(async move { Ok(found) })
    }
}

/// A fully faked application plus handles for assertions.
pub struct TestApp {
    pub app: Arc<AppState>,
    pub store: Arc<FakeStore>,
    pub engine: Arc<FakeEngine>,
    pub sink: Arc<RecordingSink>,
    pub os: Arc<FakeOs>,
    pub http: Arc<FakeHttp>,
    pub covers: Arc<FakeCovers>,
    pub printer: Arc<FakePrinter>,
    pub clock: ManualClock,
    pub user_data: tempfile::TempDir,
}

fn account_row(id: &str, name: &str) -> Value {
    json!({
        "id": id,
        "name": name,
        "remoteId": "remote-a",
        "nickname": name,
        "avatarUrl": Value::Null,
        "createdAt": 1,
        "lastVerifiedAt": 1,
    })
}

/// Builds an `AppState` whose storage answers the first-screen payload and the
/// account reads every handler performs.
pub fn build() -> TestApp {
    build_with_account(ACCOUNT)
}

pub fn build_with_account(active: &str) -> TestApp {
    let user_data = tempfile::tempdir().expect("temp dir");
    let store = Arc::new(FakeStore::new());
    let engine = Arc::new(FakeEngine::new());
    let sink = Arc::new(RecordingSink::new());
    let os = Arc::new(FakeOs::default());
    let http = Arc::new(FakeHttp::new());
    let covers = Arc::new(FakeCovers::new());
    let printer = Arc::new(FakePrinter::default());
    let clock = ManualClock::new(1_700_000_000_000);

    store.set("accounts", move |_| {
        Ok(json!([
            account_row(ACCOUNT, "A"),
            account_row(ACCOUNT_B, "B")
        ]))
    });
    let active_id = active.to_string();
    store.set("setting", move |input| {
        let key = input["key"].as_str().unwrap_or("");
        Ok(match key {
            "activeAccount" => json!(active_id),
            "theme" => json!("dark"),
            _ => Value::Null,
        })
    });
    let snapshot_active = active.to_string();
    store.set("snapshot", move |_| {
        Ok(json!({
            "accounts": [account_row(ACCOUNT, "A"), account_row(ACCOUNT_B, "B")],
            "active": snapshot_active,
            "theme": "dark",
            "activeAccountId": snapshot_active,
            "favoriteWritePending": 0,
            "coverRefreshCheckpoint": Value::Null,
            "durationRefreshCheckpoint": Value::Null,
            "authorIdRefreshCheckpoint": Value::Null,
            "authorIdRefreshStats": Value::Null,
            "unavailableRefreshCheckpoint": Value::Null,
            "unavailableRefreshStats": Value::Null,
            "tailCheckCheckpoint": Value::Null,
            "tailCheckStats": Value::Null,
            "aiAssignmentStats": { "likes": 0, "favorites": 0 },
            "collection": Value::Null,
            "unlikeTask": Value::Null,
            "favoritesTask": Value::Null,
            "favoritesUpdate": Value::Null,
            "queueState": Value::Null,
            "playbackPreferences": mylike_core::playback::parse_playback_preferences(&json!({}))
                .unwrap_or(Value::Null),
            "appPreferences": mylike_core::AppPreferences::default().to_value(),
        }))
    });
    store.set("bindAccount", |input| {
        Ok(json!({
            "id": input["accountId"],
            "remoteId": input["remoteId"],
            "nickname": input["nickname"],
            "name": input["nickname"],
        }))
    });
    store.set("appPreferences", |_| {
        Ok(mylike_core::AppPreferences::default().to_value())
    });
    store.set("playbackPreferences", |_| {
        Ok(mylike_core::playback::parse_playback_preferences(&json!({})).unwrap_or(Value::Null))
    });
    store.set("sqliteVersion", |_| Ok(json!("3.55.0")));
    store.set("checkDatabase", |_| {
        Ok(json!({ "ok": true, "issues": 0, "checkedAt": 1 }))
    });
    store.set("favoriteWriteOps", |_| Ok(json!([])));
    store.set("favoriteWritePending", |_| Ok(json!(0)));
    store.set("appendRuntimeEvent", |_| Ok(Value::Null));
    store.set("runtimeEvents", |_| Ok(json!([])));
    store.set("favoriteFolders", |_| Ok(json!([])));
    store.set("favoriteDrawers", |_| Ok(json!([])));

    let config = AppConfig::new(
        user_data.path(),
        user_data.path().join("downloads"),
        "2.3.2",
    );
    let deps = AppDeps {
        store: store.clone(),
        engine: engine.clone(),
        sink: sink.clone(),
        clock: Arc::new(clock.clone()),
        os: os.clone(),
        http: http.clone(),
        cookies: Arc::new(FakeCookies { header: None }),
        printer: printer.clone(),
        covers: Some(covers.clone()),
        media_cache: None,
        local_covers: None,
        identity: None,
        config,
    };
    let app = AppState::new(deps);
    TestApp {
        app,
        store,
        engine,
        sink,
        os,
        http,
        covers,
        printer,
        clock,
        user_data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_harness_resolves_the_active_account() {
        let harness = build();
        let account = harness.app.active(ACCOUNT).await.unwrap();
        assert_eq!(account["id"], ACCOUNT);
        let error = harness.app.active(ACCOUNT_B).await.unwrap_err();
        assert_eq!(error.code, "ACCOUNT_CHANGED");
    }

    #[tokio::test]
    async fn the_active_account_cache_is_invalidated_on_switch() {
        let harness = build();
        harness.app.active(ACCOUNT).await.unwrap();
        assert!(harness.app.with_state(|state| state.active_cache.is_some()));
        harness.app.invalidate_active();
        assert!(harness.app.with_state(|state| state.active_cache.is_none()));
    }
}
