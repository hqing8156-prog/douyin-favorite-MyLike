//! `transcribeVideo` command handler (`application.ts` media group).

use crate::state::AppState;
use mylike_core::{media_url_expired, safe_media_url, AppError};
use mylike_services::sense_voice_model::resolve_sense_voice_model_directory;
use mylike_services::traits::EventSink;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;

impl AppState {
    pub(crate) async fn handle_transcribe_video(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input.get("accountId").and_then(Value::as_str).unwrap_or("");
        let work_id = input.get("workId").and_then(Value::as_str).unwrap_or("");
        let remote = input.get("url").and_then(Value::as_str).unwrap_or("");
        // Structural validation already ran in `validate`; these are the
        // business-layer codes from `Application.execute`, not INVALID_INPUT.
        let url = safe_media_url(remote).ok_or_else(|| {
            AppError::new(
                "TRANSCRIPTION_URL_INVALID",
                "视频地址无效，请刷新播放地址后重试。",
            )
        })?;
        if media_url_expired(&url, self.clock.now_ms()) {
            return Err(AppError::new(
                "TRANSCRIPTION_URL_EXPIRED",
                "视频地址已过期，请刷新播放地址后重试。",
            ));
        }
        let preferences = self.store.call("appPreferences", serde_json::json!({}))?;
        let configured = preferences
            .get("senseVoiceModelPath")
            .and_then(Value::as_str)
            .unwrap_or("");
        let directory = std::env::var_os("MYLIKE_SENSE_VOICE_MODEL_DIR")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                resolve_sense_voice_model_directory(configured, &self.config.user_data)
            });
        // Default: full-video batch orchestration (local media copy, batched
        // frame extraction + resident OCR pool, batched 30s SenseVoice
        // windows). `MYLIKE_TRANSCRIPTION_MAX_SECONDS` stays a diagnostic
        // bound over the same batch path; the public contract is unchanged.
        let max_seconds = std::env::var("MYLIKE_TRANSCRIPTION_MAX_SECONDS")
            .ok()
            .and_then(|raw| raw.trim().parse::<f64>().ok())
            .filter(|limit| limit.is_finite() && *limit > 0.0);
        let outcome = match max_seconds {
            Some(limit) => {
                self.transcriber()
                    .transcribe_fast_prefix(
                        account_id,
                        work_id,
                        &url,
                        &directory.to_string_lossy(),
                        limit,
                    )
                    .await
            }
            None => {
                self.transcriber()
                    .transcribe_fast(account_id, work_id, &url, &directory.to_string_lossy())
                    .await
            }
        };
        let timestamp = crate::cover_precache::iso_timestamp(self.clock.now_ms());
        let log = |suffix: String| {
            // Logging never changes the command outcome (`EventSink::log_named`
            // is infallible), exactly like the fire-and-forget TS append.
            self.sink.log_named(
                mylike_services::video_transcription::VIDEO_TRANSCRIPTION_LOG,
                &format!("{timestamp} account={account_id} work={work_id} {suffix}"),
            );
        };
        match outcome {
            Ok(result) => {
                log(format!(
                    "result=success chars={}",
                    result.text.encode_utf16().count()
                ));
                serde_json::to_value(result).map_err(|error| {
                    AppError::new("INTERNAL_ERROR", format!("转写结果无法序列化：{error}"))
                })
            }
            Err(error) => {
                if error.code == "TRANSCRIPTION_CANCELLED" {
                    log("result=cancelled".to_string());
                } else {
                    log(format!("result=failed error={}", error.message));
                }
                Err(error)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mylike_services::transcription_engine::{
        AudioExtractor, FrameCrop, FrameExtractor, MediaInfo, MediaProber, SubtitleExtractor,
        Transcriber,
    };
    use mylike_services::video_transcription::{
        TranscriberFactory, VideoTranscriber, VIDEO_TRANSCRIPTION_LOG,
    };
    use mylike_services::BoxFuture;
    use serde_json::json;
    use std::path::Path;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct StubProber {
        error: Option<AppError>,
        duration: f64,
    }

    impl MediaProber for StubProber {
        fn probe<'a>(&'a self, _url: &'a str) -> BoxFuture<'a, Result<MediaInfo, AppError>> {
            let outcome = match &self.error {
                Some(error) => Err(error.clone()),
                None => Ok(MediaInfo {
                    duration_seconds: self.duration,
                    has_audio: true,
                    audio_start_seconds: 0.0,
                    video_start_seconds: 0.0,
                    text_subtitle_codecs: Vec::new(),
                }),
            };
            Box::pin(async move { outcome })
        }
    }

    struct StubAudio;

    impl AudioExtractor for StubAudio {
        fn extract<'a>(
            &'a self,
            _url: &'a str,
            _start_seconds: f64,
            _duration_seconds: f64,
            _sample_rate: u32,
            output: &'a Path,
        ) -> BoxFuture<'a, Result<PathBuf, AppError>> {
            let output = output.to_path_buf();
            Box::pin(async move {
                tokio::fs::write(&output, vec![0u8; 320])
                    .await
                    .map_err(|error| {
                        AppError::new("TRANSCRIPTION_MEDIA_FAILED", error.to_string())
                    })?;
                Ok(output)
            })
        }
    }

    struct StubSubtitles;

    impl SubtitleExtractor for StubSubtitles {
        fn extract<'a>(
            &'a self,
            _url: &'a str,
            _output: &'a Path,
        ) -> BoxFuture<'a, Result<Option<PathBuf>, AppError>> {
            Box::pin(async { Ok(None) })
        }
    }

    struct StubFrames;

    impl FrameExtractor for StubFrames {
        fn frame<'a>(
            &'a self,
            _url: &'a str,
            _time_seconds: f64,
            _crop: Option<FrameCrop>,
            _output: &'a Path,
        ) -> BoxFuture<'a, Result<PathBuf, AppError>> {
            Box::pin(async { Err(AppError::new("TRANSCRIPTION_MEDIA_FAILED", "unused")) })
        }
    }

    struct StubRecognizer {
        text: &'static str,
    }

    impl Transcriber for StubRecognizer {
        fn transcribe<'a>(
            &'a self,
            _audio: &'a Path,
            _language: Option<&'a str>,
        ) -> BoxFuture<'a, Result<String, AppError>> {
            let text = self.text.to_string();
            Box::pin(async move { Ok(text) })
        }
    }

    struct StubFactory {
        text: &'static str,
    }

    impl TranscriberFactory for StubFactory {
        fn create(&self, _model_directory: &Path) -> Arc<dyn Transcriber> {
            Arc::new(StubRecognizer { text: self.text })
        }
    }

    fn write_model_files(user_data: &Path) {
        let directory = user_data.join("models").join("sense-voice");
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(directory.join("model.int8.onnx"), b"model").unwrap();
        std::fs::write(directory.join("tokens.txt"), b"tokens").unwrap();
    }

    fn inject_transcriber(
        harness: &crate::testing::TestApp,
        prober: StubProber,
        text: &'static str,
    ) {
        let service = VideoTranscriber::new(
            harness.sink.clone(),
            Arc::new(mylike_services::traits::SystemClock),
            Arc::new(prober),
            Arc::new(StubAudio),
            Arc::new(StubSubtitles),
            Arc::new(StubFrames),
            Arc::new(StubFactory { text }),
        );
        harness
            .app
            .transcriber
            .set(Arc::new(service))
            .ok()
            .expect("transcriber not initialized yet");
    }

    fn input() -> Value {
        json!({
            "accountId": crate::testing::ACCOUNT,
            "workId": "work-1",
            "url": "https://v26-web.douyinvod.com/a.mp4",
        })
    }

    const ISO: &str = "2023-11-14T22:13:20.000Z";

    #[tokio::test]
    async fn transcribe_video_success_logs_result_and_char_count() {
        let clip = tempfile::tempdir().unwrap();
        let clip_path = clip.path().join("clip.mp4");
        std::fs::write(&clip_path, b"fixture").unwrap();
        let _env = ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::env::set_var("MYLIKE_TRANSCRIPTION_LOCAL_CLIP", &clip_path);

        let harness = crate::testing::build();
        write_model_files(harness.user_data.path());
        inject_transcriber(
            &harness,
            StubProber {
                error: None,
                duration: 1.0,
            },
            "😀字幕",
        );
        let value = harness
            .app
            .handle_transcribe_video(&input())
            .await
            .expect("success");
        std::env::remove_var("MYLIKE_TRANSCRIPTION_LOCAL_CLIP");

        let text = value["text"].as_str().expect("text");
        assert!(text.contains('😀'), "{text}");
        let chars = text.encode_utf16().count();
        assert_ne!(
            chars,
            text.chars().count(),
            "emoji must count as two UTF-16 units"
        );
        let lines = harness.sink.named_log(VIDEO_TRANSCRIPTION_LOG);
        let result_line = lines
            .iter()
            .find(|line| line.contains("result="))
            .expect("result log line");
        assert_eq!(
            result_line,
            &format!(
                "{ISO} account={} work=work-1 result=success chars={chars}",
                crate::testing::ACCOUNT
            )
        );
        // Progress lines emitted by the transcriber share the same named file.
        assert!(
            lines.iter().any(|line| line.contains("phase=recognizing ")),
            "{lines:?}"
        );
    }

    #[tokio::test]
    async fn transcribe_video_failure_logs_error_message_and_returns_it() {
        let harness = crate::testing::build();
        write_model_files(harness.user_data.path());
        inject_transcriber(
            &harness,
            StubProber {
                error: Some(AppError::new("TRANSCRIPTION_MEDIA_FAILED", "探测失败。")),
                duration: 1.0,
            },
            "unused",
        );
        let error = harness
            .app
            .handle_transcribe_video(&input())
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_MEDIA_FAILED");
        assert_eq!(error.message, "探测失败。");
        let lines = harness.sink.named_log(VIDEO_TRANSCRIPTION_LOG);
        let result_line = lines
            .iter()
            .find(|line| line.contains("result="))
            .expect("result log line");
        assert_eq!(
            result_line,
            &format!(
                "{ISO} account={} work=work-1 result=failed error=探测失败。",
                crate::testing::ACCOUNT
            )
        );
    }

    #[tokio::test]
    async fn transcribe_video_cancelled_logs_cancelled_without_error() {
        let harness = crate::testing::build();
        write_model_files(harness.user_data.path());
        inject_transcriber(
            &harness,
            StubProber {
                error: Some(AppError::new(
                    "TRANSCRIPTION_CANCELLED",
                    "转写已被新的转写请求取代。",
                )),
                duration: 1.0,
            },
            "unused",
        );
        let error = harness
            .app
            .handle_transcribe_video(&input())
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_CANCELLED");
        let lines = harness.sink.named_log(VIDEO_TRANSCRIPTION_LOG);
        let result_line = lines
            .iter()
            .find(|line| line.contains("result="))
            .expect("result log line");
        assert_eq!(
            result_line,
            &format!(
                "{ISO} account={} work=work-1 result=cancelled",
                crate::testing::ACCOUNT
            )
        );
        assert!(!result_line.contains("error="));
        assert_eq!(
            harness
                .sink
                .named_logs()
                .iter()
                .filter(|(file, _)| file == VIDEO_TRANSCRIPTION_LOG)
                .count(),
            lines.len()
        );
    }

    #[test]
    fn result_log_lines_use_the_existing_javascript_iso_formatter() {
        assert_eq!(crate::cover_precache::iso_timestamp(1_700_000_000_000), ISO);
    }
}
