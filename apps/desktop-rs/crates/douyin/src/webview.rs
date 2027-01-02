//! Tauri/WebView2 adapter implementing [`PageHost`] / [`HostFactory`].
//!
//! Gated behind the `webview` feature so default `cargo test -p mylike-douyin`
//! stays independent of Tauri. `TauriHostFactory` creates one WebView2 window
//! per account with an isolated `data_directory` under the profile path.

use crate::engine::{HostFactory, HostKind, PageEvent, PageHost};
use crate::{BoxFuture, Operation};
use mylike_core::AppError;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const SANDBOX_FALLBACK_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --no-sandbox --disable-gpu";

fn browser_args() -> Option<&'static str> {
    match std::env::var("MYLIKE_NO_SANDBOX") {
        Ok(value) if value == "1" => Some(SANDBOX_FALLBACK_ARGS),
        _ => match std::env::var("MYLIKE_SPIKE_NO_SANDBOX") {
            Ok(value) if value == "1" => Some(SANDBOX_FALLBACK_ARGS),
            _ => None,
        },
    }
}

type EventHandler = Arc<dyn Fn(PageEvent) + Send + Sync>;

pub struct TauriHostFactory {
    app: AppHandle,
    counter: AtomicU64,
}

impl TauriHostFactory {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            counter: AtomicU64::new(0),
        }
    }
}

impl HostFactory for TauriHostFactory {
    fn create<'a>(
        &'a self,
        account_id: &'a str,
        profile_dir: &'a Path,
        kind: HostKind,
    ) -> BoxFuture<'a, Result<Arc<dyn PageHost>, AppError>> {
        let app = self.app.clone();
        let account = account_id.to_string();
        let profile = profile_dir.to_path_buf();
        let seq = self.counter.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            std::fs::create_dir_all(&profile).map_err(|error| {
                AppError::new(
                    "BROWSER_NOT_READY",
                    format!("无法创建账号数据目录：{error}"),
                )
            })?;
            let kind_label = match kind {
                HostKind::Account => "account",
                HostKind::Author => "author",
            };
            let label = format!("mylike-{kind_label}-{account}-{seq}");
            let title = match kind {
                HostKind::Account => "抖音登录 / 验证 — MyLike".to_string(),
                HostKind::Author => "抖音作者主页 — MyLike".to_string(),
            };
            let events: Arc<Mutex<Option<EventHandler>>> = Arc::new(Mutex::new(None));
            let events_for_load = events.clone();
            let url: tauri::Url = "about:blank".parse().map_err(|error| {
                AppError::new("BROWSER_NOT_READY", format!("页面地址无效：{error}"))
            })?;
            let mut builder =
                WebviewWindowBuilder::new(&app, label.clone(), WebviewUrl::External(url))
                    .title(title)
                    .inner_size(1120.0, 800.0)
                    .visible(false)
                    .data_directory(profile.clone())
                    .on_page_load(move |_window, payload| {
                        let handler = events_for_load.lock().unwrap().clone();
                        if let Some(handler) = handler {
                            match payload.event() {
                                PageLoadEvent::Started => {
                                    handler(PageEvent::NavigationStarted { main_frame: true })
                                }
                                PageLoadEvent::Finished => {
                                    handler(PageEvent::Navigated {
                                        url: payload.url().to_string(),
                                        status: 200,
                                    });
                                    handler(PageEvent::DomReady);
                                }
                            }
                        }
                    });
            if let Some(args) = browser_args() {
                builder = builder.additional_browser_args(args);
            }
            let window = builder.build().map_err(|error| {
                AppError::new(
                    "BROWSER_NOT_READY",
                    format!("无法打开抖音窗口，请检查网络或代理后重试：{error}"),
                )
            })?;
            let host = Arc::new(TauriPageHost {
                window,
                profile_dir: profile,
                events,
                closed: AtomicBool::new(false),
                visible: AtomicBool::new(false),
            });
            Ok(host as Arc<dyn PageHost>)
        })
    }
}

pub struct TauriPageHost {
    window: WebviewWindow,
    profile_dir: PathBuf,
    events: Arc<Mutex<Option<EventHandler>>>,
    closed: AtomicBool,
    visible: AtomicBool,
}

async fn eval_window(window: WebviewWindow, script: String) -> Result<Value, AppError> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    window
        .eval_with_callback(script, move |raw| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(raw);
            }
        })
        .map_err(|error| AppError::new("NETWORK_ERROR", format!("页面脚本执行失败：{error}")))?;
    let raw = tokio::time::timeout(Duration::from_secs(5), rx)
        .await
        .map_err(|_| AppError::new("TIMEOUT", "页面脚本执行超时。"))?
        .map_err(|_| AppError::new("NETWORK_ERROR", "页面脚本回调已取消。"))?;
    if raw.trim().is_empty() {
        return Ok(Value::Null);
    }
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| Value::String(raw.clone()));
    match parsed {
        Value::String(inner) => {
            Ok(serde_json::from_str::<Value>(&inner).unwrap_or(Value::String(inner)))
        }
        other => Ok(other),
    }
}

impl PageHost for TauriPageHost {
    fn eval<'a>(&'a self, script: &'a str) -> BoxFuture<'a, Result<Value, AppError>> {
        if self.is_closed() {
            return Box::pin(async {
                Err(AppError::new("BROWSER_CRASHED", "抖音窗口已关闭。"))
            });
        }
        let window = self.window.clone();
        let script = script.to_string();
        Box::pin(async move { eval_window(window, script).await })
    }
    fn load<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        let parsed: Result<tauri::Url, _> = url.parse();
        let result = match parsed {
            Ok(parsed) => self.window.navigate(parsed).map_err(|error| {
                AppError::new(
                    "BROWSER_NOT_READY",
                    format!("抖音页面加载失败（{error}），请检查网络后重新打开。"),
                )
                .with_rule("transport.network")
            }),
            Err(error) => Err(AppError::new(
                "INVALID_INPUT",
                format!("页面地址无效：{error}"),
            )),
        };
        Box::pin(async move { result })
    }
    fn current_url(&self) -> String {
        self.window
            .url()
            .map(|url| url.to_string())
            .unwrap_or_default()
    }
    fn show(&self) {
        self.visible.store(true, Ordering::SeqCst);
        let _ = self.window.show();
        let _ = self.window.set_focus();
    }
    fn hide(&self) {
        self.visible.store(false, Ordering::SeqCst);
        let _ = self.window.hide();
    }
    fn focus(&self) {
        let _ = self.window.set_focus();
    }
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.visible.store(false, Ordering::SeqCst);
        let _ = self.window.destroy();
    }
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
            || self
                .window
                .app_handle()
                .get_webview_window(self.window.label())
                .is_none()
    }
    fn is_visible(&self) -> bool {
        self.visible.load(Ordering::SeqCst)
    }
    fn clear_data(&self) -> BoxFuture<'_, Result<(), AppError>> {
        let window = self.window.clone();
        let dir = self.profile_dir.clone();
        Box::pin(async move {
            self.closed.store(true, Ordering::SeqCst);
            self.visible.store(false, Ordering::SeqCst);
            let _ = window.destroy();
            tokio::time::sleep(Duration::from_millis(400)).await;
            if dir.exists() {
                std::fs::remove_dir_all(&dir).map_err(|error| {
                    AppError::new("LOGOUT_FAILED", format!("会话清理未能完成：{error}"))
                })?;
            }
            Ok(())
        })
    }
    fn clear_cache(&self) -> BoxFuture<'_, Result<(), AppError>> {
        let dir = self
            .profile_dir
            .join("EBWebView")
            .join("Default")
            .join("Cache");
        Box::pin(async move {
            if dir.exists() {
                std::fs::remove_dir_all(&dir).map_err(|error| {
                    AppError::new("CACHE_CLEAR_FAILED", format!("缓存清理失败：{error}"))
                })?;
            }
            Ok(())
        })
    }
    fn profile_dir(&self) -> &Path {
        &self.profile_dir
    }
    fn set_event_handler(&self, handler: Arc<dyn Fn(PageEvent) + Send + Sync>) {
        *self.events.lock().unwrap() = Some(handler);
    }
}

#[allow(dead_code)]
fn _keep_operation_used() {
    let _ = Operation::Detail;
}
