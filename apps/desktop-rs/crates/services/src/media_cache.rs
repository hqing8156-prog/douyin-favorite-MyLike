//! `main/media-cache.ts`: on-disk media cache (LRU eviction, quota trim,
//! directory layout) plus the Range/response-header rules the `mylike://media`
//! protocol handler needs. The HTTP protocol layer itself stays in S5.

use crate::cover_cache::{image_content_type, image_extension};
use crate::traits::{Clock, HttpResponse};
use crate::BoxFuture;
use mylike_core::{media_url_expired, safe_media_url, AppError, ResourceOrigin};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const MAX_IMAGE_BYTES: u64 = 8_000_000;

fn work_id_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}$").expect("valid regex"))
}

fn cache_file_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^(?:video\.mp4|article\.json|music\.(?:m4a|mp3|ogg|webm|wav)|image-\d+\.(?:jpg|png|gif|webp|avif)|live-\d+\.mp4)$",
        )
        .expect("valid regex")
    })
}

fn image_markdown_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"!\[[^\]]*\]\(([^)]*)\)").expect("valid regex"))
}

fn br_pattern() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)<br\s*/?>").expect("valid regex"))
}

pub fn is_work_id(value: &str) -> bool {
    work_id_pattern().is_match(value)
}

pub fn is_cache_file_name(value: &str) -> bool {
    cache_file_pattern().is_match(value)
}

/// A custom directory only counts when it is an absolute path.
pub fn media_cache_dir(value: Option<&str>) -> Option<String> {
    let trimmed = value.unwrap_or("").trim();
    if trimmed.is_empty() || !crate::cover_cache::is_absolute_path(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

/// Effective media cache directory for a preference value.
pub fn resolve_media_cache_dir(value: Option<&str>, user_data: &str) -> PathBuf {
    match media_cache_dir(value) {
        Some(dir) => PathBuf::from(dir),
        None => Path::new(user_data).join("media-cache"),
    }
}

/// Reads the same image URLs the article reader renders out of a markdown caption.
pub fn article_image_urls(caption: &str) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for caps in image_markdown_pattern().captures_iter(caption) {
        let raw = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let cleaned = clean_article_image_target(raw);
        if let Some(safe) = safe_media_url(&cleaned) {
            if seen.insert(safe.clone()) {
                urls.push(safe);
            }
        }
    }
    urls
}

/// Mirrors the TS cleaning chain. The final `\s+"[^"]*"\s*$` step is dead code
/// after every whitespace run has already been removed, so it is not ported.
fn clean_article_image_target(raw: &str) -> String {
    let without_br = br_pattern().replace_all(raw, "");
    let unified = without_br.replace("\r\n", "\n").replace('\r', "\n");
    // Whitespace runs before `&` are dropped; runs before `name=` become `&`.
    let mut rebuilt = String::with_capacity(unified.len());
    let chars: Vec<char> = unified.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if chars[index].is_whitespace() {
            let start = index;
            while index < chars.len() && chars[index].is_whitespace() {
                index += 1;
            }
            let rest: String = chars[index..].iter().collect();
            if rest.starts_with('&') {
                continue;
            }
            if starts_with_query_assignment(&rest) {
                rebuilt.push('&');
                continue;
            }
            rebuilt.extend(chars[start..index].iter());
            continue;
        }
        rebuilt.push(chars[index]);
        index += 1;
    }
    let compact: String = rebuilt.chars().filter(|c| !c.is_whitespace()).collect();
    let trimmed = compact.strip_prefix('<').unwrap_or(&compact).to_string();
    trimmed.strip_suffix('>').unwrap_or(&trimmed).to_string()
}

fn starts_with_query_assignment(rest: &str) -> bool {
    let mut chars = rest.chars().peekable();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    for ch in chars {
        if ch == '=' {
            return true;
        }
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            continue;
        }
        return false;
    }
    false
}

/// Content type derived from a cache file name.
pub fn extension_content_type(name: &str) -> &'static str {
    if name.ends_with(".json") {
        return "application/json";
    }
    if name.ends_with(".mp4") || name.ends_with(".m4a") {
        return if name.starts_with("music") {
            "audio/mp4"
        } else {
            "video/mp4"
        };
    }
    if name.ends_with(".mp3") {
        return "audio/mpeg";
    }
    if name.ends_with(".ogg") {
        return "audio/ogg";
    }
    if name.ends_with(".webm") {
        return "audio/webm";
    }
    if name.ends_with(".wav") {
        return "audio/wav";
    }
    if name.ends_with(".png") {
        return "image/png";
    }
    if name.ends_with(".gif") {
        return "image/gif";
    }
    if name.ends_with(".webp") {
        return "image/webp";
    }
    if name.ends_with(".avif") {
        return "image/avif";
    }
    "image/jpeg"
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CachedImage {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default, rename = "liveUrl")]
    pub live_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaCacheMeta {
    #[serde(rename = "workId")]
    pub work_id: String,
    #[serde(rename = "mediaType")]
    pub media_type: String,
    #[serde(rename = "cachedAt", default)]
    pub cached_at: i64,
    #[serde(rename = "lastAccessAt", default)]
    pub last_access_at: i64,
    #[serde(default)]
    pub video: Option<String>,
    #[serde(default)]
    pub images: Option<Vec<Option<CachedImage>>>,
    #[serde(default)]
    pub music: Option<String>,
    #[serde(rename = "hasArticle", default)]
    pub has_article: bool,
    #[serde(rename = "contentTypes", default)]
    pub content_types: BTreeMap<String, String>,
}

type BTreeMap<K, V> = std::collections::BTreeMap<K, V>;

fn read_meta(directory: &Path) -> Option<MediaCacheMeta> {
    let raw = std::fs::read_to_string(directory.join("meta.json")).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let meta: MediaCacheMeta = serde_json::from_value(value).ok()?;
    if !matches!(meta.media_type.as_str(), "video" | "gallery" | "text") {
        return None;
    }
    Some(meta)
}

fn write_meta(directory: &Path, meta: &MediaCacheMeta) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    let temporary = directory.join(format!(".meta-{}.tmp", mylike_core::uuid_v4()));
    let result = (|| {
        std::fs::write(&temporary, serde_json::to_string(meta).unwrap_or_default())?;
        replace_file(&temporary, &directory.join("meta.json"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = std::fs::remove_file(to);
            std::fs::rename(from, to)
        }
    }
}

fn directory_bytes(directory: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut bytes = 0;
    for entry in entries.flatten() {
        let Ok(info) = entry.metadata() else { continue };
        if info.is_dir() {
            bytes += directory_bytes(&entry.path());
        } else if info.is_file() {
            bytes += info.len();
        }
    }
    bytes
}

fn meta_references(meta: &MediaCacheMeta, file_name: &str) -> bool {
    if meta.video.as_deref() == Some(file_name) {
        return true;
    }
    if meta.music.as_deref() == Some(file_name) {
        return true;
    }
    if meta.has_article && file_name == "article.json" {
        return true;
    }
    for image in meta.images.iter().flatten().flatten() {
        if image.url.as_deref() == Some(file_name) || image.live_url.as_deref() == Some(file_name) {
            return true;
        }
    }
    false
}

/// Moves cached works to a new media cache directory when the preference
/// changes. Only directories this app created (carrying a matching `meta.json`)
/// are touched; unrelated files in either directory are left alone.
pub fn migrate_media_cache(source: &str, destination: &str) -> usize {
    if crate::cover_cache::is_absolute_path(source)
        && crate::cover_cache::is_absolute_path(destination)
        && Path::new(source) == Path::new(destination)
    {
        return 0;
    }
    if source == destination {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(source) else {
        return 0;
    };
    if std::fs::create_dir_all(destination).is_err() {
        return 0;
    }
    let mut moved = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_work_id(&name) {
            continue;
        }
        let Ok(info) = entry.metadata() else { continue };
        if !info.is_dir() {
            continue;
        }
        let from = entry.path();
        let to = Path::new(destination).join(&name);
        let Some(meta) = read_meta(&from) else {
            continue;
        };
        if meta.work_id != name {
            continue;
        }
        let result = if to.exists() {
            std::fs::remove_dir_all(&from)
        } else if std::fs::rename(&from, &to).is_ok() {
            Ok(())
        } else {
            copy_dir(&from, &to).and_then(|_| std::fs::remove_dir_all(&from))
        };
        if result.is_ok() {
            moved += 1;
        }
    }
    moved
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.metadata()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Response body of a served cache file; S5 streams `File` ranges.
#[derive(Debug, Clone)]
pub enum RangeBody {
    Empty,
    Bytes(Vec<u8>),
    File { path: PathBuf, start: u64, end: u64 },
}

#[derive(Debug, Clone)]
pub struct RangeResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: RangeBody,
}

impl RangeResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
    /// Reads the body into memory (tests and small files).
    pub fn read_body(&self) -> std::io::Result<Vec<u8>> {
        match &self.body {
            RangeBody::Empty => Ok(Vec::new()),
            RangeBody::Bytes(bytes) => Ok(bytes.clone()),
            RangeBody::File { path, start, end } => {
                use std::io::{Read, Seek, SeekFrom};
                let mut file = std::fs::File::open(path)?;
                file.seek(SeekFrom::Start(*start))?;
                let mut buffer = vec![0u8; (end - start + 1) as usize];
                file.read_exact(&mut buffer)?;
                Ok(buffer)
            }
        }
    }
}

/// Serves a local file with HTTP Range support, shared by the cached-media and
/// local-media protocols. `None` when the file is missing.
pub fn serve_file_range(
    file: &Path,
    content_type: &str,
    range: Option<&str>,
) -> Option<RangeResponse> {
    let info = std::fs::metadata(file).ok()?;
    if !info.is_file() {
        return None;
    }
    let size = info.len();
    let base_headers = || {
        vec![
            ("Content-Type".to_string(), content_type.to_string()),
            ("Accept-Ranges".to_string(), "bytes".to_string()),
            (
                "Cache-Control".to_string(),
                "private, max-age=31536000, immutable".to_string(),
            ),
        ]
    };
    let unsatisfiable = || {
        let mut headers = base_headers();
        headers.push(("Content-Range".to_string(), format!("bytes */{size}")));
        RangeResponse {
            status: 416,
            headers,
            body: RangeBody::Empty,
        }
    };
    if let Some(range) = range {
        // Malformed/unsupported Range is ignored (200), matching the TS
        // implementation. Only a syntactically valid range outside the file
        // is unsatisfiable (416).
        let parsed = range.trim().strip_prefix("bytes=").and_then(|rest| {
            if rest.contains(',') {
                return None;
            }
            let (start_raw, end_raw) = rest.split_once('-')?;
            if !start_raw.bytes().all(|b| b.is_ascii_digit())
                || !end_raw.bytes().all(|b| b.is_ascii_digit())
                || (start_raw.is_empty() && end_raw.is_empty())
            {
                return None;
            }
            if start_raw.is_empty() {
                return end_raw.parse::<u64>().ok().map(|suffix| (true, suffix, 0));
            }
            let start = start_raw.parse::<u64>().ok()?;
            let end = if end_raw.is_empty() {
                u64::MAX
            } else {
                end_raw.parse::<u64>().ok()?
            };
            Some((false, start, end))
        });
        if let Some((suffix, first, last)) = parsed {
            if (suffix && first == 0) || (!suffix && first > last) {
                return Some(full_response(file, size, content_type));
            }
            let (start, end) = if suffix {
                (size.saturating_sub(first), size.saturating_sub(1))
            } else {
                (first, last.min(size.saturating_sub(1)))
            };
            if start >= size || start > end || size == 0 {
                return Some(unsatisfiable());
            }
            let length = end - start + 1;
            let mut headers = base_headers();
            headers.push((
                "Content-Range".to_string(),
                format!("bytes {start}-{end}/{size}"),
            ));
            headers.push(("Content-Length".to_string(), length.to_string()));
            return Some(RangeResponse {
                status: 206,
                headers,
                body: RangeBody::File {
                    path: file.to_path_buf(),
                    start,
                    end,
                },
            });
        }
    }
    Some(full_response(file, size, content_type))
}

fn full_response(file: &Path, size: u64, content_type: &str) -> RangeResponse {
    let mut headers = vec![
        ("Content-Type".to_string(), content_type.to_string()),
        ("Accept-Ranges".to_string(), "bytes".to_string()),
        (
            "Cache-Control".to_string(),
            "private, max-age=31536000, immutable".to_string(),
        ),
    ];
    headers.push(("Content-Length".to_string(), size.to_string()));
    RangeResponse {
        status: 200,
        headers,
        body: if size == 0 {
            RangeBody::Empty
        } else {
            RangeBody::File {
                path: file.to_path_buf(),
                start: 0,
                end: size - 1,
            }
        },
    }
}

pub type FetchMediaFn = Arc<
    dyn Fn(String, Option<String>) -> BoxFuture<'static, Result<HttpResponse, AppError>>
        + Send
        + Sync,
>;
pub type CacheImageFn =
    Arc<dyn Fn(String, Option<String>) -> BoxFuture<'static, Result<(), AppError>> + Send + Sync>;
pub type PreferencesFn =
    Arc<dyn Fn() -> Result<mylike_core::AppPreferences, AppError> + Send + Sync>;

/// Keeps the queue's current and next work's media on disk so switching works
/// can read from local files. Once the queue restricts the cache to a set of
/// works (current + next), previously watched works are removed as soon as the
/// queue advances; the configured size limit is still enforced on top.
pub struct MediaCache {
    user_data: String,
    origin: ResourceOrigin,
    get_preferences: PreferencesFn,
    fetch_media: FetchMediaFn,
    cache_image: Option<CacheImageFn>,
    clock: Arc<dyn Clock>,
    root_override: Mutex<Option<PathBuf>>,
    generation: AtomicU64,
    retained: Mutex<Option<Vec<String>>>,
    write_lock: tokio::sync::Mutex<()>,
}

impl MediaCache {
    pub fn new(
        user_data: impl Into<String>,
        origin: ResourceOrigin,
        get_preferences: PreferencesFn,
        fetch_media: FetchMediaFn,
        cache_image: Option<CacheImageFn>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            user_data: user_data.into(),
            origin,
            get_preferences,
            fetch_media,
            cache_image,
            clock,
            root_override: Mutex::new(None),
            generation: AtomicU64::new(0),
            retained: Mutex::new(None),
            write_lock: tokio::sync::Mutex::new(()),
        }
    }

    /// Restricts the cache to `work_ids` (the queue's current work and, when
    /// there is one, its next work). Other cached works are deleted by
    /// [`Self::prune_unretained`] and after the next cache write.
    pub fn retain_works(&self, work_ids: Vec<String>) {
        *self.retained.lock().unwrap_or_else(|p| p.into_inner()) = Some(work_ids);
    }

    /// Deletes cached works outside the retained set. Serialized with cache
    /// writes so a work being downloaded is never removed mid-write.
    pub async fn prune_unretained(&self) {
        let _guard = self.write_lock.lock().await;
        let preferences = match (self.get_preferences)() {
            Ok(preferences) => preferences,
            Err(_) => return,
        };
        if !preferences.media_cache_enabled {
            return;
        }
        self.prune_unretained_locked(&preferences);
    }

    fn prune_unretained_locked(&self, preferences: &mylike_core::AppPreferences) {
        let retained = self
            .retained
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let Some(retained) = retained else {
            return;
        };
        let root = self.root_for(preferences);
        for (work_id, directory, _, _, _) in self.scan(&root) {
            if !retained.iter().any(|kept| kept == &work_id) {
                let _ = std::fs::remove_dir_all(&directory);
            }
        }
    }

    /// Caches the resolved root so media requests do not hit the database each time.
    pub fn update_preferences(&self, preferences: &mylike_core::AppPreferences) {
        let root = resolve_media_cache_dir(Some(&preferences.media_cache_path), &self.user_data);
        *self.root_override.lock().unwrap() = Some(root);
    }

    fn current_root(&self) -> PathBuf {
        if let Some(root) = self.root_override.lock().unwrap().clone() {
            return root;
        }
        match (self.get_preferences)() {
            Ok(preferences) => {
                resolve_media_cache_dir(Some(&preferences.media_cache_path), &self.user_data)
            }
            Err(_) => resolve_media_cache_dir(None, &self.user_data),
        }
    }

    fn root_for(&self, preferences: &mylike_core::AppPreferences) -> PathBuf {
        resolve_media_cache_dir(Some(&preferences.media_cache_path), &self.user_data)
    }

    /// Queues a work for caching; failures are swallowed and never affect playback.
    pub async fn cache_work(&self, account_id: &str, media: &Value) {
        let work_id = media["work"]["id"].as_str().unwrap_or("");
        if !is_work_id(work_id) {
            return;
        }
        let _guard = self.write_lock.lock().await;
        let preferences = match (self.get_preferences)() {
            Ok(preferences) => preferences,
            Err(_) => return,
        };
        if !preferences.media_cache_enabled {
            return;
        }
        let generation = self.generation.load(Ordering::SeqCst);
        self.store(account_id, media, &preferences, generation)
            .await;
        self.prune_unretained_locked(&preferences);
        self.enforce_limit(&preferences).await;
    }

    fn stale(&self, generation: u64) -> bool {
        self.generation.load(Ordering::SeqCst) != generation
    }

    async fn store(
        &self,
        account_id: &str,
        media: &Value,
        preferences: &mylike_core::AppPreferences,
        generation: u64,
    ) {
        let work_id = media["work"]["id"].as_str().unwrap_or("").to_string();
        let root = self.root_for(preferences);
        let directory = root.join(&work_id);
        if std::fs::create_dir_all(&directory).is_err() {
            return;
        }
        let media_type = media["work"]["mediaType"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let mut meta = match read_meta(&directory) {
            Some(existing) if existing.work_id == work_id && existing.media_type == media_type => {
                existing
            }
            Some(_) => {
                let _ = std::fs::remove_dir_all(&directory);
                let _ = std::fs::create_dir_all(&directory);
                self.initial_meta(&work_id, &media_type, media)
            }
            None => self.initial_meta(&work_id, &media_type, media),
        };
        if write_meta(&directory, &meta).is_err() {
            return;
        }
        if self.stale(generation) {
            let _ = std::fs::remove_dir_all(&directory);
            return;
        }

        let has = |name: &Option<String>| -> bool {
            match name {
                Some(name) if is_cache_file_name(name) => directory.join(name).exists(),
                _ => false,
            }
        };
        let mut content_types = meta.content_types.clone();
        let mut patch = Map::new();
        let account = Some(account_id.to_string());

        if media_type == "video" {
            if !has(&meta.video) {
                let urls: Vec<String> = media["videos"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                for url in urls {
                    let content_type = self
                        .download_stream(
                            &directory,
                            &url,
                            "video.mp4",
                            |value| {
                                value.starts_with("video/") || value == "application/octet-stream"
                            },
                            account.clone(),
                            generation,
                        )
                        .await;
                    if let Some(content_type) = content_type {
                        content_types.insert("video.mp4".into(), content_type);
                        patch.insert("video".into(), json!("video.mp4"));
                        break;
                    }
                    if self.stale(generation) {
                        return;
                    }
                }
            }
        } else {
            if self.stale(generation) {
                return;
            }
            if media_type == "gallery" {
                let sources: Vec<Value> = media["images"].as_array().cloned().unwrap_or_default();
                let mut images: Vec<Option<CachedImage>> = sources
                    .iter()
                    .enumerate()
                    .map(|(index, _)| {
                        let cached = meta
                            .images
                            .as_ref()
                            .and_then(|list| list.get(index).cloned())
                            .flatten();
                        match cached {
                            Some(entry) if has(&entry.url) || has(&entry.live_url) => Some(entry),
                            _ => None,
                        }
                    })
                    .collect();
                for (index, source) in sources.iter().enumerate() {
                    if self.stale(generation) {
                        return;
                    }
                    let mut entry = images[index].clone();
                    let url = source["url"].as_str().unwrap_or("");
                    if !has(&entry.as_ref().and_then(|e| e.url.clone())) {
                        let base = format!("image-{index}");
                        if let Some((name, detected)) = self
                            .download_image(&directory, url, &base, account.clone(), generation)
                            .await
                        {
                            content_types.insert(name.clone(), detected);
                            let mut current = entry.unwrap_or_default();
                            current.url = Some(name);
                            entry = Some(current);
                        }
                    }
                    if let Some(live_url) = source["liveUrl"].as_str() {
                        if !has(&entry.as_ref().and_then(|e| e.live_url.clone())) {
                            let file_name = format!("live-{index}.mp4");
                            let content_type = self
                                .download_stream(
                                    &directory,
                                    live_url,
                                    &file_name,
                                    |value| {
                                        value.starts_with("video/")
                                            || value == "application/octet-stream"
                                    },
                                    account.clone(),
                                    generation,
                                )
                                .await;
                            if let Some(content_type) = content_type {
                                content_types.insert(file_name.clone(), content_type);
                                let mut current = entry.unwrap_or_default();
                                current.live_url = Some(file_name);
                                entry = Some(current);
                            }
                        }
                    }
                    images[index] = match entry {
                        Some(entry) if entry.url.is_some() || entry.live_url.is_some() => {
                            Some(entry)
                        }
                        _ => None,
                    };
                }
                patch.insert(
                    "images".into(),
                    serde_json::to_value(&images).unwrap_or(Value::Null),
                );
            } else {
                let article_path = directory.join("article.json");
                if !meta.has_article || !article_path.exists() {
                    let article = json!({
                        "title": media["work"]["title"],
                        "author": media["work"]["author"],
                        "caption": media["caption"].as_str().unwrap_or(""),
                    });
                    if std::fs::write(
                        &article_path,
                        serde_json::to_string(&article).unwrap_or_default(),
                    )
                    .is_err()
                    {
                        return;
                    }
                    content_types.insert("article.json".into(), "application/json".into());
                    patch.insert("hasArticle".into(), json!(true));
                    if let Some(cache_image) = &self.cache_image {
                        if !self.stale(generation) {
                            let caption = media["caption"].as_str().unwrap_or("");
                            for url in article_image_urls(caption) {
                                if self.stale(generation) {
                                    return;
                                }
                                // A single missing article image never fails the work cache.
                                let _ = cache_image(url, account.clone()).await;
                            }
                        }
                    }
                }
            }

            let music = media["music"].as_str().map(str::to_string);
            if let Some(music) = music {
                if !has(&meta.music) {
                    if self.stale(generation) {
                        return;
                    }
                    let content_type = self
                        .download_stream(
                            &directory,
                            &music,
                            "music.m4a",
                            |value| {
                                value.starts_with("audio/")
                                    || value.starts_with("video/")
                                    || value == "application/octet-stream"
                            },
                            account.clone(),
                            generation,
                        )
                        .await;
                    if let Some(content_type) = content_type {
                        content_types.insert("music.m4a".into(), content_type);
                        patch.insert("music".into(), json!("music.m4a"));
                    }
                }
            }
        }

        if self.stale(generation) {
            let _ = std::fs::remove_dir_all(&directory);
            return;
        }

        // Merge the patch into the newest on-disk meta.
        let latest = read_meta(&directory).unwrap_or_else(|| meta.clone());
        let mut merged = latest.clone();
        for (key, value) in patch {
            match key.as_str() {
                "video" => merged.video = value.as_str().map(str::to_string),
                "music" => merged.music = value.as_str().map(str::to_string),
                "hasArticle" => merged.has_article = value.as_bool().unwrap_or(false),
                "images" => {
                    merged.images = serde_json::from_value(value).ok();
                }
                _ => {}
            }
        }
        for (name, content_type) in content_types {
            merged.content_types.insert(name, content_type);
        }
        let has_any = merged.video.is_some()
            || merged.music.is_some()
            || merged.has_article
            || merged.images.iter().flatten().any(|image| image.is_some());
        if !has_any {
            // Nothing could be cached (expired or refused URLs): drop the empty work.
            let _ = std::fs::remove_dir_all(&directory);
            return;
        }
        merged.last_access_at = self.clock.now_ms();
        meta = merged;
        let _ = write_meta(&directory, &meta);
    }

    fn initial_meta(&self, work_id: &str, media_type: &str, media: &Value) -> MediaCacheMeta {
        let images = if media_type == "gallery" {
            let count = media["images"].as_array().map(|a| a.len()).unwrap_or(0);
            Some(vec![None; count])
        } else {
            None
        };
        MediaCacheMeta {
            work_id: work_id.to_string(),
            media_type: media_type.to_string(),
            cached_at: self.clock.now_ms(),
            last_access_at: self.clock.now_ms(),
            video: None,
            images,
            music: None,
            has_article: false,
            content_types: Default::default(),
        }
    }

    async fn download_stream(
        &self,
        directory: &Path,
        url: &str,
        file_name: &str,
        accept: impl Fn(&str) -> bool,
        account: Option<String>,
        generation: u64,
    ) -> Option<String> {
        if self.stale(generation) {
            return None;
        }
        let remote = safe_media_url(url)?;
        if media_url_expired(&remote, self.clock.now_ms()) {
            return None;
        }
        let response = (self.fetch_media)(remote, account).await.ok()?;
        if !response.ok() {
            return None;
        }
        let content_type = response
            .content_type
            .clone()
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !content_type.is_empty() && !accept(&content_type) {
            return None;
        }
        if response.body.is_empty() {
            return None;
        }
        let target = directory.join(file_name);
        let temporary = target.with_extension(format!("{}.part", mylike_core::uuid_v4()));
        if std::fs::write(&temporary, &response.body).is_err() {
            let _ = std::fs::remove_file(&temporary);
            return None;
        }
        if replace_file(&temporary, &target).is_err() {
            let _ = std::fs::remove_file(&temporary);
            return None;
        }
        Some(if content_type.is_empty() {
            extension_content_type(file_name).to_string()
        } else {
            content_type
        })
    }

    async fn download_image(
        &self,
        directory: &Path,
        url: &str,
        base: &str,
        account: Option<String>,
        generation: u64,
    ) -> Option<(String, String)> {
        if self.stale(generation) {
            return None;
        }
        let remote = safe_media_url(url)?;
        if media_url_expired(&remote, self.clock.now_ms()) {
            return None;
        }
        let response = (self.fetch_media)(remote, account).await.ok()?;
        if !response.ok() {
            return None;
        }
        let content_type = response
            .content_type
            .clone()
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !content_type.is_empty() && !content_type.starts_with("image/") {
            return None;
        }
        if response.body.is_empty() || response.body.len() as u64 > MAX_IMAGE_BYTES {
            return None;
        }
        let detected = image_content_type(&response.body);
        if !detected.starts_with("image/") {
            return None;
        }
        let name = format!("{base}{}", image_extension(detected));
        let target = directory.join(&name);
        let temporary = target.with_extension(format!("{}.part", mylike_core::uuid_v4()));
        if std::fs::write(&temporary, &response.body).is_err() {
            let _ = std::fs::remove_file(&temporary);
            return None;
        }
        if replace_file(&temporary, &target).is_err() {
            let _ = std::fs::remove_file(&temporary);
            return None;
        }
        Some((name, detected.to_string()))
    }

    /// The stored body of a text work cached earlier, when its picture links
    /// are still valid.
    pub fn cached_article(&self, work_id: &str) -> Option<String> {
        if !is_work_id(work_id) {
            return None;
        }
        let root = self.current_root();
        let directory = root.join(work_id);
        let meta = read_meta(&directory)?;
        if meta.work_id != work_id || meta.media_type != "text" || !meta.has_article {
            return None;
        }
        let raw = std::fs::read_to_string(directory.join("article.json")).ok()?;
        let value: Value = serde_json::from_str(&raw).ok()?;
        let caption = value["caption"].as_str().unwrap_or("").to_string();
        if caption.trim().is_empty() {
            return None;
        }
        let now = self.clock.now_ms();
        if article_image_urls(&caption)
            .iter()
            .any(|url| media_url_expired(url, now))
        {
            return None;
        }
        Some(caption)
    }

    /// Local `mylike://media` addresses for the files of a cached work.
    pub fn local_urls(&self, media: &Value) -> Option<Value> {
        let work_id = media["work"]["id"].as_str().unwrap_or("");
        if !is_work_id(work_id) {
            return None;
        }
        let root = self.current_root();
        let directory = root.join(work_id);
        let meta = read_meta(&directory)?;
        if meta.work_id != work_id {
            return None;
        }
        let has = |name: &Option<String>| -> bool {
            match name {
                Some(name) if is_cache_file_name(name) => directory.join(name).exists(),
                _ => false,
            }
        };
        let local_url = |name: &str| self.origin.media(work_id, name);
        let mut local = Map::new();
        let videos_len = media["videos"].as_array().map(|a| a.len()).unwrap_or(0);
        if meta.media_type == "video" && videos_len > 0 {
            if let Some(video) = &meta.video {
                if has(&Some(video.clone())) {
                    local.insert("videos".into(), json!([local_url(video)]));
                }
            }
        }
        if meta.media_type == "gallery" {
            let media_images = media["images"].as_array().map(|a| a.len()).unwrap_or(0);
            if let Some(images) = &meta.images {
                if images.len() == media_images {
                    let mapped: Vec<Value> = images
                        .iter()
                        .map(|entry| match entry {
                            None => Value::Null,
                            Some(entry) => {
                                let url = entry
                                    .url
                                    .as_ref()
                                    .filter(|name| has(&Some((*name).clone())))
                                    .map(|name| local_url(name));
                                let live_url = entry
                                    .live_url
                                    .as_ref()
                                    .filter(|name| has(&Some((*name).clone())))
                                    .map(|name| local_url(name));
                                if url.is_some() || live_url.is_some() {
                                    json!({ "url": url, "liveUrl": live_url })
                                } else {
                                    Value::Null
                                }
                            }
                        })
                        .collect();
                    if mapped.iter().any(|value| !value.is_null()) {
                        local.insert("images".into(), Value::Array(mapped));
                    }
                }
            }
        }
        if let Some(music) = &meta.music {
            if has(&Some(music.clone())) {
                local.insert("music".into(), json!(local_url(music)));
            }
        }
        if local.is_empty() {
            return None;
        }
        let mut latest = meta.clone();
        latest.last_access_at = self.clock.now_ms();
        let _ = write_meta(&directory, &latest);
        Some(Value::Object(local))
    }

    /// Serves a cached file for the `mylike://media/<workId>/<name>` protocol
    /// handler with Range support. `path` is the decoded URL **pathname**
    /// (`/<workId>/<name>`); the `media` host is resolved by the protocol layer.
    pub fn serve(&self, path: &str, range: Option<&str>) -> Option<RangeResponse> {
        let parts: Vec<String> = path
            .split('/')
            .filter(|part| !part.is_empty())
            .map(|part| percent_decode(part))
            .collect();
        if parts.len() != 2 {
            return None;
        }
        let (work_id, file_name) = (parts[0].as_str(), parts[1].as_str());
        if !is_work_id(work_id) || !is_cache_file_name(file_name) {
            return None;
        }
        let root = self.current_root();
        let directory = root.join(work_id);
        let Some(meta) = read_meta(&directory) else {
            if std::env::var("MYLIKE_TRACE").as_deref() == Ok("1") {
                eprintln!(
                    "[media] cache miss at {} (meta exists={})",
                    directory.display(),
                    directory.join("meta.json").exists()
                );
            }
            return None;
        };
        if meta.work_id != work_id || !meta_references(&meta, file_name) {
            return None;
        }
        let file = directory.join(file_name);
        if file.parent() != Some(directory.as_path()) {
            return None;
        }
        let content_type = meta
            .content_types
            .get(file_name)
            .cloned()
            .unwrap_or_else(|| extension_content_type(file_name).to_string());
        serve_file_range(&file, &content_type, range)
    }

    fn scan(&self, root: &Path) -> Vec<(String, PathBuf, u64, i64, String)> {
        let Ok(entries) = std::fs::read_dir(root) else {
            return Vec::new();
        };
        let mut result = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_work_id(&name) {
                continue;
            }
            let Ok(info) = entry.metadata() else { continue };
            if !info.is_dir() {
                continue;
            }
            let directory = entry.path();
            let Some(meta) = read_meta(&directory) else {
                continue;
            };
            if meta.work_id != name {
                continue;
            }
            let last_access = if meta.last_access_at != 0 {
                meta.last_access_at
            } else {
                meta.cached_at
            };
            result.push((
                name,
                directory.clone(),
                directory_bytes(&directory),
                last_access,
                meta.media_type,
            ));
        }
        result
    }

    pub fn stats(&self) -> Value {
        let root = self.current_root();
        let entries = self.scan(&root);
        let mut bytes = 0u64;
        let (mut videos, mut galleries, mut texts) = (0, 0, 0);
        for (_, _, size, _, media_type) in &entries {
            bytes += size;
            match media_type.as_str() {
                "video" => videos += 1,
                "gallery" => galleries += 1,
                _ => texts += 1,
            }
        }
        json!({
            "bytes": bytes,
            "works": entries.len(),
            "videos": videos,
            "galleries": galleries,
            "texts": texts,
        })
    }

    /// Evicts the least recently played works until the cache fits the limit.
    pub async fn enforce_limit(&self, preferences: &mylike_core::AppPreferences) {
        let limit_bytes = (preferences.media_cache_limit_mb.max(0) as f64 * 1024.0 * 1024.0) as u64;
        self.enforce_limit_bytes(limit_bytes, self.root_for(preferences))
            .await;
    }

    /// Byte-exact eviction (the settings panel stores whole megabytes).
    pub async fn enforce_limit_bytes(&self, limit_bytes: u64, root: PathBuf) {
        let mut entries = self.scan(&root);
        let mut total: u64 = entries.iter().map(|entry| entry.2).sum();
        if total <= limit_bytes {
            return;
        }
        entries.sort_by_key(|entry| entry.3);
        for (work_id, directory, size, _, _) in entries {
            if total <= limit_bytes {
                break;
            }
            if std::fs::remove_dir_all(&directory).is_ok() {
                total = total.saturating_sub(size);
            } else {
                let _ = work_id;
            }
        }
    }

    /// Re-applies the limit after the user changes it in the settings panel.
    pub async fn trim(&self, preferences: &mylike_core::AppPreferences) {
        self.update_preferences(preferences);
        self.enforce_limit(preferences).await;
    }

    /// Deletes every cached work. Unrelated files in a custom directory stay untouched.
    pub fn clear(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let root = self.current_root();
        for (_, directory, _, _, _) in self.scan(&root) {
            let _ = std::fs::remove_dir_all(&directory);
        }
    }
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            match u8::from_str_radix(&value[index + 1..index + 3], 16) {
                Ok(byte) => {
                    out.push(byte);
                    index += 3;
                    continue;
                }
                Err(_) => return String::new(),
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8(out).unwrap_or_default()
}

/// Unused-import guard for `HashMap` in helper signatures.
#[allow(dead_code)]
type UnusedMap = HashMap<String, String>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::SystemClock;

    fn work(id: &str, media_type: &str) -> Value {
        json!({
            "id": id,
            "title": format!("work-{id}"),
            "author": "Author",
            "publishedAt": 1_700_000_000,
            "coverUrl": Value::Null,
            "mediaType": media_type,
            "isLive": false
        })
    }

    type Routes = Arc<Mutex<HashMap<String, (Vec<u8>, String)>>>;

    fn setup(
        overrides: Value,
        routes: Routes,
        cache_image: Option<CacheImageFn>,
    ) -> (tempfile::TempDir, MediaCache) {
        let user_data = tempfile::tempdir().unwrap();
        let mut preferences = mylike_core::AppPreferences::default();
        preferences.media_cache_enabled = true;
        preferences.media_cache_limit_mb = 5120;
        if let Some(enabled) = overrides.get("mediaCacheEnabled").and_then(Value::as_bool) {
            preferences.media_cache_enabled = enabled;
        }
        if let Some(path) = overrides.get("mediaCachePath").and_then(Value::as_str) {
            preferences.media_cache_path = path.to_string();
        }
        let preferences = Arc::new(Mutex::new(preferences));
        let get_preferences: PreferencesFn = {
            let preferences = preferences.clone();
            Arc::new(move || Ok(preferences.lock().unwrap().clone()))
        };
        let fetch_media: FetchMediaFn =
            Arc::new(move |remote: String, _account: Option<String>| {
                let routes = routes.clone();
                Box::pin(async move {
                    let route = routes.lock().unwrap().get(&remote).cloned();
                    match route {
                        None => Ok(HttpResponse {
                            status: 404,
                            content_type: None,
                            headers: Vec::new(),
                            body: b"missing".to_vec(),
                        }),
                        Some((bytes, content_type)) => Ok(HttpResponse {
                            status: 200,
                            content_type: Some(content_type),
                            headers: Vec::new(),
                            body: bytes,
                        }),
                    }
                })
            });
        let cache = MediaCache::new(
            user_data.path().to_string_lossy().to_string(),
            ResourceOrigin::Scheme,
            get_preferences,
            fetch_media,
            cache_image,
            Arc::new(SystemClock),
        );
        (user_data, cache)
    }

    fn routes_of(entries: &[(&str, Vec<u8>, &str)]) -> Routes {
        Arc::new(Mutex::new(
            entries
                .iter()
                .map(|(url, bytes, content_type)| {
                    (url.to_string(), (bytes.clone(), content_type.to_string()))
                })
                .collect(),
        ))
    }

    #[test]
    fn resolves_the_default_directory_and_only_absolute_custom_paths() {
        let user_data = if cfg!(windows) { "C:\\data" } else { "/data" };
        assert_eq!(
            resolve_media_cache_dir(Some(""), user_data),
            Path::new(user_data).join("media-cache")
        );
        assert_eq!(
            resolve_media_cache_dir(Some("relative/path"), user_data),
            Path::new(user_data).join("media-cache")
        );
        let absolute = if cfg!(windows) { "D:\\cache" } else { "/cache" };
        assert_eq!(
            resolve_media_cache_dir(Some(absolute), user_data),
            PathBuf::from(absolute)
        );
    }

    #[test]
    fn extracts_article_image_urls_from_markdown_captions() {
        let caption = [
            "text ![alt](https://p3.douyinpic.com/a.jpeg?x-expires=9999999999&x-signature=a) more",
            "![wrapped](https://p3.douyinpic.com/b.jpeg<br/>?x-expires=9999999999",
            "&x-signature=b)",
            "![bad](https://example.com/c.jpeg)",
        ]
        .join("\n");
        assert_eq!(
            article_image_urls(&caption),
            vec![
                "https://p3.douyinpic.com/a.jpeg?x-expires=9999999999&x-signature=a",
                "https://p3.douyinpic.com/b.jpeg?x-expires=9999999999&x-signature=b"
            ]
        );
    }

    #[tokio::test]
    async fn caches_a_video_work_and_serves_range_requests() {
        let url = "https://v.douyinvod.com/v.mp4";
        let (user_data, cache) = setup(
            json!({}),
            routes_of(&[(url, vec![7u8; 100], "video/mp4")]),
            None,
        );
        let media = json!({ "work": work("100", "video"), "videos": [url], "images": [], "music": Value::Null });
        cache.cache_work("account", &media).await;
        assert!(user_data.path().join("media-cache/100/video.mp4").exists());
        assert_eq!(
            cache.local_urls(&media).unwrap(),
            json!({ "videos": ["mylike://media/100/video.mp4"] })
        );
        let stats = cache.stats();
        assert_eq!(stats["works"], 1);
        assert_eq!(stats["videos"], 1);
        assert!(stats["bytes"].as_u64().unwrap() >= 100);

        let partial = cache.serve("/100/video.mp4", Some("bytes=10-19")).unwrap();
        assert_eq!(partial.status, 206);
        assert_eq!(partial.header("content-range"), Some("bytes 10-19/100"));
        assert_eq!(partial.header("content-type"), Some("video/mp4"));
        assert_eq!(partial.read_body().unwrap().len(), 10);
        assert_eq!(
            cache
                .serve("/100/video.mp4", Some("nonsense"))
                .unwrap()
                .status,
            200
        );
        assert_eq!(
            cache
                .serve("/100/video.mp4", Some("bytes=10-2"))
                .unwrap()
                .status,
            200
        );
        assert_eq!(
            cache
                .serve("/100/video.mp4", Some("bytes=100-"))
                .unwrap()
                .status,
            416
        );
        assert_eq!(
            cache
                .serve("/100/video.mp4", Some("bytes=-0"))
                .unwrap()
                .status,
            200
        );

        let whole = cache.serve("/100/video.mp4", None).unwrap();
        assert_eq!(whole.status, 200);
        assert_eq!(whole.header("accept-ranges"), Some("bytes"));
        assert_eq!(whole.read_body().unwrap().len(), 100);

        // Files not recorded in the work's metadata and encoded traversal attempts are refused.
        assert!(cache.serve("/100/meta.json", None).is_none());
        assert!(cache.serve("/100/live-0.mp4", None).is_none());
        assert!(cache.serve("/100%2F..%2F200/video.mp4", None).is_none());
    }

    #[tokio::test]
    async fn caches_gallery_images_live_clips_and_background_music() {
        let image_url = "https://p3.douyinpic.com/a.jpeg";
        let live_url = "https://v.douyinvod.com/live.mp4";
        let music_url = "https://sf.douyinstatic.com/m.mp4";
        let (user_data, cache) = setup(
            json!({}),
            routes_of(&[
                (
                    image_url,
                    vec![0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4],
                    "image/jpeg",
                ),
                (live_url, vec![3u8; 20], "video/mp4"),
                (music_url, vec![4u8; 30], "audio/mp4"),
            ]),
            None,
        );
        let media = json!({
            "work": work("200", "gallery"),
            "videos": [],
            "images": [{ "url": image_url, "liveUrl": live_url }],
            "music": music_url
        });
        cache.cache_work("account", &media).await;
        assert_eq!(
            cache.local_urls(&media).unwrap(),
            json!({
                "images": [{ "url": "mylike://media/200/image-0.jpg", "liveUrl": "mylike://media/200/live-0.mp4" }],
                "music": "mylike://media/200/music.m4a"
            })
        );
        let stats = cache.stats();
        assert_eq!(stats["galleries"], 1);
        let audio = cache.serve("/200/music.m4a", None).unwrap();
        assert_eq!(audio.header("content-type"), Some("audio/mp4"));
        assert_eq!(audio.read_body().unwrap().len(), 30);
        let _ = user_data;
    }

    #[tokio::test]
    async fn caches_text_article_content_and_preloads_article_images() {
        let image_url = "https://p3.douyinpic.com/article.jpeg?x-expires=9999999999&x-signature=a";
        let music_url = "https://sf.douyinstatic.com/m.mp4";
        let images = Arc::new(Mutex::new(Vec::new()));
        let cache_image: CacheImageFn = {
            let images = images.clone();
            Arc::new(move |remote: String, account: Option<String>| {
                let images = images.clone();
                Box::pin(async move {
                    images.lock().unwrap().push(format!(
                        "{}:{}",
                        account.unwrap_or_default(),
                        remote
                    ));
                    Ok(())
                })
            })
        };
        let (user_data, cache) = setup(
            json!({}),
            routes_of(&[(music_url, vec![1u8; 10], "audio/mp4")]),
            Some(cache_image),
        );
        let media = json!({
            "work": work("300", "text"),
            "caption": format!("hello ![pic]({image_url}) world"),
            "videos": [],
            "images": [],
            "music": music_url
        });
        cache.cache_work("account", &media).await;
        let article =
            std::fs::read_to_string(user_data.path().join("media-cache/300/article.json")).unwrap();
        let article: Value = serde_json::from_str(&article).unwrap();
        assert!(article["caption"].as_str().unwrap().contains("hello"));
        assert_eq!(
            images.lock().unwrap().as_slice(),
            [format!("account:{image_url}")]
        );
        assert_eq!(
            cache.local_urls(&media).unwrap(),
            json!({ "music": "mylike://media/300/music.m4a" })
        );
        assert_eq!(cache.stats()["texts"], 1);
        assert!(cache.cached_article("300").unwrap().contains("hello"));
    }

    #[tokio::test]
    async fn skips_caching_when_the_switch_is_off_and_skips_expired_urls() {
        let expired = "https://v.douyinvod.com/old.mp4?x-expires=1&x-signature=a";
        let (_dir, cache) = setup(
            json!({ "mediaCacheEnabled": false }),
            routes_of(&[(expired, vec![1u8; 10], "video/mp4")]),
            None,
        );
        let media = json!({ "work": work("400", "video"), "videos": [expired], "images": [], "music": Value::Null });
        cache.cache_work("account", &media).await;
        let stats = cache.stats();
        assert_eq!(stats["works"], 0);
        assert_eq!(stats["bytes"], 0);
        assert!(cache.local_urls(&media).is_none());

        let (_dir2, enabled) = setup(
            json!({}),
            routes_of(&[(expired, vec![1u8; 10], "video/mp4")]),
            None,
        );
        enabled.cache_work("account", &media).await;
        assert_eq!(enabled.stats()["works"], 0);
    }

    #[tokio::test]
    async fn evicts_the_least_recently_played_works() {
        let mut entries = Vec::new();
        for id in ["1", "2", "3"] {
            entries.push((
                format!("https://v.douyinvod.com/{id}.mp4"),
                vec![id.parse::<u8>().unwrap(); 200],
                "video/mp4",
            ));
        }
        let routes = routes_of(
            &entries
                .iter()
                .map(|(url, bytes, content_type)| (url.as_str(), bytes.clone(), *content_type))
                .collect::<Vec<_>>(),
        );
        let (user_data, cache) = setup(json!({}), routes, None);
        for id in ["1", "2", "3"] {
            let url = format!("https://v.douyinvod.com/{id}.mp4");
            let media = json!({ "work": work(id, "video"), "videos": [url], "images": [], "music": Value::Null });
            cache.cache_work("account", &media).await;
        }
        let root = user_data.path().join("media-cache");
        for (id, at) in [("1", 1), ("2", 2), ("3", 3)] {
            let path = root.join(id).join("meta.json");
            let mut meta: Value =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            meta["lastAccessAt"] = json!(at);
            std::fs::write(&path, serde_json::to_string(&meta).unwrap()).unwrap();
        }
        let size_of = |id: &str| -> u64 {
            std::fs::read_dir(root.join(id))
                .unwrap()
                .flatten()
                .map(|entry| entry.metadata().unwrap().len())
                .sum()
        };
        let size1 = size_of("1");
        let total = cache.stats()["bytes"].as_u64().unwrap();
        cache
            .enforce_limit_bytes(total - size1 + 10, root.clone())
            .await;
        assert!(!root.join("1").exists());
        assert!(root.join("2").exists());
        assert!(root.join("3").exists());
    }

    #[tokio::test]
    async fn keeps_only_the_retained_current_and_next_works() {
        let routes = routes_of(&[
            ("https://v.douyinvod.com/A.mp4", vec![1u8; 20], "video/mp4"),
            ("https://v.douyinvod.com/B.mp4", vec![2u8; 20], "video/mp4"),
            ("https://v.douyinvod.com/C.mp4", vec![3u8; 20], "video/mp4"),
            ("https://v.douyinvod.com/D.mp4", vec![4u8; 20], "video/mp4"),
        ]);
        let (user_data, cache) = setup(json!({}), routes, None);
        let root = user_data.path().join("media-cache");
        let media = |id: &str| {
            json!({
                "work": work(id, "video"),
                "videos": [format!("https://v.douyinvod.com/{id}.mp4")],
                "images": [],
                "music": Value::Null
            })
        };
        let retain = |ids: &[&str]| {
            cache.retain_works(ids.iter().map(|id| id.to_string()).collect());
        };

        // Watching A: cache A while prefetching B.
        retain(&["A", "B"]);
        cache.cache_work("account", &media("A")).await;
        cache.cache_work("account", &media("B")).await;
        assert!(root.join("A").exists());
        assert!(root.join("B").exists());

        // Watching B: cache C; A is dropped as soon as playback moves on.
        retain(&["B", "C"]);
        cache.prune_unretained().await;
        assert!(!root.join("A").exists());
        assert!(root.join("B").exists());
        cache.cache_work("account", &media("C")).await;
        assert!(root.join("B").exists());
        assert!(root.join("C").exists());

        // Watching C: B is dropped, even when a stale work is cached outside
        // the retained set (it is removed right after being written).
        retain(&["C", "D"]);
        cache.prune_unretained().await;
        assert!(!root.join("B").exists());
        assert!(root.join("C").exists());
        cache.cache_work("account", &media("B")).await;
        assert!(!root.join("B").exists());
        cache.cache_work("account", &media("D")).await;
        assert!(root.join("C").exists());
        assert!(root.join("D").exists());

        // The last work keeps only itself when the queue is completed.
        retain(&["D"]);
        cache.prune_unretained().await;
        assert!(!root.join("C").exists());
        assert!(root.join("D").exists());
    }

    #[tokio::test]
    async fn prune_unretained_keeps_the_cache_when_caching_is_off() {
        let url = "https://v.douyinvod.com/A.mp4";
        let (user_data, cache) = setup(
            json!({ "mediaCacheEnabled": false }),
            routes_of(&[(url, vec![1u8; 20], "video/mp4")]),
            None,
        );
        let root = user_data.path().join("media-cache");
        std::fs::create_dir_all(root.join("A")).unwrap();
        cache.retain_works(vec!["B".to_string()]);
        cache.prune_unretained().await;
        assert!(root.join("A").exists());
    }

    #[tokio::test]
    async fn migrates_cached_works_and_clears_only_cache_directories() {
        let url = "https://v.douyinvod.com/v.mp4";
        let (user_data, cache) = setup(
            json!({}),
            routes_of(&[(url, vec![1u8; 50], "video/mp4")]),
            None,
        );
        let media = json!({ "work": work("500", "video"), "videos": [url], "images": [], "music": Value::Null });
        cache.cache_work("account", &media).await;
        let source = user_data.path().join("media-cache");
        let destination_root = tempfile::tempdir().unwrap();
        let destination = destination_root.path().join("custom-cache");
        std::fs::write(source.join("unrelated.txt"), "keep").unwrap();
        assert_eq!(
            migrate_media_cache(source.to_str().unwrap(), destination.to_str().unwrap()),
            1
        );
        assert!(destination.join("500").join("video.mp4").exists());
        assert!(source.join("unrelated.txt").exists());
        assert!(!source.join("500").exists());

        let mut preferences = mylike_core::AppPreferences::default();
        preferences.media_cache_enabled = true;
        preferences.media_cache_path = destination.to_string_lossy().to_string();
        cache.update_preferences(&preferences);
        std::fs::create_dir_all(destination.join("not-a-cache")).unwrap();
        std::fs::write(destination.join("not-a-cache").join("file.txt"), "keep").unwrap();
        cache.clear();
        assert!(!destination.join("500").exists());
        assert!(destination.join("not-a-cache").join("file.txt").exists());
        let stats = cache.stats();
        assert_eq!(stats["works"], 0);
        assert_eq!(stats["bytes"], 0);
    }
}
