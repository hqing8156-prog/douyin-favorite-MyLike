//! `main/data-maintenance.ts` + `main/storage/usage.ts`: data directory info,
//! opening folders and log files. OS access goes through [`OsServices`].

use crate::traits::OsServices;
use mylike_core::AppError;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Actual shared metadata files, including committed WAL data and SQLite's
/// shared-memory file.
pub fn metadata_bytes(folder: &Path) -> Result<u64, AppError> {
    let failed = || {
        AppError::new(
            "DATA_INFO_FAILED",
            "无法读取数据占用信息，请检查数据目录权限。",
        )
    };
    let info = std::fs::metadata(folder).map_err(|_| failed())?;
    if !info.is_dir() {
        return Err(failed());
    }
    let mut total = 0u64;
    for name in ["mylike.sqlite", "mylike.sqlite-wal", "mylike.sqlite-shm"] {
        match std::fs::metadata(folder.join(name)) {
            Ok(info) if info.is_file() => total += info.len(),
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(failed()),
        }
    }
    Ok(total)
}

pub const LOG_NAMES: [&str; 5] = [
    "cover-refresh",
    "duration-refresh",
    "author-id-refresh",
    "like-order",
    "unavailable-refresh",
];

pub struct DataMaintenance {
    user_data: PathBuf,
    os: Arc<dyn OsServices>,
}

impl DataMaintenance {
    pub fn new(user_data: impl Into<PathBuf>, os: Arc<dyn OsServices>) -> Self {
        Self {
            user_data: user_data.into(),
            os,
        }
    }

    pub fn logs_folder(&self) -> PathBuf {
        self.user_data.join("logs")
    }

    /// `DataInfo` without the cache/cover parts S5 aggregates.
    pub fn info(&self, backup_folder: &str) -> Result<Value, AppError> {
        let failed = || {
            AppError::new(
                "DATA_INFO_FAILED",
                "无法读取数据占用信息，请检查数据目录权限。",
            )
        };
        let metadata = metadata_bytes(&self.user_data).map_err(|_| failed())?;
        let mut backups = Vec::new();
        match std::fs::read_dir(backup_folder) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.ends_with(".sqlite") {
                        backups.push(entry.path());
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(failed()),
        }
        let mut backups_bytes = 0u64;
        for file in &backups {
            match std::fs::metadata(file) {
                Ok(info) => backups_bytes += info.len(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(failed()),
            }
        }
        Ok(json!({
            "folder": self.user_data.to_string_lossy(),
            "backupsFolder": backup_folder,
            "metadataBytes": metadata,
            "backupsCount": backups.len(),
            "backupsBytes": backups_bytes,
        }))
    }

    /// Creates the folder when missing and opens it with the system shell.
    pub fn open(&self, folder: &str) -> Result<(), AppError> {
        std::fs::create_dir_all(folder)
            .map_err(|_| AppError::new("OPEN_FOLDER_FAILED", "无法打开数据目录，请稍后重试。"))?;
        self.os.open_path(folder)
    }

    /// Creates the log file when missing, then opens it (notepad on Windows).
    pub fn open_log(&self, name: &str) -> Result<(), AppError> {
        if !LOG_NAMES.contains(&name) {
            return Err(AppError::invalid_input());
        }
        let folder = self.logs_folder();
        std::fs::create_dir_all(&folder)
            .map_err(|_| AppError::new("OPEN_LOG_FAILED", "无法打开日志文件，请稍后重试。"))?;
        let file = folder.join(format!("{name}.log"));
        if !file.exists() {
            std::fs::write(&file, "")
                .map_err(|_| AppError::new("OPEN_LOG_FAILED", "无法打开日志文件，请稍后重试。"))?;
        }
        if cfg!(windows) && spawn_notepad(&file).is_ok() {
            return Ok(());
        }
        self.os
            .open_path(file.to_str().unwrap_or_default())
            .map_err(|_| AppError::new("OPEN_LOG_FAILED", "无法打开日志文件，请稍后重试。"))
    }
}

fn spawn_notepad(file: &Path) -> std::io::Result<()> {
    use std::process::{Command, Stdio};
    let mut child = Command::new("notepad.exe")
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    // Detach: the editor outlives this process.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeOs {
        opened: Mutex<Vec<String>>,
        fail: bool,
    }

    impl OsServices for FakeOs {
        fn open_path(&self, path: &str) -> Result<(), AppError> {
            self.opened.lock().unwrap().push(path.to_string());
            if self.fail {
                return Err(AppError::new(
                    "OPEN_FOLDER_FAILED",
                    "无法打开数据目录，请稍后重试。",
                ));
            }
            Ok(())
        }
        fn open_url(&self, _url: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn pick_directory(&self, _title: &str) -> Result<Option<String>, AppError> {
            Ok(None)
        }
        fn write_clipboard(&self, _text: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn notify(&self, _title: &str, _body: &str) {}
    }

    #[test]
    fn counts_database_wal_and_shared_memory_only() {
        let folder = tempfile::tempdir().unwrap();
        assert_eq!(metadata_bytes(folder.path()).unwrap(), 0);
        std::fs::write(folder.path().join("mylike.sqlite"), vec![0u8; 2048]).unwrap();
        std::fs::write(folder.path().join("mylike.sqlite-wal"), vec![0u8; 512]).unwrap();
        std::fs::write(folder.path().join("mylike.sqlite-shm"), vec![0u8; 128]).unwrap();
        std::fs::create_dir_all(folder.path().join("backups")).unwrap();
        std::fs::write(
            folder.path().join("backups").join("copy.sqlite"),
            vec![0u8; 4096],
        )
        .unwrap();
        std::fs::write(folder.path().join("media-cache"), vec![0u8; 4096]).unwrap();
        assert_eq!(metadata_bytes(folder.path()).unwrap(), 2688);
    }

    #[test]
    fn reports_unreadable_paths_instead_of_zero_usage() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("file");
        std::fs::write(&file, "").unwrap();
        let error = metadata_bytes(&file).unwrap_err();
        assert_eq!(error.code, "DATA_INFO_FAILED");
    }

    #[test]
    fn info_reports_backups_and_metadata() {
        let user_data = tempfile::tempdir().unwrap();
        let backups = tempfile::tempdir().unwrap();
        std::fs::write(user_data.path().join("mylike.sqlite"), vec![0u8; 100]).unwrap();
        std::fs::write(backups.path().join("a.sqlite"), vec![0u8; 10]).unwrap();
        std::fs::write(backups.path().join("b.sqlite"), vec![0u8; 20]).unwrap();
        std::fs::write(backups.path().join("c.txt"), vec![0u8; 30]).unwrap();
        let os = Arc::new(FakeOs::default());
        let maintenance = DataMaintenance::new(user_data.path(), os.clone());
        let info = maintenance.info(backups.path().to_str().unwrap()).unwrap();
        assert_eq!(info["metadataBytes"], 100);
        assert_eq!(info["backupsCount"], 2);
        assert_eq!(info["backupsBytes"], 30);
    }

    #[test]
    fn open_creates_the_folder_and_open_log_creates_the_file() {
        let user_data = tempfile::tempdir().unwrap();
        let os = Arc::new(FakeOs::default());
        let maintenance = DataMaintenance::new(user_data.path(), os.clone());
        let target = user_data.path().join("nested").join("folder");
        maintenance.open(target.to_str().unwrap()).unwrap();
        assert!(target.exists());
        assert_eq!(os.opened.lock().unwrap().len(), 1);

        maintenance.open_log("cover-refresh").unwrap();
        assert!(maintenance.logs_folder().join("cover-refresh.log").exists());
        assert!(maintenance.open_log("unknown").is_err());
    }
}
