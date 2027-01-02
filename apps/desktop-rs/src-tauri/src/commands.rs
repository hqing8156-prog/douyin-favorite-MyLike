//! Shared command semantics behind `window.mylike` (`src/main/index.ts`).
//!
//! The transport is the private native WebMessage bridge in `ipc.rs`, which
//! validates the exact top-level document and rejects every child frame. These
//! helpers keep the window-level source check as defense in depth; everything
//! after it is `mylike-app`'s `AppState::invoke`.

use std::sync::Arc;

use mylike_app::error::{error_envelope, CommandError};
use serde_json::Value;
use tauri::WebviewWindow;

use crate::shell::Shell;

const WINDOW_FORBIDDEN: &str = "此页面无权控制应用窗口。";
const WINDOW_INVALID: &str = "窗口操作无效。";

/// Shared by the native WebMessage bridge. The Tauri command surface no
/// longer registers `mylike_invoke`, so a subframe cannot bypass source
/// validation by calling `__TAURI_INTERNALS__.invoke` directly.
pub async fn invoke_in_window(
    window: &WebviewWindow,
    shell: &Arc<Shell>,
    command: Value,
    input: Option<Value>,
) -> Result<Value, String> {
    let Some(command) = command.as_str() else {
        return Ok(error_envelope(&CommandError::invalid_input()));
    };
    let command = command.to_string();
    let trace = std::env::var("MYLIKE_TRACE")
        .map(|value| value == "1")
        .unwrap_or(false);
    if !shell.is_trusted(window) {
        let forbidden = error_envelope(&CommandError::forbidden());
        if trace {
            eprintln!("[mylike] {command} forbidden");
        }
        return Ok(forbidden);
    }
    let input = input.unwrap_or(Value::Null);
    let result = shell.app.invoke(&command, input.clone()).await;
    if trace {
        let ok = result.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let code = result
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str)
            .unwrap_or("");
        eprintln!(
            "[mylike] {command} ok={ok}{}",
            if code.is_empty() {
                String::new()
            } else {
                format!(" code={code}")
            }
        );
    }
    if result.get("ok").and_then(Value::as_bool) == Some(true) {
        match command.as_str() {
            "appPreferences" => {
                let zoom = input
                    .get("preferences")
                    .and_then(|preferences| preferences.get("zoom"))
                    .and_then(Value::as_f64);
                shell.after_preferences_changed(zoom);
            }
            "theme" => shell.apply_appearance(input.get("theme").and_then(Value::as_str)),
            "windowPresentation" => shell.apply_appearance(None),
            _ => {}
        }
    }
    Ok(result)
}

pub fn control_in_window(
    window: &WebviewWindow,
    shell: &Arc<Shell>,
    action: Value,
) -> Result<Value, String> {
    if !shell.is_trusted(window) {
        return Err(WINDOW_FORBIDDEN.to_string());
    }
    let Some(action) = action.as_str() else {
        return Err(WINDOW_INVALID.to_string());
    };
    match action {
        "minimize" => window.minimize().map_err(|error| error.to_string())?,
        "toggle-maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize().map_err(|error| error.to_string())?;
            } else {
                window.maximize().map_err(|error| error.to_string())?;
            }
        }
        "close" => window.close().map_err(|error| error.to_string())?,
        _ => return Err(WINDOW_INVALID.to_string()),
    }
    Ok(Value::Null)
}

pub fn quit_ready_in_window(
    window: &WebviewWindow,
    shell: &Arc<Shell>,
    nonce: Value,
) -> Result<Value, String> {
    if !shell.is_trusted(window) {
        return Err(CommandError::forbidden().to_string());
    }
    let Some(nonce) = nonce.as_str() else {
        return Err("退出确认无效。".to_string());
    };
    shell.resolve_quit_flush(nonce);
    Ok(Value::Null)
}
