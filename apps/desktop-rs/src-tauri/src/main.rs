//! MyLike desktop shell: Tauri 2 + WebView2 in place of the Electron main
//! process (`src/main/index.ts`). All business logic lives in `mylike-app`;
//! this crate only owns the window, the protocol, the bridge and the ports.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod commands;
mod ipc;
mod monitor;
mod native;
mod pdf;
mod ports;
mod protocol;
mod shell;
mod win32;
mod window;

fn main() {
    // electron-builder's portable build exports these; the Rust portable copy
    // is a single renamed executable, so derive them from the file name.
    if let Ok(exe) = std::env::current_exe() {
        let name = exe
            .file_name()
            .map(|value| value.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if name.ends_with("-portable.exe") && std::env::var_os("PORTABLE_EXECUTABLE_DIR").is_none()
        {
            if let Some(directory) = exe.parent() {
                std::env::set_var("PORTABLE_EXECUTABLE_DIR", directory);
                std::env::set_var("PORTABLE_EXECUTABLE_FILE", &exe);
            }
        }
    }
    // Hard constraint 7: a second process must never open the same WebView2
    // data directory. A relaunch only asks the running instance to show its
    // window.
    if !win32::acquire_or_signal() {
        return;
    }
    let headless = std::env::var("MYLIKE_HEADLESS")
        .map(|value| value == "1")
        .unwrap_or(false);
    let outcome = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("mylike", protocol::handle)
        .setup(|app| shell::setup(app))
        .run(tauri::generate_context!());
    if let Err(error) = outcome {
        eprintln!("[MyLike] Startup failed; user data was not reset. {error}");
        if !headless {
            win32::message_box_ok_cancel(
                "MyLike 未能启动",
                "无法加载应用资源或数据库。原数据未重置，请检查文件权限、磁盘与版本。",
            );
        }
        std::process::exit(1);
    }
}
