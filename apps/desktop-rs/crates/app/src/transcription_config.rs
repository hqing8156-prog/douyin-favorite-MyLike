//! Production OCR wiring for the Rust shell.
//!
//! Priority order:
//!
//! 1. **Native PP-OCRv4** (`native-ocr` feature, ONNX Runtime via `ort`):
//!    used automatically when `MYLIKE_OCR_MODEL_DIR` (or packaged
//!    `resources/ocr/models`) and `MYLIKE_ONNXRUNTIME_DLL` (or a packaged
//!    `onnxruntime.dll` next to the models/executable) are present.
//! 2. **`MYLIKE_OCR_*` fallback**: the implicit JSON-lines Node worker
//!    (`MYLIKE_OCR_WORKER_SCRIPT`) or a generic CLI (`MYLIKE_OCR_BINARY`).
//!    Kept so an explicit sidecar configuration keeps working.
//! 3. No OCR: transcription stays speech-only.
//!
//! An explicitly configured but unavailable engine degrades to speech-only
//! through the service's existing per-frame error policy. Configuration
//! problems are reported only to local diagnostics (stderr), never to the page.

use mylike_core::AppError;
use mylike_services::subtitle_ocr_models::resolve_subtitle_ocr_models;
use mylike_services::subtitle_ocr_pool::{OcrPoolOptions, SubtitleOcrPool};
use mylike_services::transcription_engine::{CommandOcrEngine, ProcessRunner};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Parses `MYLIKE_OCR_ARGS`. JSON arrays preserve paths containing spaces;
/// whitespace-separated arguments remain convenient for simple flag sets.
pub fn parse_ocr_args(raw: &str) -> Result<Vec<String>, AppError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    if raw.starts_with('[') {
        let args = serde_json::from_str::<Vec<String>>(raw).map_err(|error| {
            AppError::new(
                "TRANSCRIPTION_OCR_LOAD_FAILED",
                format!("MYLIKE_OCR_ARGS 必须是 JSON 字符串数组：{error}"),
            )
        })?;
        if args.iter().any(|arg| arg.contains('\0')) {
            return Err(AppError::new(
                "TRANSCRIPTION_OCR_LOAD_FAILED",
                "MYLIKE_OCR_ARGS 含有无效的空字符。",
            ));
        }
        Ok(args)
    } else {
        Ok(raw.split_whitespace().map(str::to_string).collect())
    }
}

pub(crate) fn configured_ocr_pool(
    runner: Arc<dyn ProcessRunner>,
    resource_dir: Option<&Path>,
) -> Option<Arc<SubtitleOcrPool>> {
    #[cfg(feature = "native-ocr")]
    if let Some(pool) = configured_native_ocr_pool(resource_dir) {
        return Some(pool);
    }
    #[cfg(not(feature = "native-ocr"))]
    let _ = resource_dir;
    configured_cli_ocr_pool(runner)
}

/// Native PP-OCRv4 pool. Returns `None` when the native runtime or models are
/// not deployed so the caller can fall back to the Node/CLI sidecar.
#[cfg(feature = "native-ocr")]
fn configured_native_ocr_pool(resource_dir: Option<&Path>) -> Option<Arc<SubtitleOcrPool>> {
    use mylike_services::native_ocr::{NativeOcrConfig, NativeOcrFactory};

    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    let models = match std::env::var_os("MYLIKE_OCR_MODEL_DIR") {
        Some(directory) if !directory.is_empty() => {
            match resolve_subtitle_ocr_models(Some(&PathBuf::from(directory)), None) {
                Ok(models) => models,
                Err(error) => {
                    eprintln!("[transcription] native OCR disabled: {}", error.message);
                    return None;
                }
            }
        }
        _ => match resolve_subtitle_ocr_models(resource_dir, exe_dir.as_deref()) {
            Ok(models) => models,
            Err(_) => return None,
        },
    };
    let runtime =
        match resolve_runtime_dll(&models.detection_path, resource_dir, exe_dir.as_deref()) {
            Some(path) => path,
            None => return None,
        };
    if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
        eprintln!(
            "[transcription] native OCR enabled runtime={} det={}",
            runtime.display(),
            models.detection_path.display()
        );
    }
    let config = NativeOcrConfig::new(models, runtime);
    let factory = Arc::new(NativeOcrFactory::new(config));
    Some(Arc::new(SubtitleOcrPool::with_options(
        factory,
        OcrPoolOptions::default(),
    )))
}

#[cfg(feature = "native-ocr")]
fn resolve_runtime_dll(
    detection_model: &Path,
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("MYLIKE_ONNXRUNTIME_DLL") {
        let path = PathBuf::from(explicit);
        if !path.as_os_str().is_empty() {
            if path.is_file() {
                return Some(path);
            }
            eprintln!(
                "[transcription] native OCR disabled: MYLIKE_ONNXRUNTIME_DLL 不存在：{}",
                path.display()
            );
            return None;
        }
    }
    packaged_runtime_dll(detection_model, resource_dir, exe_dir)
}

#[cfg(feature = "native-ocr")]
fn packaged_runtime_dll(
    detection_model: &Path,
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    let mut push = |candidate: PathBuf| {
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    };
    if let Some(directory) = detection_model.parent() {
        push(directory.join("onnxruntime.dll"));
    }
    for root in [resource_dir, exe_dir].into_iter().flatten() {
        push(root.join("onnxruntime.dll"));
        push(root.join("ocr/onnxruntime.dll"));
        push(root.join("resources/ocr/onnxruntime.dll"));
        push(root.join("lib/onnxruntime.dll"));
    }
    candidates.into_iter().find(|path| path.is_file())
}

fn configured_cli_ocr_pool(runner: Arc<dyn ProcessRunner>) -> Option<Arc<SubtitleOcrPool>> {
    let binary = std::env::var("MYLIKE_OCR_BINARY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())?;
    let args = match std::env::var("MYLIKE_OCR_ARGS") {
        Ok(raw) => match parse_ocr_args(&raw) {
            Ok(args) => args,
            Err(error) => {
                eprintln!("[transcription] OCR disabled: {}", error.message);
                return None;
            }
        },
        Err(_) => Vec::new(),
    };
    let models = match std::env::var_os("MYLIKE_OCR_MODEL_DIR") {
        Some(directory) => {
            let directory = PathBuf::from(directory);
            match resolve_subtitle_ocr_models(Some(&directory), None) {
                Ok(models) => Some(models),
                Err(error) => {
                    eprintln!("[transcription] OCR disabled: {}", error.message);
                    return None;
                }
            }
        }
        None => None,
    };
    let factory: Arc<dyn mylike_services::subtitle_ocr_pool::OcrEngineFactory> =
        if let Some(script) = std::env::var_os("MYLIKE_OCR_WORKER_SCRIPT").map(PathBuf::from) {
            Arc::new(mylike_services::node_ocr::NodeOcrEngine::factory(
                binary, script,
            ))
        } else {
            Arc::new(move || {
                // Validate at pool start as well as before the first recognition. The
                // sidecar receives model paths via its environment; other CLIs can use
                // the same contract or their own flags in MYLIKE_OCR_ARGS.
                if let Some(models) = &models {
                    for path in [
                        &models.detection_path,
                        &models.recognition_path,
                        &models.dictionary_path,
                    ] {
                        if !path.is_file() {
                            return Err(AppError::new(
                                "TRANSCRIPTION_OCR_LOAD_FAILED",
                                format!("PaddleOCR 模型文件不存在：{}。", path.display()),
                            ));
                        }
                    }
                }
                Ok(Arc::new(CommandOcrEngine::new(
                    runner.clone(),
                    binary.clone(),
                    args.clone(),
                ))
                    as Arc<
                        dyn mylike_services::transcription_engine::OcrEngine,
                    >)
            })
        };
    Some(Arc::new(SubtitleOcrPool::with_options(
        factory,
        OcrPoolOptions::default(),
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ocr_args_accept_json_paths_with_spaces() {
        assert_eq!(
            parse_ocr_args(r#"["--script","C:/My App/ocr.cjs"]"#).unwrap(),
            vec!["--script", "C:/My App/ocr.cjs"]
        );
        assert!(parse_ocr_args(r#"["--script", 3]"#).is_err());
        assert!(parse_ocr_args(r#"["bad\0arg"]"#).is_err());
    }

    #[test]
    fn ocr_args_accept_simple_flags_and_empty_values() {
        assert!(parse_ocr_args("  ").unwrap().is_empty());
        assert_eq!(
            parse_ocr_args("--json --lang zh").unwrap(),
            vec!["--json", "--lang", "zh"]
        );
    }

    #[cfg(feature = "native-ocr")]
    #[test]
    fn packaged_runtime_dll_finds_model_directory_layout() {
        let temp = tempfile::tempdir().unwrap();
        let models = temp.path().join("ocr/models");
        std::fs::create_dir_all(&models).unwrap();
        let detection = models.join("ch_PP-OCRv4_det_infer.onnx");
        std::fs::write(&detection, b"det").unwrap();
        let packaged = models.join("onnxruntime.dll");
        std::fs::write(&packaged, b"dll").unwrap();
        let found = packaged_runtime_dll(&detection, Some(temp.path()), None).unwrap();
        assert_eq!(found, packaged);
        // Missing DLL and no packaged layout -> None, which selects the CLI fallback.
        let empty = tempfile::tempdir().unwrap();
        let orphan_detection = empty.path().join("ocr/models/det.onnx");
        assert_eq!(
            packaged_runtime_dll(&orphan_detection, Some(empty.path()), Some(empty.path())),
            None
        );
    }

    #[cfg(feature = "native-ocr")]
    #[test]
    fn native_pool_is_created_from_model_dir_and_dll_env() {
        let temp = tempfile::tempdir().unwrap();
        for name in [
            "ch_PP-OCRv4_det_infer.onnx",
            "ch_PP-OCRv4_rec_infer.onnx",
            "ppocr_keys_v1.txt",
        ] {
            std::fs::write(temp.path().join(name), b"fixture").unwrap();
        }
        let dll = temp.path().join("onnxruntime.dll");
        std::fs::write(&dll, b"fixture").unwrap();
        let previous_model_dir = std::env::var_os("MYLIKE_OCR_MODEL_DIR");
        let previous_dll = std::env::var_os("MYLIKE_ONNXRUNTIME_DLL");
        std::env::set_var("MYLIKE_OCR_MODEL_DIR", temp.path());
        std::env::set_var("MYLIKE_ONNXRUNTIME_DLL", &dll);
        let pool = configured_native_ocr_pool(None);
        match previous_model_dir {
            Some(value) => std::env::set_var("MYLIKE_OCR_MODEL_DIR", value),
            None => std::env::remove_var("MYLIKE_OCR_MODEL_DIR"),
        }
        match previous_dll {
            Some(value) => std::env::set_var("MYLIKE_ONNXRUNTIME_DLL", value),
            None => std::env::remove_var("MYLIKE_ONNXRUNTIME_DLL"),
        }
        let pool = pool.expect("native pool selected when model dir and dll exist");
        // Engines are lazy: starting the pool must not load ONNX Runtime yet.
        assert!(pool.start());
        assert_eq!(
            pool.metrics().created_engines,
            OcrPoolOptions::default().worker_count
        );
        pool.dispose();
    }
}
