//! Narrow capability traits. Services depend only on these, never on Tauri,
//! Electron or a concrete engine/storage type, so every module is unit-testable
//! with hand-written fakes (`cargo test -p mylike-services`, no network).

use crate::BoxFuture;
use mylike_core::AppError;
use mylike_douyin::{Engine, Operation, RecoveryState, RequestOptions};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------------------
// Cancellation / cooperative checks
// ---------------------------------------------------------------------------

/// Cooperative cancellation check, mirroring the TS `check: () => void`
/// callbacks that every long-running step calls between awaits.
#[derive(Clone)]
pub struct Check(Arc<dyn Fn() -> Result<(), AppError> + Send + Sync>);

impl Check {
    pub fn new(action: impl Fn() -> Result<(), AppError> + Send + Sync + 'static) -> Self {
        Self(Arc::new(action))
    }
    /// Never cancels.
    pub fn noop() -> Self {
        Self(Arc::new(|| Ok(())))
    }
    pub fn from_token(token: &crate::task::CancelToken) -> Self {
        let token = token.clone();
        Self(Arc::new(move || token.check()))
    }
    pub fn call(&self) -> Result<(), AppError> {
        (self.0)()
    }
}

impl Default for Check {
    fn default() -> Self {
        Self::noop()
    }
}

impl std::fmt::Debug for Check {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Check")
    }
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

pub trait Clock: Send + Sync {
    fn now_ms(&self) -> i64;
}

/// Wall clock; tests use [`ManualClock`] (or paused `tokio` time) instead.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

/// Deterministic clock for tests.
#[derive(Debug, Clone, Default)]
pub struct ManualClock {
    now: Arc<AtomicI64>,
}

impl ManualClock {
    pub fn new(now: i64) -> Self {
        Self {
            now: Arc::new(AtomicI64::new(now)),
        }
    }
    pub fn set(&self, now: i64) {
        self.now.store(now, Ordering::SeqCst);
    }
    pub fn advance(&self, ms: i64) {
        self.now.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> i64 {
        self.now.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/// The 137-method storage protocol, narrowed to `call(method, input)`.
pub trait Store: Send + Sync {
    fn call(&self, method: &str, input: Value) -> Result<Value, AppError>;
}

impl Store for Arc<Mutex<mylike_storage::Storage>> {
    fn call(&self, method: &str, input: Value) -> Result<Value, AppError> {
        let mut guard = self.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.call(method, input)
    }
}

impl<T: Store + ?Sized> Store for Arc<T> {
    fn call(&self, method: &str, input: Value) -> Result<Value, AppError> {
        (**self).call(method, input)
    }
}

// ---------------------------------------------------------------------------
// Platform (Douyin) client
// ---------------------------------------------------------------------------

/// Narrow view of `mylike_douyin::Engine` used by services. Only the operations
/// the service layer actually needs; `cancel` / `release` / `visible` /
/// `recovery` default to "not available" so hand-written fakes stay small.
pub trait CloudClient: Send + Sync {
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError>;
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>>;
    /// Cancels the in-flight non-write request of the last used account.
    fn cancel(&self) {}
    /// Releases (closes) the account windows, keeping recovery cooldowns.
    fn release(&self) {}
    /// Whether the account window is currently visible.
    fn visible(&self) -> bool {
        false
    }
    fn recovery(&self, _account_id: &str) -> Vec<RecoveryState> {
        Vec::new()
    }
}

/// Adapter for any `Arc<dyn Engine>` (read/write requests + availability).
pub struct EngineClient {
    engine: Arc<dyn Engine>,
}

impl EngineClient {
    pub fn new(engine: Arc<dyn Engine>) -> Self {
        Self { engine }
    }
}

impl CloudClient for EngineClient {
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
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        self.engine.recovery(account_id)
    }
}

/// Adapter for the concrete `DouyinEngine`, which also exposes
/// `cancel` / `release` / `snapshot` used by the collectors.
pub struct DouyinClient {
    engine: mylike_douyin::DouyinEngine,
}

impl DouyinClient {
    pub fn new(engine: mylike_douyin::DouyinEngine) -> Self {
        Self { engine }
    }
    pub fn engine(&self) -> &mylike_douyin::DouyinEngine {
        &self.engine
    }
}

impl CloudClient for DouyinClient {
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
        // The engine cancels through its per-account cancel channel; releasing
        // the lane slot is enough for a pause, matching TS `engine.cancel()`.
        self.engine.release();
    }
    fn release(&self) {
        self.engine.release();
    }
    fn visible(&self) -> bool {
        self.engine.snapshot().status == mylike_douyin::EngineStatus::Visible
    }
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        self.engine.recovery(account_id)
    }
}

// ---------------------------------------------------------------------------
// Identity (verified account for a request)
// ---------------------------------------------------------------------------

/// Resolves the currently logged-in account, mirroring `Application.identity`:
/// `self` request → `parseIdentity` → `bindAccount`.
pub trait Identity: Send + Sync {
    fn identity<'a>(
        &'a self,
        account_id: &'a str,
        check: Check,
    ) -> BoxFuture<'a, Result<Value, AppError>>;
}

/// Default implementation over a [`CloudClient`] + [`Store`].
pub struct EngineIdentity {
    cloud: Arc<dyn CloudClient>,
    store: Arc<dyn Store>,
}

impl EngineIdentity {
    pub fn new(cloud: Arc<dyn CloudClient>, store: Arc<dyn Store>) -> Self {
        Self { cloud, store }
    }
}

impl Identity for EngineIdentity {
    fn identity<'a>(
        &'a self,
        account_id: &'a str,
        check: Check,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        Box::pin(async move {
            let raw = self
                .cloud
                .request(
                    account_id,
                    Operation::SelfProfile,
                    BTreeMap::new(),
                    RequestOptions::default(),
                )
                .await?;
            check.call()?;
            let identity = mylike_douyin::parse::parse_identity(&raw)?;
            check.call()?;
            let mut input = identity.as_object().cloned().unwrap_or_default();
            input.insert("accountId".into(), Value::String(account_id.to_string()));
            self.store.call("bindAccount", Value::Object(input))
        })
    }
}

/// Identity provider returning a fixed account row (tests, and S5 before the
/// engine is attached).
pub struct FixedIdentity {
    account: Value,
}

impl FixedIdentity {
    pub fn new(account: Value) -> Self {
        Self { account }
    }
    pub fn remote(account_id: &str, remote_id: &str) -> Self {
        Self::new(json!({ "id": account_id, "remoteId": remote_id }))
    }
}

impl Identity for FixedIdentity {
    fn identity<'a>(
        &'a self,
        _account_id: &'a str,
        _check: Check,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        let account = self.account.clone();
        Box::pin(async move { Ok(account) })
    }
}

// ---------------------------------------------------------------------------
// Request lane
// ---------------------------------------------------------------------------

/// Serializes platform work per account, mirroring `Application.lane.run`.
///
/// The engine already serializes `request` per account, so the default
/// [`DirectLane`] is a no-op; S5 can inject a priority lane (interactive before
/// background) without touching services.
pub trait Lane: Send + Sync {
    fn enter<'a>(
        &'a self,
        account_id: &'a str,
        background: bool,
    ) -> BoxFuture<'a, Result<LaneGuard, AppError>>;
}

/// RAII guard returned by [`Lane::enter`]; dropping it releases the slot.
pub struct LaneGuard {
    _release: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl LaneGuard {
    pub fn noop() -> Self {
        Self { _release: None }
    }
    pub fn new(release: impl FnOnce() + Send + Sync + 'static) -> Self {
        Self {
            _release: Some(Box::new(release)),
        }
    }
}

impl Drop for LaneGuard {
    fn drop(&mut self) {
        if let Some(release) = self._release.take() {
            release();
        }
    }
}

/// No serialization (the engine's own lane is authoritative).
#[derive(Debug, Default, Clone, Copy)]
pub struct DirectLane;

impl Lane for DirectLane {
    fn enter<'a>(
        &'a self,
        _account_id: &'a str,
        _background: bool,
    ) -> BoxFuture<'a, Result<LaneGuard, AppError>> {
        Box::pin(async { Ok(LaneGuard::noop()) })
    }
}

/// Per-account serial lane (one platform request at a time), used by tests and
/// by S5 until a priority lane is wired in.
#[derive(Default)]
pub struct SerialLane {
    slots: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl SerialLane {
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

impl Lane for SerialLane {
    fn enter<'a>(
        &'a self,
        account_id: &'a str,
        _background: bool,
    ) -> BoxFuture<'a, Result<LaneGuard, AppError>> {
        let slot = self.slot(account_id);
        Box::pin(async move {
            let guard = slot.lock_owned().await;
            Ok(LaneGuard::new(move || drop(guard)))
        })
    }
}

/// TS `Runner` (`run(accountId, action, background)`) reduced to a lane plus a
/// cancellation check; kept as an alias so S5 can pass one object.
pub trait Runner: Send + Sync {
    fn lane(&self) -> &dyn Lane;
    fn check(&self) -> Check;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/// `changed()` / runtime events / progress channels / log lines.
pub trait EventSink: Send + Sync {
    /// `mylike:changed` notification; `committed` marks a durable write.
    fn changed(&self, committed: bool);
    /// Appends a runtime event (`appendRuntimeEvent` input shape).
    fn record(&self, account_id: &str, event: Value);
    /// Emits a progress event on a `channels.ts` channel name.
    fn emit(&self, channel: &str, payload: Value);
    /// Local log line (never fails an operation).
    fn log(&self, line: &str);
    /// Local log line written to a named log file (e.g. `ai-classification.log`).
    /// Defaults to [`EventSink::log`] so sinks that only implement `log` keep working.
    fn log_named(&self, _file: &str, line: &str) {
        self.log(line);
    }
}

/// Drops everything; used by tests that do not assert events.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopSink;

impl EventSink for NoopSink {
    fn changed(&self, _committed: bool) {}
    fn record(&self, _account_id: &str, _event: Value) {}
    fn emit(&self, _channel: &str, _payload: Value) {}
    fn log(&self, _line: &str) {}
}

// ---------------------------------------------------------------------------
// OS capabilities (implemented by `src-tauri` in S5)
// ---------------------------------------------------------------------------

pub trait OsServices: Send + Sync {
    /// Opens a folder or file with the system association. Errors: `OPEN_FOLDER_FAILED`.
    fn open_path(&self, path: &str) -> Result<(), AppError>;
    /// Opens an external URL. Errors: `OPEN_BROWSER_FAILED`.
    fn open_url(&self, url: &str) -> Result<(), AppError>;
    /// Reveals a file in the system file manager (`shell.showItemInFolder`):
    /// opens the containing folder and selects the item without running it.
    /// Backends without a reveal implementation keep this no-op default.
    fn reveal_in_folder(&self, _path: &str) -> Result<(), AppError> {
        Ok(())
    }
    /// Shows a directory picker; `Ok(None)` when the user cancels.
    fn pick_directory(&self, title: &str) -> Result<Option<String>, AppError>;
    /// Multi-select variant; single-directory implementations may keep the
    /// first selection only.
    fn pick_directories(&self, title: &str) -> Result<Option<Vec<String>>, AppError> {
        self.pick_directory(title)
            .map(|value| value.map(|item| vec![item]))
    }
    fn write_clipboard(&self, text: &str) -> Result<(), AppError>;
    fn notify(&self, title: &str, body: &str);
}

/// `printToPDF` backend (S5 implements it with WebView2 COM `PrintToPdfAsync`).
pub trait PdfPrinter: Send + Sync {
    fn print_to_pdf(&self, html: &str, output: &std::path::Path) -> Result<(), AppError>;
}

// ---------------------------------------------------------------------------
// Cookies + HTTP (R4)
// ---------------------------------------------------------------------------

/// Exports cookies for an account's WebView2 profile. The exact target URL is
/// required: implementations apply domain/path/secure matching and return
/// `None` when no cookie may be sent.
pub trait CookieProvider: Send + Sync {
    fn cookie_header<'a>(
        &'a self,
        account_id: &'a str,
        url: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>>;
}

#[derive(Debug, Clone, Default)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// Inclusive byte range for `Range: bytes=start-end`.
    pub range: Option<(u64, u64)>,
}

impl HttpRequest {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            headers: Vec::new(),
            range: None,
        }
    }
    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }
    pub fn with_range(mut self, start: u64, end: u64) -> Self {
        self.range = Some((start, end));
        self
    }
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// Minimal HTTP client used by cover/media caches, downloads and model/resource
/// fetches. Implementations must honour `range` and never follow non-HTTPS
/// redirects off the Douyin CDN allow-list (callers pre-validate with
/// `mylike_core::safe_media_url`).
pub trait HttpClient: Send + Sync {
    fn get<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, AppError>>;

    /// Streams the response, delivering the head **first** and then every body
    /// chunk. Returning an error from the head handler aborts the transfer
    /// before a single byte is written, which is how the download service
    /// rejects a wrong `content-type` or a non-2xx status.
    ///
    /// The returned [`HttpResponse`] carries the status/headers with an
    /// **empty** body, so large transfers never sit in memory.
    ///
    /// The default implementation buffers through [`HttpClient::get`] and
    /// delivers one head + one chunk, which is correct but not incremental —
    /// fine for covers and test doubles. Production clients override it.
    fn get_stream<'a>(
        &'a self,
        request: HttpRequest,
        mut on_event: StreamHandler<'a>,
    ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        Box::pin(async move {
            let response = self.get(request).await?;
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

/// Status/headers of a streaming response, delivered before the first chunk.
#[derive(Debug, Clone, Default)]
pub struct ResponseHead {
    pub status: u16,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
}

impl ResponseHead {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
    /// `content-length` when the CDN reports a usable size.
    pub fn content_length(&self) -> Option<u64> {
        self.header("content-length")
            .and_then(|value| value.trim().parse::<u64>().ok())
            .filter(|value| *value > 0)
    }
}

/// One event of a streaming response.
#[derive(Debug)]
pub enum StreamEvent<'c> {
    Head(ResponseHead),
    Chunk(&'c [u8]),
}

/// Async sink for [`HttpClient::get_stream`]. The returned future must not
/// borrow from the event (copy what it needs) and may be `'static` when the
/// closure only captures shared handles — that is how a download awaits
/// pause/cancel between chunks.
pub type StreamHandler<'a> =
    Box<dyn FnMut(StreamEvent<'_>) -> BoxFuture<'a, Result<(), AppError>> + Send + 'a>;

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

/// In-memory [`Store`] driven by a method → handler table.
#[derive(Default)]
pub struct FakeStore {
    #[allow(clippy::type_complexity)]
    handlers:
        Mutex<BTreeMap<String, Vec<Arc<dyn Fn(Value) -> Result<Value, AppError> + Send + Sync>>>>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl FakeStore {
    pub fn new() -> Self {
        Self::default()
    }
    /// Queues one response for `method` (FIFO; the last queued handler repeats).
    pub fn on(
        &self,
        method: &str,
        handler: impl Fn(Value) -> Result<Value, AppError> + Send + Sync + 'static,
    ) -> &Self {
        self.push(method, Arc::new(handler));
        self
    }
    pub fn push(
        &self,
        method: &str,
        handler: Arc<dyn Fn(Value) -> Result<Value, AppError> + Send + Sync>,
    ) -> &Self {
        let mut handlers = self.handlers.lock().unwrap();
        handlers
            .entry(method.to_string())
            .or_default()
            .push(handler);
        self
    }
    /// Replaces every queued handler for `method`.
    pub fn set(
        &self,
        method: &str,
        handler: impl Fn(Value) -> Result<Value, AppError> + Send + Sync + 'static,
    ) -> &Self {
        let mut handlers = self.handlers.lock().unwrap();
        handlers.insert(method.to_string(), vec![Arc::new(handler)]);
        self
    }
    pub fn on_value(&self, method: &str, value: Value) -> &Self {
        self.on(method, move |_| Ok(value.clone()))
    }
    pub fn on_error(&self, method: &str, error: AppError) -> &Self {
        self.on(method, move |_| Err(error.clone()))
    }
    pub fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }
    pub fn calls_of(&self, method: &str) -> Vec<Value> {
        self.calls()
            .into_iter()
            .filter(|(name, _)| name == method)
            .map(|(_, input)| input)
            .collect()
    }
}

impl Store for FakeStore {
    fn call(&self, method: &str, input: Value) -> Result<Value, AppError> {
        self.calls
            .lock()
            .unwrap()
            .push((method.to_string(), input.clone()));
        let handler = {
            let mut handlers = self.handlers.lock().unwrap();
            let queue = handlers.get_mut(method);
            match queue {
                None => None,
                Some(queue) => {
                    if queue.len() > 1 {
                        Some(queue.remove(0))
                    } else {
                        queue.first().cloned()
                    }
                }
            }
        };
        match handler {
            Some(handler) => handler(input),
            None => Err(AppError::new(
                "NOT_IMPLEMENTED",
                format!("fake store has no handler for {method}"),
            )),
        }
    }
}

/// Scripted [`CloudClient`]: replies are consumed per operation in FIFO order
/// (the last reply repeats), and every call is recorded.
pub struct FakeCloud {
    replies: Mutex<BTreeMap<String, Vec<Result<Value, AppError>>>>,
    calls: Mutex<Vec<(String, Operation, BTreeMap<String, String>, RequestOptions)>>,
    unavailable: Mutex<Option<AppError>>,
    visible: Mutex<bool>,
    cancelled: Mutex<usize>,
    released: Mutex<usize>,
}

impl Default for FakeCloud {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeCloud {
    pub fn new() -> Self {
        Self {
            replies: Mutex::new(BTreeMap::new()),
            calls: Mutex::new(Vec::new()),
            unavailable: Mutex::new(None),
            visible: Mutex::new(false),
            cancelled: Mutex::new(0),
            released: Mutex::new(0),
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
    pub fn set_unavailable(&self, error: Option<AppError>) {
        *self.unavailable.lock().unwrap() = error;
    }
    pub fn set_visible(&self, visible: bool) {
        *self.visible.lock().unwrap() = visible;
    }
    pub fn calls(&self) -> Vec<(String, Operation, BTreeMap<String, String>, RequestOptions)> {
        self.calls.lock().unwrap().clone()
    }
    pub fn calls_of(&self, operation: Operation) -> Vec<BTreeMap<String, String>> {
        self.calls()
            .into_iter()
            .filter(|(_, op, _, _)| *op == operation)
            .map(|(_, _, params, _)| params)
            .collect()
    }
    pub fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
    pub fn cancel_count(&self) -> usize {
        *self.cancelled.lock().unwrap()
    }
    pub fn release_count(&self) -> usize {
        *self.released.lock().unwrap()
    }
}

impl CloudClient for FakeCloud {
    fn assert_available(&self, _account_id: &str, _operation: Operation) -> Result<(), AppError> {
        match self.unavailable.lock().unwrap().clone() {
            Some(error) => Err(error),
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
            .unwrap_or_else(|| Err(AppError::new("EMPTY_RESPONSE", "fake cloud has no reply")));
        Box::pin(async move { reply })
    }
    fn cancel(&self) {
        *self.cancelled.lock().unwrap() += 1;
    }
    fn release(&self) {
        *self.released.lock().unwrap() += 1;
    }
    fn visible(&self) -> bool {
        *self.visible.lock().unwrap()
    }
}

/// Records every event for assertions.
#[derive(Default)]
pub struct RecordingSink {
    pub changed: Mutex<Vec<bool>>,
    pub events: Mutex<Vec<(String, Value)>>,
    pub emitted: Mutex<Vec<(String, Value)>>,
    pub logs: Mutex<Vec<String>>,
    /// `(file, line)` pairs sent through [`EventSink::log_named`].
    pub named_logs: Mutex<Vec<(String, String)>>,
}

impl RecordingSink {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn changed_count(&self) -> usize {
        self.changed.lock().unwrap().len()
    }
    pub fn committed_count(&self) -> usize {
        self.changed.lock().unwrap().iter().filter(|c| **c).count()
    }
    pub fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().unwrap().clone()
    }
    pub fn emitted(&self) -> Vec<(String, Value)> {
        self.emitted.lock().unwrap().clone()
    }
    pub fn logs(&self) -> Vec<String> {
        self.logs.lock().unwrap().clone()
    }
    pub fn named_logs(&self) -> Vec<(String, String)> {
        self.named_logs.lock().unwrap().clone()
    }
    /// Lines written to one named log file, in order.
    pub fn named_log(&self, file: &str) -> Vec<String> {
        self.named_logs
            .lock()
            .unwrap()
            .iter()
            .filter(|(name, _)| name == file)
            .map(|(_, line)| line.clone())
            .collect()
    }
}

impl EventSink for RecordingSink {
    fn changed(&self, committed: bool) {
        self.changed.lock().unwrap().push(committed);
    }
    fn record(&self, account_id: &str, event: Value) {
        self.events
            .lock()
            .unwrap()
            .push((account_id.to_string(), event));
    }
    fn emit(&self, channel: &str, payload: Value) {
        self.emitted
            .lock()
            .unwrap()
            .push((channel.to_string(), payload));
    }
    fn log(&self, line: &str) {
        self.logs.lock().unwrap().push(line.to_string());
    }
    fn log_named(&self, file: &str, line: &str) {
        self.named_logs
            .lock()
            .unwrap()
            .push((file.to_string(), line.to_string()));
        // Preserve the trait default's plain-log fallback for existing tests.
        self.logs.lock().unwrap().push(line.to_string());
    }
}
