//! `src/shared/download.ts` plus the `downloadVideo` / `downloadWork` commands
//! of `src/main/index.ts` (~750 lines).
//!
//! Boundaries:
//!
//! * bytes come from [`HttpClient::get_stream`]; the Douyin ladder
//!   (`[account cookie, no cookie] × [Referer, no Referer]`) is rebuilt here,
//!   so the client passed in must be a **plain** one (no implicit headers);
//! * the account cookie comes from [`CookieProvider`] (S5 wires WebView2
//!   `CookieManager`);
//! * text works are printed through [`PdfPrinter`] (S5 implements
//!   `printToPdf`); everything else — including the A4 HTML with embedded
//!   images — is assembled here;
//! * progress goes through the `on_progress` callback; S5 forwards it to
//!   `mylike:download-progress` ([`DOWNLOAD_PROGRESS_CHANNEL`]);
//! * pause/cancel use [`CancelToken`]: a paused transfer waits between chunks,
//!   a cancelled one throws `DOWNLOAD_CANCELLED` and removes the partial file.
//!
//! Known deviation: TS creates the target file only after a response is
//! accepted; here the name is reserved while handling the response head, which
//! is the same point in time for a streaming client. A rejected attempt leaves
//! no file behind (it is removed before the next attempt).

use crate::article_export::{normalise_article_caption, unescape_article_markdown};
use crate::cover_cache::image_content_type;
use crate::http::{DEFAULT_REFERER, DEFAULT_USER_AGENT};
use crate::task::CancelToken;
use crate::traits::{
    CookieProvider, EventSink, HttpClient, HttpRequest, PdfPrinter, ResponseHead, Store,
    StreamEvent, StreamHandler,
};
use crate::BoxFuture;
use mylike_core::{media_url_expired, safe_media_url, slice_utf16, uuid_v4, AppError};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;
use unicode_normalization::UnicodeNormalization;

/// `DOWNLOAD_PROGRESS` channel name (`src/shared/channels.ts`).
pub const DOWNLOAD_PROGRESS_CHANNEL: &str = "mylike:download-progress";

const MAX_IMAGE_BYTES: u64 = 8_000_000;
const MAX_ARTICLE_IMAGE_BYTES: u64 = 40_000_000;
const MAX_MARKDOWN_IMAGES: usize = 100;
const UNIQUE_ATTEMPTS: usize = 10_000;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const PRINT_TICK: Duration = Duration::from_millis(120);

/// Internal marker: the response head was rejected, so the ladder continues
/// with the next session/referer combination.
const HEAD_REJECTED: &str = "DOWNLOAD_HEAD_REJECTED";

// ---------------------------------------------------------------------------
// shared/download.ts
// ---------------------------------------------------------------------------

/// Progress of one work export, emitted while the download command runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub account_id: String,
    pub work_id: String,
    /// 1-based index of the media item currently being transferred.
    pub current: i64,
    /// Number of media items this export transfers.
    pub total: i64,
    pub received_bytes: i64,
    /// Size of the current item when the CDN reports a content length.
    pub total_bytes: Option<i64>,
    /// Overall completion in 0..1 when the exporter reports it directly.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fraction: Option<f64>,
}

/// Overall completion in 0..1; `None` while nothing measurable has been
/// transferred, so the UI can show an indeterminate indicator.
pub fn download_progress_fraction(progress: &DownloadProgress) -> Option<f64> {
    if let Some(fraction) = progress.fraction {
        if fraction.is_finite() {
            return Some(fraction.clamp(0.0, 1.0));
        }
    }
    let item = match progress.total_bytes {
        Some(total) if total > 0 => Some((progress.received_bytes as f64 / total as f64).min(1.0)),
        _ => None,
    };
    match item {
        None => {
            if progress.current > 1 {
                Some((progress.current - 1) as f64 / progress.total as f64)
            } else {
                None
            }
        }
        Some(item) => {
            Some((((progress.current - 1) as f64 + item) / progress.total as f64).min(1.0))
        }
    }
}

pub type DownloadProgressFn = Arc<dyn Fn(DownloadProgress) + Send + Sync>;
pub type ByteProgressFn = Arc<dyn Fn(u64, Option<u64>) + Send + Sync>;
/// `emit(current, total, receivedBytes, totalBytes, fraction)`.
pub type EmitFn = Arc<dyn Fn(i64, i64, u64, Option<u64>, Option<f64>) + Send + Sync>;

// ---------------------------------------------------------------------------
// Inputs / outputs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct DownloadVideoInput {
    pub account_id: String,
    pub work_id: String,
    pub title: String,
    pub url: String,
    pub folder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MediaType {
    Video,
    Gallery,
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GalleryLayout {
    Folder,
    Flat,
}

#[derive(Debug, Clone)]
pub struct DownloadImageInput {
    pub url: String,
    pub live_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DownloadWorkInput {
    pub account_id: String,
    pub work_id: String,
    pub media_type: MediaType,
    pub title: String,
    pub author: String,
    pub published_at: i64,
    pub caption: String,
    pub videos: Vec<String>,
    pub images: Vec<DownloadImageInput>,
    pub folder: Option<String>,
    pub gallery_layout: Option<GalleryLayout>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoDownloadResult {
    pub file_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkDownloadResult {
    pub file_names: Vec<String>,
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

fn sanitize_segment(value: &str) -> String {
    let normalized: String = value.nfkc().collect();
    let replaced: String = normalized
        .chars()
        .map(|character| match character {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if (c as u32) <= 0x1f => '_',
            other => other,
        })
        .collect();
    let trimmed_end = strip_trailing_dots_and_spaces(&replaced);
    let trimmed = trimmed_end.trim();
    let sliced = slice_utf16(trimmed, 100);
    strip_trailing_dots_and_spaces(&sliced)
}

/// Title sanitizer: identical to [`sanitize_segment`] except that TS does not
/// `.trim()` between the two trailing-strip passes.
fn sanitize_title(value: &str) -> String {
    let normalized: String = value.nfkc().collect();
    let replaced: String = normalized
        .chars()
        .map(|character| match character {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if (c as u32) <= 0x1f => '_',
            other => other,
        })
        .collect();
    let trimmed_end = strip_trailing_dots_and_spaces(&replaced);
    let sliced = slice_utf16(&trimmed_end, 100);
    strip_trailing_dots_and_spaces(&sliced)
}

fn strip_trailing_dots_and_spaces(value: &str) -> String {
    value.trim_end_matches(['.', ' ']).to_string()
}

fn is_reserved_device_name(value: &str) -> bool {
    let upper = value.to_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn cancelled() -> AppError {
    AppError::new("DOWNLOAD_CANCELLED", "下载已终止。")
}

fn download_extension(content_type: &str) -> &'static str {
    match content_type {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        "image/svg+xml" => "svg",
        _ => "img",
    }
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn html_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Media kinds
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MediaKind {
    Video,
    Image,
    LiveVideo,
}

impl MediaKind {
    fn default_failure(self) -> &'static str {
        match self {
            Self::Video => "无法从抖音 CDN 获取视频。",
            Self::Image => "无法从抖音 CDN 获取图片。",
            Self::LiveVideo => "无法从抖音 CDN 获取实况视频。",
        }
    }
    fn http_failure(self, status: u16) -> String {
        match self {
            Self::Video => format!("视频下载失败：HTTP {status}。"),
            Self::Image => format!("图片下载失败：HTTP {status}。"),
            Self::LiveVideo => format!("实况视频下载失败：HTTP {status}。"),
        }
    }
    fn not_media(self) -> &'static str {
        match self {
            Self::Video => "抖音返回的内容不是视频文件，请刷新作品后重试。",
            Self::Image => "抖音返回的内容不是图片。",
            Self::LiveVideo => "抖音返回的内容不是实况视频，请刷新作品后重试。",
        }
    }
    fn transport_failure(self, message: &str) -> String {
        match self {
            Self::Video => format!("视频下载失败：{message}"),
            Self::Image => format!("图片下载失败：{message}"),
            Self::LiveVideo => format!("实况视频下载失败：{message}"),
        }
    }
    fn save_failure(self, message: &str) -> String {
        match self {
            Self::Video => format!("视频保存失败：{message}"),
            Self::Image => format!("图片保存失败：{message}"),
            Self::LiveVideo => format!("实况视频保存失败：{message}"),
        }
    }
    fn empty_file(self) -> &'static str {
        match self {
            Self::Video => "下载到的视频文件为空。",
            Self::Image => "下载到的图片为空。",
            Self::LiveVideo => "下载到的实况视频为空。",
        }
    }
    fn accepts(self, content_type: &str) -> bool {
        if content_type.is_empty() {
            return true;
        }
        match self {
            Self::Video | Self::LiveVideo => {
                content_type.starts_with("video/")
                    || content_type.starts_with("application/octet-stream")
            }
            Self::Image => content_type.starts_with("image/"),
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum ExtensionRule {
    Fixed(&'static str),
    FromContentType,
}

impl ExtensionRule {
    fn resolve(self, content_type: &str) -> String {
        match self {
            Self::Fixed(extension) => extension.to_string(),
            Self::FromContentType => {
                if content_type.contains("webm") {
                    "webm".into()
                } else if content_type.contains("quicktime") {
                    "mov".into()
                } else {
                    "mp4".into()
                }
            }
        }
    }
}

enum TransferSink {
    File {
        directory: PathBuf,
        stem: String,
        extension: ExtensionRule,
    },
    Memory {
        limit: Option<u64>,
    },
}

#[derive(Default)]
struct TransferState {
    file: Option<tokio::fs::File>,
    path: Option<PathBuf>,
    file_name: Option<String>,
    buffer: Vec<u8>,
    received: u64,
    total: Option<u64>,
    last_report: Option<Instant>,
}

struct TransferOutcome {
    path: Option<PathBuf>,
    file_name: Option<String>,
    bytes: Vec<u8>,
    received: u64,
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

pub struct DownloadService {
    store: Arc<dyn Store>,
    http: Arc<dyn HttpClient>,
    cookies: Arc<dyn CookieProvider>,
    printer: Arc<dyn PdfPrinter>,
    sink: Arc<dyn EventSink>,
    /// OS downloads directory; `appPreferences.downloadPath` overrides it.
    downloads_dir: PathBuf,
}

impl DownloadService {
    pub fn new(
        store: Arc<dyn Store>,
        http: Arc<dyn HttpClient>,
        cookies: Arc<dyn CookieProvider>,
        printer: Arc<dyn PdfPrinter>,
        sink: Arc<dyn EventSink>,
        downloads_dir: PathBuf,
    ) -> Self {
        Self {
            store,
            http,
            cookies,
            printer,
            sink,
            downloads_dir,
        }
    }

    /// Emits `mylike:download-progress` through the [`EventSink`].
    pub fn progress_emitter(&self, account_id: &str, work_id: &str) -> DownloadProgressFn {
        let sink = self.sink.clone();
        let account_id = account_id.to_string();
        let work_id = work_id.to_string();
        Arc::new(move |progress: DownloadProgress| {
            let mut payload = serde_json::to_value(&progress).unwrap_or(Value::Null);
            if let Value::Object(map) = &mut payload {
                map.insert("accountId".into(), json!(account_id.clone()));
                map.insert("workId".into(), json!(work_id.clone()));
            }
            sink.emit(DOWNLOAD_PROGRESS_CHANNEL, payload);
        })
    }

    /// `downloadDirectory`: preference path, else `<downloads>/MyLike`, plus the
    /// sanitized folder segment.
    async fn download_directory(&self, folder: Option<&str>) -> Result<PathBuf, AppError> {
        let preferences = self.store.call("appPreferences", json!({}))?;
        let configured = preferences
            .get("downloadPath")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let base = match configured {
            Some(path) => std::path::absolute(&path).unwrap_or(path),
            None => self.downloads_dir.join("MyLike"),
        };
        let Some(folder) = folder else {
            tokio::fs::create_dir_all(&base)
                .await
                .map_err(|error| AppError::new("MEDIA_DOWNLOAD_FAILED", format!("{error}")))?;
            return Ok(base);
        };
        let name = sanitize_segment(folder);
        if name.is_empty() || name == "." || name == ".." {
            return Err(AppError::new(
                "INVALID_INPUT",
                "收藏夹名称无法用作文件夹名。",
            ));
        }
        let directory = base.join(&name);
        if !directory.starts_with(&base) {
            return Err(AppError::new(
                "INVALID_INPUT",
                "收藏夹名称无法用作文件夹名。",
            ));
        }
        tokio::fs::create_dir_all(&directory)
            .await
            .map_err(|error| AppError::new("MEDIA_DOWNLOAD_FAILED", format!("{error}")))?;
        Ok(directory)
    }

    // -----------------------------------------------------------------------
    // Fetch ladder
    // -----------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    async fn fetch_media(
        &self,
        kind: MediaKind,
        remote: &str,
        account_id: &str,
        control: Option<&CancelToken>,
        report: Option<ByteProgressFn>,
        sink: TransferSink,
    ) -> Result<TransferOutcome, AppError> {
        let account_cookie = self
            .cookies
            .cookie_header(account_id, remote)
            .await
            .ok()
            .flatten();
        let sessions: Vec<Option<String>> = match account_cookie {
            Some(cookie) => vec![Some(cookie), None],
            None => vec![None],
        };
        let mut failure = kind.default_failure().to_string();

        for session in &sessions {
            for referer in [true, false] {
                if control.is_some_and(|token| token.is_cancelled()) {
                    return Err(cancelled());
                }
                let state = Arc::new(Mutex::new(TransferState::default()));
                let handler =
                    build_handler(kind, state.clone(), control.cloned(), report.clone(), &sink);
                let mut request = HttpRequest::new(remote).header("User-Agent", DEFAULT_USER_AGENT);
                if referer {
                    request = request.header("Referer", DEFAULT_REFERER);
                }
                if let Some(cookie) = session {
                    request = request.header("Cookie", cookie.clone());
                }

                match self.http.get_stream(request, handler).await {
                    Ok(_) => {
                        let mut guard = state.lock().await;
                        let received = guard.received;
                        let total = guard.total;
                        if let Some(report) = &report {
                            report(received, total.or(Some(received)));
                        }
                        if matches!(sink, TransferSink::Memory { .. })
                            && !image_content_type(&guard.buffer).starts_with("image/")
                        {
                            failure = "下载内容无法识别为图片。".to_string();
                            continue;
                        }
                        return Ok(TransferOutcome {
                            path: guard.path.take(),
                            file_name: guard.file_name.take(),
                            bytes: std::mem::take(&mut guard.buffer),
                            received,
                        });
                    }
                    Err(error) => {
                        let path = state.lock().await.path.clone();
                        if let Some(path) = path {
                            let _ = tokio::fs::remove_file(&path).await;
                        }
                        if error.code == HEAD_REJECTED {
                            failure = error.message;
                            continue;
                        }
                        if error.code == "DOWNLOAD_CANCELLED"
                            || error.code == "MEDIA_DOWNLOAD_FAILED"
                        {
                            return Err(error);
                        }
                        if control.is_some_and(|token| token.is_cancelled()) {
                            return Err(cancelled());
                        }
                        failure = kind.transport_failure(&error.message);
                        if let Some(diagnostic) = error.diagnostic {
                            if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
                                eprintln!("[download] diagnostic: {diagnostic}");
                            }
                        }
                    }
                }
            }
        }
        Err(AppError::new("MEDIA_DOWNLOAD_FAILED", failure))
    }

    // -----------------------------------------------------------------------
    // downloadVideo
    // -----------------------------------------------------------------------

    pub async fn download_video(
        &self,
        input: &DownloadVideoInput,
        control: Option<CancelToken>,
        report: Option<ByteProgressFn>,
    ) -> Result<VideoDownloadResult, AppError> {
        let remote = safe_media_url(&input.url)
            .ok_or_else(|| AppError::new("INVALID_MEDIA_URL", "视频地址无效。"))?;
        if media_url_expired(&remote, now_ms()) {
            return Err(AppError::new(
                "MEDIA_URL_EXPIRED",
                "视频地址已过期，请重新打开作品后再试。",
            ));
        }
        let directory = self.download_directory(input.folder.as_deref()).await?;
        let title = sanitize_title(&input.title);
        let title = if title.is_empty() || is_reserved_device_name(&title) {
            format!("Douyin-{}", input.work_id)
        } else {
            title
        };
        let stem = format!("{title}-{}", input.work_id);

        let outcome = self
            .fetch_media(
                MediaKind::Video,
                &remote,
                &input.account_id,
                control.as_ref(),
                report,
                TransferSink::File {
                    directory,
                    stem,
                    extension: ExtensionRule::Fixed("mp4"),
                },
            )
            .await?;
        let (Some(path), Some(file_name)) = (outcome.path, outcome.file_name) else {
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                "视频保存失败：未创建下载文件。",
            ));
        };
        if outcome.received == 0 {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                MediaKind::Video.save_failure(MediaKind::Video.empty_file()),
            ));
        }
        Ok(VideoDownloadResult { file_name })
    }

    // -----------------------------------------------------------------------
    // Media helpers used by downloadWork
    // -----------------------------------------------------------------------

    async fn get_image(
        &self,
        remote_value: &str,
        account_id: &str,
        control: Option<&CancelToken>,
        report: Option<ByteProgressFn>,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let remote = safe_media_url(remote_value)
            .ok_or_else(|| AppError::new("INVALID_MEDIA_URL", "图片地址无效。"))?;
        if media_url_expired(&remote, now_ms()) {
            return Err(AppError::new(
                "MEDIA_URL_EXPIRED",
                "图片地址已过期，请重新打开作品后再试。",
            ));
        }
        let outcome = self
            .fetch_media(
                MediaKind::Image,
                &remote,
                account_id,
                control,
                report,
                TransferSink::Memory {
                    limit: Some(MAX_IMAGE_BYTES),
                },
            )
            .await?;
        let content_type = image_content_type(&outcome.bytes);
        if !content_type.starts_with("image/") {
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                "下载内容无法识别为图片。",
            ));
        }
        Ok((outcome.bytes, content_type))
    }

    async fn save_live_video(
        &self,
        remote_value: &str,
        account_id: &str,
        target_directory: &Path,
        base: &str,
        control: Option<&CancelToken>,
        report: Option<ByteProgressFn>,
    ) -> Result<(PathBuf, String), AppError> {
        let remote = safe_media_url(remote_value)
            .ok_or_else(|| AppError::new("INVALID_MEDIA_URL", "实况视频地址无效。"))?;
        if media_url_expired(&remote, now_ms()) {
            return Err(AppError::new(
                "MEDIA_URL_EXPIRED",
                "实况视频地址已过期，请重新打开作品后再试。",
            ));
        }
        let outcome = self
            .fetch_media(
                MediaKind::LiveVideo,
                &remote,
                account_id,
                control,
                report,
                TransferSink::File {
                    directory: target_directory.to_path_buf(),
                    stem: base.to_string(),
                    extension: ExtensionRule::FromContentType,
                },
            )
            .await?;
        let (Some(path), Some(file_name)) = (outcome.path, outcome.file_name) else {
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                "实况视频保存失败：未创建下载文件。",
            ));
        };
        if outcome.received == 0 {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                MediaKind::LiveVideo.save_failure(MediaKind::LiveVideo.empty_file()),
            ));
        }
        Ok((path, file_name))
    }

    // -----------------------------------------------------------------------
    // downloadWork
    // -----------------------------------------------------------------------

    pub async fn download_work(
        &self,
        input: &DownloadWorkInput,
        control: Option<CancelToken>,
        on_progress: Option<DownloadProgressFn>,
    ) -> Result<WorkDownloadResult, AppError> {
        let emit: EmitFn = {
            let on_progress = on_progress.clone();
            let account_id = input.account_id.clone();
            let work_id = input.work_id.clone();
            Arc::new(
                move |current: i64,
                      total: i64,
                      received: u64,
                      total_bytes: Option<u64>,
                      fraction: Option<f64>| {
                    if let Some(on_progress) = &on_progress {
                        on_progress(DownloadProgress {
                            account_id: account_id.clone(),
                            work_id: work_id.clone(),
                            current,
                            total,
                            received_bytes: received as i64,
                            total_bytes: total_bytes.map(|value| value as i64),
                            fraction,
                        });
                    }
                },
            )
        };

        let title = sanitize_title(&input.title);
        let stem = if title.is_empty() || is_reserved_device_name(&title) {
            format!("Douyin-{}", input.work_id)
        } else {
            format!("{title}-{}", input.work_id)
        };

        if input.media_type == MediaType::Video {
            let url = input
                .videos
                .first()
                .ok_or_else(|| {
                    AppError::new("MEDIA_DOWNLOAD_FAILED", "作品没有可下载的视频地址。")
                })?
                .clone();
            let report: ByteProgressFn = {
                let emit = emit.clone();
                Arc::new(move |received: u64, total: Option<u64>| {
                    emit(1, 1, received, total, None);
                })
            };
            let result = self
                .download_video(
                    &DownloadVideoInput {
                        account_id: input.account_id.clone(),
                        work_id: input.work_id.clone(),
                        title: input.title.clone(),
                        url,
                        folder: input.folder.clone(),
                    },
                    control,
                    Some(report),
                )
                .await?;
            return Ok(WorkDownloadResult {
                file_names: vec![result.file_name],
            });
        }

        let directory = self.download_directory(input.folder.as_deref()).await?;

        if input.media_type == MediaType::Gallery {
            if input.images.is_empty() {
                return Err(AppError::new(
                    "MEDIA_DOWNLOAD_FAILED",
                    "图集中没有可下载的图片。",
                ));
            }
            if input.gallery_layout == Some(GalleryLayout::Flat) {
                return self
                    .download_gallery_flat(input, &directory, &stem, control, &emit)
                    .await;
            }
            return self
                .download_gallery_folder(input, &directory, &stem, control, &emit)
                .await;
        }

        self.download_text_pdf(input, &directory, &stem, control, &emit)
            .await
    }

    async fn download_gallery_flat(
        &self,
        input: &DownloadWorkInput,
        directory: &Path,
        stem: &str,
        control: Option<CancelToken>,
        emit: &EmitFn,
    ) -> Result<WorkDownloadResult, AppError> {
        let single = input.images.len() == 1;
        let mut created: Vec<PathBuf> = Vec::new();
        let total = input.images.len() as i64;

        for (index, image) in input.images.iter().enumerate() {
            let report: ByteProgressFn = {
                let emit = emit.clone();
                Arc::new(move |received: u64, total_bytes: Option<u64>| {
                    emit(index as i64 + 1, total, received, total_bytes, None);
                })
            };
            let suffix = if single {
                String::new()
            } else {
                format!("_{:02}", index + 1)
            };
            // Live photos are exported as their original clip only.
            if let Some(live_url) = &image.live_url {
                match self
                    .save_live_video(
                        live_url,
                        &input.account_id,
                        directory,
                        &format!("{stem}{suffix}"),
                        control.as_ref(),
                        Some(report),
                    )
                    .await
                {
                    Ok((path, _)) => created.push(path),
                    Err(error) => {
                        cleanup_files(&created).await;
                        return Err(error);
                    }
                }
                continue;
            }
            let (bytes, content_type) = match self
                .get_image(
                    &image.url,
                    &input.account_id,
                    control.as_ref(),
                    Some(report),
                )
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    cleanup_files(&created).await;
                    return Err(error);
                }
            };
            if control.as_ref().is_some_and(|token| token.is_cancelled()) {
                cleanup_files(&created).await;
                return Err(cancelled());
            }
            let extension = download_extension(content_type);
            let mut saved: Option<String> = None;
            for attempt in 0..UNIQUE_ATTEMPTS {
                let file_name = if attempt == 0 {
                    format!("{stem}{suffix}.{extension}")
                } else {
                    format!("{stem}{suffix} ({attempt}).{extension}")
                };
                let file = directory.join(&file_name);
                let handle = tokio::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&file)
                    .await;
                match handle {
                    Ok(mut handle) => match handle.write_all(&bytes).await {
                        Ok(()) => {
                            created.push(file);
                            saved = Some(file_name);
                            break;
                        }
                        Err(error) => {
                            drop(handle);
                            let _ = tokio::fs::remove_file(&file).await;
                            cleanup_files(&created).await;
                            return Err(AppError::new(
                                "MEDIA_DOWNLOAD_FAILED",
                                format!("图片保存失败：{error}"),
                            ));
                        }
                    },
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => {
                        cleanup_files(&created).await;
                        return Err(AppError::new(
                            "MEDIA_DOWNLOAD_FAILED",
                            format!("图片保存失败：{error}"),
                        ));
                    }
                }
            }
            if saved.is_none() {
                cleanup_files(&created).await;
                return Err(AppError::new(
                    "MEDIA_DOWNLOAD_FAILED",
                    "同名下载文件过多，请整理下载目录后重试。",
                ));
            }
        }

        Ok(WorkDownloadResult {
            file_names: created
                .iter()
                .map(|file| {
                    file.strip_prefix(directory)
                        .map(|value| value.to_string_lossy().to_string())
                        .unwrap_or_else(|_| file.to_string_lossy().to_string())
                })
                .collect(),
        })
    }

    async fn download_gallery_folder(
        &self,
        input: &DownloadWorkInput,
        directory: &Path,
        stem: &str,
        control: Option<CancelToken>,
        emit: &EmitFn,
    ) -> Result<WorkDownloadResult, AppError> {
        let folder_name = create_unique_directory(directory, stem).await?;
        let target = directory.join(&folder_name);
        let mut created: Vec<PathBuf> = Vec::new();
        let total = input.images.len() as i64;

        for (index, image) in input.images.iter().enumerate() {
            let report: ByteProgressFn = {
                let emit = emit.clone();
                Arc::new(move |received: u64, total_bytes: Option<u64>| {
                    emit(index as i64 + 1, total, received, total_bytes, None);
                })
            };
            let base = format!("{:02}", index + 1);
            if let Some(live_url) = &image.live_url {
                match self
                    .save_live_video(
                        live_url,
                        &input.account_id,
                        &target,
                        &base,
                        control.as_ref(),
                        Some(report),
                    )
                    .await
                {
                    Ok((path, _)) => created.push(path),
                    Err(error) => {
                        cleanup_files(&created).await;
                        let _ = tokio::fs::remove_dir_all(&target).await;
                        return Err(error);
                    }
                }
                continue;
            }
            let (bytes, content_type) = match self
                .get_image(
                    &image.url,
                    &input.account_id,
                    control.as_ref(),
                    Some(report),
                )
                .await
            {
                Ok(value) => value,
                Err(error) => {
                    cleanup_files(&created).await;
                    let _ = tokio::fs::remove_dir_all(&target).await;
                    return Err(error);
                }
            };
            let file_name = format!("{base}.{}", download_extension(content_type));
            let file = target.join(&file_name);
            let handle = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file)
                .await;
            match handle {
                Ok(mut handle) => match handle.write_all(&bytes).await {
                    Ok(()) => created.push(file),
                    Err(error) => {
                        drop(handle);
                        let _ = tokio::fs::remove_file(&file).await;
                        cleanup_files(&created).await;
                        let _ = tokio::fs::remove_dir_all(&target).await;
                        return Err(AppError::new(
                            "MEDIA_DOWNLOAD_FAILED",
                            format!("图片保存失败：{error}"),
                        ));
                    }
                },
                Err(error) => {
                    cleanup_files(&created).await;
                    let _ = tokio::fs::remove_dir_all(&target).await;
                    return Err(AppError::new(
                        "MEDIA_DOWNLOAD_FAILED",
                        format!("图片保存失败：{error}"),
                    ));
                }
            }
        }

        Ok(WorkDownloadResult {
            file_names: vec![folder_name],
        })
    }

    async fn download_text_pdf(
        &self,
        input: &DownloadWorkInput,
        directory: &Path,
        stem: &str,
        control: Option<CancelToken>,
        emit: &EmitFn,
    ) -> Result<WorkDownloadResult, AppError> {
        // 抖音文字作品的换行写成字面量 `<br/>`，markdown 转义也原样留在 caption 里。
        let caption = normalise_article_caption(&input.caption);
        if caption.trim().is_empty() && input.images.is_empty() {
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                "文字作品没有可导出的正文或图片。",
            ));
        }
        let markdown_regex = markdown_image_regex();
        let markdown_images: Vec<String> = markdown_regex
            .captures_iter(&caption)
            .filter_map(|captures| captures.get(1).map(|value| value.as_str().to_string()))
            .filter(|url| safe_media_url(url).is_some())
            .collect();
        if markdown_images.len() > MAX_MARKDOWN_IMAGES {
            return Err(AppError::new(
                "MEDIA_DOWNLOAD_FAILED",
                "正文图片超过 100 张，无法生成 PDF。",
            ));
        }
        let mut image_urls: Vec<String> =
            input.images.iter().map(|image| image.url.clone()).collect();
        for url in &markdown_images {
            if !image_urls.contains(url) {
                image_urls.push(url.clone());
            }
        }

        // PDF 导出只有正文图片的字节可测；给每段分配进度区间。
        let image_share = if image_urls.is_empty() { 0.0 } else { 0.5 };
        let tail = 1.0 - image_share;
        let load_done = image_share + tail * 0.2;
        let decode_done = image_share + tail * 0.3;
        emit(1, 1, 0, None, Some(0.0));

        let mut embedded: Vec<(String, Vec<u8>, &'static str)> = Vec::new();
        let mut total_image_bytes: u64 = 0;
        let image_total = image_urls.len() as i64;
        for (index, url) in image_urls.iter().enumerate() {
            let report: ByteProgressFn = {
                let emit = emit.clone();
                Arc::new(move |received: u64, total_bytes: Option<u64>| {
                    let item = match total_bytes {
                        Some(total) if total > 0 => (received as f64 / total as f64).min(1.0),
                        _ => 0.0,
                    };
                    let fraction = ((index as f64 + item) / image_total as f64) * image_share;
                    emit(
                        index as i64 + 1,
                        image_total,
                        received,
                        total_bytes,
                        Some(fraction),
                    );
                })
            };
            let (bytes, content_type) = self
                .get_image(url, &input.account_id, control.as_ref(), Some(report))
                .await?;
            total_image_bytes += bytes.len() as u64;
            if total_image_bytes > MAX_ARTICLE_IMAGE_BYTES {
                return Err(AppError::new(
                    "MEDIA_DOWNLOAD_FAILED",
                    "正文图片总量超过 40 MB，无法生成 PDF。",
                ));
            }
            embedded.push((url.clone(), bytes, content_type));
        }

        let find_embedded = |url: &str| -> Option<&(String, Vec<u8>, &'static str)> {
            embedded.iter().find(|(key, _, _)| key == url)
        };
        let render_text = |value: &str| html_escape(&unescape_article_markdown(value));
        let mut rendered_image_bytes: u64 = 0;
        let render_line = |line: &str, rendered_image_bytes: &mut u64| -> String {
            let mut result = String::new();
            let mut offset = 0usize;
            for captures in markdown_image_regex().captures_iter(line) {
                let whole = captures.get(0).map(|m| m.as_str()).unwrap_or("");
                let index = captures.get(0).map(|m| m.start()).unwrap_or(offset);
                result.push_str(&render_text(&line[offset..index]));
                let url = captures.get(2).map(|m| m.as_str()).unwrap_or("");
                let alt = captures.get(1).map(|m| m.as_str()).unwrap_or("");
                match find_embedded(url) {
                    Some((_, bytes, content_type))
                        if *rendered_image_bytes + bytes.len() as u64
                            <= MAX_ARTICLE_IMAGE_BYTES =>
                    {
                        *rendered_image_bytes += bytes.len() as u64;
                        result.push_str(&format!(
                            "<img alt=\"{}\" src=\"data:{};base64,{}\">",
                            render_text(alt),
                            content_type,
                            base64(bytes)
                        ));
                    }
                    _ => result.push_str(&render_text(alt)),
                }
                offset = index + whole.len();
            }
            result.push_str(&render_text(&line[offset..]));
            result
        };

        let heading_regex = heading_regex();
        let body = caption
            .split('\n')
            .map(|line| {
                if line.trim().is_empty() {
                    return String::new();
                }
                if let Some(captures) = heading_regex.captures(line) {
                    let level = captures.get(1).map(|m| m.as_str().len()).unwrap_or(1);
                    let text = captures.get(2).map(|m| m.as_str()).unwrap_or("");
                    return format!(
                        "<h{level}>{}</h{level}>",
                        render_line(text, &mut rendered_image_bytes)
                    );
                }
                format!("<p>{}</p>", render_line(line, &mut rendered_image_bytes))
            })
            .collect::<Vec<_>>()
            .join("\n");

        let extra_images = input
            .images
            .iter()
            .filter(|image| !markdown_images.contains(&image.url))
            .map(|image| {
                let Some((_, bytes, content_type)) = find_embedded(&image.url) else {
                    return String::new();
                };
                if rendered_image_bytes + bytes.len() as u64 > MAX_ARTICLE_IMAGE_BYTES {
                    return String::new();
                }
                rendered_image_bytes += bytes.len() as u64;
                format!(
                    "<figure><img alt=\"正文图片\" src=\"data:{};base64,{}\"></figure>",
                    content_type,
                    base64(bytes)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");

        let date = if input.published_at > 0 {
            chrono::DateTime::from_timestamp_millis(input.published_at * 1000)
                .map(|value| {
                    use chrono::Datelike;
                    format!("{}/{}/{}", value.year(), value.month(), value.day())
                })
                .unwrap_or_default()
        } else {
            String::new()
        };

        let html = article_html(&input.title, &input.author, &date, &body, &extra_images);

        emit(1, 1, 0, None, Some(image_share));
        // The printer owns page load, image decode and printing; report the two
        // stages it swallows before the eased print progress starts.
        emit(1, 1, 0, None, Some(load_done));
        emit(1, 1, 0, None, Some(decode_done));
        let temporary = directory.join(format!(".{stem}-{}.pdf", uuid_v4()));
        // printToPDF 没有细分进度可拿：打印期间按经过时间缓动，渐近逼近满圈。
        let stop = Arc::new(AtomicBool::new(false));
        let timer = {
            let stop = stop.clone();
            let emit = emit.clone();
            let started = Instant::now();
            tokio::spawn(async move {
                let mut interval = tokio::time::interval(PRINT_TICK);
                loop {
                    interval.tick().await;
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    let elapsed = started.elapsed().as_millis() as f64;
                    let fraction =
                        decode_done + (1.0 - decode_done) * (1.0 - (-elapsed / 900.0).exp());
                    emit(1, 1, 0, None, Some(fraction));
                }
            })
        };
        let printer = self.printer.clone();
        let print_target = temporary.clone();
        let print_html = html.clone();
        let printed =
            tokio::task::spawn_blocking(move || printer.print_to_pdf(&print_html, &print_target))
                .await
                .map_err(|error| {
                    AppError::new("MEDIA_DOWNLOAD_FAILED", format!("PDF 打印失败：{error}"))
                })?;
        stop.store(true, Ordering::SeqCst);
        timer.abort();
        printed?;

        if control.as_ref().is_some_and(|token| token.is_cancelled()) {
            let _ = tokio::fs::remove_file(&temporary).await;
            return Err(cancelled());
        }
        let pdf = tokio::fs::read(&temporary).await.map_err(|error| {
            AppError::new("MEDIA_DOWNLOAD_FAILED", format!("PDF 保存失败：{error}"))
        })?;
        let _ = tokio::fs::remove_file(&temporary).await;

        for suffix in 0..UNIQUE_ATTEMPTS {
            let file_name = if suffix == 0 {
                format!("{stem}.pdf")
            } else {
                format!("{stem} ({suffix}).pdf")
            };
            let file = directory.join(&file_name);
            let handle = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&file)
                .await;
            match handle {
                Ok(mut handle) => match handle.write_all(&pdf).await {
                    Ok(()) => {
                        emit(1, 1, 1, Some(1), Some(1.0));
                        return Ok(WorkDownloadResult {
                            file_names: vec![file_name],
                        });
                    }
                    Err(error) => {
                        drop(handle);
                        let _ = tokio::fs::remove_file(&file).await;
                        return Err(AppError::new(
                            "MEDIA_DOWNLOAD_FAILED",
                            format!("PDF 保存失败：{error}"),
                        ));
                    }
                },
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => {
                    return Err(AppError::new(
                        "MEDIA_DOWNLOAD_FAILED",
                        format!("PDF 保存失败：{error}"),
                    ))
                }
            }
        }
        Err(AppError::new(
            "MEDIA_DOWNLOAD_FAILED",
            "同名 PDF 过多，请整理下载目录后重试。",
        ))
    }
}

fn markdown_image_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#).expect("valid regex")
    })
}

fn heading_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(#{1,6})\s+(.+)$").expect("valid regex"))
}

fn article_html(title: &str, author: &str, date: &str, body: &str, extra: &str) -> String {
    format!(
        r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      @page {{ size: A4; margin: 18mm 16mm; }}
      body {{ color: #202124; font-family: "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; font-size: 11pt; line-height: 1.8; }}
      h1 {{ font-size: 22pt; line-height: 1.35; margin: 0 0 8mm; }}
      h2, h3, h4, h5, h6 {{ line-height: 1.4; margin: 7mm 0 3mm; }}
      .meta {{ color: #666; font-size: 9pt; margin-bottom: 10mm; }}
      p {{ margin: 0 0 4mm; white-space: pre-wrap; overflow-wrap: anywhere; }}
      img {{ display: block; max-width: 100%; max-height: 230mm; object-fit: contain; margin: 5mm auto; break-inside: avoid; }}
      figure {{ margin: 0 0 6mm; break-inside: avoid; }}
    </style></head><body><h1>{title}</h1>
      <div class="meta">{author}{separator}{date}</div>
      {body}{extra}</body></html>"#,
        title = html_escape(if title.is_empty() {
            "未命名作品"
        } else {
            title
        }),
        author = html_escape(author),
        separator = if !author.is_empty() && !date.is_empty() {
            " · "
        } else {
            ""
        },
        date = html_escape(date),
        body = body,
        extra = extra,
    )
}

async fn cleanup_files(files: &[PathBuf]) {
    for file in files {
        let _ = tokio::fs::remove_file(file).await;
    }
}

async fn create_unique_directory(directory: &Path, base: &str) -> Result<String, AppError> {
    for suffix in 0..UNIQUE_ATTEMPTS {
        let name = if suffix == 0 {
            base.to_string()
        } else {
            format!("{base} ({suffix})")
        };
        match tokio::fs::create_dir(directory.join(&name)).await {
            Ok(()) => return Ok(name),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(AppError::new(
                    "MEDIA_DOWNLOAD_FAILED",
                    format!("创建下载目录失败：{error}"),
                ))
            }
        }
    }
    Err(AppError::new(
        "MEDIA_DOWNLOAD_FAILED",
        "同名下载目录过多，请整理下载目录后重试。",
    ))
}

async fn reserve_unique_file(
    kind: MediaKind,
    directory: &Path,
    stem: &str,
    extension: &str,
) -> Result<(PathBuf, String, tokio::fs::File), AppError> {
    for suffix in 0..UNIQUE_ATTEMPTS {
        let file_name = if suffix == 0 {
            format!("{stem}.{extension}")
        } else {
            format!("{stem} ({suffix}).{extension}")
        };
        let path = directory.join(&file_name);
        match tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .await
        {
            Ok(file) => return Ok((path, file_name, file)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(AppError::new(
                    "MEDIA_DOWNLOAD_FAILED",
                    kind.save_failure(&error.to_string()),
                ))
            }
        }
    }
    Err(AppError::new(
        "MEDIA_DOWNLOAD_FAILED",
        "同名下载文件过多，请整理下载目录后重试。",
    ))
}

fn build_handler<'a>(
    kind: MediaKind,
    state: Arc<Mutex<TransferState>>,
    control: Option<CancelToken>,
    report: Option<ByteProgressFn>,
    sink: &TransferSink,
) -> StreamHandler<'a> {
    let sink_directory = match sink {
        TransferSink::File {
            directory,
            stem,
            extension,
        } => Some((directory.clone(), stem.clone(), *extension)),
        TransferSink::Memory { .. } => None,
    };
    let limit = match sink {
        TransferSink::Memory { limit } => *limit,
        TransferSink::File { .. } => None,
    };

    Box::new(move |event: StreamEvent<'_>| {
        let state = state.clone();
        let control = control.clone();
        let report = report.clone();
        let sink_directory = sink_directory.clone();
        // The event borrows from the transport, so everything that crosses into
        // the future is copied out here.
        match event {
            StreamEvent::Head(head) => {
                let head: ResponseHead = head;
                Box::pin(async move {
                    if !head.ok() {
                        return Err(AppError::new(HEAD_REJECTED, kind.http_failure(head.status)));
                    }
                    let content_type = head.content_type.clone().unwrap_or_default().to_lowercase();
                    if !kind.accepts(&content_type) {
                        return Err(AppError::new(HEAD_REJECTED, kind.not_media().to_string()));
                    }
                    let mut guard = state.lock().await;
                    guard.total = head.content_length();
                    if let Some((directory, stem, rule)) = sink_directory {
                        let extension = rule.resolve(&content_type);
                        let (path, file_name, file) =
                            reserve_unique_file(kind, &directory, &stem, &extension).await?;
                        guard.path = Some(path);
                        guard.file_name = Some(file_name);
                        guard.file = Some(file);
                    }
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
            StreamEvent::Chunk(chunk) => {
                let owned = chunk.to_vec();
                Box::pin(async move {
                    if let Some(token) = &control {
                        token.wait_while_paused().await.map_err(|_| cancelled())?;
                        if token.is_cancelled() {
                            return Err(cancelled());
                        }
                    }
                    let mut guard = state.lock().await;
                    if let Some(limit) = limit {
                        if guard.received + owned.len() as u64 > limit {
                            return Err(AppError::new(
                                "MEDIA_DOWNLOAD_FAILED",
                                "单张图片超过 8 MB，无法导出。",
                            ));
                        }
                    }
                    match guard.file.as_mut() {
                        Some(file) => {
                            if let Err(error) = file.write_all(&owned).await {
                                return Err(AppError::new(
                                    "MEDIA_DOWNLOAD_FAILED",
                                    kind.save_failure(&error.to_string()),
                                ));
                            }
                        }
                        None => guard.buffer.extend_from_slice(&owned),
                    }
                    guard.received += owned.len() as u64;
                    let now = Instant::now();
                    let due = match guard.last_report {
                        None => true,
                        Some(last) => {
                            now.duration_since(last) >= PROGRESS_INTERVAL
                                || guard.total.is_some_and(|total| guard.received >= total)
                        }
                    };
                    if due {
                        guard.last_report = Some(now);
                        if let Some(report) = &report {
                            report(guard.received, guard.total);
                        }
                    }
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
        }
    })
}
