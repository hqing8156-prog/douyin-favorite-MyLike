//! Per-worker OCR lifecycle and subtitle-band selection.
//!
//! This is the Rust equivalent of `subtitle-ocr-worker.ts`: one engine instance
//! per worker, one ONNX thread per engine, and the same band constants used to
//! turn raw PaddleOCR blocks into one subtitle reading.

use crate::transcription::{OcrSource, SubtitleOcrBlock};
use crate::transcription_engine::OcrEngine;
use crate::transcription_reconcile::{
    select_subtitle_ocr_line, SubtitleOcrLine, SubtitleOcrOptions, SUBTITLE_BAND_MAX_CENTER_Y,
    SUBTITLE_BAND_MIN_CENTER_Y,
};
use crate::BoxFuture;
use mylike_core::AppError;
use std::path::Path;
use std::sync::Arc;

/// Same band options as the TypeScript worker.
pub const SUBTITLE_OCR_BAND_OPTIONS: SubtitleOcrOptions = SubtitleOcrOptions {
    minimum_height_ratio: Some(0.012),
    minimum_center_y: Some(SUBTITLE_BAND_MIN_CENTER_Y),
    maximum_center_y: Some(SUBTITLE_BAND_MAX_CENTER_Y),
    maximum_height_ratio: Some(0.3),
};

/// Applies the TS worker's 0..1 → 0..100 confidence conversion before band
/// selection.  `OcrEngine` adapters in Rust return normalized confidence.
pub fn select_subtitle_ocr_reading(
    blocks: &[SubtitleOcrBlock],
    frame_width: u32,
    frame_height: u32,
) -> SubtitleOcrLine {
    let scaled = blocks
        .iter()
        .map(|block| SubtitleOcrBlock {
            text: block.text.clone(),
            confidence: block.confidence * 100.0,
            bbox: block.bbox,
        })
        .collect::<Vec<_>>();
    select_subtitle_ocr_line(
        Some(&scaled),
        frame_width as f64,
        frame_height as f64,
        SUBTITLE_OCR_BAND_OPTIONS,
    )
}

/// A worker-local engine.  The pool owns one of these per slot.
#[derive(Clone)]
pub struct SubtitleOcrWorker {
    engine: Arc<dyn OcrEngine>,
}

impl SubtitleOcrWorker {
    pub fn new(engine: Arc<dyn OcrEngine>) -> Self {
        Self { engine }
    }

    pub fn engine(&self) -> &Arc<dyn OcrEngine> {
        &self.engine
    }

    pub async fn recognize(
        &self,
        frame: &Path,
        frame_width: u32,
        frame_height: u32,
    ) -> Result<Vec<SubtitleOcrBlock>, AppError> {
        self.engine
            .recognize(frame, frame_width, frame_height)
            .await
    }

    /// Runs raw OCR and applies the TS worker's subtitle-band selection.
    pub async fn recognize_line(
        &self,
        frame: &Path,
        frame_width: u32,
        frame_height: u32,
    ) -> Result<SubtitleOcrLine, AppError> {
        let blocks = self.recognize(frame, frame_width, frame_height).await?;
        Ok(select_subtitle_ocr_reading(
            &blocks,
            frame_width,
            frame_height,
        ))
    }
}

impl OcrEngine for SubtitleOcrWorker {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        frame_width: u32,
        frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        Box::pin(self.recognize(frame, frame_width, frame_height))
    }

    fn source(&self) -> OcrSource {
        self.engine.source()
    }

    fn release(&self) {
        self.engine.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcription::{BoundingBox, SubtitleOcrBlock};

    struct FakeEngine;

    impl OcrEngine for FakeEngine {
        fn recognize<'a>(
            &'a self,
            _frame: &'a Path,
            _frame_width: u32,
            _frame_height: u32,
        ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
            Box::pin(async {
                Ok(vec![SubtitleOcrBlock {
                    text: "字幕文本".into(),
                    confidence: 0.97,
                    bbox: BoundingBox {
                        x0: 100.0,
                        y0: 450.0,
                        x1: 300.0,
                        y1: 490.0,
                    },
                }])
            })
        }
    }

    #[tokio::test]
    async fn worker_selects_the_subtitle_band_like_typescript() {
        let worker = SubtitleOcrWorker::new(Arc::new(FakeEngine));
        let line = worker
            .recognize_line(Path::new("frame.jpg"), 640, 540)
            .await
            .unwrap();
        assert_eq!(line.text, "字幕文本");
        assert!((line.confidence - 97.0).abs() < f64::EPSILON);
        assert_eq!(line.lines.len(), 1);
        assert!((line.lines[0].center_y - 470.0 / 540.0).abs() < 1e-9);
    }
}
