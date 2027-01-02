//! The shell state: everything the Tauri commands, the `mylike` protocol and
//! the window lifecycle share. Built once in `setup`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mylike_app::ports::{CoverCache, DouyinEnginePort, EnginePort, LocalCoverService};
use mylike_app::{AppConfig, AppDeps, AppState, RuntimeInfo};
use mylike_core::{uuid_v4, AppPreferences, ResourceOrigin};
use mylike_douyin::webview::TauriHostFactory;
use mylike_douyin::{DouyinEngine, EngineConfig, HostFactory};
use mylike_services::ai_http::{FfmpegAiMedia, ReqwestLlmClient};
use mylike_services::folio_resources::{inspect_folio_resources, resolve_folio_directory};
use mylike_services::http::reqwest_client::ReqwestHttpClient;
use mylike_services::http::CookieHttpClient;
use mylike_services::local_covers::{find_sidecar_cover, CommitFn, LocalCoverQueue, ProduceFn};
use mylike_services::media_cache::{CacheImageFn, FetchMediaFn, MediaCache, PreferencesFn};
use mylike_services::traits::{
    Clock, CookieProvider, EventSink, HttpClient, OsServices, PdfPrinter, Store, SystemClock,
};
use mylike_services::update::{cleanup_old_portable_executables, default_arch};
use mylike_storage::Storage;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewWindow};

use crate::pdf::{PrintDocuments, WebView2PdfPrinter};
use crate::ports::{
    fetch_media_response, read_preferences, CoverStore, DirCache, StorageStore, TauriCookies,
    TauriSink, Win32Os,
};

/// Label of the application window; every capability and source check uses it.
pub const MAIN_WINDOW: &str = "main";
/// Windows serves the `mylike` protocol from `http://mylike.localhost/`.
pub const UI_ORIGIN: &str = "http://mylike.localhost";
/// The Folio reader lives on its own origin so the same-origin policy blocks
/// `window.top.mylike` from inside the iframe, while its own localStorage and
/// IndexedDB keep working (an opaque sandboxed iframe would break both).
pub const FOLIO_ORIGIN: &str = "http://folio.mylike.localhost";

pub const MIN_WINDOW_WIDTH: f64 = 800.0;
pub const MIN_WINDOW_HEIGHT: f64 = 640.0;
pub const APP_ZOOM_LEVELS: [f64; 5] = [0.9, 1.0, 1.1, 1.25, 1.5];

pub struct PendingFlush {
    pub nonce: String,
    pub sender: Option<tokio::sync::oneshot::Sender<()>>,
}

#[derive(Debug, Clone, Copy)]
pub struct NormalBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

pub struct Shell {
    pub handle: AppHandle,
    pub user_data: PathBuf,
    pub store: Arc<StorageStore>,
    pub cookies: Arc<dyn CookieProvider>,
    pub covers: Arc<CoverStore>,
    pub media_cache: Arc<MediaCache>,
    pub printer: Arc<dyn PdfPrinter>,
    pub print_documents: PrintDocuments,
    /// Bounded queue that turns local video files into cached thumbnails.
    pub local_covers: LocalCoverQueue,
    pub app: Arc<AppState>,
    pub dirs: Arc<DirCache>,
    pub quitting: Arc<AtomicBool>,
    pub close_prompt: AtomicBool,
    pub background_restored: AtomicBool,
    pub headless: bool,
    pub packaged: bool,
    pub quit_flush: Mutex<Option<PendingFlush>>,
    pub ipc_nonce: String,
    zoom_bits: AtomicU64,
    pub top_controls: Mutex<Option<Value>>,
    pub normal_bounds: Mutex<Option<NormalBounds>>,
    pub page_loaded: AtomicBool,
}

/// The trusted page origin (`isUiUrl` in `src/main/index.ts`).
pub fn is_ui_url(url: &tauri::Url) -> bool {
    url.scheme() == "http"
        && url.port().is_none()
        && url.host_str() == Some("mylike.localhost")
        && url.username().is_empty()
        && url.password().is_none()
        && (url.path() == "/ui" || url.path().starts_with("/ui/"))
}

/// Allowed iframe navigation target (Folio's isolated origin). Deliberately
/// excluded from `is_ui_url`, which guards every trusted IPC source.
pub fn is_folio_url(url: &tauri::Url) -> bool {
    url.scheme() == "http"
        && url.port().is_none()
        && url.host_str() == Some("folio.mylike.localhost")
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn is_zoom_level(value: f64) -> bool {
    APP_ZOOM_LEVELS
        .iter()
        .any(|level| (level - value).abs() < 1e-9)
}

pub enum ReadError {
    Forbidden,
    NotFound,
}

/// Reads `relative` under `base` without ever leaving the directory.
pub fn read_under(base: &Path, relative: &str) -> Result<Vec<u8>, ReadError> {
    let mut path = base.to_path_buf();
    for segment in relative.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || segment.contains('\\') || segment.contains(':') {
            return Err(ReadError::Forbidden);
        }
        path.push(segment);
    }
    if !path.starts_with(base) {
        return Err(ReadError::Forbidden);
    }
    std::fs::read(&path).map_err(|_| ReadError::NotFound)
}

impl Shell {
    pub fn main_window(&self) -> Option<WebviewWindow> {
        self.handle.get_webview_window(MAIN_WINDOW)
    }

    /// `FORBIDDEN` source check: the caller must be the application window on
    /// the application origin. (Tauri itself refuses app commands from remote
    /// origins, so the Douyin engine windows can never get here.)
    pub fn is_trusted(&self, window: &WebviewWindow) -> bool {
        if window.label() != MAIN_WINDOW {
            return false;
        }
        match window.url() {
            Ok(url) => is_ui_url(&url),
            Err(_) => false,
        }
    }

    pub fn theme(&self) -> String {
        self.store
            .call("setting", json!({ "key": "theme" }))
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| "dark".to_string())
    }

    /// `applyAppearance` — title-bar / window background colour.
    pub fn apply_appearance(&self, theme: Option<&str>) {
        let theme = theme.map(str::to_string).unwrap_or_else(|| self.theme());
        let color = self.app.appearance(&theme);
        let Some(window) = self.main_window() else {
            return;
        };
        let hex = color.trim_start_matches('#');
        if hex.len() != 6 {
            return;
        }
        let parse = |range: std::ops::Range<usize>| u8::from_str_radix(&hex[range], 16).ok();
        if let (Some(r), Some(g), Some(b)) = (parse(0..2), parse(2..4), parse(4..6)) {
            let _ = window.set_background_color(Some(tauri::window::Color(r, g, b, 255)));
        }
    }

    pub fn zoom(&self) -> f64 {
        f64::from_bits(self.zoom_bits.load(Ordering::SeqCst))
    }

    pub fn set_zoom(&self, zoom: f64) {
        self.zoom_bits.store(zoom.to_bits(), Ordering::SeqCst);
        if let Some(window) = self.main_window() {
            let _ = window.set_zoom(zoom);
        }
    }

    /// `appPreferences` succeeded: drop the cached directories and apply zoom.
    pub fn after_preferences_changed(&self, zoom: Option<f64>) {
        self.dirs.invalidate();
        if let Some(zoom) = zoom {
            if is_zoom_level(zoom) {
                self.set_zoom(zoom);
            }
        }
    }

    /// `QUIT_READY` — resolves the pending `flushRenderer` handshake.
    pub fn resolve_quit_flush(&self, nonce: &str) {
        let mut slot = self.quit_flush.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(pending) = slot.as_mut() {
            if pending.nonce == nonce {
                if let Some(sender) = pending.sender.take() {
                    let _ = sender.send(());
                }
            }
        }
    }

    /// Installed Folio directory, or `None` when the bundled copy is used.
    pub async fn folio_root(&self) -> Option<PathBuf> {
        if let Some(cached) = self
            .dirs
            .folio
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            return cached;
        }
        let configured = read_preferences(&self.store)
            .map(|preferences| preferences.folio_path)
            .unwrap_or_default();
        let directory = resolve_folio_directory(&configured, &self.user_data);
        let root = if inspect_folio_resources(&directory).await.installed {
            Some(directory)
        } else {
            None
        };
        *self.dirs.folio.lock().unwrap_or_else(|p| p.into_inner()) = Some(root.clone());
        root
    }

    /// Produces a local video thumbnail on demand through the shared queue,
    /// which de-duplicates cards asking for the same work and keeps failures
    /// from re-running ffmpeg on every request.
    pub async fn ensure_local_cover(&self, work_id: &str, source: &str) -> Option<String> {
        self.local_covers.request(work_id, source).await
    }

    /// Renderer assets: embedded at build time, with a debug-only fallback to
    /// `apps/desktop/out/renderer` so a freshly built frontend is picked up
    /// without recompiling the shell.
    pub fn ui_asset(&self, relative: &str) -> Option<(Vec<u8>, String)> {
        let key = relative.trim_start_matches('/');
        if key.is_empty() || key.split('/').any(|segment| segment == "..") {
            return None;
        }
        if let Some(asset) = self.handle.asset_resolver().get(key.to_string()) {
            return Some((asset.bytes, asset.mime_type));
        }
        if cfg!(debug_assertions) {
            let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../desktop/out/renderer");
            if let Ok(bytes) = read_under(&base, key) {
                return Some((bytes, crate::protocol::web_content_type(key).to_string()));
            }
        }
        None
    }
}

/// A frame extracted from a local video becomes its thumbnail: a same-named
/// sidecar image wins, then the cached JPEG, then ffmpeg.
async fn produce_local_cover(
    user_data: &Path,
    work_id: &str,
    source: &str,
) -> Result<Option<String>, String> {
    if let Some(sidecar) = find_sidecar_cover(source) {
        return Ok(Some(sidecar.to_string_lossy().to_string()));
    }
    let directory = user_data.join("local-thumbs");
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let target = directory.join(format!("{work_id}.jpg"));
    if target.is_file() {
        return Ok(Some(target.to_string_lossy().to_string()));
    }
    let temporary = directory.join(format!("{work_id}.{}.jpg", uuid_v4()));
    let binary = std::env::var("MYLIKE_FFMPEG_BINARY").unwrap_or_else(|_| "ffmpeg".to_string());
    // One second in skips dark intro frames; clips shorter than that have no
    // frame there, so fall back to the very first frame.
    for seek in ["1", "0"] {
        let mut command = tokio::process::Command::new(&binary);
        command.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            seek,
            "-i",
            source,
            "-vf",
            "scale=480:-2",
            "-frames:v",
            "1",
            "-q:v",
            "3",
            "-y",
        ]);
        command.arg(&temporary);
        // CREATE_NO_WINDOW: never flash a console for a background thumbnail.
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        match command.output().await {
            Ok(output) if output.status.success() && temporary.is_file() => {
                if std::fs::rename(&temporary, &target).is_err() {
                    // The target may have appeared between the check and the
                    // rename; keep that one instead of replacing it.
                    let _ = std::fs::remove_file(&temporary);
                    if target.is_file() {
                        return Ok(Some(target.to_string_lossy().to_string()));
                    }
                    continue;
                }
                return Ok(Some(target.to_string_lossy().to_string()));
            }
            Ok(output) => {
                let _ = std::fs::remove_file(&temporary);
                if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
                    eprintln!(
                        "[local-media] cover extraction failed for {work_id}: {:?}",
                        output.status
                    );
                }
            }
            Err(error) => {
                let _ = std::fs::remove_file(&temporary);
                // Missing ffmpeg affects every work, so report it only once.
                static LOGGED: AtomicBool = AtomicBool::new(false);
                if !LOGGED.swap(true, Ordering::SeqCst) {
                    eprintln!(
                        "[local-media] 无法运行 {binary} 生成本地视频缩略图：{error}（可安装 FFmpeg 或设置 MYLIKE_FFMPEG_BINARY）"
                    );
                }
                return Ok(None);
            }
        }
    }
    Ok(None)
}

/// Shell adapter that lets `mylike-app` rescan hooks reach the cover queue.
struct LocalCoverPort(LocalCoverQueue);

impl LocalCoverService for LocalCoverPort {
    fn retry(&self) {
        self.0.retry(None);
    }
    fn prefetch(&self, work_id: &str, source_path: &str) {
        self.0.prefetch(work_id, source_path);
    }
}

pub(crate) fn resolve_user_data() -> PathBuf {
    if let Ok(value) = std::env::var("MYLIKE_USER_DATA") {
        let path = PathBuf::from(value);
        if path.is_absolute() {
            return path;
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.is_empty() {
            return PathBuf::from(appdata).join("MyLikeElectron");
        }
    }
    std::env::temp_dir().join("MyLikeElectron")
}

fn downloads_dir() -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.is_empty() {
            return PathBuf::from(profile).join("Downloads");
        }
    }
    std::env::temp_dir()
}

#[derive(Debug, Clone, Copy)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct WindowState {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

/// `restoreWindowState` from `src/main/window-state.ts`.
pub fn restore_window_state(raw: &Value, areas: &[Area]) -> Option<WindowState> {
    if areas.is_empty() {
        return None;
    }
    let number = |key: &str| {
        raw.get(key)
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
    };
    let (x, y, width, height) = (
        number("x")?,
        number("y")?,
        number("width")?,
        number("height")?,
    );
    let area = areas
        .iter()
        .copied()
        .find(|area| {
            x + 80.0 < area.x + area.width
                && x + width - 80.0 > area.x
                && y + 40.0 < area.y + area.height
                && y + 40.0 >= area.y
        })
        .unwrap_or(areas[0]);
    let width = width.min(area.width).max(MIN_WINDOW_WIDTH);
    let height = height.min(area.height).max(MIN_WINDOW_HEIGHT);
    Some(WindowState {
        x: x.min(area.x + area.width - width).max(area.x).round(),
        y: y.min(area.y + area.height - height).max(area.y).round(),
        width: width.round(),
        height: height.round(),
        maximized: raw.get("maximized").and_then(Value::as_bool) == Some(true),
    })
}

pub fn screen_areas(handle: &AppHandle) -> Vec<Area> {
    handle
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|monitor| {
            let scale = monitor.scale_factor();
            let work = monitor.work_area();
            Area {
                x: work.position.x as f64 / scale,
                y: work.position.y as f64 / scale,
                width: work.size.width as f64 / scale,
                height: work.size.height as f64 / scale,
            }
        })
        .collect()
}

pub fn remembered_window_state(store: &StorageStore, handle: &AppHandle) -> Option<WindowState> {
    let raw = store.call("windowState", json!({})).ok()?;
    restore_window_state(&raw, &screen_areas(handle))
}

/// Builds the service graph and registers the shell state.
pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let user_data = resolve_user_data();
    std::fs::create_dir_all(&user_data)?;
    let headless = std::env::var("MYLIKE_HEADLESS")
        .map(|value| value == "1")
        .unwrap_or(false);
    let origin = ResourceOrigin::HttpLocalhost;

    let storage = Storage::open(user_data.join("mylike.sqlite"), origin)
        .map_err(|error| format!("无法打开数据库：{error}"))?;
    let store = Arc::new(StorageStore(Arc::new(Mutex::new(storage))));
    let preferences: AppPreferences =
        read_preferences(&store).map_err(|error| format!("无法读取应用设置：{error}"))?;

    let clock: Arc<dyn Clock> = Arc::new(SystemClock);
    let quitting = Arc::new(AtomicBool::new(false));
    let dirs = Arc::new(DirCache::default());
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink::new(
        handle.clone(),
        quitting.clone(),
        user_data.join("logs"),
        dirs.clone(),
    ));
    // Touch the AI log at startup (before any headless/window branch) so the
    // recovery file is never empty, matching `application.ts` constructor.
    sink.log_named(
        mylike_services::ai_classifier::AI_CLASSIFICATION_LOG,
        &crate::ports::ai_classification_startup_line(clock.now_ms()),
    );
    let cookies: Arc<dyn CookieProvider> =
        Arc::new(TauriCookies::new(handle.clone(), user_data.clone()));
    let raw_http: Arc<dyn HttpClient> = Arc::new(ReqwestHttpClient::new()?);
    let http: Arc<dyn HttpClient> =
        Arc::new(CookieHttpClient::new(raw_http.clone(), cookies.clone()));
    let covers = Arc::new(CoverStore::new(
        store.clone(),
        raw_http.clone(),
        cookies.clone(),
        user_data.clone(),
        clock.clone(),
        dirs.clone(),
    ));

    let preferences_fn: PreferencesFn = {
        let store = store.clone();
        Arc::new(move || read_preferences(&store))
    };
    let fetch_media: FetchMediaFn = {
        let http = raw_http.clone();
        let cookies = cookies.clone();
        Arc::new(move |remote: String, account: Option<String>| {
            let http = http.clone();
            let cookies = cookies.clone();
            let future: mylike_services::BoxFuture<
                'static,
                Result<mylike_services::HttpResponse, mylike_core::AppError>,
            > = Box::pin(async move {
                fetch_media_response(&http, &cookies, &remote, account.as_deref()).await
            });
            future
        })
    };
    let cache_image: CacheImageFn = {
        let covers = covers.clone();
        Arc::new(move |remote: String, account: Option<String>| {
            let covers = covers.clone();
            let future: mylike_services::BoxFuture<'static, Result<(), mylike_core::AppError>> =
                Box::pin(async move { covers.cache_owned(remote, account).await });
            future
        })
    };
    let media_cache = Arc::new(MediaCache::new(
        user_data.to_string_lossy().to_string(),
        origin,
        preferences_fn,
        fetch_media,
        Some(cache_image),
        clock.clone(),
    ));
    media_cache.update_preferences(&preferences);

    let produce_cover: ProduceFn = {
        let user_data = user_data.clone();
        Arc::new(move |work_id: String, source_path: String| {
            let user_data = user_data.clone();
            Box::pin(async move { produce_local_cover(&user_data, &work_id, &source_path).await })
        })
    };
    let commit_cover: CommitFn = {
        let store = store.clone();
        Arc::new(move |work_id: String, cover_path: String| {
            let store = store.clone();
            Box::pin(async move {
                store
                    .call(
                        "localWorkCover",
                        json!({ "workId": work_id, "coverPath": cover_path }),
                    )
                    .map(|_| ())
                    .map_err(|error| error.message)
            })
        })
    };
    let local_covers = LocalCoverQueue::new(
        2,
        produce_cover,
        commit_cover,
        Some(Arc::new(|work_id: &str, error: String| {
            eprintln!("[local-media] cover failed work={work_id}: {error}");
        })),
    );

    let os: Arc<dyn OsServices> = Arc::new(Win32Os::new(handle.clone()));
    let print_documents: PrintDocuments = Arc::new(Mutex::new(HashMap::new()));
    let printer: Arc<dyn PdfPrinter> = Arc::new(WebView2PdfPrinter::new(
        handle.clone(),
        print_documents.clone(),
        &user_data,
    ));
    // `app.quit()` for the update installer; the shell exists a moment later.
    let shell_cell: Arc<OnceLock<Arc<Shell>>> = Arc::new(OnceLock::new());

    let mut engine_config = EngineConfig::default();
    engine_config.user_data_dir = user_data.clone();
    let engine_changed = {
        let sink = sink.clone();
        Arc::new(move || sink.changed(false))
    };
    let factory: Arc<dyn HostFactory> = Arc::new(TauriHostFactory::new(handle.clone()));
    let engine = Arc::new(DouyinEngine::new(factory, engine_config, engine_changed));
    let engine_port: Arc<dyn EnginePort> = Arc::new(DouyinEnginePort::new(engine));

    let mut config = AppConfig::new(
        user_data.clone(),
        downloads_dir(),
        env!("CARGO_PKG_VERSION"),
    );
    config.origin = origin;
    config.resource_dir = handle.path().resource_dir().ok();
    // `app.isPackaged`: a `tauri build` (custom-protocol) is the packaged app.
    config.packaged = !tauri::is_dev();
    let folio_handle = handle.clone();
    config.bundled_folio = Arc::new(move || {
        folio_handle
            .asset_resolver()
            .get("folio/index.html".to_string())
            .is_some()
    });
    config.runtime = RuntimeInfo {
        shell: format!("tauri {}", tauri::VERSION),
        webview: "WebView2".to_string(),
        runtime: "n/a".to_string(),
    };
    let packaged = config.packaged;
    {
        let cell = shell_cell.clone();
        config.quit = Arc::new(move || {
            if let Some(shell) = cell.get() {
                crate::window::request_quit(shell);
            }
        });
    }

    let store_port: Arc<dyn Store> = store.clone();
    let covers_port: Arc<dyn CoverCache> = covers.clone();
    let shell_cookies = cookies.clone();
    let app_state = AppState::new(AppDeps {
        store: store_port,
        engine: engine_port,
        sink,
        clock,
        os,
        http,
        cookies,
        printer: printer.clone(),
        covers: Some(covers_port),
        media_cache: Some(media_cache.clone()),
        local_covers: Some(Arc::new(LocalCoverPort(local_covers.clone()))),
        identity: None,
        config,
    });
    app_state.attach_ai(
        Arc::new(ReqwestLlmClient::new()?),
        Arc::new(FfmpegAiMedia::new()?),
    )?;
    app_state.attach_engine_handlers();

    let shell = Arc::new(Shell {
        handle: handle.clone(),
        user_data: user_data.clone(),
        store: store.clone(),
        cookies: shell_cookies,
        covers,
        media_cache,
        printer: printer.clone(),
        print_documents,
        local_covers,
        app: app_state,
        dirs,
        quitting,
        close_prompt: AtomicBool::new(false),
        background_restored: AtomicBool::new(false),
        headless,
        packaged,
        quit_flush: Mutex::new(None),
        ipc_nonce: format!("{}{}", uuid_v4(), uuid_v4()),
        zoom_bits: AtomicU64::new(preferences.zoom.to_bits()),
        top_controls: Mutex::new(None),
        normal_bounds: Mutex::new(None),
        page_loaded: AtomicBool::new(false),
    });
    let _ = shell_cell.set(shell.clone());
    app.manage(shell.clone());

    // `second-instance`: a relaunch restores the window instead of leaving an
    // invisible process behind.
    crate::win32::start_listener(handle.clone());

    let remembered = if preferences.remember_window {
        remembered_window_state(&store, &handle)
    } else {
        None
    };
    crate::window::create_main_window(&shell, &preferences, remembered)?;
    crate::window::start_top_controls_poller(shell.clone());
    start_background_tasks(&shell);
    run_smoke_hooks(&shell);
    Ok(())
}

/// Startup work that must not delay the first window.
fn start_background_tasks(shell: &Arc<Shell>) {
    // A freshly started portable copy removes older portable executables.
    if let Ok(directory) = std::env::var("PORTABLE_EXECUTABLE_DIR") {
        if !directory.is_empty() {
            let version = env!("CARGO_PKG_VERSION").to_string();
            let current = std::env::var("PORTABLE_EXECUTABLE_FILE")
                .ok()
                .map(PathBuf::from);
            tauri::async_runtime::spawn(async move {
                let removed = cleanup_old_portable_executables(
                    Path::new(&directory),
                    &version,
                    &default_arch(),
                    current.as_deref(),
                )
                .await;
                for file in removed {
                    eprintln!("[MyLike] 已清理旧便携版：{}", file.display());
                }
            });
        }
    }
    // Packaged builds check for a newer release shortly after startup.
    if shell.packaged && !shell.headless {
        let app = shell.app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(4)).await;
            let _ = app.check_update_silent().await;
        });
    }
    maybe_show_relogin_notice(shell);
}

/// Login state cannot move from Electron's Chromium to WebView2, so the first
/// Rust launch tells the user once that every account needs a new QR scan.
fn maybe_show_relogin_notice(shell: &Arc<Shell>) {
    if shell.headless {
        return;
    }
    // The notice describes the upgrade of the real data directory copied from
    // Electron. Isolated data directories (`MYLIKE_USER_DATA`, used by tests
    // and repro scripts) start without any WebView2 profile by design and have
    // nothing to "migrate", so they must never show it.
    if std::env::var_os("MYLIKE_USER_DATA").is_some() {
        return;
    }
    let marker = shell.user_data.join(".tauri-relogin-notice");
    if marker.exists() {
        return;
    }
    let accounts = shell
        .store
        .call("accounts", Value::Null)
        .ok()
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default();
    let ids: Vec<String> = accounts
        .iter()
        .filter_map(|account| {
            account
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    if ids.is_empty() {
        return;
    }
    let _ = std::fs::write(&marker, "");
    let any_profile = ids.iter().any(|id| {
        shell
            .user_data
            .join("profiles")
            .join(id)
            .join("EBWebView")
            .exists()
    });
    if any_profile {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(2)).await;
        crate::win32::message_box_ok_cancel(
            "MyLike 需要重新登录",
            "登录态无法从 Electron 版迁移到新的外壳（WebView2）。\n\n请在「账号」里逐个打开登录窗口并扫码；登录后采集、收藏与写回即可继续使用。本地数据库、已缓存的封面与下载的文件都不受影响。",
        );
    });
}

/// 验收钩子（仅当 `MYLIKE_SMOKE` 存在时生效）：`pdf=<输出路径>` / `cookie=<账号 id>`，逗号分隔。
fn run_smoke_hooks(shell: &Arc<Shell>) {
    let Ok(spec) = std::env::var("MYLIKE_SMOKE") else {
        return;
    };
    let shell = shell.clone();
    eprintln!("[mylike] smoke hooks: {spec}");
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        for item in spec.split(',') {
            let item = item.trim();
            if let Some(path) = item.strip_prefix("pdf=") {
                let html = "<!doctype html><html><head><meta charset=\"utf-8\"><title>MyLike printToPDF</title></head><body><h1>MyLike printToPDF</h1><p>中文渲染检查：收藏夹写回校验</p></body></html>";
                let result = shell.printer.print_to_pdf(html, Path::new(path));
                match result {
                    Ok(()) => eprintln!("[mylike] smoke pdf {path} -> ok"),
                    Err(error) => {
                        eprintln!(
                            "[mylike] smoke pdf {path} -> {} ({})",
                            error.code, error.message
                        )
                    }
                }
            } else if let Some(account) = item.strip_prefix("cookie=") {
                match shell
                    .cookies
                    .cookie_header(account, "https://www.douyin.com/")
                    .await
                {
                    Ok(Some(header)) => eprintln!(
                        "[mylike] smoke cookie {account} -> {} cookies",
                        header.split("; ").count()
                    ),
                    Ok(None) => eprintln!("[mylike] smoke cookie {account} -> none"),
                    Err(error) => {
                        eprintln!("[mylike] smoke cookie {account} -> error {}", error.code)
                    }
                }
            } else if let Some(url) = item.strip_prefix("stream=") {
                run_stream_smoke(&shell, url).await;
            } else if let Some(url) = item.strip_prefix("frame=") {
                run_frame_smoke(&shell, url).await;
            } else if let Some(url) = item.strip_prefix("play=") {
                run_play_smoke(&shell, url).await;
            } else if let Some(url) = item.strip_prefix("cover=") {
                run_cover_smoke(&shell, url).await;
            } else if let Some(account) = item.strip_prefix("health=") {
                run_account_smoke(&shell, account).await;
            } else if let Some(account) = item.strip_prefix("write=") {
                run_write_smoke(&shell, account).await;
            } else if let Some(target) = item.strip_prefix("mediaurl=") {
                let Some((account, work_id)) = target.split_once(':') else {
                    eprintln!("[mylike] smoke mediaurl expected accountId:workId");
                    return;
                };
                let media = shell
                    .app
                    .invoke("media", json!({ "accountId": account, "workId": work_id }))
                    .await;
                let url = media["data"]["videos"]
                    .as_array()
                    .and_then(|videos| videos.first())
                    .and_then(Value::as_str);
                if let (Some(path), Some(url)) = (std::env::var_os("MYLIKE_MEDIA_URL_FILE"), url) {
                    if let Err(error) = std::fs::write(&path, url) {
                        eprintln!("[mylike] smoke mediaurl write-error {error}");
                    } else {
                        eprintln!("[mylike] smoke mediaurl saved");
                    }
                } else {
                    eprintln!("[mylike] smoke mediaurl missing-url-or-output");
                }
            } else if let Some(target) = item.strip_prefix("transcribe=") {
                run_transcription_smoke(&shell, target).await;
            } else if let Some(marker) = item.strip_prefix("folio=") {
                run_folio_smoke(&shell, marker).await;
            } else if item == "update" {
                let update = shell.app.invoke("checkUpdate", json!({})).await;
                let summary = json!({
                    "ok": update.get("ok").and_then(Value::as_bool).unwrap_or(false),
                    "current": update["data"]["current"].as_str().unwrap_or(""),
                    "latest": update["data"]["latest"].as_str().unwrap_or(""),
                    "available": update["data"]["available"].as_bool().unwrap_or(false),
                    "error": update["data"]["error"].as_str().unwrap_or(""),
                    "errorCode": update["error"]["code"].as_str().unwrap_or("")
                });
                eprintln!("[mylike] smoke update {summary}");
            } else if item == "dialog" {
                // Writeback close prompt: custom labels and the default/ESC
                // result (ESC == keep running in the background, like the
                // Electron cancelId 0). Driven from scripts/dialog-smoke.ps1.
                let choice = crate::win32::task_dialog_continue_or_quit(
                    "写回仍在进行",
                    "写回仍在进行",
                    "还有约 3 项待写回。\n\n请选择本次执行的操作：\n\n· 后台继续进行：隐藏应用，写回结束后自动退出。\n· 关闭本次同步：停止写回并退出，未完成的操作会保留在队列中。",
                );
                eprintln!(
                    "[mylike] smoke dialog {{\"choice\":{}}}",
                    match choice {
                        Some(true) => "true",
                        Some(false) => "false",
                        None => "null",
                    }
                );
            }
        }
        shell.handle.exit(0);
    });
}

async fn run_js_smoke(shell: &Arc<Shell>, script: String, label: &str) {
    let Some(window) = shell.main_window() else {
        eprintln!("[mylike] smoke {label} -> main window unavailable");
        return;
    };
    for _ in 0..120 {
        if shell.page_loaded.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    // Each hook must not read the previous hook's cached result (play → cover
    // runs back-to-back in the same page).
    let _ = window.eval("window.__mylikeSmokeResult = ''; document.title = 'MyLike';");
    if let Err(error) = window.eval(script) {
        eprintln!("[mylike] smoke {label} -> eval failed: {error}");
        return;
    }
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let (sender, receiver) = std::sync::mpsc::channel();
        if window
            .eval_with_callback(
                "window.__mylikeSmokeResult || document.title",
                move |title| {
                    let _ = sender.send(title);
                },
            )
            .is_err()
        {
            eprintln!("[mylike] smoke {label} -> could not read result");
            return;
        }
        if let Ok(raw) = receiver.recv_timeout(Duration::from_secs(5)) {
            let title = serde_json::from_str::<String>(&raw).unwrap_or(raw);
            if !title.is_empty() && title != "MyLike" {
                eprintln!("[mylike] smoke {label} {title}");
                return;
            }
        }
    }
    eprintln!("[mylike] smoke {label} -> result timeout");
}

async fn run_stream_smoke(shell: &Arc<Shell>, url: &str) {
    let url = serde_json::to_string(url).unwrap_or_else(|_| "null".to_string());
    let script = format!(
        r#"setTimeout(async function () {{
      const url = {url};
      const result = {{}};
      const hash = function (bytes) {{ let h = 2166136261; for (let i = 0; i < bytes.length; i++) {{ h ^= bytes[i]; h = Math.imul(h, 16777619); }} return (h >>> 0).toString(16); }};
      try {{
        let response = await fetch(url, {{ headers: {{ Range: 'bytes=0-65535' }} }});
        result.rangeStatus = response.status;
        result.contentRange = response.headers.get('content-range');
        result.cors = response.headers.get('access-control-allow-origin');
        let bytes = new Uint8Array(await response.arrayBuffer());
        result.rangeLength = bytes.length;
        result.rangeHash = hash(bytes);
        response = await fetch(url, {{ headers: {{ Range: 'bytes=-65536' }} }});
        result.suffixStatus = response.status;
        result.suffixHash = hash(new Uint8Array(await response.arrayBuffer()));
        response = await fetch(url, {{ method: 'HEAD' }});
        result.headStatus = response.status;
        result.headLength = response.headers.get('content-length');
        response = await fetch(url, {{ headers: {{ Range: 'bytes=999999999999-' }} }});
        result.unsatisfiableStatus = response.status;
        result.unsatisfiableRange = response.headers.get('content-range');
        response = await fetch(url, {{ method: 'OPTIONS' }});
        result.optionsStatus = response.status;
      }} catch (error) {{ result.error = String(error && error.message ? error : error); }}
      window.__mylikeSmokeResult = 'MYLIKE_STREAM ' + JSON.stringify(result);
      document.title = window.__mylikeSmokeResult;
    }}, 0);"#
    );
    run_js_smoke(shell, script, "stream").await;
}

async fn run_play_smoke(shell: &Arc<Shell>, url: &str) {
    let url = serde_json::to_string(url).unwrap_or_else(|_| "null".to_string());
    let script = format!(
        r#"setTimeout(async function () {{
      const result = {{}};
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = {url};
      document.body.appendChild(video);
      try {{
        await new Promise(function (resolve, reject) {{
          video.onloadedmetadata = resolve;
          video.onerror = function () {{ reject(new Error(video.error && video.error.message ? video.error.message : 'media error')); }};
          setTimeout(function () {{ reject(new Error('metadata timeout')); }}, 15000);
        }});
        result.duration = video.duration;
        result.width = video.videoWidth;
        result.height = video.videoHeight;
        await video.play();
        await new Promise(function (resolve, reject) {{
          const started = Date.now();
          function tick() {{
            if (video.currentTime > 0.35) return resolve();
            if (Date.now() - started > 10000) return reject(new Error('playback timeout'));
            requestAnimationFrame(tick);
          }}
          requestAnimationFrame(tick);
        }});
        result.currentTime = video.currentTime;
        result.readyState = video.readyState;
        const target = Math.max(0, video.duration - 0.8);
        video.currentTime = target;
        await new Promise(function (resolve, reject) {{
          video.onseeked = resolve;
          video.onerror = function () {{ reject(new Error(video.error && video.error.message ? video.error.message : 'seek error')); }};
          setTimeout(function () {{ reject(new Error('seek timeout')); }}, 10000);
        }});
        result.seeked = Math.abs(video.currentTime - target) < 0.5;
      }} catch (error) {{ result.error = String(error && error.message ? error : error); }}
      video.pause();
      window.__mylikeSmokeResult = 'MYLIKE_PLAY ' + JSON.stringify(result);
      document.title = window.__mylikeSmokeResult;
    }}, 0);"#
    );
    run_js_smoke(shell, script, "play").await;
}

async fn run_cover_smoke(shell: &Arc<Shell>, url: &str) {
    let url = serde_json::to_string(url).unwrap_or_else(|_| "null".to_string());
    let script = format!(
        r#"(async function () {{
      const result = {{}};
      try {{
        const response = await fetch({url});
        result.status = response.status;
        result.contentType = response.headers.get('content-type');
        const bytes = new Uint8Array(await response.arrayBuffer());
        result.length = bytes.length;
        result.jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      }} catch (error) {{ result.error = String(error && error.message ? error : error); }}
      window.__mylikeSmokeResult = 'MYLIKE_COVER ' + JSON.stringify(result);
      document.title = window.__mylikeSmokeResult;
    }})()"#
    );
    run_js_smoke(shell, script, "cover").await;
}

async fn run_folio_smoke(shell: &Arc<Shell>, marker: &str) {
    let marker = serde_json::to_string(marker).unwrap_or_else(|_| "null".to_string());
    let script = format!(
        r#"(async function () {{
      const result = {{}};
      try {{
        const index = await fetch('http://mylike.localhost/ui/folio/index.html');
        result.indexStatus = index.status;
        const main = await fetch('http://mylike.localhost/ui/folio/js/main.js');
        result.mainStatus = main.status;
        result.installedMarker = (await main.text()).includes({marker});
      }} catch (error) {{ result.error = String(error && error.message ? error : error); }}
      window.__mylikeSmokeResult = 'MYLIKE_FOLIO ' + JSON.stringify(result);
      document.title = window.__mylikeSmokeResult;
    }})()"#
    );
    run_js_smoke(shell, script, "folio").await;
}

async fn run_transcription_smoke(shell: &Arc<Shell>, target: &str) {
    let Some((account, work_id)) = target.split_once(':') else {
        eprintln!("[mylike] smoke transcribe expected accountId:workId");
        return;
    };
    let mut media = shell
        .app
        .invoke("media", json!({ "accountId": account, "workId": work_id }))
        .await;
    for attempt in 1..=15 {
        if media.get("ok").and_then(Value::as_bool) == Some(true)
            || media["error"]["code"].as_str() != Some("BROWSER_NOT_READY")
        {
            break;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        media = shell
            .app
            .invoke("media", json!({ "accountId": account, "workId": work_id }))
            .await;
        eprintln!("[mylike] smoke transcribe media-retry {attempt}");
    }
    if media.get("ok").and_then(Value::as_bool) != Some(true) {
        eprintln!("[mylike] smoke transcribe media-error {media}");
        return;
    }
    let url = media["data"]["videos"]
        .as_array()
        .and_then(|videos| videos.first())
        .and_then(Value::as_str)
        .map(str::to_string);
    let Some(url) = url else {
        eprintln!("[mylike] smoke transcribe no-video-url");
        return;
    };
    let input = json!({ "accountId": account, "workId": work_id, "url": url });
    let started = Instant::now();
    let first = shell.app.invoke("transcribeVideo", input.clone()).await;
    let first_ms = started.elapsed().as_millis();
    let started = Instant::now();
    let second = shell.app.invoke("transcribeVideo", input).await;
    let second_ms = started.elapsed().as_millis();
    let summary = json!({
        "accountId": account,
        "workId": work_id,
        "durationMs": media["data"]["work"]["durationMs"],
        "firstOk": first.get("ok").and_then(Value::as_bool).unwrap_or(false),
        "firstMs": first_ms,
        "firstError": first.get("error"),
        "text": first["data"]["text"],
        "segments": first["data"]["segments"].as_array().map(Vec::len).unwrap_or(0),
        "secondOk": second.get("ok").and_then(Value::as_bool).unwrap_or(false),
        "secondMs": second_ms,
        "secondError": second.get("error"),
        "sameResult": first["data"] == second["data"],
        "v13CacheHit": second_ms < 100 && first["data"] == second["data"],
    });
    eprintln!("[mylike] smoke transcribe {summary}");
}

async fn run_account_smoke(shell: &Arc<Shell>, account: &str) {
    let health = shell
        .app
        .invoke("checkHealth", json!({ "accountId": account }))
        .await;
    eprintln!("[mylike] smoke health {}", health);
    let collection = shell
        .app
        .invoke(
            "collectionStart",
            json!({ "accountId": account, "mode": "incremental" }),
        )
        .await;
    eprintln!("[mylike] smoke collect {}", collection);
    tokio::time::sleep(Duration::from_secs(20)).await;
    let snapshot = shell.app.snapshot().await;
    if let Ok(snapshot) = snapshot {
        eprintln!(
            "[mylike] smoke account-snapshot collection={:?} favorites={:?}",
            snapshot.get("collection"),
            snapshot.get("favorites")
        );
    } else {
        eprintln!("[mylike] smoke account-snapshot failed");
    }
}

async fn run_write_smoke(shell: &Arc<Shell>, account: &str) {
    let health = shell
        .app
        .invoke("checkHealth", json!({ "accountId": account }))
        .await;
    if health.get("ok").and_then(Value::as_bool) != Some(true) {
        eprintln!("[mylike] smoke write {{\"stage\":\"health\",\"ok\":false}}");
        return;
    }
    let queue = shell
        .store
        .call("queueState", json!({ "accountId": account }));
    let queue = match queue {
        Ok(value) if !value.is_null() => value,
        _ => {
            eprintln!("[mylike] smoke write {{\"stage\":\"queue\",\"ok\":false}}");
            return;
        }
    };
    // The Douyin page can still be loading when the hook fires; wait for the
    // engine instead of failing the one-shot editor call with BROWSER_NOT_READY.
    let editor = {
        let mut attempts = 0;
        loop {
            attempts += 1;
            let result = shell
                .app
                .invoke(
                    "favoriteEditor",
                    json!({
                        "accountId": account,
                        "queueId": queue["queueId"],
                        "revision": queue["revision"],
                        "workId": queue["work"]["id"],
                        "refresh": true
                    }),
                )
                .await;
            let ready_error = result["error"]["code"].as_str() == Some("BROWSER_NOT_READY");
            if !ready_error || attempts >= 15 {
                break result;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    };
    let token = editor
        .get("ok")
        .and_then(Value::as_bool)
        .and_then(|_| editor["data"]["token"].as_str())
        .map(str::to_string);
    let Some(token) = token else {
        eprintln!(
            "[mylike] smoke write {{\"stage\":\"editor\",\"ok\":false,\"editor\":{},\"queue\":{}}}",
            editor, queue
        );
        return;
    };
    let name = format!("mylike-rs-{}", &uuid_v4()[..8]);
    let created = shell
        .app
        .invoke(
            "favoriteCreateFolder",
            json!({
                "accountId": account,
                "token": token,
                "name": name,
                "private": true
            }),
        )
        .await;
    let folder_id = created
        .get("ok")
        .and_then(Value::as_bool)
        .and_then(|_| created["data"]["id"].as_str())
        .map(str::to_string);
    let Some(folder_id) = folder_id else {
        let code = created["error"]["code"].as_str().unwrap_or("CREATE_FAILED");
        let message = created["error"]["message"]
            .as_str()
            .unwrap_or("")
            .replace('"', "'");
        eprintln!("[mylike] smoke write {{\"stage\":\"create\",\"ok\":false,\"code\":\"{code}\",\"message\":\"{message}\"}}");
        return;
    };
    let folders = shell
        .app
        .invoke("favoriteFolders", json!({ "accountId": account }))
        .await;
    let create_readback = folders.get("ok").and_then(Value::as_bool) == Some(true)
        && folders["data"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .any(|folder| folder["id"].as_str() == Some(folder_id.as_str()))
            })
            .unwrap_or(false);
    let deleted = shell
        .app
        .invoke(
            "favoriteFolderDeleteCloud",
            json!({
                "accountId": account,
                "folderId": folder_id
            }),
        )
        .await;
    let delete_ok = deleted.get("ok").and_then(Value::as_bool) == Some(true);
    let folders_after = shell
        .app
        .invoke("favoriteFolders", json!({ "accountId": account }))
        .await;
    let delete_readback = folders_after.get("ok").and_then(Value::as_bool) == Some(true)
        && folders_after["data"]
            .as_array()
            .map(|items| {
                !items
                    .iter()
                    .any(|folder| folder["id"].as_str() == Some(folder_id.as_str()))
            })
            .unwrap_or(false);
    // Work-level collect → read-back → uncollect → read-back. `write-smoke.mjs`
    // points the queue at a liked, not-yet-collected work so this stays net-zero.
    let work_id = queue["work"]["id"].as_str().unwrap_or("").to_string();
    let collected_before = editor["data"]["collected"].as_bool().unwrap_or(false);
    let mut work_add = false;
    let mut work_add_readback = false;
    let mut work_remove = false;
    let mut work_remove_readback = false;
    let mut work_skipped = false;
    if work_id.is_empty() || collected_before {
        work_skipped = true;
    } else {
        let saved = shell
            .app
            .invoke(
                "favoriteSave",
                json!({
                    "accountId": account,
                    "token": token,
                    "folderIds": [],
                    "removeFolderIds": []
                }),
            )
            .await;
        work_add = saved.get("ok").and_then(Value::as_bool) == Some(true);
        let after_add = shell
            .store
            .call(
                "favoriteStatus",
                json!({ "accountId": account, "workId": work_id }),
            )
            .unwrap_or(Value::Null);
        work_add_readback = after_add["collected"].as_bool() == Some(true);
        if work_add {
            let removed = shell
                .app
                .invoke(
                    "unlikeStart",
                    json!({
                        "accountId": account,
                        "workIds": [work_id],
                        "source": "favorites",
                        "mode": "single"
                    }),
                )
                .await;
            work_remove = removed.get("ok").and_then(Value::as_bool) == Some(true);
            if work_remove {
                let task_id = removed["data"]["id"].as_str().unwrap_or("").to_string();
                for _ in 0..45 {
                    let task = shell
                        .store
                        .call(
                            "unlikeTask",
                            json!({ "accountId": account, "taskId": task_id }),
                        )
                        .unwrap_or(Value::Null);
                    let status = task["status"].as_str().unwrap_or("");
                    if !status.is_empty() && status != "running" {
                        break;
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
                let after_remove = shell
                    .store
                    .call(
                        "favoriteStatus",
                        json!({ "accountId": account, "workId": work_id }),
                    )
                    .unwrap_or(Value::Null);
                work_remove_readback = after_remove["collected"].as_bool() == Some(false);
            }
        }
    }
    let mut summary = json!({
        "health": true,
        "editor": true,
        "create": true,
        "createReadback": create_readback,
        "delete": delete_ok,
        "deleteReadback": delete_readback,
        "workSkipped": work_skipped,
        "workAdd": work_add,
        "workAddReadback": work_add_readback,
        "workRemove": work_remove,
        "workRemoveReadback": work_remove_readback
    });
    if !delete_ok {
        summary["cleanupFolderId"] = Value::String(folder_id);
    }
    eprintln!("[mylike] smoke write {summary}");
}

async fn run_frame_smoke(shell: &Arc<Shell>, url: &str) {
    let url = serde_json::to_string(url).unwrap_or_else(|_| "null".to_string());
    // The child-side probe is injected by `bridge::frame_smoke_probe` into the
    // Folio frame itself: a cross-origin iframe cannot be `eval`ed from here.
    let script = format!(
        r#"(async function () {{
      const result = {{ directTauri: 'pending', nativeChild: 'pending', mainBridge: 'pending', topBridge: 'pending', folioStorage: 'pending', folioIndexedDb: 'pending', folioOrigin: '', bridgeAbsent: 'pending', probeReady: 'pending' }};
      const frame = document.createElement('iframe');
      function runChildProbe() {{
        if (!frame.contentWindow) return;
        frame.contentWindow.postMessage({{ type: 'mylike-frame-smoke-run' }}, 'http://folio.mylike.localhost');
      }}
      window.addEventListener('message', function (event) {{
        if (event.source !== frame.contentWindow || !event.data || event.data.type !== 'mylike-frame-smoke') return;
        const field = event.data.field;
        if (field in result) result[field] = event.data.value;
        if (field === 'probeReady') runChildProbe();
      }});
      window.mylike.invoke('snapshot').then(function () {{ result.mainBridge = 'ACCEPTED'; runChildProbe(); }}, function () {{ result.mainBridge = 'REJECTED'; }});
      frame.src = {url};
      document.body.appendChild(frame);
      setTimeout(function () {{
        window.__mylikeSmokeResult = 'MYLIKE_FRAME ' + JSON.stringify(result);
        document.title = window.__mylikeSmokeResult;
      }}, 10000);
    }})()"#
    );
    run_js_smoke(shell, script, "frame").await;
}
