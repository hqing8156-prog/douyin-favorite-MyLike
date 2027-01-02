//! Real end-to-end `VideoTranscriber` regression using the native OCR pool
//! (or the Node worker for an apples-to-apples baseline).
//!
//! Env:
//!   MYLIKE_TRANSCRIPTION_LOCAL_CLIP  required; local mp4 used instead of download
//!   MYLIKE_SHERPA_ONNX_BINARY        required for speech windows
//!   MYLIKE_SENSE_VOICE_MODEL_DIR     required; path passed to the factory
//!   MYLIKE_OCR_MODEL_DIR             required for both engines
//!   MYLIKE_ONNXRUNTIME_DLL           required for native engine
//!   MYLIKE_OCR_ENGINE=node|native    default native
//!   MYLIKE_TRANSCRIPTION_MAX_SECONDS default 60
//!   MYLIKE_TRACE=1                   timings to stderr
//!
//! Missing values fall back to the same user-level env names the desktop app
//! reads. The account/work ids are the real interview clip used in the
//! S4 handoff (`7638506200040099098`).

use mylike_services::subtitle_ocr_models::resolve_subtitle_ocr_models;
use mylike_services::subtitle_ocr_pool::{OcrEngineFactory, OcrPoolOptions, SubtitleOcrPool};
use mylike_services::traits::{NoopSink, SystemClock};
use mylike_services::transcription_engine::{
    FfmpegAudioExtractor, FfmpegFrameExtractor, FfmpegProber, FfmpegSubtitleExtractor,
    SherpaTranscriberFactory, SystemProcessRunner,
};
use mylike_services::video_transcription::VideoTranscriber;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

fn env_required(name: &str) -> Result<String, Box<dyn std::error::Error>> {
    std::env::var(name).map_err(|_| format!("missing env {name}").into())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let clip = env_required("MYLIKE_TRANSCRIPTION_LOCAL_CLIP")?;
    let sherpa = env_required("MYLIKE_SHERPA_ONNX_BINARY")?;
    let sense_voice = env_required("MYLIKE_SENSE_VOICE_MODEL_DIR")?;
    let model_dir = env_required("MYLIKE_OCR_MODEL_DIR")?;
    let engine_kind = std::env::var("MYLIKE_OCR_ENGINE").unwrap_or_else(|_| "native".into());
    let limit: f64 = std::env::var("MYLIKE_TRANSCRIPTION_MAX_SECONDS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(60.0);

    let runner = Arc::new(SystemProcessRunner);
    let factory = Arc::new(SherpaTranscriberFactory::new(runner.clone()).with_binary(sherpa));
    let mut service = VideoTranscriber::new(
        Arc::new(NoopSink),
        Arc::new(SystemClock),
        Arc::new(FfmpegProber::new(runner.clone())),
        Arc::new(FfmpegAudioExtractor::new(runner.clone())),
        Arc::new(FfmpegSubtitleExtractor::new(runner.clone())),
        Arc::new(FfmpegFrameExtractor::new(runner.clone())),
        factory,
    );
    let ocr_factory: Arc<dyn OcrEngineFactory> = if engine_kind == "node" {
        let node = std::env::var("MYLIKE_OCR_BINARY")?;
        let script = PathBuf::from(std::env::var("MYLIKE_OCR_WORKER_SCRIPT")?);
        Arc::new(mylike_services::node_ocr::NodeOcrEngine::factory(
            node, script,
        ))
    } else {
        let models = resolve_subtitle_ocr_models(Some(&PathBuf::from(&model_dir)), None)?;
        let dll = PathBuf::from(env_required("MYLIKE_ONNXRUNTIME_DLL")?);
        Arc::new(mylike_services::native_ocr::NativeOcrFactory::new(
            mylike_services::native_ocr::NativeOcrConfig::new(models, dll),
        ))
    };
    let pool = Arc::new(SubtitleOcrPool::with_options(
        ocr_factory,
        OcrPoolOptions::default(),
    ));
    service = service.with_ocr(pool.clone());
    std::env::set_var("MYLIKE_TRANSCRIPTION_LOCAL_CLIP", &clip);
    let started = Instant::now();
    let result = service
        .transcribe_fast_prefix(
            "a5bb588f-2481-4bfe-a06c-edefedb4c49f",
            "7638506200040099098",
            "https://www.douyin.com/video/7638506200040099098",
            &sense_voice,
            limit,
        )
        .await?;
    let elapsed_ms = started.elapsed().as_millis();
    let metrics = pool.metrics();
    pool.dispose();
    let summary = serde_json::json!({
        "engine": engine_kind,
        "elapsedMs": elapsed_ms,
        "segments": result.segments.len(),
        "chars": result.text.chars().count(),
        "text": result.text,
        "ocrWorkers": metrics.created_engines,
        "ocrRestarts": metrics.restarts,
    });
    println!("{summary}");
    Ok(())
}
