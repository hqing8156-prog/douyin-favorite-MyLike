//! `douyin/response-summary.ts`: bounded runtime-event summaries of raw responses.

use crate::json::{get, js_number_string, js_safe_int, js_string, json_parse, truthy};
use crate::page_request::Operation;
use crate::response_policy::{
    assert_business_response, failure_response_type, failure_rule, ResponseContext,
};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

fn html_like(body: &str) -> bool {
    let bytes: Vec<u8> = body.bytes().take(500).collect();
    let head = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
    head.contains("<html") || head.contains("<!doctype")
}

fn field_type(value: Option<&Value>) -> String {
    match value {
        None => "缺失".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Array(items)) => format!("数组({})", items.len()),
        Some(Value::String(_)) => "string".to_string(),
        Some(Value::Number(_)) => "number".to_string(),
        Some(Value::Bool(_)) => "boolean".to_string(),
        Some(Value::Object(_)) => "object".to_string(),
    }
}

fn in_strict(value: Option<&Value>, expected: &[Value]) -> bool {
    value
        .map(|v| expected.iter().any(|e| e == v))
        .unwrap_or(false)
}

fn is_terminal_has_more(value: Option<&Value>) -> bool {
    in_strict(value, &[json!(0), json!(false), json!("0")])
}

fn is_collection(operation: &str) -> bool {
    ["favorites", "folders", "folderItems", "mixList", "mixItems"].contains(&operation)
}

pub fn response_summary(body: &str, status: i64, operation: Option<&str>) -> Value {
    if body.encode_utf16().count() > 16 * 1024 * 1024 {
        return json!({ "responseType": "oversized", "rule": "body.oversized" });
    }
    if !(200..300).contains(&status) {
        let rule = if status == 401 || status == 403 {
            "http.auth"
        } else if status == 429 {
            "http.rate_limit"
        } else {
            "http.error"
        };
        return json!({ "responseType": "http-error", "rule": rule });
    }
    if body.trim().is_empty() {
        return json!({ "responseType": "empty-body", "rule": "body.empty" });
    }
    if html_like(body) {
        return json!({ "responseType": "html", "rule": "body.html" });
    }
    let data = match json_parse(body) {
        Ok(v) => v,
        Err(_) => return json!({ "responseType": "invalid-json", "rule": "body.invalid_json" }),
    };
    if !data.is_object() {
        return json!({ "responseType": "json", "rule": "payload.invalid_type" });
    }
    let map = data.as_object().unwrap();
    if map.is_empty() {
        return json!({ "responseType": "empty-body", "rule": "payload.empty_object" });
    }
    // Only small numeric status codes are retained, never platform messages.
    let raw_code = match map.get("status_code") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(_)) if js_safe_int(map.get("status_code").unwrap()).is_some() => {
            js_string(map.get("status_code").unwrap())
        }
        _ => String::new(),
    };
    static PLATFORM_CODE_RE: OnceLock<Regex> = OnceLock::new();
    let platform_code = if PLATFORM_CODE_RE
        .get_or_init(|| Regex::new(r"^-?\d{1,12}$").unwrap())
        .is_match(&raw_code)
    {
        Some(raw_code.clone())
    } else {
        None
    };
    let operation = operation.unwrap_or("");
    let items_key = match operation {
        "comments" | "commentReplies" => "comments",
        "danmaku" => "danmaku_list",
        "folders" => "collects_list",
        "mixList" => "mix_infos",
        _ => "aweme_list",
    };
    let items: Option<&Value> = map.get(items_key);
    let shape = if is_collection(operation) {
        let shape_field = if operation == "folders" {
            "collects_list"
        } else if operation == "mixList" {
            "mix_infos"
        } else {
            "aweme_list"
        };
        let has_more_value = map.get("has_more");
        let valid_has_more = in_strict(
            has_more_value,
            &[
                json!(0),
                json!(1),
                json!(false),
                json!(true),
                json!("0"),
                json!("1"),
            ],
        );
        let has_more_display = if valid_has_more {
            js_string(has_more_value.unwrap())
        } else {
            field_type(has_more_value)
        };
        let status_display = match map.get("status_code") {
            Some(v) if js_string(v) == "0" => "0".to_string(),
            other => field_type(other),
        };
        Some(format!(
            "{shape_field}={}；has_more={has_more_display}；status_code={status_display}",
            field_type(map.get(shape_field))
        ))
    } else {
        None
    };
    let context = ResponseContext {
        operation: Operation::parse(operation),
        work_id: None,
        action: None,
    };
    if let Err(error) = assert_business_response(&data, &context) {
        let mut out = Map::new();
        out.insert(
            "responseType".into(),
            Value::String(
                failure_response_type(Some(error.code))
                    .unwrap_or("api-error")
                    .to_string(),
            ),
        );
        if let Some(rule) = failure_rule(&error) {
            out.insert("rule".into(), Value::String(rule.to_string()));
        }
        if let Some(code) = platform_code {
            out.insert("platformCode".into(), Value::String(code));
        }
        if let Some(shape) = shape {
            out.insert("shape".into(), Value::String(shape));
        }
        return Value::Object(out);
    }
    if items.is_none_or_null()
        && is_collection(operation)
        && map
            .get("status_code")
            .map(|v| js_string(v) == "0")
            .unwrap_or(false)
        && is_terminal_has_more(map.get("has_more"))
    {
        let mut out = Map::new();
        out.insert("responseType".into(), Value::String("terminal-list".into()));
        out.insert("count".into(), json!(0));
        if let Some(shape) = shape {
            out.insert("shape".into(), Value::String(shape));
        }
        return Value::Object(out);
    }
    if let Some(Value::Array(items)) = items {
        let response_type = if is_terminal_has_more(map.get("has_more")) {
            "terminal-list"
        } else if !items.is_empty() {
            "list"
        } else {
            "empty-list"
        };
        let mut out = Map::new();
        out.insert(
            "responseType".into(),
            Value::String(response_type.to_string()),
        );
        out.insert("count".into(), json!(items.len()));
        if let Some(shape) = shape {
            out.insert("shape".into(), Value::String(shape));
        }
        return Value::Object(out);
    }
    let mut out = Map::new();
    out.insert(
        "responseType".into(),
        Value::String(
            if get(&data, "user").map(truthy).unwrap_or(false) {
                "identity"
            } else {
                "json"
            }
            .to_string(),
        ),
    );
    if let Some(shape) = shape {
        out.insert("shape".into(), Value::String(shape));
    }
    Value::Object(out)
}

trait IsNoneOrNull {
    fn is_none_or_null(&self) -> bool;
}
impl IsNoneOrNull for Option<&Value> {
    fn is_none_or_null(&self) -> bool {
        match self {
            None => true,
            Some(Value::Null) => true,
            Some(_) => false,
        }
    }
}

#[allow(dead_code)]
fn _keep_used() {
    let _ = js_number_string;
}
