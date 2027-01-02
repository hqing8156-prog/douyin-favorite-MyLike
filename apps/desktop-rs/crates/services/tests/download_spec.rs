//! Translation of `apps/desktop/tests/unit/download.test.ts` plus behaviour
//! tests for the `downloadVideo` / `downloadWork` port (`index.ts`).
//!
//! Everything runs against a scripted [`HttpClient`], a fake printer and a
//! temporary download directory — no network, no WebView, no PDF backend.

use mylike_core::AppError;
use mylike_services::download::{
    download_progress_fraction, DownloadImageInput, DownloadProgress, DownloadService,
    DownloadVideoInput, DownloadWorkInput, GalleryLayout, MediaType,
};
use mylike_services::http::StaticCookieProvider;
use mylike_services::task::CancelToken;
use mylike_services::traits::{
    EventSink, HttpClient, HttpRequest, HttpResponse, NoopSink, PdfPrinter, ResponseHead, Store,
    StreamEvent, StreamHandler,
};
use mylike_services::BoxFuture;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const ACCOUNT: &str = "00000000-0000-4000-8000-000000000000";
const WORK_ID: &str = "7234567890123456789";
const VIDEO_URL: &str = "https://v26-web.douyinvod.com/abc/video.mp4";
const IMAGE_URL_A: &str = "https://p3.douyinpic.com/a.jpeg";
const IMAGE_URL_B: &str = "https://p3.douyinpic.com/b.jpeg";
const LIVE_URL: &str = "https://v26-web.douyinvod.com/abc/live.mp4";

fn jpeg() -> Vec<u8> {
    let mut bytes = vec![0xff, 0xd8, 0xff, 0xe0];
    bytes.extend_from_slice(b"jpeg-body");
    bytes
}

// ---------------------------------------------------------------------------
// shared/download.ts
// ---------------------------------------------------------------------------

fn work_progress(
    current: i64,
    total: i64,
    received: i64,
    total_bytes: Option<i64>,
) -> DownloadProgress {
    DownloadProgress {
        account_id: ACCOUNT.into(),
        work_id: WORK_ID.into(),
        current,
        total,
        received_bytes: received,
        total_bytes,
        fraction: None,
    }
}

#[test]
fn measures_a_video_by_received_bytes_against_its_content_length() {
    assert_eq!(
        download_progress_fraction(&work_progress(1, 1, 50, Some(200))),
        Some(0.25)
    );
}

#[test]
fn adds_the_current_item_fraction_on_top_of_completed_gallery_images() {
    assert_eq!(
        download_progress_fraction(&work_progress(2, 4, 50, Some(100))),
        Some(0.375)
    );
}

#[test]
fn falls_back_to_the_completed_item_count_when_the_current_size_is_unknown() {
    assert_eq!(
        download_progress_fraction(&work_progress(3, 4, 100, None)),
        Some(0.5)
    );
}

#[test]
fn returns_null_when_nothing_measurable_has_been_transferred_yet() {
    assert_eq!(
        download_progress_fraction(&work_progress(1, 2, 0, None)),
        None
    );
}

#[test]
fn caps_the_fraction_at_one_hundred_percent() {
    assert_eq!(
        download_progress_fraction(&work_progress(2, 2, 300, Some(200))),
        Some(1.0)
    );
}

#[test]
fn prefers_the_fraction_reported_directly_by_the_exporter() {
    let mut progress = work_progress(1, 1, 0, None);
    progress.fraction = Some(0.42);
    assert_eq!(download_progress_fraction(&progress), Some(0.42));
    progress.fraction = Some(1.7);
    assert_eq!(download_progress_fraction(&progress), Some(1.0));
}

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

struct FakeHttp {
    replies: Mutex<Vec<Result<HttpResponse, AppError>>>,
    requests: Mutex<Vec<HttpRequest>>,
    chunks: usize,
}

impl FakeHttp {
    fn new(replies: Vec<Result<HttpResponse, AppError>>) -> Self {
        Self {
            replies: Mutex::new(replies),
            requests: Mutex::new(Vec::new()),
            chunks: 1,
        }
    }
    fn chunked(mut self, chunks: usize) -> Self {
        self.chunks = chunks;
        self
    }
    fn requests(&self) -> Vec<HttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl HttpClient for FakeHttp {
    fn get<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.requests.lock().unwrap().push(request);
        let mut replies = self.replies.lock().unwrap();
        let reply = if replies.len() > 1 {
            replies.remove(0)
        } else {
            replies
                .first()
                .cloned()
                .unwrap_or_else(|| Err(AppError::new("NETWORK_ERROR", "fake http has no reply")))
        };
        Box::pin(async move { reply })
    }

    fn get_stream<'a>(
        &'a self,
        request: HttpRequest,
        mut on_event: StreamHandler<'a>,
    ) -> BoxFuture<'a, Result<HttpResponse, AppError>> {
        self.requests.lock().unwrap().push(request);
        let mut replies = self.replies.lock().unwrap();
        let reply = if replies.len() > 1 {
            replies.remove(0)
        } else {
            replies
                .first()
                .cloned()
                .unwrap_or_else(|| Err(AppError::new("NETWORK_ERROR", "fake http has no reply")))
        };
        let chunks = self.chunks;
        Box::pin(async move {
            let response = reply?;
            on_event(StreamEvent::Head(ResponseHead {
                status: response.status,
                content_type: response.content_type.clone(),
                headers: response.headers.clone(),
            }))
            .await?;
            let size = response.body.len().div_ceil(chunks.max(1));
            for chunk in response.body.chunks(size.max(1)) {
                on_event(StreamEvent::Chunk(chunk)).await?;
            }
            Ok(HttpResponse {
                body: Vec::new(),
                ..response
            })
        })
    }
}

fn response(status: u16, content_type: Option<&str>, body: Vec<u8>) -> HttpResponse {
    HttpResponse {
        status,
        content_type: content_type.map(str::to_string),
        headers: vec![("content-length".into(), body.len().to_string())],
        body,
    }
}

struct FakePrinter {
    written: Mutex<Vec<String>>,
}

impl PdfPrinter for FakePrinter {
    fn print_to_pdf(&self, html: &str, output: &Path) -> Result<(), AppError> {
        self.written.lock().unwrap().push(html.to_string());
        std::fs::write(output, b"%PDF-1.7 fake").map_err(|error| {
            AppError::new("MEDIA_DOWNLOAD_FAILED", format!("PDF 打印失败：{error}"))
        })
    }
}

struct PreferencesStore {
    download_path: Option<String>,
}

impl Store for PreferencesStore {
    fn call(&self, method: &str, _input: serde_json::Value) -> Result<serde_json::Value, AppError> {
        match method {
            "appPreferences" => Ok(serde_json::json!({ "downloadPath": self.download_path })),
            other => Err(AppError::new(
                "NOT_IMPLEMENTED",
                format!("unexpected {other}"),
            )),
        }
    }
}

fn service(http: Arc<FakeHttp>, downloads: &Path) -> (DownloadService, Arc<FakePrinter>) {
    let printer = Arc::new(FakePrinter {
        written: Mutex::new(Vec::new()),
    });
    let service = DownloadService::new(
        Arc::new(PreferencesStore {
            download_path: None,
        }),
        http,
        Arc::new(StaticCookieProvider::new(Some("sessionid=abc".into()))),
        printer.clone(),
        Arc::new(NoopSink),
        downloads.to_path_buf(),
    );
    (service, printer)
}

fn video_input(url: &str) -> DownloadVideoInput {
    DownloadVideoInput {
        account_id: ACCOUNT.into(),
        work_id: WORK_ID.into(),
        title: "标题".into(),
        url: url.into(),
        folder: None,
    }
}

fn work_input(media_type: MediaType) -> DownloadWorkInput {
    DownloadWorkInput {
        account_id: ACCOUNT.into(),
        work_id: WORK_ID.into(),
        media_type,
        title: "标题".into(),
        author: "作者".into(),
        published_at: 1_682_899_200,
        caption: String::new(),
        videos: vec![VIDEO_URL.into()],
        images: Vec::new(),
        folder: None,
        gallery_layout: None,
    }
}

// ---------------------------------------------------------------------------
// downloadVideo
// ---------------------------------------------------------------------------

#[tokio::test]
async fn downloads_a_video_and_reports_progress() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("video/mp4"),
        b"video-bytes".to_vec(),
    ))]));
    let (service, _) = service(http.clone(), dir.path());
    let progress = Arc::new(Mutex::new(Vec::new()));
    let recorder = progress.clone();
    let result = service
        .download_video(
            &video_input(VIDEO_URL),
            None,
            Some(Arc::new(move |received: u64, total: Option<u64>| {
                recorder.lock().unwrap().push((received, total));
            })),
        )
        .await
        .unwrap();
    assert_eq!(result.file_name, format!("标题-{WORK_ID}.mp4"));
    let file = dir.path().join("MyLike").join(&result.file_name);
    assert_eq!(std::fs::read(&file).unwrap(), b"video-bytes");
    let progress = progress.lock().unwrap();
    assert_eq!(progress.last().copied(), Some((11, Some(11))));
    // The account cookie and the Douyin referer lead the ladder.
    let request = &http.requests()[0];
    assert!(request
        .headers
        .iter()
        .any(|(name, value)| name.eq_ignore_ascii_case("cookie") && value == "sessionid=abc"));
    assert!(request
        .headers
        .iter()
        .any(|(name, _value)| name.eq_ignore_ascii_case("referer")));
}

#[tokio::test]
async fn truncates_an_emoji_title_to_one_hundred_utf16_units() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![
        Ok(response(200, Some("video/mp4"), b"video-bytes".to_vec())),
        Ok(response(200, Some("video/mp4"), b"video-bytes".to_vec())),
    ]));
    let (service, _) = service(http, dir.path());

    // 50 emoji = 100 UTF-16 units exactly; the trailing "b" must be dropped.
    let mut input = video_input(VIDEO_URL);
    input.title = format!("{}b", "😀".repeat(50));
    let result = service.download_video(&input, None, None).await.unwrap();
    let expected = format!("{}-{WORK_ID}.mp4", "😀".repeat(50));
    assert_eq!(result.file_name, expected);
    assert_eq!(mylike_core::utf16_len(&"😀".repeat(50)), 100);
    assert!(dir.path().join("MyLike").join(&expected).is_file());

    // 99 ASCII + emoji: the emoji would cross 100 units and is dropped whole.
    input.title = format!("{}😀tail", "a".repeat(99));
    let result = service.download_video(&input, None, None).await.unwrap();
    assert_eq!(
        result.file_name,
        format!("{}-{WORK_ID}.mp4", "a".repeat(99))
    );
}

#[tokio::test]
async fn falls_back_through_the_session_and_referer_ladder() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![
        Err(AppError::new("NETWORK_ERROR", "boom")),
        Ok(response(403, None, Vec::new())),
        Ok(response(200, Some("text/html"), b"<html>".to_vec())),
        Ok(response(200, Some("video/mp4"), b"ok".to_vec())),
    ]));
    let (service, _) = service(http.clone(), dir.path());
    let result = service
        .download_video(&video_input(VIDEO_URL), None, None)
        .await
        .unwrap();
    assert_eq!(result.file_name, format!("标题-{WORK_ID}.mp4"));
    let requests = http.requests();
    assert_eq!(requests.len(), 4);
    // attempt 1: account cookie + referer; attempt 4: no cookie, no referer
    assert!(requests[0]
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("cookie")));
    assert!(!requests[3]
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("cookie")));
    assert!(!requests[3]
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("referer")));
}

#[tokio::test]
async fn rejects_urls_outside_the_cdn_allow_list_and_expired_ones() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("video/mp4"),
        b"x".to_vec(),
    ))]));
    let (service, _) = service(http.clone(), dir.path());
    let error = service
        .download_video(&video_input("https://example.com/video.mp4"), None, None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_MEDIA_URL");

    let error = service
        .download_video(
            &video_input("https://v26-web.douyinvod.com/a.mp4?x-expires=1"),
            None,
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "MEDIA_URL_EXPIRED");
    assert!(http.requests().is_empty());
}

#[tokio::test]
async fn a_cancelled_download_leaves_no_file_behind() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("video/mp4"),
        b"video".to_vec(),
    ))]));
    let (service, _) = service(http.clone(), dir.path());
    let token = CancelToken::new();
    token.cancel();
    let error = service
        .download_video(&video_input(VIDEO_URL), Some(token), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "DOWNLOAD_CANCELLED");
    let directory = dir.path().join("MyLike");
    let entries: Vec<PathBuf> = std::fs::read_dir(&directory)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default();
    assert!(entries.is_empty(), "left over: {entries:?}");
}

#[tokio::test]
async fn cancels_between_chunks_and_removes_the_partial_file() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(
        FakeHttp::new(vec![Ok(response(
            200,
            Some("video/mp4"),
            b"0123456789".to_vec(),
        ))])
        .chunked(5),
    );
    let (service, _) = service(http.clone(), dir.path());
    let token = CancelToken::new();
    let cancel = token.clone();
    let error = service
        .download_video(
            &video_input(VIDEO_URL),
            Some(token),
            Some(Arc::new(move |_received: u64, _total: Option<u64>| {
                cancel.cancel();
            })),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "DOWNLOAD_CANCELLED");
    let directory = dir.path().join("MyLike");
    let entries: Vec<PathBuf> = std::fs::read_dir(&directory)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default();
    assert!(entries.is_empty(), "left over: {entries:?}");
}

#[tokio::test]
async fn keeps_a_unique_name_when_the_target_already_exists() {
    let dir = tempfile::tempdir().unwrap();
    let directory = dir.path().join("MyLike");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join(format!("标题-{WORK_ID}.mp4")), b"old").unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("video/mp4"),
        b"new".to_vec(),
    ))]));
    let (service, _) = service(http, dir.path());
    let result = service
        .download_video(&video_input(VIDEO_URL), None, None)
        .await
        .unwrap();
    assert_eq!(result.file_name, format!("标题-{WORK_ID} (1).mp4"));
    assert_eq!(
        std::fs::read(directory.join(&result.file_name)).unwrap(),
        b"new"
    );
}

// ---------------------------------------------------------------------------
// downloadWork
// ---------------------------------------------------------------------------

#[tokio::test]
async fn exports_a_gallery_flat_with_indexed_names() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![
        Ok(response(200, Some("image/jpeg"), jpeg())),
        Ok(response(200, Some("image/jpeg"), jpeg())),
    ]));
    let (service, _) = service(http, dir.path());
    let mut input = work_input(MediaType::Gallery);
    input.images = vec![
        DownloadImageInput {
            url: IMAGE_URL_A.into(),
            live_url: None,
        },
        DownloadImageInput {
            url: IMAGE_URL_B.into(),
            live_url: None,
        },
    ];
    input.gallery_layout = Some(GalleryLayout::Flat);
    let result = service.download_work(&input, None, None).await.unwrap();
    assert_eq!(
        result.file_names,
        vec![
            format!("标题-{WORK_ID}_01.jpg"),
            format!("标题-{WORK_ID}_02.jpg")
        ]
    );
}

#[tokio::test]
async fn exports_a_gallery_into_its_own_folder() {
    let dir = tempfile::tempdir().unwrap();
    // image 1 is a still, image 2 is a live photo (its clip is fetched instead).
    let http = Arc::new(FakeHttp::new(vec![
        Ok(response(200, Some("image/jpeg"), jpeg())),
        Ok(response(200, Some("video/mp4"), b"live-clip".to_vec())),
    ]));
    let (service, _) = service(http, dir.path());
    let mut input = work_input(MediaType::Gallery);
    input.images = vec![
        DownloadImageInput {
            url: IMAGE_URL_A.into(),
            live_url: None,
        },
        DownloadImageInput {
            url: IMAGE_URL_B.into(),
            live_url: Some(LIVE_URL.into()),
        },
    ];
    let result = service.download_work(&input, None, None).await.unwrap();
    assert_eq!(result.file_names, vec![format!("标题-{WORK_ID}")]);
    let folder = dir.path().join("MyLike").join(&result.file_names[0]);
    assert!(folder.join("01.jpg").exists());
    assert!(folder.join("02.mp4").exists());
}

#[tokio::test]
async fn refuses_an_image_larger_than_eight_megabytes() {
    let dir = tempfile::tempdir().unwrap();
    let mut body = jpeg();
    body.resize(8_000_001, 0);
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("image/jpeg"),
        body,
    ))]));
    let (service, _) = service(http, dir.path());
    let mut input = work_input(MediaType::Gallery);
    input.images = vec![DownloadImageInput {
        url: IMAGE_URL_A.into(),
        live_url: None,
    }];
    input.gallery_layout = Some(GalleryLayout::Flat);
    let error = service.download_work(&input, None, None).await.unwrap_err();
    assert_eq!(error.code, "MEDIA_DOWNLOAD_FAILED");
    assert_eq!(error.message, "单张图片超过 8 MB，无法导出。");
}

#[tokio::test]
async fn prints_a_text_work_to_pdf_with_embedded_images() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("image/jpeg"),
        jpeg(),
    ))]));
    let (service, printer) = service(http, dir.path());
    let mut input = work_input(MediaType::Text);
    input.caption = "第一段<br/>第二段".into();
    input.images = vec![DownloadImageInput {
        url: IMAGE_URL_A.into(),
        live_url: None,
    }];
    let progress = Arc::new(Mutex::new(Vec::new()));
    let recorder = progress.clone();
    let result = service
        .download_work(
            &input,
            None,
            Some(Arc::new(move |update: DownloadProgress| {
                recorder.lock().unwrap().push(update);
            })),
        )
        .await
        .unwrap();
    assert_eq!(result.file_names, vec![format!("标题-{WORK_ID}.pdf")]);
    let pdf = dir.path().join("MyLike").join(&result.file_names[0]);
    assert!(pdf.exists());
    let html = printer.written.lock().unwrap()[0].clone();
    assert!(html.contains("<p>第一段</p>"));
    assert!(html.contains("data:image/jpeg;base64,"));
    assert!(html.contains("2023/5/1"), "date rendering: {html}");
    // The final progress reports 100 %.
    let progress = progress.lock().unwrap();
    assert_eq!(progress.last().and_then(|last| last.fraction), Some(1.0));
}

#[tokio::test]
async fn refuses_a_text_work_without_body_or_images() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![]));
    let (service, _) = service(http, dir.path());
    let input = work_input(MediaType::Text);
    let error = service.download_work(&input, None, None).await.unwrap_err();
    assert_eq!(error.code, "MEDIA_DOWNLOAD_FAILED");
    assert!(error.message.contains("没有可导出的正文或图片"));
}

#[tokio::test]
async fn a_video_work_downloads_only_the_first_video() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("video/mp4"),
        b"video".to_vec(),
    ))]));
    let (service, _) = service(http.clone(), dir.path());
    let input = work_input(MediaType::Video);
    let result = service.download_work(&input, None, None).await.unwrap();
    assert_eq!(result.file_names, vec![format!("标题-{WORK_ID}.mp4")]);
    assert_eq!(http.requests().len(), 1);
}

#[tokio::test]
async fn emits_download_progress_on_the_channel() {
    let dir = tempfile::tempdir().unwrap();
    let http = Arc::new(FakeHttp::new(vec![Ok(response(
        200,
        Some("video/mp4"),
        b"video".to_vec(),
    ))]));
    let sink = Arc::new(mylike_services::traits::RecordingSink::new());
    let service = DownloadService::new(
        Arc::new(PreferencesStore {
            download_path: None,
        }),
        http,
        Arc::new(StaticCookieProvider::new(None)),
        Arc::new(FakePrinter {
            written: Mutex::new(Vec::new()),
        }),
        sink.clone(),
        dir.path().to_path_buf(),
    );
    let emitter = service.progress_emitter(ACCOUNT, WORK_ID);
    let input = work_input(MediaType::Video);
    service
        .download_work(&input, None, Some(emitter))
        .await
        .unwrap();
    let emitted = sink.emitted();
    assert!(!emitted.is_empty());
    assert_eq!(emitted[0].0, "mylike:download-progress");
    assert_eq!(emitted[0].1["accountId"], ACCOUNT);
    assert_eq!(emitted[0].1["workId"], WORK_ID);
    let _ = EventSink::changed(&*sink, false);
}
