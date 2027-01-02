#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::http::{header, Method, Response, StatusCode};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

const DOUYIN_LIKES_URL: &str = "https://www.douyin.com/user/self?showTab=like";

const RANGE_PROBE_BYTES: u64 = 65_536;
const RANGE_PROBE_NAME: &str = "probe-range.bin";
/// 正常桌面会话里 WebView2 用默认沙箱即可（2026-12-30 实测：去掉全部参数后主窗口、抖音窗口、
/// 喜欢列表接口都正常）。只有受限会话（自动化 agent 的受控子进程等）里默认沙箱会让
/// `msedgewebview2.exe` 在 `msedge.dll` 中以 0xc0000005 崩溃并在建窗阶段卡死；此时设置
/// `MYLIKE_SPIKE_NO_SANDBOX=1` 追加 --no-sandbox --disable-gpu 作为兜底。
const SANDBOX_FALLBACK_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --no-sandbox --disable-gpu";

fn spike_browser_args() -> Option<&'static str> {
    match std::env::var("MYLIKE_SPIKE_NO_SANDBOX") {
        Ok(v) if v == "1" => Some(SANDBOX_FALLBACK_ARGS),
        _ => None,
    }
}

#[derive(Default)]
struct ProbeState {
    sqlite: Mutex<Option<Value>>,
    douyin: Mutex<Option<Value>>,
}

fn app_data_root() -> PathBuf {
    if let Ok(v) = std::env::var("APPDATA") {
        if !v.is_empty() {
            return PathBuf::from(v).join("mylike-rs-spike");
        }
    }
    std::env::temp_dir().join("mylike-rs-spike")
}

fn existing_mylike_db() -> PathBuf {
    if let Ok(v) = std::env::var("APPDATA") {
        if !v.is_empty() {
            return PathBuf::from(v)
                .join("MyLikeElectron")
                .join("mylike.sqlite");
        }
    }
    PathBuf::from("mylike.sqlite")
}

fn range_probe_file() -> PathBuf {
    app_data_root().join(RANGE_PROBE_NAME)
}

fn ensure_range_probe_file() {
    let path = range_probe_file();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let data: Vec<u8> = (0..RANGE_PROBE_BYTES).map(|i| (i % 251) as u8).collect();
    let _ = fs::write(&path, data);
}

/// 把用户的真实数据库复制到临时目录再读取，绝不触碰原库（WAL 文件一并复制）。
fn probe_sqlite_impl() -> Value {
    let source = existing_mylike_db();
    if !source.exists() {
        return json!({ "ok": false, "error": format!("未找到 {}", source.display()) });
    }
    let copy_dir = app_data_root().join("db-probe-copy");
    let _ = fs::remove_dir_all(&copy_dir);
    if let Err(e) = fs::create_dir_all(&copy_dir) {
        return json!({ "ok": false, "error": e.to_string() });
    }
    let copy = copy_dir.join("mylike.sqlite");
    if let Err(e) = fs::copy(&source, &copy) {
        return json!({ "ok": false, "error": e.to_string() });
    }
    for suffix in ["-wal", "-shm"] {
        let from = PathBuf::from(format!("{}{}", source.display(), suffix));
        if from.exists() {
            let to = PathBuf::from(format!("{}{}", copy.display(), suffix));
            let _ = fs::copy(from, to);
        }
    }
    let size = fs::metadata(&source).map(|m| m.len()).unwrap_or(0);
    let opened: Result<Value, Box<dyn std::error::Error>> = (|| {
        let conn = Connection::open_with_flags(
            &copy,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let version: String = conn.query_row("select sqlite_version()", [], |r| r.get(0))?;
        let mut stmt = conn.prepare(
            "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
        )?;
        let tables: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut counts = Vec::new();
        for table in &tables {
            let escaped = table.replace('"', "\"\"");
            let rows: i64 = conn
                .query_row(&format!("select count(*) from \"{escaped}\""), [], |r| {
                    r.get(0)
                })
                .unwrap_or(-1);
            counts.push(json!({ "table": table, "rows": rows }));
        }
        let works = counts
            .iter()
            .find(|c| c["table"] == "works")
            .map(|c| c["rows"].clone())
            .unwrap_or(Value::Null);
        let accounts = counts
            .iter()
            .find(|c| c["table"] == "accounts")
            .map(|c| c["rows"].clone())
            .unwrap_or(Value::Null);
        Ok(json!({
            "ok": true,
            "sourcePath": source.display().to_string(),
            "sourceSizeBytes": size,
            "sqliteVersion": version,
            "tableCount": tables.len(),
            "works": works,
            "accounts": accounts,
            "tables": counts
        }))
    })();
    let _ = fs::remove_dir_all(&copy_dir);
    match opened {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

fn parse_range(value: &str, total: u64) -> Option<(u64, u64)> {
    let spec = value.trim().strip_prefix("bytes=")?;
    let (start, end) = spec.split_once('-')?;
    let (start, end) = match (start.trim(), end.trim()) {
        ("", "") => return None,
        ("", suffix) => {
            let n: u64 = suffix.parse().ok()?;
            (total.saturating_sub(n), total - 1)
        }
        (s, "") => (s.parse().ok()?, total - 1),
        (s, e) => (s.parse().ok()?, e.parse::<u64>().ok()?.min(total - 1)),
    };
    if start > end || start >= total {
        return None;
    }
    Some((start, end))
}

/// 模拟 mylike:// 的本地媒体流：支持 Range（视频拖拽进度的关键）。
fn serve_range_probe(request: &tauri::http::Request<Vec<u8>>) -> Response<Vec<u8>> {
    let cors = [
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS"),
        ("Access-Control-Allow-Headers", "range"),
        (
            "Access-Control-Expose-Headers",
            "Content-Range, Content-Length, Accept-Ranges",
        ),
    ];
    if request.method() == Method::OPTIONS {
        let mut builder = Response::builder().status(StatusCode::NO_CONTENT);
        for (k, v) in cors {
            builder = builder.header(k, v);
        }
        return builder.body(Vec::new()).unwrap();
    }
    let path = range_probe_file();
    let Ok(meta) = fs::metadata(&path) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap();
    };
    let total = meta.len();
    let mut builder = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, "application/octet-stream");
    for (k, v) in cors {
        builder = builder.header(k, v);
    }
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let mut file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => {
            return Response::builder()
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Vec::new())
                .unwrap()
        }
    };
    if let Some(range) = range_header {
        let Some((start, end)) = parse_range(&range, total) else {
            return builder
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .body(Vec::new())
                .unwrap();
        };
        let len = end - start + 1;
        let mut buf = vec![0u8; len as usize];
        if file.seek(SeekFrom::Start(start)).is_err() || file.read_exact(&mut buf).is_err() {
            return builder
                .status(StatusCode::INTERNAL_SERVER_ERROR)
                .body(Vec::new())
                .unwrap();
        }
        return builder
            .status(StatusCode::PARTIAL_CONTENT)
            .header(
                header::CONTENT_RANGE,
                format!("bytes {start}-{end}/{total}"),
            )
            .header(header::CONTENT_LENGTH, len)
            .body(buf)
            .unwrap();
    }
    let mut buf = Vec::with_capacity(total as usize);
    let _ = file.read_to_end(&mut buf);
    builder
        .status(StatusCode::OK)
        .header(header::CONTENT_LENGTH, total)
        .body(buf)
        .unwrap()
}

#[tauri::command]
fn spike_log(message: String) {
    eprintln!("[spike][page] {message}");
}

#[tauri::command]
fn probe_sqlite(state: State<'_, ProbeState>) -> Value {
    let result = probe_sqlite_impl();
    println!(
        "[spike] sqlite probe ok={}",
        result["ok"].as_bool().unwrap_or(false)
    );
    *state.sqlite.lock().unwrap() = Some(result.clone());
    result
}

#[tauri::command]
fn probe_flags() -> Value {
    json!({
        "auto": std::env::var("MYLIKE_SPIKE_AUTO").map(|v| v == "1").unwrap_or(false),
        "hangUrl": std::env::var("MYLIKE_SPIKE_HANG_URL").ok().filter(|v| !v.is_empty()),
        "write": std::env::var("MYLIKE_SPIKE_WRITE").map(|v| v == "1").unwrap_or(false),
        "reportPath": report_path().display().to_string(),
        "profileDir": douyin_profile_dir().display().to_string(),
        "account2ProfileDir": profile_dir_for(ACCOUNT2_LABEL).display().to_string(),
        "dbPath": existing_mylike_db().display().to_string()
    })
}

fn profile_dir_for(label: &str) -> PathBuf {
    app_data_root().join("profiles").join(label)
}

fn douyin_profile_dir() -> PathBuf {
    profile_dir_for("douyin-probe")
}

fn report_path() -> PathBuf {
    if let Ok(p) = std::env::var("MYLIKE_SPIKE_REPORT") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    app_data_root().join("spike-report.json")
}

#[tauri::command]
fn save_report(report: Value) -> Result<String, String> {
    let path = report_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    fs::write(&path, text).map_err(|e| e.to_string())?;
    println!("[spike] report saved to {}", path.display());
    Ok(path.display().to_string())
}

/// 在独立 WebView2 数据目录里打开抖音，等页面加载完成后用 executeScript 取回页面信息。
/// 注意：必须是 async command——同步 command 在 UI 线程创建窗口会卡住 Tauri 的消息泵。
#[tauri::command]
async fn probe_douyin(app: AppHandle, state: State<'_, ProbeState>) -> Result<Value, String> {
    if let Some(existing) = app.get_webview_window("douyin-probe") {
        let _ = existing.close();
    }
    *state.douyin.lock().unwrap() = Some(json!({ "running": true }));
    let profile = douyin_profile_dir();
    fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let url: tauri::Url = "https://www.douyin.com/user/self?showTab=like"
        .parse()
        .map_err(|e| format!("{e}"))?;
    eprintln!("[spike] douyin window build start");
    let mut builder = WebviewWindowBuilder::new(&app, "douyin-probe", WebviewUrl::External(url))
        .title("抖音页面注入探针")
        .inner_size(1280.0, 860.0)
        .data_directory(profile);
    if let Some(args) = spike_browser_args() {
        builder = builder.additional_browser_args(args);
    }
    builder
        .on_page_load(move |window, payload| {
            let phase = if payload.event() == PageLoadEvent::Finished {
                "finished"
            } else {
                "started"
            };
            eprintln!("[spike] douyin page {phase} url={}", payload.url());
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let script = r#"(() => {
                try {
                    return {
                        running: false,
                        ok: true,
                        href: location.href,
                        title: document.title,
                        userAgent: navigator.userAgent,
                        cookieLength: document.cookie.length,
                        bodyTextLength: document.body ? (document.body.innerText || '').length : -1,
                        readyState: document.readyState
                    };
                } catch (e) {
                    return { running: false, ok: false, error: String(e) };
                }
            })()"#;
            let handle = window.app_handle().clone();
            let _ = window.eval_with_callback(script, move |raw| {
                println!("[spike] douyin eval raw: {raw}");
                let parsed: Value =
                    serde_json::from_str(&raw).unwrap_or_else(|_| json!({ "raw": raw }));
                let parsed = match parsed {
                    Value::String(inner) => {
                        serde_json::from_str(&inner).unwrap_or(Value::String(inner))
                    }
                    other => other,
                };
                let mut value = parsed;
                if value.get("running").is_none() {
                    if let Some(obj) = value.as_object_mut() {
                        obj.insert("running".into(), Value::Bool(false));
                    }
                }
                if let Some(st) = handle.try_state::<ProbeState>() {
                    *st.douyin.lock().unwrap() = Some(value);
                }
            });
        })
        .build()
        .map_err(|e| e.to_string())?;
    eprintln!("[spike] douyin window built");
    Ok(json!({ "running": true }))
}

#[tauri::command]
fn probe_douyin_result(state: State<'_, ProbeState>) -> Value {
    state
        .douyin
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| json!({ "running": false, "ok": false, "error": "尚未运行" }))
}

/// eval_with_callback 是回调式 API，这里用 oneshot 包成 async，方便在异步命令里顺序编排。
/// 注意：WebView2 的 ExecuteScriptWithResult 不会 await Promise，脚本必须同步返回（异步结果另行轮询）。
async fn eval_js(window: &tauri::WebviewWindow, script: &str) -> Result<Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Mutex::new(Some(tx));
    window
        .eval_with_callback(script, move |raw| {
            if let Some(tx) = tx.lock().unwrap().take() {
                let _ = tx.send(raw);
            }
        })
        .map_err(|e| e.to_string())?;
    let raw = tokio::time::timeout(Duration::from_secs(15), rx)
        .await
        .map_err(|_| "eval_with_callback timeout".to_string())?
        .map_err(|_| "eval_with_callback cancelled".to_string())?;
    if raw.trim().is_empty() {
        return Ok(Value::Null);
    }
    let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| Value::String(raw.clone()));
    if let Value::String(inner) = &parsed {
        if let Ok(nested) = serde_json::from_str::<Value>(inner) {
            return Ok(nested);
        }
    }
    Ok(parsed)
}

/// 复用或创建带独立 profile 的抖音窗口（与 probe_douyin 同一个窗口）。
async fn ensure_douyin_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    ensure_douyin_window_labeled(app, "douyin-probe", "抖音页面注入探针").await
}

/// 多账号用：每个 label 对应独立的 WebView2 data_directory（%APPDATA%\mylike-rs-spike\profiles\<label>），
/// Cookie 完全隔离；注意同一 label 只能有一个窗口/进程使用。
async fn ensure_douyin_window_labeled(
    app: &AppHandle,
    label: &str,
    title: &str,
) -> Result<tauri::WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window(label) {
        return Ok(existing);
    }
    let profile = profile_dir_for(label);
    fs::create_dir_all(&profile).map_err(|e| e.to_string())?;
    let url: tauri::Url = DOUYIN_LIKES_URL.parse().map_err(|e| format!("{e}"))?;
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title(title)
        .inner_size(1280.0, 860.0)
        .data_directory(profile);
    if let Some(args) = spike_browser_args() {
        builder = builder.additional_browser_args(args);
    }
    builder.build().map_err(|e| e.to_string())
}

/// 等抖音页面 DOM 就绪（body 存在且 readyState 至少 interactive），最多等 tries 秒。
async fn wait_page_ready(window: &tauri::WebviewWindow, tries: usize) -> Value {
    let mut page = Value::Null;
    for _ in 0..tries {
        page = eval_js(window, PAGE_STATE_SCRIPT)
            .await
            .unwrap_or(Value::Null);
        if page["ready"] == Value::Bool(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    }
    page
}

/// 触发页面里当前在途请求的放弃钩子（与 collection/write 探针脚本里的 window.__mylikeProbeAbort 对应）。
async fn fire_page_abort(window: &tauri::WebviewWindow) -> Value {
    eval_js(
        window,
        "(() => { if (typeof window.__mylikeProbeAbort === 'function') { window.__mylikeProbeAbort(); return 'aborted'; } return 'none'; })()",
    )
    .await
    .unwrap_or(Value::Null)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 把 page-request.ts 里 likes 分支的页面内请求原样搬过来：
/// 同步返回 "started"，异步结果写到 window.__mylikeProbe，再由 Rust 轮询取回。
/// 探针 6：只读验证收藏/收藏夹/收藏夹内容/收藏合集/作品详情/评论，外加喜欢列表连续 3 页（风控观察）。
const COLLECTION_PROBE_SCRIPT: &str = include_str!("collection_probe.js");

#[tauri::command]
async fn probe_collection(app: AppHandle) -> Result<Value, String> {
    eprintln!("[spike] collection probe start");
    let window = ensure_douyin_window(&app).await?;
    let mut page = Value::Null;
    for _ in 0..45 {
        page = eval_js(&window, PAGE_STATE_SCRIPT)
            .await
            .unwrap_or(Value::Null);
        if page["ready"] == Value::Bool(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    }
    if page["ready"] != Value::Bool(true) {
        return Ok(json!({ "ok": false, "stage": "page-not-ready", "page": page }));
    }
    eprintln!("[spike] collection probe page ready: {}", page["title"]);
    let started = eval_js(&window, COLLECTION_PROBE_SCRIPT)
        .await
        .unwrap_or(Value::Null);
    eprintln!("[spike] collection probe script started: {started}");
    let mut result = Value::Null;
    let mut rust_aborts: u32 = 0;
    let mut aborted_starts: Vec<i64> = Vec::new();
    // 11 个步骤约 13 个请求，每个 10s 超时 + 600ms 间隔；给足 210s。
    for _ in 0..420 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        result = eval_js(&window, "(() => window.__mylikeProbe || null)()")
            .await
            .unwrap_or(Value::Null);
        if !result.is_null() && result["running"] == Value::Bool(false) {
            break;
        }
        // 兜底：页面内的 setTimeout/AbortController 可能失效或延迟（实测 commentReplies 偶发
        // 81.6s 才抛 AbortError）。这里按墙钟检查当前在途请求，超过 15s 就由 Rust 主动调用
        // 页面里的 __mylikeProbeAbort，让脚本立刻放弃本次请求并重试/进入下一条。
        if let Some(started_at) = result["inFlight"]["startedAt"].as_i64() {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let elapsed = now - started_at;
            if elapsed > 15_000 && !aborted_starts.contains(&started_at) {
                aborted_starts.push(started_at);
                let outcome = eval_js(
                    &window,
                    "(() => { if (typeof window.__mylikeProbeAbort === 'function') { window.__mylikeProbeAbort(); return 'aborted'; } return 'none'; })()",
                )
                .await
                .unwrap_or(Value::Null);
                rust_aborts += 1;
                eprintln!(
                    "[spike] rust-side abort fired: path={} elapsed={elapsed}ms outcome={outcome}",
                    result["inFlight"]["path"]
                );
            }
        }
    }
    let finished = !result.is_null() && result["running"] == Value::Bool(false);
    let steps = result["steps"].as_array().cloned().unwrap_or_default();
    let passed = steps
        .iter()
        .filter(|s| s["ok"] == Value::Bool(true))
        .count();
    let skipped = steps.iter().filter(|s| s["note"].is_string()).count();
    let failed: Vec<Value> = steps
        .iter()
        .filter(|s| s["ok"] != Value::Bool(true) && !s["note"].is_string())
        .cloned()
        .collect();
    let login_ok = result["self"]["statusCode"].as_i64() == Some(0);
    let risk_after = result["riskAfter"]["captcha"].as_bool().unwrap_or(false);
    let ok = finished && login_ok && failed.is_empty() && !steps.is_empty() && !risk_after;
    let pages = result["likesPages"]["pages"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    eprintln!(
        "[spike] collection probe done: ok={ok} finished={finished} login_ok={login_ok} passed={passed}/{} skipped={skipped} failed={} risk={risk_after} pages={}",
        steps.len(),
        failed.len(),
        pages.len()
    );
    eprintln!("[spike] collection probe result={result}");
    Ok(json!({
        "ok": ok,
        "finished": finished,
        "timedOut": !finished,
        "loggedIn": login_ok,
        "passed": passed,
        "total": steps.len(),
        "skipped": skipped,
        "failed": failed,
        "riskAfter": risk_after,
        "rustAborts": rust_aborts,
        "page": page,
        "result": result
    }))
}

/// 把 page-request.ts 里 likes 分支的页面内请求原样搬过来：
/// 同步返回 "started"，异步结果写到 window.__mylikeProbe，再由 Rust 轮询取回。
const LIKES_PROBE_SCRIPT: &str = include_str!("likes_probe.js");

const PAGE_STATE_SCRIPT: &str = r#"(() => ({
  ready: !!document.body && ['interactive', 'complete'].includes(document.readyState),
  readyState: document.readyState,
  href: location.href,
  title: document.title,
  bodyTextLength: document.body ? (document.body.innerText || '').length : -1,
  cookieLength: document.cookie.length,
  cookieNames: document.cookie ? document.cookie.split(';').map(s => s.split('=')[0].trim()).filter(Boolean) : [],
  userAgent: navigator.userAgent
}))()"#;

/// 探针 5：在 WebView2 里复刻「在抖音页面上下文发 likes 接口请求」，验证签名/Cookie/接口链路。
#[tauri::command]
async fn probe_likes(app: AppHandle) -> Result<Value, String> {
    eprintln!("[spike] likes probe start");
    let window = ensure_douyin_window(&app).await?;
    let mut page = Value::Null;
    for _ in 0..45 {
        page = eval_js(&window, PAGE_STATE_SCRIPT)
            .await
            .unwrap_or(Value::Null);
        if page["ready"] == Value::Bool(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    }
    if page["ready"] != Value::Bool(true) {
        return Ok(json!({ "ok": false, "stage": "page-not-ready", "page": page }));
    }
    eprintln!("[spike] likes probe page ready: {page}");
    let started = eval_js(&window, LIKES_PROBE_SCRIPT)
        .await
        .unwrap_or(Value::Null);
    eprintln!("[spike] likes probe script started: {started}");
    let mut result = Value::Null;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        result = eval_js(&window, "(() => window.__mylikeProbe || null)()")
            .await
            .unwrap_or(Value::Null);
        if !result.is_null() && result["running"] == Value::Bool(false) {
            break;
        }
    }
    let finished = !result.is_null() && result["running"] == Value::Bool(false);
    let self_result = &result["self"];
    let likes = &result["likes"];
    let self_ok = self_result["ok"] == Value::Bool(true);
    let logged_in = self_result["statusCode"].as_i64() == Some(0);
    let http_ok = likes["ok"] == Value::Bool(true) && likes["status"].as_u64() == Some(200);
    let business_ok = likes["statusCode"].as_i64() == Some(0);
    // 管道通过 = 页面就绪 + 脚本执行 + 至少身份接口在页面上下文拿到了响应（未登录也能拿到 status_code=8）。
    let pipeline_ok = self_ok;
    let perf = eval_js(
        &window,
        "(() => performance.getEntriesByType('resource').filter(e => e.name.includes('/aweme/v1/')).map(e => ({ name: e.name.split('?')[0], status: e.responseStatus || null, duration: Math.round(e.duration), size: e.transferSize, initiator: e.initiatorType })))()",
    )
    .await
    .unwrap_or(Value::Null);
    eprintln!(
        "[spike] likes probe done: pipeline_ok={pipeline_ok} self_ok={self_ok} logged_in={logged_in} http_ok={http_ok} business_ok={business_ok} finished={finished} result={}",
        result
    );
    Ok(json!({
        "ok": pipeline_ok,
        "pipelineOk": pipeline_ok,
        "selfOk": self_ok,
        "loggedIn": logged_in,
        "httpOk": http_ok,
        "businessOk": business_ok,
        "finished": finished,
        "timedOut": !finished,
        "page": page,
        "result": result,
        "resourceTiming": perf
    }))
}

/// 探针 7：验证「Rust 侧墙钟超时 → 页面内 __mylikeProbeAbort」这条兜底链路。
/// 页面脚本故意不设任何页面内定时器，只靠 Rust 在 15s 时 eval 触发 abort；传入一个会挂起的 URL 即可。
#[tauri::command]
async fn probe_hang(app: AppHandle, url: String) -> Result<Value, String> {
    eprintln!("[spike] hang probe start url={url}");
    let window = ensure_douyin_window(&app).await?;
    let mut page = Value::Null;
    for _ in 0..45 {
        page = eval_js(&window, PAGE_STATE_SCRIPT)
            .await
            .unwrap_or(Value::Null);
        if page["ready"] == Value::Bool(true) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(1000)).await;
    }
    if page["ready"] != Value::Bool(true) {
        return Ok(json!({ "ok": false, "stage": "page-not-ready", "page": page }));
    }
    let url_literal = serde_json::to_string(&url).map_err(|e| e.to_string())?;
    let script = format!(
        r#"(() => {{
      const started = Date.now();
      const controller = new AbortController();
      const state = (window.__hangProbe = {{ running: true, startedAt: started, rustAborts: 0 }});
      window.__mylikeProbeAbort = () => {{
        state.rustAborts += 1;
        try {{ controller.abort(); }} catch (e) {{}}
        if (state.running) {{
          state.errorName = 'RUST_TIMEOUT_ABORT';
          state.error = 'RUST_TIMEOUT_ABORT';
          state.ms = Date.now() - started;
          state.running = false;
        }}
      }};
      fetch({url}, {{ credentials: 'include', cache: 'no-store', signal: controller.signal }})
        .then(async (res) => {{
          if (state.running) {{
            state.status = res.status;
            state.ms = Date.now() - started;
            state.running = false;
          }}
        }})
        .catch((e) => {{
          if (state.running) {{
            state.errorName = e && e.name ? String(e.name) : null;
            state.error = String(e);
            state.ms = Date.now() - started;
            state.running = false;
          }}
        }});
      return 'started';
    }})()"#,
        url = url_literal
    );
    let started_eval = eval_js(&window, &script).await.unwrap_or(Value::Null);
    eprintln!("[spike] hang probe script started: {started_eval}");
    let started_wall = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut state = Value::Null;
    let mut fired = false;
    let mut rust_aborts: u32 = 0;
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        state = eval_js(&window, "(() => window.__hangProbe || null)()")
            .await
            .unwrap_or(Value::Null);
        if !state.is_null() && state["running"] == Value::Bool(false) {
            break;
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        if !fired && now - started_wall > 15_000 {
            fired = true;
            let outcome = eval_js(
                &window,
                "(() => { if (typeof window.__mylikeProbeAbort === 'function') { window.__mylikeProbeAbort(); return 'aborted'; } return 'none'; })()",
            )
            .await
            .unwrap_or(Value::Null);
            rust_aborts += 1;
            eprintln!("[spike] hang probe rust abort fired: outcome={outcome}");
        }
    }
    let finished = !state.is_null() && state["running"] == Value::Bool(false);
    let ms = state["ms"].as_i64().unwrap_or(0);
    let ok = finished && rust_aborts == 1 && ms > 0 && ms <= 18_000;
    eprintln!(
        "[spike] hang probe done: ok={ok} finished={finished} ms={ms} rust_aborts={rust_aborts}"
    );
    Ok(json!({
        "ok": ok,
        "url": url,
        "finished": finished,
        "ms": ms,
        "rustAborts": rust_aborts,
        "state": state
    }))
}

/// 探针 8/9 用的窗口：小号独立 profile。
const ACCOUNT2_LABEL: &str = "douyin-probe-2";
const ACCOUNT2_TITLE: &str = "抖音 · 小号探针（douyin-probe-2）";

/// 打开（或复用）小号窗口，供用户手动扫码登录。
#[tauri::command]
async fn open_account2(app: AppHandle) -> Result<Value, String> {
    let window = ensure_douyin_window_labeled(&app, ACCOUNT2_LABEL, ACCOUNT2_TITLE).await?;
    Ok(json!({
        "ok": true,
        "label": window.label(),
        "profileDir": profile_dir_for(ACCOUNT2_LABEL).display().to_string(),
        "hint": "在这个窗口里扫码登录小号；登录态保存在独立 profile，之后无需重复扫码"
    }))
}

/// 探针 8：多账号隔离。同一进程同时开两个不同 profile 的窗口，各自请求 profile/self，比较 sec_uid。
const SELF_PROBE_SCRIPT: &str = r#"(() => {
  const state = (window.__selfProbe = { running: true, startedAt: Date.now() });
  const p = new URLSearchParams({ device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web', version_code: '290100', version_name: '29.1.0', update_version_code: '170400', cookie_enabled: 'true', platform: 'PC' });
  fetch('https://www.douyin.com/aweme/v1/web/user/profile/self/?' + p, { credentials: 'include', cache: 'no-store' })
    .then(async (res) => {
      const text = await res.text();
      state.status = res.status;
      state.length = text.length;
      try {
        const j = JSON.parse(text);
        state.statusCode = j.status_code != null ? j.status_code : null;
        state.statusMsg = j.status_msg != null ? j.status_msg : null;
        state.nickname = j.user && j.user.nickname ? String(j.user.nickname) : null;
        state.secUid = j.user && j.user.sec_uid ? String(j.user.sec_uid) : null;
      } catch (e) {
        state.parseError = String(e);
      }
      state.cookieLength = document.cookie.length;
      state.running = false;
    })
    .catch((e) => { state.error = String(e); state.running = false; });
  return 'started';
})()"#;

#[tauri::command]
async fn probe_isolation(app: AppHandle) -> Result<Value, String> {
    eprintln!("[spike] isolation probe start");
    let w1 = ensure_douyin_window_labeled(&app, "douyin-probe", "抖音页面注入探针").await?;
    let w2 = ensure_douyin_window_labeled(&app, ACCOUNT2_LABEL, ACCOUNT2_TITLE).await?;
    let p1 = wait_page_ready(&w1, 45).await;
    let p2 = wait_page_ready(&w2, 45).await;
    if p1["ready"] != Value::Bool(true) || p2["ready"] != Value::Bool(true) {
        return Ok(json!({ "ok": false, "stage": "page-not-ready", "main": p1, "second": p2 }));
    }
    let _ = eval_js(&w1, SELF_PROBE_SCRIPT).await;
    let _ = eval_js(&w2, SELF_PROBE_SCRIPT).await;
    let mut a = Value::Null;
    let mut b = Value::Null;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        a = eval_js(&w1, "(() => window.__selfProbe || null)()")
            .await
            .unwrap_or(Value::Null);
        b = eval_js(&w2, "(() => window.__selfProbe || null)()")
            .await
            .unwrap_or(Value::Null);
        if !a.is_null()
            && a["running"] == Value::Bool(false)
            && !b.is_null()
            && b["running"] == Value::Bool(false)
        {
            break;
        }
    }
    let a_ok = a["statusCode"].as_i64() == Some(0) && a["secUid"].is_string();
    let b_ok = b["statusCode"].as_i64() == Some(0) && b["secUid"].is_string();
    let same_account = a_ok && b_ok && a["secUid"] == b["secUid"];
    let ok = a_ok && b_ok && !same_account;
    eprintln!(
        "[spike] isolation probe done: ok={ok} main_logged_in={a_ok} second_logged_in={b_ok} same_account={same_account}"
    );
    Ok(json!({
        "ok": ok,
        "mainLoggedIn": a_ok,
        "secondLoggedIn": b_ok,
        "sameAccount": same_account,
        "main": a,
        "second": b
    }))
}

/// 探针 9：写操作（收藏/取消收藏、收藏夹新建/重命名/删除、移入/移出、取消点赞）。
/// 只在 douyin-probe-2（小号）窗口执行，每步写后重新读回校验。
const WRITE_PROBE_SCRIPT: &str = include_str!("write_probe.js");

#[tauri::command]
async fn probe_write(app: AppHandle) -> Result<Value, String> {
    eprintln!("[spike] write probe start");
    let window = ensure_douyin_window_labeled(&app, ACCOUNT2_LABEL, ACCOUNT2_TITLE).await?;
    let page = wait_page_ready(&window, 45).await;
    if page["ready"] != Value::Bool(true) {
        return Ok(json!({ "ok": false, "stage": "page-not-ready", "page": page }));
    }
    eprintln!("[spike] write probe page ready: {}", page["title"]);
    if std::env::var("MYLIKE_SPIKE_SKIP_UNLIKE")
        .map(|v| v == "1")
        .unwrap_or(false)
    {
        let _ = eval_js(
            &window,
            "(() => { window.__mylikeSkipUnlike = true; return true; })()",
        )
        .await;
    }
    let started = eval_js(&window, WRITE_PROBE_SCRIPT)
        .await
        .unwrap_or(Value::Null);
    eprintln!("[spike] write probe script started: {started}");
    let mut result = Value::Null;
    let mut rust_aborts: u32 = 0;
    let mut aborted_starts: Vec<i64> = Vec::new();
    // 约 10 个步骤、最多 30+ 个请求；给足 300s。
    for _ in 0..600 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        result = eval_js(&window, "(() => window.__mylikeProbe || null)()")
            .await
            .unwrap_or(Value::Null);
        if !result.is_null() && result["running"] == Value::Bool(false) {
            break;
        }
        if let Some(started_at) = result["inFlight"]["startedAt"].as_i64() {
            let elapsed = now_ms() - started_at;
            if elapsed > 15_000 && !aborted_starts.contains(&started_at) {
                aborted_starts.push(started_at);
                let outcome = fire_page_abort(&window).await;
                rust_aborts += 1;
                eprintln!(
                    "[spike] write probe rust abort: path={} elapsed={elapsed}ms outcome={outcome}",
                    result["inFlight"]["path"]
                );
            }
        }
    }
    let finished = !result.is_null() && result["running"] == Value::Bool(false);
    let logged_in = result["loggedIn"] == Value::Bool(true);
    let steps = result["steps"].as_array().cloned().unwrap_or_default();
    let passed = steps
        .iter()
        .filter(|s| s["ok"] == Value::Bool(true))
        .count();
    let skipped = steps
        .iter()
        .filter(|s| s["ok"] != Value::Bool(true) && s["note"].is_string())
        .count();
    let failed: Vec<Value> = steps
        .iter()
        .filter(|s| s["ok"] != Value::Bool(true) && !s["note"].is_string())
        .cloned()
        .collect();
    let ok = finished && logged_in && failed.is_empty() && !steps.is_empty();
    let reason = result["skippedReason"].as_str().unwrap_or("");
    eprintln!(
        "[spike] write probe done: ok={ok} finished={finished} logged_in={logged_in} passed={passed}/{} skipped={skipped} failed={} rustAborts={rust_aborts} {reason}",
        steps.len(),
        failed.len()
    );
    eprintln!("[spike] write probe result={result}");
    Ok(json!({
        "ok": ok,
        "finished": finished,
        "loggedIn": logged_in,
        "passed": passed,
        "total": steps.len(),
        "skipped": skipped,
        "failed": failed,
        "rustAborts": rust_aborts,
        "skippedReason": if reason.is_empty() { Value::Null } else { Value::String(reason.to_string()) },
        "page": page,
        "result": result
    }))
}

fn main() {
    eprintln!("[spike] main start");
    ensure_range_probe_file();
    eprintln!(
        "[spike] probe file ready at {}",
        range_probe_file().display()
    );
    tauri::Builder::default()
        .manage(ProbeState::default())
        .register_uri_scheme_protocol("mylike", |_ctx, request| {
            if request.uri().path() == "/media/range-test" {
                serve_range_probe(&request)
            } else {
                Response::builder()
                    .status(StatusCode::NOT_FOUND)
                    .body(Vec::new())
                    .unwrap()
            }
        })
        .invoke_handler(tauri::generate_handler![
            probe_sqlite,
            probe_douyin,
            probe_douyin_result,
            probe_likes,
            probe_collection,
            probe_hang,
            probe_isolation,
            probe_write,
            open_account2,
            probe_flags,
            save_report,
            spike_log
        ])
        .setup(|app| {
            eprintln!("[spike] setup begin");
            // 主窗口放到异步任务里创建（与 probe_douyin 相同的上下文）；
            // setup 钩子里只做同步初始化，不阻塞事件循环启动。
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut builder = WebviewWindowBuilder::new(
                    &handle,
                    "main",
                    WebviewUrl::App("index.html".into()),
                )
                .title("MyLike · Rust/Tauri 可行性探针")
                .inner_size(1040.0, 780.0);
                if let Some(args) = spike_browser_args() {
                    builder = builder.additional_browser_args(args);
                }
                match builder.build() {
                    Ok(window) => eprintln!("[spike] main window built: {}", window.label()),
                    Err(e) => eprintln!("[spike] main window build failed: {e}"),
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
