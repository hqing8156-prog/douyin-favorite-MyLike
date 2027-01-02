//! Douyin engine orchestration (`douyin/engine.ts`) with a host trait so unit
//! tests run without WebView2.

use crate::authentication::{AuthBoxFuture, AuthHost};
use crate::json::{get, js_safe_int, js_string, obj};
use crate::page_media::QUIET_MEDIA_SCRIPT;
use crate::page_request::{
    build_engine_script, delete_slot_script, is_write_operation, poll_slot_script,
    serialize_for_script, Operation, PageRequest, ABORT_SCRIPT,
};
use crate::page_state::{page_state_script, AccessEvent, AccessTarget, InteractionKind, PageState};
use crate::parse::{
    parse_favorite_folders, parse_favorites_page, parse_identity, parse_liked_page, parse_mix_list,
    parse_mix_page, parse_response,
};
use crate::recovery::{now_ms, RecoveryGate, RecoveryState};
use crate::response_policy::{failure_response_type, failure_rule, ResponseContext};
use crate::response_summary::response_summary;
use crate::BoxFuture;
use base64::Engine as Base64Engine;
use mylike_core::{uuid_v4, AppError};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;
use tokio::sync::watch;

pub const DOUYIN_HOME_URL: &str = "https://www.douyin.com/user/self?showTab=like";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineStatus {
    Stopped,
    Starting,
    Ready,
    Visible,
    Failed,
}

impl Default for EngineStatus {
    fn default() -> Self {
        EngineStatus::Stopped
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub status: EngineStatus,
    pub account_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub poll_interval_ms: u64,
    pub request_timeout_ms: u64,
    pub wall_timeout_ms: u64,
    pub page_ready_timeout_ms: u64,
    pub page_ready_poll_ms: u64,
    pub probe_page_state_timeout_ms: u64,
    pub idle_release_ms: u64,
    pub watch_interval_ms: u64,
    pub max_attempts: u32,
    pub user_data_dir: PathBuf,
}

pub fn default_user_data_dir() -> PathBuf {
    if let Ok(value) = std::env::var("MYLIKE_USER_DATA") {
        if !value.is_empty() {
            return PathBuf::from(value);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.is_empty() {
            return PathBuf::from(appdata).join("MyLikeElectron");
        }
    }
    std::env::temp_dir().join("mylike")
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            poll_interval_ms: 500,
            request_timeout_ms: 12_000,
            wall_timeout_ms: 13_500,
            page_ready_timeout_ms: 35_000,
            page_ready_poll_ms: 250,
            probe_page_state_timeout_ms: 1_500,
            idle_release_ms: 180_000,
            watch_interval_ms: 1_200,
            max_attempts: 1,
            user_data_dir: default_user_data_dir(),
        }
    }
}

pub fn profile_dir_for(user_data_dir: &Path, account_id: &str) -> PathBuf {
    user_data_dir.join("profiles").join(account_id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKind {
    Account,
    Author,
}

#[derive(Debug, Clone)]
pub enum PageEvent {
    NavigationStarted {
        main_frame: bool,
    },
    Navigated {
        url: String,
        status: u16,
    },
    LoadFailed {
        code: i32,
        description: String,
        main_frame: bool,
    },
    Crashed {
        reason: String,
        exit_code: i32,
    },
    DomReady,
    Closed,
    CookieChanged {
        name: String,
        value: String,
        domain: String,
        removed: bool,
    },
}

pub trait PageHost: Send + Sync {
    fn eval<'a>(&'a self, script: &'a str) -> BoxFuture<'a, Result<Value, AppError>>;
    fn load<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
    fn current_url(&self) -> String;
    fn show(&self);
    fn hide(&self);
    fn focus(&self);
    fn close(&self);
    fn is_closed(&self) -> bool;
    fn is_visible(&self) -> bool;
    fn clear_data(&self) -> BoxFuture<'_, Result<(), AppError>>;
    fn clear_cache(&self) -> BoxFuture<'_, Result<(), AppError>>;
    fn profile_dir(&self) -> &Path;
    fn set_event_handler(&self, handler: Arc<dyn Fn(PageEvent) + Send + Sync>);
}

pub trait HostFactory: Send + Sync {
    fn create<'a>(
        &'a self,
        account_id: &'a str,
        profile_dir: &'a Path,
        kind: HostKind,
    ) -> BoxFuture<'a, Result<Arc<dyn PageHost>, AppError>>;
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RequestOptions {
    pub recovery: bool,
    pub login_check: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BytesResponse {
    pub status: u16,
    #[serde(rename = "contentType")]
    pub content_type: Option<String>,
    #[serde(skip)]
    pub bytes: Vec<u8>,
}

pub type ObserverFn = Arc<dyn Fn(&str, Value) + Send + Sync>;
pub type AttentionFn = Arc<dyn Fn(AccessEvent) + Send + Sync>;
pub type AvailabilityFn = Arc<dyn Fn(&str, &str, bool) + Send + Sync>;
pub type ChangedFn = Arc<dyn Fn() + Send + Sync>;

pub fn allowed_page(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    ["douyin.com", "bytedance.com", "snssdk.com", "toutiao.com"]
        .iter()
        .any(|base| host == *base || host.ends_with(&format!(".{base}")))
}

pub fn author_profile_page(value: &str) -> bool {
    if value.is_empty() || value.encode_utf16().count() > 2048 {
        return false;
    }
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return false;
    }
    let host = url.host_str().unwrap_or("");
    if host != "douyin.com" && host != "www.douyin.com" {
        return false;
    }
    let path = url.path();
    path.starts_with("/user/") && path.len() > "/user/".len()
}

pub trait Engine: Send + Sync {
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError>;
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState>;
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>>;
    fn fetch_bytes<'a>(
        &'a self,
        _account_id: &'a str,
        _url: &'a str,
    ) -> BoxFuture<'a, Result<BytesResponse, AppError>> {
        Box::pin(async {
            Err(AppError::new(
                "NOT_IMPLEMENTED",
                "fetch_bytes is not supported by this engine",
            ))
        })
    }
}

struct AccountSlot {
    account_id: String,
    profile_dir: PathBuf,
    host: Mutex<Option<Arc<dyn PageHost>>>,
    status: Mutex<EngineStatus>,
    document_committed: AtomicBool,
    generation: AtomicU64,
    interaction: Mutex<Option<InteractionKind>>,
    operation: Mutex<Option<Operation>>,
    target: Mutex<AccessTarget>,
    failed_target: Mutex<Option<AccessTarget>>,
    recovery_request: AtomicBool,
    challenge_seen: AtomicBool,
    lane: tokio::sync::Mutex<()>,
    ensure_lock: tokio::sync::Mutex<()>,
    cancel: Mutex<Option<watch::Sender<Option<AppError>>>>,
    load_error: Mutex<Option<AppError>>,
    credentials: Mutex<HashMap<String, String>>,
    watcher_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    idle_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl AccountSlot {
    fn new(account_id: &str, profile_dir: PathBuf) -> Self {
        Self {
            account_id: account_id.to_string(),
            profile_dir,
            host: Mutex::new(None),
            status: Mutex::new(EngineStatus::Stopped),
            document_committed: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            interaction: Mutex::new(None),
            operation: Mutex::new(None),
            target: Mutex::new(AccessTarget::self_target()),
            failed_target: Mutex::new(None),
            recovery_request: AtomicBool::new(false),
            challenge_seen: AtomicBool::new(false),
            lane: tokio::sync::Mutex::new(()),
            ensure_lock: tokio::sync::Mutex::new(()),
            cancel: Mutex::new(None),
            load_error: Mutex::new(None),
            credentials: Mutex::new(HashMap::new()),
            watcher_task: Mutex::new(None),
            idle_task: Mutex::new(None),
        }
    }
}

struct AuthorSlot {
    account_id: String,
    target: String,
    host: Arc<dyn PageHost>,
}

struct Callbacks {
    observer: Mutex<Option<ObserverFn>>,
    attention: Mutex<Option<AttentionFn>>,
    availability: Mutex<Option<AvailabilityFn>>,
}

struct EngineInner {
    config: EngineConfig,
    factory: Arc<dyn HostFactory>,
    changed: ChangedFn,
    runtime: Option<tokio::runtime::Handle>,
    recovery: Mutex<RecoveryGate>,
    slots: Mutex<HashMap<String, Arc<AccountSlot>>>,
    last_account: Mutex<Option<String>>,
    suppressed: AtomicBool,
    callbacks: Callbacks,
    author: Mutex<Option<AuthorSlot>>,
    fetch_counter: AtomicUsize,
}

#[derive(Clone)]
pub struct DouyinEngine {
    inner: Arc<EngineInner>,
}

impl DouyinEngine {
    pub fn new(factory: Arc<dyn HostFactory>, config: EngineConfig, changed: ChangedFn) -> Self {
        Self {
            inner: Arc::new(EngineInner {
                config,
                factory,
                changed,
                runtime: tokio::runtime::Handle::try_current().ok(),
                recovery: Mutex::new(RecoveryGate::new()),
                slots: Mutex::new(HashMap::new()),
                last_account: Mutex::new(None),
                suppressed: AtomicBool::new(false),
                callbacks: Callbacks {
                    observer: Mutex::new(None),
                    attention: Mutex::new(None),
                    availability: Mutex::new(None),
                },
                author: Mutex::new(None),
                fetch_counter: AtomicUsize::new(0),
            }),
        }
    }

    pub fn snapshot(&self) -> EngineSnapshot {
        let last = self.inner.last_account.lock().unwrap().clone();
        let status = match &last {
            Some(account) => self
                .inner
                .slots
                .lock()
                .unwrap()
                .get(account)
                .map(|slot| *slot.status.lock().unwrap())
                .unwrap_or(EngineStatus::Stopped),
            None => EngineStatus::Stopped,
        };
        EngineSnapshot {
            status,
            account_id: last,
        }
    }

    pub fn set_observer(&self, observer: Option<ObserverFn>) {
        *self.inner.callbacks.observer.lock().unwrap() = observer;
    }
    pub fn set_attention_handler(&self, handler: Option<AttentionFn>) {
        *self.inner.callbacks.attention.lock().unwrap() = handler;
    }
    pub fn set_availability_handler(&self, handler: Option<AvailabilityFn>) {
        *self.inner.callbacks.availability.lock().unwrap() = handler;
    }
    pub fn allow_attention(&self) {
        self.inner.suppressed.store(false, Ordering::SeqCst);
    }
    pub fn dismiss_attention(&self, account_id: &str) {
        self.inner.suppressed.store(true, Ordering::SeqCst);
        self.hide_with(account_id, false);
        self.inner.emit_attention(AccessEvent::Closed {
            account_id: account_id.to_string(),
        });
    }
    pub fn require_attention(&self, account_id: &str, kind: InteractionKind, target: AccessTarget) {
        if !self.inner.suppressed.load(Ordering::SeqCst) {
            self.inner.emit_attention(AccessEvent::Required {
                account_id: account_id.to_string(),
                kind,
                target,
            });
        }
    }
    pub fn set_interaction(&self, kind: Option<InteractionKind>) {
        self.inner.set_interaction(kind);
    }
    pub fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError> {
        self.inner.assert_available(account_id, operation)
    }
    pub fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        self.inner.recovery(account_id)
    }
    pub fn recovery_target(&self, account_id: &str) -> Option<AccessTarget> {
        self.inner.recovery_target(account_id)
    }
    pub fn cancel_recovery(&self, account_id: &str) {
        self.inner.cancel_recovery(account_id);
    }
    pub fn release(&self) {
        self.inner.release_all(true);
    }
    pub fn request(
        &self,
        account_id: &str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'_, Result<Value, AppError>> {
        let inner = self.inner.clone();
        let account = account_id.to_string();
        Box::pin(async move {
            EngineInner::request(&inner, &account, operation, parameters, options).await
        })
    }
    pub fn request_default(
        &self,
        account_id: &str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
    ) -> BoxFuture<'_, Result<Value, AppError>> {
        self.request(account_id, operation, parameters, RequestOptions::default())
    }
    pub async fn show(&self, account_id: &str) -> Result<(), AppError> {
        self.inner.show(account_id).await
    }
    pub fn hide(&self, account_id: &str) {
        self.hide_with(account_id, true);
    }
    pub fn hide_with(&self, account_id: &str, verified: bool) {
        self.inner.hide(account_id, verified);
    }
    pub async fn page_state(&self, account_id: &str) -> PageState {
        self.inner.page_state(account_id).await
    }
    pub async fn logout(&self, account_id: &str) -> Result<(), AppError> {
        self.inner.logout(account_id).await
    }
    pub async fn purge_account(&self, account_id: &str) -> Result<(), AppError> {
        self.inner.purge_account(account_id).await
    }
    pub async fn clear_caches(&self, account_id: &str) -> Result<(), AppError> {
        self.inner.clear_caches(account_id).await
    }
    pub fn open_author_profile(
        &self,
        account_id: &str,
        author_id: Option<&str>,
        author_url: Option<&str>,
    ) -> BoxFuture<'_, Result<(), AppError>> {
        let inner = self.inner.clone();
        let account = account_id.to_string();
        let author_id = author_id.map(str::to_string);
        let author_url = author_url.map(str::to_string);
        Box::pin(async move {
            inner
                .open_author_profile(&account, author_id.as_deref(), author_url.as_deref())
                .await
        })
    }
    pub fn fetch_bytes(
        &self,
        account_id: &str,
        url: &str,
    ) -> BoxFuture<'_, Result<BytesResponse, AppError>> {
        let inner = self.inner.clone();
        let account = account_id.to_string();
        let url = url.to_string();
        Box::pin(async move { inner.fetch_bytes(&account, &url).await })
    }
    pub async fn eval_in_page(&self, account_id: &str, script: &str) -> Result<Value, AppError> {
        let inner = self.inner.clone();
        inner.eval_in_page(account_id, script).await
    }
}

impl Engine for DouyinEngine {
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError> {
        DouyinEngine::assert_available(self, account_id, operation)
    }
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        DouyinEngine::recovery(self, account_id)
    }
    fn request<'a>(
        &'a self,
        account_id: &'a str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> BoxFuture<'a, Result<Value, AppError>> {
        DouyinEngine::request(self, account_id, operation, parameters, options)
    }
    fn fetch_bytes<'a>(
        &'a self,
        account_id: &'a str,
        url: &'a str,
    ) -> BoxFuture<'a, Result<BytesResponse, AppError>> {
        DouyinEngine::fetch_bytes(self, account_id, url)
    }
}

impl AuthHost for DouyinEngine {
    fn show<'a>(&'a self, account_id: &'a str) -> AuthBoxFuture<'a, Result<(), AppError>> {
        Box::pin(async move { DouyinEngine::show(self, account_id).await })
    }
    fn hide(&self, account_id: &str) {
        DouyinEngine::hide(self, account_id);
    }
    fn set_interaction(&self, kind: Option<InteractionKind>) {
        DouyinEngine::set_interaction(self, kind);
    }
    fn page_state<'a>(&'a self, account_id: &'a str) -> AuthBoxFuture<'a, PageState> {
        Box::pin(async move { DouyinEngine::page_state(self, account_id).await })
    }
    fn cancel_recovery(&self, account_id: &str) {
        DouyinEngine::cancel_recovery(self, account_id);
    }
}

fn validate_account_id(account_id: &str) -> Result<(), AppError> {
    if account_id.is_empty()
        || account_id.len() > 100
        || !account_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(AppError::new("INVALID_INPUT", "账号标识无效。"));
    }
    Ok(())
}

fn timeout_message(operation: Operation) -> &'static str {
    if operation == Operation::SelfProfile {
        "登录核验超时：抖音身份接口在 12 秒内没有响应，请确认已登录、完成验证并检查网络。"
    } else {
        "接口响应超时，请检查登录、网络或人工验证。"
    }
}

fn abort_page(host: &Arc<dyn PageHost>) {
    let host = host.clone();
    tokio::spawn(async move {
        let _ = host.eval(ABORT_SCRIPT).await;
    });
}

async fn wait_cancelled(rx: &mut watch::Receiver<Option<AppError>>) -> AppError {
    loop {
        if let Some(error) = rx.borrow().clone() {
            return error;
        }
        if rx.changed().await.is_err() {
            return AppError::new("CANCELLED", "请求已停止，未推进采集断点。");
        }
    }
}

struct RequestTracker {
    started: i64,
    summary: Map<String, Value>,
    status: Option<i64>,
    code: Option<String>,
    failure_message: Option<String>,
}

impl RequestTracker {
    fn new(started: i64) -> Self {
        let mut summary = Map::new();
        summary.insert("responseType".into(), Value::String("no-response".into()));
        Self {
            started,
            summary,
            status: None,
            code: None,
            failure_message: None,
        }
    }
}

impl EngineInner {
    fn spawn<F>(&self, future: F)
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if let Some(handle) = &self.runtime {
            handle.spawn(future);
        } else if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(future);
        }
    }
    fn slot(&self, account_id: &str) -> Result<Arc<AccountSlot>, AppError> {
        validate_account_id(account_id)?;
        let mut slots = self.slots.lock().unwrap();
        if let Some(slot) = slots.get(account_id) {
            return Ok(slot.clone());
        }
        let slot = Arc::new(AccountSlot::new(
            account_id,
            profile_dir_for(&self.config.user_data_dir, account_id),
        ));
        slots.insert(account_id.to_string(), slot.clone());
        Ok(slot)
    }
    fn touch_account(&self, account_id: &str) {
        *self.last_account.lock().unwrap() = Some(account_id.to_string());
    }
    fn update_status(&self, slot: &AccountSlot, status: EngineStatus) {
        *slot.status.lock().unwrap() = status;
        (self.changed)();
    }
    fn emit_attention(&self, event: AccessEvent) {
        let handler = self.callbacks.attention.lock().unwrap().clone();
        if let Some(handler) = handler {
            handler(event);
        }
    }
    fn emit_availability(&self, account_id: &str, work_id: &str, available: bool) {
        let handler = self.callbacks.availability.lock().unwrap().clone();
        if let Some(handler) = handler {
            handler(account_id, work_id, available);
        }
    }
    fn emit_observer(&self, account_id: &str, event: Value) {
        let handler = self.callbacks.observer.lock().unwrap().clone();
        if let Some(handler) = handler {
            handler(account_id, event);
        }
    }
    fn assert_available(&self, account_id: &str, operation: Operation) -> Result<(), AppError> {
        self.recovery
            .lock()
            .unwrap()
            .assert_ready(account_id, operation.as_str())
    }
    fn recovery(&self, account_id: &str) -> Vec<RecoveryState> {
        self.recovery.lock().unwrap().snapshot(account_id)
    }
    fn recovery_target(&self, account_id: &str) -> Option<AccessTarget> {
        let slot = self.slots.lock().unwrap().get(account_id).cloned()?;
        let target = slot.failed_target.lock().unwrap().clone();
        target
    }
    fn cancel_recovery(&self, account_id: &str) {
        let slot = self.slots.lock().unwrap().get(account_id).cloned();
        if let Some(slot) = slot {
            if slot.recovery_request.load(Ordering::SeqCst) {
                self.cancel_request(
                    &slot,
                    AppError::new("CANCELLED", "登录态已变化，重新核验当前身份。"),
                );
            }
        }
    }
    fn cancel_request(&self, slot: &AccountSlot, error: AppError) {
        if let Some(sender) = slot.cancel.lock().unwrap().as_ref() {
            if sender.borrow().is_none() {
                let _ = sender.send(Some(error));
            }
        }
    }
    fn set_interaction(&self, kind: Option<InteractionKind>) {
        let last = self.last_account.lock().unwrap().clone();
        if let Some(account) = last {
            let slot = self.slots.lock().unwrap().get(&account).cloned();
            if let Some(slot) = slot {
                *slot.interaction.lock().unwrap() = kind;
            }
        }
    }
    fn host_matches(slot: &AccountSlot, host: &Arc<dyn PageHost>) -> bool {
        slot.host
            .lock()
            .unwrap()
            .as_ref()
            .map(|current| Arc::ptr_eq(current, host))
            .unwrap_or(false)
    }
    fn spawn_handle<F>(&self, future: F) -> tokio::task::JoinHandle<()>
    where
        F: std::future::Future<Output = ()> + Send + 'static,
    {
        if let Some(handle) = &self.runtime {
            handle.spawn(future)
        } else {
            tokio::spawn(future)
        }
    }
    fn disarm_idle(&self, slot: &AccountSlot) {
        if let Some(handle) = slot.idle_task.lock().unwrap().take() {
            handle.abort();
        }
    }
    fn arm_idle(self: &Arc<Self>, slot: &Arc<AccountSlot>) {
        self.disarm_idle(slot);
        let delay = self.config.idle_release_ms;
        if delay == 0 {
            return;
        }
        let weak = Arc::downgrade(self);
        let weak_slot: Weak<AccountSlot> = Arc::downgrade(slot);
        let handle = self.spawn_handle(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            let (Some(engine), Some(slot)) = (weak.upgrade(), weak_slot.upgrade()) else {
                return;
            };
            let host = slot.host.lock().unwrap().clone();
            if let Some(host) = host {
                if !host.is_visible() {
                    engine.release_slot(&slot.account_id, true);
                }
            }
        });
        *slot.idle_task.lock().unwrap() = Some(handle);
    }
    fn abort_slot_tasks(&self, slot: &AccountSlot) {
        self.disarm_idle(slot);
        if let Some(handle) = slot.watcher_task.lock().unwrap().take() {
            handle.abort();
        }
    }
    fn close_host(&self, slot: &AccountSlot, notify: bool) {
        self.abort_slot_tasks(slot);
        slot.generation.fetch_add(1, Ordering::SeqCst);
        let host = slot.host.lock().unwrap().take();
        *slot.interaction.lock().unwrap() = None;
        *slot.operation.lock().unwrap() = None;
        *slot.target.lock().unwrap() = AccessTarget::self_target();
        *slot.failed_target.lock().unwrap() = None;
        *slot.load_error.lock().unwrap() = None;
        slot.document_committed.store(false, Ordering::SeqCst);
        slot.recovery_request.store(false, Ordering::SeqCst);
        slot.challenge_seen.store(false, Ordering::SeqCst);
        slot.credentials.lock().unwrap().clear();
        if let Some(host) = host {
            host.close();
        }
        self.update_status(slot, EngineStatus::Stopped);
        {
            let mut last = self.last_account.lock().unwrap();
            if last.as_deref() == Some(slot.account_id.as_str()) {
                *last = None;
            }
        }
        if notify {
            self.emit_attention(AccessEvent::Closed {
                account_id: slot.account_id.clone(),
            });
        }
    }
    fn release_slot(&self, account_id: &str, notify: bool) {
        let slot = self.slots.lock().unwrap().get(account_id).cloned();
        if let Some(slot) = slot {
            self.cancel_request(
                &slot,
                AppError::new("CANCELLED", "请求已停止，未推进采集断点。"),
            );
            self.close_host(&slot, notify);
        }
    }
    fn release_all(&self, notify: bool) {
        let accounts: Vec<String> = self.slots.lock().unwrap().keys().cloned().collect();
        for account in accounts {
            self.release_slot(&account, notify);
        }
        let author = self.author.lock().unwrap().take();
        if let Some(author) = author {
            author.host.close();
        }
    }
    async fn eval_page_state(&self, _slot: &AccountSlot, host: &Arc<dyn PageHost>) -> PageState {
        let timeout = Duration::from_millis(self.config.probe_page_state_timeout_ms.max(1));
        let result = tokio::time::timeout(timeout, host.eval(page_state_script())).await;
        match result {
            Ok(Ok(value)) => crate::page_state::parse_page_state(&value),
            _ => PageState::not_ready(),
        }
    }
    async fn page_state(&self, account_id: &str) -> PageState {
        let slot = self.slots.lock().unwrap().get(account_id).cloned();
        let Some(slot) = slot else {
            return PageState::not_ready();
        };
        let host = slot.host.lock().unwrap().clone();
        let Some(host) = host else {
            return PageState::not_ready();
        };
        if host.is_closed()
            || !slot.document_committed.load(Ordering::SeqCst)
            || !allowed_page(&host.current_url())
        {
            return PageState::not_ready();
        }
        let generation = slot.generation.load(Ordering::SeqCst);
        let state = self.eval_page_state(&slot, &host).await;
        if !Self::host_matches(&slot, &host) || slot.generation.load(Ordering::SeqCst) != generation
        {
            return PageState::not_ready();
        }
        state
    }
    fn start_watcher(self: &Arc<Self>, slot: &Arc<AccountSlot>, host: Arc<dyn PageHost>) {
        if let Some(handle) = slot.watcher_task.lock().unwrap().take() {
            handle.abort();
        }
        let interval = self.config.watch_interval_ms.max(1);
        let weak = Arc::downgrade(self);
        let weak_slot: Weak<AccountSlot> = Arc::downgrade(slot);
        let handle = self.spawn_handle(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(interval)).await;
                let (Some(engine), Some(slot)) = (weak.upgrade(), weak_slot.upgrade()) else {
                    break;
                };
                if host.is_closed() {
                    break;
                }
                let state = engine.eval_page_state(&slot, &host).await;
                if host.is_closed() {
                    break;
                }
                let still_ready = slot.document_committed.load(Ordering::SeqCst);
                if !still_ready {
                    continue;
                }
                if state.ready && state.captcha {
                    if !slot.challenge_seen.swap(true, Ordering::SeqCst) {
                        let operation = *slot.operation.lock().unwrap();
                        if let Some(operation) = operation {
                            if !operation.is_write() {
                                engine.cancel_request(
                                    &slot,
                                    AppError::new(
                                        "VERIFICATION_REQUIRED",
                                        "检测到安全验证，已保留进度；请在抖音窗口完成验证。",
                                    ),
                                );
                            }
                        }
                        let target = slot.target.lock().unwrap().clone();
                        if !engine.suppressed.load(Ordering::SeqCst) {
                            engine.emit_attention(AccessEvent::Required {
                                account_id: slot.account_id.clone(),
                                kind: InteractionKind::Verification,
                                target,
                            });
                        }
                    }
                } else if state.ready && !state.captcha {
                    slot.challenge_seen.store(false, Ordering::SeqCst);
                }
            }
        });
        *slot.watcher_task.lock().unwrap() = Some(handle);
    }
    async fn ensure_slot(
        self: &Arc<Self>,
        account_id: &str,
        slot: &Arc<AccountSlot>,
    ) -> Result<Arc<dyn PageHost>, AppError> {
        self.disarm_idle(slot);
        self.touch_account(account_id);
        {
            let host = slot.host.lock().unwrap().clone();
            let failed = *slot.status.lock().unwrap() == EngineStatus::Failed
                || slot.load_error.lock().unwrap().is_some();
            if let Some(host) = host {
                if !host.is_closed() && !failed {
                    return Ok(host);
                }
            }
        }
        let _guard = slot.ensure_lock.lock().await;
        {
            let host = slot.host.lock().unwrap().clone();
            let failed = *slot.status.lock().unwrap() == EngineStatus::Failed
                || slot.load_error.lock().unwrap().is_some();
            if let Some(host) = host {
                if !host.is_closed() && !failed {
                    return Ok(host);
                }
            }
        }
        if slot.host.lock().unwrap().is_some() {
            self.close_host(slot, false);
        }
        let host = match self
            .factory
            .create(account_id, &slot.profile_dir, HostKind::Account)
            .await
        {
            Ok(host) => host,
            Err(error) => {
                self.update_status(slot, EngineStatus::Failed);
                return Err(error);
            }
        };
        *slot.host.lock().unwrap() = Some(host.clone());
        slot.document_committed.store(false, Ordering::SeqCst);
        *slot.load_error.lock().unwrap() = None;
        *slot.credentials.lock().unwrap() = HashMap::new();
        slot.challenge_seen.store(false, Ordering::SeqCst);

        let weak = Arc::downgrade(self);
        let account_for_events = account_id.to_string();
        let host_weak = Arc::downgrade(&host);
        host.set_event_handler(Arc::new(move |event| {
            let (Some(engine), Some(event_host)) = (weak.upgrade(), host_weak.upgrade()) else {
                return;
            };
            engine.handle_page_event(&account_for_events, &event_host, event);
        }));
        self.update_status(slot, EngineStatus::Starting);
        if let Err(error) = host.load(DOUYIN_HOME_URL).await {
            self.update_status(slot, EngineStatus::Failed);
            return Err(error);
        }
        let deadline = tokio::time::Instant::now()
            + Duration::from_millis(self.config.page_ready_timeout_ms.max(1));
        loop {
            if let Some(error) = slot.load_error.lock().unwrap().clone() {
                return Err(error);
            }
            if host.is_closed() || !Self::host_matches(slot, &host) {
                return Err(AppError::new("CANCELLED", "页面初始化已取消。"));
            }
            let state = self.eval_page_state(slot, &host).await;
            if state.ready && allowed_page(&host.current_url()) {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                self.update_status(slot, EngineStatus::Failed);
                return Err(AppError::new(
                    "BROWSER_NOT_READY",
                    "抖音页面加载超时，请打开窗口检查网络后重试。",
                ));
            }
            tokio::time::sleep(Duration::from_millis(self.config.page_ready_poll_ms.max(1))).await;
        }
        slot.document_committed.store(true, Ordering::SeqCst);
        let status = if host.is_visible() {
            EngineStatus::Visible
        } else {
            EngineStatus::Ready
        };
        self.update_status(slot, status);
        self.start_watcher(slot, host.clone());
        self.arm_idle(slot);
        Ok(host)
    }
    async fn show(self: &Arc<Self>, account_id: &str) -> Result<(), AppError> {
        let slot = self.slot(account_id)?;
        self.touch_account(account_id);
        self.ensure_slot(account_id, &slot).await?;
        self.hide_show_inner(&slot, true);
        self.update_status(&slot, EngineStatus::Visible);
        Ok(())
    }
    fn hide_show_inner(&self, slot: &AccountSlot, show: bool) {
        if let Some(host) = slot.host.lock().unwrap().clone() {
            if !host.is_closed() {
                if show {
                    host.show();
                    host.focus();
                } else {
                    host.hide();
                }
            }
        }
    }
    fn hide(self: &Arc<Self>, account_id: &str, verified: bool) {
        let slot = self.slots.lock().unwrap().get(account_id).cloned();
        let Some(slot) = slot else {
            return;
        };
        let host = slot.host.lock().unwrap().clone();
        let Some(host) = host else {
            return;
        };
        if host.is_closed() {
            return;
        }
        if verified {
            *slot.failed_target.lock().unwrap() = None;
        }
        let quiet = host.clone();
        self.spawn(async move {
            let _ = quiet.eval(QUIET_MEDIA_SCRIPT).await;
        });
        host.hide();
        let status = *slot.status.lock().unwrap();
        if status != EngineStatus::Failed {
            self.update_status(&slot, EngineStatus::Ready);
        }
        self.arm_idle(&slot);
    }
    async fn logout(&self, account_id: &str) -> Result<(), AppError> {
        let slot = self.slot(account_id)?;
        let host = slot.host.lock().unwrap().clone();
        let result = match host {
            Some(host) if !host.is_closed() => host.clear_data().await.map_err(|_| ()),
            _ => {
                let dir = &slot.profile_dir;
                if dir.exists() {
                    std::fs::remove_dir_all(dir).map_err(|_| ())
                } else {
                    Ok(())
                }
            }
        };
        slot.credentials.lock().unwrap().clear();
        result.map_err(|_| {
            AppError::new(
                "LOGOUT_FAILED",
                "会话清理未能完成，请重试；本地列表已保留。",
            )
        })
    }
    async fn purge_account(&self, account_id: &str) -> Result<(), AppError> {
        let slot = self.slot(account_id)?;
        self.release_slot(account_id, false);
        let dir = slot.profile_dir.clone();
        let mut error = false;
        if dir.exists() {
            if std::fs::remove_dir_all(&dir).is_err() {
                error = true;
            }
        }
        self.slots.lock().unwrap().remove(account_id);
        if error {
            return Err(AppError::new(
                "ACCOUNT_SESSION_PURGE_FAILED",
                "账号会话或缓存清理未完成，本地账号记录仍保留，请稍后重试。",
            ));
        }
        Ok(())
    }
    async fn clear_caches(&self, account_id: &str) -> Result<(), AppError> {
        let slot = self.slots.lock().unwrap().get(account_id).cloned();
        let Some(slot) = slot else {
            return Ok(());
        };
        let host = slot.host.lock().unwrap().clone();
        if let Some(host) = host {
            if !host.is_closed() {
                host.clear_cache().await.map_err(|_| {
                    AppError::new(
                        "CACHE_CLEAR_FAILED",
                        "缓存未能完整清理，请稍后重试；本地数据和登录凭据未主动清理。",
                    )
                })?;
            }
        }
        Ok(())
    }
    async fn open_author_profile(
        self: &Arc<Self>,
        account_id: &str,
        author_id: Option<&str>,
        author_url: Option<&str>,
    ) -> Result<(), AppError> {
        validate_account_id(account_id)?;
        let target = author_url
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| {
                author_id
                    .filter(|id| {
                        (8..=200).contains(&id.len())
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    })
                    .map(|id| format!("https://www.douyin.com/user/{id}"))
            })
            .unwrap_or_default();
        if !author_profile_page(&target) {
            return Err(AppError::new("INVALID_INPUT", "作者主页地址无效。"));
        }
        let existing = {
            let author = self.author.lock().unwrap();
            author.as_ref().and_then(|current| {
                if current.account_id == account_id && !current.host.is_closed() {
                    Some((current.host.clone(), current.target == target))
                } else {
                    None
                }
            })
        };
        if let Some((host, same_target)) = existing {
            host.show();
            host.focus();
            if same_target {
                return Ok(());
            }
            {
                let mut author = self.author.lock().unwrap();
                if let Some(current) = author.as_mut() {
                    if Arc::ptr_eq(&current.host, &host) {
                        current.target = target.clone();
                    }
                }
            }
            return match host.load(&target).await {
                Ok(()) => Ok(()),
                Err(_) => {
                    let mut author = self.author.lock().unwrap();
                    let matches = author
                        .as_ref()
                        .map(|a| {
                            a.account_id == account_id
                                && a.target == target
                                && Arc::ptr_eq(&a.host, &host)
                        })
                        .unwrap_or(false);
                    if matches {
                        let removed = author.take();
                        drop(author);
                        if let Some(removed) = removed {
                            removed.host.close();
                        }
                        Err(AppError::new(
                            "OPEN_BROWSER_FAILED",
                            "无法打开作者主页，请稍后重试。",
                        ))
                    } else {
                        Ok(())
                    }
                }
            };
        }
        let old = self.author.lock().unwrap().take();
        if let Some(old) = old {
            old.host.close();
        }
        let profile_dir = profile_dir_for(&self.config.user_data_dir, account_id);
        let host = self
            .factory
            .create(account_id, &profile_dir, HostKind::Author)
            .await
            .map_err(|_| AppError::new("OPEN_BROWSER_FAILED", "无法打开作者主页，请稍后重试。"))?;
        {
            let mut author = self.author.lock().unwrap();
            *author = Some(AuthorSlot {
                account_id: account_id.to_string(),
                target: target.clone(),
                host: host.clone(),
            });
        }
        if host.load(&target).await.is_err() {
            let mut author = self.author.lock().unwrap();
            let matches = author
                .as_ref()
                .map(|a| {
                    a.account_id == account_id && a.target == target && Arc::ptr_eq(&a.host, &host)
                })
                .unwrap_or(false);
            if matches {
                let removed = author.take();
                drop(author);
                if let Some(removed) = removed {
                    removed.host.close();
                }
                return Err(AppError::new(
                    "OPEN_BROWSER_FAILED",
                    "无法打开作者主页，请稍后重试。",
                ));
            }
            return Ok(());
        }
        let still = {
            let author = self.author.lock().unwrap();
            author
                .as_ref()
                .map(|a| {
                    a.account_id == account_id && a.target == target && Arc::ptr_eq(&a.host, &host)
                })
                .unwrap_or(false)
        };
        if still {
            host.show();
        }
        Ok(())
    }
    fn handle_page_event(
        self: &Arc<Self>,
        account_id: &str,
        host: &Arc<dyn PageHost>,
        event: PageEvent,
    ) {
        let slot = self.slots.lock().unwrap().get(account_id).cloned();
        let Some(slot) = slot else {
            return;
        };
        if !Self::host_matches(&slot, host) {
            return;
        }
        match event {
            PageEvent::NavigationStarted { main_frame } => {
                if main_frame {
                    slot.document_committed.store(false, Ordering::SeqCst);
                    slot.generation.fetch_add(1, Ordering::SeqCst);
                    if slot.operation.lock().unwrap().is_some() {
                        self.cancel_request(
                            &slot,
                            AppError::new("PAGE_CHANGED", "抖音页面发生导航，本次响应已丢弃。"),
                        );
                    }
                }
            }
            PageEvent::Navigated { url, status } => {
                if status >= 500 {
                    let error = AppError::new(
                        "BROWSER_NOT_READY",
                        format!("抖音页面加载失败（HTTP {status}），请检查网络后重新打开。"),
                    )
                    .with_rule("http.error");
                    self.fail_slot_event(&slot, error);
                } else {
                    slot.document_committed
                        .store(allowed_page(&url), Ordering::SeqCst);
                }
            }
            PageEvent::LoadFailed {
                code,
                description,
                main_frame,
            } => {
                if !main_frame || code == -3 {
                    return;
                }
                let name = if regex_error_code(&description) {
                    description
                } else {
                    "ERR_UNKNOWN".to_string()
                };
                let error = AppError::new(
                    "BROWSER_NOT_READY",
                    format!("抖音页面加载失败（{name}，{code}），请检查网络或代理后重新打开。"),
                )
                .with_rule("transport.network");
                self.fail_slot_event(&slot, error);
            }
            PageEvent::Crashed { reason, exit_code } => {
                let error = AppError::new(
                    "BROWSER_CRASHED",
                    format!(
                        "抖音页面进程意外停止（{reason}，退出码 {exit_code}），已保存进度保留；请重新打开窗口。"
                    ),
                );
                self.fail_slot_event(&slot, error);
            }
            PageEvent::DomReady => {
                if *slot.status.lock().unwrap() == EngineStatus::Failed
                    && slot.document_committed.load(Ordering::SeqCst)
                {
                    let status = if host.is_visible() {
                        EngineStatus::Visible
                    } else {
                        EngineStatus::Ready
                    };
                    self.update_status(&slot, status);
                    self.start_watcher(&slot, host.clone());
                }
                let quiet = host.clone();
                self.spawn(async move {
                    let _ = quiet.eval(QUIET_MEDIA_SCRIPT).await;
                });
            }
            PageEvent::Closed => {
                slot.document_committed.store(false, Ordering::SeqCst);
                slot.generation.fetch_add(1, Ordering::SeqCst);
                self.cancel_request(
                    &slot,
                    AppError::new("CANCELLED", "页面已关闭，旧响应已丢弃。"),
                );
                let removed = slot.host.lock().unwrap().take();
                if let Some(removed) = removed {
                    removed.close();
                }
                self.abort_slot_tasks(&slot);
                self.update_status(&slot, EngineStatus::Stopped);
                self.emit_attention(AccessEvent::Closed {
                    account_id: account_id.to_string(),
                });
            }
            PageEvent::CookieChanged {
                name,
                value,
                domain,
                removed,
            } => {
                if *slot.interaction.lock().unwrap() != Some(InteractionKind::Login) || removed {
                    return;
                }
                if ![
                    "sessionid",
                    "sessionid_ss",
                    "sid_guard",
                    "uid_tt",
                    "uid_tt_ss",
                ]
                .contains(&name.as_str())
                {
                    return;
                }
                let normalized = domain.trim_start_matches('.').to_ascii_lowercase();
                if normalized != "douyin.com" && !normalized.ends_with(".douyin.com") {
                    return;
                }
                let mut credentials = slot.credentials.lock().unwrap();
                if credentials.get(&name).map(String::as_str) == Some(value.as_str()) {
                    return;
                }
                credentials.insert(name, value);
                drop(credentials);
                self.emit_attention(AccessEvent::Changed {
                    account_id: account_id.to_string(),
                });
            }
        }
    }
    fn fail_slot_event(&self, slot: &AccountSlot, error: AppError) {
        let mut load_error = slot.load_error.lock().unwrap();
        if load_error.is_none() {
            *load_error = Some(error.clone());
        }
        drop(load_error);
        slot.document_committed.store(false, Ordering::SeqCst);
        self.update_status(slot, EngineStatus::Failed);
        let mut event = Map::new();
        event.insert("kind".into(), json!("engine"));
        event.insert("message".into(), json!(error.message));
        event.insert("code".into(), json!(error.code));
        if let Some(rule) = failure_rule(&error) {
            event.insert("rule".into(), json!(rule));
        }
        self.emit_observer(&slot.account_id, Value::Object(event));
        self.cancel_request(slot, error);
    }
    fn emit_request_event(
        &self,
        account_id: &str,
        operation: Operation,
        parameters: &BTreeMap<String, String>,
        tracker: &RequestTracker,
    ) {
        let mut event = Map::new();
        event.insert("kind".into(), json!("request"));
        event.insert(
            "message".into(),
            json!(tracker
                .failure_message
                .clone()
                .unwrap_or_else(|| "接口已返回".to_string())),
        );
        let label = if operation == Operation::FavoriteFolderCreate
            && parameters.get("action").map(String::as_str) == Some("0")
        {
            "favoriteFolderRenameCloud".to_string()
        } else if operation == Operation::FavoriteFolderCreate
            && parameters.get("action").map(String::as_str) == Some("2")
        {
            "favoriteFolderDeleteCloud".to_string()
        } else {
            operation.as_str().to_string()
        };
        event.insert("operation".into(), json!(label));
        for (key, value) in &tracker.summary {
            event.insert(key.clone(), value.clone());
        }
        if let Some(status) = tracker.status {
            event.insert("status".into(), json!(status));
        }
        if let Some(code) = &tracker.code {
            event.insert("code".into(), json!(code));
        }
        event.insert(
            "durationMs".into(),
            json!((now_ms() - tracker.started).max(0)),
        );
        self.emit_observer(account_id, Value::Object(event));
    }
    async fn request(
        self: &Arc<Self>,
        account_id: &str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
        options: RequestOptions,
    ) -> Result<Value, AppError> {
        self.assert_available(account_id, operation)?;
        let slot = self.slot(account_id)?;
        let _lane = slot.lane.lock().await;
        self.touch_account(account_id);
        let started = now_ms();
        let mut tracker = RequestTracker::new(started);
        let (cancel_tx, mut cancel_rx) = watch::channel::<Option<AppError>>(None);
        *slot.cancel.lock().unwrap() = Some(cancel_tx);
        slot.recovery_request
            .store(options.recovery, Ordering::SeqCst);
        let detail_work_id = if operation == Operation::Detail {
            parameters
                .get("aweme_id")
                .filter(|id| (1..=30).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
                .cloned()
        } else {
            None
        };
        let result = self
            .request_core(
                &slot,
                account_id,
                operation,
                &parameters,
                options,
                &mut tracker,
                &mut cancel_rx,
            )
            .await;
        let final_result = match result {
            Ok(data) => Ok(data),
            Err(mut failure) => {
                let original_code = failure.code;
                if !["CANCELLED", "BROWSER_CRASHED", "PAGE_CHANGED"].contains(&original_code) {
                    if original_code != "VERIFICATION_REQUIRED"
                        && self.page_state(account_id).await.captcha
                    {
                        failure = AppError::new(
                            "VERIFICATION_REQUIRED",
                            "检测到安全验证，请在抖音窗口完成后继续。",
                        );
                    }
                    let failure_code = failure.code;
                    if !options.recovery && failure_code != "CONTENT_UNAVAILABLE" {
                        let interaction = *slot.interaction.lock().unwrap();
                        let failed_operation = slot
                            .failed_target
                            .lock()
                            .unwrap()
                            .as_ref()
                            .map(|target| target.operation);
                        if interaction.is_none()
                            || failed_operation.is_none()
                            || failed_operation == Some(Operation::SelfProfile)
                        {
                            let target = slot.target.lock().unwrap().clone();
                            *slot.failed_target.lock().unwrap() = Some(target);
                        }
                    }
                    if !options.recovery
                        && ["AUTH_REQUIRED", "VERIFICATION_REQUIRED"].contains(&failure_code)
                    {
                        let kind = if failure_code == "AUTH_REQUIRED" {
                            InteractionKind::Login
                        } else {
                            InteractionKind::Verification
                        };
                        let target = slot.target.lock().unwrap().clone();
                        if !self.suppressed.load(Ordering::SeqCst) {
                            self.emit_attention(AccessEvent::Required {
                                account_id: account_id.to_string(),
                                kind,
                                target,
                            });
                        }
                    }
                }
                let code = failure.code.to_string();
                let waiting =
                    self.recovery
                        .lock()
                        .unwrap()
                        .failure(account_id, operation.as_str(), &code);
                if let Some(waiting) = waiting {
                    failure = failure.clone().with_retry_at(waiting.retry_at);
                }
                let failure_message = failure.message.clone();
                if code == "CONTENT_UNAVAILABLE" {
                    let mut failed = slot.failed_target.lock().unwrap();
                    let clear = failed
                        .as_ref()
                        .map(|target| {
                            target.operation == operation
                                && target.parameters.get("aweme_id") == parameters.get("aweme_id")
                        })
                        .unwrap_or(false);
                    if clear {
                        *failed = None;
                    }
                }
                if let Some(work_id) = &detail_work_id {
                    if code == "CONTENT_UNAVAILABLE" {
                        self.emit_availability(account_id, work_id, false);
                    }
                }
                if let Some(response_type) = failure_response_type(Some(code.as_str())) {
                    tracker
                        .summary
                        .insert("responseType".into(), json!(response_type));
                }
                if let Some(rule) = failure_rule(&failure) {
                    tracker.summary.insert("rule".into(), json!(rule));
                }
                tracker.code = Some(code);
                tracker.failure_message = Some(failure_message);
                Err(failure)
            }
        };
        slot.cancel.lock().unwrap().take();
        *slot.operation.lock().unwrap() = None;
        slot.recovery_request.store(false, Ordering::SeqCst);
        self.arm_idle(&slot);
        let skip_observer = options.recovery
            && options.login_check
            && operation == Operation::SelfProfile
            && matches!(
                tracker.code.as_deref(),
                Some("AUTH_REQUIRED") | Some("API_REJECTED")
            );
        if !skip_observer {
            self.emit_request_event(account_id, operation, &parameters, &tracker);
        }
        final_result
    }
    async fn request_core(
        self: &Arc<Self>,
        slot: &Arc<AccountSlot>,
        account_id: &str,
        operation: Operation,
        parameters: &BTreeMap<String, String>,
        options: RequestOptions,
        tracker: &mut RequestTracker,
        cancel_rx: &mut watch::Receiver<Option<AppError>>,
    ) -> Result<Value, AppError> {
        let ensure_future = self.ensure_slot(account_id, slot);
        let host = tokio::select! {
            biased;
            error = wait_cancelled(cancel_rx) => return Err(error),
            result = ensure_future => result?,
        };
        let target = if operation == Operation::FavoriteFolderCreate {
            let mut params = BTreeMap::new();
            params.insert("cursor".into(), "0".into());
            params.insert("count".into(), "20".into());
            AccessTarget::new(Operation::Folders, params)
        } else if is_write_operation(operation) {
            let mut params = BTreeMap::new();
            params.insert(
                "aweme_id".into(),
                parameters.get("aweme_id").cloned().unwrap_or_default(),
            );
            AccessTarget::new(Operation::Detail, params)
        } else {
            AccessTarget::new(operation, parameters.clone())
        };
        if !options.recovery {
            *slot.target.lock().unwrap() = target.clone();
        }
        let interaction = *slot.interaction.lock().unwrap();
        if !options.recovery {
            if let Some(kind) = interaction {
                if !self.suppressed.load(Ordering::SeqCst) {
                    self.emit_attention(AccessEvent::Required {
                        account_id: account_id.to_string(),
                        kind,
                        target: target.clone(),
                    });
                }
                return Err(AppError::new(
                    if kind == InteractionKind::Login {
                        "AUTH_REQUIRED"
                    } else {
                        "VERIFICATION_REQUIRED"
                    },
                    "请先在抖音窗口完成登录或验证，再手动继续任务。",
                ));
            }
        }
        let before = self.page_state(account_id).await;
        if !before.ready {
            return Err(AppError::new(
                "BROWSER_NOT_READY",
                "抖音页面尚未就绪，请稍候再试。",
            ));
        }
        if before.captcha {
            if !options.recovery && !self.suppressed.load(Ordering::SeqCst) {
                self.emit_attention(AccessEvent::Required {
                    account_id: account_id.to_string(),
                    kind: InteractionKind::Verification,
                    target: target.clone(),
                });
            }
            return Err(AppError::new(
                "VERIFICATION_REQUIRED",
                "检测到安全验证，当前进度未推进，请完成验证后继续。",
            ));
        }
        self.disarm_idle(slot);
        let generation = slot.generation.load(Ordering::SeqCst);
        *slot.operation.lock().unwrap() = Some(operation);

        let max_attempts = self.config.max_attempts.max(1);
        let mut reply: Option<(i64, String)> = None;
        let mut last_transport_error: Option<AppError> = None;
        for attempt in 1..=max_attempts {
            let id = uuid_v4();
            let request = PageRequest::new(
                id.clone(),
                operation,
                parameters.clone(),
                self.config.request_timeout_ms,
            );
            let script = build_engine_script(&request);
            let start_future = host.eval(&script);
            let started = tokio::select! {
                biased;
                error = wait_cancelled(cancel_rx) => {
                    abort_page(&host);
                    return Err(error);
                }
                result = start_future => result,
            };
            if let Err(error) = started {
                let retryable = matches!(error.code, "TIMEOUT" | "NETWORK_ERROR");
                if retryable && attempt < max_attempts {
                    last_transport_error = Some(error);
                    continue;
                }
                return Err(error);
            }
            let deadline = tokio::time::Instant::now()
                + Duration::from_millis(self.config.wall_timeout_ms.max(1));
            enum AttemptResult {
                Reply(i64, String),
                Retry(AppError),
                Fatal(AppError),
            }
            let outcome = loop {
                if tokio::time::Instant::now() >= deadline {
                    abort_page(&host);
                    break AttemptResult::Retry(AppError::new(
                        "TIMEOUT",
                        timeout_message(operation),
                    ));
                }
                let wait = Duration::from_millis(self.config.poll_interval_ms.max(1));
                tokio::select! {
                    biased;
                    error = wait_cancelled(cancel_rx) => {
                        abort_page(&host);
                        return Err(error);
                    }
                    _ = tokio::time::sleep(wait) => {}
                }
                if slot.generation.load(Ordering::SeqCst) != generation {
                    abort_page(&host);
                    return Err(AppError::new(
                        "PAGE_CHANGED",
                        "抖音页面发生导航，本次响应已丢弃。",
                    ));
                }
                if host.is_closed() {
                    return Err(AppError::new(
                        "BROWSER_CRASHED",
                        "抖音页面进程意外停止，已保存进度保留；请重新打开窗口。",
                    ));
                }
                let poll_script = poll_slot_script(&id);
                let polled = tokio::select! {
                    biased;
                    error = wait_cancelled(cancel_rx) => {
                        abort_page(&host);
                        return Err(error);
                    }
                    result = host.eval(&poll_script) => result,
                };
                let value = polled.unwrap_or(Value::Null);
                let Some(map) = value.as_object() else {
                    continue;
                };
                if map.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                    continue;
                }
                if let Some(error_value) = map.get("error").filter(|value| !value.is_null()) {
                    let name = error_value.as_str().unwrap_or("");
                    let error = match name {
                        "TOO_LARGE" => {
                            AppError::new("INVALID_RESPONSE", "接口响应过大，已停止处理。")
                                .with_rule("body.oversized")
                        }
                        "TIMEOUT" => {
                            AppError::new("TIMEOUT", "接口未正常返回，请检查抖音窗口后重试。")
                        }
                        _ => {
                            AppError::new("NETWORK_ERROR", "接口未正常返回，请检查抖音窗口后重试。")
                        }
                    };
                    if matches!(error.code, "TIMEOUT" | "NETWORK_ERROR") {
                        break AttemptResult::Retry(error);
                    }
                    break AttemptResult::Fatal(error);
                }
                let status = map.get("status").and_then(js_safe_int);
                let body = map.get("body").and_then(Value::as_str).map(str::to_string);
                match (status, body) {
                    (Some(status), Some(body)) => break AttemptResult::Reply(status, body),
                    _ => {
                        break AttemptResult::Fatal(AppError::new(
                            "INVALID_RESPONSE",
                            "接口响应格式不正确。",
                        ))
                    }
                }
            };
            {
                let cleanup_host = host.clone();
                let cleanup_script = delete_slot_script(&id);
                tokio::spawn(async move {
                    let _ = cleanup_host.eval(&cleanup_script).await;
                });
            }
            match outcome {
                AttemptResult::Reply(status, body) => {
                    reply = Some((status, body));
                    break;
                }
                AttemptResult::Retry(error) => {
                    if attempt < max_attempts {
                        last_transport_error = Some(error);
                        continue;
                    }
                    return Err(error);
                }
                AttemptResult::Fatal(error) => return Err(error),
            }
        }
        let (status, body) = reply.ok_or_else(|| {
            last_transport_error.unwrap_or_else(|| {
                AppError::new("NETWORK_ERROR", "接口未正常返回，请检查抖音窗口后重试。")
            })
        })?;
        tracker.status = Some(status);
        let summary_value = response_summary(&body, status, Some(operation.as_str()));
        if let Some(map) = summary_value.as_object() {
            tracker.summary = map.clone();
        }
        if !Self::host_matches(slot, &host) {
            return Err(AppError::new(
                "CANCELLED",
                "页面或账号已变化，旧响应已丢弃。",
            ));
        }
        if slot.generation.load(Ordering::SeqCst) != generation {
            return Err(AppError::new(
                "PAGE_CHANGED",
                "抖音页面发生导航，本次响应已丢弃。",
            ));
        }
        let context = ResponseContext {
            operation: Some(operation),
            work_id: parameters.get("aweme_id").cloned(),
            action: parameters.get("action").cloned(),
        };
        let data = parse_response(&body, status, &context)?;
        if operation == Operation::SelfProfile {
            parse_identity(&data)?;
        }
        if operation.is_write() {
            if get(&data, "status_code").map(js_string).as_deref() == Some("0") {
                self.recovery
                    .lock()
                    .unwrap()
                    .success(account_id, operation.as_str());
            }
            return Ok(data);
        }
        let after = self.page_state(account_id).await;
        if !Self::host_matches(slot, &host) {
            return Err(AppError::new("CANCELLED", "账号已变化，旧响应已丢弃。"));
        }
        if slot.generation.load(Ordering::SeqCst) != generation {
            return Err(AppError::new(
                "PAGE_CHANGED",
                "抖音页面已导航，旧响应已丢弃。",
            ));
        }
        if after.captcha {
            if !options.recovery {
                let target = slot.target.lock().unwrap().clone();
                if !self.suppressed.load(Ordering::SeqCst) {
                    self.emit_attention(AccessEvent::Required {
                        account_id: account_id.to_string(),
                        kind: InteractionKind::Verification,
                        target,
                    });
                }
            }
            return Err(AppError::new(
                "VERIFICATION_REQUIRED",
                "检测到安全验证，当前响应未提交，请完成验证后继续。",
            ));
        }
        match operation {
            Operation::Likes => {
                parse_liked_page(&data, true)?;
            }
            Operation::Favorites | Operation::FolderItems => {
                parse_favorites_page(&data, true)?;
            }
            Operation::Folders => {
                parse_favorite_folders(&data, true)?;
            }
            Operation::MixList => {
                parse_mix_list(&data, true)?;
            }
            Operation::MixItems => {
                parse_mix_page(
                    &data,
                    parameters.get("mix_id").map(String::as_str).unwrap_or(""),
                    true,
                )?;
            }
            _ => {}
        }
        if !options.recovery {
            let mut failed = slot.failed_target.lock().unwrap();
            if failed
                .as_ref()
                .map(|t| t.operation == operation)
                .unwrap_or(false)
            {
                *failed = None;
            }
        }
        self.recovery
            .lock()
            .unwrap()
            .success(account_id, operation.as_str());
        if let Some(work_id) = self.detail_work_id(operation, parameters) {
            self.emit_availability(account_id, &work_id, true);
        }
        Ok(data)
    }
    fn detail_work_id(
        &self,
        operation: Operation,
        parameters: &BTreeMap<String, String>,
    ) -> Option<String> {
        if operation != Operation::Detail {
            return None;
        }
        parameters
            .get("aweme_id")
            .filter(|id| (1..=30).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
            .cloned()
    }
    async fn eval_in_page(
        self: &Arc<Self>,
        account_id: &str,
        script: &str,
    ) -> Result<Value, AppError> {
        let slot = self.slot(account_id)?;
        let _lane = slot.lane.lock().await;
        let host = {
            let host = slot.host.lock().unwrap().clone();
            match host {
                Some(host) if !host.is_closed() => host,
                _ => {
                    let ensure_future = self.ensure_slot(account_id, &slot);
                    ensure_future.await?
                }
            }
        };
        host.eval(script).await
    }
    async fn fetch_bytes(
        self: &Arc<Self>,
        account_id: &str,
        url: &str,
    ) -> Result<BytesResponse, AppError> {
        if url.is_empty() || url.encode_utf16().count() > 16_384 {
            return Err(AppError::new("INVALID_INPUT", "媒体地址无效。"));
        }
        let slot = self.slot(account_id)?;
        let _lane = slot.lane.lock().await;
        let host = self.ensure_slot(account_id, &slot).await?;
        let id = format!(
            "fetch-{}",
            self.fetch_counter.fetch_add(1, Ordering::SeqCst)
        );
        let max_bytes = 64usize * 1024 * 1024;
        let payload = json!({ "id": id, "url": url, "maxBytes": max_bytes });
        let script = format!(
            "(() => {{\n\
             const __mylikeFetch = {};\n\
             const slots = (globalThis.__mylike = globalThis.__mylike || {{}});\n\
             const key = __mylikeFetch.id;\n\
             const controller = new AbortController();\n\
             globalThis.__mylikeAbort = () => {{ try {{ controller.abort(); }} catch (e) {{}} slots[key] = {{ id: key, error: 'TIMEOUT' }}; }};\n\
             fetch(__mylikeFetch.url, {{ credentials: 'include', cache: 'no-store', signal: controller.signal }}).then(async (res) => {{\n\
               const buf = new Uint8Array(await res.arrayBuffer());\n\
               if (buf.length > __mylikeFetch.maxBytes) {{ slots[key] = {{ id: key, error: 'TOO_LARGE' }}; return; }}\n\
               let binary = '';\n\
               for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));\n\
               slots[key] = {{ id: key, status: res.status, contentType: res.headers.get('content-type') || null, base64: btoa(binary) }};\n\
             }}).catch(() => {{ slots[key] = {{ id: key, error: 'NETWORK_ERROR' }}; }});\n\
             return 'started';\n\
             }})()",
            serialize_for_script(&payload)
        );
        let started = host.eval(&script).await?;
        if started != Value::String("started".into()) {
            return Err(AppError::new("NETWORK_ERROR", "媒体请求未能启动。"));
        }
        let deadline =
            tokio::time::Instant::now() + Duration::from_millis(self.config.wall_timeout_ms.max(1));
        loop {
            if tokio::time::Instant::now() >= deadline {
                abort_page(&host);
                return Err(AppError::new("TIMEOUT", "媒体请求超时。"));
            }
            tokio::time::sleep(Duration::from_millis(self.config.poll_interval_ms.max(1))).await;
            let poll_script = poll_slot_script(&id);
            let value = host.eval(&poll_script).await.unwrap_or(Value::Null);
            let Some(map) = value.as_object() else {
                continue;
            };
            if map.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                continue;
            }
            if let Some(error_value) = map.get("error").filter(|value| !value.is_null()) {
                return Err(match error_value.as_str().unwrap_or("") {
                    "TOO_LARGE" => AppError::new("INVALID_RESPONSE", "媒体响应过大，已停止处理。")
                        .with_rule("body.oversized"),
                    "TIMEOUT" => AppError::new("TIMEOUT", "媒体请求超时。"),
                    _ => AppError::new("NETWORK_ERROR", "媒体请求未成功，请稍后重试。"),
                });
            }
            let status = map.get("status").and_then(js_safe_int).unwrap_or(0) as u16;
            let content_type = map
                .get("contentType")
                .and_then(Value::as_str)
                .map(str::to_string);
            let encoded = map.get("base64").and_then(Value::as_str).unwrap_or("");
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| AppError::new("INVALID_RESPONSE", "媒体响应格式不正确。"))?;
            if bytes.len() > max_bytes {
                return Err(
                    AppError::new("INVALID_RESPONSE", "媒体响应过大，已停止处理。")
                        .with_rule("body.oversized"),
                );
            }
            return Ok(BytesResponse {
                status,
                content_type,
                bytes,
            });
        }
    }
}

fn regex_error_code(description: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^ERR_[A-Z0-9_]{1,60}$").unwrap());
    re.is_match(description)
}

#[allow(dead_code)]
fn _keep_used() {
    let _ = obj(&Value::Null);
}
