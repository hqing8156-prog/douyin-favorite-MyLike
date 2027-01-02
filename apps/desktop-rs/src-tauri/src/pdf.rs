//! `printToPDF` through WebView2 COM (`ICoreWebView2_7::PrintToPdf`).
//!
//! The HTML is served from memory through the shell's own protocol
//! (`http://mylike.localhost/print/<id>`): `NavigateToString` is capped at 2 MB
//! and article exports embed their pictures.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use mylike_core::{uuid_v4, AppError};
use mylike_services::traits::PdfPrinter;
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_7;
use webview2_com::PrintToPdfCompletedHandler;
use windows::core::{Interface, PCWSTR};

/// In-memory documents keyed by id, served by the `print` protocol host.
pub type PrintDocuments = Arc<Mutex<HashMap<String, String>>>;

type Done = Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>;

fn trace() -> bool {
    std::env::var("MYLIKE_TRACE")
        .map(|value| value == "1")
        .unwrap_or(false)
}

pub struct WebView2PdfPrinter {
    handle: AppHandle,
    documents: PrintDocuments,
    profile: PathBuf,
    /// One export at a time: every print window shares one WebView2 profile.
    queue: Mutex<()>,
}

impl WebView2PdfPrinter {
    pub fn new(handle: AppHandle, documents: PrintDocuments, user_data: &Path) -> Self {
        Self {
            handle,
            documents,
            profile: user_data.join("webview-print"),
            queue: Mutex::new(()),
        }
    }
}

impl PdfPrinter for WebView2PdfPrinter {
    fn print_to_pdf(&self, html: &str, output: &Path) -> Result<(), AppError> {
        let _guard = self.queue.lock().unwrap_or_else(|p| p.into_inner());
        let id = uuid_v4();
        self.documents
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(id.clone(), html.to_string());
        let (sender, receiver) = mpsc::channel::<Result<(), AppError>>();
        let handle = self.handle.clone();
        let documents = self.documents.clone();
        let profile = self.profile.clone();
        let output = output.to_path_buf();
        let task_id = id.clone();
        // The trait is synchronous. Run the async window work on a dedicated
        // OS thread so a service task never blocks the runtime worker that must
        // poll the export future (which can deadlock a small worker pool).
        std::thread::spawn(move || {
            tauri::async_runtime::block_on(async move {
                let fallback = sender.clone();
                if let Err(message) = run(&handle, &task_id, &profile, &output, sender).await {
                    let _ = fallback.send(Err(AppError::new("PRINT_FAILED", message)));
                }
                documents
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&task_id);
            });
        });
        match receiver.recv_timeout(Duration::from_secs(120)) {
            Ok(result) => result,
            Err(_) => Err(AppError::new("PRINT_FAILED", "PDF 导出超时，请稍后重试。")),
        }
    }
}

async fn run(
    handle: &AppHandle,
    id: &str,
    profile: &Path,
    output: &Path,
    sender: mpsc::Sender<Result<(), AppError>>,
) -> Result<(), String> {
    let address = format!("http://mylike.localhost/print/{id}");
    let url = tauri::Url::parse(&address).map_err(|error| error.to_string())?;
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let done: Done = Arc::new(Mutex::new(Some(done_tx)));
    let blank = tauri::Url::parse("about:blank").map_err(|error| error.to_string())?;
    let window = WebviewWindowBuilder::new(
        handle,
        format!("mylike-pdf-{id}"),
        WebviewUrl::External(blank),
    )
    .title("MyLike · PDF 导出")
    .inner_size(794.0, 1123.0)
    .visible(false)
    .data_directory(profile.to_path_buf())
    .on_navigation(|url| {
        url.host_str() == Some("mylike.localhost") && url.path().starts_with("/print/")
    })
    .build()
    .map_err(|error| format!("无法创建导出窗口：{error}"))?;
    crate::native::register(&window).map_err(|error| format!("无法注册导出协议：{error}"))?;
    window
        .navigate(url)
        .map_err(|error| format!("无法加载导出文档：{error}"))?;
    if trace() {
        eprintln!("[mylike] pdf: export window built");
    }

    // The document is served from memory, so waiting for the URL to settle is
    // enough; a hidden window does not always report page-load events.
    let mut ready = false;
    for _ in 0..100 {
        if let Ok(current) = window.url() {
            if current.as_str().trim_end_matches('/') == address {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !ready {
        let _ = window.destroy();
        return Err("导出窗口未能加载文档，请稍后重试。".to_string());
    }
    // Let pictures and web fonts settle before the snapshot is taken.
    tokio::time::sleep(Duration::from_millis(500)).await;
    if trace() {
        eprintln!("[mylike] pdf: requesting print");
    }

    let sender_for_print = sender.clone();
    let done_for_print = done.clone();
    let output_for_print = output.to_path_buf();
    let printed = window.with_webview(move |platform| {
        print_now(
            platform,
            &output_for_print,
            sender_for_print,
            done_for_print,
        );
    });
    if let Err(error) = printed {
        let _ = sender.send(Err(AppError::new(
            "PRINT_FAILED",
            format!("PDF 导出失败：{error}"),
        )));
        signal_done(&done);
    }
    let _ = tokio::time::timeout(Duration::from_secs(100), done_rx).await;
    let _ = window.destroy();
    Ok(())
}

fn signal_done(done: &Done) {
    if let Some(sender) = done.lock().unwrap_or_else(|p| p.into_inner()).take() {
        let _ = sender.send(());
    }
}

/// Runs on the main thread inside `with_webview`.
fn print_now(
    platform: PlatformWebview,
    output: &Path,
    sender: mpsc::Sender<Result<(), AppError>>,
    done: Done,
) {
    let done_outer = done.clone();
    let sender_for_handler = sender.clone();
    let outcome = (|| -> windows::core::Result<()> {
        let controller = platform.controller();
        let core = unsafe { controller.CoreWebView2() }?;
        let core: ICoreWebView2_7 = core.cast()?;
        let path: Vec<u16> = output
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let done_for_call = done.clone();
        let handler = PrintToPdfCompletedHandler::create(Box::new(
            move |result: windows::core::Result<()>, success: bool| {
                let outcome = match result {
                    Ok(()) if success => Ok(()),
                    Ok(()) => Err(AppError::new(
                        "PRINT_FAILED",
                        "PDF 导出未成功，请稍后重试。",
                    )),
                    Err(error) => Err(AppError::new(
                        "PRINT_FAILED",
                        format!("PDF 导出失败：{error}"),
                    )),
                };
                if trace() {
                    eprintln!("[mylike] pdf: completed success={success}");
                }
                let _ = sender_for_handler.send(outcome);
                signal_done(&done);
                Ok(())
            },
        ));
        let printed = unsafe { core.PrintToPdf(PCWSTR(path.as_ptr()), None, &handler) };
        if trace() {
            eprintln!("[mylike] pdf: PrintToPdf returned ok={}", printed.is_ok());
        }
        if printed.is_err() {
            signal_done(&done_for_call);
        }
        printed
    })();
    if let Err(error) = outcome {
        let _ = sender.send(Err(AppError::new(
            "PRINT_FAILED",
            format!("PDF 导出失败：{error}"),
        )));
        signal_done(&done_outer);
    }
}
