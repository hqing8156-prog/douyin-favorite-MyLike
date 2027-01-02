//! Native PP-OCRv4 smoke / comparison runner.
//!
//! Env:
//!   MYLIKE_OCR_MODEL_DIR   directory with det/rec ONNX + ppocr_keys_v1.txt
//!   MYLIKE_ONNXRUNTIME_DLL path to onnxruntime.dll (required; load-dynamic)
//!   MYLIKE_OCR_INTRA_THREADS optional, default 1
//!
//! Args: one or more frame JPEG paths. Prints one JSON object per frame on
//! stdout: {"frame": "...", "ms": 12.3, "blocks": [{text, confidence, bbox}]}.
//! Diagnostics go to stderr.

use mylike_services::native_ocr::{NativeOcrConfig, NativeOcrFactory};
use mylike_services::subtitle_ocr_models::resolve_subtitle_ocr_models;
use mylike_services::subtitle_ocr_pool::{OcrEngineFactory, OcrPoolOptions, SubtitleOcrPool};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let model_dir = std::env::var("MYLIKE_OCR_MODEL_DIR")?;
    let dll = PathBuf::from(std::env::var("MYLIKE_ONNXRUNTIME_DLL")?);
    let models = resolve_subtitle_ocr_models(Some(&PathBuf::from(model_dir)), None)?;
    let config = NativeOcrConfig::new(models, dll);
    let workers: usize = std::env::var("MYLIKE_OCR_POOL")
        .ok()
        .and_then(|value| value.parse().ok())
        .filter(|value: &usize| *value > 0)
        .unwrap_or(1);
    let frames: Vec<PathBuf> = std::env::args().skip(1).map(PathBuf::from).collect();
    if frames.is_empty() {
        return Err("usage: native_ocr_smoke <frame.jpg>...".into());
    }
    let pool = if workers > 1 {
        Some(SubtitleOcrPool::with_options(
            Arc::new(NativeOcrFactory::new(config.clone())),
            OcrPoolOptions {
                worker_count: workers,
                task_timeout: Duration::from_secs(60),
                ..OcrPoolOptions::default()
            },
        ))
    } else {
        None
    };
    let engine: Arc<dyn mylike_services::transcription_engine::OcrEngine> = match &pool {
        Some(pool) => {
            if !pool.start() {
                return Err("native OCR pool failed to start".into());
            }
            Arc::new(pool.clone())
        }
        None => NativeOcrFactory::new(config).create()?,
    };
    let started = Instant::now();
    for frame in &frames {
        let frame_started = Instant::now();
        let blocks = engine.recognize(frame, 0, 0).await?;
        let value = serde_json::json!({
            "frame": frame.to_string_lossy(),
            "ms": frame_started.elapsed().as_secs_f64() * 1000.0,
            "blocks": blocks,
        });
        println!("{value}");
    }
    eprintln!(
        "[native-ocr-smoke] frames={} workers={} total_ms={:.1}",
        frames.len(),
        workers,
        started.elapsed().as_secs_f64() * 1000.0
    );
    if let Some(pool) = pool {
        pool.dispose();
    } else {
        engine.release();
    }
    Ok(())
}
