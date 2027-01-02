//! `main/log-file.ts`: serialized, best-effort local log writer. Logging must
//! never fail an operation.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct LogFile {
    directory: PathBuf,
    pending: Mutex<()>,
}

impl LogFile {
    pub fn new(directory: impl AsRef<Path>) -> Self {
        Self {
            directory: directory.as_ref().to_path_buf(),
            pending: Mutex::new(()),
        }
    }

    pub fn directory(&self) -> &Path {
        &self.directory
    }

    /// Appends one line (a trailing `\n` is added). Errors are swallowed after
    /// being reported through `on_error`, mirroring the TS `.catch(console.error)`.
    pub fn append(&self, file: &str, line: &str) {
        self.append_with(file, line, |_| {});
    }

    pub fn append_with(&self, file: &str, line: &str, on_error: impl FnOnce(String)) {
        let _guard = self.pending.lock().unwrap_or_else(|p| p.into_inner());
        let result = (|| -> std::io::Result<()> {
            std::fs::create_dir_all(&self.directory)?;
            let mut handle = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.directory.join(file))?;
            handle.write_all(line.as_bytes())?;
            handle.write_all(b"\n")?;
            Ok(())
        })();
        if let Err(error) = result {
            on_error(format!(
                "[MyLike] Failed to append local log file \"{file}\": {error}"
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_serialized_log_entries_in_a_local_file() {
        let root = tempfile::tempdir().unwrap();
        let logs = LogFile::new(root.path().join("logs"));
        logs.append("favorite-writeback.log", "first failure");
        logs.append("favorite-writeback.log", "second failure");
        let content =
            std::fs::read_to_string(root.path().join("logs").join("favorite-writeback.log"))
                .unwrap();
        assert_eq!(content, "first failure\nsecond failure\n");
    }

    #[test]
    fn never_fails_an_operation() {
        let root = tempfile::tempdir().unwrap();
        // A file where the directory should be makes every append fail.
        std::fs::write(root.path().join("logs"), "not a directory").unwrap();
        let logs = LogFile::new(root.path().join("logs"));
        let mut errors = Vec::new();
        logs.append_with("a.log", "line", |error| errors.push(error));
        assert_eq!(errors.len(), 1);
    }
}
