//! Real CLI -> Rust pool -> subtitle-band smoke.
//! Required env: MYLIKE_OCR_MODEL_DIR, MYLIKE_OCR_NODE_MODULES, MYLIKE_OCR_FRAME.

use mylike_services::subtitle_ocr_pool::{OcrPoolOptions, SubtitleOcrPool};
use mylike_services::transcription_engine::{CommandOcrEngine, SystemProcessRunner};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let model_dir = std::env::var("MYLIKE_OCR_MODEL_DIR")?;
    let modules = std::env::var("MYLIKE_OCR_NODE_MODULES")?;
    let frame = PathBuf::from(std::env::var("MYLIKE_OCR_FRAME")?);
    let script =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/resources/ocr/ocr-cli.cjs");
    let pool = SubtitleOcrPool::with_options(
        Arc::new(move || {
            Ok(Arc::new(CommandOcrEngine::new(
                Arc::new(SystemProcessRunner),
                "node",
                vec![script.to_string_lossy().to_string()],
            ))
                as Arc<
                    dyn mylike_services::transcription_engine::OcrEngine,
                >)
        }),
        OcrPoolOptions {
            worker_count: 2,
            task_timeout: Duration::from_secs(60),
            ..OcrPoolOptions::default()
        },
    );
    // The sidecar reads these through the child process environment.
    std::env::set_var("MYLIKE_OCR_MODEL_DIR", model_dir);
    std::env::set_var("MYLIKE_OCR_NODE_MODULES", modules);
    if !pool.start() {
        return Err("OCR pool failed to start".into());
    }
    let line = pool.recognize_line(&frame, 1280, 720).await?;
    println!("{line:#?}");
    pool.dispose();
    Ok(())
}
