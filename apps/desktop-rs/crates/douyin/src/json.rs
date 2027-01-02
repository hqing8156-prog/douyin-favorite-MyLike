//! JSON helpers matching the TypeScript side's `json-bigint` configuration
//! (`storeAsString: true, protoAction: 'error', constructorAction: 'error'`).
//!
//! `json-bigint` turns every numeric token longer than 15 characters into the
//! raw token string and keeps shorter tokens as JavaScript numbers. The same
//! normalization is applied here with `serde_json`'s `arbitrary_precision`
//! feature so 64-bit work ids, cursors and `collects_id` never pass through
//! `f64` or lose digits.

use serde_json::{Map, Number, Value};
use std::sync::OnceLock;

pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// Normalize a parsed `serde_json::Value` into the shape `json-bigint`
/// produces for the TS source: numeric tokens longer than 15 characters become
/// strings, shorter tokens are converted to JavaScript `number` values.
pub fn normalize_big_numbers(value: Value) -> Value {
    match value {
        Value::Number(number) => {
            let raw = number.to_string();
            if raw.len() > 15 {
                Value::String(raw)
            } else {
                match raw.parse::<f64>() {
                    Ok(f) if f.is_finite() => number_from_f64(f),
                    _ => Value::Number(number),
                }
            }
        }
        Value::Array(items) => Value::Array(items.into_iter().map(normalize_big_numbers).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(key, item)| (key, normalize_big_numbers(item)))
                .collect(),
        ),
        other => other,
    }
}

/// Convert a finite `f64` into a JSON number the way a JS number serializes.
pub fn number_from_f64(f: f64) -> Value {
    if f == 0.0 {
        return Value::Number(Number::from(0i64));
    }
    if f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER as f64 {
        return Value::Number(Number::from(f as i64));
    }
    Number::from_f64(f)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

/// Parse JSON using the same big-integer rules as TS `JSONbig.parse`.
pub fn jsonbig_parse(text: &str) -> Result<Value, ()> {
    let parsed: Value = serde_json::from_str(text).map_err(|_| ())?;
    Ok(normalize_big_numbers(parsed))
}

/// Parse JSON without big-integer string conversion (TS native `JSON.parse`),
/// still keeping exact integer tokens thanks to `arbitrary_precision`.
pub fn json_parse(text: &str) -> Result<Value, ()> {
    serde_json::from_str(text).map_err(|_| ())
}

static EMPTY_MAP: OnceLock<Map<String, Value>> = OnceLock::new();

/// TS `object(value)`: returns the value when it is a plain object, else `{}`.
pub fn obj(value: &Value) -> &Map<String, Value> {
    value
        .as_object()
        .unwrap_or_else(|| EMPTY_MAP.get_or_init(Map::new))
}

/// Shorthand for `value?.field` on a possibly non-object value.
pub fn get<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.as_object().and_then(|map| map.get(key))
}

pub fn get_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    get(value, key).and_then(Value::as_str)
}

pub fn is_nullish(value: Option<&Value>) -> bool {
    match value {
        None => true,
        Some(Value::Null) => true,
        Some(_) => false,
    }
}

/// JS `String(value)` for the value shapes seen on platform responses.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(number) => js_number_string(number),
        Value::Bool(true) => "true".to_string(),
        Value::Bool(false) => "false".to_string(),
        Value::Null => "null".to_string(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_string(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

pub fn js_number_string(number: &Number) -> String {
    let raw = number.to_string();
    if !raw.contains('.') && !raw.contains('e') && !raw.contains('E') {
        if raw == "-0" {
            return "0".to_string();
        }
        return raw;
    }
    match number.as_f64() {
        Some(f) => js_number_f64(f),
        None => raw,
    }
}

pub fn js_number_f64(f: f64) -> String {
    if !f.is_finite() {
        return if f.is_nan() {
            "NaN".into()
        } else if f > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    if f == 0.0 {
        return "0".to_string();
    }
    if f.fract() == 0.0 && f.abs() < 1e21 {
        return format!("{f:.0}");
    }
    let s = format!("{f}");
    s
}

/// TS `typeof value === 'number'` value (JS numbers are f64).
pub fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => {
            let raw = number.to_string();
            if raw.len() > 15 {
                // Normalized values should not have long numeric tokens, but if
                // they do (raw JSON.parse path), treat them as the JS number.
                raw.parse::<f64>().ok()
            } else {
                number.as_f64().or_else(|| raw.parse::<f64>().ok())
            }
        }
        _ => None,
    }
}

/// TS `typeof value === 'number' && Number.isSafeInteger(value)`.
pub fn js_safe_int(value: &Value) -> Option<i64> {
    let f = js_number(value)?;
    if !f.is_finite() || f.fract() != 0.0 || f.abs() > MAX_SAFE_INTEGER as f64 {
        return None;
    }
    Some(f as i64)
}

/// TS `!!value`.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => js_number(&Value::Number(n.clone()))
            .map(|f| f != 0.0)
            .unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `response-policy.ts` `nonempty`.
pub fn nonempty(value: &Value) -> bool {
    match value {
        Value::String(s) => !s.trim().is_empty(),
        Value::Object(map) => !map.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Bool(b) => *b,
        Value::Number(_) => js_number(value).map(|f| f != 0.0).unwrap_or(true),
        Value::Null => false,
    }
}

/// JS `.slice(0, n)` counts UTF-16 code units.
pub fn slice16(value: &str, max_units: usize) -> String {
    let units: Vec<u16> = value.encode_utf16().collect();
    if units.len() <= max_units {
        return value.to_string();
    }
    let mut sliced = String::new();
    for ch in char::decode_utf16(units[..max_units].iter().copied()) {
        match ch {
            Ok(c) => sliced.push(c),
            Err(_) => sliced.push(char::REPLACEMENT_CHARACTER),
        }
    }
    sliced
}

/// TS `text(value)` from `parse.ts`.
pub fn js_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(js_text)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(""),
        Value::Object(map) => {
            for key in ["text", "content", "title", "desc"] {
                if let Some(item) = map.get(key) {
                    if !item.is_null() {
                        return js_text(item);
                    }
                }
            }
            String::new()
        }
        _ => String::new(),
    }
}

/// Optional variant of [`js_text`] accepting `None` as nullish.
pub fn js_text_opt(value: Option<&Value>) -> String {
    match value {
        Some(v) => js_text(v),
        None => String::new(),
    }
}

/// `urls(value)` in `parse.ts`: filter to safe media URLs and de-duplicate in order.
pub fn safe_urls(value: &Value) -> Vec<String> {
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if let Value::String(text) = item {
            if let Some(url) = mylike_core::safe_media_url(text) {
                if seen.insert(url.clone()) {
                    out.push(url);
                }
            }
        }
    }
    out
}

pub fn first_safe_url(value: &Value) -> Option<String> {
    safe_urls(value).into_iter().next()
}

pub fn first_safe_url_opt(value: Option<&Value>) -> Option<String> {
    value.and_then(first_safe_url)
}

/// JS `arr.flatMap(...)` helper for values that may be objects or arrays.
pub fn flatten_values(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(items) => items.iter().collect(),
        _ => vec![value],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn big_integer_tokens_become_strings_like_json_bigint() {
        let parsed = jsonbig_parse(
            r#"{"a":123,"b":9007199254740993999,"c":1234567890123456,"d":999999999999999,"e":1.5,"f":1.0}"#,
        )
        .unwrap();
        assert_eq!(parsed["a"], json!(123));
        assert_eq!(parsed["b"], json!("9007199254740993999"));
        assert_eq!(parsed["c"], json!("1234567890123456"));
        assert_eq!(parsed["d"], json!(999999999999999i64));
        assert_eq!(parsed["e"], json!(1.5));
        assert_eq!(parsed["f"], json!(1));
    }

    #[test]
    fn text_matches_ts_recursive_helper() {
        assert_eq!(js_text(&json!("hi")), "hi");
        assert_eq!(js_text(&json!([{ "text": "a" }, { "text": "b" }])), "ab");
        assert_eq!(js_text(&json!({ "desc": "d" })), "d");
        assert_eq!(js_text(&json!(123)), "");
        assert_eq!(slice16("abcdef", 3), "abc");
    }
}
