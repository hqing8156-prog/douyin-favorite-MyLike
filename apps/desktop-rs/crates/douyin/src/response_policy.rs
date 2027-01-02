//! `douyin/response-policy.ts`: maps platform business envelopes and detail
//! payloads to `AppError` codes / response rules.

use crate::json::{
    get, get_str, is_nullish, js_number_string, js_safe_int, js_string, js_text_opt, nonempty, obj,
};
use crate::page_request::Operation;
use mylike_core::AppError;
use serde_json::Value;

pub const RISK_CODES: &[&str] = &["8", "2154", "2156", "10000", "10001"];
pub const ENVELOPE_KEYS: &[&str] = &[
    "status_code",
    "status_msg",
    "message",
    "extra",
    "log_pb",
    "logid",
    "log_id",
];

#[derive(Debug, Clone, Default)]
pub struct ResponseContext {
    pub operation: Option<Operation>,
    pub work_id: Option<String>,
    pub action: Option<String>,
}

impl ResponseContext {
    pub fn new(operation: Operation) -> Self {
        Self {
            operation: Some(operation),
            work_id: None,
            action: None,
        }
    }
    pub fn with_work_id(mut self, work_id: impl Into<String>) -> Self {
        self.work_id = Some(work_id.into());
        self
    }
    pub fn with_action(mut self, action: impl Into<String>) -> Self {
        self.action = Some(action.into());
        self
    }
}

pub fn comment_read(operation: Option<Operation>) -> bool {
    matches!(
        operation,
        Some(Operation::Comments) | Some(Operation::CommentReplies)
    )
}

pub fn collection_read(operation: Option<Operation>) -> bool {
    matches!(
        operation,
        Some(Operation::Favorites)
            | Some(Operation::Folders)
            | Some(Operation::FolderItems)
            | Some(Operation::MixList)
            | Some(Operation::MixItems)
    )
}

pub fn content_read(operation: Option<Operation>) -> bool {
    matches!(
        operation,
        Some(Operation::Likes) | Some(Operation::Detail) | Some(Operation::Danmaku)
    ) || comment_read(operation)
        || collection_read(operation)
}

pub fn bare_envelope(data: &Value, operation: Option<Operation>) -> bool {
    if !content_read(operation) {
        return false;
    }
    let map = obj(data);
    !map.is_empty() && map.keys().all(|key| ENVELOPE_KEYS.contains(&key.as_str()))
}

fn envelope_id(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => {
            if !s.is_empty() && s.len() <= 30 && s.bytes().all(|b| b.is_ascii_digit()) {
                Some(s.clone())
            } else {
                None
            }
        }
        _ => {
            let n = js_safe_int(value)?;
            if n >= 0 {
                Some(n.to_string())
            } else {
                None
            }
        }
    }
}

fn status_code_of(data: &Value) -> Option<String> {
    let value = get(data, "status_code")?;
    if value.is_null() {
        None
    } else {
        Some(js_string(value))
    }
}

pub fn assert_business_response(data: &Value, context: &ResponseContext) -> Result<(), AppError> {
    let code = status_code_of(data);
    let verification_key = ["captcha", "verify_page", "verify_center_decision_conf"]
        .iter()
        .any(|key| get(data, key).map(nonempty).unwrap_or(false));
    if verification_key {
        return Err(AppError::new(
            "VERIFICATION_REQUIRED",
            "平台要求人工验证，请在抖音窗口完成后继续。",
        )
        .with_rule("envelope.verification"));
    }
    if let Some(code) = &code {
        if code != "0" {
            let status_msg = get(data, "status_msg")
                .filter(|v| !v.is_null())
                .or_else(|| get(data, "message").filter(|v| !v.is_null()));
            let message = status_msg.map(|v| js_string(v)).unwrap_or_default();
            if contains_verification_text(&message) {
                return Err(AppError::new(
                    "VERIFICATION_REQUIRED",
                    "平台要求人工验证，请在抖音窗口完成后继续。",
                )
                .with_rule("envelope.verification"));
            }
        }
    }
    // An explicit business rejection of a write is known, unlike a missing reply.
    if code.as_deref() == Some("2053")
        && context
            .work_id
            .as_deref()
            .map(|v| !v.is_empty())
            .unwrap_or(false)
        && (comment_read(context.operation)
            || matches!(
                context.operation,
                Some(Operation::Detail) | Some(Operation::FavoriteRemove)
            ))
    {
        return Err(
            AppError::new("CONTENT_UNAVAILABLE", "平台明确返回此作品当前不可访问。")
                .with_rule("envelope.business_code"),
        );
    }
    if code.as_deref() == Some("3002184")
        && context.operation == Some(Operation::FavoriteFolderCreate)
        && context.action.as_deref() == Some("0")
    {
        return Err(AppError::new(
            "API_REJECTED",
            "抖音暂时不允许刚创建的收藏夹立即改名，请等待约 30 秒后重试。",
        )
        .with_rule("envelope.rejected"));
    }
    if code
        .as_deref()
        .map(|c| RISK_CODES.contains(&c))
        .unwrap_or(false)
        && context.operation != Some(Operation::SelfProfile)
    {
        return Err(AppError::new(
            "UPSTREAM_RISK_CONTROL",
            "平台暂时限制了当前接口的读取，已暂停；请稍候或检查抖音窗口。",
        )
        .with_rule("envelope.risk_code"));
    }
    if let Some(code) = &code {
        if code != "0" {
            let message = if context.operation == Some(Operation::SelfProfile) {
                "平台拒绝了身份核验请求，尚未确认已登录；请在抖音窗口查看登录或人工验证状态。"
            } else {
                "抖音拒绝了这次接口请求；单次业务拒绝不代表账号已退出，请稍后重试。"
            };
            return Err(AppError::new("API_REJECTED", message).with_rule("envelope.rejected"));
        }
    }
    // A status-only read is withheld data, never a confirmed end. Writes may
    // legitimately acknowledge success with status_code=0 and no other fields.
    if bare_envelope(data, context.operation) {
        return Err(AppError::new(
            "UPSTREAM_RISK_CONTROL",
            "平台只返回状态信息，没有提供列表或详情；已保留进度，未确认采集末尾。",
        )
        .with_rule("payload.bare_envelope"));
    }
    Ok(())
}

fn contains_verification_text(message: &str) -> bool {
    let lower = message.to_lowercase();
    message.contains("滑块")
        || message.contains("安全验证")
        || message.contains("验证码")
        || lower.contains("captcha")
        || lower.contains("verification required")
}

pub fn assert_detail_response(data: &Value, work_id: &str) -> Result<(), AppError> {
    assert_business_response(
        data,
        &ResponseContext {
            operation: Some(Operation::Detail),
            work_id: Some(work_id.to_string()),
            action: None,
        },
    )?;
    let aweme_detail = get(data, "aweme_detail");
    let detail = aweme_detail.filter(|v| v.is_object());
    if let Some(detail) = detail {
        if !obj(detail).is_empty() {
            let actual = get(detail, "aweme_id").and_then(envelope_id);
            if actual.as_deref() != Some(work_id) {
                return Err(AppError::new(
                    "UPSTREAM_CHANGED",
                    "作品详情的 aweme_id 缺失或与目标作品不一致。",
                )
                .with_rule("payload.target_mismatch"));
            }
            return Ok(());
        }
    }
    let has_key = get(data, "aweme_detail").is_some();
    let non_null_but_not_object = aweme_detail
        .map(|v| !v.is_null() && !v.is_object())
        .unwrap_or(false);
    if !has_key || non_null_but_not_object {
        return Err(AppError::new(
            "UPSTREAM_CHANGED",
            "接口缺少有效的 aweme_detail，响应结构需要检查。",
        )
        .with_rule("payload.schema"));
    }
    // A reason about another post says nothing about this post. Never skip it.
    let filter = get(data, "filter_detail").filter(|v| v.is_object());
    let named = filter
        .and_then(|f| get(f, "aweme_id"))
        .filter(|v| !v.is_null());
    if let Some(named) = named {
        if envelope_id(named).as_deref() != Some(work_id) {
            return Err(AppError::new(
                "UPSTREAM_CHANGED",
                "filter_detail.aweme_id 与请求目标不一致。",
            )
            .with_rule("payload.target_mismatch"));
        }
    }
    if let Some(filter) = filter {
        let filter_reason = get(filter, "filter_reason");
        let detail_msg = get(filter, "detail_msg");
        let explained = filter_reason.map(nonempty).unwrap_or(false)
            || detail_msg.map(nonempty).unwrap_or(false)
            || named
                .map(|n| envelope_id(n).as_deref() == Some(work_id))
                .unwrap_or(false);
        if explained {
            let reason_is_self =
                matches!(filter_reason, Some(Value::String(s)) if s == "status_self_see");
            let message = if reason_is_self {
                "平台明确返回此作品仅作者可见，当前无法读取。"
            } else {
                "平台已在 filter_detail 中明确说明此作品当前不可访问。"
            };
            return Err(AppError::new("CONTENT_UNAVAILABLE", message)
                .with_rule("payload.explained_absence"));
        }
    }
    Err(AppError::new(
        "UPSTREAM_RISK_CONTROL",
        "作品详情为空且没有平台给出的作品级原因，可能为临时限制，已暂停并保留本地记录。",
    )
    .with_rule("payload.unexplained_absence"))
}

/// `failureRule(error)`: prefers an explicit `error.rule`, then maps codes.
pub fn failure_rule(error: &AppError) -> Option<&'static str> {
    if let Some(rule) = error.rule {
        return Some(rule);
    }
    match error.code {
        "AUTH_REQUIRED" => Some("page.login"),
        "VERIFICATION_REQUIRED" => Some("page.challenge"),
        "RATE_LIMITED" => Some("http.rate_limit"),
        "NETWORK_ERROR" => Some("transport.network"),
        "TIMEOUT" => Some("transport.timeout"),
        "BROWSER_NOT_READY" => Some("page.not_ready"),
        "BROWSER_CRASHED" => Some("page.crashed"),
        "PAGE_CHANGED" => Some("page.changed"),
        "UPSTREAM_CHANGED" => Some("payload.schema"),
        "UPSTREAM_RISK_CONTROL" => Some("envelope.risk_code"),
        "CONTENT_UNAVAILABLE" => Some("payload.explained_absence"),
        "EMPTY_RESPONSE" => Some("body.empty"),
        "INVALID_RESPONSE" => Some("payload.schema"),
        _ => None,
    }
}

pub fn failure_response_type(code: Option<&str>) -> Option<&'static str> {
    match code {
        Some("CONTENT_UNAVAILABLE") => Some("content-unavailable"),
        Some("UPSTREAM_CHANGED") => Some("schema-changed"),
        Some("UPSTREAM_RISK_CONTROL") => Some("risk-control"),
        _ => None,
    }
}

#[allow(dead_code)]
fn _keep_helpers_used() {
    let _ = js_number_string;
    let _ = js_text_opt;
    let _ = is_nullish;
    let _ = get_str;
}
