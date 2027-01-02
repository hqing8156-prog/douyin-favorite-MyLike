//! The `mylike` custom protocol: `ui` / `cover` / `media` / `local`.
//!
//! On Windows WebView2 serves the scheme from `http://mylike.localhost/`, and
//! wry hands the handler the reverted URI (`mylike://localhost/ui/…`), so the
//! real host is the first path segment (see `split_host`).

use std::path::Path;
use std::sync::Arc;

use mylike_core::safe_media_url;
use mylike_services::cover_cache::image_content_type;
use mylike_services::media_cache::{serve_file_range, RangeResponse};
use mylike_services::traits::Store;
use percent_encoding::percent_decode_str;
use serde_json::json;
use tauri::http::{self, Method, Request, Response, StatusCode};
use tauri::{AppHandle, Manager};
use url::Url;

use crate::shell::{read_under, ReadError, Shell};

/// Tauri needs the scheme registered to classify `http://mylike.localhost` as
/// local and inject its IPC globals. Wry's handler runs before our native COM
/// handler and completes synchronously with a placeholder; the native handler
/// then replaces it with the real response. No request body is buffered here.
pub fn handle(
    _context: tauri::UriSchemeContext<'_, tauri::Wry>,
    _request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    responder.respond(
        Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Vec::new())
            .expect("status-only response"),
    );
}

/// A response is either a small in-memory body (UI/cover/errors) or an open
/// file range. The Windows COM protocol handler turns the latter into an
/// `IStream`; it never calls `RangeResponse::read_body`.
#[derive(Debug)]
pub enum ProtocolResponse {
    Buffered(Response<Vec<u8>>),
    File(RangeResponse),
}

impl ProtocolResponse {
    pub fn status(&self) -> StatusCode {
        match self {
            Self::Buffered(response) => response.status(),
            Self::File(response) => StatusCode::from_u16(response.status).unwrap_or(StatusCode::OK),
        }
    }
}

fn buffered(response: Response<Vec<u8>>) -> ProtocolResponse {
    ProtocolResponse::Buffered(response)
}

/// Resolve one request without reading a media/local body. `native::register`
/// owns the WebView2 event and dispatches this plan to the UI thread.
pub async fn respond(app: &AppHandle, request: Request<Vec<u8>>) -> ProtocolResponse {
    let Some(shell) = app
        .try_state::<Arc<Shell>>()
        .map(|state| state.inner().clone())
    else {
        return buffered(text(StatusCode::SERVICE_UNAVAILABLE, "Shell not ready"));
    };
    let Ok(url) = Url::parse(&request.uri().to_string()) else {
        return buffered(text(StatusCode::BAD_REQUEST, "Invalid path"));
    };
    if request.method() == Method::OPTIONS {
        return buffered(preflight());
    }
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return buffered(text(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"));
    }
    let head = request.method() == Method::HEAD;
    let (host, path) = split_host(&url);
    let range = request
        .headers()
        .get(http::header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let mut response = match host.as_str() {
        "ui" => buffered(serve_ui(&shell, &path).await),
        "folio" => buffered(serve_folio_path(&shell, &path).await),
        "cover" => buffered(serve_cover(&shell, &url).await),
        "media" => serve_media(&shell, &path, range.as_deref()),
        "local" => {
            let mut response = serve_local(&shell, &path, range.as_deref()).await;
            // Folio runs on its own origin and fetches local books from here.
            if let ProtocolResponse::File(ref mut file) = response {
                file.headers
                    .push(("Access-Control-Allow-Origin".to_string(), "*".to_string()));
            }
            response
        }
        "print" => buffered(serve_print(&shell, &path)),
        _ => buffered(text(StatusCode::NOT_FOUND, "Not found")),
    };
    if head {
        response = match response {
            ProtocolResponse::Buffered(mut response) => {
                *response.body_mut() = Vec::new();
                ProtocolResponse::Buffered(response)
            }
            // Keep Content-Length/Content-Range, but give WebView2 no stream.
            file @ ProtocolResponse::File(_) => file,
        };
    }
    response
}

/// In-memory HTML for `printToPDF` (`pdf.rs`); only the export window, which
/// cannot navigate anywhere else, ever requests this host.
fn serve_print(shell: &Arc<Shell>, path: &str) -> Response<Vec<u8>> {
    let id = path.trim_matches('/');
    let html = shell
        .print_documents
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
        .cloned();
    match html {
        Some(html) => Response::builder()
            .status(StatusCode::OK)
            .header(http::header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(http::header::CACHE_CONTROL, "no-store")
            .body(html.into_bytes())
            .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Invalid headers")),
        None => text(StatusCode::NOT_FOUND, "Not found"),
    }
}

/// `http://mylike.localhost/<host>/<path>` reaches the handler as
/// `mylike://localhost/<host>/<path>`; `mylike://<host>/<path>` is used
/// directly on the other platforms.
fn split_host(url: &Url) -> (String, String) {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let path = url.path().to_string();
    if host == "folio.mylike.localhost" {
        return ("folio".to_string(), path);
    }
    if host.is_empty() || host == "localhost" || host == "mylike.localhost" {
        let trimmed = path.trim_start_matches('/');
        return match trimmed.split_once('/') {
            Some((host, rest)) => (host.to_ascii_lowercase(), format!("/{rest}")),
            None => (trimmed.to_ascii_lowercase(), "/".to_string()),
        };
    }
    (host, path)
}

// ---------------------------------------------------------------------------
// ui (+ folio)
// ---------------------------------------------------------------------------

async fn serve_ui(shell: &Arc<Shell>, path: &str) -> Response<Vec<u8>> {
    let pathname = if path.is_empty() || path == "/" {
        "/index.html"
    } else {
        path
    };
    let Ok(decoded) = percent_decode_str(pathname).decode_utf8() else {
        return text(StatusCode::BAD_REQUEST, "Invalid path");
    };
    let decoded = decoded.to_string();
    if decoded.contains('\0') {
        return text(StatusCode::BAD_REQUEST, "Invalid path");
    }
    if decoded == "/folio" || decoded.starts_with("/folio/") {
        return serve_folio(shell, &decoded["/folio".len()..]).await;
    }
    match shell.ui_asset(&decoded) {
        Some((bytes, mime)) => {
            let bytes = if decoded.ends_with(".html") {
                patch_main_html(bytes)
            } else if decoded.ends_with(".js") {
                patch_main_bundle(bytes)
            } else {
                bytes
            };
            asset_response(&decoded, bytes, mime)
        }
        None => text(StatusCode::NOT_FOUND, "Not found"),
    }
}

/// Folio's isolated origin (`http://folio.mylike.localhost/...`) serves the
/// same files as `/ui/folio/...` without touching the main UI origin.
async fn serve_folio_path(shell: &Arc<Shell>, path: &str) -> Response<Vec<u8>> {
    let pathname = if path.is_empty() || path == "/" {
        "/index.html"
    } else {
        path
    };
    let Ok(decoded) = percent_decode_str(pathname).decode_utf8() else {
        return text(StatusCode::BAD_REQUEST, "Invalid path");
    };
    if decoded.contains('\0') {
        return text(StatusCode::BAD_REQUEST, "Invalid path");
    }
    serve_folio(shell, &decoded).await
}

/// The main document's CSP allows the isolated Folio iframe origin without
/// relaxing any other source (in particular, scripts stay 'self').
const CSP_FRAME_LITERAL: &str = "frame-src 'self'";
const CSP_FRAME_PATCH: &str = "frame-src 'self' http://folio.mylike.localhost";

fn patch_main_html(bytes: Vec<u8>) -> Vec<u8> {
    let Ok(source) = String::from_utf8(bytes.clone()) else {
        return bytes;
    };
    if !source.contains(CSP_FRAME_LITERAL) {
        return bytes;
    }
    let mut replaced = String::with_capacity(source.len() + 64);
    let mut count = 0;
    let mut rest = source.as_str();
    while let Some(at) = rest.find(CSP_FRAME_LITERAL) {
        replaced.push_str(&rest[..at]);
        replaced.push_str(CSP_FRAME_PATCH);
        rest = &rest[at + CSP_FRAME_LITERAL.len()..];
        count += 1;
    }
    replaced.push_str(rest);
    if count != 1 {
        eprintln!("[MyLike] folio frame CSP shim matched {count} literals (expected 1)");
    }
    replaced.into_bytes()
}

/// The renderer bundle hardcodes `./folio/index.html` in `ArticleView.tsx`.
/// Point that iframe at Folio's isolated origin without forking the TS source.
const FOLIO_SRC_LITERAL: &str = r#"var FOLIO_SRC = "./folio/index.html";"#;
const FOLIO_SRC_PATCH: &str = r#"var FOLIO_SRC = "http://folio.mylike.localhost/index.html";"#;

fn patch_main_bundle(bytes: Vec<u8>) -> Vec<u8> {
    let Ok(source) = String::from_utf8(bytes.clone()) else {
        return bytes;
    };
    if !source.contains(FOLIO_SRC_LITERAL) {
        return bytes;
    }
    let mut replaced = String::with_capacity(source.len() + 64);
    let mut count = 0;
    let mut rest = source.as_str();
    while let Some(at) = rest.find(FOLIO_SRC_LITERAL) {
        replaced.push_str(&rest[..at]);
        replaced.push_str(FOLIO_SRC_PATCH);
        rest = &rest[at + FOLIO_SRC_LITERAL.len()..];
        count += 1;
    }
    replaced.push_str(rest);
    if count != 1 {
        eprintln!("[MyLike] folio iframe src shim matched {count} literals (expected 1)");
    }
    replaced.into_bytes()
}

async fn serve_folio(shell: &Arc<Shell>, relative: &str) -> Response<Vec<u8>> {
    let relative = if relative.is_empty() || relative == "/" {
        "/index.html"
    } else {
        relative
    };
    // The downloaded copy wins; development builds fall back to the copy
    // shipped in out/renderer (packaged builds leave it out).
    if let Some(root) = shell.folio_root().await {
        return match read_under(&root, relative) {
            Ok(bytes) => folio_response(relative, bytes),
            Err(ReadError::Forbidden) => text(StatusCode::FORBIDDEN, "Forbidden"),
            Err(ReadError::NotFound) => text(StatusCode::NOT_FOUND, "Not found"),
        };
    }
    match shell.ui_asset(&format!("folio{relative}")) {
        Some((bytes, _mime)) => folio_response(relative, bytes),
        None => text(StatusCode::NOT_FOUND, "Not found"),
    }
}

/// The Folio bridge is part of the untouched reader sources (`public/folio`)
/// and still speaks Electron's `mylike://` scheme, which WebView2 cannot
/// load. The served copy is rewritten to the Windows origin instead of
/// forking the reader.
const BRIDGE_PATCHES: [(&str, &str); 3] = [
    (
        "mylike://cover/?url=",
        "http://mylike.localhost/cover/?url=",
    ),
    (
        "/^mylike:\\/\\/local\\/book\\//",
        "/^(?:mylike:\\/\\/|http:\\/\\/mylike\\.localhost\\/)local\\/book\\//",
    ),
    (
        "fetch(source.url, { cache: 'no-store' })",
        "fetch(source.url.replace(/^mylike:\\/\\//, 'http://mylike.localhost/'), { cache: 'no-store' })",
    ),
];

fn folio_response(path: &str, bytes: Vec<u8>) -> Response<Vec<u8>> {
    let bytes = if path.ends_with("/js/mylike-bridge.js") {
        patch_folio_bridge(bytes)
    } else {
        bytes
    };
    asset_response(path, bytes, web_content_type(path).to_string())
}

fn patch_folio_bridge(bytes: Vec<u8>) -> Vec<u8> {
    let Ok(source) = String::from_utf8(bytes) else {
        return Vec::new();
    };
    let mut patched = source.clone();
    let mut applied = 0;
    for (from, to) in BRIDGE_PATCHES {
        if patched.contains(from) {
            patched = patched.replace(from, to);
            applied += 1;
        }
    }
    if applied == 0 {
        eprintln!(
            "[MyLike] folio bridge shim matched nothing; the reader may not load covers or local books."
        );
    }
    patched.into_bytes()
}

fn asset_response(path: &str, bytes: Vec<u8>, mime: String) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(http::header::CONTENT_TYPE, mime);
    if path.ends_with(".html") || path.ends_with("mylike-bridge.js") {
        builder = builder.header(http::header::CACHE_CONTROL, "no-cache");
    }
    builder
        .body(bytes)
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Invalid headers"))
}

pub fn web_content_type(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    let extension = lower.rsplit('.').next().unwrap_or("");
    match extension {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "text/xml; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "pdf" => "application/pdf",
        "epub" => "application/epub+zip",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    }
}

// ---------------------------------------------------------------------------
// cover
// ---------------------------------------------------------------------------

async fn serve_cover(shell: &Arc<Shell>, url: &Url) -> Response<Vec<u8>> {
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    let remote = pairs
        .iter()
        .find(|(key, _)| key == "url")
        .map(|(_, value)| value.clone());
    let account = pairs
        .iter()
        .find(|(key, _)| key == "account")
        .map(|(_, value)| value.clone());
    let Some(remote) = remote.and_then(|value| safe_media_url(&value)) else {
        return text(StatusCode::FORBIDDEN, "Forbidden");
    };
    let bytes = match shell.covers.read_cached(&remote) {
        Some(bytes) => bytes,
        None => match shell.covers.download(&remote, account.as_deref()).await {
            Ok(bytes) => bytes,
            Err(message) => {
                shell
                    .covers
                    .report_failure(&remote, account.as_deref(), &message);
                return text(StatusCode::BAD_GATEWAY, "Cover unavailable");
            }
        },
    };
    let content_type = image_content_type(&bytes);
    if !content_type.starts_with("image/") {
        return text(StatusCode::BAD_GATEWAY, "Not an image");
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(http::header::CONTENT_TYPE, content_type)
        // The Folio iframe prints covers onto the book's boards (canvas read).
        .header("Access-Control-Allow-Origin", "*")
        .header(
            http::header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .body(bytes)
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Invalid headers"))
}

// ---------------------------------------------------------------------------
// media (cached playback files)
// ---------------------------------------------------------------------------

fn serve_media(shell: &Arc<Shell>, path: &str, range: Option<&str>) -> ProtocolResponse {
    match shell.media_cache.serve(path, range) {
        Some(response) => ProtocolResponse::File(response),
        None => buffered(text(StatusCode::NOT_FOUND, "Not found")),
    }
}

// ---------------------------------------------------------------------------
// local (files recorded for local works)
// ---------------------------------------------------------------------------

async fn serve_local(shell: &Arc<Shell>, path: &str, range: Option<&str>) -> ProtocolResponse {
    let parts: Vec<String> = path
        .split('/')
        .filter(|part| !part.is_empty())
        .map(|part| percent_decode_str(part).decode_utf8_lossy().to_string())
        .collect();
    let (kind, work_id, index) = (parts.first(), parts.get(1), parts.get(2));
    let not_found = || buffered(text(StatusCode::NOT_FOUND, "Not found"));
    let Some(work_id) = work_id.filter(|id| is_local_work_id(id)) else {
        return not_found();
    };
    let media = match shell
        .store
        .call("localWorkMedia", json!({ "workId": work_id }))
    {
        Ok(value) if !value.is_null() => value,
        _ => return not_found(),
    };
    let path_of = |key: &str, index: usize| {
        media
            .get(key)
            .and_then(|value| value.as_array())
            .and_then(|paths| paths.get(index))
            .and_then(|value| value.as_str())
            .map(str::to_string)
    };
    let file = match kind.map(String::as_str) {
        Some("cover") => {
            let cover = media["coverPath"].as_str().map(str::to_string);
            if cover.is_some() {
                cover
            } else if media["kind"].as_str() == Some("gallery") {
                path_of("imagePaths", 0)
            } else {
                let source = path_of("videoPaths", 0);
                match source {
                    Some(source) => shell.ensure_local_cover(work_id, &source).await,
                    None => None,
                }
            }
        }
        Some("video") => {
            let index = match index {
                None => 0,
                Some(raw) => match raw.parse::<usize>() {
                    Ok(index) => index,
                    Err(_) => return not_found(),
                },
            };
            if media["kind"].as_str() == Some("video") {
                path_of("videoPaths", index)
            } else {
                None
            }
        }
        Some("image") => {
            let Some(raw) = index else {
                return not_found();
            };
            let Ok(index) = raw.parse::<usize>() else {
                return not_found();
            };
            path_of("imagePaths", index)
        }
        Some("book") => {
            if media["kind"].as_str() == Some("text") {
                media["textPath"].as_str().map(str::to_string)
            } else {
                None
            }
        }
        _ => None,
    };
    let Some(file) = file else {
        return not_found();
    };
    match serve_file_range(Path::new(&file), local_file_content_type(&file), range) {
        Some(response) => ProtocolResponse::File(response),
        None => not_found(),
    }
}

/// `/^local-[0-9a-fA-F-]{36}$/`
fn is_local_work_id(value: &str) -> bool {
    match value.strip_prefix("local-") {
        Some(rest) => rest.len() == 36 && rest.chars().all(|c| c.is_ascii_hexdigit() || c == '-'),
        None => false,
    }
}

/// `localFileContentType` from `src/main/index.ts:1046-1074`.
fn local_file_content_type(file: &str) -> &'static str {
    let lower = file.to_ascii_lowercase();
    let ends = |suffix: &str| lower.ends_with(suffix);
    if ends(".mp4") || ends(".m4v") {
        "video/mp4"
    } else if ends(".mov") {
        "video/quicktime"
    } else if ends(".mkv") {
        "video/x-matroska"
    } else if ends(".webm") {
        "video/webm"
    } else if ends(".avi") {
        "video/x-msvideo"
    } else if ends(".ts") {
        "video/mp2t"
    } else if ends(".flv") {
        "video/x-flv"
    } else if ends(".wmv") {
        "video/x-ms-wmv"
    } else if ends(".mpeg") || ends(".mpg") {
        "video/mpeg"
    } else if ends(".3gp") {
        "video/3gpp"
    } else if ends(".png") {
        "image/png"
    } else if ends(".gif") {
        "image/gif"
    } else if ends(".webp") {
        "image/webp"
    } else if ends(".bmp") {
        "image/bmp"
    } else if ends(".avif") {
        "image/avif"
    } else if ends(".heic") || ends(".heif") {
        "image/heic"
    } else if ends(".tif") || ends(".tiff") {
        "image/tiff"
    } else if ends(".pdf") {
        "application/pdf"
    } else if ends(".epub") {
        "application/epub+zip"
    } else if ends(".md") || ends(".markdown") {
        "text/markdown; charset=utf-8"
    } else if ends(".txt") || ends(".text") {
        "text/plain; charset=utf-8"
    } else if ends(".xml") || ends(".tei") {
        "text/xml; charset=utf-8"
    } else if ends(".json") || ends(".json.gz") {
        "application/json"
    } else if ends(".gz") {
        "application/gzip"
    } else {
        "image/jpeg"
    }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

fn preflight() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        .header(
            "Access-Control-Allow-Headers",
            "Range, If-Range, Content-Type",
        )
        .header("Access-Control-Max-Age", "86400")
        .body(Vec::new())
        .unwrap_or_else(|_| text(StatusCode::INTERNAL_SERVER_ERROR, "Invalid headers"))
}

fn text(status: StatusCode, body: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(body.as_bytes().to_vec())
        .unwrap_or_else(|_| {
            Response::builder()
                .status(status)
                .body(Vec::new())
                .unwrap_or_else(|_| {
                    // A status-only response always builds.
                    http::Response::new(Vec::new())
                })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folio_origin_is_routed_to_folio() {
        let url = Url::parse("http://folio.mylike.localhost/js/main.js").unwrap();
        assert_eq!(
            split_host(&url),
            ("folio".to_string(), "/js/main.js".to_string())
        );
        let legacy = Url::parse("http://mylike.localhost/ui/folio/js/main.js").unwrap();
        assert_eq!(
            split_host(&legacy),
            ("ui".to_string(), "/folio/js/main.js".to_string())
        );
    }

    #[test]
    fn main_document_allows_only_the_folio_frame_origin() {
        let html = b"<meta content=\"default-src 'self'; frame-src 'self'\">".to_vec();
        let patched = String::from_utf8(patch_main_html(html)).unwrap();
        assert_eq!(patched.matches(CSP_FRAME_PATCH).count(), 1);
        assert_eq!(
            patched,
            r#"<meta content="default-src 'self'; frame-src 'self' http://folio.mylike.localhost">"#
        );
    }

    #[test]
    fn main_bundle_points_the_only_folio_iframe_at_the_isolated_origin() {
        let js = b"var FOLIO_SRC = \"./folio/index.html\";".to_vec();
        let patched = String::from_utf8(patch_main_bundle(js)).unwrap();
        assert_eq!(patched, FOLIO_SRC_PATCH);
        assert!(!patched.contains("./folio/index.html"));
    }
}
