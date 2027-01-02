//! Persistent Node OCR adapter. Unlike `CommandOcrEngine`, one process and one
//! PaddleOCR session serve every frame leased to this pool slot.

use crate::transcription::{OcrSource, SubtitleOcrBlock};
use crate::transcription_engine::OcrEngine;
use crate::BoxFuture;
use mylike_core::AppError;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::Mutex;

struct WorkerState {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

#[derive(Clone)]
pub struct NodeOcrEngine {
    inner: Arc<Mutex<WorkerState>>,
}

impl NodeOcrEngine {
    pub async fn start(node_binary: &str, script: &Path) -> Result<Self, AppError> {
        let mut child = tokio::process::Command::new(node_binary)
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .creation_flags(0x0800_0000)
            .spawn()
            .map_err(|_| ocr_error("无法启动字幕 OCR worker。"))?;
        if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
            eprintln!("[transcription] node-ocr start pid={:?}", child.id());
        }
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| ocr_error("OCR worker stdin 不可用。"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| ocr_error("OCR worker stdout 不可用。"))?;
        let mut stdout = BufReader::new(stdout);
        let mut ready = String::new();
        stdout
            .read_line(&mut ready)
            .await
            .map_err(|error| ocr_error(&format!("OCR worker 未就绪：{error}")))?;
        let ready: serde_json::Value =
            serde_json::from_str(&ready).map_err(|_| ocr_error("OCR worker 就绪响应无效。"))?;
        if ready.get("ready").and_then(serde_json::Value::as_bool) != Some(true) {
            return Err(ocr_error("OCR worker 模型加载失败。"));
        }
        Ok(Self {
            inner: Arc::new(Mutex::new(WorkerState {
                child,
                stdin,
                stdout,
                next_id: 1,
            })),
        })
    }

    pub fn factory(node_binary: String, script: std::path::PathBuf) -> NodeOcrFactory {
        NodeOcrFactory {
            node_binary,
            script,
        }
    }
}

pub struct NodeOcrFactory {
    node_binary: String,
    script: std::path::PathBuf,
}

impl crate::subtitle_ocr_pool::OcrEngineFactory for NodeOcrFactory {
    fn create(&self) -> Result<Arc<dyn OcrEngine>, AppError> {
        // Pool startup is synchronous; each worker performs async startup on
        // its first recognition and caches the ready process in NodeOcrEngine.
        Ok(Arc::new(LazyNodeOcrEngine {
            node_binary: self.node_binary.clone(),
            script: self.script.clone(),
            inner: std::sync::Mutex::new(None),
        }))
    }
}

struct LazyNodeOcrEngine {
    node_binary: String,
    script: std::path::PathBuf,
    inner: std::sync::Mutex<Option<NodeOcrEngine>>,
}

impl OcrEngine for LazyNodeOcrEngine {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        frame_width: u32,
        frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        Box::pin(async move {
            let existing = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            let engine = match existing {
                Some(engine) => engine,
                None => {
                    let engine = NodeOcrEngine::start(&self.node_binary, &self.script).await?;
                    *self
                        .inner
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(engine.clone());
                    engine
                }
            };
            engine.recognize(frame, frame_width, frame_height).await
        })
    }

    fn source(&self) -> OcrSource {
        OcrSource::Guten
    }

    fn release(&self) {
        let engine = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(engine) = engine {
            engine.release();
        }
    }
}

impl OcrEngine for NodeOcrEngine {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        _frame_width: u32,
        _frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        Box::pin(async move {
            let mut state = self.inner.lock().await;
            let id = state.next_id;
            state.next_id += 1;
            let request = serde_json::json!({ "id": id, "frame": frame.to_string_lossy() });
            let mut line = String::new();
            state
                .stdin
                .write_all((request.to_string() + "\n").as_bytes())
                .await
                .map_err(|error| ocr_error(&format!("OCR worker 写入失败：{error}")))?;
            state
                .stdin
                .flush()
                .await
                .map_err(|error| ocr_error(&format!("OCR worker 刷新失败：{error}")))?;
            loop {
                line.clear();
                state
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|error| ocr_error(&format!("OCR worker 读取失败：{error}")))?;
                if line.is_empty() {
                    return Err(ocr_error("OCR worker 已退出。"));
                }
                let response: serde_json::Value =
                    serde_json::from_str(&line).map_err(|_| ocr_error("OCR worker 响应无效。"))?;
                if response.get("id").and_then(serde_json::Value::as_u64) != Some(id) {
                    continue;
                }
                if let Some(error) = response.get("error").and_then(serde_json::Value::as_str) {
                    return Err(ocr_error(error));
                }
                let blocks = response
                    .get("blocks")
                    .and_then(serde_json::Value::as_array)
                    .ok_or_else(|| ocr_error("OCR worker 返回了无效结果。"))?;
                return Ok(blocks
                    .iter()
                    .filter_map(|block| {
                        let bbox = block.get("bbox")?;
                        Some(SubtitleOcrBlock {
                            text: block.get("text")?.as_str()?.to_string(),
                            confidence: block.get("confidence")?.as_f64()?,
                            bbox: crate::transcription::BoundingBox {
                                x0: bbox.get("x0")?.as_f64()?,
                                y0: bbox.get("y0")?.as_f64()?,
                                x1: bbox.get("x1")?.as_f64()?,
                                y1: bbox.get("y1")?.as_f64()?,
                            },
                        })
                    })
                    .collect());
            }
        })
    }

    fn release(&self) {
        if let Ok(mut state) = self.inner.try_lock() {
            let _ = state.child.start_kill();
        }
    }
}

fn ocr_error(message: &str) -> AppError {
    AppError::new("TRANSCRIPTION_OCR_LOAD_FAILED", message)
}
