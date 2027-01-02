//! Windows primitives the shell needs and Tauri does not provide: the single
//! instance lock, ShellExecute, the clipboard, a folder picker and a message
//! box. Everything here is plain Win32 through the `windows` crate, so no new
//! plugin dependency is pulled in for S5b-1.

#![allow(unsafe_op_in_unsafe_fn)]

use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, GlobalFree, ERROR_ALREADY_EXISTS, HANDLE, HINSTANCE, HWND,
    WAIT_OBJECT_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Ole::CF_UNICODETEXT;
use windows::Win32::System::Threading::{
    CreateEventW, CreateMutexW, OpenEventW, SetEvent, WaitForSingleObject, EVENT_MODIFY_STATE,
    INFINITE,
};
use windows::Win32::UI::Controls::{
    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOGCONFIG_1,
    TASKDIALOG_BUTTON, TASKDIALOG_COMMON_BUTTON_FLAGS, TDF_ALLOW_DIALOG_CANCELLATION,
    TDF_SIZE_TO_CONTENT, TD_INFORMATION_ICON,
};
use windows::Win32::UI::Shell::{
    FileOpenDialog, IFileOpenDialog, ShellExecuteW, FOS_ALLOWMULTISELECT, FOS_FORCEFILESYSTEM,
    FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
};
use windows::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDCANCEL, IDOK, MB_DEFBUTTON1, MB_ICONERROR, MB_ICONQUESTION, MB_OK, MB_OKCANCEL,
    MB_SETFOREGROUND, SW_SHOWNORMAL,
};

use crate::shell::{Shell, MAIN_WINDOW};

const MUTEX_NAME: &str = "Local\\MyLike.Desktop.SingleInstance";
const EVENT_NAME: &str = "Local\\MyLike.Desktop.SecondInstance";

/// Named mutex handle of the first instance; never closed (process lifetime).
static INSTANCE_MUTEX: AtomicIsize = AtomicIsize::new(0);

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn read_pwstr(pointer: *const u16) -> String {
    let mut length = 0usize;
    while *pointer.add(length) != 0 {
        length += 1;
    }
    String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length))
}

/// Raw handles are only used by the listener thread below.
struct SendHandle(HANDLE);
// SAFETY: the event handle is only used through the documented Win32 API.
unsafe impl Send for SendHandle {}

/// Hard constraint 7: two processes must never open the same WebView2 data
/// directory. Returns `false` when another instance already owns the lock; in
/// that case the running instance is asked to show its window and this process
/// must exit immediately.
pub fn acquire_or_signal() -> bool {
    let name = wide(MUTEX_NAME);
    unsafe {
        match CreateMutexW(None, true, PCWSTR(name.as_ptr())) {
            Ok(handle) => {
                if GetLastError() == ERROR_ALREADY_EXISTS {
                    let event_name = wide(EVENT_NAME);
                    if let Ok(event) =
                        OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(event_name.as_ptr()))
                    {
                        let _ = SetEvent(event);
                        let _ = CloseHandle(event);
                    }
                    let _ = CloseHandle(handle);
                    return false;
                }
                INSTANCE_MUTEX.store(handle.0 as isize, Ordering::SeqCst);
                true
            }
            Err(_) => {
                // Failing open could let two processes corrupt the same
                // WebView2 profile. Exit instead, as the Electron lock did.
                eprintln!("[MyLike] single instance lock unavailable; refusing to start.");
                if std::env::var("MYLIKE_HEADLESS").as_deref() != Ok("1") {
                    MessageBoxW(
                        None,
                        PCWSTR(
                            wide(
                                "无法建立单实例锁，MyLike 已退出。请关闭其他实例或重启电脑后重试。",
                            )
                            .as_ptr(),
                        ),
                        PCWSTR(wide("MyLike 无法启动").as_ptr()),
                        MB_OK | MB_ICONERROR | MB_SETFOREGROUND,
                    );
                }
                false
            }
        }
    }
}

/// Wakes the window when a second launch signals the event.
pub fn start_listener(handle: AppHandle) {
    let name = wide(EVENT_NAME);
    let event = unsafe { CreateEventW(None, false, false, PCWSTR(name.as_ptr())) };
    let Ok(event) = event else {
        return;
    };
    let event = SendHandle(event);
    std::thread::spawn(move || {
        let event = event;
        loop {
            let waited = unsafe { WaitForSingleObject(event.0, INFINITE) };
            if waited != WAIT_OBJECT_0 {
                break;
            }
            restore_main_window(&handle);
        }
    });
}

/// `second-instance`: a relaunch during a background writeback restores the
/// window instead of leaving an invisible process behind.
fn restore_main_window(handle: &AppHandle) {
    let Some(window) = handle.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    if let Some(shell) = handle.try_state::<Arc<Shell>>() {
        shell.background_restored.store(true, Ordering::SeqCst);
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// `shell.openPath` / `shell.openExternal`.
pub fn open_shell_target(target: &str) -> Result<(), String> {
    let operation = wide("open");
    let file = wide(target);
    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(operation.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err(format!("ShellExecuteW failed with {}", result.0 as isize));
    }
    Ok(())
}

/// `shell.showItemInFolder`: opens the containing folder in Explorer with the
/// item selected. Never executes the file itself.
///
/// `SHOpenFolderAndSelectItems` needs the `Win32_UI_Shell_Common` feature,
/// which this crate does not enable, so this uses the documented Explorer
/// `/select,` switch: spawned detached and window-less, never awaited, so the
/// call returns immediately. Missing paths fail before any process starts.
pub fn reveal_in_folder(path: &str) -> Result<(), String> {
    reveal_in_folder_with(path, spawn_explorer_select)
}

/// Builds the single raw argument Explorer expects. The path must be quoted
/// because it may contain spaces (`/select,"C:\dir with spaces\file.zip"`);
/// Rust's normal argument quoting would wrap the whole switch, which Explorer
/// does not accept.
pub(crate) fn explorer_select_argument(path: &str) -> String {
    format!("/select,\"{}\"", path.trim())
}

fn reveal_in_folder_with(
    path: &str,
    spawn: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || !std::path::Path::new(trimmed).exists() {
        return Err(format!("path does not exist: {trimmed}"));
    }
    spawn(&explorer_select_argument(trimmed))
}

fn spawn_explorer_select(argument: &str) -> Result<(), String> {
    let mut command = std::process::Command::new("explorer.exe");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // raw_arg keeps `/select,"<path>"` verbatim (see above).
        command.raw_arg(argument);
        // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
        command.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0800_0000);
    }
    #[cfg(not(windows))]
    command.arg(argument);
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Dropping `Child` does not wait for or kill the process: Explorer keeps
    // running detached and the caller returns at once.
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("failed to launch explorer.exe: {error}"))
}

/// `clipboard.writeText`.
pub fn set_clipboard_text(text: &str) -> Result<(), String> {
    let mut utf16: Vec<u16> = text.encode_utf16().collect();
    utf16.push(0);
    let bytes = utf16.len() * std::mem::size_of::<u16>();
    unsafe {
        let mut opened = false;
        for attempt in 0..5 {
            if OpenClipboard(None).is_ok() {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20 * (attempt + 1)));
        }
        if !opened {
            return Err("clipboard is busy".to_string());
        }
        let result = (|| -> Result<(), String> {
            EmptyClipboard().map_err(|error| error.to_string())?;
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes).map_err(|error| error.to_string())?;
            let pointer = GlobalLock(memory);
            if pointer.is_null() {
                let _ = GlobalFree(Some(memory));
                return Err("GlobalLock failed".to_string());
            }
            std::ptr::copy_nonoverlapping(utf16.as_ptr() as *const u8, pointer as *mut u8, bytes);
            let _ = GlobalUnlock(memory);
            SetClipboardData(CF_UNICODETEXT.0 as u32, Some(HANDLE(memory.0)))
                .map_err(|error| error.to_string())?;
            Ok(())
        })();
        let _ = CloseClipboard();
        result
    }
}

/// `dialog.showOpenDialog({ properties: ['openDirectory'] })`.
pub fn pick_folder(title: &str) -> Result<Option<String>, String> {
    pick_folders(title, false).map(|items| items.and_then(|items| items.into_iter().next()))
}

pub fn pick_folders(title: &str, multiple: bool) -> Result<Option<Vec<String>>, String> {
    use windows::Win32::UI::Shell::IShellItemArray;
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> Result<Option<Vec<String>>, String> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_ALL)
                .map_err(|error| error.to_string())?;
            let mut options = FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
            if multiple {
                options |= FOS_ALLOWMULTISELECT;
            }
            dialog
                .SetOptions(options)
                .map_err(|error| error.to_string())?;
            let caption = wide(title);
            dialog
                .SetTitle(PCWSTR(caption.as_ptr()))
                .map_err(|error| error.to_string())?;
            match dialog.Show(None::<HWND>) {
                Ok(()) => {}
                Err(error) => {
                    // 0x800704C7 = ERROR_CANCELLED: the user closed the dialog.
                    if error.code().0 as u32 == 0x8007_04C7 {
                        return Ok(None);
                    }
                    return Err(error.to_string());
                }
            }
            if !multiple {
                let item = dialog.GetResult().map_err(|error| error.to_string())?;
                let name = item
                    .GetDisplayName(SIGDN_FILESYSPATH)
                    .map_err(|error| error.to_string())?;
                let value = read_pwstr(name.0);
                CoTaskMemFree(Some(name.0 as *const std::ffi::c_void));
                return Ok(Some(vec![value]));
            }
            let items: IShellItemArray = dialog.GetResults().map_err(|error| error.to_string())?;
            let count = items.GetCount().map_err(|error| error.to_string())?;
            let mut values = Vec::new();
            for index in 0..count {
                let item = items.GetItemAt(index).map_err(|error| error.to_string())?;
                let name = item
                    .GetDisplayName(SIGDN_FILESYSPATH)
                    .map_err(|error| error.to_string())?;
                values.push(read_pwstr(name.0));
                CoTaskMemFree(Some(name.0 as *const std::ffi::c_void));
            }
            Ok(Some(values))
        })();
        if initialized {
            CoUninitialize();
        }
        result
    }
}

/// Two-button prompt used by the writeback close dialog. `Some(true)` = the
/// first button (keep running in the background), `Some(false)` = the second.
/// Prefer [`task_dialog_continue_or_quit`], which mirrors the Electron dialog
/// labels and ESC behaviour; this is the fallback when TaskDialog is absent.
pub fn message_box_ok_cancel(caption: &str, text: &str) -> Option<bool> {
    let caption = wide(caption);
    let text = wide(text);
    let result = unsafe {
        MessageBoxW(
            None,
            PCWSTR(text.as_ptr()),
            PCWSTR(caption.as_ptr()),
            MB_OKCANCEL | MB_ICONQUESTION | MB_DEFBUTTON1 | MB_SETFOREGROUND,
        )
    };
    match result {
        IDOK => Some(true),
        IDCANCEL => Some(false),
        _ => None,
    }
}

/// Electron `dialog.showMessageBox({ buttons: ['后台继续进行', '关闭本次同步'],
/// defaultId: 0, cancelId: 0, noLink: true })`. Custom button labels and the
/// ESC / close semantics (returns the default, i.e. keep running in the
/// background) come from `TaskDialogIndirect`. `None` means TaskDialog could
/// not be shown, so the caller falls back to [`message_box_ok_cancel`].
pub fn task_dialog_continue_or_quit(
    caption: &str,
    instruction: &str,
    content: &str,
) -> Option<bool> {
    const CONTINUE_ID: i32 = 100;
    const QUIT_ID: i32 = 101;
    let caption = wide(caption);
    let instruction = wide(instruction);
    let content = wide(content);
    let continue_label = wide("后台继续进行");
    let quit_label = wide("关闭本次同步");
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: CONTINUE_ID,
            pszButtonText: PCWSTR(continue_label.as_ptr()),
        },
        TASKDIALOG_BUTTON {
            nButtonID: QUIT_ID,
            pszButtonText: PCWSTR(quit_label.as_ptr()),
        },
    ];
    let config = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: HWND::default(),
        hInstance: HINSTANCE::default(),
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT,
        dwCommonButtons: TASKDIALOG_COMMON_BUTTON_FLAGS(0),
        pszWindowTitle: PCWSTR(caption.as_ptr()),
        Anonymous1: TASKDIALOGCONFIG_0 {
            pszMainIcon: TD_INFORMATION_ICON,
        },
        pszMainInstruction: PCWSTR(instruction.as_ptr()),
        pszContent: PCWSTR(content.as_ptr()),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: CONTINUE_ID,
        cRadioButtons: 0,
        pRadioButtons: std::ptr::null(),
        nDefaultRadioButton: 0,
        pszVerificationText: PCWSTR::null(),
        pszExpandedInformation: PCWSTR::null(),
        pszExpandedControlText: PCWSTR::null(),
        pszCollapsedControlText: PCWSTR::null(),
        Anonymous2: TASKDIALOGCONFIG_1 {
            pszFooterIcon: PCWSTR::null(),
        },
        pszFooter: PCWSTR::null(),
        pfCallback: None,
        lpCallbackData: 0,
        cxWidth: 0,
    };
    let mut button = 0i32;
    let shown = unsafe { TaskDialogIndirect(&config, Some(&mut button), None, None) };
    if shown.is_err() {
        return None;
    }
    match button {
        CONTINUE_ID => Some(true),
        QUIT_ID => Some(false),
        // ESC / window close: Electron cancelId 0, same as the default button.
        value if value == IDCANCEL.0 || value == IDOK.0 => Some(true),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn explorer_select_argument_keeps_the_path_verbatim_in_quotes() {
        assert_eq!(
            explorer_select_argument(r"C:\Users\me\Downloads\MyLike-2.4.0-win-x64.zip"),
            r#"/select,"C:\Users\me\Downloads\MyLike-2.4.0-win-x64.zip""#
        );
        assert_eq!(
            explorer_select_argument(r"  C:\dir with spaces\a.zip  "),
            r#"/select,"C:\dir with spaces\a.zip""#
        );
    }

    #[test]
    fn reveal_in_folder_rejects_missing_paths_without_spawning() {
        let missing = std::env::temp_dir().join(format!(
            "mylike-t7-missing-{}-{}.zip",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        let called = AtomicBool::new(false);
        let result = reveal_in_folder_with(&missing.to_string_lossy(), |_| {
            called.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert!(result.is_err());
        assert!(!called.load(Ordering::SeqCst));
        // The real entry point also fails fast without launching Explorer.
        assert!(reveal_in_folder(&missing.to_string_lossy()).is_err());
        assert!(reveal_in_folder("   ").is_err());
    }

    #[test]
    fn reveal_in_folder_selects_an_existing_file_through_the_injected_spawner() {
        let file = std::env::temp_dir().join(format!(
            "mylike-t7-existing-{}-{}.zip",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::write(&file, b"zip").unwrap();
        let path = file.to_string_lossy().to_string();
        let mut seen = String::new();
        let result = reveal_in_folder_with(&path, |argument| {
            seen = argument.to_string();
            Ok(())
        });
        let _ = std::fs::remove_file(&file);
        assert!(result.is_ok());
        assert_eq!(seen, format!("/select,\"{path}\""));
    }
}
