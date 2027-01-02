//! WebView2 renderer-process crash monitoring (Electron `render-process-gone`).
use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
use webview2_com::ProcessFailedEventHandler;
use windows::core::Interface;

pub fn watch(window: &WebviewWindow) {
    let label = window.label().to_string();
    let _ = window.with_webview(move |platform| {
        let outcome = (|| -> windows::core::Result<()> {
            let controller = platform.controller();
            let core = unsafe { controller.CoreWebView2() }?;
            let core: ICoreWebView2_8 = core.cast()?;
            let label_for_log = label.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(
                move |_sender, _args| {
                    crate::ports::append_log(
                        &crate::shell::resolve_user_data().join("logs/app.log"),
                        &format!("[webview] process failed: {label_for_log}"),
                    );
                    if std::env::var("MYLIKE_HEADLESS").as_deref() != Ok("1") {
                        crate::win32::message_box_ok_cancel(
                            "MyLike 页面进程已退出",
                            "页面进程意外退出，当前操作可能未完成。请重新打开 MyLike；本地数据不会因此重置。",
                        );
                    }
                    Ok(())
                },
            ));
            let mut token = 0i64;
            unsafe { core.add_ProcessFailed(&handler, &mut token)? };
            // The controller retains the handler for its lifetime; `token`
            // identifies this registration and is not a handle we must close.
            let _ = token;
            Ok(())
        })();
        if let Err(error) = outcome {
            eprintln!("[MyLike] renderer monitor unavailable: {error}");
        }
    });
}
