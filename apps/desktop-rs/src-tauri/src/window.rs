//! Main window lifecycle: creation, the 100 ms top-controls probe, the zoom
//! shortcuts' target, the close flow and the quit handshake.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use mylike_core::AppPreferences;
use mylike_services::traits::Store;
use serde_json::json;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{Emitter, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::ports::read_preferences;
use crate::shell::{
    is_folio_url, is_ui_url, NormalBounds, PendingFlush, Shell, WindowState, MAIN_WINDOW,
    MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, UI_ORIGIN,
};

/// `MYLIKE_TRACE=1` prints the lifecycle steps to stderr.
fn trace() -> bool {
    std::env::var("MYLIKE_TRACE")
        .map(|value| value == "1")
        .unwrap_or(false)
}

/// Creates the application window. Hard constraint 1: the window is built from
/// an async task, never synchronously inside `setup`.
pub fn create_main_window(
    shell: &Arc<Shell>,
    preferences: &AppPreferences,
    remembered: Option<WindowState>,
) -> Result<(), Box<dyn std::error::Error>> {
    let handle = shell.handle.clone();
    let mut script = crate::bridge::script(preferences.zoom, &shell.ipc_nonce);
    if std::env::var("MYLIKE_SMOKE")
        .map(|spec| spec.contains("frame="))
        .unwrap_or(false)
    {
        script.push_str(&crate::bridge::frame_smoke_probe(&shell.ipc_nonce));
    }
    let shell = shell.clone();
    tauri::async_runtime::spawn(async move {
        let url = match tauri::Url::parse(&format!("{UI_ORIGIN}/ui/index.html")) {
            Ok(url) => url,
            Err(error) => {
                eprintln!("[MyLike] 无法解析应用地址：{error}");
                return;
            }
        };
        // The native WebResourceRequested filter must exist before the first
        // app request; build on about:blank, register, then navigate.
        let blank = tauri::Url::parse("about:blank").expect("valid about:blank");
        let profile = shell.user_data.join("webview-ui");
        // Hard constraint 7 / 坑 8: a WebView2 profile that is still closing
        // from a previous process answers ERROR_BUSY (0x800700AA); retry for a
        // few seconds before giving up.
        let mut attempt = 0;
        let window = loop {
            let page_shell = shell.clone();
            let mut builder = WebviewWindowBuilder::new(
                &handle,
                MAIN_WINDOW,
                WebviewUrl::External(blank.clone()),
            )
            .title("MyLike")
            .inner_size(1320.0, 880.0)
            .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
            // `titleBarStyle: 'hidden'` — the renderer draws its own controls.
            .decorations(false)
            .resizable(true)
            .visible(false)
            // The bridge owns Ctrl +/-/0 so the level is persisted.
            .zoom_hotkeys_enabled(false)
            .background_color(tauri::window::Color(16, 16, 20, 255))
            // The UI session lives with the rest of the user data (Electron used
            // the `persist:mylike-ui` partition).
            .data_directory(profile.clone())
            .initialization_script_for_all_frames(script.clone())
            // `will-navigate` + `setWindowOpenHandler` deny everything else.
            .on_navigation(|url| is_ui_url(url) || is_folio_url(url))
            .on_new_window(|_url, _features| NewWindowResponse::Deny)
            .on_download(|_webview, _event| false)
            .on_page_load(move |window, payload| {
                if !matches!(payload.event(), PageLoadEvent::Finished) {
                    return;
                }
                if !window.url().map(|url| is_ui_url(&url)).unwrap_or(false) {
                    return;
                }
                let first = !page_shell.page_loaded.swap(true, Ordering::SeqCst);
                let _ = window.set_zoom(page_shell.zoom());
                // A page that loaded after the first probe still gets the
                // current visibility on the next tick.
                *page_shell
                    .top_controls
                    .lock()
                    .unwrap_or_else(|p| p.into_inner()) = None;
                if page_shell.headless {
                    if first {
                        let _ = page_shell.handle.emit_to(
                            MAIN_WINDOW,
                            "mylike:top-controls-visibility",
                            json!({
                                "player": true,
                                "window": false,
                                "maximized": window.is_maximized().unwrap_or(false)
                            }),
                        );
                    }
                } else {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            });
            if let Some(state) = remembered {
                builder = builder
                    .position(state.x, state.y)
                    .inner_size(state.width, state.height)
                    .maximized(state.maximized);
            }
            match builder.build() {
                Ok(window) => break window,
                Err(error) => {
                    attempt += 1;
                    if attempt >= 6 {
                        eprintln!("[MyLike] 无法创建主窗口：{error}");
                        shell.handle.exit(1);
                        return;
                    }
                    eprintln!("[MyLike] 主窗口创建失败（{error}），{attempt}/6 次重试…");
                    tokio::time::sleep(Duration::from_millis(800)).await;
                }
            }
        };
        if let Err(error) = crate::native::register(&window) {
            eprintln!("[MyLike] 无法注册原生流式协议：{error}");
            shell.handle.exit(1);
            return;
        }
        if let Err(error) = crate::ipc::register(&window, &shell.ipc_nonce) {
            eprintln!("[MyLike] 无法注册原生命令通道：{error}");
            shell.handle.exit(1);
            return;
        }
        if let Err(error) = window.navigate(url) {
            eprintln!("[MyLike] 无法打开应用页面：{error}");
            shell.handle.exit(1);
            return;
        }
        let _ = window.set_zoom(shell.zoom());
        register_window_events(&shell, &window);
        crate::monitor::watch(&window);
        if remembered.is_none() {
            let _ = window.center();
        }
    });
    Ok(())
}

fn register_window_events(shell: &Arc<Shell>, window: &WebviewWindow) {
    let close_shell = shell.clone();
    let bounds_shell = shell.clone();
    let bounds_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            // `win.on('close')`: the quit flow decides when the app exits.
            api.prevent_close();
            if trace() {
                eprintln!("[mylike] window close requested");
            }
            handle_close_requested(&close_shell);
        }
        WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
            let window = bounds_window.clone();
            let shell = bounds_shell.clone();
            tauri::async_runtime::spawn(async move { record_normal_bounds(&shell, &window) });
        }
        _ => {}
    });
}

/// Last non-maximized bounds, so `getNormalBounds()` survives a maximized exit.
fn record_normal_bounds(shell: &Arc<Shell>, window: &WebviewWindow) {
    if window.is_maximized().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let Ok(scale) = window.scale_factor() else {
        return;
    };
    let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    *shell
        .normal_bounds
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(NormalBounds {
        x: (position.x as f64 / scale).round() as i32,
        y: (position.y as f64 / scale).round() as i32,
        width: (size.width as f64 / scale).round() as u32,
        height: (size.height as f64 / scale).round() as u32,
    });
}

/// `TOP_CONTROLS_VISIBILITY` every 100 ms; only changes are emitted.
pub fn start_top_controls_poller(shell: Arc<Shell>) {
    if shell.headless {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(100));
        loop {
            ticker.tick().await;
            if shell.quitting.load(Ordering::SeqCst) {
                break;
            }
            if !shell.page_loaded.load(Ordering::SeqCst) {
                continue;
            }
            let Some(window) = shell.main_window() else {
                continue;
            };
            let (Ok(visible), Ok(maximized), Ok(scale), Ok(position), Ok(size), Ok(cursor)) = (
                window.is_visible(),
                window.is_maximized(),
                window.scale_factor(),
                window.outer_position(),
                window.outer_size(),
                shell.handle.cursor_position(),
            ) else {
                continue;
            };
            let zoom = shell.zoom();
            let x = position.x as f64 / scale;
            let y = position.y as f64 / scale;
            let width = size.width as f64 / scale;
            let cursor_x = cursor.x / scale;
            let cursor_y = cursor.y / scale;
            let in_top_band = visible && cursor_y >= y && cursor_y < y + 30.0 * zoom;
            let visibility = json!({
                "player": in_top_band && cursor_x >= x && cursor_x < x + 96.0 * zoom,
                "window": in_top_band
                    && cursor_x >= x + width - 138.0 * zoom
                    && cursor_x < x + width,
                "maximized": maximized,
            });
            let changed = {
                let mut last = shell.top_controls.lock().unwrap_or_else(|p| p.into_inner());
                if last.as_ref() == Some(&visibility) {
                    false
                } else {
                    *last = Some(visibility.clone());
                    true
                }
            };
            if changed {
                let _ =
                    shell
                        .handle
                        .emit_to(MAIN_WINDOW, "mylike:top-controls-visibility", visibility);
            }
        }
    });
}

/// `win.on('close')` — a running writeback asks before the app disappears.
pub fn handle_close_requested(shell: &Arc<Shell>) {
    if shell.quitting.load(Ordering::SeqCst) {
        return;
    }
    let shell = shell.clone();
    tauri::async_runtime::spawn(async move {
        if !shell.app.favorite_sync_running() {
            request_quit(&shell);
            return;
        }
        if shell.close_prompt.swap(true, Ordering::SeqCst) {
            return;
        }
        prompt_writeback_close(&shell).await;
        shell.close_prompt.store(false, Ordering::SeqCst);
    });
}

async fn prompt_writeback_close(shell: &Arc<Shell>) {
    if shell.headless {
        request_quit(shell);
        return;
    }
    let pending = shell.app.pending_favorite_writes();
    let detail = format!(
        "{}\n\n请选择本次执行的操作：\n\n· 后台继续进行：隐藏应用，写回结束后自动退出。\n· 关闭本次同步：停止写回并退出，未完成的操作会保留在队列中。",
        if pending > 0 {
            format!("还有约 {pending} 项待写回。")
        } else {
            "平台写回尚未结束。".to_string()
        }
    );
    let (sender, receiver) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        // Same labels/default/ESC semantics as the Electron dialog; the plain
        // MessageBox is only a fallback if TaskDialog cannot be shown.
        let choice =
            crate::win32::task_dialog_continue_or_quit("写回仍在进行", "写回仍在进行", &detail)
                .or_else(|| crate::win32::message_box_ok_cancel("写回仍在进行", &detail));
        let _ = sender.send(choice);
    });
    match receiver.await.ok().flatten() {
        Some(true) => {
            shell.background_restored.store(false, Ordering::SeqCst);
            if let Some(window) = shell.main_window() {
                let _ = window.hide();
            }
            let app = shell.app.clone();
            let shell = shell.clone();
            tauri::async_runtime::spawn(async move {
                app.when_favorite_sync_idle().await;
                if !shell.quitting.load(Ordering::SeqCst)
                    && !shell.background_restored.load(Ordering::SeqCst)
                {
                    request_quit(&shell);
                }
            });
        }
        _ => request_quit(shell),
    }
}

/// `before-quit`: handshake, `service.close()`, window state, exit.
pub fn request_quit(shell: &Arc<Shell>) {
    if shell.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    let shell = shell.clone();
    tauri::async_runtime::spawn(async move {
        if trace() {
            eprintln!("[mylike] quit: flushing renderer");
        }
        flush_renderer(&shell).await;
        if trace() {
            eprintln!("[mylike] quit: renderer flushed, closing app state");
        }
        shell.local_covers.close();
        shell.app.close().await;
        if trace() {
            eprintln!("[mylike] quit: app state closed, saving window state");
        }
        save_window_state(&shell);
        if trace() {
            eprintln!("[mylike] quit: exiting");
        }
        shell.handle.exit(0);
    });
}

/// `flushRenderer()` — `BEFORE_QUIT(nonce)` → `QUIT_READY(nonce)`, 1200 ms max.
async fn flush_renderer(shell: &Arc<Shell>) {
    if shell.main_window().is_none() {
        return;
    }
    let nonce = mylike_core::uuid_v4();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    {
        let mut slot = shell.quit_flush.lock().unwrap_or_else(|p| p.into_inner());
        if slot.is_some() {
            return;
        }
        *slot = Some(PendingFlush {
            nonce: nonce.clone(),
            sender: Some(sender),
        });
    }
    let _ = shell
        .handle
        .emit_to(MAIN_WINDOW, "mylike:before-quit", nonce);
    let _ = tokio::time::timeout(Duration::from_millis(1200), receiver).await;
    *shell.quit_flush.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

fn save_window_state(shell: &Arc<Shell>) {
    let remember = read_preferences(&shell.store)
        .map(|preferences| preferences.remember_window)
        .unwrap_or(false);
    if !remember {
        return;
    }
    let Some(window) = shell.main_window() else {
        return;
    };
    let maximized = window.is_maximized().unwrap_or(false);
    let remembered = shell
        .normal_bounds
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .map(|bounds| (bounds.x, bounds.y, bounds.width, bounds.height));
    let (x, y, width, height) = match remembered {
        Some(bounds) => bounds,
        None => {
            let scale = window.scale_factor().unwrap_or(1.0);
            let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size()) else {
                return;
            };
            (
                (position.x as f64 / scale).round() as i32,
                (position.y as f64 / scale).round() as i32,
                (size.width as f64 / scale).round() as u32,
                (size.height as f64 / scale).round() as u32,
            )
        }
    };
    let _ = shell.store.call(
        "windowState",
        json!({
            "state": { "x": x, "y": y, "width": width, "height": height, "maximized": maximized }
        }),
    );
}
