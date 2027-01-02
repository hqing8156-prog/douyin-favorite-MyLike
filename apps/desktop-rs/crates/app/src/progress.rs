//! Progress events (`src/shared/channels.ts` + the DTOs in `contracts.ts`).
//!
//! `mylike-services` produces raw byte counters; this module owns the wire
//! shapes and the channel names so `src-tauri` only has to forward them.

use mylike_services::traits::EventSink;
use mylike_services::transcription::TranscriptionProgress;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

pub const CHANNEL: &str = "mylike:command";
pub const WINDOW_CONTROL: &str = "mylike:window-control";
pub const CHANGED: &str = "mylike:changed";
pub const TOP_CONTROLS_VISIBILITY: &str = "mylike:top-controls-visibility";
pub const TRANSCRIPTION_PROGRESS: &str = "mylike:transcription-progress";
pub const DOWNLOAD_PROGRESS: &str = "mylike:download-progress";
pub const DRAWER_IMPORT_PROGRESS: &str = "mylike:drawer-import-progress";
pub const UPDATE_PROGRESS: &str = "mylike:update-progress";
pub const SENSE_VOICE_PROGRESS: &str = "mylike:sense-voice-progress";
pub const FOLIO_PROGRESS: &str = "mylike:folio-progress";
pub const BEFORE_QUIT: &str = "mylike:before-quit";
pub const QUIT_READY: &str = "mylike:quit-ready";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdateDownloadState {
    Downloading,
    Installing,
    Done,
    Failed,
}

/// `UpdateDownloadProgress` (`contracts.ts:910`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub state: UpdateDownloadState,
    pub asset_name: String,
    pub received_bytes: i64,
    pub total_bytes: Option<i64>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResourceDownloadState {
    Downloading,
    Done,
    Failed,
}

/// `SenseVoiceDownloadProgress` (`contracts.ts:926`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SenseVoiceDownloadProgress {
    pub state: ResourceDownloadState,
    pub received_bytes: i64,
    pub total_bytes: i64,
    pub message: Option<String>,
}

/// `FolioDownloadProgress` (`contracts.ts:943`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolioDownloadProgress {
    pub state: ResourceDownloadState,
    pub received_bytes: i64,
    pub total_bytes: i64,
    pub message: Option<String>,
}

/// `DrawerImportBatchProgress` (`contracts.ts:1117`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawerImportBatchProgress {
    pub index: i64,
    pub total: i64,
    pub succeeded: i64,
    pub skipped_collections: i64,
    pub failed: i64,
    pub added: i64,
}

/// `DrawerImportFailure` (`contracts.ts:1128`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawerImportFailure {
    pub mix_id: String,
    pub title: String,
    pub message: String,
}

/// `DrawerImportProgress` (`contracts.ts:1093`) as published on
/// `mylike:drawer-import-progress`; the internal `cancel` flag never leaves
/// the process (`publishDrawerImport` strips it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawerImportProgress {
    pub id: String,
    pub account_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub phase: String,
    pub page: i64,
    pub imported: i64,
    pub skipped: i64,
    pub title: String,
    pub drawer_id: Option<String>,
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch: Option<DrawerImportBatchProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failures: Option<Vec<DrawerImportFailure>>,
}

impl DrawerImportProgress {
    pub fn new(
        id: impl Into<String>,
        account_id: impl Into<String>,
        mode: &str,
        title: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            account_id: account_id.into(),
            mode: Some(mode.to_string()),
            phase: "resolving".into(),
            page: 0,
            imported: 0,
            skipped: 0,
            title: title.into(),
            drawer_id: None,
            message: None,
            batch: None,
            failures: None,
        }
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

/// Emits the assembled payloads on their `channels.ts` names.
#[derive(Clone)]
pub struct ProgressEmitter {
    sink: Arc<dyn EventSink>,
}

impl ProgressEmitter {
    pub fn new(sink: Arc<dyn EventSink>) -> Self {
        Self { sink }
    }

    pub fn update(&self, progress: &UpdateDownloadProgress) {
        self.sink.emit(
            UPDATE_PROGRESS,
            serde_json::to_value(progress).unwrap_or(Value::Null),
        );
    }

    pub fn sense_voice(&self, progress: &SenseVoiceDownloadProgress) {
        self.sink.emit(
            SENSE_VOICE_PROGRESS,
            serde_json::to_value(progress).unwrap_or(Value::Null),
        );
    }

    pub fn folio(&self, progress: &FolioDownloadProgress) {
        self.sink.emit(
            FOLIO_PROGRESS,
            serde_json::to_value(progress).unwrap_or(Value::Null),
        );
    }

    pub fn drawer_import(&self, progress: &DrawerImportProgress) {
        self.sink.emit(DRAWER_IMPORT_PROGRESS, progress.to_value());
    }

    pub fn transcription(&self, progress: &TranscriptionProgress) {
        self.sink.emit(
            TRANSCRIPTION_PROGRESS,
            serde_json::to_value(progress).unwrap_or(Value::Null),
        );
    }

    pub fn download(&self, payload: Value) {
        self.sink.emit(DOWNLOAD_PROGRESS, payload);
    }
}

/// `(receivedBytes, totalBytes)` → progress DTO, used by the update / model /
/// resource download orchestrations.
pub fn update_progress(
    state: UpdateDownloadState,
    asset_name: &str,
    received: u64,
    total: Option<u64>,
    message: Option<String>,
) -> UpdateDownloadProgress {
    UpdateDownloadProgress {
        state,
        asset_name: asset_name.to_string(),
        received_bytes: received as i64,
        total_bytes: total.map(|value| value as i64),
        message,
    }
}

pub fn sense_voice_progress(
    state: ResourceDownloadState,
    received: u64,
    total: u64,
    message: Option<String>,
) -> SenseVoiceDownloadProgress {
    SenseVoiceDownloadProgress {
        state,
        received_bytes: received as i64,
        total_bytes: total as i64,
        message,
    }
}

pub fn folio_progress(
    state: ResourceDownloadState,
    received: u64,
    total: u64,
    message: Option<String>,
) -> FolioDownloadProgress {
    FolioDownloadProgress {
        state,
        received_bytes: received as i64,
        total_bytes: total as i64,
        message,
    }
}

/// `DownloadProgress` for the single-video command (`index.ts`): one item, no
/// fraction, `totalBytes` may be unknown.
pub fn single_download_progress(
    account_id: &str,
    work_id: &str,
    received: u64,
    total: Option<u64>,
) -> Value {
    json!({
        "accountId": account_id,
        "workId": work_id,
        "current": 1,
        "total": 1,
        "receivedBytes": received as i64,
        "totalBytes": total.map(|value| value as i64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mylike_services::traits::RecordingSink;
    use mylike_services::transcription::{TimedTranscriptSegment, TranscriptionPhase};

    #[test]
    fn update_progress_shape_matches_the_contract() {
        let value = serde_json::to_value(update_progress(
            UpdateDownloadState::Downloading,
            "MyLike-1.2.3-win-x64-setup.exe",
            10,
            Some(100),
            None,
        ))
        .unwrap();
        assert_eq!(value["state"], "downloading");
        assert_eq!(value["assetName"], "MyLike-1.2.3-win-x64-setup.exe");
        assert_eq!(value["receivedBytes"], 10);
        assert_eq!(value["totalBytes"], 100);
        assert_eq!(value["message"], Value::Null);

        let installing = serde_json::to_value(update_progress(
            UpdateDownloadState::Installing,
            "a.exe",
            5,
            None,
            Some("安装中".into()),
        ))
        .unwrap();
        assert_eq!(installing["state"], "installing");
        assert_eq!(installing["totalBytes"], Value::Null);
        assert_eq!(installing["message"], "安装中");
    }

    #[test]
    fn resource_progress_shapes_match_the_contract() {
        let sense = serde_json::to_value(sense_voice_progress(
            ResourceDownloadState::Done,
            7,
            7,
            None,
        ))
        .unwrap();
        assert_eq!(sense["state"], "done");
        assert_eq!(sense["receivedBytes"], 7);
        assert_eq!(sense["totalBytes"], 7);
        assert_eq!(sense["message"], Value::Null);

        let folio = serde_json::to_value(folio_progress(
            ResourceDownloadState::Failed,
            0,
            33_400_000,
            Some("资源文件不完整".into()),
        ))
        .unwrap();
        assert_eq!(folio["state"], "failed");
        assert_eq!(folio["totalBytes"], 33_400_000i64);
        assert_eq!(folio["message"], "资源文件不完整");
    }

    #[test]
    fn drawer_import_progress_omits_absent_optional_fields() {
        let progress = DrawerImportProgress::new("run-1", "acc", "import", "");
        let value = progress.to_value();
        assert_eq!(value["id"], "run-1");
        assert_eq!(value["phase"], "resolving");
        assert_eq!(value["drawerId"], Value::Null);
        assert_eq!(value["message"], Value::Null);
        assert!(value.get("batch").is_none());
        assert!(value.get("failures").is_none());
        assert!(value.get("cancel").is_none());

        let mut with_batch = progress.clone();
        with_batch.batch = Some(DrawerImportBatchProgress {
            index: 1,
            total: 2,
            succeeded: 0,
            skipped_collections: 0,
            failed: 0,
            added: 0,
        });
        with_batch.failures = Some(vec![DrawerImportFailure {
            mix_id: "1".into(),
            title: "合集".into(),
            message: "失败".into(),
        }]);
        let value = with_batch.to_value();
        assert_eq!(value["batch"]["total"], 2);
        assert_eq!(value["failures"][0]["mixId"], "1");
    }

    #[test]
    fn emitter_uses_the_channel_names_from_channels_ts() {
        let sink = Arc::new(RecordingSink::new());
        let emitter = ProgressEmitter::new(sink.clone());
        emitter.update(&update_progress(
            UpdateDownloadState::Done,
            "a.exe",
            1,
            Some(1),
            None,
        ));
        emitter.sense_voice(&sense_voice_progress(
            ResourceDownloadState::Downloading,
            0,
            10,
            None,
        ));
        emitter.folio(&folio_progress(
            ResourceDownloadState::Downloading,
            0,
            10,
            None,
        ));
        emitter.drawer_import(&DrawerImportProgress::new("r", "a", "import", ""));
        emitter.download(single_download_progress("acc", "1", 5, Some(10)));
        emitter.transcription(&TranscriptionProgress {
            account_id: "acc".into(),
            work_id: "1".into(),
            phase: TranscriptionPhase::Recognizing,
            current_chunk: 1,
            total_chunks: 2,
            text: "文本".into(),
            segments: Some(vec![TimedTranscriptSegment {
                time_seconds: 0.0,
                text: "文本".into(),
            }]),
        });

        let channels: Vec<String> = sink
            .emitted()
            .into_iter()
            .map(|(channel, _)| channel)
            .collect();
        assert_eq!(
            channels,
            vec![
                UPDATE_PROGRESS.to_string(),
                SENSE_VOICE_PROGRESS.to_string(),
                FOLIO_PROGRESS.to_string(),
                DRAWER_IMPORT_PROGRESS.to_string(),
                DOWNLOAD_PROGRESS.to_string(),
                TRANSCRIPTION_PROGRESS.to_string(),
            ]
        );
        let payloads = sink.emitted();
        assert_eq!(payloads[4].1["current"], 1);
        assert_eq!(payloads[4].1["total"], 1);
        assert_eq!(payloads[4].1["totalBytes"], 10);
        assert_eq!(payloads[5].1["phase"], "recognizing");
        assert_eq!(payloads[5].1["segments"][0]["text"], "文本");
    }
}
