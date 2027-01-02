//! Windows WebView2 native protocol responder.
//!
//! Tauri 2.13's `UriSchemeResponder` only accepts `Cow<[u8]>`, so using it for
//! video necessarily materializes the whole range. This module owns the
//! `http://mylike.localhost/*` WebResourceRequested filter instead. UI/cover
//! bodies stay in memory; media/local bodies are bounded file-backed IStreams.

use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use mylike_services::media_cache::{RangeBody, RangeResponse};
use tauri::http::{Method, Request};
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Deferral, ICoreWebView2Environment, ICoreWebView2HttpRequestHeaders,
    ICoreWebView2WebResourceRequest, ICoreWebView2WebResourceRequestedEventArgs,
    ICoreWebView2WebResourceResponse, ICoreWebView2_2, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_MEDIA,
};
use webview2_com::WebResourceRequestedEventHandler;
use windows::core::{implement, Interface, PCWSTR, PWSTR};
use windows::Win32::Foundation::{E_NOTIMPL, S_FALSE};
use windows::Win32::System::Com::{
    ISequentialStream_Impl, IStream, IStream_Impl, STATFLAG, STATSTG, STGC, STREAM_SEEK,
    STREAM_SEEK_CUR, STREAM_SEEK_END, STREAM_SEEK_SET,
};
use windows::Win32::UI::Shell::SHCreateMemStream;

use crate::protocol::ProtocolResponse;

const FILTER: &str = "http://mylike.localhost/*";
/// Folio's isolated origin is fulfilled by the same native responder.
const FOLIO_FILTER: &str = "http://folio.mylike.localhost/*";
/// Direct CDN media (video, live-photo clips, music, cover images) loaded by
/// the renderer without going through `mylike.localhost`. The request is not
/// answered here: it only receives the Referer header Douyin's CDN expects.
const MEDIA_FILTER: &str = "https://*/*";
/// What Electron's `uiSession.webRequest.onBeforeSendHeaders` put on every
/// image/media request to the Douyin CDN. Without it WebView2 sends this
/// window's origin (`http://mylike.localhost/`) as Referer, which the CDN's
/// hotlink check refuses, so every remote video/audio element fails to load.
const MEDIA_REFERER: &str = "https://www.douyin.com/";

/// WebView2 COM objects are agile, but windows-rs conservatively does not mark
/// them Send. We only move ownership to another thread; every COM call still
/// happens inside `with_webview` on the WebView's UI thread.
struct SendCom<T>(T);
unsafe impl<T> Send for SendCom<T> {}
impl<T> SendCom<T> {
    fn with<R>(&self, use_com: impl FnOnce(&T) -> R) -> R {
        use_com(&self.0)
    }
}

/// Install before the first navigation. Returns an error instead of silently
/// falling back to whole-body buffering.
pub fn register(window: &WebviewWindow) -> Result<(), String> {
    let app = window.app_handle().clone();
    let event_window = window.clone();
    let (sender, receiver) = std::sync::mpsc::channel();
    window
        .with_webview(move |platform| {
            let outcome = (|| -> windows::core::Result<()> {
                let controller = platform.controller();
                let core = unsafe { controller.CoreWebView2()? };
                unsafe {
                    for pattern in [FILTER, FOLIO_FILTER] {
                        let filter = windows::core::HSTRING::from(pattern);
                        core.AddWebResourceRequestedFilter(
                            PCWSTR(filter.as_ptr()),
                            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                        )?;
                    }
                    // Media/image loads from the Douyin CDN only have their
                    // Referer rewritten, then continue to the network stack.
                    let media = windows::core::HSTRING::from(MEDIA_FILTER);
                    for context in [
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_MEDIA,
                    ] {
                        core.AddWebResourceRequestedFilter(PCWSTR(media.as_ptr()), context)?;
                    }
                }
                let handler = WebResourceRequestedEventHandler::create(Box::new(
                    move |_sender, args| {
                        let Some(args) = args else { return Ok(()) };
                        if let Err(error) = dispatch(&app, &event_window, &args) {
                            eprintln!("[MyLike] native protocol dispatch failed: {error}");
                        }
                        Ok(())
                    },
                ));
                let mut token = 0i64;
                unsafe { core.add_WebResourceRequested(&handler, &mut token)? };
                let _ = token; // retained by the WebView for its lifetime
                Ok(())
            })();
            let _ = sender.send(outcome.map_err(|error| error.to_string()));
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| format!("native protocol registration timed out: {error}"))?
}

fn dispatch(
    app: &AppHandle,
    window: &WebviewWindow,
    args: &ICoreWebView2WebResourceRequestedEventArgs,
) -> windows::core::Result<()> {
    let raw = unsafe { args.Request()? };
    let uri = raw_uri(&raw)?;
    // A direct CDN media request: add the same-site Referer Electron's UI
    // session attached, then let WebView2 send it unchanged otherwise.
    if is_direct_media(&uri) {
        set_media_referer(&raw)?;
        return Ok(());
    }
    let request = parse_request(&raw)?;
    let head = request.method() == Method::HEAD;
    let deferral = unsafe { args.GetDeferral()? };
    // Cloning the COM event arguments AddRefs them, so the deferred response
    // remains valid after this callback returns.
    let event_args = SendCom(args.clone());
    let deferral = SendCom(deferral);
    let app = app.clone();
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        let plan = crate::protocol::respond(&app, request).await;
        if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
            eprintln!("[mylike] protocol {uri} -> {}", plan.status().as_u16());
        }
        let deferral_for_completion = SendCom(deferral.0.clone());
        let completed = window.with_webview(move |platform| {
            let result = (|| -> windows::core::Result<()> {
                let core = unsafe { platform.controller().CoreWebView2()? };
                let core: ICoreWebView2_2 = core.cast()?;
                let environment = unsafe { core.Environment()? };
                event_args.with(|args| {
                    deferral.with(|deferral| set_response(&environment, args, plan, head, deferral))
                })
            })();
            if let Err(error) = result {
                eprintln!("[MyLike] native protocol response failed: {error}");
            }
        });
        if completed.is_err() {
            // The wrapper is still owned here if dispatch to the UI thread failed.
            let _ = deferral_for_completion.with(|deferral| unsafe { deferral.Complete() });
        }
    });
    Ok(())
}

/// Whether a request targets a Douyin CDN URL loaded directly by the renderer
/// (`safe_media_url` admits only https on the CDN allow-list, so the app's own
/// `mylike.localhost` origins never match).
fn is_direct_media(uri: &str) -> bool {
    mylike_core::safe_media_url(uri).is_some()
}

fn raw_uri(request: &ICoreWebView2WebResourceRequest) -> windows::core::Result<String> {
    unsafe {
        let mut uri = PWSTR::null();
        request.Uri(&mut uri)?;
        Ok(webview2_com::take_pwstr(uri))
    }
}

/// Mirrors Electron's `onBeforeSendHeaders` hook for media/image loads.
fn set_media_referer(request: &ICoreWebView2WebResourceRequest) -> windows::core::Result<()> {
    let headers: ICoreWebView2HttpRequestHeaders = unsafe { request.Headers()? };
    let name = windows::core::HSTRING::from("Referer");
    let value = windows::core::HSTRING::from(MEDIA_REFERER);
    unsafe { headers.SetHeader(PCWSTR(name.as_ptr()), PCWSTR(value.as_ptr())) }
}

fn parse_request(
    request: &ICoreWebView2WebResourceRequest,
) -> windows::core::Result<Request<Vec<u8>>> {
    unsafe {
        let mut uri = PWSTR::null();
        request.Uri(&mut uri)?;
        let uri = webview2_com::take_pwstr(uri);
        let mut method = PWSTR::null();
        request.Method(&mut method)?;
        let method = webview2_com::take_pwstr(method);
        let mut builder = Request::builder()
            .method(Method::from_bytes(method.as_bytes()).unwrap_or(Method::GET))
            .uri(uri);
        let headers = request.Headers()?.GetIterator()?;
        let mut current = windows::core::BOOL::default();
        headers.HasCurrentHeader(&mut current)?;
        while current.as_bool() {
            let mut name = PWSTR::null();
            let mut value = PWSTR::null();
            headers.GetCurrentHeader(&mut name, &mut value)?;
            builder = builder.header(
                webview2_com::take_pwstr(name),
                webview2_com::take_pwstr(value),
            );
            headers.MoveNext(&mut current)?;
        }
        builder.body(Vec::new()).map_err(|_| {
            windows::core::Error::new(
                windows::core::HRESULT(0x80070057u32 as i32),
                "invalid request",
            )
        })
    }
}

fn set_response(
    environment: &ICoreWebView2Environment,
    args: &ICoreWebView2WebResourceRequestedEventArgs,
    plan: ProtocolResponse,
    head: bool,
    deferral: &ICoreWebView2Deferral,
) -> windows::core::Result<()> {
    let result = (|| {
        let (status, mut headers, mut content) = match plan {
            ProtocolResponse::Buffered(response) => {
                let (parts, body) = response.into_parts();
                let headers: Vec<(String, String)> = parts
                    .headers
                    .iter()
                    .filter_map(|(name, value)| {
                        value
                            .to_str()
                            .ok()
                            .map(|value| (name.as_str().to_string(), value.to_string()))
                    })
                    .collect();
                let content = if body.is_empty() {
                    None
                } else {
                    unsafe { SHCreateMemStream(Some(&body)) }
                };
                (parts.status, headers, content)
            }
            ProtocolResponse::File(range) => file_response(range, head)?,
        };
        if status == StatusCode::NO_CONTENT || status == StatusCode::NOT_MODIFIED {
            content = None;
        }
        let reason = status.canonical_reason().unwrap_or("Response");
        let header_text = headers
            .drain(..)
            .map(|(name, value)| format!("{name}: {value}"))
            .collect::<Vec<_>>()
            .join("\r\n");
        let header_text = windows::core::HSTRING::from(header_text);
        let reason = windows::core::HSTRING::from(reason);
        let response: ICoreWebView2WebResourceResponse = unsafe {
            environment.CreateWebResourceResponse(
                content.as_ref(),
                status.as_u16() as i32,
                PCWSTR(reason.as_ptr()),
                PCWSTR(header_text.as_ptr()),
            )?
        };
        unsafe { args.SetResponse(&response)? };
        Ok::<_, windows::core::Error>(())
    })();
    let _ = unsafe { deferral.Complete() };
    result
}

use tauri::http::StatusCode;

fn file_response(
    range: RangeResponse,
    head: bool,
) -> windows::core::Result<(StatusCode, Vec<(String, String)>, Option<IStream>)> {
    let status = StatusCode::from_u16(range.status).unwrap_or(StatusCode::OK);
    let content = if head {
        None
    } else {
        match range.body {
            RangeBody::Empty => None,
            RangeBody::Bytes(bytes) => unsafe { SHCreateMemStream(Some(&bytes)) },
            RangeBody::File { path, start, end } => Some(FileStream::new(path, start, end)?.into()),
        }
    };
    let mut headers = range.headers;
    headers.push(("Access-Control-Allow-Origin".to_string(), "*".to_string()));
    headers.push((
        "Access-Control-Expose-Headers".to_string(),
        "Content-Length, Content-Range, Accept-Ranges, Content-Type".to_string(),
    ));
    Ok((status, headers, content))
}

/// A bounded, read-only file stream. `Read` fills WebView2's caller-provided
/// buffer directly; no complete-file or complete-range Vec is ever built.
#[implement(IStream)]
pub struct FileStream {
    state: Mutex<StreamState>,
    cancelled: Arc<AtomicBool>,
    bytes_read: Arc<AtomicU64>,
}

struct StreamState {
    file: std::fs::File,
    position: u64,
    start: u64,
    end: u64,
}

impl FileStream {
    /// Opens the file for one bounded read-only range. Returns an error instead of
    /// panicking when the file vanished between `serve_file_range` and here.
    pub fn new(path: std::path::PathBuf, start: u64, end: u64) -> windows::core::Result<Self> {
        let fail = |error: std::io::Error| {
            windows::core::Error::new(
                windows::core::HRESULT(0x80004005u32 as i32),
                &error.to_string(),
            )
        };
        let mut file = std::fs::File::open(path).map_err(fail)?;
        file.seek(SeekFrom::Start(start)).map_err(fail)?;
        Ok(Self {
            state: Mutex::new(StreamState {
                file,
                position: start,
                start,
                end,
            }),
            cancelled: Arc::new(AtomicBool::new(false)),
            bytes_read: Arc::new(AtomicU64::new(0)),
        })
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn bytes_read(&self) -> u64 {
        self.bytes_read.load(Ordering::SeqCst)
    }
}

impl Clone for FileStream {
    fn clone(&self) -> Self {
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let mut file = state.file.try_clone().expect("clone validated file stream");
        file.seek(SeekFrom::Start(state.position))
            .expect("seek cloned file stream");
        Self {
            state: Mutex::new(StreamState {
                file,
                position: state.position,
                start: state.start,
                end: state.end,
            }),
            cancelled: self.cancelled.clone(),
            bytes_read: self.bytes_read.clone(),
        }
    }
}

// Dropping an individual IStream clone only releases that clone's file handle.
// The consumer aborting a request drops all clones, which closes the handles;
// explicit `cancel()` is used by tests to stop a still-live stream early.

impl ISequentialStream_Impl for FileStream_Impl {
    fn Read(
        &self,
        pv: *mut core::ffi::c_void,
        cb: u32,
        pcbread: *mut u32,
    ) -> windows::core::HRESULT {
        if !pcbread.is_null() {
            unsafe { pcbread.write(0) };
        }
        if pv.is_null() || cb == 0 {
            return windows::core::HRESULT(0);
        }
        if self.cancelled.load(Ordering::SeqCst) {
            return S_FALSE;
        }
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let remaining = if state.position > state.end {
            0
        } else {
            state.end - state.position + 1
        };
        // WebView2 may ask for the whole Content-Length in one Read. Return a
        // bounded partial read so a large request never commits a huge host
        // buffer; COM permits short reads and the consumer continues polling.
        let wanted = (cb as u64).min(remaining).min(64 * 1024) as usize;
        if wanted == 0 {
            return S_FALSE;
        }
        let destination = unsafe { std::slice::from_raw_parts_mut(pv as *mut u8, wanted) };
        match state.file.read(destination) {
            Ok(0) => S_FALSE,
            Ok(read) => {
                state.position += read as u64;
                self.bytes_read.fetch_add(read as u64, Ordering::SeqCst);
                if !pcbread.is_null() {
                    unsafe { pcbread.write(read as u32) };
                }
                windows::core::HRESULT(0)
            }
            Err(_) => windows::core::HRESULT(0x80004005u32 as i32),
        }
    }

    fn Write(
        &self,
        _pv: *const core::ffi::c_void,
        _cb: u32,
        pcbwritten: *mut u32,
    ) -> windows::core::HRESULT {
        if !pcbwritten.is_null() {
            unsafe { pcbwritten.write(0) };
        }
        E_NOTIMPL
    }
}

impl IStream_Impl for FileStream_Impl {
    fn Seek(
        &self,
        move_by: i64,
        origin: STREAM_SEEK,
        new_position: *mut u64,
    ) -> windows::core::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let base = if origin.0 == STREAM_SEEK_SET.0 {
            // STREAM_SEEK_SET is relative to the beginning of this stream, which
            // starts at file offset `state.start` (not at 0).
            state.start as i128
        } else if origin.0 == STREAM_SEEK_CUR.0 {
            state.position as i128
        } else if origin.0 == STREAM_SEEK_END.0 {
            state.end as i128 + 1
        } else {
            return Err(windows::core::Error::new(
                E_NOTIMPL,
                "unsupported seek origin",
            ));
        };
        let next = base + move_by as i128;
        if next < state.start as i128 || next > state.end as i128 + 1 {
            return Err(windows::core::Error::new(
                windows::core::HRESULT(0x80070057u32 as i32),
                "seek outside range",
            ));
        }
        state.position = next as u64;
        let position = state.position;
        state
            .file
            .seek(SeekFrom::Start(position))
            .map_err(|error| {
                windows::core::Error::new(
                    windows::core::HRESULT(0x80004005u32 as i32),
                    &error.to_string(),
                )
            })?;
        if !new_position.is_null() {
            unsafe { new_position.write(state.position - state.start) };
        }
        Ok(())
    }

    fn SetSize(&self, _size: u64) -> windows::core::Result<()> {
        Err(windows::core::Error::new(E_NOTIMPL, "read-only stream"))
    }

    fn CopyTo(
        &self,
        target: windows::core::Ref<IStream>,
        _cb: u64,
        read: *mut u64,
        written: *mut u64,
    ) -> windows::core::Result<()> {
        let Some(target) = target.clone() else {
            return Err(windows::core::Error::new(
                windows::core::HRESULT(0x80070057u32 as i32),
                "null target stream",
            ));
        };
        let mut buffer = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let mut count = 0u32;
            let hr = ISequentialStream_Impl::Read(
                self,
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                &mut count,
            );
            if hr == S_FALSE || count == 0 {
                break;
            }
            if hr.is_err() {
                return Err(windows::core::Error::new(hr, "stream read failed"));
            }
            let mut emitted = 0u32;
            let hr = unsafe { target.Write(buffer.as_ptr().cast(), count, Some(&mut emitted)) };
            if hr.is_err() {
                return Err(windows::core::Error::new(hr, "stream write failed"));
            }
            total += emitted as u64;
            if emitted != count {
                break;
            }
        }
        if !read.is_null() {
            unsafe { read.write(total) };
        }
        if !written.is_null() {
            unsafe { written.write(total) };
        }
        Ok(())
    }

    fn Commit(&self, _flags: &STGC) -> windows::core::Result<()> {
        Err(windows::core::Error::new(E_NOTIMPL, "read-only stream"))
    }

    fn Revert(&self) -> windows::core::Result<()> {
        Err(windows::core::Error::new(E_NOTIMPL, "read-only stream"))
    }

    fn LockRegion(
        &self,
        _offset: u64,
        _cb: u64,
        _lock: &windows::Win32::System::Com::LOCKTYPE,
    ) -> windows::core::Result<()> {
        Err(windows::core::Error::new(E_NOTIMPL, "read-only stream"))
    }

    fn UnlockRegion(&self, _offset: u64, _cb: u64, _lock: u32) -> windows::core::Result<()> {
        Err(windows::core::Error::new(E_NOTIMPL, "read-only stream"))
    }

    fn Stat(&self, stat: *mut STATSTG, _flags: &STATFLAG) -> windows::core::Result<()> {
        if stat.is_null() {
            return Err(windows::core::Error::new(
                windows::core::HRESULT(0x80070057u32 as i32),
                "null STATSTG",
            ));
        }
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        unsafe {
            (*stat).cbSize = state.end - state.start + 1;
            (*stat).r#type = 2; // STGTY_STREAM
        }
        Ok(())
    }

    fn Clone(&self) -> windows::core::Result<IStream> {
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let mut file = state.file.try_clone().map_err(|error| {
            windows::core::Error::new(
                windows::core::HRESULT(0x80004005u32 as i32),
                &error.to_string(),
            )
        })?;
        file.seek(SeekFrom::Start(state.position))
            .map_err(|error| {
                windows::core::Error::new(
                    windows::core::HRESULT(0x80004005u32 as i32),
                    &error.to_string(),
                )
            })?;
        let cloned = FileStream {
            state: Mutex::new(StreamState {
                file,
                position: state.position,
                start: state.start,
                end: state.end,
            }),
            cancelled: self.cancelled.clone(),
            bytes_read: self.bytes_read.clone(),
        };
        Ok(cloned.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(size: usize) -> (std::path::PathBuf, Vec<u8>) {
        let path =
            std::env::temp_dir().join(format!("mylike-stream-{}.bin", mylike_core::uuid_v4()));
        let bytes: Vec<u8> = (0..size).map(|index| (index % 251) as u8).collect();
        std::fs::write(&path, &bytes).unwrap();
        (path, bytes)
    }

    fn read_chunk(stream: &IStream, size: usize) -> (windows::core::HRESULT, Vec<u8>) {
        let mut buffer = vec![0u8; size];
        let mut read = 0u32;
        let hr = unsafe { stream.Read(buffer.as_mut_ptr().cast(), size as u32, Some(&mut read)) };
        buffer.truncate(read as usize);
        (hr, buffer)
    }

    #[test]
    fn only_douyin_cdn_https_urls_get_the_media_referer() {
        assert!(is_direct_media("https://v26-web.douyinvod.com/abc/video.mp4?sign=1"));
        assert!(is_direct_media("https://p3-pc-sign.douyinpic.com/cover.jpg"));
        // App origins are answered by this responder, never rewritten.
        assert!(!is_direct_media("http://mylike.localhost/ui/index.html"));
        assert!(!is_direct_media("http://folio.mylike.localhost/index.html"));
        assert!(!is_direct_media("https://example.com/video.mp4"));
        assert!(!is_direct_media("http://v26-web.douyinvod.com/video.mp4"));
    }

    #[test]
    fn file_stream_reads_exact_range_in_small_chunks() {
        let (path, bytes) = fixture(1024 * 1024 + 17);
        let stream: IStream = FileStream::new(path.clone(), 123, 999_999)
            .expect("open range")
            .into();
        let mut received = Vec::new();
        loop {
            let (hr, chunk) = read_chunk(&stream, 64 * 1024);
            assert!(hr.is_ok() || hr == S_FALSE);
            if chunk.is_empty() {
                break;
            }
            received.extend_from_slice(&chunk);
        }
        assert_eq!(
            received.len(),
            bytes[123..=999_999].len(),
            "range length mismatch"
        );
        assert!(received == bytes[123..=999_999], "range bytes mismatch");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn cancellation_stops_without_reading_the_rest() {
        let (path, _) = fixture(2 * 1024 * 1024);
        let owner = FileStream::new(path.clone(), 0, 2 * 1024 * 1024 - 1).expect("open range");
        let stream: IStream = owner.clone().into();
        let (_, first) = read_chunk(&stream, 64 * 1024);
        assert_eq!(first.len(), 64 * 1024);
        owner.cancel();
        let (hr, second) = read_chunk(&stream, 64 * 1024);
        assert_eq!(hr, S_FALSE);
        assert!(second.is_empty());
        assert_eq!(owner.bytes_read(), 64 * 1024);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn large_sparse_file_reads_only_one_bounded_chunk_before_cancel() {
        let path = std::env::temp_dir().join(format!(
            "mylike-large-stream-{}.bin",
            mylike_core::uuid_v4()
        ));
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(512 * 1024 * 1024).unwrap();
        drop(file);
        let owner = FileStream::new(path.clone(), 0, 512 * 1024 * 1024 - 1).expect("open range");
        let stream: IStream = owner.clone().into();
        let (_, chunk) = read_chunk(&stream, 512 * 1024 * 1024);
        assert_eq!(chunk.len(), 64 * 1024);
        owner.cancel();
        assert_eq!(owner.bytes_read(), 64 * 1024);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn dropping_one_clone_does_not_cancel_the_other() {
        let (path, bytes) = fixture(128 * 1024);
        let stream: IStream = FileStream::new(path.clone(), 0, bytes.len() as u64 - 1)
            .expect("open range")
            .clone()
            .into();
        let (_, chunk) = read_chunk(&stream, 64 * 1024);
        assert_eq!(chunk, bytes[..64 * 1024]);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn seeking_and_clone_preserve_bounds() {
        let (path, bytes) = fixture(4096);
        let owner = FileStream::new(path.clone(), 100, 199).expect("open range");
        let clone: IStream = owner.clone().into();
        let mut position = 0u64;
        // STREAM_SEEK_SET is relative to the beginning of the stream (file offset 100).
        let hr = unsafe { clone.Seek(0, STREAM_SEEK_SET, Some(&mut position)) };
        assert!(hr.is_ok());
        assert_eq!(position, 0);
        let hr = unsafe { clone.Seek(50, STREAM_SEEK_SET, Some(&mut position)) };
        assert!(hr.is_ok());
        assert_eq!(position, 50);
        let (_, chunk) = read_chunk(&clone, 100);
        assert_eq!(chunk, bytes[150..200]);
        // Seeking before the served range or past its end is rejected.
        let hr = unsafe { clone.Seek(-1, STREAM_SEEK_SET, Some(&mut position)) };
        assert!(hr.is_err());
        let hr = unsafe { clone.Seek(1, STREAM_SEEK_END, Some(&mut position)) };
        assert!(hr.is_err());
        let hr = unsafe { clone.Seek(0, STREAM_SEEK_END, Some(&mut position)) };
        assert!(hr.is_ok());
        assert_eq!(position, 100);
        // A vanished file is reported as an error rather than a panic.
        assert!(FileStream::new(path.join("missing.bin"), 0, 10).is_err());
        std::fs::remove_file(path).unwrap();
    }
}
