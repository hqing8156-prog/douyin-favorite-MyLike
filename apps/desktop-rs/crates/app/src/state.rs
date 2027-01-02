//! `AppState` — the `Application` fields (`application.ts:160-237`) plus the
//! service graph built from injected ports.

use crate::cover_precache::PrecacheState;
use crate::ports::{
    AppLane, CoverCache, EngineAccounts, EngineAuthHost, EngineCloud, EnginePort, LocalCoverService,
};
use crate::progress::{DrawerImportProgress, ProgressEmitter};
use crate::recovery::MaintenanceTask;
use mylike_core::runtime_events::runtime_event_category;
use mylike_core::{AppError, ResourceOrigin};
use mylike_douyin::authentication::{
    AuthBoxFuture, AuthProbe, AuthRunner, Authentication, CheckFn,
};
use mylike_douyin::page_state::{AccessEvent, AccessTarget, InteractionKind};
use mylike_douyin::{Operation, RequestOptions};
use mylike_services::accounts::{AccountService, ActiveFn, QuiesceFn};
use mylike_services::ai_classifier::{
    AiClassificationProgress, AiClassifier, AiMedia, LlmClient, ProgressFn,
};
use mylike_services::collection::{CollectionPolicy, CollectionService};
use mylike_services::download::DownloadService;
use mylike_services::favorite_actions::FavoriteActions;
use mylike_services::favorites::FavoritesService;
use mylike_services::health::HealthMonitor;
use mylike_services::log_file::LogFile;
use mylike_services::maintenance::DataMaintenance;
use mylike_services::media_cache::MediaCache;
use mylike_services::task::CancelToken;
use mylike_services::traits::{
    Check, Clock, CloudClient, CookieProvider, EventSink, HttpClient, Identity, OsServices,
    PdfPrinter, Store,
};
use mylike_services::unlike::UnlikeService;
use mylike_services::video_transcription::VideoTranscriber;
use mylike_services::BoxFuture;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

/// Runtime identification reported by `diagnostics`.
#[derive(Debug, Clone)]
pub struct RuntimeInfo {
    /// Shell name/version (`electron` in TS, `tauri` here).
    pub shell: String,
    /// Browser engine (`chromium` in TS, WebView2 here).
    pub webview: String,
    /// JS runtime (`node` in TS; the Rust shell has none).
    pub runtime: String,
}

impl Default for RuntimeInfo {
    fn default() -> Self {
        Self {
            shell: "tauri".to_string(),
            webview: "WebView2".to_string(),
            runtime: "n/a".to_string(),
        }
    }
}

/// Static configuration the shell injects.
pub struct AppConfig {
    /// `%APPDATA%\MyLikeElectron` (or `MYLIKE_USER_DATA`).
    pub user_data: PathBuf,
    /// OS downloads directory; `appPreferences.downloadPath` overrides it.
    pub downloads_dir: PathBuf,
    /// `package.json` version.
    pub version: String,
    /// Local resource origin (`mylike://` or `http://mylike.localhost/`).
    pub origin: ResourceOrigin,
    pub packaged: bool,
    /// `hasBundledFolio` — dev builds and e2e ship the reader files.
    pub bundled_folio: Arc<dyn Fn() -> bool + Send + Sync>,
    /// Tauri resource directory (`resource_dir()`), used to discover packaged
    /// native OCR models / `onnxruntime.dll`. `None` in unit tests.
    pub resource_dir: Option<PathBuf>,
    pub collection_policy: CollectionPolicy,
    /// Spacing between un-like writes.
    pub unlike_interval_ms: i64,
    /// `app.quit()` — the update installer schedules work after this process exits.
    pub quit: Arc<dyn Fn() + Send + Sync>,
    pub runtime: RuntimeInfo,
}

impl AppConfig {
    pub fn new(
        user_data: impl Into<PathBuf>,
        downloads_dir: impl Into<PathBuf>,
        version: impl Into<String>,
    ) -> Self {
        Self {
            user_data: user_data.into(),
            downloads_dir: downloads_dir.into(),
            version: version.into(),
            origin: ResourceOrigin::HttpLocalhost,
            packaged: false,
            bundled_folio: Arc::new(|| false),
            resource_dir: None,
            collection_policy: CollectionPolicy::default(),
            unlike_interval_ms: 1_000,
            quit: Arc::new(|| {}),
            runtime: RuntimeInfo::default(),
        }
    }
}

/// Everything the application layer needs from the outside world.
pub struct AppDeps {
    pub store: Arc<dyn Store>,
    pub engine: Arc<dyn EnginePort>,
    pub sink: Arc<dyn EventSink>,
    pub clock: Arc<dyn Clock>,
    pub os: Arc<dyn OsServices>,
    pub http: Arc<dyn HttpClient>,
    pub cookies: Arc<dyn CookieProvider>,
    pub printer: Arc<dyn PdfPrinter>,
    /// `cacheCover` / `cachedCover`; `None` disables cover caching entirely.
    pub covers: Option<Arc<dyn CoverCache>>,
    pub media_cache: Option<Arc<MediaCache>>,
    /// Local video thumbnail queue owned by the shell; `None` in tests.
    pub local_covers: Option<Arc<dyn LocalCoverService>>,
    pub identity: Option<Arc<dyn Identity>>,
    pub config: AppConfig,
}

#[derive(Debug, Clone)]
pub struct AccessCheck {
    pub account_id: String,
    pub operation: String,
    pub at: i64,
}

#[derive(Debug, Clone)]
pub struct CommentScope {
    pub queue_id: String,
    pub revision: i64,
    pub cancelled: bool,
}

#[derive(Debug, Clone)]
pub struct MediaScope {
    pub account_id: String,
    pub work_id: String,
    pub queue_id: Option<String>,
    pub cancelled: bool,
}

/// In-memory writeback state (`favoriteSync`).
#[derive(Debug, Clone)]
pub struct FavoriteSyncState {
    pub account_id: String,
    pub started_at: i64,
    pub progress: Value,
}

/// Background drawer import state (`drawerImport`).
#[derive(Debug, Clone)]
pub struct DrawerImportState {
    pub progress: DrawerImportProgress,
    pub cancel: bool,
}

/// Cached `accounts` + resolved `activeAccountId`.
#[derive(Debug, Clone)]
pub struct ActiveCache {
    pub generation: u64,
    pub accounts: Vec<Value>,
    pub active_id: Option<String>,
}

/// The mutable `Application` fields.
#[derive(Default)]
pub struct MutableState {
    pub closing: bool,
    pub account_action: bool,
    pub busy: bool,
    pub epoch: u64,
    pub library_revision: u64,
    pub media_epoch: u64,
    pub player_visible: bool,
    pub account_generation: u64,
    pub active_cache: Option<ActiveCache>,
    pub access_checks: BTreeMap<String, AccessCheck>,
    pub health_after_auth: BTreeSet<String>,
    /// Bumped after every completed `checkHealth` round so a waiting caller can
    /// reuse it instead of starting a second round (`healthRuns`).
    pub health_generation: BTreeMap<String, u64>,
    pub update_info: Option<Value>,
    pub update_check_generation: u64,
    pub update_download_running: bool,
    pub sense_voice_running: bool,
    pub folio_running: bool,
    pub local_import_running: bool,
    pub favorite_sync: Option<FavoriteSyncState>,
    pub favorite_sync_stop: bool,
    pub favorite_sync_last: Option<Value>,
    /// `perOpMs.value` shared across the batches of one writeback session
    /// (`application.ts::runFavoriteWritebackAuto` / `runFavoriteWritebackBatch`).
    /// Reset to 1500 when a sync or auto session starts.
    pub favorite_writeback_per_op_ms: i64,
    pub drawer_import: Option<DrawerImportState>,
    pub cover_refresh_task: Option<Value>,
    pub cover_refresh: MaintenanceTask,
    pub duration_refresh: MaintenanceTask,
    pub author_id_refresh: MaintenanceTask,
    pub unavailable_refresh: MaintenanceTask,
    pub tail_check: MaintenanceTask,
    pub ai_classification: Option<AiClassificationProgress>,
    pub precache: PrecacheState,
    pub active_comments: Option<CommentScope>,
    pub active_media: Option<MediaScope>,
}

/// [`EventSink`] the services receive: it forwards to the shell sink and keeps
/// the `Application`-level side effects (library revision, runtime events,
/// health observations).
pub struct AppSink {
    outer: Arc<dyn EventSink>,
    store: Arc<dyn Store>,
    state: Arc<Mutex<MutableState>>,
    health: Arc<Mutex<HealthMonitor>>,
    clock: Arc<dyn Clock>,
}

impl AppSink {
    pub(crate) fn new(
        outer: Arc<dyn EventSink>,
        store: Arc<dyn Store>,
        state: Arc<Mutex<MutableState>>,
        health: Arc<Mutex<HealthMonitor>>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            outer,
            store,
            state,
            health,
            clock,
        }
    }

    fn bump_library(&self) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.library_revision += 1;
    }

    fn closing(&self) -> bool {
        self.state.lock().unwrap_or_else(|p| p.into_inner()).closing
    }
}

impl EventSink for AppSink {
    fn changed(&self, committed: bool) {
        if committed {
            self.bump_library();
        }
        self.outer.changed(committed);
    }

    /// `Application.record(accountId, event)`.
    fn record(&self, account_id: &str, event: Value) {
        let closing = self.closing();
        let operation = event
            .get("operation")
            .and_then(Value::as_str)
            .map(str::to_string);
        let code = event
            .get("code")
            .and_then(Value::as_str)
            .map(str::to_string);
        let rule = event
            .get("rule")
            .and_then(Value::as_str)
            .map(str::to_string);
        if !closing {
            if let Some(operation) = &operation {
                if operation != "self" || code.is_some() {
                    self.health
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .observe(
                            account_id,
                            operation,
                            code.as_deref(),
                            None,
                            false,
                            rule.as_deref(),
                        );
                }
            }
            self.outer.changed(false);
        }
        if closing || runtime_event_category(&event).is_none() {
            return;
        }
        let input = json!({ "accountId": account_id, "event": event });
        match self.store.call("appendRuntimeEvent", input) {
            Ok(_) => self.outer.changed(false),
            Err(error) => self.outer.log(&format!(
                "[MyLike] Runtime record could not be saved: {}",
                error.code
            )),
        }
    }

    fn emit(&self, channel: &str, payload: Value) {
        self.outer.emit(channel, payload);
    }

    fn log(&self, line: &str) {
        self.outer.log(line);
    }

    fn log_named(&self, file: &str, line: &str) {
        self.outer.log_named(file, line);
    }
}

struct AppAuthProbe {
    app: Weak<AppState>,
}

impl AuthProbe for AppAuthProbe {
    fn probe<'a>(
        &'a self,
        account_id: &'a str,
        target: Option<AccessTarget>,
        check: CheckFn,
        kind: InteractionKind,
    ) -> AuthBoxFuture<'a, Result<(), AppError>> {
        let app = self.app.clone();
        Box::pin(async move {
            let Some(app) = app.upgrade() else {
                return Err(AppError::new("CLOSING", "应用正在退出，未发送新的请求。"));
            };
            let check = Check::new(move || check());
            app.verify_access(
                account_id,
                target.as_ref(),
                &check,
                kind == InteractionKind::Login,
            )
            .await?;
            // `application.ts:283-288`: after an interactive auth probe seals a
            // previously flagged health round, run `checkHealth` once the
            // current lane call has returned.
            let flagged = app.with_state(|state| state.health_after_auth.remove(account_id));
            if flagged {
                let worker = app.clone();
                let account = account_id.to_string();
                tokio::spawn(async move {
                    let _ = worker
                        .handle_check_health(&json!({ "accountId": account }))
                        .await;
                });
            }
            Ok(())
        })
    }
}

struct AppAuthRunner {
    app: Weak<AppState>,
}

impl AuthRunner for AppAuthRunner {
    fn run(
        &self,
        account_id: &str,
        action: std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), AppError>> + Send>>,
    ) -> AuthBoxFuture<'_, Result<(), AppError>> {
        let app = self.app.clone();
        let account = account_id.to_string();
        Box::pin(async move {
            let Some(app) = app.upgrade() else {
                return Err(AppError::new("CLOSING", "应用正在退出，未发送新的请求。"));
            };
            app.run_boxed(&account, false, Box::pin(async move { action.await }))
                .await
        })
    }
}

#[allow(dead_code)]
pub struct AppState {
    pub(crate) store: Arc<dyn Store>,
    pub(crate) cloud: Arc<dyn CloudClient>,
    pub(crate) engine: Arc<dyn EnginePort>,
    pub(crate) identity: Arc<dyn Identity>,
    pub(crate) outer_sink: Arc<dyn EventSink>,
    pub(crate) sink: Arc<AppSink>,
    pub(crate) lane: Arc<dyn AppLane>,
    pub(crate) clock: Arc<dyn Clock>,
    pub(crate) os: Arc<dyn OsServices>,
    pub(crate) http: Arc<dyn HttpClient>,
    pub(crate) cookies: Arc<dyn CookieProvider>,
    pub(crate) printer: Arc<dyn PdfPrinter>,
    pub(crate) covers: Option<Arc<dyn CoverCache>>,
    pub(crate) media_cache: Option<Arc<MediaCache>>,
    pub(crate) local_covers: Option<Arc<dyn LocalCoverService>>,
    pub(crate) config: AppConfig,
    pub(crate) collection: Arc<CollectionService>,
    pub(crate) favorites: Arc<FavoritesService>,
    pub(crate) unlike: Arc<UnlikeService>,
    pub(crate) favorite_actions: Arc<FavoriteActions>,
    pub(crate) download: Arc<DownloadService>,
    pub(crate) transcriber: OnceLock<Arc<VideoTranscriber>>,
    pub(crate) accounts: OnceLock<Arc<AccountService>>,
    pub(crate) maintenance: DataMaintenance,
    pub(crate) logs: LogFile,
    pub(crate) progress: ProgressEmitter,
    pub(crate) health: Arc<Mutex<HealthMonitor>>,
    pub(crate) state: Arc<Mutex<MutableState>>,
    pub(crate) admission: tokio::sync::Mutex<()>,
    pub(crate) downloads: Mutex<BTreeMap<String, CancelToken>>,
    pub(crate) health_locks: Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub(crate) update_lock: tokio::sync::Mutex<()>,
    pub(crate) authentication: OnceLock<Authentication>,
    pub(crate) ai_classifier: OnceLock<Arc<AiClassifier>>,
    pub(crate) sync_idle: tokio::sync::Notify,
}

#[allow(dead_code)]
impl AppState {
    pub fn new(deps: AppDeps) -> Arc<Self> {
        let state = Arc::new(Mutex::new(MutableState::default()));
        let health = Arc::new(Mutex::new(HealthMonitor::new(deps.clock.clone())));
        let sink = Arc::new(AppSink::new(
            deps.sink.clone(),
            deps.store.clone(),
            state.clone(),
            health.clone(),
            deps.clock.clone(),
        ));
        let cloud: Arc<dyn CloudClient> = Arc::new(EngineCloud::new(deps.engine.clone()));
        let identity = deps.identity.clone().unwrap_or_else(|| {
            Arc::new(mylike_services::traits::EngineIdentity::new(
                cloud.clone(),
                deps.store.clone(),
            ))
        });
        let lane: Arc<dyn AppLane> = Arc::new(crate::ports::SerialAppLane::new());

        let collection = Arc::new(
            CollectionService::new(
                deps.store.clone(),
                cloud.clone(),
                identity.clone(),
                sink.clone(),
                lane.clone(),
                deps.clock.clone(),
                deps.config.collection_policy,
            )
            .on_full_traversal_complete(Arc::new(|_| {})),
        );
        let favorites = Arc::new(FavoritesService::new(
            deps.store.clone(),
            cloud.clone(),
            identity.clone(),
            sink.clone(),
            lane.clone(),
            deps.clock.clone(),
            deps.config.collection_policy,
        ));
        let unlike = Arc::new(UnlikeService::new(
            deps.store.clone(),
            cloud.clone(),
            identity.clone(),
            sink.clone(),
            lane.clone(),
            deps.config.unlike_interval_ms,
        ));
        let favorite_actions = Arc::new(FavoriteActions::new(
            deps.store.clone(),
            cloud.clone(),
            identity.clone(),
            sink.clone(),
            lane.clone(),
            deps.clock.clone(),
        ));
        let download = Arc::new(DownloadService::new(
            deps.store.clone(),
            deps.http.clone(),
            deps.cookies.clone(),
            deps.printer.clone(),
            sink.clone(),
            deps.config.downloads_dir.clone(),
        ));
        let maintenance = DataMaintenance::new(deps.config.user_data.clone(), deps.os.clone());
        let logs = LogFile::new(deps.config.user_data.join("logs"));

        let app = Arc::new(Self {
            store: deps.store.clone(),
            cloud,
            engine: deps.engine.clone(),
            identity,
            outer_sink: deps.sink.clone(),
            sink,
            lane,
            clock: deps.clock.clone(),
            os: deps.os.clone(),
            http: deps.http.clone(),
            cookies: deps.cookies.clone(),
            printer: deps.printer.clone(),
            covers: deps.covers.clone(),
            media_cache: deps.media_cache.clone(),
            local_covers: deps.local_covers.clone(),
            config: deps.config,
            collection,
            favorites,
            unlike,
            favorite_actions,
            download,
            transcriber: OnceLock::new(),
            accounts: OnceLock::new(),
            maintenance,
            logs,
            progress: ProgressEmitter::new(deps.sink.clone()),
            health,
            state,
            admission: tokio::sync::Mutex::new(()),
            downloads: Mutex::new(BTreeMap::new()),
            health_locks: Mutex::new(BTreeMap::new()),
            update_lock: tokio::sync::Mutex::new(()),
            authentication: OnceLock::new(),
            ai_classifier: OnceLock::new(),
            sync_idle: tokio::sync::Notify::new(),
        });

        // The account service needs `active` / `quiesce` hooks that close over
        // the finished state, so it is built once the `Arc` exists.
        let weak = Arc::downgrade(&app);
        let active: ActiveFn = {
            let weak = weak.clone();
            Arc::new(move |account_id: String| {
                let weak = weak.clone();
                Box::pin(async move {
                    let app = weak.upgrade().ok_or_else(|| {
                        AppError::new("CLOSING", "应用正在退出，未发送新的请求。")
                    })?;
                    app.active(&account_id).await
                })
            })
        };
        let quiesce: QuiesceFn = {
            let weak = weak.clone();
            Arc::new(move || {
                let weak = weak.clone();
                Box::pin(async move {
                    let app = weak.upgrade().ok_or_else(|| {
                        AppError::new("CLOSING", "应用正在退出，未发送新的请求。")
                    })?;
                    app.quiesce().await
                })
            })
        };
        let accounts = Arc::new(AccountService::new(
            app.store.clone(),
            Arc::new(EngineAccounts::new(app.engine.clone())),
            app.sink.clone(),
            active,
            quiesce,
        ));
        let _ = app.accounts.set(accounts);

        let authentication = Authentication::new(
            Arc::new(EngineAuthHost::new(app.engine.clone())),
            Arc::new(AppAuthRunner {
                app: Arc::downgrade(&app),
            }),
            Arc::new(AppAuthProbe {
                app: Arc::downgrade(&app),
            }),
            {
                let weak = Arc::downgrade(&app);
                Arc::new(move || {
                    if let Some(app) = weak.upgrade() {
                        app.changed();
                    }
                })
            },
            {
                let weak = Arc::downgrade(&app);
                Arc::new(move |account_id: &str, event: Value| {
                    if let Some(app) = weak.upgrade() {
                        app.sink.record(account_id, event);
                    }
                })
            },
        );
        let _ = app.authentication.set(authentication);
        app
    }

    /// Shell hook: install the isolated provider/media adapters. Keeping this
    /// out of `AppDeps` lets Tauri-free tests construct `AppState` without a
    /// network client; AI commands fail explicitly until it is attached.
    pub fn attach_ai(
        self: &Arc<Self>,
        llm: Arc<dyn LlmClient>,
        media: Arc<dyn AiMedia>,
    ) -> Result<(), AppError> {
        let progress = ai_progress_hook(self.state.clone(), Arc::downgrade(self));
        let classifier = AiClassifier::new(
            self.store.clone(),
            self.cloud.clone(),
            llm,
            media,
            self.identity.clone(),
            self.sink.clone(),
            self.clock.clone(),
        )
        .with_progress(progress);
        self.ai_classifier
            .set(Arc::new(classifier))
            .map_err(|_| AppError::new("INTERNAL_ERROR", "AI 分类客户端已初始化。"))
    }

    pub(crate) fn ai(&self) -> Result<&Arc<AiClassifier>, AppError> {
        self.ai_classifier.get().ok_or_else(|| {
            AppError::new(
                "AI_CLIENT_UNAVAILABLE",
                "AI 分类客户端尚未初始化，请重启后重试。",
            )
        })
    }

    // ----------------------------------------------------------------- state

    pub(crate) fn with_state<T>(&self, action: impl FnOnce(&mut MutableState) -> T) -> T {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        action(&mut state)
    }

    pub(crate) fn closing(&self) -> bool {
        self.with_state(|state| state.closing)
    }

    pub(crate) fn account_action(&self) -> bool {
        self.with_state(|state| state.account_action)
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.with_state(|state| state.epoch)
    }

    pub(crate) fn bump_epoch(&self) {
        self.with_state(|state| state.epoch += 1);
    }

    pub(crate) fn library_revision(&self) -> u64 {
        self.with_state(|state| state.library_revision)
    }

    pub(crate) fn bump_library_revision(&self) {
        self.with_state(|state| state.library_revision += 1);
    }

    pub(crate) fn media_epoch(&self) -> u64 {
        self.with_state(|state| state.media_epoch)
    }

    pub(crate) fn bump_media_epoch(&self) {
        self.with_state(|state| state.media_epoch += 1);
    }

    pub(crate) fn busy(&self) -> bool {
        self.with_state(|state| state.busy)
    }

    /// `changed()` — notifies the renderer without touching the revision.
    pub(crate) fn changed(&self) {
        self.outer_sink.changed(false);
    }

    /// `this.libraryRevision++; this.changed()`.
    pub(crate) fn library_changed(&self) {
        self.bump_library_revision();
        self.changed();
    }

    pub(crate) fn invalidate_active(&self) {
        self.with_state(|state| {
            state.account_generation += 1;
            state.active_cache = None;
        });
    }

    /// `Application.active(accountId)`.
    pub(crate) async fn active(&self, account_id: &str) -> Result<Value, AppError> {
        let cached = self.with_state(|state| {
            state
                .active_cache
                .as_ref()
                .map(|cache| (cache.accounts.clone(), cache.active_id.clone()))
        });
        let (accounts, active_id) = match cached {
            Some(found) => found,
            None => {
                let accounts = self.store.call("accounts", Value::Null)?;
                let accounts: Vec<Value> = accounts.as_array().cloned().unwrap_or_default();
                let stored = self
                    .store
                    .call("setting", json!({ "key": "activeAccount" }))?;
                let stored_id = stored.as_str().map(str::to_string);
                // The stored id only counts when the account still exists;
                // otherwise the first account is active (`Storage::snapshot`).
                let active_id = match stored_id {
                    Some(id)
                        if accounts
                            .iter()
                            .any(|row| row["id"].as_str() == Some(id.as_str())) =>
                    {
                        Some(id)
                    }
                    _ => accounts
                        .first()
                        .and_then(|row| row["id"].as_str().map(str::to_string)),
                };
                let generation = self.with_state(|state| state.account_generation);
                self.with_state(|state| {
                    state.active_cache = Some(ActiveCache {
                        generation,
                        accounts: accounts.clone(),
                        active_id: active_id.clone(),
                    });
                });
                (accounts, active_id)
            }
        };
        let account = accounts
            .iter()
            .find(|row| row["id"].as_str() == Some(account_id))
            .cloned();
        match account {
            Some(account) if active_id.as_deref() == Some(account_id) => Ok(account),
            _ => Err(AppError::new(
                "ACCOUNT_CHANGED",
                "操作账号已变化，请重新选择。",
            )),
        }
    }

    /// `assertAvailable(accountId, operations)` — always checks `self` first.
    pub(crate) fn assert_available(
        &self,
        account_id: &str,
        operations: &[Operation],
    ) -> Result<(), AppError> {
        let mut seen: Vec<Operation> = vec![Operation::SelfProfile];
        for operation in operations {
            if !seen.contains(operation) {
                seen.push(*operation);
            }
        }
        for operation in seen {
            self.engine.assert_available(account_id, operation)?;
        }
        Ok(())
    }

    /// `exclusive(action)` — one admission at a time.
    pub(crate) async fn exclusive<T>(
        &self,
        action: impl FnOnce() -> BoxFuture<'static, Result<T, AppError>>,
    ) -> Result<T, AppError> {
        let _guard = self.admission.lock().await;
        action().await
    }

    /// `guarded(accountId, operation)` — admission + `busy` flag.
    pub(crate) async fn guarded<T>(
        &self,
        account_id: &str,
        operation: impl FnOnce(Check) -> BoxFuture<'static, Result<T, AppError>>,
    ) -> Result<T, AppError> {
        let epoch = self.epoch();
        let state = self.state.clone();
        let check = Check::new(move || {
            let current = state.lock().unwrap_or_else(|p| p.into_inner()).epoch;
            if current != epoch {
                return Err(AppError::new("CANCELLED", "操作已停止，旧结果已丢弃。"));
            }
            Ok(())
        });
        {
            let _admission = self.admission.lock().await;
            if self.closing() {
                return Err(AppError::new("CLOSING", "应用正在退出，未发送新的请求。"));
            }
            if self.account_action() {
                return Err(AppError::new("BUSY", "账号操作正在收口，请稍候。"));
            }
            check.call()?;
            self.active(account_id).await?;
            self.with_state(|state| state.busy = true);
        }
        self.changed();
        let result = operation(check.clone()).await;
        let outcome = match result {
            Ok(value) => check.call().map(|_| value),
            Err(error) => Err(error),
        };
        self.with_state(|state| state.busy = false);
        self.changed();
        outcome
    }

    /// `run(accountId, operation, background)`.
    pub(crate) async fn run<T>(
        &self,
        account_id: &str,
        background: bool,
        operation: impl FnOnce(Check) -> BoxFuture<'static, Result<T, AppError>>,
    ) -> Result<T, AppError> {
        let _guard = self.lane.enter(account_id, background).await?;
        self.guarded(account_id, operation).await
    }

    pub(crate) async fn run_boxed(
        &self,
        account_id: &str,
        background: bool,
        action: BoxFuture<'static, Result<(), AppError>>,
    ) -> Result<(), AppError> {
        self.run(account_id, background, move |_| action).await
    }

    /// `runUnlaned(accountId, operation)` — the batch acquires the lane per
    /// request instead of holding it for the whole operation.
    pub(crate) async fn run_unlaned<T>(
        &self,
        account_id: &str,
        operation: impl FnOnce(Check) -> BoxFuture<'static, Result<T, AppError>>,
    ) -> Result<T, AppError> {
        self.guarded(account_id, operation).await
    }

    /// `runBackground(accountId, operation)`.
    pub(crate) async fn run_background<T>(
        &self,
        account_id: &str,
        operation: impl FnOnce(Check) -> BoxFuture<'static, Result<T, AppError>>,
    ) -> Result<T, AppError> {
        let epoch = self.epoch();
        let state = self.state.clone();
        let check = Check::new(move || {
            let guard = state.lock().unwrap_or_else(|p| p.into_inner());
            if guard.closing {
                return Err(AppError::new("CLOSING", "应用正在退出，未发送新的请求。"));
            }
            if guard.epoch != epoch {
                return Err(AppError::new("CANCELLED", "操作已停止，旧结果已丢弃。"));
            }
            Ok(())
        });
        {
            let _admission = self.admission.lock().await;
            check.call()?;
            if self.account_action() {
                return Err(AppError::new("BUSY", "账号操作正在收口，请稍候。"));
            }
            self.active(account_id).await?;
            check.call()?;
        }
        let result = operation(check.clone()).await?;
        check.call()?;
        Ok(result)
    }

    /// `identity(accountId, check)`.
    pub(crate) async fn identity_account(
        &self,
        account_id: &str,
        check: &Check,
    ) -> Result<Value, AppError> {
        let raw = self
            .engine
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
        input.insert("accountId".into(), json!(account_id));
        match self.store.call("bindAccount", Value::Object(input)) {
            Ok(account) => {
                check.call()?;
                self.health
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .observe(account_id, "self", None, None, false, None);
                Ok(account)
            }
            Err(error) => {
                self.health
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .observe(account_id, "self", Some(error.code), None, false, None);
                if matches!(error.code, "IDENTITY_MISMATCH" | "DUPLICATE_ACCOUNT") {
                    self.engine.require_attention(
                        account_id,
                        InteractionKind::Login,
                        AccessTarget::self_target(),
                    );
                }
                Err(error)
            }
        }
    }

    /// `verifyAccess(accountId, target, check, loginCheck)`.
    pub(crate) async fn verify_access(
        &self,
        account_id: &str,
        target: Option<&AccessTarget>,
        check: &Check,
        login_check: bool,
    ) -> Result<Value, AppError> {
        let account = self.active(account_id).await?;
        self.assert_available(
            account_id,
            &target
                .map(|target| target.operation)
                .into_iter()
                .collect::<Vec<_>>(),
        )?;
        check.call()?;
        let identity = match self
            .engine
            .request(
                account_id,
                Operation::SelfProfile,
                BTreeMap::new(),
                RequestOptions {
                    recovery: true,
                    login_check,
                },
            )
            .await
        {
            Ok(raw) => mylike_douyin::parse::parse_identity(&raw)?,
            Err(error) => {
                if login_check && error.code == "API_REJECTED" {
                    return Err(AppError::new(
                        "LOGIN_PENDING",
                        "尚未取得已登录身份，请完成窗口中的登录。",
                    ));
                }
                return Err(error);
            }
        };
        check.call()?;
        let remote_id = identity["remoteId"].as_str().unwrap_or("").to_string();
        if let Some(stored) = account["remoteId"].as_str() {
            if !stored.is_empty() && stored != remote_id {
                return Err(AppError::new(
                    "IDENTITY_MISMATCH",
                    "窗口登录的身份与这个账号不一致，请切回原账号或添加新的本地账号。",
                ));
            }
        }
        if let Some(target) = target {
            if target.operation != Operation::SelfProfile {
                let mut parameters = target.parameters.clone();
                if matches!(target.operation, Operation::Likes | Operation::Folders) {
                    parameters.insert("sec_user_id".into(), remote_id.clone());
                }
                let data = self
                    .engine
                    .request(
                        account_id,
                        target.operation,
                        parameters,
                        RequestOptions {
                            recovery: true,
                            login_check: false,
                        },
                    )
                    .await?;
                check.call()?;
                match target.operation {
                    Operation::Likes => {
                        mylike_douyin::parse::parse_liked_page(&data, false)?;
                    }
                    Operation::Folders => {
                        mylike_douyin::parse::parse_favorite_folders(&data, false)?;
                    }
                    Operation::Favorites | Operation::FolderItems => {
                        mylike_douyin::parse::parse_favorites_page(&data, false)?;
                    }
                    Operation::Detail => {
                        let requested = target
                            .parameters
                            .get("aweme_id")
                            .cloned()
                            .unwrap_or_default();
                        let returned = data
                            .get("aweme_detail")
                            .and_then(|detail| detail.get("aweme_id"))
                            .map(mylike_douyin::json::js_string)
                            .unwrap_or_default();
                        if returned != requested {
                            return Err(AppError::new(
                                "WORK_UNAVAILABLE",
                                "原作品详情尚未恢复，请稍后重试。",
                            ));
                        }
                    }
                    _ => {}
                }
            }
        }
        check.call()?;
        let state = self.engine.page_state(account_id).await;
        check.call()?;
        if !state.ready {
            return Err(AppError::new(
                "BROWSER_NOT_READY",
                "抖音页面尚未就绪，请稍候核验。",
            ));
        }
        if state.captcha {
            return Err(AppError::new(
                "VERIFICATION_REQUIRED",
                "请先完成抖音窗口中的安全验证。",
            ));
        }
        let mut input = identity.as_object().cloned().unwrap_or_default();
        input.insert("accountId".into(), json!(account_id));
        let bound = self.store.call("bindAccount", Value::Object(input))?;
        check.call()?;
        self.health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .observe(account_id, "self", None, None, false, None);
        let at = self.clock.now_ms();
        let mut operations = vec!["self".to_string()];
        if let Some(target) = target {
            let name = target.operation.as_str().to_string();
            if !operations.contains(&name) {
                operations.push(name);
            }
        }
        self.with_state(|state| {
            for operation in operations {
                let key = format!("{}|{}", account_id, operation);
                state.access_checks.insert(
                    key,
                    AccessCheck {
                        account_id: account_id.to_string(),
                        operation,
                        at,
                    },
                );
            }
        });
        Ok(bound)
    }

    /// Shell hook: installs the engine callbacks the TS `Application`
    /// constructor wires (`setObserver` / `setAttentionHandler` /
    /// `setAvailabilityHandler`). The shell calls it once after
    /// [`AppState::new`]; `close()` removes the three handlers again.
    pub fn attach_engine_handlers(self: &Arc<Self>) {
        // `engine.setObserver((accountId, event) => this.record(accountId, event))`
        let weak = Arc::downgrade(self);
        self.engine
            .set_observer(Some(Arc::new(move |account_id: &str, event: Value| {
                if let Some(app) = weak.upgrade() {
                    app.sink.record(account_id, event);
                }
            })));

        // `engine.setAttentionHandler(...)` — see `application.ts:299-304`.
        let weak = Arc::downgrade(self);
        self.engine
            .set_attention_handler(Some(Arc::new(move |event: AccessEvent| {
                let Some(app) = weak.upgrade() else {
                    return;
                };
                match &event {
                    AccessEvent::Closed { account_id } => {
                        let account_id = account_id.clone();
                        app.with_state(|state| {
                            state.health_after_auth.remove(&account_id);
                        });
                    }
                    AccessEvent::Required { account_id, .. } => {
                        app.clear_access_checks(account_id);
                    }
                    AccessEvent::Changed { .. } => {}
                }
                if !app.closing() {
                    if let Some(authentication) = app.authentication.get() {
                        authentication.handle(event);
                    }
                }
            })));

        // `engine.setAvailabilityHandler(...)` → `saveWorkAvailability`.
        let weak = Arc::downgrade(self);
        self.engine.set_availability_handler(Some(Arc::new(
            move |_account_id: &str, work_id: &str, available: bool| {
                let Some(app) = weak.upgrade() else {
                    return;
                };
                let work_id = work_id.to_string();
                let worker = app.clone();
                let work = async move {
                    if let Err(error) = worker.save_work_availability(&work_id, available).await {
                        worker.sink.log(&format!(
                            "[MyLike] Work availability could not be saved: {error}"
                        ));
                    }
                };
                match tokio::runtime::Handle::try_current() {
                    Ok(handle) => {
                        handle.spawn(work);
                    }
                    Err(_) => {
                        // No async runtime on this thread: the record is best
                        // effort, so drop it instead of blocking the engine.
                        app.sink
                            .log("[MyLike] Work availability update skipped: no async runtime.");
                    }
                }
            },
        )));
    }

    /// `get favoriteSyncRunning()`.
    pub fn favorite_sync_running(&self) -> bool {
        self.with_state(|state| state.favorite_sync.is_some())
    }

    /// `pendingFavoriteWrites()` — approximate number of queued writebacks.
    pub fn pending_favorite_writes(&self) -> i64 {
        let account_id = self.with_state(|state| {
            state
                .favorite_sync
                .as_ref()
                .map(|sync| sync.account_id.clone())
        });
        let Some(account_id) = account_id else {
            return 0;
        };
        match self
            .store
            .call("favoriteWritePending", json!({ "accountId": account_id }))
        {
            Ok(value) => value
                .as_i64()
                .or_else(|| value.as_f64().map(|number| number as i64))
                .unwrap_or(0),
            Err(_) => 0,
        }
    }

    /// `whenFavoriteSyncIdle()`.
    pub async fn when_favorite_sync_idle(&self) {
        loop {
            let notified = self.sync_idle.notified();
            if self.with_state(|state| state.favorite_sync.is_none()) {
                return;
            }
            notified.await;
        }
    }

    pub(crate) fn clear_access_checks(&self, account_id: &str) {
        self.with_state(|state| {
            state
                .access_checks
                .retain(|_, item| item.account_id != account_id);
        });
    }

    /// `quiesce()` — stop every task and release the engine.
    pub(crate) async fn quiesce(&self) -> Result<(), AppError> {
        let cancel_import = self.with_state(|state| {
            state
                .drawer_import
                .as_mut()
                .filter(|import| {
                    matches!(import.progress.phase.as_str(), "resolving" | "importing")
                })
                .map(|import| import.cancel = true)
                .is_some()
        });
        let _ = cancel_import;
        self.unlike.stop().await;
        self.favorite_actions.idle(true);
        let paused = async {
            self.collection.pause().await;
            self.favorites.pause().await;
        };
        self.bump_epoch();
        self.engine.release();
        paused.await;
        self.when_favorite_sync_idle().await;
        self.lane.idle().await;
        Ok(())
    }

    /// `close()` — the shell calls this before quitting.
    pub async fn close(&self) {
        self.with_state(|state| {
            state.closing = true;
            if let Some(import) = &mut state.drawer_import {
                import.cancel = true;
            }
        });
        self.engine.set_observer(None);
        self.engine.set_attention_handler(None);
        self.engine.set_availability_handler(None);
        if let Some(authentication) = self.authentication.get() {
            authentication.stop();
        }
        self.unlike.stop().await;
        self.favorite_actions.idle(true);
        self.collection.pause().await;
        self.favorites.pause().await;
        self.bump_epoch();
        if let Some(transcriber) = self.transcriber.get() {
            transcriber.release_models();
        }
        self.engine.release();
        self.when_favorite_sync_idle().await;
        self.lane.idle().await;
        self.changed();
    }

    /// Shell / test hook: mark the application as closing.
    pub fn set_closing(&self, closing: bool) {
        self.with_state(|state| state.closing = closing);
    }

    /// Shell / test hook: mark an account action as settling.
    pub fn set_account_action(&self, active: bool) {
        self.with_state(|state| state.account_action = active);
    }

    /// Shell / test hook: seed the drawer import state shown by `snapshot()`.
    pub fn set_drawer_import(&self, import: Option<DrawerImportState>) {
        self.with_state(|state| state.drawer_import = import);
    }

    pub(crate) fn authentication(&self) -> Option<&Authentication> {
        self.authentication.get()
    }

    pub(crate) fn accounts(&self) -> Result<&Arc<AccountService>, AppError> {
        self.accounts
            .get()
            .ok_or_else(|| AppError::new("CLOSING", "应用正在退出，未发送新的请求。"))
    }

    /// Lazily instantiate the R6 CLI adapters. No native model is loaded until
    /// a transcription actually needs it; the service owns cache/idle release.
    pub(crate) fn transcriber(&self) -> &Arc<VideoTranscriber> {
        self.transcriber.get_or_init(|| {
            use mylike_services::transcription_engine::{
                FfmpegAudioExtractor, FfmpegFrameExtractor, FfmpegProber, FfmpegSubtitleExtractor,
                SherpaTranscriberFactory, SystemProcessRunner,
            };
            let runner = Arc::new(SystemProcessRunner);
            let binary = std::env::var("MYLIKE_SHERPA_ONNX_BINARY")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| "sherpa-onnx-offline".to_string());
            let factory =
                Arc::new(SherpaTranscriberFactory::new(runner.clone()).with_binary(binary));
            let mut service = VideoTranscriber::new(
                self.outer_sink.clone(),
                self.clock.clone(),
                Arc::new(FfmpegProber::new(runner.clone())),
                Arc::new(FfmpegAudioExtractor::new(runner.clone())),
                Arc::new(FfmpegSubtitleExtractor::new(runner.clone())),
                Arc::new(FfmpegFrameExtractor::new(runner.clone())),
                factory,
            );
            if let Some(ocr) = crate::transcription_config::configured_ocr_pool(
                runner,
                self.config.resource_dir.as_deref(),
            ) {
                service = service.with_ocr(ocr);
            }
            Arc::new(service)
        })
    }

    pub(crate) fn download_token(&self, task_id: &str) -> CancelToken {
        let mut downloads = self.downloads.lock().unwrap_or_else(|p| p.into_inner());
        downloads
            .entry(task_id.to_string())
            .or_insert_with(CancelToken::new)
            .clone()
    }

    /// Per-account health round lock; concurrent callers queue behind the
    /// running round and reuse its result.
    pub(crate) fn health_lock(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.health_locks.lock().unwrap_or_else(|p| p.into_inner());
        locks
            .entry(account_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    pub(crate) fn forget_download(&self, task_id: &str) {
        let mut downloads = self.downloads.lock().unwrap_or_else(|p| p.into_inner());
        downloads.remove(task_id);
    }
}

/// Progress hook installed into `AiClassifier` (`application.ts:373-376`):
/// mirrors the classification progress into the snapshot state, then notifies
/// the renderer via `changed()` after the state lock has been released.
pub(crate) fn ai_progress_hook(state: Arc<Mutex<MutableState>>, app: Weak<AppState>) -> ProgressFn {
    Arc::new(move |value: AiClassificationProgress| {
        {
            let mut guard = state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.ai_classification = Some(value);
        }
        if let Some(app) = app.upgrade() {
            app.changed();
        }
    })
}

// `AppState` is only ever used behind an `Arc`; the account service is rebuilt
// with the real hooks in `AppState::new`.
#[allow(dead_code)]
fn _assert_send_sync() {
    fn assert<T: Send + Sync>() {}
    assert::<AppState>();
    assert::<AppSink>();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing;

    fn progress(phase: &str, current: usize, total: usize) -> AiClassificationProgress {
        AiClassificationProgress {
            account_id: testing::ACCOUNT.to_string(),
            status: "running".to_string(),
            phase: phase.to_string(),
            current,
            total,
            started_at: 1_700_000_000_000,
            error: None,
        }
    }

    #[test]
    fn ai_progress_updates_state_and_notifies_changed() {
        let harness = testing::build();
        let hook = ai_progress_hook(harness.app.state.clone(), Arc::downgrade(&harness.app));
        let before = harness.sink.changed_count();

        let value = progress("正在分析作品", 2, 10);
        hook(value.clone());

        assert_eq!(
            harness
                .app
                .with_state(|state| state.ai_classification.clone()),
            Some(value)
        );
        assert_eq!(harness.sink.changed_count(), before + 1);
        assert_eq!(*harness.sink.changed.lock().unwrap().last().unwrap(), false);

        let second = progress("分类完成", 10, 10);
        hook(second.clone());
        assert_eq!(
            harness
                .app
                .with_state(|state| state.ai_classification.clone()),
            Some(second)
        );
        assert_eq!(harness.sink.changed_count(), before + 2);
    }

    #[test]
    fn ai_progress_after_app_dropped_still_updates_state() {
        let harness = testing::build();
        let hook = ai_progress_hook(harness.app.state.clone(), Arc::downgrade(&harness.app));
        let state = harness.app.state.clone();
        drop(harness);

        let value = progress("已停止", 1, 5);
        hook(value.clone());
        assert_eq!(state.lock().unwrap().ai_classification.clone(), Some(value));
    }

    struct RecordingNamedOuter {
        plain: Mutex<Vec<String>>,
        named: Mutex<Vec<(String, String)>>,
    }

    impl EventSink for RecordingNamedOuter {
        fn changed(&self, _committed: bool) {}
        fn record(&self, _account_id: &str, _event: Value) {}
        fn emit(&self, _channel: &str, _payload: Value) {}
        fn log(&self, line: &str) {
            self.plain.lock().unwrap().push(line.to_string());
        }
        fn log_named(&self, file: &str, line: &str) {
            self.named
                .lock()
                .unwrap()
                .push((file.to_string(), line.to_string()));
        }
    }

    #[test]
    fn app_sink_forwards_named_logs_to_outer_log_named() {
        use mylike_services::traits::FakeStore;

        let outer = Arc::new(RecordingNamedOuter {
            plain: Mutex::new(Vec::new()),
            named: Mutex::new(Vec::new()),
        });
        let clock: Arc<dyn Clock> = Arc::new(mylike_services::traits::SystemClock);
        let sink = AppSink::new(
            outer.clone(),
            Arc::new(FakeStore::new()),
            Arc::new(Mutex::new(MutableState::default())),
            Arc::new(Mutex::new(HealthMonitor::new(clock.clone()))),
            clock,
        );

        sink.log("app line");
        sink.log_named("ai-classification.log", "ai line");

        assert_eq!(
            outer.plain.lock().unwrap().as_slice(),
            ["app line".to_string()]
        );
        assert_eq!(
            outer.named.lock().unwrap().as_slice(),
            [("ai-classification.log".to_string(), "ai line".to_string())]
        );
    }
}
