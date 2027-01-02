//! R6 — transcription / OCR engine seams.
//!
//! `src/main/video-transcription.ts` (1181 lines) and `subtitle-ocr-{models,
//! pool,worker}.ts` (297 lines) are now ported. This module keeps every native
//! dependency behind a narrow trait; the shipped implementations shell out to
//! external processes, so a later session can swap in in-process bindings
//! (`sherpa-rs`, `ocrs`, the `image` crate) without touching the service layer
//! or the reconcile logic.
//!
//! # Selection + degradation boundary (R6)
//!
//! | capability | TS today | shipped here | S5 may replace with |
//! |---|---|---|---|
//! | media probe | `ffprobe` via `execFile` | [`FfmpegProber`] | in-process `ffprobe` binding |
//! | audio extraction | `ffmpeg` pipe (PCM16) | [`FfmpegAudioExtractor`] | `ffmpeg-next` |
//! | embedded subtitles | `ffmpeg` → WebVTT | [`FfmpegSubtitleExtractor`] | — |
//! | frame grab (OCR) | `ffmpeg` + `sharp` crop/scale | [`FfmpegFrameExtractor`] | `image` crate |
//! | speech recognition | `sherpa-onnx-node` (SenseVoice) | [`SherpaTranscriber`] (CLI) | `sherpa-rs` |
//! | subtitle OCR | `@gutenye/ocr-node` → `tesseract.js` | [`CommandOcrEngine`] (CLI, JSON contract) | `ocrs` / `leptess` |
//!
//! Degradation rules that must hold in every implementation:
//!
//! 1. A missing binary is **not** a panic: it surfaces as
//!    `TRANSCRIPTION_FFMPEG_REQUIRED` (ffmpeg/ffprobe) or
//!    `TRANSCRIPTION_OCR_LOAD_FAILED` (OCR), matching the TS error codes.
//! 2. An OCR engine that cannot be loaded degrades to *speech only* — the
//!    reconcile pass already treats "no subtitle cues" as "keep the recognizer
//!    text" (`transcription_reconcile`), so nothing else has to change.
//! 3. Recognition results are always plain text per audio window; timing comes
//!    from the window plan, never from the engine.
//! 4. Every call takes a wall-clock timeout owned by Rust (never a page-side
//!    timer — same rule as the douyin engine, 坑 12).
//!
//! The exact `sherpa-onnx` CLI flags and the OCR JSON contract below are the
//! seam S5 has to validate against the real binaries; they are intentionally
//! configurable ([`SherpaTranscriber::with_extra_args`],
//! [`CommandOcrEngine::new`]) rather than hard-coded.

use crate::transcription::SubtitleOcrBlock;
use crate::BoxFuture;
use mylike_core::AppError;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Keep these in sync with `video-transcription.ts`. They are passed to every
/// network-facing ffmpeg/ffprobe invocation; callers may append extra flags.
pub const TRANSCRIPTION_VIDEO_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
pub const TRANSCRIPTION_VIDEO_REFERER: &str = "Referer: https://www.douyin.com/\r\n";
pub const TRANSCRIPTION_SUBTITLE_CROP_FILTER: &str = "crop=iw:ih*0.4:0:ih*0.6,scale=w='min(960,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease,setsar=1";
pub const TRANSCRIPTION_SAMPLE_RATE: u32 = 16_000;

fn configured_positive_u32(name: &str, default: u32) -> u32 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

/// Physical/logical CPU budget exposed to each offline recognizer process.
pub fn default_asr_threads() -> u32 {
    // CLI benchmarks showed that 4/20 threads change SenseVoice text and are
    // much slower on this host. The in-process adapter keeps the proven 2.
    configured_positive_u32("MYLIKE_ASR_THREADS", 2)
}

/// Explicit CLI process grouping is opt-in because it changes this model's
/// output. Resident in-process decoding uses its own worker-side concurrency.
pub fn default_asr_concurrency() -> usize {
    // Grouped CLI decoding changes output for this model; only the resident
    // in-process adapter enables concurrent decoding by default.
    std::env::var("MYLIKE_ASR_CONCURRENCY")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|value| *value > 0)
        .unwrap_or(1)
}

fn media_input_args(url: &str) -> Vec<String> {
    if url.starts_with("https://") || url.starts_with("http://") {
        ffmpeg_network_args()
    } else {
        Vec::new()
    }
}

fn ffmpeg_network_args() -> Vec<String> {
    vec![
        "-rw_timeout".into(),
        "20000000".into(),
        "-user_agent".into(),
        TRANSCRIPTION_VIDEO_USER_AGENT.into(),
        "-headers".into(),
        TRANSCRIPTION_VIDEO_REFERER.into(),
    ]
}

/// Result of an external process.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessOutput {
    pub status: i32,
    pub stdout: Vec<u8>,
    pub stderr: String,
}

/// Runs an external program. S5 owns the implementation (and may apply a job
/// object / hidden window); tests use a scripted double.
pub trait ProcessRunner: Send + Sync {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        timeout: Duration,
    ) -> BoxFuture<'a, Result<ProcessOutput, AppError>>;
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MediaInfo {
    pub duration_seconds: f64,
    pub has_audio: bool,
    pub audio_start_seconds: f64,
    pub video_start_seconds: f64,
    /// Codec names of text subtitle streams (`webvtt`, `subrip`, …).
    pub text_subtitle_codecs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextSubtitleStream {
    pub index: i64,
    pub codec: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameCrop {
    /// Crop filter in ffmpeg syntax, e.g. `crop=iw:ih*0.4:0:ih*0.6`.
    pub filter: &'static str,
}

pub trait MediaProber: Send + Sync {
    fn probe<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<MediaInfo, AppError>>;

    /// The subtitle-only probe mirrors the first TS ffprobe call. A failure is
    /// deliberately non-fatal: the caller falls back to speech recognition.
    fn text_subtitle_streams<'a>(
        &'a self,
        url: &'a str,
    ) -> BoxFuture<'a, Result<Vec<TextSubtitleStream>, AppError>> {
        Box::pin(async move {
            let info = self.probe(url).await?;
            Ok(info
                .text_subtitle_codecs
                .into_iter()
                .enumerate()
                .map(|(index, codec)| TextSubtitleStream {
                    index: index as i64,
                    codec,
                })
                .collect())
        })
    }

    /// Audio/video/container start times, in seconds.
    fn start_times<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<(f64, f64), AppError>> {
        Box::pin(async move {
            let info = self.probe(url).await?;
            Ok((info.audio_start_seconds, info.video_start_seconds))
        })
    }
}

pub trait AudioExtractor: Send + Sync {
    /// Writes mono PCM16 at `sample_rate` for `[start, start + duration)`.
    fn extract<'a>(
        &'a self,
        url: &'a str,
        start_seconds: f64,
        duration_seconds: f64,
        sample_rate: u32,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<PathBuf, AppError>>;
}

pub trait SubtitleExtractor: Send + Sync {
    /// Extracts the first text subtitle track as WebVTT; `Ok(None)` when the
    /// video has none.
    fn extract<'a>(
        &'a self,
        url: &'a str,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<Option<PathBuf>, AppError>>;

    /// Extracts the selected text subtitle stream. The default keeps simple
    /// implementations compatible; ffmpeg overrides it with the TS `0:index`
    /// mapping and writes stdout WebVTT to `output`.
    fn extract_stream<'a>(
        &'a self,
        url: &'a str,
        stream_index: i64,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<Option<PathBuf>, AppError>> {
        let _ = stream_index;
        self.extract(url, output)
    }
}

pub trait FrameExtractor: Send + Sync {
    fn frame<'a>(
        &'a self,
        url: &'a str,
        time_seconds: f64,
        crop: Option<FrameCrop>,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<PathBuf, AppError>>;

    /// Optional 320x96 white-glyph fingerprint used to skip unchanged frames.
    fn signature<'a>(
        &'a self,
        _frame: &'a Path,
        _output: &'a Path,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, AppError>> {
        Box::pin(async { Ok(None) })
    }
}

pub trait Transcriber: Send + Sync {
    /// Recognizes one audio window; the returned text is fed to
    /// [`crate::transcription_reconcile`].
    fn transcribe<'a>(
        &'a self,
        audio: &'a Path,
        language: Option<&'a str>,
    ) -> BoxFuture<'a, Result<String, AppError>>;

    /// Recognizes multiple windows while reusing one loaded model when the
    /// adapter supports it. The default preserves compatibility with simple
    /// adapters; the sherpa CLI overrides this with one multi-input process.
    fn transcribe_batch<'a>(
        &'a self,
        audios: &'a [PathBuf],
        language: Option<&'a str>,
    ) -> BoxFuture<'a, Vec<Result<String, AppError>>> {
        Box::pin(async move {
            let mut results = Vec::with_capacity(audios.len());
            for audio in audios {
                results.push(self.transcribe(audio, language).await);
            }
            results
        })
    }

    /// Optional in-process model lifecycle. CLI adapters are stateless and use
    /// the default no-op; future sherpa-rs adapters can keep a session warm.
    fn load<'a>(&'a self, _language: Option<&'a str>) -> BoxFuture<'a, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
    fn release(&self) {}
}

pub trait OcrEngine: Send + Sync {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        frame_width: u32,
        frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>>;

    fn source(&self) -> crate::transcription::OcrSource {
        crate::transcription::OcrSource::Guten
    }
    fn release(&self) {}
}

// ---------------------------------------------------------------------------
// Error helpers (codes mirror video-transcription.ts)
// ---------------------------------------------------------------------------

fn ffmpeg_required() -> AppError {
    AppError::new(
        "TRANSCRIPTION_FFMPEG_REQUIRED",
        "需要安装 FFmpeg，并确保 ffprobe 命令可用。",
    )
}

fn process_failed(code: &'static str, message: String, output: &ProcessOutput) -> AppError {
    let detail = output.stderr.trim();
    if detail.is_empty() {
        AppError::new(code, message)
    } else {
        AppError::new(code, format!("{message}{detail}"))
    }
}

fn is_missing_binary(error: &AppError) -> bool {
    error.code == "PROCESS_NOT_FOUND"
}

/// Reads width/height from a JPEG SOF marker without decoding pixels.
pub fn jpeg_size(jpeg: &[u8]) -> Option<(u32, u32)> {
    if jpeg.len() < 4 || jpeg[0] != 0xff || jpeg[1] != 0xd8 {
        return None;
    }
    let mut offset = 2usize;
    while offset + 9 < jpeg.len() {
        if jpeg[offset] != 0xff {
            offset += 1;
            continue;
        }
        let marker = jpeg[offset + 1];
        if matches!(marker, 0xd8 | 0xd9) {
            offset += 2;
            continue;
        }
        let length = u16::from_be_bytes([jpeg[offset + 2], jpeg[offset + 3]]) as usize;
        if (0xc0..=0xcf).contains(&marker)
            && !matches!(marker, 0xc4 | 0xc8 | 0xcc)
            && offset + 9 < jpeg.len()
        {
            let height = u16::from_be_bytes([jpeg[offset + 5], jpeg[offset + 6]]) as u32;
            let width = u16::from_be_bytes([jpeg[offset + 7], jpeg[offset + 8]]) as u32;
            return Some((width, height));
        }
        offset += 2 + length;
    }
    None
}

/// `std::process::Command` runner used by the shipped adapters.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemProcessRunner;

impl ProcessRunner for SystemProcessRunner {
    fn run<'a>(
        &'a self,
        program: &'a str,
        args: &'a [String],
        timeout: Duration,
    ) -> BoxFuture<'a, Result<ProcessOutput, AppError>> {
        Box::pin(async move {
            let mut command = tokio::process::Command::new(program);
            command.args(args).kill_on_drop(true);
            #[cfg(windows)]
            {
                // CREATE_NO_WINDOW: never flash a console for ffmpeg/sherpa.
                command.creation_flags(0x0800_0000);
            }
            let result = tokio::time::timeout(timeout, command.output()).await;
            match result {
                Err(_) => Err(AppError::new(
                    "TRANSCRIPTION_TIMEOUT",
                    "音视频处理超时，请检查网络或稍后重试。",
                )),
                Ok(Err(error)) if error.kind() == std::io::ErrorKind::NotFound => Err(
                    AppError::new("PROCESS_NOT_FOUND", format!("{program} 不可用")),
                ),
                Ok(Err(error)) => Err(AppError::new(
                    "TRANSCRIPTION_MEDIA_FAILED",
                    format!("无法启动 {program}：{error}"),
                )),
                Ok(Ok(output)) => Ok(ProcessOutput {
                    status: output.status.code().unwrap_or(-1),
                    stdout: output.stdout,
                    stderr: String::from_utf8_lossy(&output.stderr).to_string(),
                }),
            }
        })
    }
}

// ---------------------------------------------------------------------------
// ffmpeg / ffprobe adapters
// ---------------------------------------------------------------------------

/// `ffprobe` probe (`-show_entries format=duration:stream=codec_type,codec_name`).
pub struct FfmpegProber {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    timeout: Duration,
    extra_args: Vec<String>,
}

impl FfmpegProber {
    pub fn new(runner: Arc<dyn ProcessRunner>) -> Self {
        Self {
            runner,
            binary: "ffprobe".to_string(),
            timeout: Duration::from_secs(30 * 60),
            extra_args: Vec::new(),
        }
    }
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }
    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }

    async fn run_json(&self, url: &str, entries: &str) -> Result<Value, AppError> {
        self.run_json_with_selection(url, entries, None).await
    }

    async fn run_json_with_selection(
        &self,
        url: &str,
        entries: &str,
        selection: Option<&str>,
    ) -> Result<Value, AppError> {
        let mut args = vec![
            "-v".into(),
            "error".into(),
            "-rw_timeout".into(),
            "20000000".into(),
            "-user_agent".into(),
            TRANSCRIPTION_VIDEO_USER_AGENT.into(),
            "-headers".into(),
            TRANSCRIPTION_VIDEO_REFERER.into(),
        ];
        args.extend(self.extra_args.iter().cloned());
        if let Some(selection) = selection {
            args.extend(["-select_streams".into(), selection.into()]);
        }
        args.extend([
            "-show_entries".into(),
            entries.into(),
            "-of".into(),
            "json".into(),
            url.to_string(),
        ]);
        let output = match self.runner.run(&self.binary, &args, self.timeout).await {
            Ok(output) => output,
            Err(error) if is_missing_binary(&error) => return Err(ffmpeg_required()),
            Err(error) => {
                return Err(process_failed(
                    "TRANSCRIPTION_MEDIA_PROBE_FAILED",
                    "无法读取音视频时间信息。".to_string(),
                    &ProcessOutput {
                        status: -1,
                        stdout: Vec::new(),
                        stderr: error.message,
                    },
                ))
            }
        };
        if output.status != 0 {
            return Err(process_failed(
                "TRANSCRIPTION_MEDIA_PROBE_FAILED",
                "无法读取音视频时间信息。".to_string(),
                &output,
            ));
        }
        serde_json::from_slice(&output.stdout).map_err(|_| {
            AppError::new(
                "TRANSCRIPTION_MEDIA_PROBE_FAILED",
                "FFprobe 返回了无法解析的音视频时间信息。",
            )
        })
    }
}

impl MediaProber for FfmpegProber {
    fn probe<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<MediaInfo, AppError>> {
        Box::pin(async move {
            let json = self
                .run_json(
                    url,
                    "format=duration,start_time:stream=index,codec_type,codec_name,start_time",
                )
                .await?;
            let duration = json
                .get("format")
                .and_then(|format| format.get("duration"))
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|value| value.is_finite())
                .unwrap_or(0.0);
            let format_start = json
                .get("format")
                .and_then(|format| format.get("start_time"))
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|value| value.is_finite());
            let mut info = MediaInfo {
                duration_seconds: duration,
                ..MediaInfo::default()
            };
            let mut audio_start = None;
            let mut video_start = None;
            if let Some(streams) = json.get("streams").and_then(Value::as_array) {
                for stream in streams {
                    let kind = stream
                        .get("codec_type")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let codec = stream
                        .get("codec_name")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let start = stream
                        .get("start_time")
                        .and_then(Value::as_str)
                        .and_then(|value| value.parse::<f64>().ok())
                        .filter(|value| value.is_finite());
                    match kind {
                        "audio" => {
                            info.has_audio = true;
                            audio_start = start.or(audio_start);
                        }
                        "video" => video_start = start.or(video_start),
                        "subtitle" if is_text_subtitle_codec(codec) => {
                            info.text_subtitle_codecs.push(codec.to_string())
                        }
                        _ => {}
                    }
                }
            }
            info.audio_start_seconds = audio_start.or(format_start).unwrap_or(0.0);
            info.video_start_seconds = video_start.or(format_start).unwrap_or(0.0);
            Ok(info)
        })
    }

    fn text_subtitle_streams<'a>(
        &'a self,
        url: &'a str,
    ) -> BoxFuture<'a, Result<Vec<TextSubtitleStream>, AppError>> {
        Box::pin(async move {
            let json = self
                .run_json_with_selection(url, "stream=index,codec_name", Some("s"))
                .await?;
            let mut streams = Vec::new();
            if let Some(items) = json.get("streams").and_then(Value::as_array) {
                for item in items {
                    let index = item.get("index").and_then(Value::as_i64).unwrap_or(-1);
                    let codec = item.get("codec_name").and_then(Value::as_str).unwrap_or("");
                    if index >= 0 && is_text_subtitle_codec(codec) {
                        streams.push(TextSubtitleStream {
                            index,
                            codec: codec.to_string(),
                        });
                    }
                }
            }
            Ok(streams)
        })
    }

    fn start_times<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<(f64, f64), AppError>> {
        Box::pin(async move {
            let json = self
                .run_json(url, "stream=codec_type,start_time:format=start_time")
                .await?;
            let format_start = json
                .get("format")
                .and_then(|format| format.get("start_time"))
                .and_then(Value::as_str)
                .and_then(|value| value.parse::<f64>().ok())
                .filter(|value| value.is_finite());
            let stream_start = |kind: &str| {
                json.get("streams")
                    .and_then(Value::as_array)
                    .and_then(|streams| {
                        streams.iter().find(|stream| {
                            stream.get("codec_type").and_then(Value::as_str) == Some(kind)
                        })
                    })
                    .and_then(|stream| stream.get("start_time"))
                    .and_then(Value::as_str)
                    .and_then(|value| value.parse::<f64>().ok())
                    .filter(|value| value.is_finite())
                    .or(format_start)
                    .unwrap_or(0.0)
            };
            Ok((stream_start("audio"), stream_start("video")))
        })
    }
}

/// Subtitle codecs that carry text (mirrors `TEXT_SUBTITLE_CODECS`).
pub fn is_text_subtitle_codec(codec: &str) -> bool {
    matches!(
        codec,
        "webvtt"
            | "subrip"
            | "srt"
            | "ass"
            | "ssa"
            | "mov_text"
            | "text"
            | "sami"
            | "microdvd"
            | "realtext"
            | "ttml"
    )
}

/// `ffmpeg` audio extraction to mono PCM16.
pub struct FfmpegAudioExtractor {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    timeout: Duration,
    extra_args: Vec<String>,
}

impl FfmpegAudioExtractor {
    pub fn new(runner: Arc<dyn ProcessRunner>) -> Self {
        Self {
            runner,
            binary: "ffmpeg".to_string(),
            timeout: Duration::from_secs(30 * 60),
            extra_args: Vec::new(),
        }
    }
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }
    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }
}

impl AudioExtractor for FfmpegAudioExtractor {
    fn extract<'a>(
        &'a self,
        url: &'a str,
        start_seconds: f64,
        duration_seconds: f64,
        sample_rate: u32,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<PathBuf, AppError>> {
        Box::pin(async move {
            let mut args = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];
            args.extend(media_input_args(url));
            args.extend(self.extra_args.iter().cloned());
            args.extend([
                "-ss".into(),
                format!("{start_seconds}"),
                "-t".into(),
                format!("{duration_seconds}"),
                "-i".into(),
                url.to_string(),
                "-vn".into(),
                "-sn".into(),
                "-dn".into(),
                "-af".into(),
                "asetpts=PTS-STARTPTS".into(),
                "-ac".into(),
                "1".into(),
                "-ar".into(),
                sample_rate.to_string(),
                "-f".into(),
                "s16le".into(),
                "-acodec".into(),
                "pcm_s16le".into(),
                "-y".into(),
                output.to_string_lossy().to_string(),
            ]);
            let result = self.runner.run(&self.binary, &args, self.timeout).await;
            let output_result = match result {
                Ok(process) if process.status == 0 => Ok(process),
                Ok(process) => Err(process_failed(
                    "TRANSCRIPTION_MEDIA_FAILED",
                    "无法提取音频。".to_string(),
                    &process,
                )),
                Err(error) if is_missing_binary(&error) => Err(ffmpeg_required()),
                Err(error) => Err(error),
            };
            output_result?;
            Ok(output.to_path_buf())
        })
    }
}

/// `ffmpeg` embedded subtitle extraction (first text track → WebVTT).
pub struct FfmpegSubtitleExtractor {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    timeout: Duration,
    extra_args: Vec<String>,
}

impl FfmpegSubtitleExtractor {
    pub fn new(runner: Arc<dyn ProcessRunner>) -> Self {
        Self {
            runner,
            binary: "ffmpeg".to_string(),
            timeout: Duration::from_secs(30 * 60),
            extra_args: Vec::new(),
        }
    }
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }
    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }
}

impl FfmpegSubtitleExtractor {
    async fn run_extract(&self, url: &str, stream: &str) -> Result<ProcessOutput, AppError> {
        let mut args = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];
        args.extend(media_input_args(url));
        args.extend(self.extra_args.iter().cloned());
        args.extend([
            "-i".into(),
            url.to_string(),
            "-map".into(),
            stream.to_string(),
            "-f".into(),
            "webvtt".into(),
        ]);
        args.push("pipe:1".into());
        match self.runner.run(&self.binary, &args, self.timeout).await {
            Ok(process) if process.status == 0 => Ok(process),
            Ok(process) => Err(process_failed(
                "TRANSCRIPTION_SUBTITLE_FAILED",
                "提取视频字幕失败。".to_string(),
                &process,
            )),
            Err(error) if is_missing_binary(&error) => Err(ffmpeg_required()),
            Err(error) => Err(error),
        }
    }
}

impl SubtitleExtractor for FfmpegSubtitleExtractor {
    fn extract<'a>(
        &'a self,
        url: &'a str,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<Option<PathBuf>, AppError>> {
        Box::pin(async move {
            // Keep the original file-output API for non-orchestration callers.
            let mut args = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];
            args.extend(media_input_args(url));
            args.extend(self.extra_args.iter().cloned());
            args.extend([
                "-i".into(),
                url.to_string(),
                "-map".into(),
                "0:s:0".into(),
                "-f".into(),
                "webvtt".into(),
                "-y".into(),
                output.to_string_lossy().to_string(),
            ]);
            match self.runner.run(&self.binary, &args, self.timeout).await {
                Ok(process) if process.status == 0 => Ok(Some(output.to_path_buf())),
                Ok(process) => Err(process_failed(
                    "TRANSCRIPTION_SUBTITLE_FAILED",
                    "提取视频字幕失败。".to_string(),
                    &process,
                )),
                Err(error) if is_missing_binary(&error) => Err(ffmpeg_required()),
                Err(error) => Err(error),
            }
        })
    }

    fn extract_stream<'a>(
        &'a self,
        url: &'a str,
        stream_index: i64,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<Option<PathBuf>, AppError>> {
        Box::pin(async move {
            let process = self.run_extract(url, &format!("0:{stream_index}")).await?;
            tokio::fs::write(output, &process.stdout)
                .await
                .map_err(|error| {
                    AppError::new(
                        "TRANSCRIPTION_SUBTITLE_FAILED",
                        format!("保存视频字幕失败：{error}"),
                    )
                })?;
            Ok(Some(output.to_path_buf()))
        })
    }
}

/// `ffmpeg` single-frame grab (optionally cropped to the subtitle band).
pub struct FfmpegFrameExtractor {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    timeout: Duration,
    extra_args: Vec<String>,
}

impl FfmpegFrameExtractor {
    pub fn new(runner: Arc<dyn ProcessRunner>) -> Self {
        Self {
            runner,
            binary: "ffmpeg".to_string(),
            timeout: Duration::from_secs(30 * 60),
            extra_args: Vec::new(),
        }
    }
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }
    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }
}

impl FrameExtractor for FfmpegFrameExtractor {
    fn frame<'a>(
        &'a self,
        url: &'a str,
        time_seconds: f64,
        crop: Option<FrameCrop>,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<PathBuf, AppError>> {
        Box::pin(async move {
            let mut args = vec!["-hide_banner".into(), "-loglevel".into(), "error".into()];
            args.extend(media_input_args(url));
            args.extend(self.extra_args.iter().cloned());
            args.extend([
                "-ss".into(),
                format!("{time_seconds}"),
                "-i".into(),
                url.to_string(),
                "-frames:v".into(),
                "1".into(),
            ]);
            if let Some(crop) = crop {
                args.push("-vf".into());
                args.push(crop.filter.to_string());
            }
            args.extend([
                // Some H.264 sources use non-full-range YUV, which newer ffmpeg
                // rejects by default. Decoding them as unofficial is safe here:
                // we only need pixels for OCR, not a standards compliance check.
                "-strict".into(),
                "unofficial".into(),
                "-vcodec".into(),
                "mjpeg".into(),
                "-q:v".into(),
                "5".into(),
                "-y".into(),
                output.to_string_lossy().to_string(),
            ]);
            match self.runner.run(&self.binary, &args, self.timeout).await {
                Ok(process) if process.status == 0 => Ok(output.to_path_buf()),
                Ok(process) => Err(process_failed(
                    "TRANSCRIPTION_MEDIA_FAILED",
                    "无法截取视频帧。".to_string(),
                    &process,
                )),
                Err(error) if is_missing_binary(&error) => Err(ffmpeg_required()),
                Err(error) => Err(error),
            }
        })
    }

    fn signature<'a>(
        &'a self,
        frame: &'a Path,
        output: &'a Path,
    ) -> BoxFuture<'a, Result<Option<Vec<u8>>, AppError>> {
        Box::pin(async move {
            let args = vec![
                "-hide_banner".into(),
                "-loglevel".into(),
                "error".into(),
                "-i".into(),
                frame.to_string_lossy().to_string(),
                "-vf".into(),
                "scale=320:96,format=gray,lut=y='if(gte(val,215),255,0)'".into(),
                "-frames:v".into(),
                "1".into(),
                "-f".into(),
                "rawvideo".into(),
                "-y".into(),
                output.to_string_lossy().to_string(),
            ];
            match self.runner.run(&self.binary, &args, self.timeout).await {
                Ok(process) if process.status == 0 => {}
                Ok(_process) => {
                    return Err(process_failed(
                        "TRANSCRIPTION_MEDIA_FAILED",
                        "无法生成字幕帧指纹。".to_string(),
                        &_process,
                    ))
                }
                Err(error) if is_missing_binary(&error) => return Err(ffmpeg_required()),
                Err(error) => return Err(error),
            };
            let bytes = tokio::fs::read(output).await.map_err(|error| {
                AppError::new(
                    "TRANSCRIPTION_MEDIA_FAILED",
                    format!("无法读取字幕帧指纹：{error}"),
                )
            })?;
            Ok(Some(bytes))
        })
    }
}

// ---------------------------------------------------------------------------
// sherpa-onnx (SenseVoice) adapter
// ---------------------------------------------------------------------------

/// SenseVoice recognition through the `sherpa-onnx` offline CLI.
///
/// Flags and JSON-lines stdout follow the official `sherpa-onnx-offline`
/// SenseVoice example. Raw PCM16 is wrapped in a mono 16 kHz WAV because the
/// CLI accepts wave files, not headerless `s16le`. Extra flags remain
/// configurable for sidecar builds; a future `sherpa-rs` adapter can replace
/// this implementation without changing the trait.
pub struct SherpaTranscriber {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    model_directory: PathBuf,
    threads: u32,
    extra_args: Vec<String>,
    timeout: Duration,
}

impl SherpaTranscriber {
    pub fn new(runner: Arc<dyn ProcessRunner>, model_directory: impl Into<PathBuf>) -> Self {
        Self {
            runner,
            binary: "sherpa-onnx-offline".to_string(),
            model_directory: model_directory.into(),
            threads: default_asr_threads(),
            extra_args: Vec::new(),
            timeout: Duration::from_secs(300),
        }
    }
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }
    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }
    pub fn with_threads(mut self, threads: u32) -> Self {
        self.threads = threads;
        self
    }
}

/// Wrap headerless little-endian PCM16 in the WAV container expected by the CLI.
pub(crate) fn pcm16_wav(pcm: &[u8], sample_rate: u32) -> Result<Vec<u8>, AppError> {
    if pcm.len() % 2 != 0 {
        return Err(AppError::new(
            "TRANSCRIPTION_AUDIO_INVALID",
            "FFmpeg 返回了不完整的音频采样。",
        ));
    }
    let data_len = u32::try_from(pcm.len())
        .map_err(|_| AppError::new("TRANSCRIPTION_AUDIO_INVALID", "音频窗口过大。"))?;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36u32.saturating_add(data_len)).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(pcm);
    Ok(wav)
}

/// Official CLI output is diagnostic text plus one JSON object per input file.
/// Only the `text` field is recognition output; timing comes from our windows.
pub fn parse_sherpa_stdout(stdout: &[u8]) -> Result<String, AppError> {
    let texts = parse_sherpa_stdout_lines(stdout)?
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>();
    if texts.is_empty() {
        return Err(AppError::new(
            "TRANSCRIPTION_AUDIO_INVALID",
            "语音识别没有返回有效文本。",
        ));
    }
    Ok(texts.join("\n"))
}

/// One text entry per input WAV, in the same order as the CLI arguments.
pub fn parse_sherpa_stdout_lines(stdout: &[u8]) -> Result<Vec<String>, AppError> {
    let text = String::from_utf8_lossy(stdout);
    let mut recognized = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let value: Value = serde_json::from_str(trimmed)
            .map_err(|_| AppError::new("TRANSCRIPTION_AUDIO_INVALID", "语音识别结果无法解析。"))?;
        if let Some(value) = value.get("text").and_then(Value::as_str) {
            recognized.push(value.trim().to_string());
        }
    }
    Ok(recognized)
}

impl SherpaTranscriber {
    async fn prepare_wav(&self, audio: &Path) -> Result<PathBuf, AppError> {
        let pcm = tokio::fs::read(audio).await.map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_AUDIO_INVALID",
                format!("无法读取音频窗口：{error}"),
            )
        })?;
        let wav = pcm16_wav(&pcm, TRANSCRIPTION_SAMPLE_RATE)?;
        let wav_path = audio.with_extension("mylike.wav");
        tokio::fs::write(&wav_path, wav).await.map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_AUDIO_INVALID",
                format!("无法写入音频窗口：{error}"),
            )
        })?;
        Ok(wav_path)
    }

    fn base_args(&self, language: Option<&str>) -> Vec<String> {
        let mut args = vec![
            format!(
                "--sense-voice-model={}",
                self.model_directory.join("model.int8.onnx").display()
            ),
            format!("--sense-voice-language={}", language.unwrap_or("auto")),
            "--sense-voice-use-itn=1".into(),
            format!(
                "--tokens={}",
                self.model_directory.join("tokens.txt").display()
            ),
            format!("--num-threads={}", self.threads),
        ];
        args.extend(self.extra_args.iter().cloned());
        args
    }
}

impl Transcriber for SherpaTranscriber {
    fn transcribe<'a>(
        &'a self,
        audio: &'a Path,
        language: Option<&'a str>,
    ) -> BoxFuture<'a, Result<String, AppError>> {
        Box::pin(async move {
            let mut results = self
                .transcribe_batch(std::slice::from_ref(&audio.to_path_buf()), language)
                .await;
            results.remove(0)
        })
    }

    fn transcribe_batch<'a>(
        &'a self,
        audios: &'a [PathBuf],
        language: Option<&'a str>,
    ) -> BoxFuture<'a, Vec<Result<String, AppError>>> {
        Box::pin(async move {
            if audios.is_empty() {
                return Vec::new();
            }
            let mut wav_paths = Vec::with_capacity(audios.len());
            for audio in audios {
                match self.prepare_wav(audio).await {
                    Ok(path) => wav_paths.push(path),
                    Err(error) => {
                        for path in &wav_paths {
                            let _ = tokio::fs::remove_file(path).await;
                        }
                        return vec![Err(error); audios.len()];
                    }
                }
            }
            let concurrency = default_asr_concurrency();
            // concurrency=1 means one process for the whole batch (the proven
            // baseline), not one process per WAV. Larger values explicitly
            // split the batch and are diagnostic-only because they change text.
            let group_size = if concurrency == 1 {
                wav_paths.len()
            } else {
                concurrency
            };
            let groups = wav_paths
                .chunks(group_size)
                .map(|group| {
                    let mut args = self.base_args(language);
                    args.extend(group.iter().map(|path| path.to_string_lossy().to_string()));
                    (self.binary.clone(), args)
                })
                .collect::<Vec<_>>();
            let mut group_handles = Vec::new();
            for (binary, args) in groups {
                let runner = self.runner.clone();
                let timeout = self.timeout;
                group_handles.push(tokio::spawn(async move {
                    match runner.run(&binary, &args, timeout).await {
                        Ok(process) if process.status == 0 => {
                            parse_sherpa_stdout_lines(&process.stdout)
                        }
                        Ok(process) => Err(process_failed(
                            "TRANSCRIPTION_AUDIO_INVALID",
                            "语音识别失败。".to_string(),
                            &process,
                        )),
                        Err(error) if is_missing_binary(&error) => Err(AppError::new(
                            "TRANSCRIPTION_MODEL_LOAD_FAILED",
                            "无法加载本机语音识别模型。",
                        )),
                        Err(error) => Err(error),
                    }
                }));
            }
            let mut group_results = Vec::with_capacity(group_handles.len());
            for handle in group_handles {
                group_results.push(match handle.await {
                    Ok(result) => result,
                    Err(error) => Err(AppError::new(
                        "TRANSCRIPTION_AUDIO_INVALID",
                        format!("语音识别任务失败：{error}"),
                    )),
                });
            }
            for path in &wav_paths {
                let _ = tokio::fs::remove_file(path).await;
            }
            let mut results: Vec<Result<String, AppError>> = Vec::with_capacity(audios.len());
            for result in group_results {
                match result {
                    Ok(texts) => results.extend(texts.into_iter().map(Ok)),
                    Err(error) => return vec![Err(error); audios.len()],
                }
            }
            while results.len() < audios.len() {
                results.push(Err(AppError::new(
                    "TRANSCRIPTION_AUDIO_INVALID",
                    "语音识别没有返回有效文本。",
                )));
            }
            results.truncate(audios.len());
            results
        })
    }
}

/// Stateless factory used by the orchestration service so a changed model
/// directory creates a fresh CLI adapter while completed transcripts stay cached.
pub struct SherpaTranscriberFactory {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    threads: u32,
    extra_args: Vec<String>,
}

impl SherpaTranscriberFactory {
    pub fn new(runner: Arc<dyn ProcessRunner>) -> Self {
        Self {
            runner,
            binary: "sherpa-onnx-offline".to_string(),
            threads: default_asr_threads(),
            extra_args: Vec::new(),
        }
    }
    pub fn with_binary(mut self, binary: impl Into<String>) -> Self {
        self.binary = binary.into();
        self
    }
    pub fn with_threads(mut self, threads: u32) -> Self {
        self.threads = threads;
        self
    }
    pub fn with_extra_args(mut self, args: Vec<String>) -> Self {
        self.extra_args = args;
        self
    }
}

impl crate::video_transcription::TranscriberFactory for SherpaTranscriberFactory {
    fn create(&self, model_directory: &Path) -> Arc<dyn Transcriber> {
        Arc::new(
            SherpaTranscriber::new(self.runner.clone(), model_directory.to_path_buf())
                .with_binary(self.binary.clone())
                .with_threads(self.threads)
                .with_extra_args(self.extra_args.clone()),
        )
    }
}

// ---------------------------------------------------------------------------
// OCR adapter
// ---------------------------------------------------------------------------

/// Subtitle OCR through an external CLI.
///
/// JSON contract (stdout): `[{"text": "...", "confidence": 0.97,
/// "bbox": {"x0": .., "y0": .., "x1": .., "y1": ..}}]`. `confidence` is
/// normalized to 0..1 here; a CLI that reports 0..100 is detected by the value
/// range and scaled, matching the TS engines' mixed scales.
pub struct CommandOcrEngine {
    runner: Arc<dyn ProcessRunner>,
    binary: String,
    args: Vec<String>,
    timeout: Duration,
}

impl CommandOcrEngine {
    pub fn new(
        runner: Arc<dyn ProcessRunner>,
        binary: impl Into<String>,
        args: Vec<String>,
    ) -> Self {
        Self {
            runner,
            binary: binary.into(),
            args,
            timeout: Duration::from_secs(60),
        }
    }
}

impl OcrEngine for CommandOcrEngine {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        _frame_width: u32,
        _frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        Box::pin(async move {
            let mut args = self.args.clone();
            args.push(frame.to_string_lossy().to_string());
            let output = match self.runner.run(&self.binary, &args, self.timeout).await {
                Ok(output) => output,
                Err(error) if is_missing_binary(&error) => {
                    return Err(AppError::new(
                        "TRANSCRIPTION_OCR_LOAD_FAILED",
                        "无法加载本机字幕识别模型。",
                    ))
                }
                Err(error) => return Err(error),
            };
            if output.status != 0 {
                return Err(process_failed(
                    "TRANSCRIPTION_OCR_LOAD_FAILED",
                    "无法加载本机字幕识别模型。".to_string(),
                    &output,
                ));
            }
            let json: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
                AppError::new(
                    "TRANSCRIPTION_OCR_LOAD_FAILED",
                    "字幕识别模型返回了无法解析的结果。",
                )
            })?;
            let items = json
                .as_array()
                .cloned()
                .or_else(|| json.get("blocks").and_then(Value::as_array).cloned())
                .ok_or_else(|| {
                    AppError::new(
                        "TRANSCRIPTION_OCR_LOAD_FAILED",
                        "字幕识别模型返回了无法解析的结果。",
                    )
                })?;
            let mut blocks = Vec::with_capacity(items.len());
            for item in items {
                let Some(text) = item.get("text").and_then(Value::as_str) else {
                    continue;
                };
                let bbox = item.get("bbox");
                let number = |key: &str| -> f64 {
                    bbox.and_then(|bbox| bbox.get(key))
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                };
                let mut confidence = item
                    .get("confidence")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                if confidence > 1.0 {
                    confidence /= 100.0;
                }
                blocks.push(SubtitleOcrBlock {
                    text: text.to_string(),
                    confidence,
                    bbox: crate::transcription::BoundingBox {
                        x0: number("x0"),
                        y0: number("y0"),
                        x1: number("x1"),
                        y1: number("y1"),
                    },
                });
            }
            Ok(blocks)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    struct ScriptedRunner {
        outputs: Mutex<Vec<Result<ProcessOutput, AppError>>>,
        calls: Mutex<Vec<(String, Vec<String>)>>,
    }

    impl ScriptedRunner {
        fn new(outputs: Vec<Result<ProcessOutput, AppError>>) -> Self {
            Self {
                outputs: Mutex::new(outputs),
                calls: Mutex::new(Vec::new()),
            }
        }
    }

    impl ProcessRunner for ScriptedRunner {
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
            let mut outputs = self.outputs.lock().unwrap();
            let output = if outputs.len() > 1 {
                outputs.remove(0)
            } else {
                outputs
                    .first()
                    .cloned()
                    .unwrap_or_else(|| Err(AppError::new("PROCESS_NOT_FOUND", "not scripted")))
            };
            Box::pin(async move { output })
        }
    }

    #[tokio::test]
    async fn probe_reads_duration_audio_and_text_subtitles() {
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: br#"{"format":{"duration":"143.616"},"streams":[{"codec_type":"video","codec_name":"h264"},{"codec_type":"audio","codec_name":"aac"},{"codec_type":"subtitle","codec_name":"webvtt"},{"codec_type":"subtitle","codec_name":"hdmv_pgs_subtitle"}]}"#.to_vec(),
            stderr: String::new(),
        })]));
        let info = FfmpegProber::new(runner)
            .probe("https://v26-web.douyinvod.com/a.mp4")
            .await
            .unwrap();
        assert!((info.duration_seconds - 143.616).abs() < 1e-6);
        assert!(info.has_audio);
        assert_eq!(info.text_subtitle_codecs, vec!["webvtt".to_string()]);
    }

    #[tokio::test]
    async fn a_missing_ffmpeg_binary_reports_the_ts_error_code() {
        let runner = Arc::new(ScriptedRunner::new(vec![Err(AppError::new(
            "PROCESS_NOT_FOUND",
            "ffprobe 不可用",
        ))]));
        let error = FfmpegProber::new(runner)
            .probe("https://v26-web.douyinvod.com/a.mp4")
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_FFMPEG_REQUIRED");
    }

    #[tokio::test]
    async fn ocr_engine_parses_the_json_contract_and_normalizes_confidence() {
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout:
                r#"[{"text":"字幕内容","confidence":97,"bbox":{"x0":10,"y0":20,"x1":30,"y1":40}}]"#
                    .as_bytes()
                    .to_vec(),
            stderr: String::new(),
        })]));
        let blocks = CommandOcrEngine::new(runner, "mylike-ocr", vec!["--json".into()])
            .recognize(Path::new("frame.jpg"), 1280, 720)
            .await
            .unwrap();
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].text, "字幕内容");
        assert!((blocks[0].confidence - 0.97).abs() < 1e-9);
        assert_eq!(blocks[0].bbox.y1, 40.0);
    }

    #[tokio::test]
    async fn ocr_engine_rejects_a_valid_json_value_with_the_wrong_shape() {
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: br#"{"unexpected":true}"#.to_vec(),
            stderr: String::new(),
        })]));
        let error = CommandOcrEngine::new(runner, "mylike-ocr", vec![])
            .recognize(Path::new("frame.jpg"), 1280, 720)
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_LOAD_FAILED");
    }

    #[tokio::test]
    async fn ffmpeg_frame_allows_non_full_range_yuv_sources() {
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: Vec::new(),
            stderr: String::new(),
        })]));
        FfmpegFrameExtractor::new(runner.clone())
            .frame(
                "https://example.com/video.mp4",
                1.0,
                Some(FrameCrop {
                    filter: TRANSCRIPTION_SUBTITLE_CROP_FILTER,
                }),
                Path::new("frame.jpg"),
            )
            .await
            .unwrap();
        let calls = runner.calls.lock().unwrap();
        let args = &calls[0].1;
        let strict = args.iter().position(|arg| arg == "-strict").unwrap();
        assert_eq!(args[strict + 1], "unofficial");
        assert!(!args.iter().any(|arg| arg == "-strict_std_compliance"));
    }

    #[tokio::test]
    async fn sherpa_batch_loads_once_and_keeps_window_order() {
        let temp = tempfile::tempdir().unwrap();
        let first = temp.path().join("first.pcm");
        let second = temp.path().join("second.pcm");
        std::fs::write(&first, [0u8; 64]).unwrap();
        std::fs::write(&second, [0u8; 64]).unwrap();
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: b"{\"text\":\"first\"}\n{\"text\":\"second\"}\n".to_vec(),
            stderr: String::new(),
        })]));
        let recognizer = SherpaTranscriber::new(runner.clone(), temp.path());
        let results = recognizer.transcribe_batch(&[first, second], None).await;
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].as_deref().unwrap(), "first");
        assert_eq!(results[1].as_deref().unwrap(), "second");
        let calls = runner.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert!(calls[0]
            .1
            .iter()
            .any(|arg| arg.ends_with("first.mylike.wav")));
        assert!(calls[0]
            .1
            .iter()
            .any(|arg| arg.ends_with("second.mylike.wav")));
    }

    #[tokio::test]
    async fn sherpa_default_batch_uses_one_process_for_all_six_windows() {
        let temp = tempfile::tempdir().unwrap();
        let mut audios = Vec::new();
        for index in 0..6 {
            let path = temp.path().join(format!("window-{index}.pcm"));
            std::fs::write(&path, [0u8; 64]).unwrap();
            audios.push(path);
        }
        let stdout = (0..6)
            .map(|index| format!("{{\"text\":\"window-{index}\"}}\n"))
            .collect::<String>();
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: stdout.into_bytes(),
            stderr: String::new(),
        })]));
        let results = SherpaTranscriber::new(runner.clone(), temp.path())
            .transcribe_batch(&audios, None)
            .await;
        assert_eq!(
            results
                .into_iter()
                .map(|result| result.unwrap())
                .collect::<Vec<_>>(),
            (0..6)
                .map(|index| format!("window-{index}"))
                .collect::<Vec<_>>()
        );
        let calls = runner.calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0]
                .1
                .iter()
                .filter(|arg| arg.ends_with(".mylike.wav"))
                .count(),
            6
        );
    }

    #[tokio::test]
    async fn sherpa_cli_wraps_pcm_and_parses_official_json_lines() {
        let temp = tempfile::tempdir().unwrap();
        let pcm = temp.path().join("window.pcm");
        std::fs::write(&pcm, [0u8, 0, 64, 0]).unwrap();
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: b"diagnostic\n{\"lang\":\"<|zh|>\",\"text\":\"\xe5\xbc\x80\xe9\xa5\xad\xe6\x97\xb6\xe9\x97\xb4\"}\n----\n".to_vec(),
            stderr: String::new(),
        })]));
        let text = SherpaTranscriber::new(runner.clone(), temp.path())
            .transcribe(&pcm, None)
            .await
            .unwrap();
        assert_eq!(text, "开饭时间");
        let calls = runner.calls.lock().unwrap();
        let args = &calls[0].1;
        assert!(args.iter().any(|arg| arg == "--sense-voice-use-itn=1"));
        assert!(args.iter().any(|arg| arg == "--sense-voice-language=auto"));
        assert!(args.last().unwrap().ends_with(".mylike.wav"));
        assert!(!temp.path().join("window.mylike.wav").exists());
        let wav = pcm16_wav(&[0, 128, 0, 0], 16_000).unwrap();
        assert_eq!(&wav[..4], b"RIFF");
        // The extraction pipeline is mono PCM16; the WAV header must describe
        // the actual samples rather than claiming stereo.
        assert_eq!(&wav[22..24], &1u16.to_le_bytes());
        assert_eq!(&wav[24..28], &16_000u32.to_le_bytes());
    }

    #[tokio::test]
    async fn ffmpeg_audio_arguments_match_the_ts_network_and_pcm_contract() {
        let runner = Arc::new(ScriptedRunner::new(vec![Ok(ProcessOutput {
            status: 0,
            stdout: Vec::new(),
            stderr: String::new(),
        })]));
        FfmpegAudioExtractor::new(runner.clone())
            .extract(
                "https://v26-web.douyinvod.com/a.mp4",
                22.5,
                30.0,
                16_000,
                Path::new("window.pcm"),
            )
            .await
            .unwrap();
        let calls = runner.calls.lock().unwrap();
        let args = &calls[0].1;
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-rw_timeout", "20000000"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-user_agent", TRANSCRIPTION_VIDEO_USER_AGENT]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["-headers", TRANSCRIPTION_VIDEO_REFERER]));
        assert!(args.windows(2).any(|pair| pair == ["-ss", "22.5"]));
        assert!(args.windows(2).any(|pair| pair == ["-t", "30"]));
        assert!(args.windows(2).any(|pair| pair == ["-acodec", "pcm_s16le"]));
    }

    #[tokio::test]
    async fn a_missing_ocr_binary_degrades_to_the_load_error() {
        let runner = Arc::new(ScriptedRunner::new(vec![Err(AppError::new(
            "PROCESS_NOT_FOUND",
            "mylike-ocr 不可用",
        ))]));
        let error = CommandOcrEngine::new(runner, "mylike-ocr", Vec::new())
            .recognize(Path::new("frame.jpg"), 1280, 720)
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_LOAD_FAILED");
    }
}
