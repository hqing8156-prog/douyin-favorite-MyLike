//! Port of `apps/desktop/src/main/ai-classifier.ts`.
//!
//! AI traffic is deliberately independent of `CloudClient` / `CookieProvider`:
//! provider requests carry only the selected API key. Douyin detail reads keep
//! using the authenticated engine, while the media adapter uses a bare HTTPS
//! transport with only the TS referer/user-agent. Tests inject both traits.

use crate::traits::{Check, Clock, CloudClient, EventSink, Identity, Store};
use crate::BoxFuture;
use mylike_core::AppError;
use mylike_douyin::{Operation, RequestOptions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

pub const DEEPSEEK_CHAT_URL: &str = "https://api.deepseek.com/chat/completions";
pub const DEEPSEEK_MODELS_URL: &str = "https://api.deepseek.com/models";
pub const SILICONFLOW_CHAT_URL: &str = "https://api.siliconflow.cn/v1/chat/completions";
pub const SILICONFLOW_MODELS_URL: &str = "https://api.siliconflow.cn/v1/models";
pub const SILICONFLOW_TRANSCRIPTIONS_URL: &str =
    "https://api.siliconflow.cn/v1/audio/transcriptions";
/// Dedicated log file for AI classification (`application.ts` injects
/// `(line) => logs.append('ai-classification.log', line)` into AiClassifier).
pub const AI_CLASSIFICATION_LOG: &str = "ai-classification.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiProvider {
    DeepSeek,
    SiliconFlow,
}

impl AiProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DeepSeek => "deepseek",
            Self::SiliconFlow => "siliconflow",
        }
    }
    pub fn display(self) -> &'static str {
        match self {
            Self::DeepSeek => "DeepSeek",
            Self::SiliconFlow => "SiliconFlow",
        }
    }
    pub fn key(self, preferences: &Value) -> String {
        let field = if self == Self::DeepSeek {
            "deepseekApiKey"
        } else {
            "siliconFlowApiKey"
        };
        preferences
            .get(field)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    }
}

#[derive(Clone)]
pub enum LlmRequest {
    TestConnection {
        provider: AiProvider,
        api_key: String,
    },
    Chat {
        provider: AiProvider,
        api_key: String,
        body: Value,
    },
    Transcribe {
        api_key: String,
        audio: Vec<u8>,
    },
}

/// Provider HTTP seam. Implementations must never persist or echo `api_key`.
pub trait LlmClient: Send + Sync {
    fn request<'a>(&'a self, request: LlmRequest) -> BoxFuture<'a, Result<Value, AppError>>;
}

/// Extracted frames plus, when the adapter fell back from reading the remote
/// stream to downloading the video locally, the original remote failure reason.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoFrames {
    pub frames: Vec<Vec<u8>>,
    pub fallback_reason: Option<String>,
}

/// Media seam: remote-stream frame extraction and audio extraction. The
/// production adapter owns ffmpeg, the 512 MiB fallback cap and temp cleanup.
pub trait AiMedia: Send + Sync {
    fn video_frames<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<VideoFrames, AppError>>;
    fn audio<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<Vec<u8>, AppError>>;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Assignment {
    #[serde(rename = "workId")]
    pub work_id: String,
    pub category: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkAssignment {
    #[serde(rename = "workId")]
    pub work_id: String,
    pub categories: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Work {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default, rename = "publishedAt")]
    pub published_at: i64,
    #[serde(default, rename = "coverUrl")]
    pub cover_url: Option<String>,
    #[serde(default, rename = "mediaType")]
    pub media_type: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FavoriteFolder {
    pub id: String,
    pub title: String,
    #[serde(default, rename = "remoteId")]
    pub remote_id: Option<String>,
    #[serde(default, rename = "localOnly")]
    pub local_only: bool,
    #[serde(default, rename = "localCount")]
    pub local_count: i64,
    #[serde(default, rename = "remoteCount")]
    pub remote_count: i64,
    #[serde(default)]
    pub private: bool,
    #[serde(default, rename = "managedLocally")]
    pub managed_locally: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClassificationOptions {
    #[serde(default, rename = "folderIds")]
    pub folder_ids: Vec<String>,
    #[serde(default, rename = "createAiFolders")]
    pub create_ai_folders: bool,
    #[serde(default, rename = "aiFolderNames")]
    pub ai_folder_names: Vec<String>,
    pub source: Option<String>,
    #[serde(default, rename = "onlyUnclassified")]
    pub only_unclassified: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApplyOptions {
    #[serde(default, rename = "createMissingFolders")]
    pub create_missing_folders: bool,
}

impl ApplyOptions {
    pub fn new() -> Self {
        Self {
            create_missing_folders: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FailedItem {
    #[serde(rename = "workId")]
    pub work_id: String,
    pub category: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderCount {
    pub title: String,
    pub count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiClassificationResult {
    pub classified: usize,
    pub failed: usize,
    pub failed_items: Vec<FailedItem>,
    pub folders_created: usize,
    pub folders_used: usize,
    pub unmatched: usize,
    pub folder_counts: Vec<FolderCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiClassificationProgress {
    pub account_id: String,
    pub status: String,
    pub phase: String,
    pub current: usize,
    pub total: usize,
    pub started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub type ProgressFn = Arc<dyn Fn(AiClassificationProgress) + Send + Sync>;

fn noop_progress(_: AiClassificationProgress) {}

pub(crate) fn invalid(message: impl Into<String>) -> AppError {
    AppError::new("AI_RESPONSE_INVALID", message)
}

fn missing_key(provider: AiProvider) -> AppError {
    AppError::new(
        if provider == AiProvider::DeepSeek {
            "AI_DEEPSEEK_KEY_REQUIRED"
        } else {
            "AI_SILICONFLOW_KEY_REQUIRED"
        },
        format!("请先在设置中填写 {} API Key。", provider.display()),
    )
}

fn js_len(text: &str) -> usize {
    text.chars().map(|c| c.len_utf16()).sum()
}
fn js_slice(text: &str, limit: usize) -> String {
    let mut size = 0;
    text.chars()
        .take_while(|c| {
            size += c.len_utf16();
            size <= limit
        })
        .collect()
}
fn normalize_space(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn js_lower(text: &str) -> String {
    text.to_lowercase()
}
/// Case-insensitive ASCII search from byte offset `from`, returning `(start, end)`
/// byte offsets into `haystack` itself. The caller must slice the original string:
/// `to_lowercase()` can change byte lengths (U+212A KELVIN SIGN, U+0130, ...), so
/// offsets taken from a lowercased copy do not address the original text.
fn find_ascii_ci(haystack: &str, needle: &str, from: usize) -> Option<(usize, usize)> {
    let target: Vec<char> = needle.chars().map(|c| c.to_ascii_lowercase()).collect();
    if target.is_empty() || from > haystack.len() || !haystack.is_char_boundary(from) {
        return None;
    }
    for (offset, _) in haystack[from..].char_indices() {
        let start = from + offset;
        let mut end = start;
        let mut iter = haystack[start..].chars();
        let matched = target.iter().all(|wanted| match iter.next() {
            Some(actual) if actual.to_ascii_lowercase() == *wanted => {
                end += actual.len_utf8();
                true
            }
            _ => false,
        });
        if matched {
            return Some((start, end));
        }
    }
    None
}

fn strip_think(text: &str) -> String {
    // TS regex is case-insensitive and non-greedy.
    const OPEN: &str = "\x3cthink\x3e";
    const CLOSE: &str = "\x3c/think\x3e";
    let mut out = String::new();
    let mut cursor = 0;
    while let Some((start, body)) = find_ascii_ci(text, OPEN, cursor) {
        out.push_str(&text[cursor..start]);
        if let Some((_, end)) = find_ascii_ci(text, CLOSE, body) {
            cursor = end;
        } else {
            out.push_str(&text[start..]);
            return out.trim().to_string();
        }
    }
    out.push_str(&text[cursor..]);
    out.trim().to_string()
}
fn unfenced_candidate(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let bytes = trimmed.as_bytes();
    let mut start = None;
    if bytes.len() >= 3 && bytes[0] == b'`' && bytes[1] == b'`' && bytes[2] == b'`' {
        let rest = &trimmed[3..];
        let line_end = rest.find(['\n', '\r']).unwrap_or(rest.len());
        if rest[..line_end].trim().eq_ignore_ascii_case("json")
            || rest[..line_end].trim().is_empty()
        {
            start = Some(3 + line_end);
        }
    }
    let body = if let Some(start) = start {
        &trimmed[start..]
    } else {
        trimmed
    };
    let body = body.trim();
    let body = body.strip_suffix("```").unwrap_or(body).trim_end();
    (start.is_some() && body.len() < trimmed.len()).then(|| body.to_string())
}

pub fn normalize_work_assignments(
    value: &Value,
    work_ids: &HashSet<String>,
) -> Vec<WorkAssignment> {
    let Some(entries) = value.get("assignments").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut order = Vec::new();
    let mut result: HashMap<String, Vec<String>> = HashMap::new();
    for entry in entries {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let work_id = match object.get("workId") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => continue,
        };
        if !work_ids.contains(&work_id) {
            continue;
        }
        let single = object
            .get("category")
            .and_then(Value::as_str)
            .map(str::to_string);
        let categories = match object.get("categories") {
            Some(Value::Array(values)) => values
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect::<Vec<_>>(),
            None => match single {
                Some(value) => vec![value],
                None => continue,
            },
            _ => continue,
        };
        let bucket = result.entry(work_id.clone()).or_insert_with(|| {
            order.push(work_id.clone());
            Vec::new()
        });
        for raw in categories {
            let category = js_slice(&normalize_space(raw.trim()), 100);
            if category.is_empty() {
                continue;
            }
            if !bucket
                .iter()
                .any(|existing| js_lower(existing) == js_lower(&category))
            {
                bucket.push(category);
            }
        }
    }
    order
        .into_iter()
        .map(|id| WorkAssignment {
            categories: result.remove(&id).unwrap_or_default(),
            work_id: id,
        })
        .collect()
}

pub fn normalize_assignments(value: &Value, work_ids: &HashSet<String>) -> Vec<Assignment> {
    normalize_work_assignments(value, work_ids)
        .into_iter()
        .flat_map(|item| {
            item.categories.into_iter().map(move |category| Assignment {
                work_id: item.work_id.clone(),
                category,
            })
        })
        .collect()
}

fn json_object_candidates(text: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    if let Some(fenced) = unfenced_candidate(text) {
        candidates.push(fenced.clone());
    }
    candidates.push(text.to_string());
    candidates
}

/// Finds balanced JSON objects while respecting strings/escapes. Mirrors the
/// TS scan which tries every `{` until it finds usable assignments.
fn balanced_objects(text: &str) -> Vec<String> {
    let mut result = Vec::new();
    for (offset, _) in text.match_indices('{') {
        let mut depth = 0i32;
        let mut in_string = false;
        let mut escaped = false;
        for (relative, character) in text[offset..].char_indices() {
            if in_string {
                if escaped {
                    escaped = false;
                } else if character == '\\' {
                    escaped = true;
                } else if character == '"' {
                    in_string = false;
                }
                continue;
            }
            match character {
                '"' => in_string = true,
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        result.push(text[offset..offset + relative + 1].to_string());
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    result
}

pub fn parse_model_work_assignments(
    content: &str,
    work_ids: &HashSet<String>,
) -> Result<Vec<WorkAssignment>, AppError> {
    let text = strip_think(content);
    for candidate in json_object_candidates(&text) {
        if let Ok(value) = serde_json::from_str::<Value>(&candidate) {
            let parsed = normalize_work_assignments(&value, work_ids);
            if !parsed.is_empty() {
                return Ok(parsed);
            }
        }
        for object in balanced_objects(&candidate) {
            if let Ok(value) = serde_json::from_str::<Value>(&object) {
                let parsed = normalize_work_assignments(&value, work_ids);
                if !parsed.is_empty() {
                    return Ok(parsed);
                }
            }
        }
    }
    Err(invalid(
        "DeepSeek 请求已返回，但分类结果不是有效 JSON 或没有可用分类，请稍后重试。",
    ))
}

pub fn parse_model_assignments(
    content: &str,
    work_ids: &HashSet<String>,
) -> Result<Vec<Assignment>, AppError> {
    let parsed = parse_model_work_assignments(content, work_ids)?;
    let result = flatten_work_assignments(parsed);
    if result.is_empty() {
        Err(invalid(
            "DeepSeek 请求已返回，但分类结果不是有效 JSON 或没有可用分类，请稍后重试。",
        ))
    } else {
        Ok(result)
    }
}

fn flatten_work_assignments(items: Vec<WorkAssignment>) -> Vec<Assignment> {
    items
        .into_iter()
        .flat_map(|item| {
            item.categories.into_iter().map(move |category| Assignment {
                work_id: item.work_id.clone(),
                category,
            })
        })
        .collect()
}

fn response_candidate(content: &str) -> Option<String> {
    let text = strip_think(content);
    unfenced_candidate(&text).or_else(|| {
        let start = text.find('{')?;
        let end = text.rfind('}')?;
        (end >= start).then(|| text[start..=end].to_string())
    })
}

pub fn parse_folder_name_suggestions(content: &str) -> Result<Vec<String>, AppError> {
    let candidate = response_candidate(content)
        .ok_or_else(|| invalid("AI 没有返回可解析的收藏夹名称，请重试。"))?;
    let value: Value = serde_json::from_str(&candidate)
        .map_err(|_| invalid("AI 返回的收藏夹名称不是有效 JSON，请重试。"))?;
    let folders = value
        .get("folders")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("AI 返回内容缺少收藏夹名称列表，请重试。"))?;
    let mut names = Vec::new();
    for raw in folders {
        let Some(raw) = raw.as_str() else { continue };
        let raw = raw.trim();
        let name = strip_ai_prefix(raw).unwrap_or(raw);
        if !name.is_empty() && js_len(name) <= 27 && !names.contains(&name.to_string()) {
            names.push(name.to_string());
        }
        if names.len() == 10 {
            break;
        }
    }
    if names.is_empty() {
        Err(invalid("AI 没有生成有效的收藏夹名称，请重试。"))
    } else {
        Ok(names)
    }
}

pub fn parse_video_descriptions(
    content: &str,
    work_references: &HashSet<String>,
) -> Result<HashMap<String, String>, AppError> {
    let candidate = response_candidate(content)
        .ok_or_else(|| invalid("SiliconFlow 没有返回可解析的视频画面描述。"))?;
    let value: Value = serde_json::from_str(&candidate)
        .map_err(|_| invalid("SiliconFlow 返回的视频画面描述不是有效 JSON。"))?;
    let descriptions = value
        .get("descriptions")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("SiliconFlow 返回的视频画面描述格式无效。"))?;
    let mut result = HashMap::new();
    for entry in descriptions {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let Some(work_id) = entry.get("workId").and_then(Value::as_str) else {
            continue;
        };
        let Some(description) = entry.get("description").and_then(Value::as_str) else {
            continue;
        };
        if work_references.contains(work_id) && !description.trim().is_empty() {
            result.insert(work_id.to_string(), js_slice(description.trim(), 1000));
        }
    }
    if result.len() != work_references.len() {
        Err(invalid("SiliconFlow 未能为全部视频返回画面描述，请重试。"))
    } else {
        Ok(result)
    }
}

/// TS regex: 作品\s+(\d{5,30})\s*→\s*([^\n：:]+?)\s*[：:]
/// A small hand parser avoids pulling in regex-onig (and has identical Unicode
/// whitespace/codepoint behaviour for the only two capture groups).
pub fn parse_classification_log(text: &str) -> Vec<Assignment> {
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for (line, _) in text.match_indices("作品") {
        let rest = &text[line + "作品".len()..];
        let trimmed = rest.trim_start();
        let consumed = rest.len() - trimmed.len();
        let rest = &rest[consumed..];
        let digits = rest
            .chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>();
        if !(5..=30).contains(&digits.len()) {
            continue;
        }
        let rest = &rest[digits.len()..];
        let trimmed = rest.trim_start();
        let rest = &trimmed[trimmed.len() - trimmed.len()..];
        let Some(rest) = rest.strip_prefix('→') else {
            continue;
        };
        let rest = rest.trim_start();
        let end = rest.find(['\n', '：', ':']).unwrap_or(rest.len());
        let category = rest[..end].trim();
        if category.is_empty() {
            continue;
        }
        let item = Assignment {
            work_id: digits,
            category: category.to_string(),
        };
        let key = (item.work_id.clone(), item.category.clone());
        if seen.insert(key) {
            items.push(item);
        }
    }
    items
}

fn is_long_caption(title: &str) -> bool {
    title.trim().chars().count() > 200
}
fn is_literature_name(name: &str) -> bool {
    matches!(js_lower(name.trim()).as_str(), "文学" | "ai-文学")
}
fn fatal_video(error: &AppError) -> bool {
    matches!(
        error.code,
        "CANCELLED" | "CLOSING" | "ACCOUNT_CHANGED" | "AI_FFMPEG_REQUIRED"
    )
}

pub struct AiClassifier {
    store: Arc<dyn Store>,
    cloud: Arc<dyn CloudClient>,
    llm: Arc<dyn LlmClient>,
    media: Arc<dyn AiMedia>,
    identity: Arc<dyn Identity>,
    sink: Arc<dyn EventSink>,
    clock: Arc<dyn Clock>,
    on_progress: ProgressFn,
}

impl AiClassifier {
    pub fn new(
        store: Arc<dyn Store>,
        cloud: Arc<dyn CloudClient>,
        llm: Arc<dyn LlmClient>,
        media: Arc<dyn AiMedia>,
        identity: Arc<dyn Identity>,
        sink: Arc<dyn EventSink>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            store,
            cloud,
            llm,
            media,
            identity,
            sink,
            clock,
            on_progress: Arc::new(noop_progress),
        }
    }
    pub fn with_progress(mut self, progress: ProgressFn) -> Self {
        self.on_progress = progress;
        self
    }

    fn preferences(&self) -> Result<Value, AppError> {
        self.store.call("appPreferences", json!({}))
    }
    fn require_key(preferences: &Value, provider: AiProvider) -> Result<String, AppError> {
        let key = provider.key(preferences);
        if key.is_empty() {
            Err(missing_key(provider))
        } else {
            Ok(key)
        }
    }
    fn source(value: Option<&str>) -> &str {
        value.unwrap_or("favorites")
    }

    pub async fn test_connection(&self, provider: AiProvider) -> Result<(), AppError> {
        let key = Self::require_key(&self.preferences()?, provider)?;
        self.llm
            .request(LlmRequest::TestConnection {
                provider,
                api_key: key,
            })
            .await
            .map(|_| ())
    }

    pub async fn suggest_folder_names(
        &self,
        account_id: &str,
        source: Option<&str>,
        check: Check,
    ) -> Result<Value, AppError> {
        let source = Self::source(source);
        let preferences = self.preferences()?;
        let key = Self::require_key(&preferences, AiProvider::DeepSeek)?;
        let account = self.identity.identity(account_id, check.clone()).await?;
        if account
            .get("remoteId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .is_empty()
        {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let works = self.works(account_id, source, check.clone()).await?;
        if works.is_empty() {
            return Err(invalid(format!(
                "{}列表为空，暂时无法生成分类名称。",
                if source == "likes" {
                    "喜欢"
                } else {
                    "收藏"
                }
            )));
        }
        let input = json!({ "works": works.iter().take(80).map(|w| json!({ "title": w.title, "author": w.author })).collect::<Vec<_>>() });
        let body = json!({
            "model": "deepseek-chat", "temperature": 0.3, "response_format": { "type": "json_object" },
            "messages": [
                { "role": "system", "content": "根据短视频标题和作者生成简洁、互不重复的中文收藏夹名称。只输出 JSON。" },
                { "role": "user", "content": format!("{}\n输出格式：{{\"folders\":[\"名称1\",\"名称2\"]}}。不要加 AI- 前缀，每个名称不超过 27 个字符。", input) }
            ]
        });
        let data = self
            .llm
            .request(LlmRequest::Chat {
                provider: AiProvider::DeepSeek,
                api_key: key,
                body,
            })
            .await?;
        check.call()?;
        let content = choice_content(&data)
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| invalid("AI 没有返回收藏夹名称，请重试。"))?;
        Ok(json!({ "folderNames": parse_folder_name_suggestions(content)? }))
    }

    pub async fn run_classification(
        &self,
        account_id: &str,
        options: ClassificationOptions,
        check: Check,
    ) -> Result<AiClassificationResult, AppError> {
        let mut progress = AiClassificationProgress {
            account_id: account_id.into(),
            status: "running".into(),
            phase: "正在准备作品".into(),
            current: 0,
            total: 0,
            started_at: self.clock.now_ms(),
            error: None,
        };
        let update = |progress: &mut AiClassificationProgress, hook: &ProgressFn, update: Value| {
            if let Some(value) = update.get("status").and_then(Value::as_str) {
                progress.status = value.into();
            }
            if let Some(value) = update.get("phase").and_then(Value::as_str) {
                progress.phase = value.into();
            }
            if let Some(value) = update.get("current").and_then(Value::as_u64) {
                progress.current = value as usize;
            }
            if let Some(value) = update.get("total").and_then(Value::as_u64) {
                progress.total = value as usize;
            }
            if let Some(value) = update.get("error").and_then(Value::as_str) {
                progress.error = Some(value.into());
            }
            hook(progress.clone());
        };
        update(&mut progress, &self.on_progress, json!({}));
        let mut phase = "启动任务";
        let result = self
            .run_classification_inner(
                account_id,
                &options,
                check.clone(),
                &mut phase,
                &mut progress,
            )
            .await;
        match result {
            Ok(value) => Ok(value),
            Err(error) => {
                let stopped = error.code == "CANCELLED";
                update(
                    &mut progress,
                    &self.on_progress,
                    json!({ "status": if stopped { "stopped" } else { "failed" }, "phase": if stopped { "已停止".to_string() } else { format!("{phase}失败") }, "error": if stopped { Value::Null } else { json!(error.message) } }),
                );
                let diagnostic = if matches!(
                    error.code,
                    "AI_NETWORK_ERROR"
                        | "AI_API_REJECTED"
                        | "AI_AUTH_REJECTED"
                        | "AI_ACCESS_REJECTED"
                ) {
                    let hint = error
                        .message
                        .split("诊断代码：")
                        .nth(1)
                        .map(|s| s.split('）').next().unwrap_or(s).trim().to_string())
                        .map(|code| format!(" 网络原因：{code}。"))
                        .or_else(|| {
                            error
                                .message
                                .split("HTTP ")
                                .nth(1)
                                .and_then(|s| s.split(['）', ' ']).next())
                                .filter(|s| s.len() == 3 && s.chars().all(|c| c.is_ascii_digit()))
                                .map(|status| format!(" AI 服务 HTTP 状态：{status}。"))
                        })
                        .unwrap_or_default();
                    hint
                } else {
                    String::new()
                };
                let provider = if error.code == "AI_ACCESS_REJECTED" {
                    format!(" 服务反馈：{}", error.message)
                } else {
                    String::new()
                };
                self.sink.record(account_id, json!({ "kind": "task", "operation": "aiClassify", "code": error.code, "rule": error.rule, "message": format!("AI 自动分类在“{phase}”阶段失败。{diagnostic}{provider}") }));
                Err(error)
            }
        }
    }

    async fn run_classification_inner(
        &self,
        account_id: &str,
        options: &ClassificationOptions,
        check: Check,
        phase: &mut &str,
        progress: &mut AiClassificationProgress,
    ) -> Result<AiClassificationResult, AppError> {
        *phase = "读取设置";
        let preferences = self.preferences()?;
        *phase = "读取本地收藏";
        let source = Self::source(options.source.as_deref());
        let mut works = self.works(account_id, source, check.clone()).await?;
        if options.only_unclassified {
            let value = self.store.call(
                "unclassifiedWorkIds",
                json!({ "accountId": account_id, "source": source }),
            )?;
            let ids: HashSet<String> = serde_json::from_value(value).unwrap_or_default();
            works.retain(|work| ids.contains(&work.id));
        }
        let literary_works: Vec<Work> = works
            .iter()
            .filter(|work| is_long_caption(&work.title))
            .cloned()
            .collect();
        if AiProvider::DeepSeek.key(&preferences).is_empty() && literary_works.is_empty() {
            return Err(missing_key(AiProvider::DeepSeek));
        }
        *phase = "核验抖音身份";
        let account = self.identity.identity(account_id, check.clone()).await?;
        let remote_id = account
            .get("remoteId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        self.sink.log_named(
            AI_CLASSIFICATION_LOG,
            &format!(
                "\n===== {} {}：{} 条 =====",
                chrono::Utc::now().to_rfc3339(),
                if source == "likes" {
                    "喜欢添加"
                } else {
                    "收藏分类"
                },
                works.len()
            ),
        );
        if works.is_empty() {
            self.set_progress(
                progress,
                json!({ "status": "completed", "phase": "没有待分类作品" }),
            );
            return Ok(AiClassificationResult::default());
        }
        let ai_works: Vec<Work> = works
            .iter()
            .filter(|work| !is_long_caption(&work.title))
            .cloned()
            .collect();
        let mut ai_folder_names = Vec::new();
        if options.create_ai_folders {
            let mut seen = HashSet::new();
            for raw in &options.ai_folder_names {
                let name = raw.trim();
                if name.is_empty() {
                    continue;
                }
                let normalized = strip_ai_prefix(name)
                    .map(|s| format!("AI-{s}"))
                    .unwrap_or_else(|| format!("AI-{name}"));
                if js_len(&normalized) > 30 {
                    return Err(invalid(format!("收藏夹名称“{normalized}”超过 30 个字符。")));
                }
                let key = js_lower(&normalized);
                if seen.insert(key) {
                    ai_folder_names.push(normalized);
                }
            }
        }
        *phase = "读取抖音收藏夹";
        let folders = self.remote_folders(account_id, check.clone()).await?;
        let by_id: HashMap<String, FavoriteFolder> = folders
            .iter()
            .map(|folder| (folder.id.clone(), folder.clone()))
            .collect();
        let mut selected = Vec::new();
        for id in &options.folder_ids {
            let folder = by_id
                .get(id)
                .cloned()
                .ok_or_else(|| invalid("所选收藏夹已不存在，请刷新后重新选择。"))?;
            selected.push(folder);
        }
        let by_name: HashMap<String, FavoriteFolder> = folders
            .iter()
            .map(|folder| (js_lower(&folder.title), folder.clone()))
            .collect();
        for name in &ai_folder_names {
            if let Some(existing) = by_name.get(&js_lower(name)) {
                if !selected.iter().any(|folder| folder.id == existing.id) {
                    selected.push(existing.clone());
                }
            }
        }
        let pending: Vec<String> = ai_folder_names
            .iter()
            .filter(|name| !by_name.contains_key(&js_lower(name)))
            .cloned()
            .collect();
        let existing_literature = folders
            .iter()
            .find(|folder| is_literature_name(&folder.title));
        let created_literature = ai_folder_names.iter().find(|name| is_literature_name(name));
        let literature_folder = existing_literature
            .cloned()
            .or_else(|| created_literature.and_then(|name| by_name.get(&js_lower(name)).cloned()));
        let literature_category = literature_folder
            .as_ref()
            .map(|folder| folder.title.clone())
            .or_else(|| created_literature.cloned());
        if selected.is_empty() && pending.is_empty() && literature_category.is_none() {
            return Err(invalid(
                "请至少选择一个已有收藏夹，或在创建收藏夹列表中填写“文学”收藏夹。",
            ));
        }
        let mut assignments = Vec::new();
        if !ai_works.is_empty() && (!selected.is_empty() || !pending.is_empty()) {
            let key = Self::require_key(&preferences, AiProvider::DeepSeek)?;
            *phase = "调用 AI 分类";
            self.set_progress(
                progress,
                json!({ "phase": "正在分析作品", "total": ai_works.len(), "current": 0 }),
            );
            assignments.extend(
                self.classify(
                    &ai_works,
                    &preferences,
                    &key,
                    account_id,
                    check.clone(),
                    &selected,
                    &pending,
                    progress,
                    0,
                    ai_works.len(),
                    0,
                )
                .await?,
            );
        }
        if !literary_works.is_empty() {
            if let Some(category) = &literature_category {
                assignments.extend(literary_works.iter().map(|work| Assignment {
                    work_id: work.id.clone(),
                    category: category.clone(),
                }));
            }
        }
        self.sink.log_named(
            AI_CLASSIFICATION_LOG,
            &format!("[分类] 生成 {} 条分类结果。", assignments.len()),
        );
        // Persist before applying: interrupted/failed writes can be resumed
        // without another AI call. Each new run supersedes the old assignment.
        self.store.call(
            "aiAssignmentClear",
            json!({ "accountId": account_id, "source": source }),
        )?;
        self.store.call(
            "aiAssignmentSave",
            json!({ "accountId": account_id, "source": source, "items": assignments }),
        )?;
        self.set_progress(
            progress,
            json!({ "phase": "整理分类结果", "current": 0, "total": assignments.len() }),
        );
        let matched: HashSet<String> = assignments
            .iter()
            .map(|item| item.work_id.clone())
            .collect();
        let unmatched = works.len() - matched.len();
        if assignments.is_empty() {
            self.set_progress(progress, json!({ "status": "completed", "phase": "没有作品匹配已选收藏夹", "current": works.len(), "total": works.len() }));
            return Ok(AiClassificationResult {
                unmatched,
                ..Default::default()
            });
        }
        let mut allowed: HashMap<String, String> = selected
            .iter()
            .map(|folder| (js_lower(&folder.title), folder.title.clone()))
            .collect();
        for name in &pending {
            allowed.insert(js_lower(name), name.clone());
        }
        if !literary_works.is_empty() {
            if let Some(category) = &literature_category {
                allowed.insert(js_lower(category), category.clone());
            }
        }
        let mut grouped: Vec<(String, Vec<String>)> = Vec::new();
        for assignment in &assignments {
            let category = allowed
                .get(&js_lower(&assignment.category))
                .cloned()
                .ok_or_else(|| {
                    invalid(format!(
                        "AI 返回了未选择的收藏夹“{}”，未写入任何作品。",
                        assignment.category
                    ))
                })?;
            if let Some((_, ids)) = grouped.iter_mut().find(|(name, _)| *name == category) {
                ids.push(assignment.work_id.clone());
            } else {
                grouped.push((category, vec![assignment.work_id.clone()]));
            }
        }
        let ai_ids: HashSet<String> = ai_works.iter().map(|work| work.id.clone()).collect();
        let ai_assigned: HashSet<String> = assignments
            .iter()
            .filter(|item| ai_ids.contains(&item.work_id))
            .map(|item| item.work_id.clone())
            .collect();
        let ai_categories: HashSet<String> = assignments
            .iter()
            .filter(|item| ai_ids.contains(&item.work_id))
            .map(|item| js_lower(&item.category))
            .collect();
        let ai_unmatched = ai_works.len() - ai_assigned.len();
        if ai_unmatched == 0 && selected.len() + pending.len() > 1 && ai_categories.len() == 1 {
            let category = ai_categories.iter().next().cloned().unwrap_or_default();
            let count = assignments
                .iter()
                .filter(|item| {
                    ai_ids.contains(&item.work_id) && js_lower(&item.category) == category
                })
                .count();
            return Err(invalid(format!("AI 将 {count} 条作品全部分配到“{category}”，但本次选择了 {} 个收藏夹。为避免错误写入，未创建收藏夹且未写入任何作品；请检查分类名称或重新选择收藏夹。", selected.len() + pending.len())));
        }
        let mut folder_map: HashMap<String, FavoriteFolder> = folders
            .iter()
            .map(|folder| (folder.title.clone(), folder.clone()))
            .collect();
        let mut folders_created = 0;
        for name in pending
            .iter()
            .filter(|name| grouped.iter().any(|(category, _)| category == *name))
        {
            *phase = "创建 AI 收藏夹";
            let folder: FavoriteFolder = serde_json::from_value(self.store.call("favoriteLocalFolderCreate", json!({
                "accountId": account_id, "remoteId": remote_id, "id": format!("local-{}", mylike_core::uuid_v4()), "title": name,
                "private": true, "queueWrite": preferences.get("syncFavoritesToCloud").and_then(Value::as_bool).unwrap_or(false)
            }))?).map_err(|error| AppError::new("STORAGE_ERROR", error.to_string()))?;
            self.sink.log_named(
                AI_CLASSIFICATION_LOG,
                &format!("[分类] 已在本地创建收藏夹：{}", folder.title),
            );
            folder_map.insert(folder.title.clone(), folder.clone());
            folder_map.insert(name.clone(), folder);
            folders_created += 1;
        }
        let details: HashMap<String, Work> = works
            .iter()
            .filter(|work| matched.contains(&work.id))
            .map(|work| (work.id.clone(), work.clone()))
            .collect();
        let folders_used = grouped.len();
        let mut write_groups = Vec::new();
        for (category, ids) in grouped {
            let folder = folder_map.get(&category).cloned().ok_or_else(|| {
                invalid(format!("目标收藏夹“{category}”已不存在，未写入任何作品。"))
            })?;
            write_groups.push((category, ids, folder));
        }
        let write_total: usize = write_groups.iter().map(|(_, ids, _)| ids.len()).sum();
        self.set_progress(
            progress,
            json!({ "phase": "写入本地收藏夹", "current": 0, "total": write_total }),
        );
        let mut result = AiClassificationResult {
            unmatched,
            folders_created,
            ..Default::default()
        };
        let mut write_current = 0;
        let mut thumbnails: HashMap<String, Work> = HashMap::new();
        let mut thumbnail_blocked = false;
        for (category, ids, folder) in write_groups {
            self.sink.log_named(
                AI_CLASSIFICATION_LOG,
                &format!("[AI] 正在写入收藏夹：{category}，作品 {} 条。", ids.len()),
            );
            for work_id in ids {
                *phase = "写入 AI 分类";
                check.call()?;
                let Some(detail) = details.get(&work_id) else {
                    continue;
                };
                let local = thumbnails
                    .get(&work_id)
                    .cloned()
                    .unwrap_or_else(|| detail.clone());
                let work = if source == "likes" {
                    self.refresh_thumbnail(account_id, local, check.clone(), &mut thumbnail_blocked)
                        .await
                } else {
                    local
                };
                thumbnails.insert(work_id.clone(), work.clone());
                match self
                    .confirm(account_id, &remote_id, &work, &folder, source, &preferences)
                    .await
                {
                    Ok(()) => {
                        self.store.call("aiAssignmentComplete", json!({ "accountId": account_id, "source": source, "workId": work_id, "category": category }))?;
                        result.classified += 1;
                        if let Some(count) = result
                            .folder_counts
                            .iter_mut()
                            .find(|count| count.title == category)
                        {
                            count.count += 1;
                        } else {
                            result.folder_counts.push(FolderCount {
                                title: category.clone(),
                                count: 1,
                            });
                        }
                    }
                    Err(error) => {
                        result.failed += 1;
                        let reason = error.message;
                        result.failed_items.push(FailedItem {
                            work_id,
                            category: category.clone(),
                            reason: reason.clone(),
                        });
                        self.sink.log_named(
                            AI_CLASSIFICATION_LOG,
                            &format!(
                                "[AI] 写入失败：作品 {} → {category}：{reason}",
                                result.failed_items.last().unwrap().work_id
                            ),
                        );
                    }
                }
                write_current += 1;
                self.set_progress(
                    progress,
                    json!({ "current": write_current, "total": write_total }),
                );
            }
        }
        self.sink.changed(true);
        result.folders_used = folders_used;
        self.sink.log_named(
            AI_CLASSIFICATION_LOG,
            &format!(
                "[AI] 分类完成：成功 {} 条，失败 {} 条，创建 {} 个收藏夹，使用 {} 个收藏夹 =====",
                result.classified, result.failed, result.folders_created, result.folders_used
            ),
        );
        if let Some(first) = result.failed_items.first() {
            self.sink.record(account_id, json!({ "kind": "task", "operation": "aiClassify", "code": "WRITE_UNCONFIRMED", "message": format!("AI 自动分类完成，但有 {} 项写入失败。", result.failed_items.len()), "diagnostic": first.reason }));
        }
        self.set_progress(
            progress,
            json!({ "status": "completed", "phase": "分类完成" }),
        );
        Ok(result)
    }

    fn set_progress(&self, progress: &mut AiClassificationProgress, update: Value) {
        if let Some(value) = update.get("status").and_then(Value::as_str) {
            progress.status = value.into();
        }
        if let Some(value) = update.get("phase").and_then(Value::as_str) {
            progress.phase = value.into();
        }
        if let Some(value) = update.get("current").and_then(Value::as_u64) {
            progress.current = value as usize;
        }
        if let Some(value) = update.get("total").and_then(Value::as_u64) {
            progress.total = value as usize;
        }
        (self.on_progress)(progress.clone());
    }

    async fn confirm(
        &self,
        account_id: &str,
        remote_id: &str,
        work: &Work,
        folder: &FavoriteFolder,
        source: &str,
        preferences: &Value,
    ) -> Result<(), AppError> {
        self.store.call("favoriteConfirm", json!({
            "accountId": account_id, "remoteId": remote_id, "work": work, "folder": folder,
            "favoriteAddIntent": source == "likes",
            "queueWrite": preferences.get("syncFavoritesToCloud").and_then(Value::as_bool).unwrap_or(false),
            "queueFavoriteAdd": source == "likes" && preferences.get("syncFavoritesToCloud").and_then(Value::as_bool).unwrap_or(false)
        })).map(|_| ())
    }

    async fn works(
        &self,
        account_id: &str,
        source: &str,
        check: Check,
    ) -> Result<Vec<Work>, AppError> {
        let mut items = Vec::new();
        for offset in (0..100_000).step_by(120) {
            check.call()?;
            let page = self.store.call("query", json!({
                "accountId": account_id, "source": source, "folderId": null, "search": "", "mediaType": "all",
                "year": null, "month": null, "sort": "collected", "direction": "desc", "offset": offset, "limit": 120
            }))?;
            let page_items: Vec<Work> =
                serde_json::from_value(page.get("items").cloned().unwrap_or(Value::Null))
                    .map_err(|error| AppError::new("STORAGE_ERROR", error.to_string()))?;
            items.extend(page_items);
            let total = page
                .get("total")
                .and_then(Value::as_u64)
                .unwrap_or(items.len() as u64);
            if items.len() as u64 >= total
                || page
                    .get("items")
                    .and_then(Value::as_array)
                    .map_or(true, Vec::is_empty)
            {
                return Ok(items);
            }
        }
        Ok(items)
    }

    async fn remote_folders(
        &self,
        account_id: &str,
        check: Check,
    ) -> Result<Vec<FavoriteFolder>, AppError> {
        let local: Vec<FavoriteFolder> = serde_json::from_value(
            self.store
                .call("favoriteFolders", json!({ "accountId": account_id }))?,
        )
        .unwrap_or_default();
        let local_by_remote: HashMap<String, FavoriteFolder> = local
            .iter()
            .map(|folder| {
                (
                    folder
                        .remote_id
                        .clone()
                        .unwrap_or_else(|| folder.id.clone()),
                    folder.clone(),
                )
            })
            .collect();
        let mut folders: HashMap<String, FavoriteFolder> = HashMap::new();
        let mut cursor = "0".to_string();
        for _ in 0..100 {
            check.call()?;
            let raw = self
                .cloud
                .request(
                    account_id,
                    Operation::Folders,
                    BTreeMap::from([
                        ("cursor".into(), cursor.clone()),
                        ("count".into(), "18".into()),
                    ]),
                    RequestOptions::default(),
                )
                .await?;
            let parsed = mylike_douyin::parse::parse_favorite_folders(&raw, false)?;
            for value in parsed
                .get("folders")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
            {
                let Ok(folder) = serde_json::from_value::<FavoriteFolder>(value) else {
                    continue;
                };
                let known = local_by_remote.get(&folder.id);
                let mapped = FavoriteFolder {
                    id: known
                        .map(|folder| folder.id.clone())
                        .unwrap_or_else(|| folder.id.clone()),
                    remote_id: Some(folder.id),
                    local_only: false,
                    local_count: known.map(|folder| folder.local_count).unwrap_or(0),
                    ..folder
                };
                folders.insert(mapped.id.clone(), mapped);
            }
            if !parsed
                .get("hasMore")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                for folder in local.iter().filter(|folder| folder.local_only) {
                    folders.insert(folder.id.clone(), folder.clone());
                }
                return Ok(folders.into_values().collect());
            }
            cursor = parsed
                .get("cursor")
                .and_then(Value::as_str)
                .unwrap_or("0")
                .to_string();
        }
        Err(AppError::new(
            "TOO_MANY_FOLDERS",
            "收藏夹数量过多，未继续自动分类。",
        ))
    }

    async fn refresh_thumbnail(
        &self,
        account_id: &str,
        work: Work,
        check: Check,
        blocked: &mut bool,
    ) -> Work {
        if work.cover_url.is_some() || *blocked {
            return work;
        }
        let result = async {
            check.call()?;
            let response = self
                .cloud
                .request(
                    account_id,
                    Operation::Detail,
                    BTreeMap::from([("aweme_id".into(), work.id.clone())]),
                    RequestOptions::default(),
                )
                .await?;
            let refreshed: Work = serde_json::from_value(mylike_douyin::parse::parse_work(
                &response["aweme_detail"],
            )?)
            .map_err(|error| AppError::new("STORAGE_ERROR", error.to_string()))?;
            check.call()?;
            Ok::<Work, AppError>(refreshed)
        }
        .await;
        match result {
            Ok(refreshed) if refreshed.id == work.id && refreshed.cover_url.is_some() => Work {
                cover_url: refreshed.cover_url,
                ..work
            },
            Ok(_) => {
                self.sink.log_named(
                    AI_CLASSIFICATION_LOG,
                    &format!("[AI] 缩略图仍缺失：作品 {}", work.id),
                );
                work
            }
            Err(error) => {
                if matches!(
                    error.code,
                    "RATE_LIMITED" | "UPSTREAM_RISK_CONTROL" | "API_REJECTED"
                ) {
                    *blocked = true;
                }
                self.sink.log_named(
                    AI_CLASSIFICATION_LOG,
                    &format!("[AI] 缩略图刷新失败：作品 {} code={}", work.id, error.code),
                );
                work
            }
        }
    }

    fn classify<'a>(
        &'a self,
        works: &'a [Work],
        preferences: &'a Value,
        key: &'a str,
        account_id: &'a str,
        check: Check,
        targets: &'a [FavoriteFolder],
        pending: &'a [String],
        progress: &'a mut AiClassificationProgress,
        offset: usize,
        overall_total: usize,
        split_depth: usize,
    ) -> BoxFuture<'a, Result<Vec<Assignment>, AppError>> {
        Box::pin(self.classify_inner(
            works,
            preferences,
            key,
            account_id,
            check,
            targets,
            pending,
            progress,
            offset,
            overall_total,
            split_depth,
        ))
    }

    async fn classify_inner(
        &self,
        works: &[Work],
        preferences: &Value,
        key: &str,
        account_id: &str,
        check: Check,
        targets: &[FavoriteFolder],
        pending: &[String],
        progress: &mut AiClassificationProgress,
        offset: usize,
        overall_total: usize,
        split_depth: usize,
    ) -> Result<Vec<Assignment>, AppError> {
        if works.len() > 30 {
            let mut result = Vec::new();
            for (batch_offset, batch) in works.chunks(30).enumerate() {
                result.extend(
                    self.classify(
                        batch,
                        preferences,
                        key,
                        account_id,
                        check.clone(),
                        targets,
                        pending,
                        progress,
                        offset + batch_offset * 30,
                        overall_total,
                        split_depth,
                    )
                    .await?,
                );
            }
            return Ok(result);
        }
        let mut input = Vec::new();
        let mut references = HashMap::new();
        for (index, work) in works.iter().enumerate() {
            check.call()?;
            let reference = format!("W{}", index + 1);
            references.insert(reference.clone(), work.id.clone());
            let mut entry = json!({ "id": reference, "title": work.title, "author": work.author });
            if js_len(work.title.trim()) < 3 && work.media_type == "video" {
                let silicon_key = Self::require_key(preferences, AiProvider::SiliconFlow)?;
                entry["transcript"] =
                    json!(self.transcribe(account_id, &work.id, &silicon_key).await);
            }
            input.push(entry);
            self.set_progress(progress, json!({ "phase": "正在准备作品", "current": offset + input.len(), "total": overall_total }));
        }
        let silicon_key = preferences
            .get("siliconFlowApiKey")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if !silicon_key.is_empty()
            && preferences
                .get("aiVideoInspection")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        {
            let descriptions = self
                .inspect_videos(
                    account_id,
                    works,
                    silicon_key,
                    check.clone(),
                    progress,
                    offset,
                    overall_total,
                )
                .await?;
            for entry in &mut input {
                if let Some(work_id) = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .and_then(|reference| references.get(reference))
                {
                    if let Some(description) = descriptions.get(work_id) {
                        entry["videoDescription"] = json!(description);
                    }
                }
            }
        }
        self.set_progress(
            progress,
            json!({ "phase": "等待 AI 返回", "current": offset, "total": overall_total }),
        );
        let allowed: Vec<String> = targets
            .iter()
            .map(|folder| folder.title.clone())
            .chain(pending.iter().cloned())
            .collect();
        let folder_references: Vec<Value> = allowed
            .iter()
            .enumerate()
            .map(|(index, title)| json!({ "id": format!("F{}", index + 1), "title": title }))
            .collect();
        let by_reference: HashMap<String, String> = folder_references
            .iter()
            .filter_map(|folder| {
                Some((
                    folder["id"].as_str()?.into(),
                    folder["title"].as_str()?.into(),
                ))
            })
            .collect();
        let by_name: HashMap<String, String> = allowed
            .iter()
            .map(|title| (js_lower(title), title.clone()))
            .collect();
        let system = "你是谨慎的抖音收藏整理助手。只根据作品标题、作者、视频画面描述、语音转写和提供的作品信息，与收藏夹名称做严格的主题匹配。只输出 JSON，不要输出 Markdown 或解释。";
        let user = json!({
            "targetFolders": folder_references,
            "rule": "works 中每个作品都必须返回一个 assignment。逐条判断作品本身的主题是否明确符合收藏夹名称；只有标题、作者、视频画面描述、语音转写或提供的作品信息有直接且充分的证据时才归类。不能仅因属于相邻领域、同一大类、作者相同或可能相关就归类；信息不足或只是宽泛关联时，categories 必须返回空数组。例：收藏夹名为“游泳”时，羽毛球、篮球、乒乓球、一般健身或其他运动作品都不匹配，除非作品本身明确涉及游泳。不要为了填满收藏夹而降低标准。不同作品应独立判断，不要为了省事把所有作品都放进同一个收藏夹；只有当每条作品都确实符合该收藏夹时，才可全部选择同一个收藏夹。workId 必须原样复制 works[].id 的字符串，categories 必须从 targetFolders[].id 中选择零个或多个值；不要输出收藏夹名称或改写引用。",
            "works": input
        });
        let body = json!({ "model": "deepseek-chat", "temperature": 0.1, "response_format": { "type": "json_object" }, "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": format!("{user}\n返回格式：{{\"assignments\":[{{\"workId\":\"W1\",\"categories\":[\"F1\",\"F2\"]}},{{\"workId\":\"W2\",\"categories\":[]}}]}}") }
        ] });
        let outcome = async {
            let data = self
                .llm
                .request(LlmRequest::Chat {
                    provider: AiProvider::DeepSeek,
                    api_key: key.into(),
                    body,
                })
                .await?;
            check.call()?;
            let content = choice_content(&data)
                .filter(|content| !content.trim().is_empty())
                .ok_or_else(|| {
                    invalid("DeepSeek 请求已返回，但没有返回可用的分类结果，请稍后重试。")
                })?;
            let ids: HashSet<String> = references.keys().cloned().collect();
            let parsed = parse_model_work_assignments(content, &ids)?;
            let unique: HashSet<String> = parsed.iter().map(|item| item.work_id.clone()).collect();
            if unique.len() != works.len() {
                return Err(invalid("AI 没有为全部作品返回分类结果，请调整分类后重试。"));
            }
            let mut assignments = Vec::new();
            for item in parsed {
                let work_id = references
                    .get(&item.work_id)
                    .cloned()
                    .ok_or_else(|| invalid("AI 返回了无法识别的作品引用，请重试。"))?;
                for value in item.categories {
                    let category = by_reference
                        .get(&value)
                        .or_else(|| by_name.get(&js_lower(&value)))
                        .cloned()
                        .ok_or_else(|| {
                            invalid("AI 返回了未选择的收藏夹分类，请调整分类后重试。")
                        })?;
                    assignments.push(Assignment {
                        work_id: work_id.clone(),
                        category,
                    });
                }
            }
            Ok(assignments)
        }
        .await;
        match outcome {
            Ok(assignments) => {
                self.set_progress(progress, json!({ "phase": "AI 已完成分类", "current": offset + works.len(), "total": overall_total }));
                Ok(assignments)
            }
            Err(error)
                if error.code == "AI_RESPONSE_INVALID" && works.len() > 1 && split_depth < 3 =>
            {
                self.set_progress(progress, json!({ "phase": format!("AI 返回格式异常，正在拆分 {} 条批次重试", works.len()), "current": offset, "total": overall_total }));
                let midpoint = (works.len() + 1) / 2;
                let mut first = self
                    .classify(
                        &works[..midpoint],
                        preferences,
                        key,
                        account_id,
                        check.clone(),
                        targets,
                        pending,
                        progress,
                        offset,
                        overall_total,
                        split_depth + 1,
                    )
                    .await?;
                let second = self
                    .classify(
                        &works[midpoint..],
                        preferences,
                        key,
                        account_id,
                        check,
                        targets,
                        pending,
                        progress,
                        offset + midpoint,
                        overall_total,
                        split_depth + 1,
                    )
                    .await?;
                first.extend(second);
                Ok(first)
            }
            Err(error) => Err(error),
        }
    }

    async fn inspect_videos(
        &self,
        account_id: &str,
        works: &[Work],
        key: &str,
        check: Check,
        progress: &mut AiClassificationProgress,
        offset: usize,
        overall_total: usize,
    ) -> Result<HashMap<String, String>, AppError> {
        let videos: Vec<(usize, &Work)> = works
            .iter()
            .enumerate()
            .filter(|(_, work)| work.media_type == "video")
            .collect();
        let mut result = HashMap::new();
        let mut skipped = 0;
        for batch in videos.chunks(4) {
            check.call()?;
            let mut frames_by_reference: Vec<(String, Vec<Vec<u8>>)> = Vec::new();
            for (index, work) in batch {
                let reference = format!("W{}", index + 1);
                self.set_progress(progress, json!({ "phase": "正在读取视频画面", "current": offset + works.len(), "total": overall_total }));
                let url = self.video_url(account_id, &work.id).await?;
                match self.media.video_frames(&url).await {
                    Ok(result) => {
                        if let Some(reason) = result.fallback_reason {
                            self.sink.log_named(
                                AI_CLASSIFICATION_LOG,
                                &format!(
                                    "[AI] 直接读取视频流失败，改为下载后重试：作品 {}：{reason}",
                                    work.id
                                ),
                            );
                        }
                        frames_by_reference.push((reference, result.frames));
                    }
                    Err(error) if fatal_video(&error) => return Err(error),
                    Err(error) => {
                        skipped += 1;
                        self.sink.log_named(
                            AI_CLASSIFICATION_LOG,
                            &format!("[AI] 跳过视频画面：作品 {}：{}", work.id, error.message),
                        );
                    }
                }
            }
            if frames_by_reference.is_empty() {
                continue;
            }
            let mut content = vec![
                json!({ "type": "text", "text": "请根据每个抖音视频的关键帧，分别描述画面中实际出现的主体、活动和场景，忽略无法确认的细节。每组图片前都有作品引用，必须为每个引用返回一条简短中文描述。只返回 JSON：{\"descriptions\":[{\"workId\":\"W1\",\"description\":\"...\"}]}" }),
            ];
            for (reference, frames) in &frames_by_reference {
                for (index, frame) in frames.iter().enumerate() {
                    use base64::Engine as _;
                    content.push(json!({ "type": "text", "text": format!("作品 {reference} 的关键帧 {}", index + 1) }));
                    content.push(json!({ "type": "image_url", "image_url": { "url": format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(frame)) } }));
                }
            }
            self.set_progress(progress, json!({ "phase": "正在识别视频画面", "current": offset + works.len(), "total": overall_total }));
            let body = json!({ "model": "Qwen/Qwen3-VL-8B-Instruct", "temperature": 0.1, "messages": [{ "role": "user", "content": content }] });
            let data = self
                .llm
                .request(LlmRequest::Chat {
                    provider: AiProvider::SiliconFlow,
                    api_key: key.into(),
                    body,
                })
                .await?;
            check.call()?;
            let response = choice_content(&data)
                .filter(|content| !content.trim().is_empty())
                .ok_or_else(|| invalid("SiliconFlow 没有返回可用的视频画面描述。"))?;
            let ids: HashSet<String> = frames_by_reference
                .iter()
                .map(|(reference, _)| reference.clone())
                .collect();
            let descriptions = parse_video_descriptions(response, &ids)?;
            for (reference, _) in frames_by_reference {
                let work = &works[reference[1..].parse::<usize>().unwrap_or(1) - 1];
                if let Some(description) = descriptions.get(&reference) {
                    result.insert(work.id.clone(), description.clone());
                }
            }
        }
        if skipped > 0 {
            self.sink.log_named(
                AI_CLASSIFICATION_LOG,
                &format!("[AI] 有 {skipped} 个视频无法读取画面，已按标题和作者继续分类。"),
            );
        }
        Ok(result)
    }

    async fn video_url(&self, account_id: &str, work_id: &str) -> Result<String, AppError> {
        let raw = self
            .cloud
            .request(
                account_id,
                Operation::Detail,
                BTreeMap::from([
                    ("aweme_id".into(), work_id.into()),
                    ("publish_video_strategy_type".into(), "2".into()),
                    ("pc_client_type".into(), "1".into()),
                ]),
                RequestOptions::default(),
            )
            .await?;
        let media = mylike_douyin::parse::parse_media(&raw)?;
        media
            .get("videos")
            .and_then(Value::as_array)
            .and_then(|urls| urls.first())
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|url| !url.is_empty())
            .ok_or_else(|| AppError::new("AI_VIDEO_READ_FAILED", "抖音没有提供可读取的视频地址。"))
    }

    async fn transcribe(&self, account_id: &str, work_id: &str, key: &str) -> String {
        let outcome = async {
            let url = self.video_url(account_id, work_id).await?;
            let audio = self.media.audio(&url).await?;
            let data = self
                .llm
                .request(LlmRequest::Transcribe {
                    api_key: key.into(),
                    audio,
                })
                .await?;
            Ok::<String, AppError>(js_slice(
                data.get("text").and_then(Value::as_str).unwrap_or_default(),
                4000,
            ))
        }
        .await;
        match outcome {
            Ok(text) => text,
            Err(_) => String::new(),
        }
    }

    pub async fn resume_classification(
        &self,
        account_id: &str,
        source: &str,
        check: Check,
        options: ApplyOptions,
    ) -> Result<AiClassificationResult, AppError> {
        let pending: Vec<Assignment> = serde_json::from_value(self.store.call(
            "aiAssignmentPending",
            json!({ "accountId": account_id, "source": source }),
        )?)
        .unwrap_or_default();
        if pending.is_empty() {
            return Ok(AiClassificationResult::default());
        }
        self.apply_assignments(account_id, source, pending, check, options)
            .await
    }

    pub async fn import_classification_log(
        &self,
        account_id: &str,
        source: &str,
        text: &str,
        check: Check,
        options: ApplyOptions,
    ) -> Result<AiClassificationResult, AppError> {
        let items = parse_classification_log(text);
        if items.is_empty() {
            return Err(invalid("没有识别到“作品 … → 收藏夹”记录。请粘贴上次分类日志中包含“写入失败：作品 … → …”的行。"));
        }
        self.store.call(
            "aiAssignmentSave",
            json!({ "accountId": account_id, "source": source, "items": items }),
        )?;
        self.apply_assignments(account_id, source, items, check, options)
            .await
    }

    async fn apply_assignments(
        &self,
        account_id: &str,
        source: &str,
        items: Vec<Assignment>,
        check: Check,
        options: ApplyOptions,
    ) -> Result<AiClassificationResult, AppError> {
        // Local recovery intentionally performs no platform or AI request.
        let accounts: Vec<Value> =
            serde_json::from_value(self.store.call("accounts", Value::Null)?).unwrap_or_default();
        let remote_id = accounts
            .iter()
            .find(|account| account.get("id").and_then(Value::as_str) == Some(account_id))
            .and_then(|account| account.get("remoteId").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let preferences = self.preferences()?;
        let mut folders: Vec<FavoriteFolder> = serde_json::from_value(
            self.store
                .call("favoriteFolders", json!({ "accountId": account_id }))?,
        )
        .unwrap_or_default();
        let work_ids: Vec<String> = {
            let mut ids: Vec<String> = items.iter().map(|item| item.work_id.clone()).collect();
            ids.sort();
            ids.dedup();
            ids
        };
        let works: Vec<Work> = serde_json::from_value(
            self.store
                .call("worksByIds", json!({ "workIds": work_ids }))?,
        )
        .unwrap_or_default();
        let works: HashMap<String, Work> = works
            .into_iter()
            .map(|work| (work.id.clone(), work))
            .collect();
        let mut result = AiClassificationResult::default();
        for (index, item) in items.into_iter().enumerate() {
            if index % 50 == 0 {
                check.call()?;
            }
            let Some(work) = works.get(&item.work_id) else {
                result.failed += 1;
                let reason = "作品已不在本地列表中，跳过。";
                result.failed_items.push(FailedItem {
                    work_id: item.work_id.clone(),
                    category: item.category.clone(),
                    reason: reason.into(),
                });
                self.sink.log_named(
                    AI_CLASSIFICATION_LOG,
                    &format!(
                        "[AI] 写入失败：作品 {} → {}：{reason}",
                        item.work_id, item.category
                    ),
                );
                self.store.call("aiAssignmentComplete", json!({ "accountId": account_id, "source": source, "workId": item.work_id, "category": item.category }))?;
                continue;
            };
            let folder = match folders.iter().find(|folder| folder.title == item.category) {
                Some(folder) => folder.clone(),
                None if !options.create_missing_folders => {
                    result.failed += 1;
                    result.failed_items.push(FailedItem {
                        work_id: item.work_id,
                        category: item.category.clone(),
                        reason: format!("收藏夹“{}”不存在。", item.category),
                    });
                    continue;
                }
                None => {
                    let folder: FavoriteFolder = serde_json::from_value(self.store.call("favoriteLocalFolderCreate", json!({
                        "accountId": account_id, "remoteId": remote_id, "id": format!("local-{}", mylike_core::uuid_v4()), "title": item.category,
                        "private": true, "queueWrite": preferences.get("syncFavoritesToCloud").and_then(Value::as_bool).unwrap_or(false)
                    }))?).map_err(|error| AppError::new("STORAGE_ERROR", error.to_string()))?;
                    folders.push(folder.clone());
                    result.folders_created += 1;
                    folder
                }
            };
            match self
                .confirm(account_id, &remote_id, work, &folder, source, &preferences)
                .await
            {
                Ok(()) => {
                    self.store.call("aiAssignmentComplete", json!({ "accountId": account_id, "source": source, "workId": item.work_id, "category": item.category }))?;
                    result.classified += 1;
                    if let Some(count) = result
                        .folder_counts
                        .iter_mut()
                        .find(|count| count.title == item.category)
                    {
                        count.count += 1;
                    } else {
                        result.folder_counts.push(FolderCount {
                            title: item.category,
                            count: 1,
                        });
                    }
                    result.folders_used = result
                        .folder_counts
                        .iter()
                        .filter(|count| count.count > 0)
                        .map(|count| count.title.clone())
                        .collect::<HashSet<_>>()
                        .len();
                }
                Err(error) => {
                    result.failed += 1;
                    self.sink.log_named(
                        AI_CLASSIFICATION_LOG,
                        &format!(
                            "[AI] 写入失败：作品 {} → {}：{}",
                            item.work_id, item.category, error.message
                        ),
                    );
                    result.failed_items.push(FailedItem {
                        work_id: item.work_id,
                        category: item.category.clone(),
                        reason: error.message.clone(),
                    });
                }
            }
        }
        self.sink.changed(true);
        Ok(result)
    }
}

fn choice_content(data: &Value) -> Option<&str> {
    data.pointer("/choices/0/message/content")
        .and_then(Value::as_str)
}

fn strip_ai_prefix(name: &str) -> Option<&str> {
    // "AI:" is 3 bytes; the full-width "AI：" is 5 bytes (U+FF1A is 3 bytes).
    if name.get(..3).is_some_and(|prefix| {
        prefix.eq_ignore_ascii_case("AI-") || prefix.eq_ignore_ascii_case("AI:")
    }) {
        Some(name[3..].trim_start())
    } else if name
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("AI："))
    {
        Some(name[5..].trim_start())
    } else {
        None
    }
}

#[cfg(test)]
mod tests;
