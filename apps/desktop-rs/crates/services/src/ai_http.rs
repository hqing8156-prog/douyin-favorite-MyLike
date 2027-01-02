//! Production adapters for the AI provider/media traits.
//!
//! Provider errors are reduced to the TS fixed public messages. The raw
//! transport error (with key removed) is kept only in `AppError::diagnostic`.

use crate::ai_classifier::{
    AiMedia, AiProvider, LlmClient, LlmRequest, VideoFrames, DEEPSEEK_CHAT_URL,
    DEEPSEEK_MODELS_URL, SILICONFLOW_CHAT_URL, SILICONFLOW_MODELS_URL,
    SILICONFLOW_TRANSCRIPTIONS_URL,
};
use crate::BoxFuture;
use mylike_core::{safe_media_url, slice_utf16, AppError};
use serde_json::Value;
use std::io::Write;
use std::process::Stdio;
use std::time::Duration;

const FRAME_FILTER: &str = "fps=1/8,scale=512:-1";
const VIDEO_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const MAX_VIDEO_BYTES: u64 = 512 * 1024 * 1024;
const BOUNDARY: &str = "----MyLikeAiClassifierBoundary7MA4YWxk";

fn ai_network(error: impl std::fmt::Display, api_key: &str) -> AppError {
    let diagnostic = error.to_string().replace(api_key, "[已隐藏]");
    AppError::new(
        "AI_NETWORK_ERROR",
        "无法连接 AI 服务，请检查网络连接和 API Key 格式后重试。",
    )
    .with_diagnostic(diagnostic)
}

fn provider_detail(body: &str, key: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let error = value.get("error").filter(|value| value.is_object());
    let message = error
        .and_then(|error| error.get("message"))
        .or_else(|| value.get("message"))
        .or_else(|| value.get("detail"))?
        .as_str()?;
    let safe = message.replace(key, "[已隐藏]");
    let normalized = safe.split_whitespace().collect::<Vec<_>>().join(" ");
    let detail = slice_utf16(&normalized, 240);
    (!detail.is_empty()).then_some(detail)
}

fn unparseable_response(status: u16) -> AppError {
    AppError::new(
        "AI_API_REJECTED",
        format!("AI 服务返回了无法解析的内容（HTTP {status}）。"),
    )
}

fn parse_json_response(status: u16, text: &str) -> Result<Value, AppError> {
    serde_json::from_str(text).map_err(|_| unparseable_response(status))
}

fn provider_rejection(status: u16, body: &str, provider: AiProvider, key: &str) -> AppError {
    let detail = provider_detail(body, key);
    if status == 401 {
        AppError::new(
            "AI_AUTH_REJECTED",
            format!(
                "{} 拒绝了 API Key（HTTP 401）。请确认使用该平台签发的有效 Key，且账户可用。",
                provider.display()
            ),
        )
    } else if status == 403 {
        AppError::new(
            "AI_ACCESS_REJECTED",
            format!(
                "{} 拒绝了当前请求（HTTP 403）。请检查账户状态、模型调用权限或额度。{}",
                provider.display(),
                detail
                    .map(|detail| format!(" 服务说明：{detail}"))
                    .unwrap_or_default()
            ),
        )
    } else {
        AppError::new(
            "AI_API_REJECTED",
            format!(
                "{} 请求失败（HTTP {status}），请检查账户额度或服务状态。{}",
                provider.display(),
                detail
                    .map(|detail| format!(" 服务说明：{detail}"))
                    .unwrap_or_default()
            ),
        )
    }
}

pub struct ReqwestLlmClient {
    client: reqwest::Client,
}

impl ReqwestLlmClient {
    pub fn new() -> Result<Self, AppError> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|error| ai_network(error, ""))?;
        Ok(Self { client })
    }

    async fn json(
        &self,
        provider: AiProvider,
        key: &str,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        let mut request = self.client.post(url).bearer_auth(key);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request
            .send()
            .await
            .map_err(|error| ai_network(error, key))?;
        let status = response.status().as_u16();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| ai_network(error, key))?;
        let text = String::from_utf8_lossy(&bytes);
        if !(200..300).contains(&status) {
            return Err(provider_rejection(status, &text, provider, key));
        }
        parse_json_response(status, &text)
    }
}

impl LlmClient for ReqwestLlmClient {
    fn request<'a>(&'a self, request: LlmRequest) -> BoxFuture<'a, Result<Value, AppError>> {
        Box::pin(async move {
            match request {
                LlmRequest::TestConnection { provider, api_key } => {
                    let url = if provider == AiProvider::DeepSeek {
                        DEEPSEEK_MODELS_URL
                    } else {
                        SILICONFLOW_MODELS_URL
                    };
                    let response = self
                        .client
                        .get(url)
                        .bearer_auth(&api_key)
                        .send()
                        .await
                        .map_err(|error| ai_network(error, &api_key))?;
                    let status = response.status().as_u16();
                    if !(200..300).contains(&status) {
                        let body = response.text().await.unwrap_or_default();
                        return Err(provider_rejection(status, &body, provider, &api_key));
                    }
                    Ok(Value::Null)
                }
                LlmRequest::Chat {
                    provider,
                    api_key,
                    body,
                } => {
                    let url = if provider == AiProvider::DeepSeek {
                        DEEPSEEK_CHAT_URL
                    } else {
                        SILICONFLOW_CHAT_URL
                    };
                    self.json(provider, &api_key, url, Some(&body)).await
                }
                LlmRequest::Transcribe { api_key, audio } => {
                    // Multipart is assembled explicitly to avoid credentials in
                    // debug logs and to keep the dependency feature set small.
                    let mut body = Vec::new();
                    for (name, value) in [("model", "FunAudioLLM/SenseVoiceSmall")] {
                        write!(body, "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").unwrap();
                    }
                    body.extend_from_slice(format!("--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.mp3\"\r\nContent-Type: audio/mpeg\r\n\r\n").as_bytes());
                    body.extend_from_slice(&audio);
                    body.extend_from_slice(format!("\r\n--{BOUNDARY}--\r\n").as_bytes());
                    let response = self
                        .client
                        .post(SILICONFLOW_TRANSCRIPTIONS_URL)
                        .bearer_auth(&api_key)
                        .header(
                            "Content-Type",
                            format!("multipart/form-data; boundary={BOUNDARY}"),
                        )
                        .body(body)
                        .send()
                        .await
                        .map_err(|error| ai_network(error, &api_key))?;
                    let status = response.status().as_u16();
                    let bytes = response
                        .bytes()
                        .await
                        .map_err(|error| ai_network(error, &api_key))?;
                    let text = String::from_utf8_lossy(&bytes);
                    if !(200..300).contains(&status) {
                        return Err(provider_rejection(
                            status,
                            &text,
                            AiProvider::SiliconFlow,
                            &api_key,
                        ));
                    }
                    parse_json_response(status, &text)
                }
            }
        })
    }
}

/// ffmpeg remote-stream extraction, with the same fallback/cap/filter as TS.
/// This client is bare: no CookieProvider and no Douyin engine session.
pub struct FfmpegAiMedia {
    http: reqwest::Client,
}

impl FfmpegAiMedia {
    pub fn new() -> Result<Self, AppError> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        Ok(Self {
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(300))
                .build()
                .map_err(|error| ai_network(error, ""))?,
        })
    }

    async fn download(&self, url: &str, target: &std::path::Path) -> Result<(), AppError> {
        let url = safe_media_url(url).ok_or_else(|| {
            AppError::new(
                "AI_VIDEO_READ_FAILED",
                "无法下载抖音视频，请检查网络或稍后重试。",
            )
        })?;
        let mut response = self
            .http
            .get(&url)
            .header("Referer", "https://www.douyin.com/")
            .send()
            .await
            .map_err(|_| {
                AppError::new(
                    "AI_VIDEO_READ_FAILED",
                    "无法下载抖音视频，请检查网络或稍后重试。",
                )
            })?;
        if !response.status().is_success() {
            return Err(AppError::new(
                "AI_VIDEO_READ_FAILED",
                format!("下载抖音视频失败（HTTP {}）。", response.status().as_u16()),
            ));
        }
        if response
            .content_length()
            .is_some_and(|length| length > MAX_VIDEO_BYTES)
        {
            return Err(video_too_large());
        }
        let mut file = std::fs::File::create(target)
            .map_err(|_| AppError::new("AI_VIDEO_READ_FAILED", "无法读取抖音视频数据。"))?;
        let mut size = 0u64;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| AppError::new("AI_VIDEO_READ_FAILED", "无法读取抖音视频数据。"))?
        {
            size += chunk.len() as u64;
            if size > MAX_VIDEO_BYTES {
                return Err(video_too_large());
            }
            file.write_all(&chunk)
                .map_err(|_| AppError::new("AI_VIDEO_READ_FAILED", "无法读取抖音视频数据。"))?;
        }
        Ok(())
    }

    async fn frames(
        &self,
        input: &[String],
        output: &std::path::Path,
    ) -> Result<Vec<Vec<u8>>, AppError> {
        let pattern = output.join("frame-%02d.jpg");
        let mut args = vec![
            "-hide_banner".to_string(),
            "-loglevel".into(),
            "error".into(),
            "-y".into(),
        ];
        args.extend_from_slice(input);
        args.extend([
            "-vf".into(),
            FRAME_FILTER.into(),
            "-frames:v".into(),
            "4".into(),
            "-q:v".into(),
            "5".into(),
            pattern.to_string_lossy().into_owned(),
        ]);
        run_ffmpeg(&args, Duration::from_secs(180), true).await?;
        let mut files = std::fs::read_dir(output)
            .map_err(|_| extraction_failed())?
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("frame-") && name.ends_with(".jpg"))
            })
            .collect::<Vec<_>>();
        files.sort();
        if files.is_empty() {
            return Err(AppError::new(
                "AI_VIDEO_FRAME_EXTRACTION_FAILED",
                "视频中没有可识别的画面。",
            ));
        }
        files
            .into_iter()
            .map(|path| std::fs::read(path).map_err(|_| extraction_failed()))
            .collect()
    }
}

fn video_too_large() -> AppError {
    AppError::new(
        "AI_VIDEO_TOO_LARGE",
        "视频文件超过 512 MB，已跳过画面识别。",
    )
}
fn extraction_failed() -> AppError {
    AppError::new(
        "AI_VIDEO_FRAME_EXTRACTION_FAILED",
        "无法从视频中提取关键帧。",
    )
}
fn ffmpeg_required() -> AppError {
    AppError::new(
        "AI_FFMPEG_REQUIRED",
        "视频画面识别需要在电脑上安装 FFmpeg，并确保 ffmpeg 命令可用。",
    )
}

/// Reason recorded when remote-stream extraction fails and is retried after
/// downloading. Missing ffmpeg is fatal and never falls back.
fn remote_failure_reason(error: &AppError) -> Option<String> {
    if error.code == "AI_FFMPEG_REQUIRED" {
        None
    } else {
        Some(error.message.clone())
    }
}

async fn run_ffmpeg(args: &[String], timeout: Duration, _required: bool) -> Result<(), AppError> {
    use tokio::process::Command;
    let mut command = Command::new("ffmpeg");
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        command.creation_flags(0x0800_0000);
    }
    let child = command.spawn().map_err(|_| ffmpeg_required())?;
    let output = tokio::time::timeout(timeout, child.wait_with_output()).await;
    match output {
        Ok(Ok(output)) if output.status.success() => Ok(()),
        Ok(Ok(_)) => Err(extraction_failed()),
        Ok(Err(_)) => Err(ffmpeg_required()),
        Err(_) => Err(AppError::new(
            "AI_VIDEO_FRAME_EXTRACTION_FAILED",
            "读取视频画面超时，已跳过该视频。",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_models_and_endpoints_are_fixed() {
        assert_eq!(
            DEEPSEEK_CHAT_URL,
            "https://api.deepseek.com/chat/completions"
        );
        assert_eq!(DEEPSEEK_MODELS_URL, "https://api.deepseek.com/models");
        assert_eq!(
            SILICONFLOW_CHAT_URL,
            "https://api.siliconflow.cn/v1/chat/completions"
        );
        assert_eq!(
            SILICONFLOW_MODELS_URL,
            "https://api.siliconflow.cn/v1/models"
        );
        assert_eq!(
            SILICONFLOW_TRANSCRIPTIONS_URL,
            "https://api.siliconflow.cn/v1/audio/transcriptions"
        );
        assert_eq!(FRAME_FILTER, "fps=1/8,scale=512:-1");
    }

    #[test]
    fn unparseable_transcribe_response_includes_http_status() {
        let error = parse_json_response(200, "<html>bad gateway</html>").unwrap_err();
        assert_eq!(error.code, "AI_API_REJECTED");
        assert_eq!(error.message, "AI 服务返回了无法解析的内容（HTTP 200）。");
        let error = parse_json_response(500, "<html>error</html>").unwrap_err();
        assert_eq!(error.code, "AI_API_REJECTED");
        assert_eq!(error.message, "AI 服务返回了无法解析的内容（HTTP 500）。");
        let parsed = parse_json_response(200, "{\"text\":\"ok\"}").unwrap();
        assert_eq!(parsed["text"], "ok");
    }

    #[test]
    fn remote_stream_failure_reason_is_kept_except_when_ffmpeg_is_missing() {
        let failed = remote_failure_reason(&extraction_failed());
        assert_eq!(failed.as_deref(), Some("无法从视频中提取关键帧。"));
        let timeout = AppError::new(
            "AI_VIDEO_FRAME_EXTRACTION_FAILED",
            "读取视频画面超时，已跳过该视频。",
        );
        assert_eq!(
            remote_failure_reason(&timeout).as_deref(),
            Some("读取视频画面超时，已跳过该视频。")
        );
        assert_eq!(remote_failure_reason(&ffmpeg_required()), None);
    }

    #[test]
    fn provider_reasons_are_bounded_and_keys_are_redacted() {
        let error = provider_rejection(
            403,
            "{\"message\":\"当前模型无调用权限。siliconflow-test-key\"}",
            AiProvider::SiliconFlow,
            "siliconflow-test-key",
        );
        assert_eq!(error.code, "AI_ACCESS_REJECTED");
        assert!(error
            .message
            .ends_with("服务说明：当前模型无调用权限。[已隐藏]"));
        assert!(!error.message.contains("siliconflow-test-key"));
        let network = ai_network("request failed: secret-key", "secret-key");
        assert_eq!(network.code, "AI_NETWORK_ERROR");
        assert!(!network.message.contains("secret-key"));
        assert_eq!(
            network.diagnostic.as_deref(),
            Some("request failed: [已隐藏]")
        );
        let long =
            provider_detail(&format!("{{\"message\":\"{}\"}}", "x".repeat(1000)), "key").unwrap();
        assert_eq!(long.chars().count(), 240);
        assert_eq!(mylike_core::utf16_len(&long), 240);
    }

    #[test]
    fn provider_detail_truncates_by_utf16_units_without_splitting_emoji() {
        // 121 emoji = 242 UTF-16 units, so 120 emoji (240 units) fit exactly.
        let emoji =
            provider_detail(&format!("{{\"message\":\"{}\"}}", "😀".repeat(121)), "key").unwrap();
        assert_eq!(emoji, "😀".repeat(120));
        assert_eq!(mylike_core::utf16_len(&emoji), 240);
        // 238 units + "a" = 239; the next astral char (2 units) would cross 240.
        let mixed = format!("{}a😀tail", "😀".repeat(119));
        let mixed_detail =
            provider_detail(&format!("{{\"message\":\"{}\"}}", mixed), "key").unwrap();
        assert_eq!(mixed_detail, format!("{}a", "😀".repeat(119)));
        assert_eq!(mylike_core::utf16_len(&mixed_detail), 239);
    }
}

impl AiMedia for FfmpegAiMedia {
    fn video_frames<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<VideoFrames, AppError>> {
        Box::pin(async move {
            let root = tempfile::Builder::new()
                .prefix("mylike-ai-video-")
                .tempdir()
                .map_err(|_| extraction_failed())?;
            let remote = root.path().join("remote");
            std::fs::create_dir(&remote).map_err(|_| extraction_failed())?;
            let args = vec![
                "-rw_timeout".into(),
                "20000000".into(),
                "-user_agent".into(),
                VIDEO_USER_AGENT.into(),
                "-headers".into(),
                "Referer: https://www.douyin.com/\r\n".into(),
                "-i".into(),
                url.into(),
            ];
            let fallback_reason = match self.frames(&args, &remote).await {
                Ok(frames) => {
                    return Ok(VideoFrames {
                        frames,
                        fallback_reason: None,
                    })
                }
                Err(error) => match remote_failure_reason(&error) {
                    Some(reason) => reason,
                    None => return Err(error),
                },
            };
            let input = root.path().join("source.mp4");
            self.download(url, &input).await?;
            let local = root.path().join("local");
            std::fs::create_dir(&local).map_err(|_| extraction_failed())?;
            let frames = self
                .frames(&["-i".into(), input.to_string_lossy().into_owned()], &local)
                .await?;
            Ok(VideoFrames {
                frames,
                fallback_reason: Some(fallback_reason),
            })
        })
    }

    fn audio<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<Vec<u8>, AppError>> {
        Box::pin(async move {
            let root = tempfile::Builder::new()
                .prefix("mylike-asr-")
                .tempdir()
                .map_err(|_| AppError::new("AI_VIDEO_READ_FAILED", "无法读取抖音视频数据。"))?;
            let input = root.path().join("source.mp4");
            self.download(url, &input).await?;
            let audio = root.path().join("audio.mp3");
            run_ffmpeg(
                &[
                    "-y".into(),
                    "-i".into(),
                    input.to_string_lossy().into_owned(),
                    "-vn".into(),
                    "-ac".into(),
                    "1".into(),
                    "-ar".into(),
                    "16000".into(),
                    "-b:a".into(),
                    "64k".into(),
                    audio.to_string_lossy().into_owned(),
                ],
                Duration::from_secs(300),
                true,
            )
            .await?;
            std::fs::read(audio)
                .map_err(|_| AppError::new("AI_VIDEO_READ_FAILED", "无法读取抖音视频数据。"))
        })
    }
}
