//! Native command bridge with source-document and sender-frame validation.
//!
//! Tauri 2.13 does not expose senderFrame to command handlers. We therefore
//! remove the public Tauri commands entirely and accept commands only on this
//! private channel. Top-level messages must come from the exact main UI
//! document and carry the per-process capability. Child frames get a native
//! `ICoreWebView2Frame2::WebMessageReceived` guard which rejects every command,
//! even when a same-origin page knows the capability.

use std::sync::Arc;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2Frame2, ICoreWebView2WebMessageReceivedEventArgs, ICoreWebView2_4,
};
use webview2_com::{
    FrameCreatedEventHandler, FrameWebMessageReceivedEventHandler, WebMessageReceivedEventHandler,
};
use windows::core::{Interface, PCWSTR, PWSTR};

use crate::commands::{control_in_window, invoke_in_window, quit_ready_in_window};
use crate::shell::{is_ui_url, Shell};

const CHANNEL: &str = "mylike-native-command";
const MAIN_DOCUMENT: &str = "http://mylike.localhost/ui/index.html";

struct SendCom<T>(T);
unsafe impl<T> Send for SendCom<T> {}
impl<T> SendCom<T> {
    fn with<R>(&self, use_com: impl FnOnce(&T) -> R) -> R {
        use_com(&self.0)
    }
}

pub fn register(window: &WebviewWindow, expected_token: &str) -> Result<(), String> {
    let app = window.app_handle().clone();
    let event_window = window.clone();
    let expected_token = expected_token.to_string();
    let (sender, receiver) = std::sync::mpsc::channel();
    window
        .with_webview(move |platform| {
            let outcome = (|| -> windows::core::Result<()> {
                let core = unsafe { platform.controller().CoreWebView2()? };
                let handler =
                    WebMessageReceivedEventHandler::create(Box::new(move |sender, args| {
                        let Some(args) = args else { return Ok(()) };
                        if let Err(error) =
                            dispatch(&app, &event_window, sender.as_ref(), &args, &expected_token)
                        {
                            eprintln!("[MyLike] native IPC dispatch failed: {error}");
                        }
                        Ok(())
                    }));
                let mut token = 0i64;
                unsafe { core.add_WebMessageReceived(&handler, &mut token)? };
                let _ = token;

                // `WebMessageReceived` on ICoreWebView2 is the top-level
                // document. Subscribe separately to every child frame so a
                // same-origin iframe cannot borrow the main frame capability.
                let core: ICoreWebView2_4 = core.cast()?;
                let frames = FrameCreatedEventHandler::create(Box::new(|_sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    if let Err(error) = register_frame_guard(&args) {
                        eprintln!("[MyLike] native IPC frame guard failed: {error}");
                    }
                    Ok(())
                }));
                let mut frame_token = 0i64;
                unsafe { core.add_FrameCreated(&frames, &mut frame_token)? };
                let _ = frame_token;
                Ok(())
            })();
            let _ = sender.send(outcome.map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| format!("native IPC registration timed out: {error}"))?
}

fn trusted_source(source: &str) -> bool {
    if source == MAIN_DOCUMENT {
        return true;
    }
    tauri::Url::parse(source)
        .map(|url| {
            is_ui_url(&url)
                && url.path() == "/ui/index.html"
                && url.query().is_none()
                && url.fragment().is_none()
        })
        .unwrap_or(false)
}

fn register_frame_guard(
    args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2FrameCreatedEventArgs,
) -> windows::core::Result<()> {
    let frame = unsafe { args.Frame()? };
    let frame: ICoreWebView2Frame2 = frame.cast()?;
    let handler = FrameWebMessageReceivedEventHandler::create(Box::new(|sender, args| {
        let Some(args) = args else { return Ok(()) };
        if let Err(error) = reject_frame_message(sender.as_ref(), &args) {
            eprintln!("[MyLike] native IPC frame rejection failed: {error}");
        }
        Ok(())
    }));
    let mut token = 0i64;
    unsafe { frame.add_WebMessageReceived(&handler, &mut token)? };
    let _ = token;
    Ok(())
}

fn reject_frame_message(
    sender: Option<&webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Frame>,
    args: &ICoreWebView2WebMessageReceivedEventArgs,
) -> windows::core::Result<()> {
    unsafe {
        let mut message = PWSTR::null();
        if args.TryGetWebMessageAsString(&mut message).is_err() {
            return Ok(());
        }
        let message = webview2_com::take_pwstr(message);
        let Ok(payload) = serde_json::from_str::<Value>(&message) else {
            return Ok(());
        };
        if payload.get("channel").and_then(Value::as_str) != Some(CHANNEL) {
            return Ok(());
        }
        let mut source = PWSTR::null();
        args.Source(&mut source)?;
        let source = webview2_com::take_pwstr(source);
        if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
            eprintln!("[mylike] native IPC rejected child frame source={source}");
        }
        let response = json!({
            "channel": CHANNEL,
            "id": payload.get("id").and_then(Value::as_str).unwrap_or(""),
            "ok": false,
            "error": { "code": "FORBIDDEN", "message": "此页面无权调用应用能力。" }
        });
        if let Some(sender) = sender {
            let sender: ICoreWebView2Frame2 = sender.cast()?;
            let text = windows::core::HSTRING::from(response.to_string());
            sender.PostWebMessageAsJson(PCWSTR(text.as_ptr()))?;
        }
        Ok(())
    }
}

fn dispatch(
    app: &AppHandle,
    window: &WebviewWindow,
    sender: Option<&ICoreWebView2>,
    args: &ICoreWebView2WebMessageReceivedEventArgs,
    expected_token: &str,
) -> windows::core::Result<()> {
    unsafe {
        let mut source = PWSTR::null();
        args.Source(&mut source)?;
        let source = webview2_com::take_pwstr(source);
        let mut message = PWSTR::null();
        if args.TryGetWebMessageAsString(&mut message).is_err() {
            return Ok(());
        }
        let message = webview2_com::take_pwstr(message);
        let Ok(payload) = serde_json::from_str::<Value>(&message) else {
            return Ok(());
        };
        if payload.get("channel").and_then(Value::as_str) != Some(CHANNEL) {
            return Ok(());
        }
        let id = payload
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let Some(core) = sender else { return Ok(()) };
        let core = SendCom(core.clone());
        let token_ok = payload.get("token").and_then(Value::as_str) == Some(expected_token);
        if !trusted_source(&source) || !token_ok {
            if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
                eprintln!("[mylike] native IPC forbidden source={source} token_ok={token_ok}");
            }
            let response = json!({
                "channel": CHANNEL,
                "id": id,
                "ok": false,
                "error": { "code": "FORBIDDEN", "message": "此页面无权调用应用能力。" }
            });
            let text = windows::core::HSTRING::from(response.to_string());
            core.0.PostWebMessageAsJson(PCWSTR(text.as_ptr()))?;
            return Ok(());
        }
        let Some(shell) = app
            .try_state::<Arc<Shell>>()
            .map(|state| state.inner().clone())
        else {
            return Ok(());
        };
        let kind = payload
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("invoke")
            .to_string();
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            let response = match kind.as_str() {
                "windowControl" => control_in_window(
                    &window,
                    &shell,
                    payload.get("action").cloned().unwrap_or(Value::Null),
                )
                .map(|value| json!({ "ok": true, "result": value }))
                .unwrap_or_else(|message| json!({ "ok": false, "error": { "message": message } })),
                "quitReady" => quit_ready_in_window(
                    &window,
                    &shell,
                    payload.get("nonce").cloned().unwrap_or(Value::Null),
                )
                .map(|value| json!({ "ok": true, "result": value }))
                .unwrap_or_else(|message| json!({ "ok": false, "error": { "message": message } })),
                _ => {
                    let command = payload.get("command").cloned().unwrap_or(Value::Null);
                    let input = payload.get("input").cloned();
                    match invoke_in_window(&window, &shell, command, input).await {
                        Ok(result) => json!({ "ok": true, "result": result }),
                        Err(message) => json!({ "ok": false, "error": { "message": message } }),
                    }
                }
            };
            let mut response = response;
            response["channel"] = Value::String(CHANNEL.to_string());
            response["id"] = Value::String(id);
            let text = windows::core::HSTRING::from(response.to_string());
            let _ = window.with_webview(move |_platform| {
                let _ = core.with(|core| core.PostWebMessageAsJson(PCWSTR(text.as_ptr())));
            });
            let _ = payload;
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_exact_main_document_is_trusted() {
        assert!(trusted_source(MAIN_DOCUMENT));
        assert!(trusted_source("http://mylike.localhost/ui/index.html"));
        assert!(!trusted_source(
            "http://mylike.localhost/ui/folio/index.html"
        ));
        assert!(!trusted_source(&format!(
            "{}/index.html",
            crate::shell::FOLIO_ORIGIN
        )));
        assert!(!trusted_source("http://mylike.localhost/ui/index.html?x=1"));
        assert!(!trusted_source(
            "http://mylike.localhost:8080/ui/index.html"
        ));
        assert!(!trusted_source("https://mylike.localhost/ui/index.html"));
    }
}
