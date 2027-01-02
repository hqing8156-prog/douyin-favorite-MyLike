//! Port implementations `mylike-app` needs from the shell: storage, events,
//! cookies, HTTP, cover cache, OS services and the (not yet ported) PDF
//! printer. None of these live in `mylike-app` because that crate stays
//! Tauri-free and unit-testable.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use mylike_app::ports::CoverCache;
use mylike_core::{media_url_expired, uuid_v4, AppError, AppPreferences};
use mylike_services::cover_cache::{
    cover_cache_name, cover_cache_names, image_content_type, legacy_cover_cache_name,
    resolve_cover_cache_dir, COVER_CACHE_MAX_BYTES,
};
use mylike_services::http::{DEFAULT_REFERER, DEFAULT_USER_AGENT};
use mylike_services::traits::{
    Clock, CookieProvider, EventSink, HttpClient, HttpRequest, HttpResponse, OsServices, Store,
};
use mylike_services::BoxFuture;
use mylike_storage::Storage;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::shell::MAIN_WINDOW;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/// `Store` over the single SQLite connection (`Arc<Mutex<Storage>>`).
pub struct StorageStore(pub Arc<Mutex<Storage>>);

impl Store for StorageStore {
    fn call(&self, method: &str, input: Value) -> Result<Value, AppError> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .call(method, input)
    }
}

pub fn read_preferences(store: &StorageStore) -> Result<AppPreferences, AppError> {
    let value = store.call("appPreferences", json!({}))?;
    AppPreferences::parse(&value)
}

// ---------------------------------------------------------------------------
// Directories resolved from preferences (invalidated like the TS caches)
// ---------------------------------------------------------------------------

/// `coverDirectoryCache` / `folioServeRoot` from `src/main/index.ts`.
#[derive(Default)]
pub struct DirCache {
    pub cover: Mutex<Option<PathBuf>>,
    pub folio: Mutex<Option<Option<PathBuf>>>,
}

impl DirCache {
    pub fn invalidate(&self) {
        *self.cover.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.folio.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

pub struct TauriSink {
    handle: AppHandle,
    quitting: Arc<AtomicBool>,
    logs_dir: PathBuf,
    dirs: Arc<DirCache>,
}

impl TauriSink {
    pub fn new(
        handle: AppHandle,
        quitting: Arc<AtomicBool>,
        logs_dir: PathBuf,
        dirs: Arc<DirCache>,
    ) -> Self {
        Self {
            handle,
            quitting,
            logs_dir,
            dirs,
        }
    }
}

impl EventSink for TauriSink {
    /// `changed()` — only while the app is not quitting.
    fn changed(&self, _committed: bool) {
        if self.quitting.load(Ordering::SeqCst) {
            return;
        }
        let _ = self.handle.emit_to(MAIN_WINDOW, "mylike:changed", ());
    }

    /// `AppSink` owns `record`; the outer sink is only asked for `changed`.
    fn record(&self, _account_id: &str, _event: Value) {}

    fn emit(&self, channel: &str, payload: Value) {
        if self.quitting.load(Ordering::SeqCst) {
            return;
        }
        if channel == "mylike:folio-progress" {
            // A finished download may have installed the reader files.
            let state = payload.get("state").and_then(Value::as_str).unwrap_or("");
            if state == "done" || state == "failed" {
                self.dirs.invalidate();
            }
        }
        let _ = self.handle.emit_to(MAIN_WINDOW, channel, payload);
    }

    fn log(&self, line: &str) {
        append_log(&self.logs_dir.join("app.log"), line);
    }

    fn log_named(&self, file: &str, line: &str) {
        append_named_log(&self.logs_dir, file, line);
    }
}

/// Appends `line` to `logs_dir/file` (used by [`EventSink::log_named`]).
pub fn append_named_log(logs_dir: &Path, file: &str, line: &str) {
    append_log(&logs_dir.join(file), line);
}

/// `===== {new Date().toISOString()} 应用启动 =====` for `ai-classification.log`.
pub fn ai_classification_startup_line(now_ms: i64) -> String {
    format!(
        "===== {} 应用启动 =====",
        mylike_app::cover_precache::iso_timestamp(now_ms)
    )
}

pub fn append_log(path: &Path, line: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        use std::io::Write;
        let _ = writeln!(file, "{stamp} {line}");
    }
}

// ---------------------------------------------------------------------------
// Cookies (R4)
// ---------------------------------------------------------------------------

/// Exports the Cookie header of an account's WebView2 profile.
///
/// An open engine window (`mylike-account-<accountId>-*`) is read directly.
/// Otherwise a temporary hidden window on the account's profile directory is
/// opened, read and destroyed, so downloads keep working after the engine
/// released the window.
pub struct TauriCookies {
    handle: AppHandle,
    user_data: PathBuf,
    probes: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl TauriCookies {
    pub fn new(handle: AppHandle, user_data: PathBuf) -> Self {
        Self {
            handle,
            user_data,
            probes: Mutex::new(HashMap::new()),
        }
    }

    fn from_engine_window(
        &self,
        account_id: &str,
        url: &tauri::Url,
    ) -> Result<Option<String>, AppError> {
        let prefix = format!("mylike-account-{account_id}-");
        let window = self
            .handle
            .webview_windows()
            .into_values()
            .find(|window| window.label().starts_with(&prefix));
        let Some(window) = window else {
            return Ok(None);
        };
        let cookies = window.cookies_for_url(url.clone()).map_err(|error| {
            AppError::new("NETWORK_ERROR", format!("无法读取账号 Cookie：{error}"))
        })?;
        Ok(join_cookies(cookies.iter().map(|cookie| {
            (cookie.name().to_string(), cookie.value().to_string())
        })))
    }

    fn probe_lock(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut probes = self.probes.lock().unwrap_or_else(|p| p.into_inner());
        probes
            .entry(account_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    async fn from_profile_probe(
        &self,
        account_id: &str,
        url: &tauri::Url,
    ) -> Result<Option<String>, AppError> {
        let profile = mylike_douyin::engine::profile_dir_for(&self.user_data, account_id);
        if !profile.exists() {
            return Ok(None);
        }
        let lock = self.probe_lock(account_id);
        let _guard = lock.lock().await;
        // The engine may have opened the window while we waited for the lock.
        if let Some(header) = self.from_engine_window(account_id, url)? {
            return Ok(Some(header));
        }
        let label = format!("mylike-cookie-{account_id}-{}", uuid_v4());
        let url: tauri::Url = "about:blank"
            .parse()
            .map_err(|error| AppError::new("NETWORK_ERROR", format!("页面地址无效：{error}")))?;
        let window = tauri::WebviewWindowBuilder::new(
            &self.handle,
            label,
            tauri::WebviewUrl::External(url.clone()),
        )
        .title("MyLike · Cookie")
        .visible(false)
        .data_directory(profile)
        .build();
        // A busy profile (the engine is opening it) simply yields no cookies.
        let window = match window {
            Ok(window) => {
                if trace() {
                    eprintln!("[mylike] cookie: probe window built for {account_id}");
                }
                window
            }
            Err(error) => {
                if trace() {
                    eprintln!("[mylike] cookie: probe window failed: {error}");
                }
                return Ok(None);
            }
        };
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        // WebView2 applies domain, path, secure and expiry rules for this exact
        // URL. Never fall back to the account's entire cookie jar.
        let cookies = window.cookies_for_url(url.clone()).unwrap_or_default();
        let pairs = cookies
            .iter()
            .map(|cookie| (cookie.name().to_string(), cookie.value().to_string()));
        let _ = window.destroy();
        if trace() {
            eprintln!("[mylike] cookie: probe read {} cookies", cookies.len());
        }
        Ok(join_cookies(pairs))
    }
}

fn trace() -> bool {
    std::env::var("MYLIKE_TRACE")
        .map(|value| value == "1")
        .unwrap_or(false)
}

fn join_cookies(pairs: impl Iterator<Item = (String, String)>) -> Option<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    for (name, value) in pairs {
        if seen.insert(name.clone()) {
            parts.push(format!("{name}={value}"));
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("; "))
    }
}

impl CookieProvider for TauriCookies {
    fn cookie_header<'a>(
        &'a self,
        account_id: &'a str,
        url: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, AppError>> {
        Box::pin(async move {
            if account_id.is_empty() {
                return Ok(None);
            }
            let url = tauri::Url::parse(url)
                .map_err(|_| AppError::new("NETWORK_ERROR", "无法解析媒体地址。"))?;
            if let Some(header) = self.from_engine_window(account_id, &url)? {
                return Ok(Some(header));
            }
            self.from_profile_probe(account_id, &url).await
        })
    }
}

// ---------------------------------------------------------------------------
// HTTP (media cache)
// ---------------------------------------------------------------------------

/// `fetchMediaResponse` from `src/main/index.ts:326-349`: the account session
/// first (when a cookie is available), then the UI session, each with and
/// without the Douyin `Referer`.
pub async fn fetch_media_response(
    http: &Arc<dyn HttpClient>,
    cookies: &Arc<dyn CookieProvider>,
    remote: &str,
    account: Option<&str>,
) -> Result<HttpResponse, AppError> {
    if media_url_expired(remote, now_ms()) {
        return Err(AppError::new(
            "MEDIA_URL_EXPIRED",
            "媒体地址已过期，请重新打开作品后再试。",
        ));
    }
    let account_cookie = match account {
        Some(account_id) => cookies
            .cookie_header(account_id, remote)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let mut sessions: Vec<Option<String>> = Vec::new();
    if account_cookie.is_some() {
        sessions.push(account_cookie.clone());
    }
    sessions.push(None);
    let mut failure = "无法从抖音 CDN 获取媒体。".to_string();
    for cookie in sessions {
        for referer in [Some(DEFAULT_REFERER), None] {
            let mut request = HttpRequest::new(remote);
            request = request.header("User-Agent", DEFAULT_USER_AGENT);
            if let Some(referer) = referer {
                request = request.header("Referer", referer);
            }
            if let Some(cookie) = &cookie {
                request = request.header("Cookie", cookie.clone());
            }
            match http.get(request).await {
                Ok(response) if response.ok() => return Ok(response),
                Ok(response) => failure = format!("HTTP {}", response.status),
                Err(error) => failure = error.message,
            }
        }
    }
    Err(AppError::new("MEDIA_DOWNLOAD_FAILED", failure))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Cover cache
// ---------------------------------------------------------------------------

type CoverFetch = Result<Vec<u8>, String>;

enum CoverSlot {
    Wait(tokio::sync::broadcast::Receiver<CoverFetch>),
    Lead(tokio::sync::broadcast::Sender<CoverFetch>),
}

/// `downloadCover` / `cachedCover` / the `mylike://cover` handler.
pub struct CoverStore {
    store: Arc<StorageStore>,
    http: Arc<dyn HttpClient>,
    cookies: Arc<dyn CookieProvider>,
    user_data: String,
    clock: Arc<dyn Clock>,
    dirs: Arc<DirCache>,
    logs_dir: PathBuf,
    inflight: Mutex<HashMap<String, tokio::sync::broadcast::Sender<CoverFetch>>>,
    reported: Mutex<HashSet<String>>,
}

impl CoverStore {
    pub fn new(
        store: Arc<StorageStore>,
        http: Arc<dyn HttpClient>,
        cookies: Arc<dyn CookieProvider>,
        user_data: PathBuf,
        clock: Arc<dyn Clock>,
        dirs: Arc<DirCache>,
    ) -> Self {
        let logs_dir = user_data.join("logs");
        Self {
            store,
            http,
            cookies,
            user_data: user_data.to_string_lossy().to_string(),
            clock,
            dirs,
            logs_dir,
            inflight: Mutex::new(HashMap::new()),
            reported: Mutex::new(HashSet::new()),
        }
    }

    pub fn directory(&self) -> PathBuf {
        if let Some(directory) = self
            .dirs
            .cover
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            return directory;
        }
        let configured = read_preferences(&self.store)
            .map(|preferences| preferences.cover_cache_path)
            .unwrap_or_default();
        let directory = resolve_cover_cache_dir(Some(&configured), &self.user_data);
        *self.dirs.cover.lock().unwrap_or_else(|p| p.into_inner()) = Some(directory.clone());
        directory
    }

    /// `cachedCover(remote)` — every known extension plus the legacy `.img`.
    pub fn is_cached(&self, remote: &str) -> bool {
        let directory = self.directory();
        cover_cache_names(remote)
            .into_iter()
            .chain(std::iter::once(legacy_cover_cache_name(remote)))
            .any(|name| directory.join(name).is_file())
    }

    /// Reads the cached bytes and renames a stale extension file, exactly like
    /// `coverResponse` does.
    pub fn read_cached(&self, remote: &str) -> Option<Vec<u8>> {
        let directory = self.directory();
        for name in cover_cache_names(remote)
            .into_iter()
            .chain(std::iter::once(legacy_cover_cache_name(remote)))
        {
            let path = directory.join(&name);
            let Ok(bytes) = std::fs::read(&path) else {
                continue;
            };
            let preferred = cover_cache_name(remote, &bytes);
            if preferred != name {
                let to = directory.join(&preferred);
                if to.exists() {
                    let _ = std::fs::remove_file(&path);
                } else {
                    let _ = std::fs::rename(&path, &to);
                }
            }
            return Some(bytes);
        }
        None
    }

    /// Claims the in-flight slot for `key`. No guard is held after this
    /// returns, so the caller's future stays `Send`.
    fn claim(&self, key: &str) -> CoverSlot {
        let mut inflight = self.inflight.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(sender) = inflight.get(key) {
            return CoverSlot::Wait(sender.subscribe());
        }
        let (sender, _) = tokio::sync::broadcast::channel(1);
        inflight.insert(key.to_string(), sender.clone());
        CoverSlot::Lead(sender)
    }

    /// `downloadCover(remote, accountId)` — one in-flight task per
    /// account + address, so a list of identical covers fetches once.
    pub async fn download(&self, remote: &str, account: Option<&str>) -> CoverFetch {
        if media_url_expired(remote, self.clock.now_ms()) {
            return Err("signed URL expired".to_string());
        }
        let key = format!("{}:{}", account.unwrap_or("ui"), remote);
        let sender = match self.claim(&key) {
            CoverSlot::Wait(mut receiver) => {
                return receiver
                    .recv()
                    .await
                    .unwrap_or_else(|_| Err("image unavailable".to_string()));
            }
            CoverSlot::Lead(sender) => sender,
        };
        let result = self.fetch_with_retries(remote, account).await;
        if let Ok(bytes) = &result {
            self.write_cache(remote, bytes);
        }
        self.inflight
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&key);
        let _ = sender.send(result.clone());
        result
    }

    async fn fetch_with_retries(&self, remote: &str, account: Option<&str>) -> CoverFetch {
        let account_cookie = match account {
            Some(account_id) => self
                .cookies
                .cookie_header(account_id, remote)
                .await
                .ok()
                .flatten(),
            None => None,
        };
        let mut attempts: Vec<(Option<String>, Option<&'static str>)> = Vec::new();
        if let Some(cookie) = &account_cookie {
            attempts.push((Some(cookie.clone()), Some(DEFAULT_REFERER)));
            attempts.push((Some(cookie.clone()), None));
        }
        attempts.push((None, Some(DEFAULT_REFERER)));
        attempts.push((None, None));
        let mut failure = "image unavailable".to_string();
        for (cookie, referer) in attempts {
            match self.fetch_once(remote, cookie.as_deref(), referer).await {
                Ok(bytes) => return Ok(bytes),
                Err(message) => failure = message,
            }
        }
        Err(failure)
    }

    async fn fetch_once(
        &self,
        remote: &str,
        cookie: Option<&str>,
        referer: Option<&str>,
    ) -> CoverFetch {
        let mut request = HttpRequest::new(remote);
        request = request.header("User-Agent", DEFAULT_USER_AGENT);
        if let Some(referer) = referer {
            request = request.header("Referer", referer);
        }
        if let Some(cookie) = cookie {
            request = request.header("Cookie", cookie.to_string());
        }
        let response = self
            .http
            .get(request)
            .await
            .map_err(|error| error.message)?;
        if !response.ok() {
            return Err(format!("HTTP {}", response.status));
        }
        let content_type = response.content_type.clone().unwrap_or_default();
        if !content_type.starts_with("image/") {
            return Err(format!(
                "not an image ({})",
                if content_type.is_empty() {
                    "unknown"
                } else {
                    content_type.as_str()
                }
            ));
        }
        let bytes = response.body;
        if bytes.is_empty() || bytes.len() as u64 > COVER_CACHE_MAX_BYTES {
            return Err("image too large".to_string());
        }
        if !image_content_type(&bytes).starts_with("image/") {
            return Err("unsupported image".to_string());
        }
        Ok(bytes)
    }

    /// Best effort: a broken custom directory must not stop covers rendering.
    fn write_cache(&self, remote: &str, bytes: &[u8]) {
        let directory = self.directory();
        if let Err(error) = std::fs::create_dir_all(&directory) {
            eprintln!("[cover] cache directory failed: {error}");
            return;
        }
        let file = directory.join(cover_cache_name(remote, bytes));
        let temporary = directory.join(format!(
            "{}.{}.tmp",
            file.file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_else(|| "cover".to_string()),
            uuid_v4()
        ));
        if let Err(error) = std::fs::write(&temporary, bytes) {
            eprintln!("[cover] cache write failed: {error}");
            let _ = std::fs::remove_file(&temporary);
            return;
        }
        if let Err(error) = std::fs::rename(&temporary, &file) {
            eprintln!("[cover] cache write failed: {error}");
            let _ = std::fs::remove_file(&temporary);
        }
    }

    /// The on-disk trail for CDN refusals plus `invalidateCoverUrl` for
    /// addresses the CDN no longer serves.
    pub fn report_failure(&self, remote: &str, account: Option<&str>, message: &str) {
        let failure = format!("{message}|{remote}");
        {
            let mut reported = self.reported.lock().unwrap_or_else(|p| p.into_inner());
            if reported.contains(&failure) {
                return;
            }
            if reported.len() > 2_000 {
                reported.clear();
            }
            reported.insert(failure);
        }
        eprintln!("[cover] {remote}: {message}");
        let clipped: String = remote.chars().take(400).collect();
        append_log(
            &self.logs_dir.join("covers.log"),
            &format!("{} {message} {clipped}", account.unwrap_or("-")),
        );
        if cover_url_gone(message) {
            let _ = self
                .store
                .call("invalidateCoverUrl", json!({ "url": remote }));
        }
    }

    /// Owned-argument variant for `MediaCache`'s `cacheImage` closure.
    pub async fn cache_owned(
        self: &Arc<Self>,
        remote: String,
        account: Option<String>,
    ) -> Result<(), AppError> {
        self.download(&remote, account.as_deref())
            .await
            .map(|_| ())
            .map_err(|message| AppError::new("NETWORK_ERROR", message))
    }
}

fn cover_url_gone(message: &str) -> bool {
    matches!(message, "HTTP 400" | "HTTP 403" | "HTTP 404" | "HTTP 410")
        || message.starts_with("not an image")
        || message == "unsupported image"
}

impl CoverCache for CoverStore {
    fn cache<'a>(
        &'a self,
        remote: &'a str,
        account_id: Option<&'a str>,
    ) -> BoxFuture<'a, Result<(), AppError>> {
        Box::pin(async move {
            self.download(remote, account_id)
                .await
                .map(|_| ())
                .map_err(|message| AppError::new("NETWORK_ERROR", message))
        })
    }

    fn cached<'a>(&'a self, remote: &'a str) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async move { Ok(self.is_cached(remote)) })
    }
}

// ---------------------------------------------------------------------------
// OS services
// ---------------------------------------------------------------------------

pub struct Win32Os {
    _handle: AppHandle,
}

impl Win32Os {
    pub fn new(handle: AppHandle) -> Self {
        Self { _handle: handle }
    }
}

impl OsServices for Win32Os {
    fn open_path(&self, path: &str) -> Result<(), AppError> {
        crate::win32::open_shell_target(path)
            .map_err(|_| AppError::new("OPEN_FOLDER_FAILED", "无法打开文件夹，请稍后重试。"))
    }

    fn open_url(&self, url: &str) -> Result<(), AppError> {
        crate::win32::open_shell_target(url).map_err(|_| {
            AppError::new(
                "OPEN_BROWSER_FAILED",
                "无法打开系统默认浏览器，请稍后重试。",
            )
        })
    }

    fn reveal_in_folder(&self, path: &str) -> Result<(), AppError> {
        crate::win32::reveal_in_folder(path).map_err(|_| {
            AppError::new("OPEN_FOLDER_FAILED", "无法在文件夹中定位文件，请稍后重试。")
        })
    }

    fn pick_directory(&self, title: &str) -> Result<Option<String>, AppError> {
        crate::win32::pick_folder(title).map_err(|error| {
            AppError::new(
                "PICK_DIRECTORY_FAILED",
                format!("无法打开文件夹选择器，请稍后重试。（{error}）"),
            )
        })
    }

    fn pick_directories(&self, title: &str) -> Result<Option<Vec<String>>, AppError> {
        crate::win32::pick_folders(title, true).map_err(|error| {
            AppError::new(
                "PICK_DIRECTORY_FAILED",
                format!("无法打开文件夹选择器，请稍后重试。（{error}）"),
            )
        })
    }

    fn write_clipboard(&self, text: &str) -> Result<(), AppError> {
        crate::win32::set_clipboard_text(text).map_err(|error| {
            AppError::new(
                "CLIPBOARD_FAILED",
                format!("无法写入剪贴板，请稍后重试。（{error}）"),
            )
        })
    }

    /// No toast backend without a plugin; the line stays in the local log.
    fn notify(&self, title: &str, body: &str) {
        eprintln!("[MyLike] {title}: {body}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mylike_services::ai_classifier::AI_CLASSIFICATION_LOG;

    fn scratch_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("mylike-t6a-{tag}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn named_log_writes_only_the_requested_file() {
        let dir = scratch_dir("named-log");
        append_named_log(&dir, AI_CLASSIFICATION_LOG, "[AI] line");
        append_log(&dir.join("app.log"), "app line");

        let ai_path = dir.join("ai-classification.log");
        let ai = std::fs::read_to_string(&ai_path).unwrap();
        assert!(ai.ends_with(" [AI] line\n"), "{ai:?}");
        assert!(!ai.contains("app line"));
        let app = std::fs::read_to_string(dir.join("app.log")).unwrap();
        assert!(app.ends_with(" app line\n"), "{app:?}");
        assert!(!app.contains("[AI] line"));

        let _ = std::fs::remove_dir_all(&dir);
        assert!(!ai_path.exists());
    }

    #[test]
    fn startup_line_matches_javascript_iso_format() {
        assert_eq!(
            ai_classification_startup_line(0),
            "===== 1970-01-01T00:00:00.000Z 应用启动 ====="
        );
        assert_eq!(
            ai_classification_startup_line(1_700_000_000_000),
            "===== 2023-11-14T22:13:20.000Z 应用启动 ====="
        );
        assert_eq!(
            ai_classification_startup_line(1_709_164_800_000),
            "===== 2024-02-29T00:00:00.000Z 应用启动 ====="
        );
    }

    #[test]
    fn startup_line_appends_once_to_ai_classification_log() {
        let dir = scratch_dir("startup");
        let line = ai_classification_startup_line(1_709_164_800_000);
        append_named_log(&dir, AI_CLASSIFICATION_LOG, &line);
        let content = std::fs::read_to_string(dir.join("ai-classification.log")).unwrap();
        let matches = content
            .lines()
            .filter(|line| line.contains("===== 2024-02-29T00:00:00.000Z 应用启动 ====="))
            .count();
        assert_eq!(matches, 1, "{content:?}");
        assert!(!dir.join("app.log").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
