//! `src/main/folio-resources.ts` (+ `main/zip.ts`).
//!
//! The MyLike-adapted Folio reader lives in its own repository; the app
//! downloads the GitHub archive of a tagged release, verifies the optional
//! SHA-256, extracts it into a staging directory and only then copies the files
//! into the installed directory.

use crate::traits::{HttpClient, HttpRequest, ResponseHead, StreamEvent, StreamHandler};
use crate::zip::read_zip;
use crate::BoxFuture;
use mylike_core::{uuid_v4, AppError};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const FOLIO_REPOSITORY: &str = "hqing8156-prog/mylike-folio";
pub const FOLIO_TAG: &str = "folio-2";
/// Approximate archive size (extracted files are ~38 MB); codeload sends no
/// `content-length`, so this is also the progress denominator.
pub const FOLIO_ARCHIVE_SIZE_BYTES: u64 = 33_400_000;
/// Optional SHA-256; GitHub archives are rebuilt on demand, so it stays empty.
pub const FOLIO_ARCHIVE_SHA256: &str = "";

/// Mirrors tried after the official GitHub link; the last one that works wins.
pub fn folio_download_sources() -> Vec<String> {
    let archive =
        format!("https://github.com/{FOLIO_REPOSITORY}/archive/refs/tags/{FOLIO_TAG}.zip");
    vec![
        archive.clone(),
        format!("https://ghfast.top/{archive}"),
        format!("https://gh-proxy.com/{archive}"),
    ]
}

/// Files that must exist inside an installed Folio directory.
pub const FOLIO_REQUIRED_FILES: [&str; 7] = [
    "index.html",
    "css/app.css",
    "js/main.js",
    "js/mylike-bridge.js",
    "js/mylike-chrome.js",
    "js/zh.js",
    "vendor/three/three.module.min.js",
];

const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
/// Internal code for a failed resource download (never surfaced; the task
/// wrapper turns it into a `failed` progress event).
pub const FOLIO_DOWNLOAD_FAILED: &str = "FOLIO_DOWNLOAD_FAILED";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolioInspection {
    pub installed: bool,
    pub missing: Vec<String>,
}

/// Custom directory when configured, otherwise the managed default under userData.
pub fn resolve_folio_directory(configured_directory: &str, user_data: &Path) -> PathBuf {
    let configured = configured_directory.trim();
    if configured.is_empty() {
        user_data.join("folio")
    } else {
        PathBuf::from(configured)
    }
}

pub async fn inspect_folio_resources(directory: &Path) -> FolioInspection {
    let mut missing = Vec::new();
    for name in FOLIO_REQUIRED_FILES {
        match tokio::fs::metadata(directory.join(name)).await {
            Ok(info) if info.is_file() && info.len() > 0 => {}
            _ => missing.push(name.to_string()),
        }
    }
    FolioInspection {
        installed: missing.is_empty(),
        missing,
    }
}

/// Resolves an archive entry below `root`, rejecting absolute and parent paths.
fn entry_target(root: &Path, name: &str) -> Result<Option<PathBuf>, AppError> {
    let normalized = name.replace('\\', "/");
    if normalized.starts_with('/')
        || normalized
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
            && normalized.chars().nth(1) == Some(':')
    {
        return Err(invalid_path(name));
    }
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if segments.iter().any(|segment| *segment == "..") {
        return Err(invalid_path(name));
    }
    if segments.is_empty() {
        return Ok(None);
    }
    let mut target = root.to_path_buf();
    for segment in segments {
        target.push(segment);
    }
    if !target.starts_with(root) || target == root {
        return Err(invalid_path(name));
    }
    Ok(Some(target))
}

fn invalid_path(name: &str) -> AppError {
    AppError::new(
        crate::zip::ARCHIVE_INVALID,
        format!("资源包包含无效路径：{name}"),
    )
}

/// The single folder GitHub wraps around a repository archive (`repo-tag/...`).
fn archive_root(entries: &[crate::zip::ZipEntry]) -> Option<String> {
    let mut root: Option<String> = None;
    for entry in entries {
        let name = entry.name.replace('\\', "/");
        if name.is_empty() || name == "/" {
            continue;
        }
        if name.starts_with('/')
            || (name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && name.chars().nth(1) == Some(':'))
        {
            return None;
        }
        let Some(slash) = name.find('/') else {
            return None;
        };
        if slash == 0 {
            return None;
        }
        let top = &name[..slash];
        if top == "." || top == ".." {
            return None;
        }
        match &root {
            None => root = Some(top.to_string()),
            Some(existing) if existing == top => {}
            Some(_) => return None,
        }
    }
    root
}

/// Extracts the files of a zip archive into `directory` (created when needed).
pub async fn extract_zip(buffer: &[u8], directory: &Path) -> Result<(), AppError> {
    let entries = read_zip(buffer)?;
    let root = archive_root(&entries);
    tokio::fs::create_dir_all(directory)
        .await
        .map_err(|error| AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法创建目录：{error}")))?;
    for entry in entries {
        let normalized = entry.name.replace('\\', "/");
        let name = match &root {
            Some(root) => {
                let stripped = normalized
                    .strip_prefix(root.as_str())
                    .and_then(|rest| rest.strip_prefix('/'))
                    .unwrap_or("");
                if stripped.is_empty() {
                    continue;
                }
                stripped.to_string()
            }
            None => normalized.clone(),
        };
        let is_directory = name.ends_with('/');
        let Some(target) = entry_target(directory, &name)? else {
            continue;
        };
        if is_directory {
            tokio::fs::create_dir_all(&target).await.map_err(|error| {
                AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法创建目录：{error}"))
            })?;
            continue;
        }
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|error| {
                AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法创建目录：{error}"))
            })?;
        }
        tokio::fs::write(&target, &entry.data)
            .await
            .map_err(|error| {
                AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法写入资源文件：{error}"))
            })?;
    }
    Ok(())
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub struct FolioDownloadInput<'a> {
    pub directory: &'a Path,
    pub sources: Option<Vec<String>>,
    pub archive_sha256: Option<&'a str>,
    pub archive_size_bytes: Option<u64>,
}

pub type FolioProgressFn = Arc<dyn Fn(u64, u64) + Send + Sync>;

/// Downloads the Folio resource archive, verifies it, extracts it into a
/// staging directory and copies the files into `directory`.
pub async fn download_folio_resources(
    http: &dyn HttpClient,
    input: FolioDownloadInput<'_>,
    on_progress: FolioProgressFn,
) -> Result<(), AppError> {
    let sources = input.sources.unwrap_or_else(folio_download_sources);
    let expected_sha = input
        .archive_sha256
        .unwrap_or(FOLIO_ARCHIVE_SHA256)
        .to_lowercase();
    let mut total_bytes = input.archive_size_bytes.unwrap_or(FOLIO_ARCHIVE_SIZE_BYTES);

    let mut archive: Option<Vec<u8>> = None;
    let mut failure = "没有可用的下载源。".to_string();
    for source in &sources {
        let state = Arc::new(tokio::sync::Mutex::new(FolioTransfer {
            buffer: Vec::new(),
            total: total_bytes,
            last_report: None,
            head_length: None,
        }));
        let handler = folio_handler(state.clone(), on_progress.clone());
        let request = HttpRequest::new(source).header("Accept", "application/octet-stream");
        let attempt = async {
            http.get_stream(request, handler).await?;
            let guard = state.lock().await;
            if let Some(length) = guard.head_length {
                total_bytes = length;
            }
            let data = guard.buffer.clone();
            if data.is_empty() {
                return Err(AppError::new(FOLIO_DOWNLOAD_FAILED, "下载的文件为空。"));
            }
            if !expected_sha.is_empty() && sha256_hex(&data) != expected_sha {
                return Err(AppError::new(FOLIO_DOWNLOAD_FAILED, "资源包校验失败。"));
            }
            Ok(data)
        }
        .await;
        match attempt {
            Ok(data) => {
                archive = Some(data);
                break;
            }
            Err(error) => failure = error.message,
        }
    }

    let Some(archive) = archive else {
        return Err(AppError::new(
            FOLIO_DOWNLOAD_FAILED,
            format!("下载 Folio 资源失败（{failure}）"),
        ));
    };

    let done_bytes = total_bytes.max(archive.len() as u64);
    on_progress(done_bytes, done_bytes);

    let staging = std::env::temp_dir().join(format!("mylike-folio-{}", uuid_v4()));
    tokio::fs::create_dir_all(&staging).await.map_err(|error| {
        AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法创建临时目录：{error}"))
    })?;
    let result = async {
        extract_zip(&archive, &staging).await?;
        tokio::fs::create_dir_all(input.directory)
            .await
            .map_err(|error| {
                AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法创建目录：{error}"))
            })?;
        copy_dir_recursive(&staging, input.directory).await
    }
    .await;
    let _ = tokio::fs::remove_dir_all(&staging).await;
    result?;

    let checked = inspect_folio_resources(input.directory).await;
    if !checked.installed {
        return Err(AppError::new(
            FOLIO_DOWNLOAD_FAILED,
            format!("资源文件不完整：缺少 {}", checked.missing.join("、")),
        ));
    }
    Ok(())
}

struct FolioTransfer {
    buffer: Vec<u8>,
    total: u64,
    last_report: Option<Instant>,
    head_length: Option<u64>,
}

fn folio_handler<'a>(
    state: Arc<tokio::sync::Mutex<FolioTransfer>>,
    on_progress: FolioProgressFn,
) -> StreamHandler<'a> {
    Box::new(move |event: StreamEvent<'_>| {
        let state = state.clone();
        let on_progress = on_progress.clone();
        match event {
            StreamEvent::Head(head) => {
                let head: ResponseHead = head;
                Box::pin(async move {
                    if !head.ok() {
                        return Err(AppError::new(
                            FOLIO_DOWNLOAD_FAILED,
                            format!("HTTP {}", head.status),
                        ));
                    }
                    let mut guard = state.lock().await;
                    guard.head_length = head.content_length();
                    if let Some(length) = guard.head_length {
                        guard.total = length;
                    }
                    on_progress(0, guard.total);
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
            StreamEvent::Chunk(chunk) => {
                let owned = chunk.to_vec();
                Box::pin(async move {
                    let mut guard = state.lock().await;
                    guard.buffer.extend_from_slice(&owned);
                    let received = guard.buffer.len() as u64;
                    let total = guard.total;
                    let now = Instant::now();
                    let due = match guard.last_report {
                        None => true,
                        Some(last) => now.duration_since(last) >= PROGRESS_INTERVAL,
                    };
                    if due {
                        guard.last_report = Some(now);
                        on_progress(received.min(total), total);
                    }
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
        }
    })
}

/// `cp(staging, directory, { recursive: true, force: true })`.
async fn copy_dir_recursive(from: &Path, to: &Path) -> Result<(), AppError> {
    let mut stack = vec![(from.to_path_buf(), to.to_path_buf())];
    while let Some((source, target)) = stack.pop() {
        tokio::fs::create_dir_all(&target).await.map_err(|error| {
            AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法创建目录：{error}"))
        })?;
        let mut entries = tokio::fs::read_dir(&source).await.map_err(|error| {
            AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法读取目录：{error}"))
        })?;
        while let Some(entry) = entries.next_entry().await.map_err(|error| {
            AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法读取目录：{error}"))
        })? {
            let metadata = entry.metadata().await.map_err(|error| {
                AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法读取文件：{error}"))
            })?;
            let destination = target.join(entry.file_name());
            if metadata.is_dir() {
                stack.push((entry.path(), destination));
            } else {
                tokio::fs::copy(entry.path(), &destination)
                    .await
                    .map_err(|error| {
                        AppError::new(FOLIO_DOWNLOAD_FAILED, format!("无法复制资源文件：{error}"))
                    })?;
            }
        }
    }
    Ok(())
}
