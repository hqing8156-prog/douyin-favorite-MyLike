//! zod-equivalent command input validation (`src/shared/contracts.ts`).
//!
//! `Application.execute` receives `parsed.data`, not the raw input, so this
//! module returns the **normalized** object: defaults applied, `.trim()`
//! applied, unknown keys stripped. Any failure collapses to one
//! `INVALID_INPUT` with no field-level detail, exactly like
//! `commands[command].safeParse(input)` in `index.ts`.
//!
//! Semantics verified against zod 4.6.7 on this machine:
//! * `z.object({})` rejects every non-object (including `null` and arrays) and
//!   strips unknown keys;
//! * `.max(n)` / `.min(n)` count **code points** (emoji-safe), not UTF-16 units;
//! * `.trim()` runs before the length checks that follow it in the chain;
//! * `.int()` requires a finite integer inside the safe-integer range;
//! * `z.number()` never coerces strings and rejects `NaN` / `±Infinity`;
//! * `.optional()` rejects an explicit `null`; `.nullable()` accepts it;
//! * `.default(x)` only applies to an **absent** key;
//! * `z.string().uuid()` accepts RFC 9562 versions 1–8 with variant `89abAB`
//!   plus the nil and max UUIDs.

use mylike_core::{safe_media_url, AppError};
use serde_json::{json, Map, Value};

use crate::commands::COMMANDS;

const MAX_BATCH_SIZE: usize = 1000;
const DANMAKU_WINDOW_MS: i64 = 32_000;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn invalid() -> AppError {
    AppError::invalid_input()
}

// ---------------------------------------------------------------------------
// Primitive predicates
// ---------------------------------------------------------------------------

fn is_hex(byte: u8) -> bool {
    byte.is_ascii_hexdigit()
}

/// `z.string().uuid()` (zod 4 `regexes.uuid()`).
pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            _ => {
                if !is_hex(*byte) {
                    return false;
                }
            }
        }
    }
    if value == "00000000-0000-0000-0000-000000000000"
        || value == "ffffffff-ffff-ffff-ffff-ffffffffffff"
    {
        return true;
    }
    let version = bytes[14];
    let variant = bytes[19];
    (b'1'..=b'8').contains(&version) && matches!(variant, b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

/// `workIdSchema`: `^(?:\d{1,30}|local-[0-9a-fA-F-]{36})$`.
pub fn is_work_id(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix("local-") {
        return rest.len() == 36 && rest.bytes().all(|b| is_hex(b) || b == b'-');
    }
    !value.is_empty() && value.len() <= 30 && value.bytes().all(|b| b.is_ascii_digit())
}

/// `folderIdSchema`: `^[A-Za-z0-9_-]{1,100}$`.
pub fn is_folder_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 100
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `authorId`: `^[A-Za-z0-9_-]{8,200}$`.
fn is_author_id(value: &str) -> bool {
    (8..=200).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `openExternalUrl.url`: `max(4096)` + `^https?:\/\/[^\s]+$` (scheme case-insensitive).
pub(crate) fn is_external_url(value: &str) -> bool {
    if value.chars().count() > 4096 {
        return false;
    }
    let lower = value.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"));
    match rest {
        Some(rest) => !rest.is_empty() && !value.chars().any(is_js_whitespace),
        None => false,
    }
}

/// `authorUrl`: `max(2048)` + `^https:\/\/[^\s]+$`.
fn is_author_url(value: &str) -> bool {
    if value.chars().count() > 2048 {
        return false;
    }
    let Some(rest) = value.strip_prefix("https://") else {
        return false;
    };
    !rest.is_empty() && !rest.chars().any(is_js_whitespace)
}

/// ECMAScript WhiteSpace + LineTerminator (the same set used by `\s`/trim).
/// Rust's `is_whitespace` is not identical (notably it also accepts U+0085).
fn is_js_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000d}'
            | ' '
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

fn code_points(value: &str) -> usize {
    value.chars().count()
}

/// `z.number()` — JSON number, finite.
fn number_of(value: &Value) -> Result<f64, AppError> {
    value
        .as_f64()
        .filter(|number| number.is_finite())
        .ok_or_else(invalid)
}

/// `z.number().int()` — finite integer inside the safe-integer range.
fn integer_of(value: &Value) -> Result<i64, AppError> {
    let number = number_of(value)?;
    if number.fract() != 0.0 || number.abs() > MAX_SAFE_INTEGER {
        return Err(invalid());
    }
    Ok(number as i64)
}

// ---------------------------------------------------------------------------
// Reader: validates and rebuilds the parsed object
// ---------------------------------------------------------------------------

struct Reader<'a> {
    src: &'a Map<String, Value>,
    out: Map<String, Value>,
}

impl<'a> Reader<'a> {
    fn new(input: &'a Value) -> Result<Self, AppError> {
        let src = input.as_object().ok_or_else(invalid)?;
        Ok(Self {
            src,
            out: Map::new(),
        })
    }

    fn finish(self) -> Value {
        Value::Object(self.out)
    }

    fn put(&mut self, key: &str, value: Value) {
        self.out.insert(key.to_string(), value);
    }

    fn absent(&self, key: &str) -> bool {
        !self.src.contains_key(key)
    }

    // ---- strings ---------------------------------------------------------

    fn string(&mut self, key: &str) -> Result<String, AppError> {
        let value = self
            .src
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let value = value.to_string();
        self.put(key, json!(value));
        Ok(value)
    }

    /// `z.string().min(min).max(max)` — no trim.
    fn sized(&mut self, key: &str, min: usize, max: usize) -> Result<String, AppError> {
        let value = self
            .src
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let length = code_points(value);
        if length < min || length > max {
            return Err(invalid());
        }
        let value = value.to_string();
        self.put(key, json!(value));
        Ok(value)
    }

    /// `z.string().trim().min(min).max(max)` — trim first, then bounds.
    fn trimmed(&mut self, key: &str, min: usize, max: usize) -> Result<String, AppError> {
        let raw = self
            .src
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let value = js_trim(raw);
        let length = code_points(value);
        if length < min || length > max {
            return Err(invalid());
        }
        let value = value.to_string();
        self.put(key, json!(value));
        Ok(value)
    }

    /// `.optional()` — absent leaves the key out; an explicit `null` fails.
    fn opt_sized(&mut self, key: &str, min: usize, max: usize) -> Result<Option<String>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.sized(key, min, max).map(Some)
    }

    fn opt_trimmed(
        &mut self,
        key: &str,
        min: usize,
        max: usize,
    ) -> Result<Option<String>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.trimmed(key, min, max).map(Some)
    }

    /// `.nullable().optional()` — absent omits, `null` is kept as `null`.
    fn nullable_opt_trimmed(
        &mut self,
        key: &str,
        min: usize,
        max: usize,
    ) -> Result<Option<Option<String>>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        if self.src.get(key) == Some(&Value::Null) {
            self.put(key, Value::Null);
            return Ok(Some(None));
        }
        self.trimmed(key, min, max).map(|value| Some(Some(value)))
    }

    // ---- identifiers -----------------------------------------------------

    fn uuid(&mut self, key: &str) -> Result<String, AppError> {
        let value = self.string(key)?;
        if !is_uuid(&value) {
            return Err(invalid());
        }
        Ok(value)
    }

    #[allow(dead_code)]
    fn opt_uuid(&mut self, key: &str) -> Result<Option<String>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.uuid(key).map(Some)
    }

    fn work_id(&mut self, key: &str) -> Result<String, AppError> {
        let value = self.string(key)?;
        if !is_work_id(&value) {
            return Err(invalid());
        }
        Ok(value)
    }

    fn opt_work_id(&mut self, key: &str) -> Result<Option<String>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.work_id(key).map(Some)
    }

    fn folder_id(&mut self, key: &str) -> Result<String, AppError> {
        let value = self.string(key)?;
        if !is_folder_id(&value) {
            return Err(invalid());
        }
        Ok(value)
    }

    fn opt_folder_id(&mut self, key: &str) -> Result<Option<String>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.folder_id(key).map(Some)
    }

    fn nullable_opt_folder_id(&mut self, key: &str) -> Result<Option<Option<String>>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        if self.src.get(key) == Some(&Value::Null) {
            self.put(key, Value::Null);
            return Ok(Some(None));
        }
        self.folder_id(key).map(|value| Some(Some(value)))
    }

    // ---- scalars ---------------------------------------------------------

    fn boolean(&mut self, key: &str) -> Result<bool, AppError> {
        let value = self
            .src
            .get(key)
            .and_then(Value::as_bool)
            .ok_or_else(invalid)?;
        self.put(key, json!(value));
        Ok(value)
    }

    fn opt_boolean(&mut self, key: &str) -> Result<Option<bool>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.boolean(key).map(Some)
    }

    fn boolean_default(&mut self, key: &str, default: bool) -> Result<bool, AppError> {
        if self.absent(key) {
            self.put(key, json!(default));
            return Ok(default);
        }
        self.boolean(key)
    }

    fn integer(&mut self, key: &str, min: i64, max: i64) -> Result<i64, AppError> {
        let value = integer_of(self.src.get(key).ok_or_else(invalid)?)?;
        if value < min || value > max {
            return Err(invalid());
        }
        self.put(key, json!(value));
        Ok(value)
    }

    fn integer_default(
        &mut self,
        key: &str,
        min: i64,
        max: i64,
        default: i64,
    ) -> Result<i64, AppError> {
        if self.absent(key) {
            self.put(key, json!(default));
            return Ok(default);
        }
        self.integer(key, min, max)
    }

    fn opt_integer(&mut self, key: &str, min: i64, max: i64) -> Result<Option<i64>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.integer(key, min, max).map(Some)
    }

    fn nullable_opt_integer(
        &mut self,
        key: &str,
        min: i64,
        max: i64,
    ) -> Result<Option<Option<i64>>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        if self.src.get(key) == Some(&Value::Null) {
            self.put(key, Value::Null);
            return Ok(Some(None));
        }
        self.integer(key, min, max).map(|value| Some(Some(value)))
    }

    fn nullable_integer_default(
        &mut self,
        key: &str,
        min: i64,
        max: i64,
    ) -> Result<Option<i64>, AppError> {
        if self.absent(key) {
            self.put(key, Value::Null);
            return Ok(None);
        }
        if self.src.get(key) == Some(&Value::Null) {
            self.put(key, Value::Null);
            return Ok(None);
        }
        self.integer(key, min, max).map(Some)
    }

    /// `z.number().finite().min(min).max(max)`.
    fn number(&mut self, key: &str, min: f64, max: f64) -> Result<f64, AppError> {
        let value = number_of(self.src.get(key).ok_or_else(invalid)?)?;
        if value < min || value > max {
            return Err(invalid());
        }
        self.put(key, json!(value));
        Ok(value)
    }

    fn enumeration(&mut self, key: &str, allowed: &[&str]) -> Result<String, AppError> {
        let value = self
            .src
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        if !allowed.contains(&value) {
            return Err(invalid());
        }
        let value = value.to_string();
        self.put(key, json!(value));
        Ok(value)
    }

    fn opt_enumeration(&mut self, key: &str, allowed: &[&str]) -> Result<Option<String>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.enumeration(key, allowed).map(Some)
    }

    // ---- arrays ----------------------------------------------------------

    fn array(&mut self, key: &str, min: usize, max: usize) -> Result<Vec<Value>, AppError> {
        let items = self
            .src
            .get(key)
            .and_then(Value::as_array)
            .ok_or_else(invalid)?
            .clone();
        if items.len() < min || items.len() > max {
            return Err(invalid());
        }
        Ok(items)
    }

    #[allow(dead_code)]
    fn array_default(&mut self, key: &str, min: usize, max: usize) -> Result<Vec<Value>, AppError> {
        if self.absent(key) {
            self.put(key, json!([]));
            return Ok(Vec::new());
        }
        self.array(key, min, max)
    }

    fn put_array(&mut self, key: &str, items: Vec<Value>) {
        self.put(key, Value::Array(items));
    }

    fn work_ids(&mut self, key: &str, min: usize, max: usize) -> Result<Vec<String>, AppError> {
        let items = self.array(key, min, max)?;
        let mut out = Vec::with_capacity(items.len());
        for item in &items {
            let id = item.as_str().ok_or_else(invalid)?;
            if !is_work_id(id) {
                return Err(invalid());
            }
            out.push(id.to_string());
        }
        self.put_array(key, items);
        Ok(out)
    }

    #[allow(dead_code)]
    fn opt_work_ids(
        &mut self,
        key: &str,
        min: usize,
        max: usize,
    ) -> Result<Option<Vec<String>>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.work_ids(key, min, max).map(Some)
    }

    fn folder_ids(
        &mut self,
        key: &str,
        min: usize,
        max: usize,
        unique: bool,
    ) -> Result<Vec<String>, AppError> {
        let items = self.array(key, min, max)?;
        let mut out = Vec::with_capacity(items.len());
        for item in &items {
            let id = item.as_str().ok_or_else(invalid)?;
            if !is_folder_id(id) {
                return Err(invalid());
            }
            if unique && out.iter().any(|existing| existing == id) {
                return Err(invalid());
            }
            out.push(id.to_string());
        }
        self.put_array(key, items);
        Ok(out)
    }

    fn folder_ids_default(
        &mut self,
        key: &str,
        min: usize,
        max: usize,
        unique: bool,
    ) -> Result<Vec<String>, AppError> {
        if self.absent(key) {
            self.put(key, json!([]));
            return Ok(Vec::new());
        }
        self.folder_ids(key, min, max, unique)
    }

    fn opt_folder_ids(&mut self, key: &str, max: usize) -> Result<Option<Vec<String>>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.folder_ids(key, 0, max, false).map(Some)
    }

    /// `z.array(z.string().min(min).max(max))`.
    fn strings(
        &mut self,
        key: &str,
        array_min: usize,
        array_max: usize,
        min: usize,
        max: usize,
    ) -> Result<Vec<String>, AppError> {
        let items = self.array(key, array_min, array_max)?;
        let mut out = Vec::with_capacity(items.len());
        for item in &items {
            let value = item.as_str().ok_or_else(invalid)?;
            let length = code_points(value);
            if length < min || length > max {
                return Err(invalid());
            }
            out.push(value.to_string());
        }
        self.put_array(key, items);
        Ok(out)
    }

    /// `z.array(z.string().trim().min(min).max(max))` — the trimmed values are
    /// what the handler receives.
    fn trimmed_strings(
        &mut self,
        key: &str,
        array_min: usize,
        array_max: usize,
        min: usize,
        max: usize,
    ) -> Result<Vec<String>, AppError> {
        let items = self.array(key, array_min, array_max)?;
        let mut out = Vec::with_capacity(items.len());
        let mut normalized = Vec::with_capacity(items.len());
        for item in &items {
            let raw = item.as_str().ok_or_else(invalid)?;
            let value = js_trim(raw);
            let length = code_points(value);
            if length < min || length > max {
                return Err(invalid());
            }
            out.push(value.to_string());
            normalized.push(json!(value));
        }
        self.put_array(key, normalized);
        Ok(out)
    }

    /// A nested object that is rebuilt by `build`.
    fn nested(
        &mut self,
        key: &str,
        build: impl FnOnce(&Map<String, Value>) -> Result<Map<String, Value>, AppError>,
    ) -> Result<Map<String, Value>, AppError> {
        let src = self
            .src
            .get(key)
            .and_then(Value::as_object)
            .ok_or_else(invalid)?;
        let built = build(src)?;
        self.put(key, Value::Object(built.clone()));
        Ok(built)
    }

    fn opt_nested(
        &mut self,
        key: &str,
        build: impl FnOnce(&Map<String, Value>) -> Result<Map<String, Value>, AppError>,
    ) -> Result<Option<Map<String, Value>>, AppError> {
        if self.absent(key) {
            return Ok(None);
        }
        self.nested(key, build).map(Some)
    }
}

// ---------------------------------------------------------------------------
// Shared sub-schemas
// ---------------------------------------------------------------------------

fn playback_scope(reader: &mut Reader<'_>) -> Result<(String, String, i64), AppError> {
    let account_id = reader.uuid("accountId")?;
    let queue_id = reader.uuid("queueId")?;
    let revision = reader.integer("revision", 0, i64::MAX)?;
    Ok((account_id, queue_id, revision))
}

fn playback_position(reader: &mut Reader<'_>) -> Result<(), AppError> {
    reader.nested("position", |src| {
        let mut inner = Reader::from_map(src);
        inner.number("seconds", 0.0, 86_400.0)?;
        inner.integer("slide", 0, 1000)?;
        inner.number("musicSeconds", 0.0, 86_400.0)?;
        Ok(inner.out)
    })?;
    Ok(())
}

/// `filterSchema` without `accountId` (queue source / nested filters).
fn filter_fields(reader: &mut Reader<'_>, with_account: bool) -> Result<(), AppError> {
    if with_account {
        reader.uuid("accountId")?;
    }
    if reader.absent("search") {
        reader.put("search", json!(""));
    } else {
        reader.sized("search", 0, 50_000)?;
    }
    if reader.absent("mediaType") {
        reader.put("mediaType", json!("all"));
    } else {
        reader.enumeration("mediaType", &["all", "video", "gallery", "text"])?;
    }
    reader.nullable_opt_integer("durationGreaterThanMs", 0, 86_400_000)?;
    reader.nullable_integer_default("year", 2000, 2200)?;
    reader.nullable_integer_default("month", 1, 12)?;
    if reader.absent("sort") {
        reader.put("sort", json!("published"));
    } else {
        reader.enumeration(
            "sort",
            &[
                "published",
                "collected",
                "liked",
                "digg",
                "duration",
                "name",
            ],
        )?;
    }
    if reader.absent("direction") {
        reader.put("direction", json!("desc"));
    } else {
        reader.enumeration("direction", &["desc", "asc"])?;
    }
    reader.opt_enumeration("source", &["likes", "favorites", "all"])?;
    reader.nullable_opt_folder_id("folderId")?;
    reader.opt_folder_ids("folderIds", 500)?;
    reader.opt_folder_ids("excludeFolderIds", 500)?;
    reader.opt_folder_ids("intersectFolderIds", 500)?;
    reader.opt_boolean("searchIncludesExcludedFolders")?;
    Ok(())
}

fn filter_object(src: &Map<String, Value>) -> Result<Map<String, Value>, AppError> {
    let mut reader = Reader::from_map(src);
    filter_fields(&mut reader, false)?;
    Ok(reader.out)
}

fn queue_source(reader: &mut Reader<'_>) -> Result<(), AppError> {
    reader.nested("source", |src| {
        let kind = src
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let mut out = Map::new();
        match kind {
            "filter" => {
                out.insert("type".into(), json!("filter"));
                let filter = src
                    .get("filter")
                    .and_then(Value::as_object)
                    .ok_or_else(invalid)?;
                out.insert("filter".into(), Value::Object(filter_object(filter)?));
            }
            "ids" => {
                let mut inner = Reader::from_map(src);
                inner.put("type", json!("ids"));
                inner.opt_enumeration("source", &["likes", "favorites"])?;
                inner.work_ids("ids", 1, 100_000)?;
                if inner.absent("sort") {
                    inner.put("sort", json!("published"));
                } else {
                    inner.enumeration(
                        "sort",
                        &[
                            "published",
                            "collected",
                            "liked",
                            "digg",
                            "duration",
                            "name",
                        ],
                    )?;
                }
                if inner.absent("direction") {
                    inner.put("direction", json!("desc"));
                } else {
                    inner.enumeration("direction", &["desc", "asc"])?;
                }
                out = inner.out;
            }
            _ => return Err(invalid()),
        }
        Ok(out)
    })?;
    Ok(())
}

fn media_url(reader: &mut Reader<'_>, key: &str) -> Result<String, AppError> {
    let value = reader.sized(key, 0, 16_384)?;
    if safe_media_url(&value).is_none() {
        return Err(invalid());
    }
    Ok(value)
}

impl<'a> Reader<'a> {
    fn from_map(src: &'a Map<String, Value>) -> Self {
        Self {
            src,
            out: Map::new(),
        }
    }
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

const ZOOM_LEVELS: [f64; 5] = [0.9, 1.0, 1.1, 1.25, 1.5];

/// `appPreferencesPatchSchema` — every field optional, no defaults, unknown
/// keys stripped. Range/enum failures are `INVALID_INPUT` at the command
/// boundary, not `SETTINGS_ERROR` deeper in storage.
pub fn validate_preferences_patch(patch: &Value) -> Result<Value, AppError> {
    let src = patch.as_object().ok_or_else(invalid)?;
    let mut reader = Reader::from_map(src);
    reader.opt_enumeration(
        "startupPage",
        &["library", "dashboard", "favorites", "tasks"],
    )?;
    if !reader.absent("zoom") {
        let zoom = number_of(src.get("zoom").ok_or_else(invalid)?)?;
        if !ZOOM_LEVELS.iter().any(|level| (level - zoom).abs() < 1e-9) {
            return Err(invalid());
        }
        reader.put("zoom", json!(zoom));
    }
    for key in [
        "rememberWindow",
        "sidebarCollapsed",
        "hideUnavailableWorks",
        "hideUnavailableIncludeCovers",
        "aiVideoInspection",
        "syncFavoritesToCloud",
        "autoContinueWriteback",
        "mediaCacheEnabled",
    ] {
        reader.opt_boolean(key)?;
    }
    reader.opt_enumeration("motion", &["system", "reduce"])?;
    reader.opt_enumeration("libraryMode", &["paged", "scroll"])?;
    reader.opt_sized("deepseekApiKey", 0, 300)?;
    reader.opt_sized("siliconFlowApiKey", 0, 300)?;
    for key in [
        "senseVoiceModelPath",
        "folioPath",
        "coverCachePath",
        "backupPath",
        "downloadPath",
        "mediaCachePath",
    ] {
        reader.opt_trimmed(key, 0, 500)?;
    }
    reader.opt_integer("writebackBatchIntervalSec", 10, 600)?;
    reader.opt_integer("mediaCacheLimitMb", 1024, 51_200)?;
    if let Some(raw) = src.get("librarySort") {
        let entries = raw.as_object().ok_or_else(invalid)?;
        if entries.len() > mylike_core::LIBRARY_SORT_MAX_SCOPES {
            return Err(invalid());
        }
        let mut out = Map::new();
        for (scope, value) in entries {
            if scope.is_empty() || scope.chars().count() > mylike_core::LIBRARY_SORT_SCOPE_MAX_CHARS
            {
                return Err(invalid());
            }
            let preference = mylike_core::LibrarySortPreference::parse(value)?;
            out.insert(scope.clone(), preference.to_value());
        }
        reader.put("librarySort", Value::Object(out));
    }
    Ok(reader.finish())
}

/// `playbackPreferencesSchema` — delegated to `mylike-core` so the command
/// layer and storage agree on defaults, enums and shortcut uniqueness.
pub fn validate_playback_preferences(preferences: &Value) -> Result<Value, AppError> {
    mylike_core::playback::parse_playback_preferences(preferences).ok_or_else(invalid)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/// Validates `input` for `command` and returns the normalized object that
/// `Application.execute` would receive.
pub fn validate(command: &str, input: &Value) -> Result<Value, AppError> {
    if !COMMANDS.contains(&command) {
        return Err(invalid());
    }
    let mut reader = Reader::new(input)?;
    match command {
        // ---- empty objects ------------------------------------------------
        "snapshot"
        | "releaseEngine"
        | "favoriteSyncStop"
        | "stopRequest"
        | "checkDatabase"
        | "copyDiagnostics"
        | "openReleases"
        | "checkUpdate"
        | "downloadUpdate"
        | "backup"
        | "openDownloadFolder"
        | "pickCoverCacheDirectory"
        | "pickMediaCacheDirectory"
        | "pickBackupDirectory"
        | "clearCoverCache"
        | "clearMediaCache"
        | "pickDownloadDirectory"
        | "pickSenseVoiceModelDirectory"
        | "senseVoiceModelStatus"
        | "downloadSenseVoiceModel"
        | "pickFolioDirectory"
        | "folioResourcesStatus"
        | "downloadFolioResources"
        | "openProject"
        | "diagnostics" => {}

        // ---- account / connection ----------------------------------------
        "checkHealth"
        | "switchAccount"
        | "logoutAccount"
        | "removeAccount"
        | "login"
        | "probe"
        | "runtimeEvents"
        | "favoriteFolders"
        | "favoriteFoldersRefresh"
        | "favoriteFoldersReconcile"
        | "favoriteDrawers"
        | "favoriteWritebackPending"
        | "favoriteDrawerImportDismiss"
        | "favoriteDrawerImportCancel"
        | "unlikeHistory"
        | "fetchMissingCovers"
        | "stopMissingCovers"
        | "syncVideoDurations"
        | "stopVideoDurationSync"
        | "syncMissingAuthorIds"
        | "stopMissingAuthorIds"
        | "refreshUnavailable"
        | "stopUnavailableRefresh"
        | "startTailCheck"
        | "stopTailCheck"
        | "clearCache"
        | "favoritesProbe" => {
            reader.uuid("accountId")?;
        }
        "createAccount" => {
            reader.trimmed("name", 1, 40)?;
        }
        "renameAccount" => {
            reader.uuid("accountId")?;
            reader.trimmed("name", 1, 40)?;
        }
        "collectionAction" => {
            reader.uuid("accountId")?;
            reader.enumeration("source", &["likes", "favorites"])?;
            reader.enumeration("action", &["top", "down", "stop", "folders", "rescan"])?;
            reader.opt_folder_id("folderId")?;
        }
        "collectPage" => {
            reader.uuid("accountId")?;
            reader.boolean("continue")?;
        }
        "collectionStart" => {
            reader.uuid("accountId")?;
            reader.enumeration("mode", &["update", "incremental", "recheck", "like-order"])?;
        }
        "collectionControl" => {
            reader.uuid("accountId")?;
            reader.uuid("taskId")?;
            reader.enumeration("action", &["pause", "resume", "stop"])?;
        }
        "favoritesStart" => {
            reader.uuid("accountId")?;
            reader.opt_enumeration("mode", &["sync", "update"])?;
            reader.opt_enumeration("stage", &["all", "folders", "folder"])?;
            reader.opt_folder_id("folderId")?;
        }
        "favoritesControl" => {
            reader.uuid("accountId")?;
            reader.uuid("taskId")?;
            reader.enumeration("action", &["pause", "resume", "stop"])?;
            reader.opt_enumeration("mode", &["sync", "update"])?;
        }

        // ---- favorites read / write --------------------------------------
        "favoriteFolderMemberships" => {
            reader.uuid("accountId")?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
        }
        "favoriteFolderWorkIds" => {
            reader.uuid("accountId")?;
            reader.sized("folderId", 1, 100)?;
        }
        "favoriteSyncToCloud" | "favoriteSyncAutoStart" => {
            reader.uuid("accountId")?;
            let folder_ids = reader.strings_default("folderIds", 1000, 1, 100)?;
            let include_default = reader.boolean_default("includeDefault", false)?;
            if !include_default && folder_ids.is_empty() {
                return Err(invalid());
            }
        }
        "favoriteFolderDiff" => {
            reader.uuid("accountId")?;
            reader.folder_id("folderId")?;
        }
        "favoriteFolderRemoveWorks" => {
            reader.uuid("accountId")?;
            reader.folder_id("folderId")?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
        }
        "favoriteFolderMoveWorks" => {
            reader.uuid("accountId")?;
            let from = reader.folder_id("fromFolderId")?;
            let to = reader.folder_id("toFolderId")?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
            if from == to {
                return Err(invalid());
            }
        }
        "favoriteFolderUpdateWorks" => {
            reader.uuid("accountId")?;
            let from = reader.folder_id("fromFolderId")?;
            let add = reader.folder_ids("addFolderIds", 0, 100, true)?;
            let remove = reader.folder_ids("removeFolderIds", 0, 100, true)?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
            if add.contains(&from) || remove.contains(&from) {
                return Err(invalid());
            }
            if add.iter().any(|id| remove.contains(id)) {
                return Err(invalid());
            }
        }
        "favoriteFolderAddWorks" => {
            reader.uuid("accountId")?;
            reader.folder_ids("addFolderIds", 1, 100, true)?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
        }
        "favoriteFolderCreateLocal" => {
            reader.uuid("accountId")?;
            reader.trimmed("title", 1, 30)?;
            reader.boolean("private")?;
        }
        "favoriteFolderEditLocal" => {
            reader.uuid("accountId")?;
            reader.sized("folderId", 1, 100)?;
            reader.trimmed("title", 1, 30)?;
        }
        "favoriteFolderDeleteLocal" => {
            reader.uuid("accountId")?;
            reader.sized("folderId", 1, 100)?;
        }
        "favoriteFolderRenameCloud" => {
            reader.uuid("accountId")?;
            reader.folder_id("folderId")?;
            reader.trimmed("title", 1, 30)?;
        }
        "favoriteFolderDeleteCloud" => {
            reader.uuid("accountId")?;
            reader.folder_id("folderId")?;
        }
        "favoriteStatus" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
        }
        "favoriteEditor" => {
            playback_scope(&mut reader)?;
            reader.work_id("workId")?;
            reader.opt_boolean("refresh")?;
        }
        "favoriteSave" => {
            reader.uuid("accountId")?;
            reader.uuid("token")?;
            reader.folder_ids("folderIds", 0, 100, true)?;
            reader.folder_ids_default("removeFolderIds", 0, 100, true)?;
        }
        "favoriteCreateFolder" => {
            reader.uuid("accountId")?;
            reader.uuid("token")?;
            reader.trimmed("name", 1, 30)?;
            reader.boolean("private")?;
        }

        // ---- drawers ------------------------------------------------------
        "favoriteDrawerCreate" => {
            reader.uuid("accountId")?;
            reader.trimmed("title", 1, 30)?;
            reader.nullable_opt_folder_id("folderId")?;
        }
        "favoriteDrawerDelete" => {
            reader.uuid("accountId")?;
            reader.folder_id("drawerId")?;
        }
        "favoriteDrawerRename" => {
            reader.uuid("accountId")?;
            reader.folder_id("drawerId")?;
            reader.trimmed("title", 1, 30)?;
        }
        "favoriteDrawerAddFolders" | "favoriteDrawerRemoveFolders" => {
            reader.uuid("accountId")?;
            reader.folder_id("drawerId")?;
            reader.folder_ids("folderIds", 1, 100, true)?;
        }
        "favoriteDrawerImport" => {
            reader.uuid("accountId")?;
            reader.trimmed("link", 1, 2000)?;
            reader.nullable_opt_trimmed("title", 1, 30)?;
        }
        "favoriteMixesList" => {
            reader.uuid("accountId")?;
            reader.trimmed("link", 1, 2000)?;
        }
        "favoriteDrawerImportBatch" => {
            reader.uuid("accountId")?;
            let items = reader.array("mixIds", 1, 200)?;
            let mut seen: Vec<&str> = Vec::with_capacity(items.len());
            for item in &items {
                let id = item.as_str().ok_or_else(invalid)?;
                if !is_work_id(id) || seen.contains(&id) {
                    return Err(invalid());
                }
                seen.push(id);
            }
            reader.put_array("mixIds", items);
            reader.opt_boolean("retry")?;
        }
        "favoriteDrawerImportLocal" => {
            reader.uuid("accountId")?;
            reader.nullable_opt_trimmed("title", 1, 30)?;
        }
        "favoriteDrawerUpdateLocal" | "favoriteDrawerUpdateCollection" => {
            reader.uuid("accountId")?;
            reader.folder_id("drawerId")?;
        }
        "favoriteLocalMediaRemoveWorks" => {
            reader.uuid("accountId")?;
            reader.folder_id("folderId")?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
        }
        "localWorkDuration" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
            reader.integer("durationMs", 0, 86_400_000)?;
        }
        "localWorkMedia" => {
            reader.work_id("workId")?;
        }

        // ---- AI (not ported, still validated) -----------------------------
        "aiClassifyFavorites" => {
            reader.uuid("accountId")?;
            reader.folder_ids("folderIds", 0, 100, true)?;
            reader.boolean("createAiFolders")?;
            reader.trimmed_strings("aiFolderNames", 0, 30, 1, 30)?;
            reader.boolean_default("onlyUnclassified", false)?;
            reader.opt_enumeration("source", &["likes", "favorites"])?;
        }
        "aiSuggestFolders" => {
            reader.uuid("accountId")?;
            reader.opt_enumeration("source", &["likes", "favorites"])?;
        }
        "aiResumeClassification" => {
            reader.uuid("accountId")?;
            reader.enumeration("source", &["likes", "favorites"])?;
            reader.boolean_default("createMissingFolders", true)?;
        }
        "aiImportClassificationLog" => {
            reader.uuid("accountId")?;
            reader.enumeration("source", &["likes", "favorites"])?;
            reader.sized("text", 1, 4_000_000)?;
            reader.boolean_default("createMissingFolders", true)?;
        }
        "aiTestConnection" => {
            reader.enumeration("provider", &["deepseek", "siliconflow"])?;
        }

        // ---- library / queue ---------------------------------------------
        "query" => {
            filter_fields(&mut reader, true)?;
            reader.integer_default("offset", 0, 1_000_000, 0)?;
            reader.integer_default("limit", 1, 120, 60)?;
        }
        "matchingIds" => {
            filter_fields(&mut reader, true)?;
        }
        "libraryOverview" => {
            reader.uuid("accountId")?;
            reader.opt_integer("year", 2000, 2200)?;
        }
        "deleteLocal" => {
            reader.uuid("accountId")?;
            reader.work_ids("workIds", 1, 100_000)?;
        }
        "unlikeStart" => {
            reader.uuid("accountId")?;
            reader.work_ids("workIds", 1, MAX_BATCH_SIZE)?;
            if reader.absent("source") {
                reader.put("source", json!("likes"));
            } else {
                reader.enumeration("source", &["likes", "favorites"])?;
            }
            reader.enumeration("mode", &["single", "batch"])?;
        }
        "unlikeControl" => {
            reader.uuid("accountId")?;
            reader.uuid("taskId")?;
            reader.enumeration("action", &["resume", "stop"])?;
        }
        "unlikeItems" => {
            reader.uuid("accountId")?;
            reader.uuid("taskId")?;
            reader.integer("offset", 0, 1000)?;
            reader.integer_default("limit", 1, 100, 50)?;
            reader.opt_boolean("issuesOnly")?;
        }
        "unlikeVerify" => {
            reader.uuid("accountId")?;
            reader.uuid("taskId")?;
            reader.work_id("workId")?;
        }
        "queueCreate" => {
            reader.uuid("accountId")?;
            queue_source(&mut reader)?;
            reader.enumeration("mode", &["sequence", "shuffle", "reverse"])?;
            reader.opt_work_id("startWorkId")?;
        }
        "queueMode" => {
            reader.uuid("accountId")?;
            reader.uuid("queueId")?;
            reader.enumeration("mode", &["sequence", "shuffle", "reverse"])?;
        }
        "queueResume" => {
            reader.uuid("accountId")?;
            reader.uuid("queueId")?;
        }
        "queueMove" => {
            reader.uuid("accountId")?;
            reader.uuid("queueId")?;
            let target = reader.src.get("target").ok_or_else(invalid)?;
            match target {
                Value::String(text) if text == "next" || text == "previous" => {
                    reader.put("target", json!(text));
                }
                other => {
                    let index = integer_of(other)?;
                    if !(0..=99_999).contains(&index) {
                        return Err(invalid());
                    }
                    reader.put("target", json!(index));
                }
            }
        }
        "queueProgress" => {
            playback_scope(&mut reader)?;
            playback_position(&mut reader)?;
            reader.integer("sequence", 1, 9_007_199_254_740_991)?;
        }
        "queueEnd" => {
            playback_scope(&mut reader)?;
            reader.boolean("advance")?;
            playback_position(&mut reader)?;
        }
        "queueReplay" | "queueDismiss" | "cancelMedia" => {
            playback_scope(&mut reader)?;
        }
        "queueItems" => {
            reader.uuid("accountId")?;
            reader.uuid("queueId")?;
            reader.integer("offset", 0, 100_000)?;
            reader.integer_default("limit", 1, 100, 50)?;
        }
        "playbackPreferences" => {
            let preferences = reader.src.get("preferences").ok_or_else(invalid)?;
            let parsed = validate_playback_preferences(preferences)?;
            reader.put("preferences", parsed);
        }
        "appPreferences" => {
            let patch = reader.src.get("preferences").ok_or_else(invalid)?;
            let parsed = validate_preferences_patch(patch)?;
            reader.put("preferences", parsed);
        }

        // ---- data / OS ---------------------------------------------------
        "copyText" => {
            reader.sized("text", 0, 1024)?;
        }
        "openExternalUrl" => {
            let value = reader.sized("url", 1, 4096)?;
            if !is_external_url(&value) {
                return Err(invalid());
            }
        }
        "openAuthorProfile" => {
            reader.uuid("accountId")?;
            let mut has_target = false;
            if !reader.absent("authorId") {
                let value = reader.string("authorId")?;
                if !is_author_id(&value) {
                    return Err(invalid());
                }
                has_target = true;
            }
            if !reader.absent("authorUrl") {
                let value = reader.string("authorUrl")?;
                if !is_author_url(&value) {
                    return Err(invalid());
                }
                has_target = true;
            }
            if !has_target {
                return Err(invalid());
            }
        }
        "dataInfo" => {
            if reader.src.get("accountId") == Some(&Value::Null) {
                reader.put("accountId", Value::Null);
            } else {
                reader.uuid("accountId")?;
            }
        }
        "openDataFolder" => {
            reader.enumeration("target", &["data", "backups", "logs"])?;
        }
        "openCacheFolder" => {
            reader.enumeration("kind", &["cover", "media"])?;
        }
        "openLogFile" => {
            reader.enumeration(
                "name",
                &[
                    "cover-refresh",
                    "duration-refresh",
                    "author-id-refresh",
                    "like-order",
                    "unavailable-refresh",
                ],
            )?;
        }
        "theme" => {
            reader.enumeration("theme", &["dark", "light"])?;
        }
        "windowPresentation" => {
            reader.boolean("player")?;
        }

        // ---- downloads ---------------------------------------------------
        "downloadVideo" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
            reader.sized("title", 0, 1000)?;
            media_url(&mut reader, "url")?;
        }
        "downloadWork" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
            reader.enumeration("mediaType", &["video", "gallery", "text"])?;
            reader.sized("title", 0, 20_000)?;
            reader.sized("author", 0, 500)?;
            reader.integer("publishedAt", 0, 4_102_444_800)?;
            if reader.absent("caption") {
                reader.put("caption", json!(""));
            } else {
                reader.sized("caption", 0, 20_000)?;
            }
            reader.opt_sized("folder", 1, 200)?;
            reader.opt_enumeration("galleryLayout", &["folder", "flat"])?;
            reader.opt_sized("taskId", 1, 100)?;
            if reader.absent("videos") {
                reader.put("videos", json!([]));
            } else {
                let items = reader.array("videos", 0, 12)?;
                for item in &items {
                    let url = item.as_str().ok_or_else(invalid)?;
                    if code_points(url) > 16_384 || safe_media_url(url).is_none() {
                        return Err(invalid());
                    }
                }
                reader.put_array("videos", items);
            }
            if reader.absent("images") {
                reader.put("images", json!([]));
            } else {
                let items = reader.array("images", 0, 200)?;
                let mut normalized = Vec::with_capacity(items.len());
                for item in &items {
                    let object = item.as_object().ok_or_else(invalid)?;
                    let mut inner = Reader::from_map(object);
                    media_url(&mut inner, "url")?;
                    if inner.absent("liveUrl") {
                        return Err(invalid());
                    }
                    if inner.src.get("liveUrl") == Some(&Value::Null) {
                        inner.put("liveUrl", Value::Null);
                    } else {
                        media_url(&mut inner, "liveUrl")?;
                    }
                    normalized.push(Value::Object(inner.out));
                }
                reader.put_array("images", normalized);
            }
        }
        "setDownloadTaskPaused" => {
            reader.sized("taskId", 1, 100)?;
            reader.boolean("paused")?;
        }
        "cancelDownloadTask" => {
            reader.sized("taskId", 1, 100)?;
        }

        // ---- media / comments / danmaku ----------------------------------
        "media" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
            reader.opt_nested("playback", |src| {
                let mut inner = Reader::from_map(src);
                inner.uuid("queueId")?;
                inner.integer("revision", 0, i64::MAX)?;
                Ok(inner.out)
            })?;
        }
        "transcribeVideo" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
            reader.sized("url", 0, 16_384)?;
        }
        "comments" => {
            playback_scope(&mut reader)?;
            reader.work_id("workId")?;
            reader.opt_work_id("commentId")?;
            if reader.absent("cursor") {
                reader.put("cursor", json!("0"));
            } else {
                reader.work_id("cursor")?;
            }
        }
        "danmaku" => {
            reader.uuid("accountId")?;
            reader.work_id("workId")?;
            reader.sized("token", 1, 4096)?;
            reader.integer("durationMs", 0, 864_000_000)?;
            let start = reader.integer("start", 0, 864_000_000)?;
            let end = reader.integer("end", 0, 864_000_000)?;
            if end <= start || end - start > DANMAKU_WINDOW_MS {
                return Err(invalid());
            }
        }

        // Every whitelisted command is handled above; this arm only exists so a
        // newly added name cannot silently skip validation.
        other => {
            debug_assert!(false, "command {other} has no validation arm");
            return Err(invalid());
        }
    }
    Ok(reader.finish())
}

impl<'a> Reader<'a> {
    /// `z.array(z.string().min(min).max(max)).max(array_max).default([])`.
    fn strings_default(
        &mut self,
        key: &str,
        array_max: usize,
        min: usize,
        max: usize,
    ) -> Result<Vec<String>, AppError> {
        if self.absent(key) {
            self.put(key, json!([]));
            return Ok(Vec::new());
        }
        self.strings(key, 0, array_max, min, max)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: &str = "00000000-0000-4000-8000-000000000000";
    const LOCAL_FOLDER: &str = "local-5a4c1e0e-1111-4222-8333-444455556666";
    const BIG_FOLDER: &str = "7234567890123456789";

    fn parse(command: &str, input: Value) -> Result<Value, AppError> {
        validate(command, &input)
    }

    fn rejects(command: &str, input: Value) {
        let error = parse(command, input).expect_err(command);
        assert_eq!(error.code, "INVALID_INPUT", "{command}");
        assert_eq!(error.message, "操作参数无效。");
    }

    #[test]
    fn rejects_non_objects_and_unknown_commands() {
        rejects("snapshot", Value::Null);
        rejects("snapshot", json!([]));
        rejects("snapshot", json!("x"));
        rejects("snapshot", Value::Number(1.into()));
        assert!(validate("notACommand", &json!({})).is_err());
    }

    #[test]
    fn strips_unknown_keys_and_applies_defaults() {
        let parsed = parse(
            "query",
            json!({ "accountId": ACCOUNT, "unknown": 1, "offset": 20 }),
        )
        .unwrap();
        assert!(parsed.get("unknown").is_none());
        assert_eq!(parsed["offset"], 20);
        assert_eq!(parsed["limit"], 60);
        assert_eq!(parsed["search"], "");
        assert_eq!(parsed["mediaType"], "all");
        assert_eq!(parsed["sort"], "published");
        assert_eq!(parsed["direction"], "desc");
        assert_eq!(parsed["year"], Value::Null);
        assert_eq!(parsed["month"], Value::Null);
        assert!(parsed.get("durationGreaterThanMs").is_none());
        assert!(parsed.get("source").is_none());
    }

    #[test]
    fn trims_before_measuring_and_rejects_blank_names() {
        let parsed = parse("createAccount", json!({ "name": "  新账号  " })).unwrap();
        assert_eq!(parsed["name"], "新账号");
        rejects("createAccount", json!({ "name": "   " }));
        rejects("createAccount", json!({ "name": "x".repeat(41) }));
        rejects("createAccount", json!({ "name": 1 }));
    }

    #[test]
    fn uuid_follows_zod_four() {
        assert!(is_uuid("00000000-0000-4000-8000-000000000000"));
        assert!(is_uuid("00000000-0000-0000-0000-000000000000"));
        assert!(is_uuid("ffffffff-ffff-ffff-ffff-ffffffffffff"));
        assert!(is_uuid("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"));
        assert!(!is_uuid("11111111-1111-1111-1111-111111111111"));
        assert!(!is_uuid("11111111-1111-0111-8111-111111111111"));
        assert!(!is_uuid("11111111-1111-4111-7111-111111111111"));
        assert!(!is_uuid("not-an-account"));
        rejects("login", json!({ "accountId": "not-an-account" }));
    }

    #[test]
    fn work_and_folder_ids_match_the_contract_regexes() {
        assert!(is_work_id("123"));
        assert!(is_work_id("1".repeat(30).as_str()));
        assert!(!is_work_id("1".repeat(31).as_str()));
        assert!(is_work_id("local-5a4c1e0e-1111-4222-8333-444455556666"));
        assert!(!is_work_id("../video"));
        assert!(!is_work_id("１２３"));
        assert!(is_folder_id(BIG_FOLDER));
        assert!(is_folder_id(LOCAL_FOLDER));
        assert!(!is_folder_id("bad id!"));
        assert!(!is_folder_id(&"x".repeat(101)));
    }

    #[test]
    fn accepts_remote_and_local_folder_ids_wherever_a_folder_can_be_chosen() {
        for folder in [BIG_FOLDER, LOCAL_FOLDER] {
            let parsed = parse(
                "favoriteFolderRemoveWorks",
                json!({ "accountId": ACCOUNT, "folderId": folder, "workIds": ["1"] }),
            )
            .unwrap();
            assert_eq!(parsed["folderId"], folder);
            let saved = parse(
                "favoriteSave",
                json!({ "accountId": ACCOUNT, "token": ACCOUNT, "folderIds": [folder] }),
            )
            .unwrap();
            assert_eq!(saved["folderIds"][0], folder);
            assert_eq!(saved["removeFolderIds"], json!([]));
            let classified = parse(
                "aiClassifyFavorites",
                json!({
                    "accountId": ACCOUNT,
                    "folderIds": [folder],
                    "createAiFolders": false,
                    "aiFolderNames": []
                }),
            )
            .unwrap();
            assert_eq!(classified["folderIds"][0], folder);
            assert_eq!(classified["onlyUnclassified"], false);
        }
        rejects(
            "favoriteFolderRemoveWorks",
            json!({ "accountId": ACCOUNT, "folderId": "bad id!", "workIds": ["1"] }),
        );
    }

    #[test]
    fn duration_threshold_is_nullable_and_bounded() {
        let parsed = parse(
            "matchingIds",
            json!({ "accountId": ACCOUNT, "durationGreaterThanMs": 90_000 }),
        )
        .unwrap();
        assert_eq!(parsed["durationGreaterThanMs"], 90_000);
        let nulled = parse(
            "matchingIds",
            json!({ "accountId": ACCOUNT, "durationGreaterThanMs": null }),
        )
        .unwrap();
        assert_eq!(nulled["durationGreaterThanMs"], Value::Null);
        rejects(
            "matchingIds",
            json!({ "accountId": ACCOUNT, "durationGreaterThanMs": -1 }),
        );
        rejects(
            "matchingIds",
            json!({ "accountId": ACCOUNT, "durationGreaterThanMs": 86_400_001 }),
        );
    }

    #[test]
    fn integers_must_be_safe_and_whole() {
        rejects(
            "queueProgress",
            json!({
                "accountId": ACCOUNT, "queueId": ACCOUNT, "revision": 0,
                "position": { "seconds": 1, "slide": 0, "musicSeconds": 0 },
                "sequence": 1.5
            }),
        );
        rejects(
            "queueProgress",
            json!({
                "accountId": ACCOUNT, "queueId": ACCOUNT, "revision": 0,
                "position": { "seconds": 1, "slide": 0, "musicSeconds": 0 },
                "sequence": 9_007_199_254_740_992i64
            }),
        );
        rejects("query", json!({ "accountId": ACCOUNT, "limit": 0 }));
        rejects("query", json!({ "accountId": ACCOUNT, "limit": 121 }));
        rejects("query", json!({ "accountId": ACCOUNT, "offset": -1 }));
        rejects("query", json!({ "accountId": ACCOUNT, "limit": "60" }));
    }

    #[test]
    fn download_video_validates_account_work_title_and_url() {
        let parsed = parse(
            "downloadVideo",
            json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "title": "示例视频",
                "url": "https://v.douyinvod.com/example.mp4"
            }),
        )
        .unwrap();
        assert_eq!(parsed["workId"], "123456789");
        rejects(
            "downloadVideo",
            json!({
                "accountId": "not-an-account",
                "workId": "../video",
                "title": "x".repeat(1001),
                "url": "https://v.douyinvod.com/example.mp4"
            }),
        );
        rejects(
            "downloadVideo",
            json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "title": "示例视频",
                "url": "https://example.com/video.mp4"
            }),
        );
    }

    #[test]
    fn download_work_validates_media_metadata_and_cdn_urls() {
        let parsed = parse(
            "downloadWork",
            json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "mediaType": "text",
                "title": "文章",
                "author": "作者",
                "publishedAt": 0,
                "caption": "正文",
                "images": [{ "url": "https://fixture.douyinpic.com/image.svg", "liveUrl": null }]
            }),
        )
        .unwrap();
        assert_eq!(parsed["mediaType"], "text");
        assert_eq!(parsed["caption"], "正文");
        assert_eq!(parsed["videos"], json!([]));
        assert_eq!(parsed["images"][0]["liveUrl"], Value::Null);
        rejects(
            "downloadWork",
            json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "mediaType": "gallery",
                "title": "图集",
                "author": "作者",
                "publishedAt": 0,
                "images": [{ "url": "https://example.com/image.jpg", "liveUrl": null }]
            }),
        );
        // `liveUrl` is required (nullable, not optional).
        rejects(
            "downloadWork",
            json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "mediaType": "gallery",
                "title": "图集",
                "author": "作者",
                "publishedAt": 0,
                "images": [{ "url": "https://p3.douyinpic.com/a.jpg" }]
            }),
        );
    }

    #[test]
    fn cross_field_refines_are_reproduced() {
        rejects("favoriteSyncToCloud", json!({ "accountId": ACCOUNT }));
        let ok = parse(
            "favoriteSyncToCloud",
            json!({ "accountId": ACCOUNT, "includeDefault": true }),
        )
        .unwrap();
        assert_eq!(ok["folderIds"], json!([]));
        assert_eq!(ok["includeDefault"], true);

        rejects(
            "favoriteFolderMoveWorks",
            json!({
                "accountId": ACCOUNT,
                "fromFolderId": BIG_FOLDER,
                "toFolderId": BIG_FOLDER,
                "workIds": ["1"]
            }),
        );

        rejects(
            "favoriteFolderUpdateWorks",
            json!({
                "accountId": ACCOUNT,
                "fromFolderId": BIG_FOLDER,
                "addFolderIds": [BIG_FOLDER],
                "removeFolderIds": [],
                "workIds": ["1"]
            }),
        );
        rejects(
            "favoriteFolderUpdateWorks",
            json!({
                "accountId": ACCOUNT,
                "fromFolderId": "1",
                "addFolderIds": ["2"],
                "removeFolderIds": ["2"],
                "workIds": ["1"]
            }),
        );
        rejects(
            "favoriteFolderUpdateWorks",
            json!({
                "accountId": ACCOUNT,
                "fromFolderId": "1",
                "addFolderIds": ["2", "2"],
                "removeFolderIds": [],
                "workIds": ["1"]
            }),
        );

        rejects("openAuthorProfile", json!({ "accountId": ACCOUNT }));
        rejects(
            "openAuthorProfile",
            json!({ "accountId": ACCOUNT, "authorUrl": "http://douyin.com/user/x" }),
        );
        parse(
            "openAuthorProfile",
            json!({ "accountId": ACCOUNT, "authorId": "MS4wLjABAAAA_x-1" }),
        )
        .unwrap();

        rejects(
            "danmaku",
            json!({
                "accountId": ACCOUNT, "workId": "1", "token": "t",
                "durationMs": 1000, "start": 5000, "end": 5000
            }),
        );
        rejects(
            "danmaku",
            json!({
                "accountId": ACCOUNT, "workId": "1", "token": "t",
                "durationMs": 1000, "start": 0, "end": 32_001
            }),
        );
        parse(
            "danmaku",
            json!({
                "accountId": ACCOUNT, "workId": "1", "token": "t",
                "durationMs": 1000, "start": 0, "end": 32_000
            }),
        )
        .unwrap();
    }

    #[test]
    fn duplicate_folder_and_mix_ids_are_rejected() {
        rejects(
            "favoriteDrawerAddFolders",
            json!({ "accountId": ACCOUNT, "drawerId": "1", "folderIds": ["2", "2"] }),
        );
        rejects(
            "favoriteDrawerImportBatch",
            json!({ "accountId": ACCOUNT, "mixIds": ["1", "1"] }),
        );
        parse(
            "favoriteDrawerImportBatch",
            json!({ "accountId": ACCOUNT, "mixIds": ["1", "2"] }),
        )
        .unwrap();
    }

    #[test]
    fn queue_source_is_a_discriminated_union() {
        let filter = parse(
            "queueCreate",
            json!({
                "accountId": ACCOUNT,
                "source": { "type": "filter", "filter": { "search": "猫" } },
                "mode": "sequence"
            }),
        )
        .unwrap();
        assert_eq!(filter["source"]["type"], "filter");
        assert_eq!(filter["source"]["filter"]["search"], "猫");
        assert_eq!(filter["source"]["filter"]["mediaType"], "all");
        assert!(filter["source"]["filter"].get("accountId").is_none());

        let ids = parse(
            "queueCreate",
            json!({
                "accountId": ACCOUNT,
                "source": { "type": "ids", "ids": ["1"] },
                "mode": "shuffle"
            }),
        )
        .unwrap();
        assert_eq!(ids["source"]["sort"], "published");
        assert_eq!(ids["source"]["direction"], "desc");

        rejects(
            "queueCreate",
            json!({ "accountId": ACCOUNT, "source": { "type": "other" }, "mode": "sequence" }),
        );
        rejects(
            "queueCreate",
            json!({ "accountId": ACCOUNT, "source": { "type": "ids", "ids": [] }, "mode": "sequence" }),
        );
    }

    #[test]
    fn queue_move_target_accepts_enum_or_index() {
        let next = parse(
            "queueMove",
            json!({ "accountId": ACCOUNT, "queueId": ACCOUNT, "target": "next" }),
        )
        .unwrap();
        assert_eq!(next["target"], "next");
        let index = parse(
            "queueMove",
            json!({ "accountId": ACCOUNT, "queueId": ACCOUNT, "target": 12 }),
        )
        .unwrap();
        assert_eq!(index["target"], 12);
        rejects(
            "queueMove",
            json!({ "accountId": ACCOUNT, "queueId": ACCOUNT, "target": -1 }),
        );
        rejects(
            "queueMove",
            json!({ "accountId": ACCOUNT, "queueId": ACCOUNT, "target": "sideways" }),
        );
    }

    #[test]
    fn optional_keys_reject_explicit_null_but_nullable_keys_keep_it() {
        // `source` is `.optional()` — an explicit null is a type error.
        rejects(
            "matchingIds",
            json!({ "accountId": ACCOUNT, "source": null }),
        );
        // `folderId` is `.nullable().optional()`.
        let parsed = parse(
            "favoriteDrawerCreate",
            json!({
                "accountId": ACCOUNT, "title": "抽屉", "folderId": null
            }),
        )
        .unwrap();
        assert_eq!(parsed["folderId"], Value::Null);
        // `dataInfo.accountId` is `.nullable()` and required.
        let info = parse("dataInfo", json!({ "accountId": null })).unwrap();
        assert_eq!(info["accountId"], Value::Null);
        rejects("dataInfo", json!({}));
    }

    #[test]
    fn preferences_are_validated_at_the_command_boundary() {
        let patch = parse(
            "appPreferences",
            json!({ "preferences": { "zoom": 1.25, "coverCachePath": "  /tmp/c  " } }),
        )
        .unwrap();
        assert_eq!(patch["preferences"]["zoom"], 1.25);
        assert_eq!(patch["preferences"]["coverCachePath"], "/tmp/c");
        assert!(patch["preferences"].get("unknown").is_none());
        rejects("appPreferences", json!({ "preferences": { "zoom": 2 } }));
        rejects(
            "appPreferences",
            json!({ "preferences": { "startupPage": "x" } }),
        );
        rejects(
            "appPreferences",
            json!({ "preferences": { "mediaCacheLimitMb": 10 } }),
        );
        rejects("appPreferences", json!({}));

        let sorts = parse(
            "appPreferences",
            json!({ "preferences": { "librarySort": {
                "drawer:local-a": { "sort": "collected", "directions": { "collected": "asc" } }
            } } }),
        )
        .unwrap();
        let entry = &sorts["preferences"]["librarySort"]["drawer:local-a"];
        assert_eq!(entry["sort"], "collected");
        assert_eq!(entry["directions"]["collected"], "asc");
        assert_eq!(entry["directions"]["digg"], "desc");
        rejects(
            "appPreferences",
            json!({ "preferences": { "librarySort": { "x": { "sort": "bogus" } } } }),
        );
        rejects(
            "appPreferences",
            json!({ "preferences": { "librarySort": {
                "x": { "directions": { "liked": "sideways" } }
            } } }),
        );
        rejects(
            "appPreferences",
            json!({ "preferences": { "librarySort": "nope" } }),
        );
        rejects(
            "appPreferences",
            json!({ "preferences": { "librarySort": { "": {} } } }),
        );

        let playback = parse("playbackPreferences", json!({ "preferences": {} })).unwrap();
        assert_eq!(playback["preferences"]["volume"], 0.7);
        assert_eq!(playback["preferences"]["shortcutVersion"], 2);
        rejects(
            "playbackPreferences",
            json!({ "preferences": { "volume": 2 } }),
        );
        rejects(
            "playbackPreferences",
            json!({ "preferences": { "shortcuts": { "playPause": "KeyA", "continuous": "KeyA" } } }),
        );
    }

    #[test]
    fn js_trim_uses_ecmascript_whitespace_not_rust_whitespace() {
        assert_eq!(js_trim("\u{feff}\u{00a0} name \u{2028}"), "name");
        assert_eq!(js_trim("\u{0085}name\u{0085}"), "\u{0085}name\u{0085}");
        assert!(!is_js_whitespace('\u{0085}'));
        assert!(is_js_whitespace('\u{feff}'));
    }

    #[test]
    fn every_whitelisted_command_validates_an_empty_object_without_panicking() {
        for command in COMMANDS {
            // Either it parses `{}` or it fails with INVALID_INPUT; it must
            // never panic and never succeed for a command that needs fields.
            match validate(command, &json!({})) {
                Ok(_) => {}
                Err(error) => assert_eq!(error.code, "INVALID_INPUT", "{command}"),
            }
        }
    }

    #[test]
    fn emoji_safe_length_limits() {
        // zod counts code points: 30 emoji fit a 30-char title.
        let title = "😀".repeat(30);
        parse(
            "favoriteFolderCreateLocal",
            json!({
                "accountId": ACCOUNT, "title": title, "private": false
            }),
        )
        .unwrap();
        rejects(
            "favoriteFolderCreateLocal",
            json!({
                "accountId": ACCOUNT, "title": "😀".repeat(31), "private": false
            }),
        );
    }

    #[test]
    fn open_external_url_accepts_only_http_and_https_links() {
        let parsed = parse(
            "openExternalUrl",
            json!({ "url": "https://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf" }),
        )
        .unwrap();
        assert_eq!(
            parsed["url"],
            "https://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf"
        );
        parse("openExternalUrl", json!({ "url": "http://example.com/a?b=1" })).unwrap();
        parse("openExternalUrl", json!({ "url": "HTTPS://EXAMPLE.COM/a" })).unwrap();

        rejects("openExternalUrl", json!({}));
        rejects("openExternalUrl", json!({ "url": "" }));
        rejects("openExternalUrl", json!({ "url": "javascript:alert(1)" }));
        rejects("openExternalUrl", json!({ "url": "file:///C:/Windows/win.ini" }));
        rejects("openExternalUrl", json!({ "url": "ftp://example.com/a" }));
        rejects("openExternalUrl", json!({ "url": "https://example.com/a b" }));
        rejects("openExternalUrl", json!({ "url": "mailto:someone@example.com" }));
        rejects("openExternalUrl", json!({ "url": format!("https://example.com/{}", "a".repeat(4096)) }));
    }
}
