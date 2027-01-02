//! Orchestration port of `src/main/video-transcription.ts` (1181 lines).
//!
//! Native engines stay behind [`crate::transcription_engine`] traits. The
//! shipped configuration uses ffmpeg/ffprobe and the `sherpa-onnx-offline`
//! CLI; OCR is optional, so a missing OCR engine degrades to speech only.
//!
//! Fidelity boundaries:
//! * TS reads one dual-pipe ffmpeg stream. This port extracts bounded PCM
//!   windows and 1 fps JPEG frames through [`AudioExtractor`]/[`FrameExtractor`],
//!   which is slower but keeps the same 30s/8s windows, 10s previews, ordering,
//!   checkpoint coordinates and reconcile input.
//! * Cache keys, the 200-result/50-partial caps, v13 cache semantics and the
//!   60-second idle model release match TS.
//! * Recognition timing comes from the window plan, never from engine timestamps.

use crate::traits::{Clock, EventSink};
use crate::transcription::{
    TimedSpeechChunk, TimedSubtitleCue, TimedTranscriptSegment, TranscriptionCheckpoint,
    TranscriptionPhase, TranscriptionProgress, TranscriptionResult,
    TRANSCRIPTION_CHUNK_OVERLAP_SECONDS, TRANSCRIPTION_CHUNK_SECONDS,
    TRANSCRIPTION_PREVIEW_SECONDS,
};
use crate::transcription_engine::{
    AudioExtractor, FrameCrop, FrameExtractor, MediaProber, SubtitleExtractor, Transcriber,
    TRANSCRIPTION_SAMPLE_RATE, TRANSCRIPTION_SUBTITLE_CROP_FILTER,
};
use crate::transcription_reconcile::{
    append_transcript_text, merge_transcript_timeline, reconcile_subtitle_cues_timed,
    select_subtitle_ocr_line, MergeTranscriptOptions, SubtitleOcrOptions, TranscriptChunk,
    SUBTITLE_BAND_MAX_CENTER_Y, SUBTITLE_BAND_MIN_CENTER_Y,
};
use mylike_core::{media_url_expired, safe_media_url, uuid_v4, AppError};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const TRANSCRIPTION_CACHE_VERSION: &str = "subtitle-ocr-sensevoice-v13";
pub const MODEL_IDLE_RELEASE: Duration = Duration::from_secs(60);
pub const TRANSCRIPTION_PROGRESS_CHANNEL: &str = "mylike:transcription-progress";
/// Named log file shared with `application.ts`'s `VideoTranscriber` callbacks.
pub const VIDEO_TRANSCRIPTION_LOG: &str = "video-transcription.log";
const RESULT_CACHE_LIMIT: usize = 200;
const PARTIAL_CACHE_LIMIT: usize = 50;
const SUBTITLE_CHANGE_RATIO: f64 = 0.003;
const SUBTITLE_REFRESH_FRAMES: i64 = 5;
const BYTES_PER_SECOND: usize = TRANSCRIPTION_SAMPLE_RATE as usize * 2;

/// Creates a recognizer for the currently configured model directory.
pub trait TranscriberFactory: Send + Sync {
    fn create(&self, model_directory: &Path) -> Arc<dyn Transcriber>;
}

#[derive(Default)]
struct CacheState {
    results: VecDeque<(String, TranscriptionResult)>,
    partials: VecDeque<(String, TranscriptionCheckpoint)>,
    loaded_directory: Option<PathBuf>,
    loaded: Option<Arc<dyn Transcriber>>,
}

type SharedTranscriptionResult = Result<TranscriptionResult, Arc<AppError>>;

struct InflightEntry {
    request_id: u64,
    sender: Arc<tokio::sync::watch::Sender<Option<SharedTranscriptionResult>>>,
}

/// Removes an owner's in-flight slot even if its future is dropped/cancelled.
struct InflightGuard {
    inner: Arc<Inner>,
    key: String,
    request_id: u64,
    sender: Arc<tokio::sync::watch::Sender<Option<SharedTranscriptionResult>>>,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        let mut inflight = self
            .inner
            .inflight
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if inflight
            .get(&self.key)
            .is_some_and(|entry| entry.request_id == self.request_id)
        {
            inflight.remove(&self.key);
        }
        drop(inflight);
        self.inner.active.fetch_sub(1, Ordering::SeqCst);
        if let Ok(mut slot) = self.inner.active_token.lock() {
            if slot
                .as_ref()
                .is_some_and(|(current, _)| *current == self.request_id)
            {
                *slot = None;
            }
        }
    }
}

struct Inner {
    sink: Arc<dyn EventSink>,
    clock: Arc<dyn Clock>,
    prober: Arc<dyn MediaProber>,
    audio: Arc<dyn AudioExtractor>,
    subtitles: Arc<dyn SubtitleExtractor>,
    frames: Arc<dyn FrameExtractor>,
    factory: Arc<dyn TranscriberFactory>,
    ocr: Option<Arc<dyn crate::transcription_engine::OcrEngine>>,
    idle_release: Duration,
    queue: tokio::sync::Mutex<()>,
    state: Mutex<CacheState>,
    inflight: Mutex<HashMap<String, InflightEntry>>,
    active: AtomicUsize,
    generation: AtomicU64,
    active_token: Mutex<Option<(u64, crate::task::CancelToken)>>,
}

enum RequestEntry {
    Owner {
        token: crate::task::CancelToken,
        guard: InflightGuard,
    },
    Waiter(tokio::sync::watch::Receiver<Option<SharedTranscriptionResult>>),
}

/// Stateful transcription service: same-key requests share one run, newer
/// different-key requests cancel older work, runs are serialized, and completed
/// results/interrupted checkpoints are cached in memory.
pub struct VideoTranscriber {
    inner: Arc<Inner>,
}

impl VideoTranscriber {
    pub fn new(
        sink: Arc<dyn EventSink>,
        clock: Arc<dyn Clock>,
        prober: Arc<dyn MediaProber>,
        audio: Arc<dyn AudioExtractor>,
        subtitles: Arc<dyn SubtitleExtractor>,
        frames: Arc<dyn FrameExtractor>,
        factory: Arc<dyn TranscriberFactory>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                sink,
                clock,
                prober,
                audio,
                subtitles,
                frames,
                factory,
                ocr: None,
                idle_release: MODEL_IDLE_RELEASE,
                queue: tokio::sync::Mutex::new(()),
                state: Mutex::new(CacheState::default()),
                inflight: Mutex::new(HashMap::new()),
                active: AtomicUsize::new(0),
                generation: AtomicU64::new(0),
                active_token: Mutex::new(None),
            }),
        }
    }

    pub fn with_ocr(mut self, ocr: Arc<dyn crate::transcription_engine::OcrEngine>) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("service not shared")
            .ocr = Some(ocr);
        self
    }

    pub fn with_idle_release(mut self, idle_release: Duration) -> Self {
        Arc::get_mut(&mut self.inner)
            .expect("service not shared")
            .idle_release = idle_release;
        self
    }

    fn cache_key(account_id: &str, work_id: &str, max_seconds: Option<f64>) -> String {
        match max_seconds {
            Some(limit) => {
                format!("{TRANSCRIPTION_CACHE_VERSION}:{account_id}:{work_id}:limit={limit}")
            }
            None => format!("{TRANSCRIPTION_CACHE_VERSION}:{account_id}:{work_id}"),
        }
    }

    fn cached(&self, key: &str) -> Option<TranscriptionResult> {
        let cached = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .results
            .iter()
            .find(|(candidate, _)| candidate == key)
            .map(|(_, result)| result.clone());
        if cached.is_some() {
            self.trace(&format!("cache-hit {key}"));
        }
        cached
    }

    fn trace(&self, message: &str) {
        if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
            eprintln!("[transcription] {message}");
        }
    }

    fn save_partial(&self, key: &str, checkpoint: TranscriptionCheckpoint) {
        let mut state = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
        state.partials.retain(|(candidate, _)| candidate != key);
        self.trace(&format!(
            "checkpoint {key} resume={} preview={} chunks={} cues={}",
            checkpoint.resume_seconds,
            checkpoint.preview_seconds,
            checkpoint.speech_chunks.len(),
            checkpoint.subtitle_cues.len(),
        ));
        state.partials.push_back((key.to_string(), checkpoint));
        while state.partials.len() > PARTIAL_CACHE_LIMIT {
            state.partials.pop_front();
        }
    }

    fn save_result(&self, key: &str, result: &TranscriptionResult) {
        let mut state = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
        state.results.retain(|(candidate, _)| candidate != key);
        state.results.push_back((key.to_string(), result.clone()));
        while state.results.len() > RESULT_CACHE_LIMIT {
            state.results.pop_front();
        }
        state.partials.retain(|(candidate, _)| candidate != key);
        self.trace(&format!(
            "cache-store {key} segments={}",
            result.segments.len()
        ));
    }

    fn resume(&self, key: &str) -> Option<TranscriptionCheckpoint> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .partials
            .iter()
            .find(|(candidate, _)| candidate == key)
            .map(|(_, checkpoint)| checkpoint.clone())
    }

    fn begin_request(&self, key: &str) -> RequestEntry {
        let mut inflight = self
            .inner
            .inflight
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(entry) = inflight.get(key) {
            return RequestEntry::Waiter(entry.sender.subscribe());
        }
        let request_id = self.note_activity();
        let token = crate::task::CancelToken::new();
        if let Some((_, previous)) = self
            .inner
            .active_token
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .replace((request_id, token.clone()))
        {
            previous.cancel();
        }
        let (sender, _receiver) = tokio::sync::watch::channel(None);
        let sender = Arc::new(sender);
        inflight.insert(
            key.to_string(),
            InflightEntry {
                request_id,
                sender: sender.clone(),
            },
        );
        self.inner.active.fetch_add(1, Ordering::SeqCst);
        RequestEntry::Owner {
            token,
            guard: InflightGuard {
                inner: self.inner.clone(),
                key: key.to_string(),
                request_id,
                sender,
            },
        }
    }

    async fn wait_for_shared(
        mut receiver: tokio::sync::watch::Receiver<Option<SharedTranscriptionResult>>,
    ) -> Result<TranscriptionResult, AppError> {
        loop {
            if let Some(result) = receiver.borrow_and_update().clone() {
                return result.map_err(|error| clone_app_error(&error));
            }
            if receiver.changed().await.is_err() {
                return Err(transcription_cancelled());
            }
        }
    }

    /// Mirrors TS: validate URL/expiry, return cache hits, share same-key
    /// in-flight work, abort older different-key work, emit `queued`, serialize
    /// execution, then emit `complete`.
    pub async fn transcribe(
        &self,
        account_id: &str,
        work_id: &str,
        remote: &str,
        configured_model_directory: &str,
    ) -> Result<TranscriptionResult, AppError> {
        self.transcribe_bounded(
            account_id,
            work_id,
            remote,
            configured_model_directory,
            None,
        )
        .await
    }

    /// Transcribes at most the first `max_seconds` seconds. The limit is part
    /// of the cache/in-flight key so a short diagnostic run can never poison
    /// the full-video result. Used by the shell's bounded smoke hook.
    pub async fn transcribe_bounded(
        &self,
        account_id: &str,
        work_id: &str,
        remote: &str,
        configured_model_directory: &str,
        max_seconds: Option<f64>,
    ) -> Result<TranscriptionResult, AppError> {
        self.transcribe_impl(
            account_id,
            work_id,
            remote,
            configured_model_directory,
            max_seconds,
            false,
        )
        .await
    }

    /// Production default: full-video batch path (one local media copy,
    /// batched frame extraction for the resident OCR pool and batched 30s
    /// SenseVoice windows).
    pub async fn transcribe_fast(
        &self,
        account_id: &str,
        work_id: &str,
        remote: &str,
        configured_model_directory: &str,
    ) -> Result<TranscriptionResult, AppError> {
        self.transcribe_impl(
            account_id,
            work_id,
            remote,
            configured_model_directory,
            None,
            true,
        )
        .await
    }

    /// Diagnostic fast path for bounded clips: local media, persistent OCR
    /// pool and batched 30-second SenseVoice windows.
    pub async fn transcribe_fast_prefix(
        &self,
        account_id: &str,
        work_id: &str,
        remote: &str,
        configured_model_directory: &str,
        max_seconds: f64,
    ) -> Result<TranscriptionResult, AppError> {
        self.transcribe_impl(
            account_id,
            work_id,
            remote,
            configured_model_directory,
            Some(max_seconds),
            true,
        )
        .await
    }

    async fn transcribe_impl(
        &self,
        account_id: &str,
        work_id: &str,
        remote: &str,
        configured_model_directory: &str,
        max_seconds: Option<f64>,
        fast: bool,
    ) -> Result<TranscriptionResult, AppError> {
        if max_seconds.is_some_and(|limit| !limit.is_finite() || limit <= 0.0) {
            return Err(AppError::new("INVALID_INPUT", "转写时长上限必须为正数。"));
        }
        let url = safe_media_url(remote).ok_or_else(|| {
            AppError::new(
                "TRANSCRIPTION_URL_INVALID",
                "视频地址无效，请刷新播放地址后重试。",
            )
        })?;
        if media_url_expired(&url, self.inner.clock.now_ms()) {
            return Err(AppError::new(
                "TRANSCRIPTION_URL_EXPIRED",
                "视频地址已过期，请刷新播放地址后重试。",
            ));
        }
        let key = Self::cache_key(account_id, work_id, max_seconds);
        if let Some(cached) = self.cached(&key) {
            return Ok(cached);
        }

        let (token, guard) = match self.begin_request(&key) {
            RequestEntry::Owner { token, guard, .. } => (token, guard),
            RequestEntry::Waiter(receiver) => return Self::wait_for_shared(receiver).await,
        };
        let resume = self.resume(&key);
        let mut reporter = Reporter::new(
            self.inner.sink.clone(),
            account_id.to_string(),
            work_id.to_string(),
            resume
                .as_ref()
                .map(|checkpoint| checkpoint.text.clone())
                .unwrap_or_default(),
        );
        reporter.report(TranscriptionPhase::Queued, 0, 0, None, None);

        let result = {
            let _queue = self.inner.queue.lock().await;
            if let Some(cached) = self.cached(&key) {
                Ok(cached)
            } else {
                self.transcribe_now(
                    &url,
                    configured_model_directory,
                    &key,
                    resume.as_ref(),
                    &token,
                    &mut reporter,
                    max_seconds,
                    fast,
                )
                .await
            }
        };
        let result = match result {
            Ok(result) => {
                self.save_result(&key, &result);
                reporter.report(
                    TranscriptionPhase::Complete,
                    1,
                    1,
                    Some(&result.text),
                    Some(&result.segments),
                );
                Ok(result)
            }
            Err(error) => {
                if token.is_cancelled() {
                    Err(transcription_cancelled())
                } else {
                    Err(error)
                }
            }
        };
        let shared = result
            .as_ref()
            .map(|value| value.clone())
            .map_err(|error| Arc::new(clone_app_error(error)));
        guard.sender.send_replace(Some(shared));
        drop(guard);
        self.schedule_release_if_idle();
        result
    }

    async fn transcribe_now(
        &self,
        url: &str,
        configured_model_directory: &str,
        key: &str,
        resume: Option<&TranscriptionCheckpoint>,
        token: &crate::task::CancelToken,
        reporter: &mut Reporter,
        max_seconds: Option<f64>,
        fast: bool,
    ) -> Result<TranscriptionResult, AppError> {
        check(token)?;
        reporter.report(TranscriptionPhase::CheckingSubtitles, 0, 0, None, None);
        // The legacy path keeps embedded-subtitle precedence before model
        // validation. The fast path overlaps this probe with the media copy.
        if !fast {
            if let Some(result) = self
                .transcribe_embedded_subtitle(url, token, reporter, max_seconds)
                .await?
            {
                return Ok(result);
            }
        }

        check(token)?;
        reporter.report(TranscriptionPhase::LoadingModel, 0, 0, None, None);
        let configured = configured_model_directory.trim();
        if configured.is_empty() {
            return Err(AppError::new(
                "TRANSCRIPTION_MODEL_PATH_REQUIRED",
                "请在设置中下载 SenseVoice 模型或选择模型目录。",
            ));
        }
        let directory = PathBuf::from(configured);
        for name in ["model.int8.onnx", "tokens.txt"] {
            let is_file = tokio::fs::metadata(directory.join(name))
                .await
                .map(|info| info.is_file())
                .unwrap_or(false);
            if !is_file {
                return Err(AppError::new(
                    "TRANSCRIPTION_MODEL_NOT_FOUND",
                    format!("SenseVoice 模型目录缺少 {name}，请在设置中下载模型或选择包含模型文件的目录。"),
                ));
            }
            check(token)?;
        }
        let recognizer = self.load_recognizer(&directory, token).await?;
        if fast {
            let mut embedded =
                Box::pin(self.transcribe_embedded_subtitle(url, token, reporter, max_seconds));
            let mut download = Box::pin(self.prepare_fast_media(url, max_seconds, token));
            let prepared = tokio::select! {
                subtitle = &mut embedded => {
                    if let Some(result) = subtitle? { return Ok(result); }
                    (&mut download).await?
                }
                media = &mut download => {
                    let prepared = media?;
                    if let Some(result) = (&mut embedded).await? { return Ok(result); }
                    prepared
                }
            };
            drop(embedded);
            drop(download);
            return self
                .transcribe_fast_media(recognizer, prepared, max_seconds, key, token, reporter)
                .await;
        }
        reporter.report(TranscriptionPhase::LoadingSubtitleModel, 0, 0, None, None);
        reporter.report(TranscriptionPhase::Extracting, 0, 0, None, None);

        let progressed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let capture_progressed = progressed.clone();
        let initial_chunks = resume.map(|value| value.speech_chunks.len()).unwrap_or(0);
        let capture = |checkpoint: &TranscriptionCheckpoint| {
            if checkpoint.speech_chunks.len() > initial_chunks {
                capture_progressed.store(true, Ordering::SeqCst);
            }
            self.save_partial(key, checkpoint.clone());
        };
        let first = self
            .run_media(
                url,
                recognizer.clone(),
                resume.cloned(),
                token,
                reporter,
                &capture,
                max_seconds,
            )
            .await;
        match first {
            Err(error)
                if resume.is_some()
                    && !progressed.load(Ordering::SeqCst)
                    && error.code != "TRANSCRIPTION_CANCELLED"
                    && error.code != "TRANSCRIPTION_TIMEOUT" =>
            {
                // A source that cannot seek is retried from zero. Already shown
                // preview text is retained, exactly as in TS.
                let retry = TranscriptionCheckpoint {
                    resume_seconds: 0.0,
                    preview_seconds: resume.map(|value| value.preview_seconds).unwrap_or(0.0),
                    speech_chunks: Vec::new(),
                    subtitle_cues: Vec::new(),
                    text: resume.map(|value| value.text.clone()).unwrap_or_default(),
                };
                self.run_media(
                    url,
                    recognizer,
                    Some(retry),
                    token,
                    reporter,
                    &capture,
                    max_seconds,
                )
                .await
            }
            other => other,
        }
    }

    async fn prepare_fast_media(
        &self,
        remote: &str,
        max_seconds: Option<f64>,
        token: &crate::task::CancelToken,
    ) -> Result<(TempWorkspace, String), AppError> {
        check(token)?;
        let phase_started = std::time::Instant::now();
        let workspace = TempWorkspace::new().await?;
        let local = if let Some(path) = std::env::var_os("MYLIKE_TRANSCRIPTION_LOCAL_CLIP") {
            path.to_string_lossy().to_string()
        } else {
            let clip = workspace.path.join(if max_seconds.is_some() {
                "prefix.mp4"
            } else {
                "full.mp4"
            });
            let binary =
                std::env::var("MYLIKE_FFMPEG_BINARY").unwrap_or_else(|_| "ffmpeg".to_string());
            let mut download = tokio::process::Command::new(&binary);
            download
                .args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-y",
                    "-rw_timeout",
                    "20000000",
                ])
                .arg("-user_agent")
                .arg(crate::transcription_engine::TRANSCRIPTION_VIDEO_USER_AGENT)
                .arg("-headers")
                .arg(crate::transcription_engine::TRANSCRIPTION_VIDEO_REFERER)
                .arg("-i")
                .arg(remote);
            if let Some(limit) = max_seconds {
                download.arg("-t").arg(limit.to_string());
            }
            download
                .args(["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy"])
                .arg(&clip)
                .kill_on_drop(true)
                .creation_flags(0x0800_0000);
            let download_timeout = if max_seconds.is_some() {
                Duration::from_secs(90)
            } else {
                Duration::from_secs(1800)
            };
            let output = tokio::time::timeout(download_timeout, download.output())
                .await
                .map_err(|_| AppError::new("TRANSCRIPTION_TIMEOUT", "下载视频超时。"))?
                .map_err(|error| {
                    AppError::new(
                        "TRANSCRIPTION_MEDIA_FAILED",
                        format!("无法下载视频：{error}"),
                    )
                })?;
            if !output.status.success() {
                return Err(AppError::new(
                    "TRANSCRIPTION_MEDIA_FAILED",
                    "无法下载视频。",
                ));
            }
            clip.to_string_lossy().to_string()
        };
        self.trace(&format!(
            "fast-timing media={}ms",
            phase_started.elapsed().as_millis()
        ));
        check(token)?;
        Ok((workspace, local))
    }

    async fn transcribe_fast_media(
        &self,
        recognizer: Arc<dyn Transcriber>,
        prepared: (TempWorkspace, String),
        max_seconds: Option<f64>,
        key: &str,
        token: &crate::task::CancelToken,
        reporter: &mut Reporter,
    ) -> Result<TranscriptionResult, AppError> {
        check(token)?;
        let (workspace, local) = prepared;
        let (audio_start, video_start) = self.inner.prober.start_times(&local).await?;
        let probed = self.inner.prober.probe(&local).await?.duration_seconds;
        let duration = max_seconds.map_or(probed, |limit| probed.min(limit));
        if !duration.is_finite() || duration <= 0.0 {
            return Err(AppError::new(
                "TRANSCRIPTION_MEDIA_PROBE_FAILED",
                "无法读取视频时长。",
            ));
        }

        // The local clip is ready: OCR and speech are independent until reconcile.
        // Separate reporters preserve the original progress payloads without sharing
        // mutable state across the two futures.
        let mut cues = Vec::new();
        let mut chunks = Vec::new();
        let (ocr_result, speech_result) = tokio::join!(
            async {
                let Some(ocr) = self.inner.ocr.clone() else {
                    return Ok::<_, AppError>(());
                };
                let mut ocr_reporter = Reporter::new(
                    self.inner.sink.clone(),
                    reporter.account_id.clone(),
                    reporter.work_id.clone(),
                    reporter.latest_text.clone(),
                );
                ocr_reporter.report(TranscriptionPhase::LoadingSubtitleModel, 0, 0, None, None);
                let frames_started = std::time::Instant::now();
                let frames_dir = workspace.path.join("frames");
                tokio::fs::create_dir_all(&frames_dir)
                    .await
                    .map_err(|error| {
                        AppError::new(
                            "TRANSCRIPTION_MEDIA_FAILED",
                            format!("无法创建字幕帧目录：{error}"),
                        )
                    })?;
                let frame_output = tokio::time::timeout(
                    Duration::from_secs(600),
                    tokio::process::Command::new(std::env::var("MYLIKE_FFMPEG_BINARY").unwrap_or_else(|_| "ffmpeg".to_string()))
                        .args(["-hide_banner", "-loglevel", "error", "-y", "-i", &local])
                        .arg("-t").arg(duration.to_string())
                        .arg("-vf").arg("fps=1,crop=iw:ih*0.4:0:ih*0.6,scale=w='min(960,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease,setsar=1")
                        .args(["-q:v", "5", frames_dir.join("%04d.jpg").to_string_lossy().as_ref()])
                        .kill_on_drop(true)
                        .creation_flags(0x0800_0000)
                        .output(),
                ).await.map_err(|_| AppError::new("TRANSCRIPTION_TIMEOUT", "抽取字幕帧超时。"))?
                    .map_err(|error| AppError::new("TRANSCRIPTION_MEDIA_FAILED", format!("无法抽取字幕帧：{error}")))?;
                if !frame_output.status.success() {
                    return Err(AppError::new(
                        "TRANSCRIPTION_MEDIA_FAILED",
                        "无法抽取字幕帧。",
                    ));
                }
                self.trace(&format!(
                    "fast-timing frames={}ms",
                    frames_started.elapsed().as_millis()
                ));
                let ocr_started = std::time::Instant::now();
                self.scan_local_subtitle_frames(
                    &frames_dir,
                    ocr,
                    duration,
                    audio_start,
                    video_start,
                    &mut cues,
                    token,
                    &mut ocr_reporter,
                )
                .await?;
                self.trace(&format!(
                    "fast-timing ocr={}ms cues={}",
                    ocr_started.elapsed().as_millis(),
                    cues.len()
                ));
                Ok(())
            },
            async {
                let audio_started = std::time::Instant::now();
                let mut paths = Vec::new();
                let mut starts = Vec::new();
                let mut durations = Vec::new();
                let mut start = 0.0;
                while start < duration - f64::EPSILON {
                    check(token)?;
                    let index = paths.len();
                    let path = workspace.path.join(format!("fast-{index}.pcm"));
                    let window = TRANSCRIPTION_CHUNK_SECONDS.min(duration - start);
                    self.inner
                        .audio
                        .extract(
                            &local,
                            start + audio_start,
                            window,
                            TRANSCRIPTION_SAMPLE_RATE,
                            &path,
                        )
                        .await?;
                    paths.push(path);
                    starts.push(start);
                    durations.push(window);
                    start += TRANSCRIPTION_CHUNK_SECONDS;
                }
                if paths.is_empty() {
                    return Err(AppError::new(
                        "TRANSCRIPTION_AUDIO_EMPTY",
                        "视频中没有可识别的音频。",
                    ));
                }
                self.trace(&format!(
                    "fast-timing audio={}ms windows={}",
                    audio_started.elapsed().as_millis(),
                    paths.len()
                ));
                let mut asr_reporter = Reporter::new(
                    self.inner.sink.clone(),
                    reporter.account_id.clone(),
                    reporter.work_id.clone(),
                    reporter.latest_text.clone(),
                );
                asr_reporter.report(
                    TranscriptionPhase::Recognizing,
                    0,
                    paths.len() as i64,
                    None,
                    None,
                );
                let asr_started = std::time::Instant::now();
                let texts = recognizer.transcribe_batch(&paths, None).await;
                self.trace(&format!(
                    "fast-timing asr={}ms",
                    asr_started.elapsed().as_millis()
                ));
                for (index, text) in texts.into_iter().enumerate() {
                    check(token)?;
                    chunks.push(TimedSpeechChunk {
                        start_seconds: starts[index],
                        text: text?,
                        duration_seconds: Some(durations[index]),
                    });
                    asr_reporter.report(
                        TranscriptionPhase::Recognizing,
                        index as i64 + 1,
                        paths.len() as i64,
                        None,
                        None,
                    );
                }
                Ok::<_, AppError>(())
            }
        );
        ocr_result?;
        speech_result?;
        check(token)?;
        self.save_partial(
            key,
            TranscriptionCheckpoint {
                resume_seconds: duration,
                preview_seconds: duration,
                speech_chunks: chunks.clone(),
                subtitle_cues: cues.clone(),
                text: String::new(),
            },
        );
        Ok(reconcile_subtitle_cues_timed(
            &cues,
            &chunks,
            video_start,
            audio_start,
        ))
    }

    async fn transcribe_embedded_subtitle(
        &self,
        url: &str,
        token: &crate::task::CancelToken,
        reporter: &mut Reporter,
        max_seconds: Option<f64>,
    ) -> Result<Option<TranscriptionResult>, AppError> {
        let streams = match self.inner.prober.text_subtitle_streams(url).await {
            Ok(streams) => streams,
            Err(error) => {
                check(token)?;
                if error.code == "TRANSCRIPTION_FFMPEG_REQUIRED" {
                    return Err(error);
                }
                return Ok(None);
            }
        };
        let Some(stream) = streams.first() else {
            return Ok(None);
        };
        check(token)?;
        reporter.report(TranscriptionPhase::ExtractingSubtitles, 0, 0, None, None);
        let workspace = TempWorkspace::new().await?;
        let output = workspace.path.join("embedded.vtt");
        let path = self
            .inner
            .subtitles
            .extract_stream(url, stream.index, &output)
            .await?;
        let Some(path) = path else {
            return Ok(None);
        };
        let vtt = tokio::fs::read_to_string(path).await.map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_SUBTITLE_FAILED",
                format!("读取视频字幕失败：{error}"),
            )
        })?;
        let cues = crate::transcription::parse_web_vtt_cues(&vtt)
            .into_iter()
            .filter(|cue| max_seconds.is_none_or(|limit| cue.time_seconds < limit))
            .collect::<Vec<_>>();
        if cues.is_empty() {
            return Ok(None);
        }
        let text = cues
            .iter()
            .map(|cue| cue.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        Ok(Some(TranscriptionResult {
            text,
            segments: cues,
        }))
    }

    async fn load_recognizer(
        &self,
        directory: &Path,
        token: &crate::task::CancelToken,
    ) -> Result<Arc<dyn Transcriber>, AppError> {
        let existing = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .loaded
            .clone();
        let same_directory = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .loaded_directory
            .as_deref()
            == Some(directory);
        if same_directory {
            if let Some(existing) = existing {
                return Ok(existing);
            }
        }
        let recognizer = self.inner.factory.create(directory);
        if let Err(error) = recognizer.load(None).await {
            return Err(AppError::new(
                "TRANSCRIPTION_MODEL_LOAD_FAILED",
                format!(
                    "无法加载 SenseVoice 模型，请检查模型目录或重新下载。 {}",
                    error.message
                ),
            ));
        }
        check(token)?;
        let mut state = self.inner.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(previous) = state.loaded.replace(recognizer.clone()) {
            drop(state);
            previous.release();
        } else {
            drop(state);
        }
        self.inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .loaded_directory = Some(directory.to_path_buf());
        Ok(recognizer)
    }

    async fn run_media(
        &self,
        url: &str,
        recognizer: Arc<dyn Transcriber>,
        resume: Option<TranscriptionCheckpoint>,
        token: &crate::task::CancelToken,
        reporter: &mut Reporter,
        capture: &(dyn Fn(&TranscriptionCheckpoint) + Send + Sync),
        max_seconds: Option<f64>,
    ) -> Result<TranscriptionResult, AppError> {
        check(token)?;
        let (audio_start, video_start) = self.inner.prober.start_times(url).await?;
        check(token)?;
        let duration = self.inner.prober.probe(url).await?.duration_seconds;
        let duration = max_seconds.map_or(duration, |limit| duration.min(limit));
        if !duration.is_finite() || duration <= 0.0 {
            return Err(AppError::new(
                "TRANSCRIPTION_MEDIA_PROBE_FAILED",
                "无法读取视频时长。",
            ));
        }
        let workspace = TempWorkspace::new().await?;
        let resume_audio = resume
            .as_ref()
            .map(|value| value.resume_seconds)
            .unwrap_or(0.0);
        let audio_seek_offset = if resume.is_some() { audio_start } else { 0.0 };
        let seek_seconds = resume_audio + audio_seek_offset;
        let mut subtitle_cues = resume
            .as_ref()
            .map(|value| value.subtitle_cues.clone())
            .unwrap_or_default();
        let mut speech_chunks = resume
            .as_ref()
            .map(|value| value.speech_chunks.clone())
            .unwrap_or_default();
        let mut speech_transcript = resume
            .as_ref()
            .map(|value| value.text.clone())
            .unwrap_or_default();
        let mut next_start = resume_audio;
        let mut next_preview = resume
            .as_ref()
            .map(|value| value.preview_seconds)
            .unwrap_or(resume_audio);
        let mut processed_windows = 0i64;

        if let Some(ocr) = self.inner.ocr.clone() {
            self.scan_subtitle_frames(
                url,
                ocr,
                seek_seconds,
                duration,
                audio_start,
                video_start,
                &workspace,
                &mut subtitle_cues,
                token,
                reporter,
            )
            .await?;
        }

        let mut preview_chunks = Vec::new();
        if !speech_transcript.is_empty() {
            preview_chunks.push(
                TranscriptChunk::new(0.0, speech_transcript.clone())
                    .with_duration(TRANSCRIPTION_PREVIEW_SECONDS.max(next_preview)),
            );
        }
        let mut preview_start = next_preview;
        while preview_start < duration {
            check(token)?;
            let window_duration = TRANSCRIPTION_PREVIEW_SECONDS.min(duration - preview_start);
            if window_duration < 0.5 {
                break;
            }
            let audio = workspace.path.join(format!("preview-{preview_start}.pcm"));
            self.inner
                .audio
                .extract(
                    url,
                    preview_start + audio_seek_offset,
                    window_duration,
                    TRANSCRIPTION_SAMPLE_RATE,
                    &audio,
                )
                .await?;
            check(token)?;
            let text = recognizer.transcribe(&audio, None).await?;
            speech_transcript = append_transcript_text(&speech_transcript, &text);
            preview_chunks
                .push(TranscriptChunk::new(preview_start, text).with_duration(window_duration));
            preview_start += TRANSCRIPTION_PREVIEW_SECONDS;
            next_preview = preview_start;
            processed_windows += 1;
            let timeline = merge_transcript_timeline(
                &preview_chunks,
                video_start,
                audio_start,
                MergeTranscriptOptions {
                    minimum_overlap: Some(4),
                    join_continuous_chunks: Some(true),
                },
            );
            reporter.report(
                TranscriptionPhase::Recognizing,
                processed_windows,
                0,
                Some(&timeline.text),
                Some(&timeline.segments),
            );
            capture(&TranscriptionCheckpoint {
                resume_seconds: next_start,
                preview_seconds: next_preview,
                speech_chunks: speech_chunks.clone(),
                subtitle_cues: subtitle_cues.clone(),
                text: speech_transcript.clone(),
            });
        }

        while next_start + TRANSCRIPTION_CHUNK_SECONDS <= duration + f64::EPSILON {
            check(token)?;
            let index = speech_chunks.len();
            let audio = workspace.path.join(format!("chunk-{index}.pcm"));
            let window_duration = TRANSCRIPTION_CHUNK_SECONDS.min(duration - next_start);
            self.inner
                .audio
                .extract(
                    url,
                    next_start + audio_seek_offset,
                    window_duration,
                    TRANSCRIPTION_SAMPLE_RATE,
                    &audio,
                )
                .await?;
            check(token)?;
            let text = recognizer.transcribe(&audio, None).await?;
            let actual_duration = tokio::fs::metadata(&audio)
                .await
                .map(|info| info.len() as f64 / BYTES_PER_SECOND as f64)
                .unwrap_or(TRANSCRIPTION_CHUNK_SECONDS);
            speech_chunks.push(TimedSpeechChunk {
                start_seconds: next_start,
                text,
                duration_seconds: Some(actual_duration),
            });
            next_start += TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS;
            processed_windows += 1;
            reporter.report(
                TranscriptionPhase::Recognizing,
                processed_windows,
                0,
                Some(&speech_transcript),
                None,
            );
            capture(&TranscriptionCheckpoint {
                resume_seconds: next_start,
                preview_seconds: next_preview,
                speech_chunks: speech_chunks.clone(),
                subtitle_cues: subtitle_cues.clone(),
                text: speech_transcript.clone(),
            });
        }
        let remaining = duration - next_start;
        if remaining > TRANSCRIPTION_CHUNK_OVERLAP_SECONDS || speech_chunks.is_empty() {
            check(token)?;
            let index = speech_chunks.len();
            let audio = workspace.path.join(format!("chunk-{index}.pcm"));
            self.inner
                .audio
                .extract(
                    url,
                    next_start + audio_seek_offset,
                    remaining.max(0.0),
                    TRANSCRIPTION_SAMPLE_RATE,
                    &audio,
                )
                .await?;
            check(token)?;
            let text = recognizer.transcribe(&audio, None).await?;
            let actual_duration = tokio::fs::metadata(&audio)
                .await
                .map(|info| info.len() as f64 / BYTES_PER_SECOND as f64)
                .unwrap_or(remaining);
            speech_chunks.push(TimedSpeechChunk {
                start_seconds: next_start,
                text,
                duration_seconds: Some(actual_duration),
            });
            processed_windows += 1;
            reporter.report(
                TranscriptionPhase::Recognizing,
                processed_windows,
                0,
                Some(&speech_transcript),
                None,
            );
            capture(&TranscriptionCheckpoint {
                resume_seconds: duration,
                preview_seconds: next_preview,
                speech_chunks: speech_chunks.clone(),
                subtitle_cues: subtitle_cues.clone(),
                text: speech_transcript.clone(),
            });
        }
        if speech_chunks.is_empty() {
            return Err(AppError::new(
                "TRANSCRIPTION_AUDIO_EMPTY",
                "视频中没有可识别的音频。",
            ));
        }
        Ok(reconcile_subtitle_cues_timed(
            &subtitle_cues,
            &speech_chunks,
            video_start,
            audio_start,
        ))
    }

    async fn scan_local_subtitle_frames(
        &self,
        directory: &Path,
        ocr: Arc<dyn crate::transcription_engine::OcrEngine>,
        duration: f64,
        audio_start: f64,
        video_start: f64,
        cues: &mut Vec<TimedSubtitleCue>,
        token: &crate::task::CancelToken,
        reporter: &mut Reporter,
    ) -> Result<(), AppError> {
        let mut entries = tokio::fs::read_dir(directory).await.map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_MEDIA_FAILED",
                format!("无法读取字幕帧目录：{error}"),
            )
        })?;
        let mut paths = Vec::new();
        while let Some(entry) = entries.next_entry().await.map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_MEDIA_FAILED",
                format!("无法读取字幕帧目录：{error}"),
            )
        })? {
            if entry
                .path()
                .extension()
                .is_some_and(|extension| extension == "jpg")
            {
                paths.push(entry.path());
            }
        }
        paths.sort();
        let frame_count = paths.len().min(duration.ceil().max(0.0) as usize);
        paths.truncate(frame_count);
        let scan_started = std::time::Instant::now();
        let frame_skip = std::env::var("MYLIKE_OCR_FRAME_SKIP").as_deref() == Ok("1");
        let concurrency = std::env::var("MYLIKE_OCR_CONCURRENCY")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|value| *value > 0)
            .unwrap_or_else(|| {
                (std::thread::available_parallelism().map_or(1, |count| count.get()) / 4)
                    .max(1)
                    .min(4)
            });
        let signatures = if frame_skip {
            self.local_frame_signatures(directory, frame_count).await
        } else {
            None
        };
        let selected_indices =
            select_local_ocr_frames(frame_count, signatures.as_deref(), audio_start, video_start);
        self.trace(&format!(
            "fast-ocr frames={frame_count} selected={} skipped={} concurrency={concurrency} frame_skip={frame_skip}",
            selected_indices.len(), frame_count - selected_indices.len(),
        ));
        if frame_count > 0 {
            self.trace(&format!(
                "fast-ocr frame=0/{frame_count} elapsed={}ms",
                scan_started.elapsed().as_millis()
            ));
        }

        // Submit only selected frames. The semaphore bounds actual OCR work,
        // while awaiting handles in submission order keeps cue filtering and
        // de-duplication byte-for-byte identical to the serial path.
        let semaphore = Arc::new(tokio::sync::Semaphore::new(concurrency));
        let mut handles = Vec::with_capacity(selected_indices.len());
        for frame_index in selected_indices.clone() {
            check(token)?;
            let path = directory.join(format!("{:04}.jpg", frame_index + 1));
            let ocr = ocr.clone();
            let semaphore = semaphore.clone();
            handles.push(tokio::spawn(async move {
                let _permit = semaphore.acquire_owned().await.map_err(|error| {
                    AppError::new(
                        "TRANSCRIPTION_OCR_LOAD_FAILED",
                        format!("无法调度字幕识别：{error}"),
                    )
                })?;
                let jpeg = tokio::fs::read(&path).await.map_err(|error| {
                    AppError::new(
                        "TRANSCRIPTION_MEDIA_FAILED",
                        format!("无法读取字幕帧：{error}"),
                    )
                })?;
                let Some((width, height)) = crate::transcription_engine::jpeg_size(&jpeg) else {
                    return Ok::<_, AppError>(None);
                };
                let blocks = ocr.recognize(&path, width, height).await?;
                let line = select_subtitle_ocr_line(
                    Some(&blocks),
                    width as f64,
                    height as f64,
                    SubtitleOcrOptions {
                        minimum_height_ratio: None,
                        minimum_center_y: Some(SUBTITLE_BAND_MIN_CENTER_Y),
                        maximum_center_y: Some(SUBTITLE_BAND_MAX_CENTER_Y),
                        maximum_height_ratio: Some(0.3),
                    },
                );
                Ok::<_, AppError>(Some(line))
            }));
        }
        let mut results = Vec::with_capacity(handles.len());
        for handle in handles {
            match handle.await {
                Ok(Ok(line)) => results.push(line),
                Ok(Err(error)) => {
                    self.trace(&format!("fast-ocr error: {}", error.message));
                    results.push(None);
                }
                Err(error) => {
                    self.trace(&format!("fast-ocr task error: {error}"));
                    results.push(None);
                }
            }
        }
        let mut last_cue: Option<(String, usize)> = None;
        for (frame_index, line) in selected_indices.into_iter().zip(results) {
            check(token)?;
            if let Some(line) = line {
                let time_seconds = (frame_index as f64 + video_start - audio_start).max(0.0);
                for (index, text) in line.text.split('\n').enumerate() {
                    let text = text.trim();
                    let normalized = normalize_cue_text(text);
                    if normalized.chars().count() < 4 {
                        continue;
                    }
                    if text.chars().all(|character| character.is_ascii_uppercase())
                        && text.chars().count() >= 4
                    {
                        continue;
                    }
                    if matches!(text, "Host主持人" | "语言即世界工作室 出品") {
                        continue;
                    }
                    if last_cue.as_ref().is_some_and(|(previous, frame)| {
                        previous == &normalized && frame_index - frame < 3
                    }) {
                        continue;
                    }
                    let entry = line.lines.get(index);
                    cues.push(TimedSubtitleCue {
                        time_seconds,
                        text: text.to_string(),
                        confidence: Some(line.confidence / 100.0),
                        source: Some(ocr.source()),
                        center_y: entry.map(|entry| entry.center_y),
                        center_x: entry.map(|entry| entry.center_x),
                        height_ratio: entry.map(|entry| entry.height_ratio),
                    });
                    last_cue = Some((normalized, frame_index));
                }
            }
            reporter.report(
                TranscriptionPhase::RecognizingSubtitles,
                frame_index as i64 + 1,
                frame_count as i64,
                None,
                None,
            );
        }
        self.trace(&format!(
            "fast-ocr wait={}ms",
            scan_started.elapsed().as_millis()
        ));
        Ok(())
    }

    /// Decodes all fingerprints in one ordered ffmpeg pass. Workers never keep
    /// "previous frame" state, so concurrency cannot change the skip decision.
    async fn local_frame_signatures(
        &self,
        directory: &Path,
        frame_count: usize,
    ) -> Option<Vec<Vec<u8>>> {
        if frame_count == 0 {
            return Some(Vec::new());
        }
        let output = directory.join("signatures.gray");
        let result = tokio::process::Command::new(
            std::env::var("MYLIKE_FFMPEG_BINARY").unwrap_or_else(|_| "ffmpeg".to_string()),
        )
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-framerate",
            "1",
            "-start_number",
            "1",
        ])
        .arg("-i")
        .arg(directory.join("%04d.jpg").to_string_lossy().to_string())
        .arg("-frames:v")
        .arg(frame_count.to_string())
        .arg("-vf")
        .arg("scale=320:96,format=gray,lut=y='if(gte(val,201),255,0)'")
        .args(["-pix_fmt", "gray", "-f", "rawvideo"])
        .arg(&output)
        .kill_on_drop(true)
        .creation_flags(0x0800_0000)
        .output()
        .await;
        let bytes = match result {
            Ok(result) if result.status.success() => tokio::fs::read(&output).await.ok()?,
            _ => {
                self.trace("fast-ocr signature preprocessing failed; OCR every frame");
                return None;
            }
        };
        let _ = tokio::fs::remove_file(&output).await;
        let cell_count = 320 * 96;
        if bytes.len() != frame_count * cell_count {
            self.trace(&format!(
                "fast-ocr signature size mismatch {} != {}; OCR every frame",
                bytes.len(),
                frame_count * cell_count
            ));
            return None;
        }
        Some(
            bytes
                .chunks_exact(cell_count)
                .map(|chunk| chunk.to_vec())
                .collect(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    async fn scan_subtitle_frames(
        &self,
        url: &str,
        ocr: Arc<dyn crate::transcription_engine::OcrEngine>,
        seek_seconds: f64,
        duration: f64,
        audio_start: f64,
        video_start: f64,
        workspace: &TempWorkspace,
        cues: &mut Vec<TimedSubtitleCue>,
        token: &crate::task::CancelToken,
        reporter: &mut Reporter,
    ) -> Result<(), AppError> {
        let frame_base = seek_seconds - video_start;
        let frame_count = (duration - seek_seconds).ceil().max(0.0) as i64;
        let mut previous_signature: Option<Vec<u8>> = None;
        let mut last_ocr_frame = -SUBTITLE_REFRESH_FRAMES;
        let mut last_ocr_chunk = i64::MIN;
        let mut seen_by_chunk: HashMap<i64, HashSet<String>> = HashMap::new();
        let mut failure_reported = false;
        for frame_index in 0..frame_count {
            check(token)?;
            let frame_path = workspace.path.join(format!("frame-{frame_index}.jpg"));
            let signature_path = workspace.path.join("signature.gray");
            let time_seconds = (frame_base + frame_index as f64).max(0.0);
            if let Err(error) = self
                .inner
                .frames
                .frame(
                    url,
                    time_seconds,
                    Some(FrameCrop {
                        filter: TRANSCRIPTION_SUBTITLE_CROP_FILTER,
                    }),
                    &frame_path,
                )
                .await
            {
                if !failure_reported {
                    failure_reported = true;
                    log_diagnostic(
                        &self.inner.sink,
                        &format!("读取字幕帧失败，已跳过该帧。 {}", error.message),
                    );
                }
                continue;
            }
            let audio_time = time_seconds + video_start - audio_start;
            let chunk_index = (audio_time
                / (TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS))
                .floor() as i64;
            let changed = match self
                .inner
                .frames
                .signature(&frame_path, &signature_path)
                .await
            {
                Ok(Some(signature)) => {
                    let changed = match &previous_signature {
                        None => true,
                        Some(previous) if previous.len() == signature.len() => {
                            let changed_cells = previous
                                .iter()
                                .zip(&signature)
                                .filter(|(left, right)| (**left > 200) != (**right > 200))
                                .count();
                            changed_cells as f64 > signature.len() as f64 * SUBTITLE_CHANGE_RATIO
                        }
                        _ => true,
                    };
                    previous_signature = Some(signature);
                    changed
                }
                _ => true,
            };
            let stale = frame_index - last_ocr_frame >= SUBTITLE_REFRESH_FRAMES;
            if !changed && !stale && chunk_index == last_ocr_chunk {
                reporter.report(
                    TranscriptionPhase::RecognizingSubtitles,
                    frame_index + 1,
                    0,
                    None,
                    None,
                );
                continue;
            }
            last_ocr_chunk = chunk_index;
            last_ocr_frame = frame_index;
            let jpeg = match tokio::fs::read(&frame_path).await {
                Ok(jpeg) => jpeg,
                Err(error) => {
                    if !failure_reported {
                        failure_reported = true;
                        log_diagnostic(
                            &self.inner.sink,
                            &format!("读取字幕帧失败，已跳过该帧。 {error}"),
                        );
                    }
                    continue;
                }
            };
            let Some((width, height)) = crate::transcription_engine::jpeg_size(&jpeg) else {
                reporter.report(
                    TranscriptionPhase::RecognizingSubtitles,
                    frame_index + 1,
                    0,
                    None,
                    None,
                );
                continue;
            };
            let blocks = match ocr.recognize(&frame_path, width, height).await {
                Ok(blocks) => blocks,
                Err(error) => {
                    if !failure_reported {
                        failure_reported = true;
                        log_diagnostic(
                            &self.inner.sink,
                            &format!("读取字幕帧失败，已跳过该帧。 {}", error.message),
                        );
                    }
                    continue;
                }
            };
            let line = select_subtitle_ocr_line(
                Some(&blocks),
                width as f64,
                height as f64,
                SubtitleOcrOptions {
                    minimum_height_ratio: None,
                    minimum_center_y: Some(SUBTITLE_BAND_MIN_CENTER_Y),
                    maximum_center_y: Some(SUBTITLE_BAND_MAX_CENTER_Y),
                    maximum_height_ratio: Some(0.3),
                },
            );
            self.trace(&format!(
                "ocr-frame {frame_index} source={:?} text={}",
                ocr.source(),
                line.text
            ));
            let seen = seen_by_chunk.entry(chunk_index).or_default();
            for (index, text) in line.text.split('\n').enumerate() {
                let text = text.trim();
                let normalized = normalize_cue_text(text);
                if normalized.chars().count() < 4 || !seen.insert(normalized) {
                    continue;
                }
                let entry = line.lines.get(index);
                cues.push(TimedSubtitleCue {
                    time_seconds,
                    text: text.to_string(),
                    confidence: Some(line.confidence / 100.0),
                    source: Some(ocr.source()),
                    center_y: entry.map(|entry| entry.center_y),
                    center_x: entry.map(|entry| entry.center_x),
                    height_ratio: entry.map(|entry| entry.height_ratio),
                });
            }
            reporter.report(
                TranscriptionPhase::RecognizingSubtitles,
                frame_index + 1,
                0,
                None,
                None,
            );
        }
        Ok(())
    }

    fn note_activity(&self) -> u64 {
        self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn schedule_release_if_idle(&self) {
        if self.inner.active.load(Ordering::SeqCst) != 0 {
            return;
        }
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let inner = self.inner.clone();
        let delay = inner.idle_release;
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            if inner.active.load(Ordering::SeqCst) != 0
                || inner.generation.load(Ordering::SeqCst) != generation
            {
                return;
            }
            let recognizer = inner
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .loaded
                .take();
            if let Some(recognizer) = recognizer {
                recognizer.release();
            }
            if let Some(ocr) = &inner.ocr {
                ocr.release();
            }
        });
    }

    /// Release models immediately (shell shutdown / explicit settings action).
    pub fn release_models(&self) {
        self.note_activity();
        let recognizer = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .loaded
            .take();
        if let Some(recognizer) = recognizer {
            recognizer.release();
        }
        if let Some(ocr) = &self.inner.ocr {
            ocr.release();
        }
    }
}

struct Reporter {
    sink: Arc<dyn EventSink>,
    account_id: String,
    work_id: String,
    latest_text: String,
}

impl Reporter {
    fn new(
        sink: Arc<dyn EventSink>,
        account_id: String,
        work_id: String,
        latest_text: String,
    ) -> Self {
        Self {
            sink,
            account_id,
            work_id,
            latest_text,
        }
    }

    fn report(
        &mut self,
        phase: TranscriptionPhase,
        current_chunk: i64,
        total_chunks: i64,
        text: Option<&str>,
        segments: Option<&[TimedTranscriptSegment]>,
    ) {
        if phase == TranscriptionPhase::Complete || text.is_some_and(|value| !value.is_empty()) {
            self.latest_text = text.unwrap_or(&self.latest_text).to_string();
        }
        let progress = TranscriptionProgress {
            account_id: self.account_id.clone(),
            work_id: self.work_id.clone(),
            phase,
            current_chunk,
            total_chunks,
            text: self.latest_text.clone(),
            segments: segments.map(|value| value.to_vec()),
        };
        let phase_name = phase.as_str();
        let detail = if phase == TranscriptionPhase::Recognizing {
            format!(
                " {}/{} 段，{} 字",
                current_chunk,
                total_chunks,
                self.latest_text.encode_utf16().count()
            )
        } else {
            String::new()
        };
        self.sink.log_named(
            VIDEO_TRANSCRIPTION_LOG,
            &format!(
                "{} account={} work={} phase={phase_name}{detail}",
                iso_timestamp_now(),
                self.account_id,
                self.work_id,
            ),
        );
        self.sink.emit(
            TRANSCRIPTION_PROGRESS_CHANNEL,
            serde_json::to_value(progress).unwrap_or(serde_json::Value::Null),
        );
    }
}

/// `new Date().toISOString()`: UTC with millisecond precision and a `Z` suffix.
pub fn iso_timestamp_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// TS `onDiagnostic`: `{ISO} {message}` appended to `video-transcription.log`.
fn log_diagnostic(sink: &Arc<dyn EventSink>, message: &str) {
    sink.log_named(
        VIDEO_TRANSCRIPTION_LOG,
        &format!("{} {message}", iso_timestamp_now()),
    );
}

/// Ordered frame selection is deliberately independent of worker completion
/// order. `None` signatures disable skipping and select every frame.
fn select_local_ocr_frames(
    frame_count: usize,
    signatures: Option<&[Vec<u8>]>,
    audio_start: f64,
    video_start: f64,
) -> Vec<usize> {
    let mut selected = Vec::new();
    let mut previous_signature: Option<&Vec<u8>> = None;
    let mut last_ocr_frame = -SUBTITLE_REFRESH_FRAMES;
    let mut last_ocr_chunk = i64::MIN;
    for frame_index in 0..frame_count {
        let audio_time = frame_index as f64 + video_start - audio_start;
        let chunk_index = (audio_time
            / (TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS))
            .floor() as i64;
        let mut changed = true;
        if let Some(signatures) = signatures {
            if let Some(signature) = signatures.get(frame_index) {
                changed = match previous_signature {
                    None => true,
                    Some(previous) if previous.len() == signature.len() => {
                        let cells = previous
                            .iter()
                            .zip(signature)
                            .filter(|(left, right)| (**left > 200) != (**right > 200))
                            .count();
                        cells as f64 > signature.len() as f64 * SUBTITLE_CHANGE_RATIO
                    }
                    _ => true,
                };
                previous_signature = Some(signature);
            }
        }
        let stale = frame_index as i64 - last_ocr_frame >= SUBTITLE_REFRESH_FRAMES;
        if !changed && !stale && chunk_index == last_ocr_chunk {
            continue;
        }
        last_ocr_chunk = chunk_index;
        last_ocr_frame = frame_index as i64;
        selected.push(frame_index);
    }
    selected
}

fn normalize_cue_text(text: &str) -> String {
    text.chars()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn clone_app_error(error: &AppError) -> AppError {
    AppError {
        code: error.code,
        message: error.message.clone(),
        retry_at: error.retry_at,
        rule: error.rule,
        diagnostic: error.diagnostic.clone(),
    }
}

fn transcription_cancelled() -> AppError {
    AppError::new("TRANSCRIPTION_CANCELLED", "转写已被新的转写请求取代。")
}

fn check(token: &crate::task::CancelToken) -> Result<(), AppError> {
    if token.is_cancelled() {
        Err(transcription_cancelled())
    } else {
        Ok(())
    }
}

struct TempWorkspace {
    path: PathBuf,
}

impl TempWorkspace {
    async fn new() -> Result<Self, AppError> {
        let path = std::env::temp_dir().join(format!("mylike-transcription-{}", uuid_v4()));
        tokio::fs::create_dir_all(&path).await.map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_MEDIA_FAILED",
                format!("无法创建转写临时目录：{error}"),
            )
        })?;
        Ok(Self { path })
    }
}

impl Drop for TempWorkspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

#[cfg(test)]
mod frame_selection_tests {
    use super::*;

    fn signature(changed_cells: usize) -> Vec<u8> {
        let mut value = vec![0u8; 320 * 96];
        for cell in value.iter_mut().take(changed_cells) {
            *cell = 255;
        }
        value
    }

    #[test]
    fn local_frame_selection_is_ordered_and_skips_only_unchanged_frames() {
        let signatures = vec![signature(0); 8];
        assert_eq!(
            select_local_ocr_frames(8, Some(&signatures), 0.0, 0.0),
            vec![0, 5]
        );
        assert_eq!(
            select_local_ocr_frames(8, None, 0.0, 0.0),
            (0..8).collect::<Vec<_>>()
        );
    }

    #[test]
    fn local_frame_selection_detects_changes_and_samples_new_speech_chunks() {
        let mut signatures = vec![signature(0); 24];
        for cells in signatures.iter_mut().skip(3) {
            *cells = signature(100);
        }
        // 100 / 30720 > 0.003; frame 22 starts a new 30s/8s speech window.
        assert_eq!(
            select_local_ocr_frames(24, Some(&signatures), 0.0, 0.0),
            vec![0, 3, 8, 13, 18, 22]
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct OrderSink {
        order: Mutex<Vec<String>>,
    }

    impl EventSink for OrderSink {
        fn changed(&self, _committed: bool) {}
        fn record(&self, _account_id: &str, _event: serde_json::Value) {}
        fn emit(&self, channel: &str, _payload: serde_json::Value) {
            self.order.lock().unwrap().push(format!("emit:{channel}"));
        }
        fn log(&self, line: &str) {
            self.order.lock().unwrap().push(format!("log:{line}"));
        }
        fn log_named(&self, file: &str, line: &str) {
            self.order
                .lock()
                .unwrap()
                .push(format!("named:{file}:{line}"));
        }
    }

    fn is_iso_prefix(line: &str) -> bool {
        let bytes = line.as_bytes();
        bytes.len() > 24
            && bytes[4] == b'-'
            && bytes[7] == b'-'
            && bytes[10] == b'T'
            && bytes[13] == b':'
            && bytes[16] == b':'
            && bytes[19] == b'.'
            && bytes[23] == b'Z'
            && bytes[24] == b' '
    }

    #[test]
    fn reporter_logs_progress_to_video_transcription_log_before_emit() {
        let sink = Arc::new(OrderSink::default());
        let mut reporter =
            Reporter::new(sink.clone(), "acc".into(), "work-1".into(), String::new());
        reporter.report(TranscriptionPhase::Queued, 0, 0, None, None);
        reporter.report(TranscriptionPhase::Recognizing, 1, 2, Some("字幕😀"), None);
        reporter.report(
            TranscriptionPhase::Recognizing,
            2,
            2,
            Some("字幕😀完成"),
            None,
        );
        reporter.report(TranscriptionPhase::Complete, 1, 1, Some("字幕😀完成"), None);

        let order = sink.order.lock().unwrap().clone();
        assert_eq!(order.len(), 8);
        for pair in order.chunks(2) {
            assert!(
                pair[0].starts_with("named:video-transcription.log:"),
                "{pair:?}"
            );
            assert_eq!(pair[1], format!("emit:{TRANSCRIPTION_PROGRESS_CHANNEL}"));
        }
        let lines: Vec<&str> = order
            .iter()
            .filter_map(|entry| entry.strip_prefix("named:video-transcription.log:"))
            .collect();
        assert_eq!(lines.len(), 4);
        for line in &lines {
            assert!(is_iso_prefix(line), "{line}");
            assert!(line.contains(" account=acc work=work-1 phase="), "{line}");
        }
        assert!(
            lines[0].ends_with(" account=acc work=work-1 phase=queued"),
            "{}",
            lines[0]
        );
        assert!(!lines[0].contains("段，"), "{}", lines[0]);
        // "字幕😀" is 4 UTF-16 code units (JS `.length`) but only 3 chars.
        assert_eq!("字幕😀".encode_utf16().count(), 4);
        assert!(
            lines[1].ends_with(" account=acc work=work-1 phase=recognizing 1/2 段，4 字"),
            "{}",
            lines[1]
        );
        assert!(
            lines[2].ends_with(" account=acc work=work-1 phase=recognizing 2/2 段，6 字"),
            "{}",
            lines[2]
        );
        assert!(
            lines[3].ends_with(" account=acc work=work-1 phase=complete"),
            "{}",
            lines[3]
        );
        assert!(!lines[3].contains("段，"), "{}", lines[3]);
    }

    #[test]
    fn reporter_non_recognizing_phases_have_no_chunk_detail() {
        let sink = Arc::new(OrderSink::default());
        let mut reporter = Reporter::new(sink.clone(), "a".into(), "w".into(), "已有文本".into());
        for phase in [
            TranscriptionPhase::CheckingSubtitles,
            TranscriptionPhase::ExtractingSubtitles,
            TranscriptionPhase::LoadingSubtitleModel,
            TranscriptionPhase::RecognizingSubtitles,
            TranscriptionPhase::Extracting,
            TranscriptionPhase::LoadingModel,
        ] {
            reporter.report(phase, 3, 9, None, None);
        }
        let order = sink.order.lock().unwrap().clone();
        let lines: Vec<&str> = order
            .iter()
            .filter_map(|entry| entry.strip_prefix("named:video-transcription.log:"))
            .collect();
        assert_eq!(lines.len(), 6);
        for (line, phase) in lines.iter().zip([
            "checking-subtitles",
            "extracting-subtitles",
            "loading-subtitle-model",
            "recognizing-subtitles",
            "extracting",
            "loading-model",
        ]) {
            assert!(line.ends_with(&format!(" phase={phase}")), "{line}");
            assert!(!line.contains("段，"), "{line}");
        }
    }

    #[test]
    fn diagnostic_logs_use_iso_timestamp_in_named_file() {
        let sink = Arc::new(OrderSink::default());
        let erased: Arc<dyn EventSink> = sink.clone();
        log_diagnostic(&erased, "读取字幕帧失败，已跳过该帧。 boom");
        let order = sink.order.lock().unwrap().clone();
        assert_eq!(order.len(), 1);
        let line = order[0]
            .strip_prefix("named:video-transcription.log:")
            .expect("named log line");
        assert!(is_iso_prefix(line), "{line}");
        assert!(
            line.ends_with(" 读取字幕帧失败，已跳过该帧。 boom"),
            "{line}"
        );
    }

    #[test]
    fn iso_timestamp_now_matches_javascript_format() {
        let value = iso_timestamp_now();
        assert_eq!(value.len(), 24, "{value}");
        assert!(value.ends_with('Z'), "{value}");
        assert!(
            chrono::DateTime::parse_from_rfc3339(&value).is_ok(),
            "{value}"
        );
    }
}
