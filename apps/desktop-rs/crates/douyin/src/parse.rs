//! `douyin/parse.ts`: platform response parsing with `json-bigint` semantics.

use crate::json::{
    first_safe_url, first_safe_url_opt, get, is_nullish, js_number, js_safe_int, js_string,
    js_text, js_text_opt, jsonbig_parse, number_from_f64, obj, safe_urls, slice16, truthy,
};
use crate::page_request::Operation;
use crate::response_policy::{
    assert_business_response, assert_detail_response, collection_read, content_read,
    ResponseContext,
};
use mylike_core::AppError;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub use mylike_core::safe_media_url as safe_media_url_str;

fn regex(pattern: &'static str) -> &'static Regex {
    static CACHE: OnceLock<std::sync::Mutex<HashMap<&'static str, &'static Regex>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = cache.lock().unwrap();
    if let Some(found) = guard.get(pattern) {
        return found;
    }
    let compiled: &'static Regex =
        Box::leak(Box::new(Regex::new(pattern).expect("valid static regex")));
    guard.insert(pattern, compiled);
    compiled
}

fn is_digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

fn digits_1_30(value: &str) -> bool {
    !value.is_empty() && value.len() <= 30 && value.bytes().all(|b| b.is_ascii_digit())
}

fn all_zero(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b == b'0')
}

fn in_list(value: Option<&Value>, expected: &[Value]) -> bool {
    value
        .map(|v| expected.iter().any(|e| e == v))
        .unwrap_or(false)
}

fn is_one_marker(value: Option<&Value>) -> bool {
    in_list(value, &[json!(1), json!(true), json!("1")])
}

fn is_zero_marker(value: Option<&Value>) -> bool {
    in_list(value, &[json!(0), json!(false), json!("0")])
}

/// `field_a ?? field_b` (nullish coalescing).
pub fn field_or<'a>(map: &'a Map<String, Value>, a: &str, b: &str) -> Option<&'a Value> {
    match map.get(a) {
        Some(v) if !v.is_null() => Some(v),
        _ => map.get(b).filter(|v| !v.is_null()),
    }
}

fn text_field(map: &Map<String, Value>, keys: &[&str]) -> String {
    for key in keys {
        if let Some(v) = map.get(*key) {
            if !v.is_null() {
                return js_text(v);
            }
        }
    }
    String::new()
}

fn empty_map() -> &'static Map<String, Value> {
    static EMPTY: OnceLock<Map<String, Value>> = OnceLock::new();
    EMPTY.get_or_init(Map::new)
}

fn object_field<'a>(map: &'a Map<String, Value>, key: &str) -> &'a Map<String, Value> {
    let empty = empty_map();
    match map.get(key) {
        Some(value) => value.as_object().unwrap_or(empty),
        None => empty,
    }
}

fn json_object(value: Option<&Value>) -> Map<String, Value> {
    match value {
        Some(Value::String(text)) => match jsonbig_parse(text) {
            Ok(Value::Object(map)) => map,
            _ => Map::new(),
        },
        Some(v) => obj(v).clone(),
        None => Map::new(),
    }
}

fn urls(value: &Value) -> Vec<String> {
    safe_urls(value)
}

fn first(value: Option<&Value>) -> Option<String> {
    first_safe_url_opt(value)
}

fn image_cover(value: &Value) -> Option<String> {
    let image = obj(value);
    first(image.get("url_list"))
        .or_else(|| first(object_field(image, "display_image").get("url_list")))
        .or_else(|| first(object_field(image, "origin_image").get("url_list")))
        .or_else(|| first(image.get("download_url_list")))
        .or_else(|| first(object_field(image, "image_url").get("url_list")))
}

fn parse_numberish(value: Option<&Value>) -> Option<f64> {
    match value {
        Some(Value::Number(_)) => js_number(value.unwrap()),
        Some(Value::String(s)) if is_digits(s) => s.parse::<f64>().ok(),
        _ => None,
    }
}

fn is_safe_integer_f64(value: f64) -> bool {
    value.is_finite() && value.fract() == 0.0 && value.abs() <= crate::json::MAX_SAFE_INTEGER as f64
}

fn platform_duration(value: Option<&Value>) -> i64 {
    match parse_numberish(value) {
        Some(parsed) if is_safe_integer_f64(parsed) && parsed > 0.0 => parsed as i64,
        _ => 0,
    }
}

fn non_negative_count(value: Option<&Value>) -> i64 {
    match parse_numberish(value) {
        Some(parsed) if is_safe_integer_f64(parsed) && parsed > 0.0 => parsed as i64,
        _ => 0,
    }
}

fn optional_count(value: Option<&Value>) -> Option<i64> {
    match value {
        None => None,
        Some(Value::Null) => None,
        _ => match parse_numberish(value) {
            Some(parsed) if is_safe_integer_f64(parsed) && parsed >= 0.0 => Some(parsed as i64),
            _ => None,
        },
    }
}

fn danmaku_color(value: Option<&Value>) -> Option<String> {
    let list: Vec<&Value> = match value {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(v) if truthy(v) => vec![v],
        _ => Vec::new(),
    };
    for entry in list {
        let style = obj(entry);
        let candidates = [
            style.get("color"),
            style.get("font_color"),
            style.get("text_color"),
            style.get("fontColor"),
            style.get("textColor"),
        ];
        for candidate in candidates.into_iter().flatten() {
            if let Value::String(text) = candidate {
                let trimmed = text.trim();
                let hex = trimmed.strip_prefix('#').unwrap_or(trimmed);
                if hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Some(format!("#{}", hex.to_ascii_lowercase()));
                }
            } else if let Some(number) = js_safe_int(candidate) {
                if number >= 0 {
                    let hex = format!("{number:x}");
                    if hex.len() <= 6 {
                        return Some(format!("#{:0>6}", hex));
                    }
                }
            }
        }
    }
    None
}

pub fn author_profile_url(value: Option<&Value>) -> Option<String> {
    let raw = js_text_opt(value).trim().to_string();
    if raw.is_empty() || raw.encode_utf16().count() > 2048 {
        return None;
    }
    let url = url::Url::parse(&raw).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    let host = url.host_str()?;
    if host != "douyin.com" && host != "www.douyin.com" {
        return None;
    }
    let path = url.path();
    if !path.starts_with("/user/") || path.len() <= "/user/".len() {
        return None;
    }
    Some(url.to_string())
}

pub fn numeric_id(value: &Value) -> Result<String, AppError> {
    let id = match value {
        Value::String(s) => s.clone(),
        Value::Number(_) => match js_safe_int(value) {
            Some(n) => n.to_string(),
            None => String::new(),
        },
        _ => String::new(),
    };
    if !digits_1_30(&id) {
        return Err(AppError::new(
            "INVALID_RESPONSE",
            "平台返回了无效的作品标识或分页游标。",
        ));
    }
    Ok(id)
}

fn numeric_id_opt(value: Option<&Value>) -> Result<String, AppError> {
    match value {
        Some(v) => numeric_id(v),
        None => numeric_id(&Value::Null),
    }
}

fn page_cursor(
    value: Option<&Value>,
    has_more: bool,
    collection: bool,
) -> Result<String, AppError> {
    let raw: Value = match value {
        Some(v) if !v.is_null() => v.clone(),
        _ => {
            if has_more {
                Value::Null
            } else {
                Value::String("0".to_string())
            }
        }
    };
    let cursor = match numeric_id(&raw) {
        Ok(c) => c,
        Err(_) => {
            if collection {
                return Err(AppError::new(
                    "UPSTREAM_CHANGED",
                    "收藏接口缺少有效分页游标，已保留断点。",
                ));
            }
            return Err(AppError::new(
                "INVALID_RESPONSE",
                "平台返回了无效的作品标识或分页游标。",
            ));
        }
    };
    if has_more && all_zero(&cursor) {
        return Err(AppError::new(
            if collection {
                "UPSTREAM_CHANGED"
            } else {
                "INVALID_RESPONSE"
            },
            "仍有更多内容但分页游标已归零，已保留断点。",
        ));
    }
    Ok(cursor)
}

fn html_like(body: &str) -> bool {
    let head = slice16(body, 500).to_ascii_lowercase();
    head.contains("<html") || head.contains("<!doctype")
}

pub fn parse_response(
    body: &str,
    status: i64,
    context: &ResponseContext,
) -> Result<Value, AppError> {
    if body.encode_utf16().count() > 16 * 1024 * 1024 {
        return Err(
            AppError::new("INVALID_RESPONSE", "接口响应过大，已停止处理。")
                .with_rule("body.oversized"),
        );
    }
    if status == 401 || status == 403 {
        return Err(
            AppError::new("AUTH_REQUIRED", "登录或验证状态需要处理，请打开抖音窗口。")
                .with_rule("http.auth"),
        );
    }
    if status == 429 {
        return Err(AppError::new("RATE_LIMITED", "接口暂时限流，请稍后再试。")
            .with_rule("http.rate_limit"));
    }
    if !(200..300).contains(&status) {
        return Err(
            AppError::new("NETWORK_ERROR", "平台请求未成功，请稍后重试。").with_rule("http.error"),
        );
    }
    if html_like(body) {
        return Err(AppError::new(
            "VERIFICATION_REQUIRED",
            "接口返回网页，请打开抖音窗口检查登录或人工验证。",
        )
        .with_rule("body.html"));
    }
    if body.trim().is_empty() {
        let code = if collection_read(context.operation)
            || matches!(
                context.operation,
                Some(Operation::Detail)
                    | Some(Operation::Comments)
                    | Some(Operation::CommentReplies)
            ) {
            "UPSTREAM_RISK_CONTROL"
        } else {
            "EMPTY_RESPONSE"
        };
        return Err(
            AppError::new(code, "平台返回空响应，未确认列表末尾，进度未推进。")
                .with_rule("body.empty"),
        );
    }
    let decoded = match jsonbig_parse(body) {
        Ok(v) => v,
        Err(_) => {
            return Err(AppError::new(
                "INVALID_RESPONSE",
                "接口没有返回有效 JSON，当前进度未推进。",
            )
            .with_rule("body.invalid_json"))
        }
    };
    if !decoded.is_object() {
        let code = if content_read(context.operation) {
            "UPSTREAM_CHANGED"
        } else {
            "INVALID_RESPONSE"
        };
        return Err(
            AppError::new(code, "接口顶层没有返回有效对象，响应结构需要检查。")
                .with_rule("payload.invalid_type"),
        );
    }
    let data = decoded;
    if obj(&data).is_empty() {
        let code = if collection_read(context.operation)
            || matches!(
                context.operation,
                Some(Operation::Detail)
                    | Some(Operation::Comments)
                    | Some(Operation::CommentReplies)
            ) {
            "UPSTREAM_RISK_CONTROL"
        } else {
            "EMPTY_RESPONSE"
        };
        return Err(
            AppError::new(code, "平台返回空响应，未确认列表末尾，进度未推进。")
                .with_rule("payload.empty_object"),
        );
    }
    assert_business_response(&data, context)?;
    if context.operation == Some(Operation::Detail) {
        if let Some(work_id) = context.work_id.as_deref() {
            assert_detail_response(&data, work_id)?;
        }
    }
    Ok(data)
}

fn media_urls_from(value: &Value) -> Vec<String> {
    let candidate = obj(value);
    let list: Vec<&Value> = if let Value::Array(items) = value {
        items.iter().collect()
    } else {
        let mut entries: Vec<&Value> = Vec::new();
        entries.push(value);
        if let Some(url) = candidate.get("url") {
            entries.push(url);
        }
        if let Some(Value::Array(items)) = candidate.get("url_list") {
            entries.extend(items.iter());
        }
        entries
    };
    let sliced: Vec<&Value> = list.into_iter().take(8).collect();
    urls(&Value::Array(
        sliced.into_iter().cloned().collect::<Vec<Value>>(),
    ))
}

fn comment_media_urls(value: &Value) -> Vec<String> {
    media_urls_from(value)
}

fn comment_attachments(row: &Map<String, Value>) -> Vec<Value> {
    let image_list: Vec<Value> = match row.get("image_list") {
        Some(Value::Array(items)) => items.iter().take(9).cloned().collect(),
        _ => Vec::new(),
    };
    let sticker_keys = [
        "sticker",
        "sticker_info",
        "emoji",
        "emoji_info",
        "sticker_list",
        "emoji_detail_list",
    ];
    let mut stickers: Vec<Value> = Vec::new();
    for key in sticker_keys {
        let value = row.get(key).cloned().unwrap_or(Value::Null);
        match value {
            Value::Array(items) => stickers.extend(items.into_iter().take(9)),
            other => stickers.push(other),
        }
    }
    let mut combined = image_list;
    combined.extend(stickers);

    // Ordered map from first URL to candidate list.
    let mut attachments: Vec<(String, Vec<Value>)> = Vec::new();
    let video_re = regex(r"(?:\.mp4|\.webm)(?:[?#]|$)|[?&]mime_type=video[_%/]");
    let is_video_url = |url: &str| -> bool { video_re.is_match(&url.to_ascii_lowercase()) };

    for value in combined {
        let item = obj(&value);
        let video = object_field(item, "video");
        let images: Vec<&Value> = [
            "animated_url",
            "animation_url",
            "animate_url",
            "dynamic_url",
            "gif_url",
            "origin_url",
            "sticker_url",
            "emoji_url",
            "image_url",
            "url_list",
        ]
        .iter()
        .filter_map(|key| item.get(*key))
        .chain(std::iter::once(&value))
        .chain(
            ["display_image", "static_url", "thumb_url", "thumbnail"]
                .iter()
                .filter_map(|key| item.get(*key)),
        )
        .collect();
        let video_sources = [
            item.get("video_url"),
            item.get("play_addr"),
            video.get("play_addr"),
            video.get("download_addr"),
        ];
        let mut video_urls: Vec<String> = Vec::new();
        for src in video_sources.into_iter().flatten() {
            for url in media_urls_from(src) {
                if !video_urls.contains(&url) {
                    video_urls.push(url);
                }
            }
        }
        let mut image_urls: Vec<String> = Vec::new();
        for src in images {
            for url in comment_media_urls(src) {
                if !image_urls.contains(&url) {
                    image_urls.push(url);
                }
            }
        }
        let mut sources: Vec<(String, Value)> = Vec::new();
        let all: Vec<String> = video_urls
            .iter()
            .cloned()
            .chain(image_urls.iter().cloned())
            .collect();
        for url in all {
            if sources.iter().any(|(existing, _)| *existing == url) {
                continue;
            }
            let kind = if video_urls.contains(&url) || is_video_url(&url) {
                "video"
            } else {
                "image"
            };
            sources.push((url.clone(), json!({ "url": url, "type": kind })));
        }
        let candidates: Vec<Value> = sources.into_iter().take(8).map(|(_, v)| v).collect();
        if let Some(first_candidate) = candidates.first() {
            let key = first_candidate["url"].as_str().unwrap_or("").to_string();
            if let Some(slot) = attachments
                .iter_mut()
                .find(|(existing, _)| *existing == key)
            {
                slot.1 = candidates;
            } else {
                attachments.push((key, candidates));
            }
        }
    }
    attachments
        .into_iter()
        .take(9)
        .map(|(_, list)| Value::Array(list))
        .collect()
}

struct OrderedMap {
    entries: Vec<(String, Value)>,
    index: HashMap<String, usize>,
}

impl OrderedMap {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            index: HashMap::new(),
        }
    }
    fn set(&mut self, key: String, value: Value) {
        if let Some(&pos) = self.index.get(&key) {
            self.entries[pos].1 = value;
        } else {
            self.index.insert(key.clone(), self.entries.len());
            self.entries.push((key, value));
        }
    }
    fn len(&self) -> usize {
        self.entries.len()
    }
    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    fn into_values(self) -> Vec<Value> {
        self.entries.into_iter().map(|(_, v)| v).collect()
    }
}

pub fn parse_comment_page(
    data: &Value,
    work_id: &str,
    requested_cursor: &str,
) -> Result<Value, AppError> {
    let fail = || {
        AppError::new("INVALID_RESPONSE", "抖音未返回有效的评论列表，请稍后重试。")
            .with_rule("payload.schema")
    };
    let has_more_value = get(data, "has_more");
    let more = is_one_marker(has_more_value);
    if !more && !is_zero_marker(has_more_value) {
        return Err(fail());
    }
    let rows: Vec<Value> = match get(data, "comments") {
        Some(Value::Null)
            if !more && js_string(get(data, "status_code").unwrap_or(&Value::Null)) == "0" =>
        {
            Vec::new()
        }
        Some(Value::Array(items)) => items.clone(),
        _ => return Err(fail()),
    };
    let mut items = OrderedMap::new();
    let count = |value: Option<&Value>| non_negative_count(value);
    for value in &rows {
        let row = obj(value);
        let cid_text = row.get("cid").map(js_text).unwrap_or_default();
        let cid = if !cid_text.is_empty() {
            cid_text
        } else {
            match row.get("cid").and_then(js_safe_int) {
                Some(n) => n.to_string(),
                None => String::new(),
            }
        };
        if !digits_1_30(&cid) || all_zero(&cid) {
            continue;
        }
        if let Some(aweme_id) = row.get("aweme_id") {
            if !aweme_id.is_null() && js_string(aweme_id) != work_id {
                return Err(
                    AppError::new("INVALID_RESPONSE", "评论与当前作品不一致，请重试。")
                        .with_rule("payload.target_mismatch"),
                );
            }
        }
        let user = object_field(row, "user");
        let timestamp = count(row.get("create_time"));
        let published_at = if timestamp > 0 && timestamp < 32_503_680_000 {
            json!(timestamp)
        } else {
            Value::Null
        };
        let text_value = slice16(&js_text(row.get("text").unwrap_or(&Value::Null)), 4000);
        let nickname = slice16(&js_text(user.get("nickname").unwrap_or(&Value::Null)), 100);
        let author = if nickname.is_empty() {
            "抖音用户".to_string()
        } else {
            nickname
        };
        let avatar = first(object_field(user, "avatar_thumb").get("url_list"));
        let entry = json!({
            "id": cid,
            "text": text_value,
            "author": author,
            "avatarUrl": avatar,
            "attachments": comment_attachments(row),
            "publishedAt": published_at,
            "likes": count(row.get("digg_count")),
            "replies": count(row.get("reply_comment_total")),
        });
        items.set(cid, entry);
    }
    if !rows.is_empty() && items.is_empty() {
        return Err(fail());
    }
    if more && items.is_empty() {
        return Err(fail());
    }
    let next_cursor = if more {
        Some(page_cursor(get(data, "cursor"), true, false)?)
    } else {
        None
    };
    if next_cursor.as_deref() == Some(requested_cursor) {
        return Err(AppError::new(
            "CURSOR_STALLED",
            "评论分页没有推进，请重试。",
        ));
    }
    Ok(json!({
        "items": items.into_values(),
        "nextCursor": next_cursor,
    }))
}

pub fn parse_like_state(data: &Value, work_id: &str) -> Result<bool, AppError> {
    assert_detail_response(data, work_id)?;
    let detail = obj(get(data, "aweme_detail").unwrap_or(&Value::Null));
    let detail_id = numeric_id(detail.get("aweme_id").unwrap_or(&Value::Null))?;
    if detail_id != work_id {
        return Err(AppError::new(
            "INVALID_RESPONSE",
            "核验详情与目标作品不一致。",
        ));
    }
    let dug = detail.get("user_digged");
    if in_list(dug, &[json!(1), json!("1")]) {
        return Ok(true);
    }
    if in_list(dug, &[json!(0), json!("0")]) {
        return Ok(false);
    }
    Err(AppError::new(
        "LIKE_STATE_UNKNOWN",
        "平台未返回明确的当前点赞状态，请在作品原页核对。",
    ))
}

pub fn parse_write_result(data: &Value) -> Result<(), AppError> {
    let status = get(data, "status_code").unwrap_or(&Value::Null);
    if js_string(status) != "0" {
        let reason = {
            let map = obj(data);
            js_text_opt(
                map.get("status_msg")
                    .filter(|v| !v.is_null())
                    .or_else(|| map.get("message").filter(|v| !v.is_null()))
                    .or_else(|| map.get("msg").filter(|v| !v.is_null()))
                    .or_else(|| map.get("error").filter(|v| !v.is_null())),
            )
        };
        let code = if is_nullish(get(data, "status_code")) {
            String::new()
        } else {
            format!("（状态码 {}）", js_string(status))
        };
        let message = if !reason.is_empty() {
            format!("平台拒绝了请求{code}：{reason}")
        } else {
            format!("平台未返回明确的成功确认{code}。")
        };
        return Err(AppError::new("WRITE_UNCONFIRMED", message));
    }
    Ok(())
}

pub fn parse_unlike_result(data: &Value) -> Result<(), AppError> {
    parse_write_result(data)
}

pub fn parse_favorite_state(data: &Value, work_id: &str) -> Result<Value, AppError> {
    assert_detail_response(data, work_id)?;
    let detail_value = get(data, "aweme_detail").unwrap_or(&Value::Null);
    let detail = obj(detail_value);
    let collect_stat = detail.get("collect_stat");
    if !in_list(collect_stat, &[json!(0), json!(1), json!("0"), json!("1")]) {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "平台未返回明确的收藏状态 collect_stat，请重新读取或在原页核对。",
        )
        .with_rule("payload.favorite_state"));
    }
    let collected = js_string(collect_stat.unwrap()) == "1";
    let work = parse_work(detail_value)?;
    let kind = match detail.get("aweme_type") {
        None => "0".to_string(),
        Some(v) if v.is_null() => "0".to_string(),
        Some(v) => numeric_id(v)?,
    };
    Ok(json!({
        "collected": collected,
        "work": work,
        "type": kind,
    }))
}

fn js_number_coerce(value: Option<&Value>) -> f64 {
    match value {
        None => 0.0,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(_)) => js_number(value.unwrap()).unwrap_or(f64::NAN),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                0.0
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Some(Value::Array(items)) => match items.as_slice() {
            [] => 0.0,
            [single] => js_number_coerce(Some(single)),
            _ => f64::NAN,
        },
        Some(Value::Object(_)) => f64::NAN,
    }
}

pub fn parse_favorite_folder(value: &Value) -> Result<Value, AppError> {
    let entry = obj(value);
    let id_source = field_or(entry, "collects_id_str", "collects_id");
    let id = numeric_id_opt(id_source)?;
    let raw_title = text_field(entry, &["collects_name", "name"]);
    let title = {
        let sliced = slice16(&raw_title, 500);
        if sliced.is_empty() {
            "未命名收藏夹".to_string()
        } else {
            sliced
        }
    };
    let count_value = {
        let mut chosen: Option<&Value> = None;
        for key in ["aweme_count", "total_number", "total"] {
            if let Some(v) = entry.get(key) {
                if !v.is_null() {
                    chosen = Some(v);
                    break;
                }
            }
        }
        js_number_coerce(chosen)
    };
    let count_value = if count_value.is_finite() && count_value != 0.0 {
        count_value
    } else {
        0.0
    };
    let remote_count = number_from_f64(count_value.max(0.0));
    let mut out = Map::new();
    out.insert("id".into(), Value::String(id));
    out.insert("title".into(), Value::String(title));
    out.insert("remoteCount".into(), remote_count);
    if let Some(status) = entry.get("status") {
        if !status.is_null() {
            out.insert("private".into(), Value::Bool(js_string(status) == "0"));
        }
    }
    if let Some(cover) = entry.get("collects_cover") {
        if !cover.is_null() {
            let url = first(get(cover, "url_list"));
            out.insert(
                "coverUrl".into(),
                url.map(Value::String).unwrap_or(Value::Null),
            );
        }
    }
    Ok(Value::Object(out))
}

fn collection_list<'a>(
    data: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a Vec<Value>, AppError> {
    if let Some(Value::Array(items)) = get(data, field) {
        return Ok(items);
    }
    let field_value = get(data, field);
    if is_nullish(field_value)
        && js_string(get(data, "status_code").unwrap_or(&Value::Null)) == "0"
        && is_zero_marker(get(data, "has_more"))
    {
        static EMPTY: OnceLock<Vec<Value>> = OnceLock::new();
        return Ok(EMPTY.get_or_init(Vec::new));
    }
    Err(AppError::new(
        "UPSTREAM_CHANGED",
        format!("{label}列表缺少有效的作品或收藏夹数组，进度未推进。"),
    ))
}

pub fn parse_work(value: &Value) -> Result<Value, AppError> {
    let data = obj(value);
    let video = object_field(data, "video");
    let duration_value = {
        let d = platform_duration(data.get("duration"));
        if d != 0 {
            d
        } else {
            platform_duration(video.get("duration"))
        }
    };
    let author = object_field(data, "author");
    let aweme_type_value: Option<i64> = match data.get("aweme_type") {
        Some(Value::Number(_)) => js_safe_int(data.get("aweme_type").unwrap()),
        Some(Value::String(s))
            if !s.is_empty() && s.len() <= 10 && s.bytes().all(|b| b.is_ascii_digit()) =>
        {
            s.parse::<i64>().ok()
        }
        _ => None,
    };
    let article = json_object(field_or(data, "article_info", "articleInfo"));
    let article_content = json_object(article.get("article_content"));
    let share = json_object(field_or(data, "share_info", "shareInfo"));
    let images: Vec<Value> = match data.get("images") {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let is_text = !article.is_empty()
        && (!article_content.is_empty()
            || [
                article.get("title"),
                article.get("article_title"),
                article.get("desc"),
                article_content.get("title"),
                article_content.get("markdown"),
            ]
            .iter()
            .any(|v| !js_text_opt(*v).trim().is_empty()));
    let mut title = if is_text {
        let a = js_text_opt(article.get("article_title"));
        if !a.is_empty() {
            a
        } else {
            js_text_opt(article.get("title"))
        }
    } else {
        String::new()
    };
    let title_candidates = [
        text_field(data, &["desc"]),
        text_field(data, &["title"]),
        text_field(data, &["article_title"]),
        js_text_opt(article.get("title")),
        js_text_opt(article.get("article_title")),
        js_text_opt(article.get("desc")),
        js_text_opt(article_content.get("title")),
        js_text_opt(article_content.get("markdown")),
        js_text_opt(share.get("share_title")),
    ];
    if title.is_empty() {
        for candidate in title_candidates {
            if !candidate.is_empty() {
                title = candidate;
                break;
            }
        }
    }
    let author_id = match author.get("sec_uid") {
        Some(Value::String(s)) if valid_sec_uid(s) => Some(s.clone()),
        _ => None,
    };
    let profile_source = author
        .get("profile_url")
        .filter(|v| !v.is_null())
        .or_else(|| author.get("profileUrl").filter(|v| !v.is_null()))
        .or_else(|| data.get("author_url").filter(|v| !v.is_null()));
    let author_url = author_profile_url(profile_source).or_else(|| {
        author_id
            .as_ref()
            .map(|id| format!("https://www.douyin.com/user/{id}"))
    });
    let statistics = object_field(data, "statistics");
    let digg_source = match statistics.get("digg_count") {
        Some(v) if !v.is_null() => Some(v),
        _ => data.get("digg_count").filter(|v| !v.is_null()),
    };
    let digg_count = optional_count(digg_source);
    let id = numeric_id(data.get("aweme_id").unwrap_or(&Value::Null))?;
    let cover_url = [
        video
            .get("cover")
            .and_then(|c| get(c, "url_list"))
            .and_then(first_safe_url),
        video
            .get("origin_cover")
            .and_then(|c| get(c, "url_list"))
            .and_then(first_safe_url),
        video
            .get("dynamic_cover")
            .and_then(|c| get(c, "url_list"))
            .and_then(first_safe_url),
        video
            .get("ai_dynamic_cover")
            .and_then(|c| get(c, "url_list"))
            .and_then(first_safe_url),
    ]
    .into_iter()
    .flatten()
    .next()
    .or_else(|| images.first().and_then(image_cover));
    let media_type = if is_text || aweme_type_value == Some(163) {
        "text"
    } else if !images.is_empty() {
        "gallery"
    } else {
        "video"
    };
    let is_live = images.iter().any(|image| {
        let item = obj(image);
        ["video", "live_image"]
            .iter()
            .any(|key| item.get(*key).map(truthy).unwrap_or(false))
    });
    let published_at = data.get("create_time").and_then(js_safe_int).unwrap_or(0);
    Ok(json!({
        "id": id,
        "title": slice16(&title, 20_000),
        "author": slice16(&js_text(author.get("nickname").unwrap_or(&Value::Null)), 500),
        "authorId": author_id,
        "authorUrl": author_url,
        "publishedAt": published_at,
        "durationMs": duration_value,
        "diggCount": digg_count,
        "coverUrl": cover_url,
        "mediaType": media_type,
        "isLive": is_live,
        "awemeType": aweme_type_value,
    }))
}

fn valid_sec_uid(value: &str) -> bool {
    (8..=200).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn parse_work_public(value: &Value) -> Result<Value, AppError> {
    parse_work(value)
}

pub fn parse_liked_page(data: &Value, allow_empty: bool) -> Result<Value, AppError> {
    assert_business_response(data, &ResponseContext::new(Operation::Likes))?;
    let list = match get(data, "aweme_list") {
        Some(Value::Array(items)) => items,
        _ => {
            return Err(AppError::new(
                "INVALID_RESPONSE",
                "喜欢列表缺少必要字段，进度未推进。",
            ))
        }
    };
    let has_more_value = get(data, "has_more");
    if !is_one_marker(has_more_value) && !is_zero_marker(has_more_value) {
        return Err(AppError::new(
            "INVALID_RESPONSE",
            "接口未提供可信的分页结束标记。",
        ));
    }
    let has_more = is_one_marker(has_more_value);
    if list.is_empty() && has_more {
        if !allow_empty {
            return Err(AppError::new(
                "EMPTY_PAGE",
                "平台返回空列表但仍标记更多，未确认末尾，已保留断点。",
            ));
        }
        let max_cursor = get(data, "max_cursor");
        if is_nullish(max_cursor) || all_zero(&js_string(max_cursor.unwrap_or(&Value::Null))) {
            return Err(AppError::new("EMPTY_PAGE", "空页没有提供可继续的游标。"));
        }
    }
    let cursor = page_cursor(get(data, "max_cursor"), has_more, false)?;
    let mut items = Vec::with_capacity(list.len());
    for value in list {
        items.push(parse_work(value)?);
    }
    Ok(json!({
        "items": items,
        "cursor": cursor,
        "hasMore": has_more,
    }))
}

pub fn parse_identity(data: &Value) -> Result<Value, AppError> {
    let user = object_field(obj(data), "user");
    let sec_uid = match user.get("sec_uid") {
        Some(Value::String(s)) if valid_sec_uid(s) => s.clone(),
        _ => {
            return Err(AppError::new(
                "AUTH_REQUIRED",
                "尚未取得登录身份，请在抖音窗口完成登录后重新核验。",
            )
            .with_rule("payload.identity"))
        }
    };
    let avatar = first(object_field(user, "avatar_thumb").get("url_list"));
    Ok(json!({
        "remoteId": sec_uid,
        "nickname": js_text(user.get("nickname").unwrap_or(&Value::Null)),
        "avatarUrl": avatar,
    }))
}

fn collect_items_and_skipped(list: &[Value]) -> Result<(Vec<Value>, Vec<Value>), AppError> {
    let mut items = Vec::new();
    let mut skipped = Vec::new();
    for (position, value) in list.iter().enumerate() {
        match parse_work(value) {
            Ok(work) => items.push(work),
            Err(error) => {
                if error.code != "INVALID_RESPONSE" {
                    return Err(error);
                }
                let id = get(value, "aweme_id");
                let mut entry = Map::new();
                entry.insert("position".into(), json!(position + 1));
                if let Some(Value::String(id_str)) = id {
                    if digits_1_30(id_str) {
                        entry.insert("workId".into(), Value::String(id_str.clone()));
                    }
                }
                skipped.push(Value::Object(entry));
            }
        }
    }
    Ok((items, skipped))
}

pub fn parse_favorites_page(data: &Value, allow_empty: bool) -> Result<Value, AppError> {
    assert_business_response(data, &ResponseContext::new(Operation::Favorites))?;
    let list = collection_list(data, "aweme_list", "收藏作品")?;
    let has_more_value = get(data, "has_more");
    if !is_one_marker(has_more_value) && !is_zero_marker(has_more_value) {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "收藏接口缺少可信的分页结束标记。",
        ));
    }
    let has_more = is_one_marker(has_more_value);
    let cursor_source = field_or(obj(data), "cursor", "max_cursor");
    let cursor = page_cursor(cursor_source, has_more, true)?;
    if has_more && list.is_empty() && !allow_empty {
        return Err(AppError::new(
            "EMPTY_PAGE",
            "收藏返回空列表但仍标记更多，断点未推进。",
        ));
    }
    let (items, skipped) = collect_items_and_skipped(list)?;
    Ok(json!({
        "items": items,
        "cursor": cursor,
        "hasMore": has_more,
        "skipped": skipped,
        "received": list.len(),
    }))
}

pub fn parse_favorite_folders(data: &Value, allow_empty: bool) -> Result<Value, AppError> {
    assert_business_response(data, &ResponseContext::new(Operation::Folders))?;
    let has_more_value = get(data, "has_more");
    if !is_one_marker(has_more_value) && !is_zero_marker(has_more_value) {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "收藏夹接口缺少可信的列表或结束标记。",
        ));
    }
    let list = collection_list(data, "collects_list", "收藏夹")?;
    let has_more = is_one_marker(has_more_value);
    if has_more && list.is_empty() && !allow_empty {
        return Err(AppError::new(
            "EMPTY_PAGE",
            "收藏夹返回空列表但仍标记更多，断点未推进。",
        ));
    }
    let mut folders = Vec::with_capacity(list.len());
    for value in list {
        match parse_favorite_folder(value) {
            Ok(folder) => folders.push(folder),
            Err(_) => {
                return Err(AppError::new(
                    "UPSTREAM_CHANGED",
                    "收藏夹列表存在缺失或无效的收藏夹标识，原有分类保留。",
                ))
            }
        }
    }
    let cursor_source = field_or(obj(data), "cursor", "max_cursor");
    let cursor = page_cursor(cursor_source, has_more, true)?;
    Ok(json!({
        "folders": folders,
        "cursor": cursor,
        "hasMore": has_more,
    }))
}

pub fn parse_mix_page(data: &Value, mix_id: &str, allow_empty: bool) -> Result<Value, AppError> {
    assert_business_response(data, &ResponseContext::new(Operation::MixItems))?;
    let list = collection_list(data, "aweme_list", "合集作品")?;
    let has_more_value = get(data, "has_more");
    if !is_one_marker(has_more_value) && !is_zero_marker(has_more_value) {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "合集接口缺少可信的分页结束标记。",
        ));
    }
    let has_more = is_one_marker(has_more_value);
    let cursor_source = field_or(obj(data), "cursor", "max_cursor");
    let cursor = page_cursor(cursor_source, has_more, true)?;
    if has_more && list.is_empty() && !allow_empty {
        return Err(AppError::new(
            "EMPTY_PAGE",
            "合集返回空列表但仍标记更多，进度未推进。",
        ));
    }
    let info = object_field(obj(data), "mix_info");
    let info_id = if is_nullish(info.get("mix_id")) {
        String::new()
    } else {
        js_string(info.get("mix_id").unwrap())
    };
    if !info_id.is_empty() && !digits_1_30(&info_id) {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "合集接口返回了无效的合集标识。",
        ));
    }
    if !info_id.is_empty() && info_id != mix_id {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "合集接口返回的合集与请求的合集不一致。",
        ));
    }
    let mut name = text_field(info, &["mix_name", "name", "title"])
        .trim()
        .to_string();
    let mut author = js_text(
        object_field(info, "author")
            .get("nickname")
            .unwrap_or(&Value::Null),
    )
    .trim()
    .to_string();
    if name.is_empty() || author.is_empty() {
        for entry in list.iter().take(5) {
            let item_info = object_field(obj(entry), "mix_info");
            let item_id = if is_nullish(item_info.get("mix_id")) {
                String::new()
            } else {
                js_string(item_info.get("mix_id").unwrap())
            };
            if !item_id.is_empty() && item_id != mix_id {
                continue;
            }
            if name.is_empty() {
                name = text_field(item_info, &["mix_name", "name", "title"])
                    .trim()
                    .to_string();
            }
            if author.is_empty() {
                author = js_text(
                    object_field(item_info, "author")
                        .get("nickname")
                        .unwrap_or(&Value::Null),
                )
                .trim()
                .to_string();
            }
            if !name.is_empty() && !author.is_empty() {
                break;
            }
        }
    }
    let mix = if !info_id.is_empty() || !name.is_empty() || !author.is_empty() {
        json!({
            "id": if info_id.is_empty() { mix_id } else { info_id.as_str() },
            "name": slice16(&name, 200),
            "author": slice16(&author, 500),
        })
    } else {
        Value::Null
    };
    let (items, skipped) = collect_items_and_skipped(list)?;
    Ok(json!({
        "mix": mix,
        "items": items,
        "cursor": cursor,
        "hasMore": has_more,
        "skipped": skipped,
        "received": list.len(),
    }))
}

pub fn parse_work_mix(data: &Value, work_id: &str) -> Result<Value, AppError> {
    assert_detail_response(data, work_id)?;
    let detail = object_field(obj(data), "aweme_detail");
    let info = match detail.get("mix_info").filter(|v| !v.is_null()) {
        Some(v) => obj(v),
        None => match detail.get("mixInfo").filter(|v| !v.is_null()) {
            Some(v) => obj(v),
            None => empty_map(),
        },
    };
    let info_id = if is_nullish(info.get("mix_id")) {
        String::new()
    } else {
        js_string(info.get("mix_id").unwrap())
    };
    if info_id.len() < 8 || info_id.len() > 30 || !is_digits(&info_id) {
        return Ok(Value::Null);
    }
    let name = text_field(info, &["mix_name", "mixName", "name", "title"])
        .trim()
        .to_string();
    let author = js_text(
        object_field(info, "author")
            .get("nickname")
            .unwrap_or(&Value::Null),
    )
    .trim()
    .to_string();
    Ok(json!({
        "id": info_id,
        "name": slice16(&name, 200),
        "author": slice16(&author, 500),
    }))
}

pub fn parse_mix_list(data: &Value, allow_empty: bool) -> Result<Value, AppError> {
    assert_business_response(data, &ResponseContext::new(Operation::MixList))?;
    let has_more_value = get(data, "has_more");
    if !is_one_marker(has_more_value) && !is_zero_marker(has_more_value) {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "收藏合集接口缺少可信的列表或结束标记。",
        ));
    }
    let list = collection_list(data, "mix_infos", "合集")?;
    let has_more = is_one_marker(has_more_value);
    if has_more && list.is_empty() && !allow_empty {
        return Err(AppError::new(
            "EMPTY_PAGE",
            "收藏合集返回空列表但仍标记更多，断点未推进。",
        ));
    }
    let mut mixes = Vec::new();
    let mut seen = HashSet::new();
    for value in list {
        let row = obj(value);
        let raw = row.get("mix_id");
        let mix_id = match raw {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(_)) => match js_safe_int(raw.unwrap()) {
                Some(n) if n > 0 => n.to_string(),
                _ => String::new(),
            },
            _ => String::new(),
        };
        if !digits_1_30(&mix_id) || !seen.insert(mix_id.clone()) {
            continue;
        }
        let statis = object_field(row, "statis");
        let raw_title = text_field(row, &["mix_name", "name", "title"])
            .trim()
            .to_string();
        let title = if !raw_title.is_empty() {
            slice16(&raw_title, 200)
        } else {
            let tail: String = {
                let chars: Vec<char> = mix_id.chars().collect();
                let start = chars.len().saturating_sub(6);
                chars[start..].iter().collect()
            };
            slice16(&format!("合集 {tail}"), 200)
        };
        let author = slice16(
            js_text(
                object_field(row, "author")
                    .get("nickname")
                    .unwrap_or(&Value::Null),
            )
            .trim(),
            500,
        );
        let cover = first(object_field(row, "cover_url").get("url_list"));
        mixes.push(json!({
            "mixId": mix_id,
            "title": title,
            "author": author,
            "coverUrl": cover,
            "episodeCount": non_negative_count(statis.get("updated_to_episode")),
            "playCount": non_negative_count(statis.get("play_vv")),
        }));
    }
    let cursor_source = field_or(obj(data), "cursor", "max_cursor");
    let cursor = page_cursor(cursor_source, has_more, true)?;
    Ok(json!({
        "mixes": mixes,
        "cursor": cursor,
        "hasMore": has_more,
    }))
}

fn danmaku_info(value: &Map<String, Value>, video: &Map<String, Value>) -> Value {
    let control = object_field(value, "danmaku_control");
    let token = match value.get("authentication_token") {
        Some(Value::String(s)) => s.trim().to_string(),
        _ => String::new(),
    };
    if token.is_empty() || token.encode_utf16().count() > 4096 {
        return Value::Null;
    }
    let enabled = in_list(
        control.get("enable_danmaku"),
        &[json!(true), json!(1), json!("1")],
    );
    json!({
        "count": non_negative_count(control.get("danmaku_cnt")),
        "enabled": enabled,
        "token": token,
        "durationMs": platform_duration(video.get("duration")),
    })
}

pub fn parse_danmaku(data: &Value, work_id: &str, start: i64, end: i64) -> Result<Value, AppError> {
    let rows_value = get(data, "danmaku_list");
    let rows: Vec<&Value> = match rows_value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.iter().collect(),
        Some(_) => {
            return Err(
                AppError::new("UPSTREAM_CHANGED", "弹幕接口缺少有效的弹幕数组。")
                    .with_rule("payload.schema"),
            )
        }
    };
    let mut items = OrderedMap::new();
    for value in rows {
        let row = obj(value);
        if let Some(item_id) = row.get("item_id") {
            if !item_id.is_null() && js_string(item_id) != work_id {
                return Err(
                    AppError::new("INVALID_RESPONSE", "弹幕与当前作品不一致，请重试。")
                        .with_rule("payload.target_mismatch"),
                );
            }
        }
        let time_ms = match row.get("offset_time") {
            Some(Value::Number(_)) => js_number(row.get("offset_time").unwrap()),
            Some(Value::String(s)) if is_digits(s) => s.parse::<f64>().ok(),
            _ => None,
        };
        let time_ms = match time_ms {
            Some(t) if is_safe_integer_f64(t) && t >= 0.0 => t as i64,
            _ => continue,
        };
        let label = slice16(
            &js_text(row.get("text").unwrap_or(&Value::Null))
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            200,
        );
        if label.is_empty() {
            continue;
        }
        let mut id = row.get("danmaku_id").map(js_text).unwrap_or_default();
        if id.is_empty() {
            id = format!("{time_ms}-{}", items.len());
        }
        let extra = object_field(row, "extra");
        let color = danmaku_color(extra.get("style_list"));
        items.set(
            id.clone(),
            json!({
                "id": id,
                "timeMs": time_ms.min(end),
                "text": label,
                "color": color,
            }),
        );
    }
    let mut list = items.into_values();
    list.sort_by_key(|v| v["timeMs"].as_i64().unwrap_or(0));
    Ok(json!({
        "items": list,
        "start": start,
        "end": end,
        "total": non_negative_count(get(data, "total")),
    }))
}

fn parse_chapters(value: Option<&Value>, duration_ms: i64) -> Vec<Value> {
    let Some(Value::Array(chapters)) = value else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out: Vec<(i64, Value)> = Vec::new();
    for candidate in chapters {
        let row = obj(candidate);
        let time_ms = match row.get("timestamp") {
            Some(Value::Number(_)) => js_number(row.get("timestamp").unwrap()),
            Some(Value::String(s)) if is_digits(s) => s.parse::<f64>().ok(),
            _ => None,
        };
        let time_ms = match time_ms {
            Some(t) if is_safe_integer_f64(t) && t >= 0.0 => t as i64,
            _ => continue,
        };
        if duration_ms > 0 && time_ms >= duration_ms {
            continue;
        }
        let title = slice16(
            &text_field(row, &["desc", "title", "name"])
                .trim()
                .to_string(),
            200,
        );
        let detail = slice16(
            &js_text(row.get("detail").unwrap_or(&Value::Null)).trim(),
            2000,
        );
        if title.is_empty() || !seen.insert(time_ms) {
            continue;
        }
        out.push((
            time_ms,
            json!({ "timeMs": time_ms, "title": title, "detail": detail }),
        ));
    }
    out.sort_by_key(|(time, _)| *time);
    out.into_iter().map(|(_, v)| v).collect()
}

fn article_caption(value: &Value) -> String {
    let outer = obj(value);
    let article = json_object(field_or(outer, "article_info", "articleInfo"));
    let content = json_object(article.get("article_content"));
    let raw = {
        let map = &content;
        if let Some(v) = map.get("markdown").filter(|v| !v.is_null()) {
            js_text(v)
        } else if let Some(v) = map.get("content").filter(|v| !v.is_null()) {
            js_text(v)
        } else if let Some(v) = map.get("text").filter(|v| !v.is_null()) {
            js_text(v)
        } else {
            String::new()
        }
    };
    slice16(&raw.replace("\r\n", "\n").trim().to_string(), 20_000)
}

pub fn parse_media(data: &Value) -> Result<Value, AppError> {
    let detail_value = match get(data, "aweme_detail") {
        Some(v) if truthy(v) => v,
        _ => {
            return Err(AppError::new(
                "WORK_UNAVAILABLE",
                "暂时无法取得作品详情，可能需要验证或作品已不可访问。",
            ))
        }
    };
    let value = obj(detail_value);
    let video = object_field(value, "video");
    let music = object_field(value, "music");
    let mut videos: Vec<String> = Vec::new();
    {
        let mut push_urls = |list: Vec<String>| {
            for url in list {
                if !videos.contains(&url) {
                    videos.push(url);
                }
            }
        };
        push_urls(urls(
            video
                .get("play_addr_h264")
                .and_then(|v| get(v, "url_list"))
                .unwrap_or(&Value::Null),
        ));
        if let Some(Value::Array(rates)) = video.get("bit_rate") {
            for rate in rates {
                let rate_obj = obj(rate);
                let gear = js_text(rate_obj.get("gear_name").unwrap_or(&Value::Null));
                let lower = gear.to_ascii_lowercase();
                if lower.contains("bytevc1") || lower.contains("h265") || lower.contains("hevc") {
                    continue;
                }
                push_urls(urls(
                    rate_obj
                        .get("play_addr")
                        .and_then(|v| get(v, "url_list"))
                        .unwrap_or(&Value::Null),
                ));
            }
        }
        push_urls(urls(
            video
                .get("play_addr")
                .and_then(|v| get(v, "url_list"))
                .unwrap_or(&Value::Null),
        ));
    }
    videos.truncate(12);

    let image_list: Vec<Value> = match value.get("images") {
        Some(Value::Array(items)) => items.clone(),
        _ => Vec::new(),
    };
    let mut images = Vec::with_capacity(image_list.len());
    for image in &image_list {
        let url = image_cover(image).ok_or_else(|| {
            AppError::new(
                "INVALID_RESPONSE",
                "图集存在无法识别的图片地址，未打乱原图顺序。",
            )
        })?;
        let img = obj(image);
        let live_url = img
            .get("video")
            .and_then(|v| get(v, "play_addr"))
            .and_then(|v| get(v, "url_list"))
            .and_then(first_safe_url)
            .or_else(|| {
                img.get("live_image")
                    .and_then(|v| get(v, "url_list"))
                    .and_then(first_safe_url)
            })
            .or_else(|| {
                img.get("video")
                    .and_then(|v| get(v, "url_list"))
                    .and_then(first_safe_url)
            })
            .or_else(|| {
                img.get("urls")
                    .and_then(|v| v.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|first| get(first, "url_list"))
                    .and_then(first_safe_url)
            });
        images.push(json!({ "url": url, "liveUrl": live_url }));
    }
    let background = first_safe_url_opt(music.get("play_url").and_then(|v| get(v, "url_list")))
        .or_else(|| first_safe_url_opt(music.get("url_list")))
        .or_else(|| {
            first_safe_url_opt(
                music
                    .get("matched_pgc_sound")
                    .and_then(|v| get(v, "play_url"))
                    .and_then(|v| get(v, "url_list")),
            )
        })
        .or_else(|| {
            if !images.is_empty() {
                first_safe_url_opt(video.get("play_addr").and_then(|v| get(v, "url_list")))
                    .or_else(|| videos.first().cloned())
            } else {
                None
            }
        });
    let work = parse_work(detail_value)?;
    let duration_ms = work["durationMs"].as_i64().unwrap_or(0);
    let chapters = parse_chapters(value.get("chapter_list"), duration_ms);
    let chapter_overview = slice16(
        &js_text(value.get("chapter_abstract").unwrap_or(&Value::Null))
            .trim()
            .to_string(),
        2000,
    );
    let caption = article_caption(detail_value);
    let mut out = Map::new();
    out.insert("work".into(), work);
    if !caption.is_empty() {
        out.insert("caption".into(), Value::String(caption));
    }
    out.insert(
        "videos".into(),
        Value::Array(videos.into_iter().map(Value::String).collect()),
    );
    out.insert("images".into(), Value::Array(images));
    out.insert(
        "music".into(),
        background.map(Value::String).unwrap_or(Value::Null),
    );
    if !chapters.is_empty() {
        out.insert("chapters".into(), Value::Array(chapters));
    }
    if !chapter_overview.is_empty() {
        out.insert("chapterOverview".into(), Value::String(chapter_overview));
    }
    out.insert("danmaku".into(), danmaku_info(value, video));
    Ok(Value::Object(out))
}

/// `safeMediaUrl(value)` exposed for callers that need the value-list helper.
pub fn safe_media_url_value(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => mylike_core::safe_media_url(s),
        _ => None,
    }
}

#[allow(dead_code)]
fn _keep_helpers_used() {
    let _ = content_read;
}
