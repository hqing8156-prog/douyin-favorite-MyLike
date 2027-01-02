//! `src/main/sense-voice-model.ts` — SenseVoice model files (sherpa-onnx).
//!
//! Only the file list / inspection / resumable download lives here; running the
//! recognizer is behind [`crate::transcription_engine::Transcriber`] (R6).

use crate::traits::{HttpClient, HttpRequest, ResponseHead, StreamEvent, StreamHandler};
use crate::BoxFuture;
use mylike_core::AppError;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;

pub const SENSE_VOICE_MODEL_NAME: &str = "SenseVoiceSmall";
pub const SENSE_VOICE_MODEL_FILES: [&str; 2] = ["model.int8.onnx", "tokens.txt"];
/// Byte sizes published in `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`.
pub const SENSE_VOICE_MODEL_FILE_SIZES: [u64; 2] = [239_233_841, 315_894];
pub const SENSE_VOICE_MODEL_SIZE_BYTES: u64 =
    SENSE_VOICE_MODEL_FILE_SIZES[0] + SENSE_VOICE_MODEL_FILE_SIZES[1];

const MODEL_REPOSITORY: &str = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
/// Internal code for a failed model download (never surfaced; the task wrapper
/// turns it into a `failed` progress event).
pub const SENSE_VOICE_DOWNLOAD_FAILED: &str = "SENSE_VOICE_DOWNLOAD_FAILED";

/// Mirrors first: the official host is not reachable from every network.
pub fn sense_voice_sources() -> [String; 2] {
    [
        format!("https://hf-mirror.com/{MODEL_REPOSITORY}/resolve/main"),
        format!("https://huggingface.co/{MODEL_REPOSITORY}/resolve/main"),
    ]
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SenseVoiceInspection {
    pub installed: bool,
    pub missing: Vec<String>,
}

/// Custom directory when configured, otherwise the managed default under userData.
pub fn resolve_sense_voice_model_directory(
    configured_directory: &str,
    user_data: &Path,
) -> PathBuf {
    let configured = configured_directory.trim();
    if configured.is_empty() {
        user_data.join("models").join("sense-voice")
    } else {
        PathBuf::from(configured)
    }
}

pub async fn inspect_sense_voice_model(directory: &Path) -> SenseVoiceInspection {
    let mut missing = Vec::new();
    for name in SENSE_VOICE_MODEL_FILES {
        match tokio::fs::metadata(directory.join(name)).await {
            Ok(info) if info.is_file() && info.len() > 0 => {}
            _ => missing.push(name.to_string()),
        }
    }
    SenseVoiceInspection {
        installed: missing.is_empty(),
        missing,
    }
}

pub type SenseVoiceProgressFn = Arc<dyn Fn(u64, u64) + Send + Sync>;

struct ModelTransfer {
    file: tokio::fs::File,
    written: u64,
    content_length: Option<u64>,
    last_report: Option<Instant>,
    base_bytes: u64,
}

/// Downloads the SenseVoice files missing from `directory`, trying each mirror in
/// turn. Finished files are kept in place so an interrupted run resumes from the
/// remaining file instead of re-fetching the model weights.
pub async fn download_sense_voice_model(
    http: &dyn HttpClient,
    directory: &Path,
    on_progress: SenseVoiceProgressFn,
) -> Result<(), AppError> {
    let total_bytes = SENSE_VOICE_MODEL_SIZE_BYTES;
    tokio::fs::create_dir_all(directory)
        .await
        .map_err(|error| model_error(format!("无法创建模型目录：{error}")))?;

    let report = |received: u64, force: bool, last: &mut Option<Instant>| {
        let now = Instant::now();
        if !force {
            match last {
                Some(previous) if now.duration_since(*previous) < PROGRESS_INTERVAL => return,
                _ => {}
            }
        }
        *last = Some(now);
        on_progress(received.min(total_bytes), total_bytes);
    };

    let mut completed_bytes: u64 = 0;
    let mut last_report: Option<Instant> = None;
    report(0, true, &mut last_report);

    for name in SENSE_VOICE_MODEL_FILES {
        let file = directory.join(name);
        if let Ok(info) = tokio::fs::metadata(&file).await {
            if info.is_file() && info.len() > 0 {
                completed_bytes += info.len();
                report(completed_bytes, true, &mut last_report);
                continue;
            }
        }
        let base_bytes = completed_bytes;
        let mut failure = "没有可用的下载源。".to_string();
        let mut downloaded = false;

        for source in sense_voice_sources() {
            let temporary = directory.join(format!("{name}.download"));
            let state = Arc::new(tokio::sync::Mutex::new(ModelTransfer {
                file: match tokio::fs::File::create(&temporary).await {
                    Ok(file) => file,
                    Err(error) => {
                        failure = format!("无法创建下载文件：{error}");
                        continue;
                    }
                },
                written: 0,
                content_length: None,
                last_report: None,
                base_bytes,
            }));
            let handler = model_handler(state.clone(), on_progress.clone());
            let request = HttpRequest::new(format!("{source}/{name}"))
                .header("Accept", "application/octet-stream");
            let attempt = async {
                http.get_stream(request, handler).await?;
                let mut guard = state.lock().await;
                let written = guard.written;
                if written == 0 {
                    return Err(model_error("下载的文件为空。"));
                }
                if let Some(length) = guard.content_length {
                    if written != length {
                        return Err(model_error("下载的文件不完整。"));
                    }
                }
                guard
                    .file
                    .flush()
                    .await
                    .map_err(|error| model_error(format!("写入模型文件失败：{error}")))?;
                drop(guard);
                tokio::fs::rename(&temporary, &file)
                    .await
                    .map_err(|error| model_error(format!("无法保存模型文件：{error}")))?;
                Ok(written)
            }
            .await;

            match attempt {
                Ok(written) => {
                    completed_bytes = base_bytes + written;
                    report(completed_bytes, true, &mut last_report);
                    downloaded = true;
                    break;
                }
                Err(error) => {
                    let _ = tokio::fs::remove_file(&temporary).await;
                    failure = error.message;
                }
            }
        }

        if !downloaded {
            return Err(model_error(format!("下载 {name} 失败（{failure}）")));
        }
    }

    on_progress(total_bytes, total_bytes);
    Ok(())
}

fn model_error(message: impl Into<String>) -> AppError {
    AppError::new(SENSE_VOICE_DOWNLOAD_FAILED, message)
}

fn model_handler<'a>(
    state: Arc<tokio::sync::Mutex<ModelTransfer>>,
    on_progress: SenseVoiceProgressFn,
) -> StreamHandler<'a> {
    Box::new(move |event: StreamEvent<'_>| {
        let state = state.clone();
        let on_progress = on_progress.clone();
        match event {
            StreamEvent::Head(head) => {
                let head: ResponseHead = head;
                Box::pin(async move {
                    if !head.ok() {
                        return Err(model_error(format!("HTTP {}", head.status)));
                    }
                    state.lock().await.content_length = head.content_length();
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
            StreamEvent::Chunk(chunk) => {
                let owned = chunk.to_vec();
                Box::pin(async move {
                    let mut guard = state.lock().await;
                    if let Err(error) = guard.file.write_all(&owned).await {
                        return Err(model_error(format!("写入模型文件失败：{error}")));
                    }
                    guard.written += owned.len() as u64;
                    let now = Instant::now();
                    let due = match guard.last_report {
                        None => true,
                        Some(last) => now.duration_since(last) >= PROGRESS_INTERVAL,
                    };
                    if due {
                        guard.last_report = Some(now);
                        let received = guard.base_bytes + guard.written;
                        on_progress(
                            received.min(SENSE_VOICE_MODEL_SIZE_BYTES),
                            SENSE_VOICE_MODEL_SIZE_BYTES,
                        );
                    }
                    Ok(())
                }) as BoxFuture<'a, Result<(), AppError>>
            }
        }
    })
}
