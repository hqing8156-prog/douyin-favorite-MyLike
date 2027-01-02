//! PaddleOCR PP-OCRv4 model discovery.
//!
//! The Electron build resolves `@gutenye/ocr-models/node/assets` through
//! `createRequire` and rewrites `app.asar` to `app.asar.unpacked`.  The Rust
//! shell has no Node resolver, so this module accepts the Tauri resource
//! directory and the executable directory and checks the equivalent packaged
//! layouts explicitly.  It never downloads models.

use mylike_core::AppError;
use std::path::{Component, Path, PathBuf};

pub const DETECTION_MODEL_FILE: &str = "ch_PP-OCRv4_det_infer.onnx";
pub const RECOGNITION_MODEL_FILE: &str = "ch_PP-OCRv4_rec_infer.onnx";
pub const DICTIONARY_FILE: &str = "ppocr_keys_v1.txt";

const MODEL_FILES: [&str; 3] = [
    DETECTION_MODEL_FILE,
    RECOGNITION_MODEL_FILE,
    DICTIONARY_FILE,
];

/// Paths consumed by a PaddleOCR engine or by a CLI wrapper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubtitleOcrModels {
    pub detection_path: PathBuf,
    pub recognition_path: PathBuf,
    pub dictionary_path: PathBuf,
}

impl SubtitleOcrModels {
    /// Resolves the three PP-OCRv4 files in one directory.
    pub fn resolve_in(directory: &Path) -> Result<Self, AppError> {
        let missing: Vec<&str> = MODEL_FILES
            .into_iter()
            .filter(|name| !directory.join(name).is_file())
            .collect();
        if !missing.is_empty() {
            return Err(AppError::new(
                "TRANSCRIPTION_OCR_LOAD_FAILED",
                format!(
                    "PaddleOCR 模型目录不完整：{}（目录：{}）。",
                    missing.join("、"),
                    directory.display()
                ),
            ));
        }
        Ok(Self {
            detection_path: directory.join(DETECTION_MODEL_FILE),
            recognition_path: directory.join(RECOGNITION_MODEL_FILE),
            dictionary_path: directory.join(DICTIONARY_FILE),
        })
    }

    pub fn directory(&self) -> Option<&Path> {
        self.detection_path.parent()
    }
}

/// Mirrors Electron's `path.replace(`${sep}app.asar${sep}`, ...)` without
/// depending on the platform separator.
pub fn unpacked_path(path: &Path) -> PathBuf {
    let mut output = PathBuf::new();
    for component in path.components() {
        if component == Component::Normal(std::ffi::OsStr::new("app.asar")) {
            output.push("app.asar.unpacked");
        } else {
            output.push(component.as_os_str());
        }
    }
    output
}

fn push_unique(candidates: &mut Vec<PathBuf>, path: PathBuf) {
    if !candidates.contains(&path) {
        candidates.push(path);
    }
}

/// Packaged resource layouts in priority order.  The first two entries are
/// the preferred Tauri layout; the remaining entries preserve Electron's
/// `node_modules` / `app.asar.unpacked` structure for staged resources.
pub fn model_directory_candidates(
    resource_dir: Option<&Path>,
    executable_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for root in [resource_dir, executable_dir].into_iter().flatten() {
        for relative in [
            Path::new("ocr/models"),
            Path::new("node_modules/@gutenye/ocr-models/node/assets"),
            Path::new("node_modules/@gutenye/ocr-models/assets"),
            Path::new("app.asar.unpacked/node_modules/@gutenye/ocr-models/node/assets"),
            Path::new("app.asar.unpacked/node_modules/@gutenye/ocr-models/assets"),
            Path::new("resources/ocr/models"),
            Path::new("resources/node_modules/@gutenye/ocr-models/node/assets"),
            Path::new("resources/app.asar.unpacked/node_modules/@gutenye/ocr-models/node/assets"),
            Path::new("@gutenye/ocr-models/node/assets"),
        ] {
            push_unique(&mut candidates, root.join(relative));
        }
    }
    if let Ok(current_dir) = std::env::current_dir() {
        for relative in [
            Path::new("node_modules/@gutenye/ocr-models/node/assets"),
            Path::new("app.asar.unpacked/node_modules/@gutenye/ocr-models/node/assets"),
        ] {
            push_unique(&mut candidates, current_dir.join(relative));
        }
    }
    candidates
}

/// Resolves packaged PaddleOCR models, preferring `resource_dir` over the
/// executable directory.  A missing model is a load failure, never a silent
/// speech-only success at this layer; the transcription orchestrator applies
/// the documented degradation policy.
pub fn resolve_subtitle_ocr_models(
    resource_dir: Option<&Path>,
    executable_dir: Option<&Path>,
) -> Result<SubtitleOcrModels, AppError> {
    // An explicitly supplied resource directory may already be the model
    // directory itself (MYLIKE_OCR_MODEL_DIR / native adapter configuration).
    if let Some(directory) = resource_dir {
        if let Ok(models) = SubtitleOcrModels::resolve_in(directory) {
            return Ok(models);
        }
    }
    let candidates = model_directory_candidates(resource_dir, executable_dir);
    for directory in &candidates {
        if let Ok(models) = SubtitleOcrModels::resolve_in(directory) {
            return Ok(models);
        }
    }
    let attempted = candidates
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join("; ");
    Err(AppError::new(
        "TRANSCRIPTION_OCR_LOAD_FAILED",
        format!(
            "无法加载 PaddleOCR PP-OCRv4 模型：需要 {}、{}、{}。已检查：{}。",
            DETECTION_MODEL_FILE, RECOGNITION_MODEL_FILE, DICTIONARY_FILE, attempted
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_models(directory: &Path) {
        std::fs::create_dir_all(directory).unwrap();
        for name in MODEL_FILES {
            std::fs::write(directory.join(name), b"fixture").unwrap();
        }
    }

    #[test]
    fn resolves_ppocrv4_files_in_one_directory() {
        let temp = tempfile::tempdir().unwrap();
        write_models(temp.path());
        let models = SubtitleOcrModels::resolve_in(temp.path()).unwrap();
        assert_eq!(
            models.detection_path,
            temp.path().join(DETECTION_MODEL_FILE)
        );
        assert_eq!(
            models.recognition_path,
            temp.path().join(RECOGNITION_MODEL_FILE)
        );
        assert_eq!(models.dictionary_path, temp.path().join(DICTIONARY_FILE));
    }

    #[test]
    fn missing_model_reports_load_failed_and_file_name() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join(DETECTION_MODEL_FILE), b"fixture").unwrap();
        let error = SubtitleOcrModels::resolve_in(temp.path()).unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_LOAD_FAILED");
        assert!(error.message.contains(RECOGNITION_MODEL_FILE));
        assert!(error.message.contains(DICTIONARY_FILE));
    }

    #[test]
    fn packaged_resource_directory_wins_over_executable_directory() {
        let temp = tempfile::tempdir().unwrap();
        let resource = temp.path().join("resources");
        let executable = temp.path().join("app");
        write_models(&resource.join("ocr/models"));
        write_models(&executable.join("resources/ocr/models"));
        let models = resolve_subtitle_ocr_models(Some(&resource), Some(&executable)).unwrap();
        assert_eq!(
            models.directory(),
            Some(resource.join("ocr/models").as_path())
        );
    }

    #[test]
    fn accepts_an_explicit_model_directory_without_appending_layouts() {
        let temp = tempfile::tempdir().unwrap();
        write_models(temp.path());
        let models = resolve_subtitle_ocr_models(Some(temp.path()), None).unwrap();
        assert_eq!(
            models.detection_path,
            temp.path().join(DETECTION_MODEL_FILE)
        );
    }

    #[test]
    fn resolves_electron_app_asar_unpacked_layout() {
        let temp = tempfile::tempdir().unwrap();
        let resource = temp.path().join("resources");
        write_models(
            &resource.join("app.asar.unpacked/node_modules/@gutenye/ocr-models/node/assets"),
        );
        let models = resolve_subtitle_ocr_models(Some(&resource), None).unwrap();
        assert!(models
            .detection_path
            .to_string_lossy()
            .contains("app.asar.unpacked"));
    }

    #[test]
    fn rewrites_only_the_app_asar_component() {
        let path = Path::new("C:/Apps/MyLike/resources/app.asar/node_modules/model.onnx");
        assert_eq!(
            unpacked_path(path),
            PathBuf::from("C:/Apps/MyLike/resources/app.asar.unpacked/node_modules/model.onnx")
        );
        let ordinary = Path::new("C:/Apps/app.asar.backup/model.onnx");
        assert_eq!(unpacked_path(ordinary), ordinary);
    }
}
