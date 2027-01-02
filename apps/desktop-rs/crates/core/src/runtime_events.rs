//! Runtime event schema, category classification and history compaction
//! (`shared/runtime-events.ts` + `storage/runtime-events.ts`).

use serde_json::{json, Map, Value};

pub const RESPONSE_RULES: &[&str] = &[
    "http.auth",
    "http.rate_limit",
    "http.error",
    "body.empty",
    "body.html",
    "body.invalid_json",
    "body.oversized",
    "envelope.verification",
    "envelope.risk_code",
    "envelope.business_code",
    "envelope.rejected",
    "payload.empty_object",
    "payload.bare_envelope",
    "payload.invalid_type",
    "payload.schema",
    "payload.target_mismatch",
    "payload.explained_absence",
    "payload.unexplained_absence",
    "payload.favorite_state",
    "payload.identity",
    "page.login",
    "page.challenge",
    "page.not_ready",
    "page.changed",
    "page.crashed",
    "transport.timeout",
    "transport.network",
    "request.mismatch",
];

const KINDS: &[&str] = &["request", "task", "auth", "engine"];
const REPEAT_WINDOW: i64 = 5 * 60_000;

pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, b) in bytes.iter().enumerate() {
        match i {
            8 | 13 | 18 | 23 => {
                if *b != b'-' {
                    return false;
                }
            }
            _ => {
                if !b.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

fn is_platform_code(value: &str) -> bool {
    let rest = value.strip_prefix('-').unwrap_or(value);
    (1..=12).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_digit())
}

/// `runtimeEventSchema.parse(input)` — strips unknown keys, validates ranges.
/// Returns `None` on any validation failure (zod throws in TS).
pub fn parse_runtime_event(input: &Value) -> Option<Value> {
    let obj = input.as_object()?;
    let id = obj.get("id")?.as_str()?;
    if !is_uuid(id) {
        return None;
    }
    let time = obj.get("time")?;
    let time_int = time.as_i64()?;
    if time_int < 0 || time.as_f64() != Some(time_int as f64) {
        return None;
    }
    let kind = obj.get("kind")?.as_str()?;
    if !KINDS.contains(&kind) {
        return None;
    }
    let message = obj.get("message")?.as_str()?;
    if message.chars().count() > 600 {
        return None;
    }
    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("time".into(), json!(time_int));
    out.insert("kind".into(), json!(kind));
    out.insert("message".into(), json!(message));

    if let Some(v) = obj.get("operation") {
        let s = v.as_str()?;
        if s.chars().count() > 40 {
            return None;
        }
        out.insert("operation".into(), json!(s));
    }
    if let Some(v) = obj.get("responseType") {
        let s = v.as_str()?;
        if s.chars().count() > 40 {
            return None;
        }
        out.insert("responseType".into(), json!(s));
    }
    if let Some(v) = obj.get("status") {
        let n = v.as_i64()?;
        if v.as_f64() != Some(n as f64) {
            return None;
        }
        out.insert("status".into(), json!(n));
    }
    if let Some(v) = obj.get("code") {
        let s = v.as_str()?;
        if s.chars().count() > 60 {
            return None;
        }
        out.insert("code".into(), json!(s));
    }
    for (field, max) in [("durationMs", i64::MAX), ("count", i64::MAX)] {
        if let Some(v) = obj.get(field) {
            let n = v.as_i64()?;
            if v.as_f64() != Some(n as f64) || n < 0 || n > max {
                return None;
            }
            out.insert(field.into(), json!(n));
        }
    }
    if let Some(v) = obj.get("shape") {
        let s = v.as_str()?;
        if s.chars().count() > 250 {
            return None;
        }
        out.insert("shape".into(), json!(s));
    }
    if let Some(v) = obj.get("rule") {
        let s = v.as_str()?;
        if !RESPONSE_RULES.contains(&s) {
            return None;
        }
        out.insert("rule".into(), json!(s));
    }
    if let Some(v) = obj.get("platformCode") {
        let s = v.as_str()?;
        if !is_platform_code(s) {
            return None;
        }
        out.insert("platformCode".into(), json!(s));
    }
    Some(Value::Object(out))
}

/// `runtimeEventCategory(event)`.
pub fn runtime_event_category(event: &Value) -> Option<&'static str> {
    let kind = event.get("kind").and_then(Value::as_str).unwrap_or("");
    let code = event.get("code").and_then(Value::as_str).unwrap_or("");
    let message = event.get("message").and_then(Value::as_str).unwrap_or("");
    let operation = event.get("operation").and_then(Value::as_str).unwrap_or("");
    if [
        "CANCELLED",
        "LOGIN_PENDING",
        "EMPTY_PAGE_PROBE",
        "INVALID_ITEMS",
        "CONTENT_UNAVAILABLE",
        "ITEM_SKIPPED",
    ]
    .contains(&code)
        || (kind != "task" && code == "PAGE_CHANGED")
        || (kind == "auth"
            && [
                "AUTH_REQUIRED",
                "VERIFICATION_REQUIRED",
                "RATE_LIMITED",
                "API_REJECTED",
                "UPSTREAM_RISK_CONTROL",
            ]
            .contains(&code))
        || (kind == "request" && operation == "self" && code == "AUTH_REQUIRED")
        || (kind == "task"
            && (message.starts_with("喜欢采集暂缓 ") && message.ends_with("秒后重试同一断点")
                || message.starts_with("收藏页面尚未就绪，将恢复 SDK 页面后复查一次")))
    {
        // Second legacy retry notice pattern: /^(喜欢采集暂缓 .+秒后重试同一断点|...)/ allows any middle.
        return None;
    }
    if code == "END_CONFIRMED"
        || (kind == "task" && message.contains("正常完成") && message.contains("末尾"))
    {
        return if ["folders", "folderItems"].contains(&operation) {
            None
        } else {
            Some("end")
        };
    }
    if !code.is_empty() {
        return Some("exception");
    }
    None
}

fn kind_priority(kind: &str) -> i32 {
    match kind {
        "request" => 0,
        "auth" => 1,
        "engine" => 2,
        "task" => 3,
        _ => 0,
    }
}

fn find_last_exception_index(result: &[Value], event: &Value) -> Option<usize> {
    let time = event.get("time").and_then(Value::as_i64).unwrap_or(0);
    let code = event.get("code").and_then(Value::as_str);
    let message = event.get("message").and_then(Value::as_str).unwrap_or("");
    let operation = event.get("operation").and_then(Value::as_str);
    let rule = event.get("rule").and_then(Value::as_str);
    let platform_code = event.get("platformCode").and_then(Value::as_str);
    let status = event.get("status").and_then(Value::as_i64);
    let browser_code = code.map(|c| c.starts_with("BROWSER_")).unwrap_or(false);

    for (index, previous) in result.iter().enumerate().rev() {
        if runtime_event_category(previous) != Some("exception") {
            continue;
        }
        let prev_code = previous.get("code").and_then(Value::as_str);
        let prev_time = previous.get("time").and_then(Value::as_i64).unwrap_or(0);
        let prev_message = previous
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("");
        let prev_operation = previous.get("operation").and_then(Value::as_str);
        let prev_rule = previous.get("rule").and_then(Value::as_str);
        let prev_platform = previous.get("platformCode").and_then(Value::as_str);
        let prev_status = previous.get("status").and_then(Value::as_i64);
        let ok = time >= prev_time
            && time - prev_time < REPEAT_WINDOW
            && prev_code == code
            && (!browser_code || prev_operation == operation)
            && (!browser_code || prev_message.contains(message) || message.contains(prev_message))
            && (prev_rule.is_none() || rule.is_none() || prev_rule == rule)
            && (prev_platform.is_none()
                || platform_code.is_none()
                || prev_platform == platform_code)
            && (prev_status.is_none() || status.is_none() || prev_status == status)
            && (!matches!(
                code,
                Some("FOLDER_DEFERRED" | "INTERRUPTED" | "PARTIAL_SYNC")
            ) || prev_message == message);
        if ok {
            return Some(index);
        }
    }
    None
}

/// `compact(events)`: drop non-events, merge repeats, keep the last 150 of each kind group.
pub fn compact(events: &[Value]) -> Vec<Value> {
    let mut result: Vec<Value> = Vec::new();
    for input in events {
        let Some(category) = runtime_event_category(input) else {
            continue;
        };
        // Counts and timings describe individual requests, not the task outcome.
        let mut event = match input.as_object() {
            Some(obj) => {
                let mut map = obj.clone();
                map.remove("durationMs");
                map.remove("count");
                Value::Object(map)
            }
            None => continue,
        };
        let duplicate = if category == "exception" {
            find_last_exception_index(&result, &event)
        } else {
            None
        };
        if let Some(index) = duplicate {
            let previous = &result[index];
            let event_kind = event.get("kind").and_then(Value::as_str).unwrap_or("");
            let previous_kind = previous.get("kind").and_then(Value::as_str).unwrap_or("");
            let prefer_event = kind_priority(event_kind) >= kind_priority(previous_kind);
            let (preferred, other) = if prefer_event {
                (event.clone(), previous.clone())
            } else {
                (previous.clone(), event.clone())
            };
            // { ...other, ...preferred, id: previous.id, time: previous.time }
            let mut merged = other.as_object().cloned().unwrap_or_default();
            if let Some(pref) = preferred.as_object() {
                for (k, v) in pref {
                    merged.insert(k.clone(), v.clone());
                }
            }
            if let Some(id) = previous.get("id") {
                merged.insert("id".into(), id.clone());
            }
            if let Some(t) = previous.get("time") {
                merged.insert("time".into(), t.clone());
            }
            result[index] = Value::Object(merged);
            let _ = &mut event;
        } else {
            result.push(event);
        }
    }
    let mut requests: Vec<Value> = result
        .iter()
        .filter(|e| e.get("kind").and_then(Value::as_str) == Some("request"))
        .cloned()
        .collect();
    let mut others: Vec<Value> = result
        .iter()
        .filter(|e| e.get("kind").and_then(Value::as_str) != Some("request"))
        .cloned()
        .collect();
    let keep = |v: Vec<Value>| -> Vec<Value> {
        let len = v.len();
        if len > 150 {
            v[len - 150..].to_vec()
        } else {
            v
        }
    };
    let mut out = keep(requests.split_off(0));
    out.extend(keep(others.split_off(0)));
    out.sort_by_key(|e| e.get("time").and_then(Value::as_i64).unwrap_or(0));
    out
}

/// Validate a stored array (`z.array(runtimeEventSchema).max(300)`).
pub fn parse_event_array(value: &Value) -> Option<Vec<Value>> {
    let arr = value.as_array()?;
    if arr.len() > 300 {
        return None;
    }
    arr.iter().map(parse_runtime_event).collect()
}
