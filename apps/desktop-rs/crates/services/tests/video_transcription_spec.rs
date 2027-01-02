//! video-transcription orchestration tests. Real ffmpeg/sherpa adapters are
//! driven by a scripted ProcessRunner; recognition is a fake Transcriber.

use mylike_core::AppError;
use mylike_services::traits::{RecordingSink, SystemClock};
use mylike_services::transcription::{BoundingBox, OcrSource, SubtitleOcrBlock};
use mylike_services::transcription_engine::{
    FfmpegAudioExtractor, FfmpegFrameExtractor, FfmpegProber, FfmpegSubtitleExtractor, OcrEngine,
    ProcessOutput, ProcessRunner, Transcriber,
};
use mylike_services::video_transcription::{
    TranscriberFactory, VideoTranscriber, TRANSCRIPTION_PROGRESS_CHANNEL,
};
use mylike_services::BoxFuture;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const URL: &str = "https://v26-web.douyinvod.com/example.mp4";

struct FakeRunner {
    duration: f64,
    subtitle: bool,
    fail_pcm_at: AtomicUsize,
    pcm_calls: AtomicUsize,
    calls: Mutex<Vec<(String, Vec<String>)>>,
}

impl FakeRunner {
    fn new(duration: f64, subtitle: bool) -> Self {
        Self {
            duration,
            subtitle,
            fail_pcm_at: AtomicUsize::new(usize::MAX),
            pcm_calls: AtomicUsize::new(0),
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl ProcessRunner for FakeRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        _timeout: Duration,
    ) -> BoxFuture<'a, Result<ProcessOutput, AppError>> {
        self.calls
            .lock()
            .unwrap()
            .push((program.to_string(), args.to_vec()));
        let mut stdout = Vec::new();
        let mut stderr = String::new();
        let mut status = 0;
        if program == "ffprobe" {
            let entries = args
                .iter()
                .find(|value| value.as_str() == "-show_entries")
                .and_then(|_| {
                    args.iter()
                        .skip_while(|value| value.as_str() != "-show_entries")
                        .nth(1)
                })
                .map(String::as_str)
                .unwrap_or("");
            if entries == "stream=index,codec_name" {
                stdout = if self.subtitle {
                    br#"{"streams":[{"index":2,"codec_name":"webvtt"}]}"#.to_vec()
                } else {
                    br#"{"streams":[]}"#.to_vec()
                };
            } else if entries.contains("stream=codec_type,start_time") {
                stdout = br#"{"format":{"start_time":"0.25"},"streams":[{"codec_type":"audio","start_time":"0.25"},{"codec_type":"video","start_time":"0.25"}]}"#.to_vec();
            } else {
                stdout = format!(
                    r#"{{"format":{{"duration":"{duration}"}}}}"#,
                    duration = self.duration
                )
                .into_bytes();
            }
        } else if program == "ffmpeg" {
            if args.iter().any(|value| value == "pipe:1") {
                stdout = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n内嵌字幕第一行\n"
                    .as_bytes()
                    .to_vec();
            } else if let Some(last) = args.last() {
                if last.ends_with(".pcm") {
                    let call = self.pcm_calls.fetch_add(1, Ordering::SeqCst);
                    if self.fail_pcm_at.load(Ordering::SeqCst) == call {
                        status = 1;
                        stderr = "scripted seek failure".into();
                    } else {
                        let seconds = value_after(args, "-t").parse::<f64>().unwrap_or(0.0);
                        std::fs::write(last, vec![0u8; (seconds * 32_000.0) as usize]).unwrap();
                    }
                } else if last.ends_with(".jpg") {
                    std::fs::write(last, jpeg_fixture()).unwrap();
                } else if last.ends_with(".gray") {
                    std::fs::write(last, vec![0u8; 320 * 96]).unwrap();
                }
            }
        }
        Box::pin(async move {
            Ok(ProcessOutput {
                status,
                stdout,
                stderr,
            })
        })
    }
}

fn value_after(args: &[String], flag: &str) -> String {
    args.iter()
        .position(|value| value == flag)
        .and_then(|index| args.get(index + 1))
        .cloned()
        .unwrap_or_default()
}

fn jpeg_fixture() -> Vec<u8> {
    let mut jpeg = vec![
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x22, 0x00,
    ];
    jpeg.extend_from_slice(&[0xff, 0xd9]);
    jpeg
}

struct FakeRecognizer {
    releases: AtomicUsize,
}

impl FakeRecognizer {
    fn new() -> Self {
        Self {
            releases: AtomicUsize::new(0),
        }
    }
}

impl Transcriber for FakeRecognizer {
    fn transcribe<'a>(
        &'a self,
        audio: &'a Path,
        _language: Option<&'a str>,
    ) -> BoxFuture<'a, Result<String, AppError>> {
        Box::pin(async move {
            tokio::task::yield_now().await;
            let seconds = tokio::fs::metadata(audio)
                .await
                .map_err(|error| AppError::new("TRANSCRIPTION_AUDIO_INVALID", error.to_string()))?
                .len() as f64
                / 32_000.0;
            Ok(if seconds > 20.0 {
                "识别窗口文本。".into()
            } else {
                "实时预览文本".into()
            })
        })
    }

    fn release(&self) {
        self.releases.fetch_add(1, Ordering::SeqCst);
    }
}

struct FakeFactory {
    recognizer: Arc<FakeRecognizer>,
    creates: AtomicUsize,
}

impl TranscriberFactory for FakeFactory {
    fn create(&self, _model_directory: &Path) -> Arc<dyn Transcriber> {
        self.creates.fetch_add(1, Ordering::SeqCst);
        self.recognizer.clone()
    }
}

struct FakeOcr {
    calls: AtomicUsize,
}

impl OcrEngine for FakeOcr {
    fn recognize<'a>(
        &'a self,
        _frame: &'a Path,
        _width: u32,
        _height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {
            Ok(vec![SubtitleOcrBlock {
                text: "烧录字幕文本".into(),
                confidence: 0.98,
                bbox: BoundingBox {
                    x0: 300.0,
                    y0: 400.0,
                    x1: 700.0,
                    y1: 440.0,
                },
            }])
        })
    }

    fn source(&self) -> OcrSource {
        OcrSource::Guten
    }
}

struct Harness {
    service: VideoTranscriber,
    sink: Arc<RecordingSink>,
    runner: Arc<FakeRunner>,
    factory: Arc<FakeFactory>,
    _models: tempfile::TempDir,
}

impl Harness {
    fn new(duration: f64, subtitle: bool) -> Self {
        let sink = Arc::new(RecordingSink::new());
        let runner = Arc::new(FakeRunner::new(duration, subtitle));
        let recognizer = Arc::new(FakeRecognizer::new());
        let factory = Arc::new(FakeFactory {
            recognizer,
            creates: AtomicUsize::new(0),
        });
        let models = tempfile::tempdir().unwrap();
        std::fs::write(models.path().join("model.int8.onnx"), b"model").unwrap();
        std::fs::write(models.path().join("tokens.txt"), b"tokens").unwrap();
        let service = VideoTranscriber::new(
            sink.clone(),
            Arc::new(SystemClock),
            Arc::new(FfmpegProber::new(runner.clone())),
            Arc::new(FfmpegAudioExtractor::new(runner.clone())),
            Arc::new(FfmpegSubtitleExtractor::new(runner.clone())),
            Arc::new(FfmpegFrameExtractor::new(runner.clone())),
            factory.clone(),
        );
        Self {
            service,
            sink,
            runner,
            factory,
            _models: models,
        }
    }

    fn model_path(&self) -> String {
        self._models.path().to_string_lossy().to_string()
    }
}

#[tokio::test]
async fn bounded_transcription_only_extracts_the_requested_prefix() {
    let harness = Harness::new(13_680.0, false);
    let result = harness
        .service
        .transcribe_bounded("acc", "long", URL, &harness.model_path(), Some(25.0))
        .await
        .unwrap();
    assert!(!result.text.is_empty());
    // Two 10s previews, one 5s preview, one finalized 25s window.
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), 4);
    let calls = harness.runner.calls.lock().unwrap();
    let pcm = calls.iter().filter(|(program, args)| {
        program == "ffmpeg" && args.last().is_some_and(|value| value.ends_with(".pcm"))
    });
    for (_, args) in pcm {
        let start = value_after(args, "-ss").parse::<f64>().unwrap();
        let seconds = value_after(args, "-t").parse::<f64>().unwrap();
        assert!(start >= 0.0 && start < 25.0);
        assert!(start + seconds <= 25.0 + f64::EPSILON);
    }
}

#[tokio::test]
async fn embedded_subtitles_short_circuit_before_model_loading() {
    let harness = Harness::new(65.0, true);
    let result = harness
        .service
        .transcribe("acc", "1", URL, "")
        .await
        .unwrap();
    assert_eq!(result.text, "内嵌字幕第一行");
    assert_eq!(result.segments[0].time_seconds, 1.0);
    assert_eq!(harness.factory.creates.load(Ordering::SeqCst), 0);
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), 0);
    let events = harness.sink.emitted();
    assert!(events
        .iter()
        .all(|(channel, _)| channel == TRANSCRIPTION_PROGRESS_CHANNEL));
    assert!(events
        .iter()
        .any(|(_, value)| value["phase"] == "extracting-subtitles"));
    let complete = events.last().unwrap().1.clone();
    assert_eq!(complete["phase"], "complete");
    assert_eq!(complete["currentChunk"], 1);
    assert_eq!(complete["totalChunks"], 1);
    assert!(complete.get("segments").is_some());
}

#[tokio::test]
async fn speech_pipeline_uses_pcm16_windows_progress_and_v13_cache() {
    let harness = Harness::new(65.0, false);
    let result = harness
        .service
        .transcribe("acc", "1", URL, &harness.model_path())
        .await
        .unwrap();
    assert!(!result.text.is_empty());
    assert!(!result.segments.is_empty());
    // 7 previews (10s * 6 + 5s) + 3 finalized windows (0, 22, 44).
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), 10);
    let calls = harness.runner.calls.lock().unwrap();
    let pcm_args = calls.iter().filter(|(program, args)| {
        program == "ffmpeg" && args.last().is_some_and(|value| value.ends_with(".pcm"))
    });
    for (_, args) in pcm_args {
        assert!(args.windows(2).any(|pair| pair == ["-ac", "1"]));
        assert!(args.windows(2).any(|pair| pair == ["-ar", "16000"]));
        assert!(args.windows(2).any(|pair| pair == ["-f", "s16le"]));
        assert!(args
            .iter()
            .any(|value| value == "Referer: https://www.douyin.com/\r\n"));
    }
    drop(calls);
    let before = harness.runner.pcm_calls.load(Ordering::SeqCst);
    let cached = harness
        .service
        .transcribe("acc", "1", URL, &harness.model_path())
        .await
        .unwrap();
    assert_eq!(cached, result);
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), before);
    let events = harness.sink.emitted();
    assert!(events
        .iter()
        .any(|(_, value)| value["phase"] == "recognizing"
            && value["currentChunk"].as_i64().unwrap_or(0) > 0));
    assert!(events
        .iter()
        .any(|(_, value)| value["phase"] == "complete" && value["segments"].is_array()));
}

#[tokio::test]
async fn concurrent_same_key_requests_share_one_run() {
    let harness = Harness::new(65.0, false);
    let model_path = harness.model_path();
    let service = Arc::new(harness.service);
    let (first, second) = tokio::join!(
        service.transcribe("acc", "1", URL, &model_path),
        service.transcribe("acc", "1", URL, &model_path),
    );
    let first = first.unwrap();
    let second = second.unwrap();
    assert_eq!(first, second);
    // One 65s run: 7 previews + 3 finalized windows.
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), 10);
    let events = harness.sink.emitted();
    assert_eq!(
        events
            .iter()
            .filter(|(_, value)| value["phase"] == "queued")
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|(_, value)| value["phase"] == "complete")
            .count(),
        1
    );
}

#[tokio::test]
async fn model_directory_errors_match_ts_codes() {
    let harness = Harness::new(10.0, false);
    let error = harness
        .service
        .transcribe("acc", "1", URL, "  ")
        .await
        .unwrap_err();
    assert_eq!(error.code, "TRANSCRIPTION_MODEL_PATH_REQUIRED");
    let error = harness
        .service
        .transcribe("acc", "1", URL, "Z:/definitely-missing-model")
        .await
        .unwrap_err();
    assert_eq!(error.code, "TRANSCRIPTION_MODEL_NOT_FOUND");
    assert!(error.message.contains("model.int8.onnx"));
}

#[tokio::test]
async fn invalid_and_expired_urls_are_business_errors() {
    let harness = Harness::new(10.0, false);
    let error = harness
        .service
        .transcribe("acc", "1", "not-a-url", &harness.model_path())
        .await
        .unwrap_err();
    assert_eq!(error.code, "TRANSCRIPTION_URL_INVALID");
    let error = harness
        .service
        .transcribe(
            "acc",
            "1",
            "https://v26-web.douyinvod.com/a.mp4?x-expires=1",
            &harness.model_path(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "TRANSCRIPTION_URL_EXPIRED");
}

#[tokio::test]
async fn failed_run_saves_checkpoint_and_resume_skips_completed_window() {
    let harness = Harness::new(65.0, false);
    // Previews consume calls 0..6; fail the second finalized extraction.
    harness.runner.fail_pcm_at.store(8, Ordering::SeqCst);
    let error = harness
        .service
        .transcribe("acc", "1", URL, &harness.model_path())
        .await
        .unwrap_err();
    assert_eq!(error.code, "TRANSCRIPTION_MEDIA_FAILED");
    harness
        .runner
        .fail_pcm_at
        .store(usize::MAX, Ordering::SeqCst);
    let before = harness.runner.pcm_calls.load(Ordering::SeqCst);
    let before_calls = harness.runner.calls.lock().unwrap().len();
    let result = harness
        .service
        .transcribe("acc", "1", URL, &harness.model_path())
        .await
        .unwrap();
    assert!(!result.text.is_empty());
    // Resume seeks to 22s: two finalized windows, no repeated 0s window.
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst) - before, 2);
    let calls = harness.runner.calls.lock().unwrap();
    let resumed: Vec<&Vec<String>> = calls
        .iter()
        .skip(before_calls)
        .filter(|(program, args)| {
            program == "ffmpeg" && args.last().is_some_and(|value| value.ends_with(".pcm"))
        })
        .map(|(_, args)| args)
        .collect();
    assert_eq!(resumed.len(), 2);
    // Checkpoints are audio-relative (22s); ffmpeg seeks on the container
    // timeline, so the probed 0.25s audio start must be added.
    assert_eq!(value_after(resumed[0], "-ss"), "22.25");
}

#[tokio::test]
async fn fast_default_path_batches_full_video_windows_and_caches() {
    let clip = tempfile::tempdir().unwrap();
    let clip_path = clip.path().join("full.mp4");
    std::fs::write(&clip_path, b"fixture").unwrap();
    std::env::set_var("MYLIKE_TRANSCRIPTION_LOCAL_CLIP", &clip_path);
    let harness = Harness::new(65.0, false);
    let model_path = harness.model_path();
    let result = harness
        .service
        .transcribe_fast("acc", "fast", URL, &model_path)
        .await
        .unwrap();
    std::env::remove_var("MYLIKE_TRANSCRIPTION_LOCAL_CLIP");
    assert!(!result.text.is_empty());
    // The full 65s clip is cut into three batched 30s windows (0/30/60)
    // without the slow path's preview extractions.
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), 3);
    let cached = harness
        .service
        .transcribe_fast("acc", "fast", URL, &model_path)
        .await
        .unwrap();
    assert_eq!(cached, result);
    assert_eq!(harness.runner.pcm_calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn unchanged_subtitle_frames_skip_ocr_except_periodic_refresh() {
    let harness = Harness::new(8.0, false);
    let ocr = Arc::new(FakeOcr {
        calls: AtomicUsize::new(0),
    });
    let model_path = harness.model_path();
    let service = harness
        .service
        .with_idle_release(Duration::from_secs(3600))
        .with_ocr(ocr.clone());
    let result = service
        .transcribe("acc", "1", URL, &model_path)
        .await
        .unwrap();
    assert!(!result.text.is_empty());
    // Same fingerprint: frame 0 and stale refresh at frame 5 only.
    assert_eq!(ocr.calls.load(Ordering::SeqCst), 2);
}

#[tokio::test(start_paused = true)]
async fn models_release_after_sixty_idle_seconds() {
    let harness = Harness::new(10.0, false);
    let model_path = harness.model_path();
    let service = harness.service.with_idle_release(Duration::from_secs(60));
    service
        .transcribe("acc", "1", URL, &model_path)
        .await
        .unwrap();
    // Let the detached idle-release task register its timer before advancing
    // paused time; otherwise the runtime may jump past the sleep deadline.
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(59)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        harness.factory.recognizer.releases.load(Ordering::SeqCst),
        0
    );
    tokio::time::advance(Duration::from_secs(2)).await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        harness.factory.recognizer.releases.load(Ordering::SeqCst),
        1
    );
}

struct FailingOcr;

impl OcrEngine for FailingOcr {
    fn recognize<'a>(
        &'a self,
        _frame: &'a Path,
        _width: u32,
        _height: u32,
    ) -> mylike_services::BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        Box::pin(async {
            Err(AppError::new(
                "TRANSCRIPTION_OCR_LOAD_FAILED",
                "模型读取失败。",
            ))
        })
    }
}

#[tokio::test]
async fn progress_and_diagnostics_are_written_to_video_transcription_log() {
    let harness = Harness::new(8.0, false);
    let model_path = harness.model_path();
    let service = harness
        .service
        .with_idle_release(Duration::from_secs(3600))
        .with_ocr(Arc::new(FailingOcr));
    let result = service
        .transcribe("acc", "diag", URL, &model_path)
        .await
        .unwrap();
    assert!(!result.text.is_empty());

    let named = harness.sink.named_log("video-transcription.log");
    assert_eq!(
        harness
            .sink
            .named_logs()
            .iter()
            .filter(|(file, _)| file != "video-transcription.log")
            .count(),
        0,
        "transcription logging must only target video-transcription.log"
    );
    // Progress lines: ISO timestamp, account/work, kebab-case phase; only the
    // `recognizing` phase carries the chunk/char detail.
    let queued = named
        .iter()
        .find(|line| line.ends_with(" account=acc work=diag phase=queued"))
        .expect("queued line");
    assert!(
        queued.as_bytes()[4] == b'-'
            && queued.as_bytes()[10] == b'T'
            && queued.as_bytes()[23] == b'Z'
    );
    assert!(!queued.contains("段，"));
    let recognizing: Vec<&String> = named
        .iter()
        .filter(|line| line.contains("phase=recognizing "))
        .collect();
    assert!(!recognizing.is_empty(), "{named:?}");
    for line in &recognizing {
        assert!(line.contains(" 段，"), "{line}");
        assert!(line.trim_end().ends_with(" 字"), "{line}");
    }
    assert!(
        recognizing
            .iter()
            .any(|line| line.contains("account=acc work=diag phase=recognizing 1/0 段，")),
        "{named:?}"
    );

    // Diagnostic line: TS `onDiagnostic` shape on the same named file.
    let diagnostic = named
        .iter()
        .find(|line| line.ends_with(" 读取字幕帧失败，已跳过该帧。 模型读取失败。"))
        .expect("diagnostic line");
    assert_eq!(diagnostic.as_bytes()[10], b'T');
    assert_eq!(diagnostic.as_bytes()[23], b'Z');
    assert_eq!(diagnostic.as_bytes()[24], b' ');
    assert!(recognizing
        .iter()
        .all(|line| !line.contains("读取字幕帧失败")));
    assert_eq!(
        named
            .iter()
            .filter(|line| line.contains("读取字幕帧失败，已跳过该帧。 模型读取失败。"))
            .count(),
        1,
        "the first frame failure is reported once"
    );
    // Emitted UI event still follows the log line.
    assert!(harness.sink.emitted().iter().any(|(channel, value)| {
        channel == TRANSCRIPTION_PROGRESS_CHANNEL && value["phase"] == "recognizing"
    }));
}
