//! `src/main/update-check.ts` + `src/main/update-install.ts`.
//!
//! The orchestration (`Application.checkUpdate` / `startUpdateDownload`: silent
//! vs. throwing checks, the `updateDownload` task, progress states, revealing
//! an archive in the file manager) stays in `mylike-app`; everything here is
//! the pure protocol + file work.
//!
//! Notes for S5:
//!
//! * the 10 s / 30 min request timeouts of the TS fetchers are the transport's
//!   job — [`HttpClient`] has no timeout knob, so configure it on the client;
//! * `installUpdateFile` needs a detached `cmd.exe` after this process exits;
//!   [`DetachedLauncher`] is the seam ([`CmdLauncher`] is the Windows default);
//! * failures use `UPDATE_DOWNLOAD_FAILED`, a code the TS side never surfaced
//!   (it threw bare `Error`s that `startUpdateDownload` turned into a `failed`
//!   progress event).

use crate::download::ByteProgressFn;
use crate::traits::{Clock, HttpClient, HttpRequest, ResponseHead, StreamEvent, StreamHandler};
use crate::BoxFuture;
use mylike_core::AppError;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

pub const PROJECT_RELEASES_URL: &str =
    "https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases";
const LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/hqing8156-prog/douyin-favorite-MyLike/releases/latest";
/// electron-builder names the NSIS uninstaller after the product.
const UNINSTALLER_NAME: &str = "Uninstall MyLike.exe";
const UPDATE_PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
const UPDATE_ERROR: &str = "UPDATE_DOWNLOAD_FAILED";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateInstallKind {
    Installer,
    Portable,
    Archive,
}

impl UpdateInstallKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Installer => "installer",
            Self::Portable => "portable",
            Self::Archive => "archive",
        }
    }
}

/// `AppUpdateInfo` (`shared/contracts.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub current: String,
    pub latest: Option<String>,
    pub available: bool,
    pub url: String,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<i64>,
    pub install_kind: UpdateInstallKind,
    pub checked_at: i64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Win32,
    Other,
}

/// The two environment variables that mark a portable launch.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpdateEnv {
    pub portable_executable_file: Option<String>,
    pub portable_executable_dir: Option<String>,
}

impl UpdateEnv {
    pub fn from_process_env() -> Self {
        let read = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        Self {
            portable_executable_file: read("PORTABLE_EXECUTABLE_FILE"),
            portable_executable_dir: read("PORTABLE_EXECUTABLE_DIR"),
        }
    }
    pub fn is_portable(&self) -> bool {
        self.portable_executable_file.is_some() || self.portable_executable_dir.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct CheckOptions {
    pub kind: Option<UpdateInstallKind>,
    pub arch: Option<String>,
}

fn version_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        RegexBuilder::new(r"^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:[-+].*)?$")
            .case_insensitive(true)
            .build()
            .expect("valid regex")
    })
}

pub fn parse_version(value: &str) -> Option<[u64; 3]> {
    let captures = version_regex().captures(value.trim())?;
    let number = |index: usize| -> Option<u64> {
        captures
            .get(index)
            .and_then(|value| value.as_str().parse::<u64>().ok())
    };
    Some([number(1)?, number(2)?, number(3)?])
}

/// True when `latest` is a strictly newer x.y.z release than `current`.
pub fn is_newer_version(latest: &str, current: &str) -> bool {
    let (Some(next), Some(now)) = (parse_version(latest), parse_version(current)) else {
        return false;
    };
    for index in 0..3 {
        if next[index] != now[index] {
            return next[index] > now[index];
        }
    }
    false
}

/// How this copy of the app was started, which decides the update artifact.
pub fn detect_install_kind(
    env: &UpdateEnv,
    exec_path: &Path,
    platform: Platform,
) -> UpdateInstallKind {
    if env.is_portable() {
        return UpdateInstallKind::Portable;
    }
    if platform == Platform::Win32 {
        if let Some(directory) = exec_path.parent() {
            if directory.join(UNINSTALLER_NAME).exists() {
                return UpdateInstallKind::Installer;
            }
        }
    }
    UpdateInstallKind::Archive
}

/// Picks the release asset matching this build's installer format.
pub fn select_release_asset(
    assets: &[ReleaseAsset],
    version: &str,
    arch: &str,
    kind: UpdateInstallKind,
) -> Option<ReleaseAsset> {
    let marker = format!("-{version}-win-{arch}").to_lowercase();
    let suffix = match kind {
        UpdateInstallKind::Installer => "-setup.exe",
        UpdateInstallKind::Portable => "-portable.exe",
        UpdateInstallKind::Archive => ".zip",
    };
    assets
        .iter()
        .find(|asset| {
            let name = asset.name.to_lowercase();
            name.contains(&marker) && name.ends_with(suffix)
        })
        .cloned()
}

/// `process.arch` equivalent for the release asset names.
pub fn default_arch() -> String {
    match std::env::consts::ARCH {
        "x86_64" => "x64".to_string(),
        "aarch64" => "arm64".to_string(),
        other => other.to_string(),
    }
}

/// Reads the newest GitHub release and reports whether it is newer than the
/// running version. Network failures come back as a failed result instead of
/// throwing, so the automatic check can stay silent.
pub async fn check_latest_release(
    current_version: &str,
    http: &dyn HttpClient,
    clock: &dyn Clock,
    options: CheckOptions,
) -> AppUpdateInfo {
    let checked_at = clock.now_ms();
    let install_kind = options.kind.unwrap_or_else(|| {
        let exec_path = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
        detect_install_kind(&UpdateEnv::from_process_env(), &exec_path, Platform::Win32)
    });
    let arch = options.arch.unwrap_or_else(default_arch);
    let base = |latest: Option<String>,
                available: bool,
                url: String,
                asset: Option<ReleaseAsset>,
                error: Option<String>| {
        AppUpdateInfo {
            current: current_version.to_string(),
            latest,
            available,
            url,
            asset_name: asset.as_ref().map(|value| value.name.clone()),
            asset_url: asset.as_ref().map(|value| value.url.clone()),
            asset_size: asset.as_ref().and_then(|value| value.size),
            install_kind,
            checked_at,
            error,
        }
    };
    let failure = || {
        base(
            None,
            false,
            PROJECT_RELEASES_URL.to_string(),
            None,
            Some("检查更新失败，请检查网络后重试。".to_string()),
        )
    };

    let request = HttpRequest::new(LATEST_RELEASE_API)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", format!("MyLike/{current_version}"));
    let Ok(response) = http.get(request).await else {
        return failure();
    };
    if !response.ok() {
        return failure();
    }
    let Ok(data) = serde_json::from_slice::<Value>(&response.body) else {
        return failure();
    };
    let tag = data
        .get("tag_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if parse_version(tag).is_none() {
        return failure();
    }
    let latest = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(tag)
        .to_string();
    let url = data
        .get("html_url")
        .and_then(Value::as_str)
        .filter(|value| value.starts_with("https://github.com/"))
        .unwrap_or(PROJECT_RELEASES_URL)
        .to_string();

    let mut assets = Vec::new();
    if let Some(items) = data.get("assets").and_then(Value::as_array) {
        for item in items {
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            let Some(asset_url) = item.get("browser_download_url").and_then(Value::as_str) else {
                continue;
            };
            if !asset_url.starts_with("https://github.com/") {
                continue;
            }
            let size = item
                .get("size")
                .and_then(Value::as_i64)
                .filter(|value| *value > 0);
            assets.push(ReleaseAsset {
                name: name.to_string(),
                url: asset_url.to_string(),
                size,
            });
        }
    }

    let available = is_newer_version(tag, current_version);
    let asset = if available {
        select_release_asset(&assets, &latest, &arch, install_kind)
    } else {
        None
    };
    base(Some(latest), available, url, asset, None)
}

// ---------------------------------------------------------------------------
// update-install.ts
// ---------------------------------------------------------------------------

fn update_error(message: impl Into<String>) -> AppError {
    AppError::new(UPDATE_ERROR, message)
}

/// `basename` for both separators, then `[^A-Za-z0-9._-]` → `_`.
pub fn safe_file_name(name: &str) -> Result<String, AppError> {
    let base = name
        .rsplit(['/', '\\'])
        .find(|segment| !segment.is_empty())
        .unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Err(update_error("安装包名称无效"));
    }
    Ok(cleaned)
}

pub struct UpdateAssetInput<'a> {
    pub asset_name: &'a str,
    pub asset_url: &'a str,
    pub target_directory: &'a Path,
    pub size: Option<u64>,
    pub user_agent: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadedAsset {
    pub path: PathBuf,
    pub size: u64,
}

/// Downloads a release asset to `target_directory`, reporting throttled progress.
pub async fn download_update_asset(
    http: &dyn HttpClient,
    input: UpdateAssetInput<'_>,
    on_progress: ByteProgressFn,
) -> Result<DownloadedAsset, AppError> {
    if !input.asset_url.starts_with("https://github.com/") {
        return Err(update_error("下载地址无效"));
    }
    let file_name = safe_file_name(input.asset_name)?;
    tokio::fs::create_dir_all(input.target_directory)
        .await
        .map_err(|error| update_error(format!("无法创建下载目录：{error}")))?;
    let file = input.target_directory.join(&file_name);
    let temporary = input.target_directory.join(format!("{file_name}.download"));

    let state = Arc::new(Mutex::new(UpdateTransfer {
        file: tokio::fs::File::create(&temporary)
            .await
            .map_err(|error| update_error(format!("无法创建下载文件：{error}")))?,
        received: 0,
        total: input.size,
        last_report: None,
    }));
    let final_report = on_progress.clone();
    let handler = update_handler(state.clone(), on_progress);

    let request = HttpRequest::new(input.asset_url)
        .header("User-Agent", input.user_agent)
        .header("Accept", "application/octet-stream");
    let result = http.get_stream(request, handler).await;
    let (written, total) = {
        let guard = state.lock().await;
        (guard.received, guard.total)
    };

    let finish = async {
        result?;
        if written == 0 {
            return Err(update_error("下载的文件为空。"));
        }
        if let Some(total) = total {
            if written != total {
                return Err(update_error("下载的文件不完整。"));
            }
        }
        tokio::fs::rename(&temporary, &file)
            .await
            .map_err(|error| update_error(format!("无法保存安装包：{error}")))?;
        Ok(DownloadedAsset {
            path: file.clone(),
            size: written,
        })
    }
    .await;

    match finish {
        Ok(asset) => {
            final_report(written, total.or(Some(written)));
            Ok(asset)
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&temporary).await;
            Err(error)
        }
    }
}

struct UpdateTransfer {
    file: tokio::fs::File,
    received: u64,
    total: Option<u64>,
    last_report: Option<Instant>,
}

fn update_handler<'a>(
    state: Arc<Mutex<UpdateTransfer>>,
    on_progress: ByteProgressFn,
) -> StreamHandler<'a> {
    Box::new(move |event: StreamEvent<'_>| {
        let state = state.clone();
        let on_progress = on_progress.clone();
        match event {
            StreamEvent::Head(head) => {
                let head: ResponseHead = head;
                Box::pin(async move {
                    if !head.ok() {
                        return Err(update_error(format!("HTTP {}", head.status)));
                    }
                    let mut guard = state.lock().await;
                    if let Some(length) = head.content_length() {
                        guard.total = Some(length);
                    }
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
            StreamEvent::Chunk(chunk) => {
                let owned = chunk.to_vec();
                Box::pin(async move {
                    let mut guard = state.lock().await;
                    if let Err(error) = guard.file.write_all(&owned).await {
                        return Err(update_error(format!("写入安装包失败：{error}")));
                    }
                    guard.received += owned.len() as u64;
                    let now = Instant::now();
                    let due = match guard.last_report {
                        None => true,
                        Some(last) => now.duration_since(last) >= UPDATE_PROGRESS_INTERVAL,
                    };
                    if due {
                        guard.last_report = Some(now);
                        on_progress(guard.received, guard.total);
                    }
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
        }
    })
}

/// Detached `cmd.exe` that runs after this process exits.
pub trait DetachedLauncher: Send + Sync {
    fn schedule_after_exit(&self, command: &str) -> Result<(), AppError>;
}

/// Windows default: `cmd.exe /d /c "ping -n 3 127.0.0.1 >nul & <command>"`,
/// detached and window-less.
#[derive(Debug, Default, Clone, Copy)]
pub struct CmdLauncher;

impl DetachedLauncher for CmdLauncher {
    fn schedule_after_exit(&self, command: &str) -> Result<(), AppError> {
        // Wait briefly for this instance to quit so the installer or the new
        // build does not collide with the single-instance lock.
        let line = format!("ping -n 3 127.0.0.1 >nul & {command}");
        let mut child = std::process::Command::new("cmd.exe");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // `cmd.exe /c` uses its own quote rules: Rust's standard argument
            // quoting escapes embedded `"` as `\"`, which cmd.exe treats as a
            // literal backslash + quote. That broke `start "" "<path>"` and
            // `"<setup>" /S`, producing "Windows 找不到 '\\' 文件". Pass the
            // switch and the quoted command line verbatim instead.
            child.raw_arg("/d /s /c");
            child.raw_arg(format!("\"{line}\""));
            // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
            child.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0800_0000);
        }
        #[cfg(not(windows))]
        child.args(["/d", "/s", "/c", &line]);
        child
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        child
            .spawn()
            .map_err(|error| update_error(format!("无法启动安装程序：{error}")))?;
        Ok(())
    }
}

/// Removes portable executables left behind by older versions.
pub async fn cleanup_old_portable_executables(
    directory: &Path,
    current_version: &str,
    arch: &str,
    current_executable: Option<&Path>,
) -> Vec<PathBuf> {
    let Ok(pattern) = RegexBuilder::new(&format!(
        r"^MyLike-([0-9]+\.[0-9]+\.[0-9]+)-win-{}-portable\.exe$",
        regex::escape(arch)
    ))
    .case_insensitive(true)
    .build() else {
        return Vec::new();
    };
    let current = current_executable.map(|path| {
        std::path::absolute(path)
            .unwrap_or_else(|_| path.to_path_buf())
            .to_string_lossy()
            .to_lowercase()
    });
    let mut removed = Vec::new();
    let Ok(mut entries) = tokio::fs::read_dir(directory).await else {
        // An unreadable directory simply skips cleanup.
        return removed;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let Ok(metadata) = entry.metadata().await else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(captures) = pattern.captures(&name) else {
            continue;
        };
        let version = captures.get(1).map(|value| value.as_str()).unwrap_or("");
        // Only remove strictly older releases, and never the running executable.
        if !is_newer_version(current_version, version) {
            continue;
        }
        let file = directory.join(&name);
        if let Some(current) = &current {
            let resolved = std::path::absolute(&file)
                .unwrap_or_else(|_| file.clone())
                .to_string_lossy()
                .to_lowercase();
            if &resolved == current {
                continue;
            }
        }
        // A locked or read-only file is left for a later launch.
        if tokio::fs::remove_file(&file).await.is_ok() {
            removed.push(file);
        }
    }
    removed
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    /// `launching` when the installer/new build starts after this process quits.
    pub kind: String,
    pub path: PathBuf,
}

/// Installs a downloaded update for the running install kind.
#[allow(clippy::too_many_arguments)]
pub async fn install_update_file(
    kind: UpdateInstallKind,
    downloaded_path: &Path,
    asset_name: &str,
    portable_directory: Option<&Path>,
    platform: Platform,
    launcher: &dyn DetachedLauncher,
    quit: &(dyn Fn() + Send + Sync),
) -> Result<InstallOutcome, AppError> {
    if platform != Platform::Win32 {
        return Ok(InstallOutcome {
            kind: "downloaded".into(),
            path: downloaded_path.to_path_buf(),
        });
    }
    match kind {
        UpdateInstallKind::Installer => {
            // The installer runs silently after this process quits; the
            // downloaded setup file is removed once the installer has finished.
            launcher.schedule_after_exit(&format!(
                "\"{}\" /S & del /f /q \"{}\"",
                downloaded_path.display(),
                downloaded_path.display()
            ))?;
            quit();
            Ok(InstallOutcome {
                kind: "launching".into(),
                path: downloaded_path.to_path_buf(),
            })
        }
        UpdateInstallKind::Portable => {
            let mut target = downloaded_path.to_path_buf();
            if let Some(portable_directory) = portable_directory {
                let destination = portable_directory.join(safe_file_name(asset_name)?);
                match tokio::fs::copy(downloaded_path, &destination).await {
                    Ok(_) => {
                        target = destination;
                        // The downloaded copy is no longer needed beside the old exe.
                        let _ = tokio::fs::remove_file(downloaded_path).await;
                    }
                    Err(_) => {
                        // A read-only portable directory falls back to the download.
                        target = downloaded_path.to_path_buf();
                    }
                }
            }
            launcher.schedule_after_exit(&format!("start \"\" \"{}\"", target.display()))?;
            quit();
            Ok(InstallOutcome {
                kind: "launching".into(),
                path: target,
            })
        }
        UpdateInstallKind::Archive => Ok(InstallOutcome {
            kind: "downloaded".into(),
            path: downloaded_path.to_path_buf(),
        }),
    }
}
