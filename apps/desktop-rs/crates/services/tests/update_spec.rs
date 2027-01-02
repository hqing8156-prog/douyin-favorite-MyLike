//! Translation of `apps/desktop/tests/unit/update-check.test.ts` and
//! `apps/desktop/tests/unit/update-install.test.ts`.

use mylike_core::AppError;
use mylike_services::traits::{
    Clock, HttpClient, HttpRequest, HttpResponse, ManualClock, ResponseHead, StreamEvent,
    StreamHandler,
};
use mylike_services::update::{
    check_latest_release, cleanup_old_portable_executables, detect_install_kind,
    download_update_asset, install_update_file, is_newer_version, safe_file_name,
    select_release_asset, CheckOptions, DetachedLauncher, Platform, ReleaseAsset, UpdateAssetInput,
    UpdateEnv, UpdateInstallKind, PROJECT_RELEASES_URL,
};
use mylike_services::BoxFuture;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const ASSET_URL: &str = "https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/download/v2.3.0/MyLike-2.3.0-win-x64-setup.exe";

struct FakeHttp {
    replies: Mutex<Vec<Result<HttpResponse, AppError>>>,
    requests: Mutex<Vec<HttpRequest>>,
}

impl FakeHttp {
    fn new(replies: Vec<Result<HttpResponse, AppError>>) -> Self {
        Self {
            replies: Mutex::new(replies),
            requests: Mutex::new(Vec::new()),
        }
    }
    fn requests(&self) -> Vec<HttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl HttpClient for FakeHttp {
    fn get<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.requests.lock().unwrap().push(request);
        let mut replies = self.replies.lock().unwrap();
        let reply = if replies.len() > 1 {
            replies.remove(0)
        } else {
            replies
                .first()
                .cloned()
                .unwrap_or_else(|| Err(AppError::new("NETWORK_ERROR", "no reply")))
        };
        Box::pin(async move { reply })
    }

    fn get_stream<'a>(
        &'a self,
        request: HttpRequest,
        mut on_event: StreamHandler<'a>,
    ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.requests.lock().unwrap().push(request);
        let mut replies = self.replies.lock().unwrap();
        let reply = if replies.len() > 1 {
            replies.remove(0)
        } else {
            replies
                .first()
                .cloned()
                .unwrap_or_else(|| Err(AppError::new("NETWORK_ERROR", "no reply")))
        };
        Box::pin(async move {
            let response = reply?;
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

fn json_response(status: u16, body: String) -> HttpResponse {
    HttpResponse {
        status,
        content_type: Some("application/json".into()),
        headers: Vec::new(),
        body: body.into_bytes(),
    }
}

fn bytes_response(body: Vec<u8>, content_length: Option<usize>) -> HttpResponse {
    HttpResponse {
        status: 200,
        content_type: Some("application/octet-stream".into()),
        headers: content_length
            .map(|value| vec![("content-length".to_string(), value.to_string())])
            .unwrap_or_default(),
        body,
    }
}

fn asset(name: &str) -> serde_json::Value {
    let url = format!(
        "https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/download/v2.3.0/{name}"
    );
    serde_json::json!({ "name": name, "browser_download_url": url, "size": 1000 })
}

fn release(tag: &str, html_url: Option<&str>, assets: Vec<serde_json::Value>) -> String {
    serde_json::json!({ "tag_name": tag, "html_url": html_url, "assets": assets }).to_string()
}

// ---------------------------------------------------------------------------
// update-check.ts
// ---------------------------------------------------------------------------

#[test]
fn compares_versions_ignoring_a_v_prefix() {
    assert!(is_newer_version("v2.3.0", "2.2.4"));
    assert!(!is_newer_version("2.2.4", "2.2.4"));
    assert!(!is_newer_version("v2.2.3", "2.2.4"));
    assert!(is_newer_version("2.2.10", "2.2.4"));
    assert!(!is_newer_version("nightly", "2.2.4"));
}

#[test]
fn detects_how_the_app_was_installed() {
    let portable = UpdateEnv {
        portable_executable_dir: Some("C:\\Tools".into()),
        portable_executable_file: None,
    };
    assert_eq!(
        detect_install_kind(
            &portable,
            Path::new("C:\\Tools\\MyLike.exe"),
            Platform::Win32
        ),
        UpdateInstallKind::Portable
    );

    let directory = tempfile::tempdir().unwrap();
    let exec_path = directory.path().join("MyLike.exe");
    assert_eq!(
        detect_install_kind(&UpdateEnv::default(), &exec_path, Platform::Win32),
        UpdateInstallKind::Archive
    );
    std::fs::write(directory.path().join("Uninstall MyLike.exe"), "").unwrap();
    assert_eq!(
        detect_install_kind(&UpdateEnv::default(), &exec_path, Platform::Win32),
        UpdateInstallKind::Installer
    );
    // A non-Windows platform never reports an installer.
    assert_eq!(
        detect_install_kind(&UpdateEnv::default(), &exec_path, Platform::Other),
        UpdateInstallKind::Archive
    );
}

#[test]
fn picks_the_release_asset_matching_the_install_kind() {
    let assets: Vec<ReleaseAsset> = [
        "MyLike-2.3.0-win-x64-setup.exe",
        "MyLike-2.3.0-win-x64-portable.exe",
        "MyLike-2.3.0-win-x64.zip",
    ]
    .iter()
    .map(|name| ReleaseAsset {
        name: name.to_string(),
        url: format!("https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/download/v2.3.0/{name}"),
        size: Some(1000),
    })
    .collect();

    let pick = |kind| {
        select_release_asset(&assets, "2.3.0", "x64", kind)
            .map(|asset| asset.name)
            .unwrap_or_default()
    };
    assert_eq!(
        pick(UpdateInstallKind::Installer),
        "MyLike-2.3.0-win-x64-setup.exe"
    );
    assert_eq!(
        pick(UpdateInstallKind::Portable),
        "MyLike-2.3.0-win-x64-portable.exe"
    );
    assert_eq!(pick(UpdateInstallKind::Archive), "MyLike-2.3.0-win-x64.zip");
    assert!(
        select_release_asset(&assets, "2.3.0", "x64", UpdateInstallKind::Installer)
            .unwrap()
            .url
            .contains("MyLike-2.3.0-win-x64-setup.exe")
    );
    assert!(
        select_release_asset(&assets[2..], "2.3.0", "x64", UpdateInstallKind::Installer).is_none()
    );
}

#[tokio::test]
async fn reports_an_available_update_with_the_matching_download_asset() {
    let http = FakeHttp::new(vec![Ok(json_response(
        200,
        release(
            "v2.3.0",
            Some("https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/tag/v2.3.0"),
            vec![
                asset("MyLike-2.3.0-win-x64-setup.exe"),
                asset("MyLike-2.3.0-win-x64-portable.exe"),
                asset("MyLike-2.3.0-win-x64.zip"),
            ],
        ),
    ))]);
    let clock = ManualClock::new(1_700_000_000_000);

    let installer = check_latest_release(
        "2.2.4",
        &http,
        &clock,
        CheckOptions {
            kind: Some(UpdateInstallKind::Installer),
            arch: Some("x64".into()),
        },
    )
    .await;
    assert_eq!(installer.current, "2.2.4");
    assert_eq!(installer.latest.as_deref(), Some("2.3.0"));
    assert!(installer.available);
    assert_eq!(installer.install_kind, UpdateInstallKind::Installer);
    assert_eq!(
        installer.asset_name.as_deref(),
        Some("MyLike-2.3.0-win-x64-setup.exe")
    );
    assert_eq!(installer.asset_size, Some(1000));
    assert_eq!(installer.error, None);
    assert!(installer
        .asset_url
        .unwrap()
        .contains("MyLike-2.3.0-win-x64-setup.exe"));
    assert!(installer.url.contains("/releases/tag/v2.3.0"));
    assert_eq!(installer.checked_at, 1_700_000_000_000);

    let request = &http.requests()[0];
    assert!(request.url.contains("/releases/latest"));
    assert!(request
        .headers
        .iter()
        .any(|(name, value)| name.eq_ignore_ascii_case("user-agent") && value == "MyLike/2.2.4"));

    let portable = check_latest_release(
        "2.2.4",
        &http,
        &clock,
        CheckOptions {
            kind: Some(UpdateInstallKind::Portable),
            arch: Some("x64".into()),
        },
    )
    .await;
    assert_eq!(
        portable.asset_name.as_deref(),
        Some("MyLike-2.3.0-win-x64-portable.exe")
    );

    let archive = check_latest_release(
        "2.2.4",
        &http,
        &clock,
        CheckOptions {
            kind: Some(UpdateInstallKind::Archive),
            arch: Some("x64".into()),
        },
    )
    .await;
    assert_eq!(
        archive.asset_name.as_deref(),
        Some("MyLike-2.3.0-win-x64.zip")
    );
}

#[tokio::test]
async fn reports_no_update_when_the_release_is_not_newer() {
    let http = FakeHttp::new(vec![Ok(json_response(
        200,
        release(
            "v2.2.4",
            Some("https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/tag/v2.2.4"),
            vec![asset("MyLike-2.2.4-win-x64-setup.exe")],
        ),
    ))]);
    let result = check_latest_release(
        "2.2.4",
        &http,
        &ManualClock::new(0),
        CheckOptions {
            kind: Some(UpdateInstallKind::Installer),
            arch: Some("x64".into()),
        },
    )
    .await;
    assert_eq!(result.latest.as_deref(), Some("2.2.4"));
    assert!(!result.available);
    assert_eq!(result.asset_name, None);
    assert_eq!(result.asset_url, None);
    assert_eq!(result.error, None);
}

#[tokio::test]
async fn has_no_download_asset_when_the_release_lacks_the_matching_package() {
    let http = FakeHttp::new(vec![Ok(json_response(
        200,
        release(
            "v2.3.0",
            Some("https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/tag/v2.3.0"),
            vec![asset("MyLike-2.3.0-win-x64-portable.exe")],
        ),
    ))]);
    let result = check_latest_release(
        "2.2.4",
        &http,
        &ManualClock::new(0),
        CheckOptions {
            kind: Some(UpdateInstallKind::Installer),
            arch: Some("x64".into()),
        },
    )
    .await;
    assert!(result.available);
    assert_eq!(result.asset_name, None);
    assert_eq!(result.asset_url, None);
    assert_eq!(result.error, None);
}

#[tokio::test]
async fn reports_a_failure_without_throwing_when_the_request_fails() {
    let http = FakeHttp::new(vec![Ok(json_response(403, "rate limited".into()))]);
    let result = check_latest_release(
        "2.2.4",
        &http,
        &ManualClock::new(0),
        CheckOptions {
            kind: Some(UpdateInstallKind::Installer),
            arch: Some("x64".into()),
        },
    )
    .await;
    assert!(!result.available);
    assert_eq!(result.latest, None);
    assert_eq!(result.asset_name, None);
    assert_eq!(result.asset_url, None);
    assert_eq!(result.url, PROJECT_RELEASES_URL);
    assert!(result.error.is_some());
}

// ---------------------------------------------------------------------------
// update-install.ts
// ---------------------------------------------------------------------------

#[test]
fn sanitizes_installer_file_names() {
    assert_eq!(
        safe_file_name("C:\\downloads\\MyLike 2.3.0.exe").unwrap(),
        "MyLike_2.3.0.exe"
    );
    assert!(safe_file_name("..").is_err());
    assert!(safe_file_name("").is_err());
}

#[tokio::test]
async fn downloads_an_update_asset_and_reports_progress() {
    let directory = tempfile::tempdir().unwrap();
    let bytes = vec![1u8, 2, 3, 4, 5];
    let http = FakeHttp::new(vec![Ok(bytes_response(bytes.clone(), Some(bytes.len())))]);
    let progress = Arc::new(Mutex::new(Vec::new()));
    let recorder = progress.clone();
    let result = download_update_asset(
        &http,
        UpdateAssetInput {
            asset_name: "MyLike-2.3.0-win-x64-setup.exe",
            asset_url: ASSET_URL,
            target_directory: directory.path(),
            size: Some(bytes.len() as u64),
            user_agent: "MyLike/2.2.4",
        },
        Arc::new(move |received: u64, total: Option<u64>| {
            recorder.lock().unwrap().push((received, total));
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        result.path,
        directory.path().join("MyLike-2.3.0-win-x64-setup.exe")
    );
    assert_eq!(result.size, bytes.len() as u64);
    assert_eq!(std::fs::read(&result.path).unwrap(), bytes);
    assert_eq!(
        progress.lock().unwrap().last().copied(),
        Some((bytes.len() as u64, Some(bytes.len() as u64)))
    );
}

#[tokio::test]
async fn rejects_download_urls_outside_github_and_incomplete_downloads() {
    let http = FakeHttp::new(vec![Ok(bytes_response(vec![1, 2], Some(5)))]);
    let error = download_update_asset(
        &http,
        UpdateAssetInput {
            asset_name: "setup.exe",
            asset_url: "https://example.com/setup.exe",
            target_directory: Path::new("."),
            size: None,
            user_agent: "MyLike/2.2.4",
        },
        Arc::new(|_received: u64, _total: Option<u64>| {}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("下载地址无效"));

    let directory = tempfile::tempdir().unwrap();
    let error = download_update_asset(
        &http,
        UpdateAssetInput {
            asset_name: "setup.exe",
            asset_url: ASSET_URL,
            target_directory: directory.path(),
            size: Some(5),
            user_agent: "MyLike/2.2.4",
        },
        Arc::new(|_received: u64, _total: Option<u64>| {}),
    )
    .await
    .unwrap_err();
    assert!(error.message.contains("下载的文件不完整"));
    // The partial file is removed.
    assert!(!directory.path().join("setup.exe.download").exists());
}

#[tokio::test]
async fn removes_only_older_portable_executables_on_startup() {
    let directory = tempfile::tempdir().unwrap();
    for name in [
        "MyLike-2.2.1-win-x64-portable.exe",
        "MyLike-2.2.2-win-x64-portable.exe",
        "MyLike-2.2.5-win-x64-portable.exe",
        "MyLike-2.2.1-win-x64-setup.exe",
        "MyLike-2.2.1-win-arm64-portable.exe",
        "unrelated.exe",
    ] {
        std::fs::write(directory.path().join(name), "x").unwrap();
    }
    let removed = cleanup_old_portable_executables(
        directory.path(),
        "2.2.5",
        "x64",
        Some(&directory.path().join("MyLike-2.2.2-win-x64-portable.exe")),
    )
    .await;
    assert_eq!(
        removed,
        vec![directory.path().join("MyLike-2.2.1-win-x64-portable.exe")]
    );
    let mut remaining: Vec<String> = std::fs::read_dir(directory.path())
        .unwrap()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    remaining.sort();
    assert_eq!(
        remaining,
        vec![
            "MyLike-2.2.1-win-arm64-portable.exe",
            "MyLike-2.2.1-win-x64-setup.exe",
            "MyLike-2.2.2-win-x64-portable.exe",
            "MyLike-2.2.5-win-x64-portable.exe",
            "unrelated.exe",
        ]
    );
}

#[derive(Default)]
struct RecordingLauncher {
    commands: Mutex<Vec<String>>,
}

impl DetachedLauncher for RecordingLauncher {
    fn schedule_after_exit(&self, command: &str) -> Result<(), AppError> {
        self.commands.lock().unwrap().push(command.to_string());
        Ok(())
    }
}

#[tokio::test]
async fn installs_per_install_kind() {
    let directory = tempfile::tempdir().unwrap();
    let downloaded = directory.path().join("MyLike-2.3.0-win-x64-setup.exe");
    std::fs::write(&downloaded, b"setup").unwrap();
    let launcher = RecordingLauncher::default();
    let quit = Arc::new(AtomicBoolFlag::default());

    let outcome = install_update_file(
        UpdateInstallKind::Installer,
        &downloaded,
        "MyLike-2.3.0-win-x64-setup.exe",
        None,
        Platform::Win32,
        &launcher,
        &|| quit.set(),
    )
    .await
    .unwrap();
    assert_eq!(outcome.kind, "launching");
    assert_eq!(outcome.path, downloaded);
    assert!(launcher.commands.lock().unwrap()[0].contains("/S & del /f /q"));
    assert!(quit.get());

    // Portable copies land beside the running executable.
    let portable_dir = directory.path().join("portable");
    std::fs::create_dir_all(&portable_dir).unwrap();
    let portable_asset = directory.path().join("MyLike-2.3.0-win-x64-portable.exe");
    std::fs::write(&portable_asset, b"portable").unwrap();
    let outcome = install_update_file(
        UpdateInstallKind::Portable,
        &portable_asset,
        "MyLike-2.3.0-win-x64-portable.exe",
        Some(&portable_dir),
        Platform::Win32,
        &launcher,
        &|| {},
    )
    .await
    .unwrap();
    assert_eq!(outcome.kind, "launching");
    assert_eq!(
        outcome.path,
        portable_dir.join("MyLike-2.3.0-win-x64-portable.exe")
    );
    assert!(!portable_asset.exists());

    // Archives are only downloaded.
    let outcome = install_update_file(
        UpdateInstallKind::Archive,
        &downloaded,
        "MyLike-2.3.0-win-x64.zip",
        None,
        Platform::Win32,
        &launcher,
        &|| {},
    )
    .await
    .unwrap();
    assert_eq!(outcome.kind, "downloaded");
    assert_eq!(outcome.path, downloaded);

    // Non-Windows never launches anything.
    let outcome = install_update_file(
        UpdateInstallKind::Installer,
        &downloaded,
        "MyLike-2.3.0-win-x64-setup.exe",
        None,
        Platform::Other,
        &launcher,
        &|| {},
    )
    .await
    .unwrap();
    assert_eq!(outcome.kind, "downloaded");
}

#[derive(Default)]
struct AtomicBoolFlag(std::sync::atomic::AtomicBool);

impl AtomicBoolFlag {
    fn set(&self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    fn get(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[test]
fn clock_is_available_for_the_check() {
    let clock = ManualClock::new(5);
    assert_eq!(clock.now_ms(), 5);
    let _: &dyn Clock = &clock;
}

#[allow(dead_code)]
fn _unused(_: PathBuf) {}

/// Regression for the detached launcher: cmd.exe /c uses its own quote rules,
/// so Rust's default `\"` escaping broke `start "" "<portable>"` and the NSIS
/// `"<setup>" /S` command (Windows reported `找不到 '\\' 文件`).
#[cfg(windows)]
#[test]
fn cmd_launcher_preserves_quoted_paths_with_spaces() {
    use mylike_services::update::CmdLauncher;
    use std::time::{Duration, Instant};

    let dir =
        std::env::temp_dir().join(format!("mylike-update-launcher-{}", mylike_core::uuid_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("with space.txt");
    CmdLauncher
        .schedule_after_exit(&format!("echo ok> \"{}\"", target.display()))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    while !target.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(200));
    }
    assert!(
        target.exists(),
        "quoted path was not preserved: {}",
        target.display()
    );
    let _ = std::fs::remove_dir_all(&dir);
}
