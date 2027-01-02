//! MyLike core: errors, media URL rules, resource origin and preferences.
//! Pure logic only (no I/O, no SQLite, no Tauri) so every crate can depend on it.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

pub mod pinyin;
pub mod playback;
pub mod runtime_events;

/// JS `String.prototype.length`: UTF-16 code unit count (emoji/non-BMP = 2).
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// JS `value.slice(0, max_units)`: prefix of at most `max_units` UTF-16 code
/// units. Never splits a surrogate pair (a non-BMP char that would cross the
/// limit is dropped whole) and never emits an unpaired surrogate.
pub fn slice_utf16(value: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut out = String::new();
    for c in value.chars() {
        let len = c.len_utf16();
        if units + len > max_units {
            break;
        }
        units += len;
        out.push(c);
    }
    out
}

/// Generate a UUID v4-shaped identifier (random enough for local ids).
pub fn uuid_v4() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id() as u64;
    let mix = |mut z: u64| -> u64 {
        z = z.wrapping_add(0x9e3779b97f4a7c15);
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    };
    let hi = mix(nanos ^ (pid << 32) ^ (n << 1));
    let lo = mix(hi ^ n.wrapping_mul(0x2545f4914f6cdd1d) ^ nanos.rotate_left(17));
    let hex = format!("{hi:016x}{lo:016x}");
    let mut chars: Vec<char> = hex.chars().collect();
    // version 4, variant 8..b
    chars[12] = '4';
    chars[16] = match chars[16] {
        '0' | '1' | '2' | '3' => '8',
        '4' | '5' | '6' | '7' => '9',
        '8' | '9' | 'a' | 'b' => 'a',
        _ => 'b',
    };
    let s: String = chars.into_iter().collect();
    format!(
        "{}-{}-{}-{}-{}",
        &s[0..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..32]
    )
}

/// Application error mirroring `src/main/errors.ts::AppError`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppError {
    pub code: &'static str,
    pub message: String,
    pub retry_at: Option<i64>,
    /// `ResponseRule` literal (e.g. `"body.oversized"`), when the failure has a diagnostic rule.
    pub rule: Option<&'static str>,
    /// Optional internal diagnostic (never exposed through `payload()`).
    pub diagnostic: Option<String>,
}

impl AppError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            retry_at: None,
            rule: None,
            diagnostic: None,
        }
    }
    pub fn with_rule(mut self, rule: &'static str) -> Self {
        self.rule = Some(rule);
        self
    }
    pub fn with_retry_at(mut self, retry_at: i64) -> Self {
        self.retry_at = Some(retry_at);
        self
    }
    pub fn with_diagnostic(mut self, diagnostic: impl Into<String>) -> Self {
        self.diagnostic = Some(diagnostic.into());
        self
    }
    pub fn invalid_input() -> Self {
        Self::new("INVALID_INPUT", "操作参数无效。")
    }
    pub fn account_not_found() -> Self {
        Self::new("ACCOUNT_NOT_FOUND", "账号不存在，请重新选择。")
    }
    pub fn folder_changed() -> Self {
        Self::new("FOLDER_CHANGED", "收藏夹已变化，请重新读取。")
    }
    pub fn storage_error() -> Self {
        Self::new(
            "STORAGE_ERROR",
            "数据库操作失败，原数据已保留，请检查磁盘与文件权限。",
        )
    }
    /// Public error envelope used across the command boundary (`publicError`).
    pub fn payload(&self) -> Value {
        let mut map = Map::new();
        map.insert("code".into(), Value::String(self.code.into()));
        map.insert("message".into(), Value::String(self.message.clone()));
        if let Some(at) = self.retry_at {
            map.insert("retryAt".into(), json!(at));
        }
        Value::Object(map)
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for AppError {}

// ---------------------------------------------------------------------------
// Media URL rules (`shared/media-url.ts`)
// ---------------------------------------------------------------------------

pub const MEDIA_HOSTS: &[&str] = &[
    "douyin.com",
    "douyinpic.com",
    "douyincdn.com",
    "douyinstatic.com",
    "douyinvod.com",
    "byteimg.com",
    "ibytedtos.com",
    "bytecdn.cn",
    "bytedance.com",
    "bytedance.net",
    "pstatp.com",
    "snssdk.com",
    "bytegoofy.com",
];

/// A minimal URL splitter good enough for https media links (no userinfo/port).
struct SimpleUrl<'a> {
    host: &'a str,
    path: &'a str,
    query: &'a str,
}

fn split_https_url(value: &str) -> Option<SimpleUrl<'_>> {
    let rest = value.strip_prefix("https://")?;
    let end = rest
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(rest.len());
    let authority = &rest[..end];
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return None;
    }
    let after = &rest[end..];
    let after = after.split('#').next().unwrap_or("");
    let (path, query) = match after.find('?') {
        Some(i) => (&after[..i], &after[i + 1..]),
        None => (after, ""),
    };
    Some(SimpleUrl {
        host: authority,
        path,
        query,
    })
}

fn query_param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == name {
            return Some(v);
        }
    }
    None
}

/// `safeMediaUrl`: only https URLs on Douyin's CDN hosts without credentials/port.
pub fn safe_media_url(value: &str) -> Option<String> {
    if value.len() > 16_384 || value.is_empty() {
        return None;
    }
    let url = split_https_url(value)?;
    let host = url.host.to_ascii_lowercase();
    let base_ok = MEDIA_HOSTS
        .iter()
        .any(|base| host == *base || host.ends_with(&format!(".{base}")));
    if !base_ok {
        return None;
    }
    Some(format!(
        "https://{}{}{}",
        url.host,
        url.path,
        if url.query.is_empty() {
            String::new()
        } else {
            format!("?{}", url.query)
        }
    ))
}

/// `mediaUrlExpired`: `x-expires` is seconds since epoch.
pub fn media_url_expired(value: &str, now_ms: i64) -> bool {
    let Some(url) = split_https_url(value) else {
        return false;
    };
    let Some(raw) = query_param(url.query, "x-expires") else {
        return false;
    };
    match raw.parse::<i64>() {
        Ok(expires) if expires > 0 => expires.saturating_mul(1000) <= now_ms,
        _ => false,
    }
}

/// `coverImageIdentity`: CDN path plus crop parameters (`sh`, `sc`).
pub fn cover_image_identity(value: &str) -> String {
    let Some(url) = split_https_url(value) else {
        return value.to_string();
    };
    let mut kept = Vec::new();
    for name in ["sh", "sc"] {
        if let Some(v) = query_param(url.query, name) {
            kept.push(format!("{name}={v}"));
        }
    }
    if kept.is_empty() {
        url.path.to_string()
    } else {
        format!("{}?{}", url.path, kept.join("&"))
    }
}

/// `keptCoverUrl`: keep an existing valid address for the same image; replace expired or changed ones.
pub fn kept_cover_url(
    existing: Option<&str>,
    incoming: Option<&str>,
    now_ms: i64,
) -> Option<String> {
    let current = existing.unwrap_or("").trim();
    let next = incoming.unwrap_or("").trim();
    if next.is_empty() {
        return if current.is_empty() {
            None
        } else {
            Some(current.to_string())
        };
    }
    if current.is_empty() {
        return Some(next.to_string());
    }
    match split_https_url(current) {
        // A long-lived address never needs re-signing.
        Some(url) if query_param(url.query, "x-expires").is_none() => {
            return Some(current.to_string())
        }
        None => return Some(next.to_string()),
        _ => {}
    }
    if media_url_expired(current, now_ms) {
        return Some(next.to_string());
    }
    if cover_image_identity(current) == cover_image_identity(next) {
        Some(current.to_string())
    } else {
        Some(next.to_string())
    }
}

// ---------------------------------------------------------------------------
// Resource origin (`mylike://` on Electron, `http://mylike.localhost/` on Windows WebView2)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceOrigin {
    /// Electron scheme, e.g. `mylike://`
    Scheme,
    /// Windows WebView2 custom protocol origin, e.g. `http://mylike.localhost/`
    HttpLocalhost,
}

impl Default for ResourceOrigin {
    fn default() -> Self {
        Self::Scheme
    }
}

impl ResourceOrigin {
    fn base(&self) -> &'static str {
        match self {
            Self::Scheme => "mylike://",
            Self::HttpLocalhost => "http://mylike.localhost/",
        }
    }
    pub fn local_cover(&self, work_id: &str) -> String {
        format!("{}local/cover/{}", self.base(), work_id)
    }
    pub fn local_video(&self, work_id: &str, index: usize) -> String {
        format!("{}local/video/{}/{}", self.base(), work_id, index)
    }
    pub fn local_image(&self, work_id: &str, index: usize) -> String {
        format!("{}local/image/{}/{}", self.base(), work_id, index)
    }
    pub fn local_book(&self, work_id: &str) -> String {
        format!("{}local/book/{}", self.base(), work_id)
    }
    pub fn media(&self, work_id: &str, name: &str) -> String {
        format!("{}media/{}/{}", self.base(), work_id, name)
    }
    pub fn cover_proxy(&self, encoded_url: &str, account: Option<&str>) -> String {
        match account {
            Some(a) => format!("{}cover/?url={}&account={}", self.base(), encoded_url, a),
            None => format!("{}cover/?url={}", self.base(), encoded_url),
        }
    }
}

// ---------------------------------------------------------------------------
// Preferences (`shared/preferences.ts`) — storage only needs app preferences.
// ---------------------------------------------------------------------------

pub const MEDIA_CACHE_LIMIT_DEFAULT_MB: i64 = 5120;
pub const WRITEBACK_BATCH_INTERVAL_DEFAULT_SEC: i64 = 60;
pub const LIBRARY_SORTS: [&str; 6] = [
    "published",
    "collected",
    "liked",
    "digg",
    "duration",
    "name",
];
/// Upper bounds for the per-list sort preference map.
pub const LIBRARY_SORT_MAX_SCOPES: usize = 2048;
pub const LIBRARY_SORT_SCOPE_MAX_CHARS: usize = 200;

fn d_library_sort() -> String {
    "published".into()
}
fn d_direction() -> String {
    "desc".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySortDirections {
    #[serde(default = "d_direction")]
    pub published: String,
    #[serde(default = "d_direction")]
    pub collected: String,
    #[serde(default = "d_direction")]
    pub liked: String,
    #[serde(default = "d_direction")]
    pub digg: String,
    #[serde(default = "d_direction")]
    pub duration: String,
    #[serde(default = "d_direction")]
    pub name: String,
}

impl Default for LibrarySortDirections {
    fn default() -> Self {
        Self {
            published: d_direction(),
            collected: d_direction(),
            liked: d_direction(),
            digg: d_direction(),
            duration: d_direction(),
            name: d_direction(),
        }
    }
}

/// Sort choice (field + per-field direction) remembered for one list scope.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySortPreference {
    #[serde(default = "d_library_sort")]
    pub sort: String,
    #[serde(default)]
    pub directions: LibrarySortDirections,
}

impl Default for LibrarySortPreference {
    fn default() -> Self {
        Self {
            sort: d_library_sort(),
            directions: LibrarySortDirections::default(),
        }
    }
}

impl LibrarySortPreference {
    /// Mirrors `librarySortPreferenceSchema.parse`: defaults for missing fields,
    /// validates sort/direction enums, strips unknown keys.
    pub fn parse(value: &Value) -> Result<Self, AppError> {
        if !value.is_object() {
            return Err(AppError::invalid_input());
        }
        let pref: Self =
            serde_json::from_value(value.clone()).map_err(|_| AppError::invalid_input())?;
        if !LIBRARY_SORTS.contains(&pref.sort.as_str()) {
            return Err(AppError::invalid_input());
        }
        let directions = &pref.directions;
        for direction in [
            &directions.published,
            &directions.collected,
            &directions.liked,
            &directions.digg,
            &directions.duration,
            &directions.name,
        ] {
            if !matches!(direction.as_str(), "asc" | "desc") {
                return Err(AppError::invalid_input());
            }
        }
        Ok(pref)
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppPreferences {
    #[serde(default = "d_startup")]
    pub startup_page: String,
    #[serde(default = "d_zoom")]
    pub zoom: f64,
    #[serde(default = "d_true")]
    pub remember_window: bool,
    #[serde(default)]
    pub sidebar_collapsed: bool,
    #[serde(default = "d_motion")]
    pub motion: String,
    #[serde(default = "d_library_mode")]
    pub library_mode: String,
    /** Per-list sort choices; kept in SQLite so every shell shares them. */
    #[serde(default)]
    pub library_sort: BTreeMap<String, LibrarySortPreference>,
    #[serde(default)]
    pub hide_unavailable_works: bool,
    #[serde(default = "d_true")]
    pub hide_unavailable_include_covers: bool,
    #[serde(default)]
    pub deepseek_api_key: String,
    #[serde(default)]
    pub silicon_flow_api_key: String,
    #[serde(default)]
    pub sense_voice_model_path: String,
    #[serde(default)]
    pub folio_path: String,
    #[serde(default = "d_true")]
    pub ai_video_inspection: bool,
    #[serde(default)]
    pub sync_favorites_to_cloud: bool,
    #[serde(default)]
    pub auto_continue_writeback: bool,
    #[serde(default = "d_batch_interval")]
    pub writeback_batch_interval_sec: i64,
    #[serde(default)]
    pub cover_cache_path: String,
    #[serde(default)]
    pub backup_path: String,
    #[serde(default)]
    pub download_path: String,
    #[serde(default)]
    pub media_cache_enabled: bool,
    #[serde(default)]
    pub media_cache_path: String,
    #[serde(default = "d_cache_limit")]
    pub media_cache_limit_mb: i64,
}

fn d_startup() -> String {
    "library".into()
}
fn d_zoom() -> f64 {
    1.0
}
fn d_true() -> bool {
    true
}
fn d_motion() -> String {
    "system".into()
}
fn d_library_mode() -> String {
    "scroll".into()
}
fn d_batch_interval() -> i64 {
    WRITEBACK_BATCH_INTERVAL_DEFAULT_SEC
}
fn d_cache_limit() -> i64 {
    MEDIA_CACHE_LIMIT_DEFAULT_MB
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            startup_page: d_startup(),
            zoom: 1.0,
            remember_window: true,
            sidebar_collapsed: false,
            motion: d_motion(),
            library_mode: d_library_mode(),
            library_sort: BTreeMap::new(),
            hide_unavailable_works: false,
            hide_unavailable_include_covers: true,
            deepseek_api_key: String::new(),
            silicon_flow_api_key: String::new(),
            sense_voice_model_path: String::new(),
            folio_path: String::new(),
            ai_video_inspection: true,
            sync_favorites_to_cloud: false,
            auto_continue_writeback: false,
            writeback_batch_interval_sec: WRITEBACK_BATCH_INTERVAL_DEFAULT_SEC,
            cover_cache_path: String::new(),
            backup_path: String::new(),
            download_path: String::new(),
            media_cache_enabled: false,
            media_cache_path: String::new(),
            media_cache_limit_mb: MEDIA_CACHE_LIMIT_DEFAULT_MB,
        }
    }
}

impl AppPreferences {
    /// Mirrors `appPreferencesSchema.parse`: defaults for missing keys, trims
    /// path fields, validates enums/ranges, strips unknown keys. Field-level
    /// errors collapse to a generic error by the caller (like zod -> SETTINGS_ERROR).
    pub fn parse(value: &Value) -> Result<Self, AppError> {
        let obj = value.as_object().ok_or_else(AppError::invalid_input)?;
        let mut merged = Map::new();
        let defaults = serde_json::to_value(AppPreferences::default())
            .map_err(|_| AppError::invalid_input())?;
        let raw_library_sort = obj.get("librarySort").cloned();
        if let Value::Object(d) = defaults {
            merged.extend(d);
        }
        // Apply only known keys so unknown keys are stripped (zod default strip).
        let known = [
            "startupPage",
            "zoom",
            "rememberWindow",
            "sidebarCollapsed",
            "motion",
            "libraryMode",
            "librarySort",
            "hideUnavailableWorks",
            "hideUnavailableIncludeCovers",
            "deepseekApiKey",
            "siliconFlowApiKey",
            "senseVoiceModelPath",
            "folioPath",
            "aiVideoInspection",
            "syncFavoritesToCloud",
            "autoContinueWriteback",
            "writebackBatchIntervalSec",
            "coverCachePath",
            "backupPath",
            "downloadPath",
            "mediaCacheEnabled",
            "mediaCachePath",
            "mediaCacheLimitMb",
        ];
        // Explicit `undefined` never appears in JSON; null must fail type checks.
        for key in known {
            if let Some(v) = obj.get(key) {
                merged.insert(key.to_string(), v.clone());
            }
        }
        let mut prefs: AppPreferences =
            serde_json::from_value(Value::Object(merged)).map_err(|_| AppError::invalid_input())?;
        if !["library", "dashboard", "favorites", "tasks"].contains(&prefs.startup_page.as_str()) {
            return Err(AppError::invalid_input());
        }
        if ![0.9_f64, 1.0, 1.1, 1.25, 1.5]
            .iter()
            .any(|z| (z - prefs.zoom).abs() < 1e-9)
        {
            return Err(AppError::invalid_input());
        }
        if !["system", "reduce"].contains(&prefs.motion.as_str()) {
            return Err(AppError::invalid_input());
        }
        if !["paged", "scroll"].contains(&prefs.library_mode.as_str()) {
            return Err(AppError::invalid_input());
        }
        if utf16_len(&prefs.deepseek_api_key) > 300 || utf16_len(&prefs.silicon_flow_api_key) > 300
        {
            return Err(AppError::invalid_input());
        }
        for field in [
            &mut prefs.sense_voice_model_path,
            &mut prefs.folio_path,
            &mut prefs.cover_cache_path,
            &mut prefs.backup_path,
            &mut prefs.download_path,
            &mut prefs.media_cache_path,
        ] {
            *field = field.trim().to_string();
            if utf16_len(field) > 500 {
                return Err(AppError::invalid_input());
            }
        }
        if !(10..=600).contains(&prefs.writeback_batch_interval_sec) {
            return Err(AppError::invalid_input());
        }
        if !(1024..=51200).contains(&prefs.media_cache_limit_mb) {
            return Err(AppError::invalid_input());
        }
        let mut library_sort = BTreeMap::new();
        if let Some(Value::Object(raw)) = raw_library_sort {
            if raw.len() > LIBRARY_SORT_MAX_SCOPES {
                return Err(AppError::invalid_input());
            }
            for (scope, value) in &raw {
                if scope.is_empty() || scope.chars().count() > LIBRARY_SORT_SCOPE_MAX_CHARS {
                    return Err(AppError::invalid_input());
                }
                library_sort.insert(scope.clone(), LibrarySortPreference::parse(value)?);
            }
        } else if raw_library_sort.is_some() {
            return Err(AppError::invalid_input());
        }
        prefs.library_sort = library_sort;
        Ok(prefs)
    }

    /// Merge a patch object over an existing preferences JSON object, then parse.
    pub fn patch(current: &Value, patch: &Value) -> Result<Self, AppError> {
        let mut merged = current.as_object().cloned().unwrap_or_default();
        let patch_obj = patch.as_object().ok_or_else(AppError::invalid_input)?;
        for (k, v) in patch_obj {
            // `librarySort` is a per-list map sent as partial updates: merge by
            // scope so writing one list never drops another list's preference.
            if k == "librarySort" {
                if let (Some(Value::Object(existing)), Value::Object(incoming)) =
                    (merged.get(k).cloned(), v)
                {
                    let mut scopes = existing;
                    for (scope, preference) in incoming {
                        scopes.insert(scope.clone(), preference.clone());
                    }
                    merged.insert(k.clone(), Value::Object(scopes));
                    continue;
                }
            }
            merged.insert(k.clone(), v.clone());
        }
        Self::parse(&Value::Object(merged))
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_url_rules() {
        assert!(safe_media_url("https://p3.douyinpic.com/abc.jpg").is_some());
        assert!(safe_media_url("https://evildouyin.com/a").is_none());
        assert!(safe_media_url("http://p3.douyinpic.com/a").is_none());
        assert!(safe_media_url("https://user:pw@p3.douyinpic.com/a").is_none());
        assert!(safe_media_url("https://p3.douyinpic.com:8443/a").is_none());
        let url = "https://p3.douyinpic.com/a.jpg?sh=1&sc=2&x-expires=1000";
        assert!(media_url_expired(url, 1000 * 1000));
        assert!(!media_url_expired(url, 999 * 1000));
        assert_eq!(
            cover_image_identity("https://p3.douyinpic.com/a.jpg?x=1&sh=2&sc=3"),
            "/a.jpg?sh=2&sc=3"
        );
    }

    #[test]
    fn kept_cover_url_rules() {
        let long = "https://p3.douyinpic.com/a.jpg?sh=1&sc=2";
        assert_eq!(
            kept_cover_url(Some(long), Some("https://p3.douyinpic.com/b.jpg"), 0).as_deref(),
            Some(long)
        );
        let signed = "https://p3.douyinpic.com/a.jpg?sh=1&sc=2&x-expires=100";
        let signed2 = "https://p3.douyinpic.com/a.jpg?sh=1&sc=2&x-expires=200";
        assert_eq!(
            kept_cover_url(Some(signed), Some(signed2), 50_000).as_deref(),
            Some(signed)
        );
        assert_eq!(
            kept_cover_url(Some(signed), Some(signed2), 200_000).as_deref(),
            Some(signed2)
        );
        assert_eq!(kept_cover_url(None, None, 0), None);
    }

    #[test]
    fn preferences_defaults_and_validation() {
        let p = AppPreferences::parse(&json!({})).unwrap();
        assert_eq!(p.startup_page, "library");
        assert_eq!(p.media_cache_limit_mb, 5120);
        let p = AppPreferences::parse(&json!({"coverCachePath":"  /tmp/c "})).unwrap();
        assert_eq!(p.cover_cache_path, "/tmp/c");
        assert!(AppPreferences::parse(&json!({"zoom": 2})).is_err());
        assert!(AppPreferences::parse(&json!({"writebackBatchIntervalSec": 5})).is_err());
        let p = AppPreferences::patch(
            &json!({"zoom": 1.25}),
            &json!({"syncFavoritesToCloud": true}),
        )
        .unwrap();
        assert_eq!(p.zoom, 1.25);
        assert!(p.sync_favorites_to_cloud);

        let p = AppPreferences::parse(&json!({
            "librarySort": { "drawer:local-a": { "sort": "collected", "directions": { "collected": "asc" } } }
        }))
        .unwrap();
        assert_eq!(p.library_sort["drawer:local-a"].sort, "collected");
        assert_eq!(p.library_sort["drawer:local-a"].directions.collected, "asc");
        assert_eq!(p.library_sort["drawer:local-a"].directions.digg, "desc");
        assert!(
            AppPreferences::parse(&json!({ "librarySort": { "x": { "sort": "bogus" } } })).is_err()
        );
        assert!(AppPreferences::parse(&json!({
            "librarySort": { "x": { "directions": { "liked": "sideways" } } }
        }))
        .is_err());
        assert!(AppPreferences::parse(&json!({ "librarySort": "nope" })).is_err());

        // Partial librarySort patches merge by scope instead of replacing the map.
        let merged = AppPreferences::patch(
            &json!({
                "librarySort": {
                    "drawer:local-a": { "sort": "digg", "directions": { "digg": "asc" } },
                    "likes": { "sort": "published" }
                }
            }),
            &json!({ "librarySort": { "likes": { "sort": "duration" } } }),
        )
        .unwrap();
        assert_eq!(merged.library_sort["drawer:local-a"].sort, "digg");
        assert_eq!(merged.library_sort["drawer:local-a"].directions.digg, "asc");
        assert_eq!(merged.library_sort["likes"].sort, "duration");
        // A non-object patch is still rejected rather than silently ignored.
        assert!(AppPreferences::patch(
            &json!({ "librarySort": { "likes": { "sort": "published" } } }),
            &json!({ "librarySort": "nope" }),
        )
        .is_err());
    }

    #[test]
    fn utf16_len_counts_js_code_units() {
        assert_eq!(utf16_len(""), 0);
        assert_eq!(utf16_len("abc"), 3);
        assert_eq!(utf16_len("中文"), 2);
        assert_eq!(utf16_len("😀"), 2);
        assert_eq!(utf16_len("a😀中"), 4);
    }

    #[test]
    fn slice_utf16_matches_js_prefix_at_boundaries() {
        assert_eq!(slice_utf16("a😀b", 0), "");
        assert_eq!(slice_utf16("a😀b", 1), "a");
        // Would split the surrogate pair: the whole astral char is dropped.
        assert_eq!(slice_utf16("a😀b", 2), "a");
        assert_eq!(slice_utf16("a😀b", 3), "a😀");
        assert_eq!(slice_utf16("a😀b", 4), "a😀b");
        assert_eq!(slice_utf16("a😀b", 99), "a😀b");
        assert_eq!(slice_utf16("", 100), "");

        // ASCII / CJK are one UTF-16 unit each.
        let ascii = "x".repeat(101);
        assert_eq!(slice_utf16(&ascii, 100), "x".repeat(100));
        let cjk = "中".repeat(101);
        assert_eq!(slice_utf16(&cjk, 100), "中".repeat(100));

        // 600 boundary: 599 ASCII + emoji (2 units) does not fit in 600.
        let six_hundred = format!("{}😀tail", "a".repeat(599));
        assert_eq!(slice_utf16(&six_hundred, 600), "a".repeat(599));
        // 598 ASCII + emoji = 600 units exactly.
        let exact = format!("{}😀tail", "a".repeat(598));
        assert_eq!(slice_utf16(&exact, 600), format!("{}😀", "a".repeat(598)));

        // 240 boundary with astral chars.
        let emoji_run = "😀".repeat(121); // 242 units
        assert_eq!(slice_utf16(&emoji_run, 240), "😀".repeat(120));
        let mixed = format!("{}a", "😀".repeat(119)); // 239 units
        assert_eq!(slice_utf16(&format!("{mixed}😀"), 240), mixed);
        assert_eq!(
            slice_utf16(&format!("{mixed}😀"), 240)
                .encode_utf16()
                .count(),
            239
        );

        // Matches a char-by-char manual UTF-16 prefix for every limit.
        let sample = "ab😀中🎉cd";
        for limit in 0..=utf16_len(sample) + 2 {
            let mut units = 0usize;
            let mut expected = String::new();
            for c in sample.chars() {
                if units + c.len_utf16() > limit {
                    break;
                }
                units += c.len_utf16();
                expected.push(c);
            }
            let got = slice_utf16(sample, limit);
            assert_eq!(got, expected, "limit {limit}");
            assert!(utf16_len(&got) <= limit);
        }
    }

    #[test]
    fn preferences_limits_use_utf16_length() {
        // 150 emoji = 300 UTF-16 units: accepted; 151 emoji = 302: rejected.
        let ok = "😀".repeat(150);
        let too_long = "😀".repeat(151);
        assert!(AppPreferences::parse(&json!({ "deepseekApiKey": ok })).is_ok());
        assert!(AppPreferences::parse(&json!({ "deepseekApiKey": too_long })).is_err());
        assert!(AppPreferences::parse(&json!({ "siliconFlowApiKey": ok })).is_ok());
        assert!(AppPreferences::parse(&json!({ "siliconFlowApiKey": too_long })).is_err());
        // Path after trim: 250 emoji = 500 units accepted, 251 rejected.
        let path_ok = format!("  {}  ", "😀".repeat(250));
        let path_too_long = "😀".repeat(251);
        let parsed = AppPreferences::parse(&json!({ "downloadPath": path_ok })).unwrap();
        assert_eq!(parsed.download_path, "😀".repeat(250));
        assert!(AppPreferences::parse(&json!({ "downloadPath": path_too_long })).is_err());
        assert!(AppPreferences::parse(&json!({ "folioPath": path_too_long })).is_err());
    }

    #[test]
    fn error_payload_omits_retry_at_when_none() {
        let v = AppError::new("BUSY", "busy").payload();
        assert!(v.get("retryAt").is_none());
        assert_eq!(v["code"], "BUSY");
    }

    #[test]
    fn resource_origin_forms() {
        assert_eq!(
            ResourceOrigin::Scheme.local_cover("w1"),
            "mylike://local/cover/w1"
        );
        assert_eq!(
            ResourceOrigin::HttpLocalhost.local_cover("w1"),
            "http://mylike.localhost/local/cover/w1"
        );
        assert_eq!(
            ResourceOrigin::Scheme.media("w1", "a.mp4"),
            "mylike://media/w1/a.mp4"
        );
    }
}
