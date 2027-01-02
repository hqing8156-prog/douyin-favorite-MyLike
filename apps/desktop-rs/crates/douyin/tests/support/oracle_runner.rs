//! Shared scenario step runner for the S3 oracle example and parity test.
#![allow(dead_code)]
use mylike_core::AppError;
use mylike_douyin::json::js_string;
use mylike_douyin::mix_link::parse_mix_link;
use mylike_douyin::page_request::Operation;
use mylike_douyin::parse::{
    numeric_id, parse_comment_page, parse_danmaku, parse_favorite_folder, parse_favorite_folders,
    parse_favorite_state, parse_favorites_page, parse_identity, parse_like_state, parse_liked_page,
    parse_media, parse_mix_list, parse_mix_page, parse_response, parse_unlike_result, parse_work,
    parse_work_mix, parse_write_result, safe_media_url_value,
};
use mylike_douyin::response_policy::{
    assert_business_response, assert_detail_response, bare_envelope, collection_read, comment_read,
    content_read, failure_response_type, failure_rule, ResponseContext,
};
use mylike_douyin::response_summary::response_summary;
use serde_json::{json, Map, Value};

pub fn error_value(error: &AppError) -> Value {
    let mut map = Map::new();
    map.insert("ok".into(), Value::Bool(false));
    let mut err = Map::new();
    err.insert("code".into(), json!(error.code));
    err.insert("message".into(), json!(error.message));
    if let Some(rule) = error.rule {
        err.insert("rule".into(), json!(rule));
    }
    if let Some(retry_at) = error.retry_at {
        err.insert("retryAt".into(), json!(retry_at));
    }
    map.insert("error".into(), Value::Object(err));
    Value::Object(map)
}

fn ok_value(data: Value) -> Value {
    json!({ "ok": true, "data": data })
}

fn context_from(value: Option<&Value>) -> ResponseContext {
    let Some(value) = value else {
        return ResponseContext::default();
    };
    let map = value.as_object();
    let operation = map
        .and_then(|m| m.get("operation"))
        .and_then(Value::as_str)
        .and_then(Operation::parse);
    ResponseContext {
        operation,
        work_id: map
            .and_then(|m| m.get("workId"))
            .and_then(Value::as_str)
            .map(str::to_string),
        action: map
            .and_then(|m| m.get("action"))
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

pub fn run_step(function: &str, args: &[Value]) -> Value {
    let arg = |index: usize| args.get(index).cloned().unwrap_or(Value::Null);
    let str_arg = |index: usize| match args.get(index) {
        Some(Value::String(s)) => s.clone(),
        Some(v) => js_string(v),
        None => String::new(),
    };
    let result: Result<Value, AppError> = match function {
        "parseResponse" => parse_response(
            &str_arg(0),
            args.get(1).and_then(Value::as_i64).unwrap_or(0),
            &context_from(args.get(2)),
        ),
        "parseWork" => parse_work(&arg(0)),
        "parseLikedPage" => parse_liked_page(
            &arg(0),
            args.get(1)
                .and_then(|v| v.get("allowEmpty"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
        "parseFavoritesPage" => parse_favorites_page(
            &arg(0),
            args.get(1)
                .and_then(|v| v.get("allowEmpty"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
        "parseFavoriteFolders" => parse_favorite_folders(
            &arg(0),
            args.get(1)
                .and_then(|v| v.get("allowEmpty"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
        "parseFavoriteFolder" => parse_favorite_folder(&arg(0)),
        "parseMixList" => parse_mix_list(
            &arg(0),
            args.get(1)
                .and_then(|v| v.get("allowEmpty"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
        "parseMixPage" => parse_mix_page(
            &arg(0),
            &str_arg(1),
            args.get(2)
                .and_then(|v| v.get("allowEmpty"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        ),
        "parseWorkMix" => parse_work_mix(&arg(0), &str_arg(1)),
        "parseIdentity" => parse_identity(&arg(0)),
        "parseFavoriteState" => parse_favorite_state(&arg(0), &str_arg(1)),
        "parseLikeState" => parse_like_state(&arg(0), &str_arg(1)).map(Value::Bool),
        "parseUnlikeResult" => parse_unlike_result(&arg(0)).map(|_| Value::Null),
        "parseWriteResult" => parse_write_result(&arg(0)).map(|_| Value::Null),
        "parseCommentPage" => parse_comment_page(&arg(0), &str_arg(1), &str_arg(2)),
        "parseDanmaku" => parse_danmaku(
            &arg(0),
            &str_arg(1),
            args.get(2).and_then(Value::as_i64).unwrap_or(0),
            args.get(3).and_then(Value::as_i64).unwrap_or(0),
        ),
        "parseMedia" => parse_media(&arg(0)),
        "numericId" => numeric_id(&arg(0)).map(Value::String),
        "safeMediaUrl" => Ok(safe_media_url_value(&arg(0))
            .map(Value::String)
            .unwrap_or(Value::Null)),
        "assertBusinessResponse" => {
            assert_business_response(&arg(0), &context_from(args.get(1))).map(|_| Value::Null)
        }
        "assertDetailResponse" => assert_detail_response(&arg(0), &str_arg(1)).map(|_| Value::Null),
        "failureRule" => {
            let input = arg(0);
            let error = AppError {
                code: leak(input.get("code").and_then(Value::as_str).unwrap_or("")),
                message: input
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                retry_at: input.get("retryAt").and_then(Value::as_i64),
                rule: input.get("rule").and_then(Value::as_str).map(leak),
                diagnostic: None,
            };
            Ok(failure_rule(&error)
                .map(|r| json!(r))
                .unwrap_or(Value::Null))
        }
        "failureResponseType" => Ok(failure_response_type(args.get(0).and_then(Value::as_str))
            .map(|t| json!(t))
            .unwrap_or(Value::Null)),
        "bareEnvelope" => Ok(json!(bare_envelope(
            &arg(0),
            args.get(1)
                .and_then(Value::as_str)
                .and_then(Operation::parse)
        ))),
        "contentRead" => Ok(json!(content_read(
            args.get(0)
                .and_then(Value::as_str)
                .and_then(Operation::parse)
        ))),
        "commentRead" => Ok(json!(comment_read(
            args.get(0)
                .and_then(Value::as_str)
                .and_then(Operation::parse)
        ))),
        "collectionRead" => Ok(json!(collection_read(
            args.get(0)
                .and_then(Value::as_str)
                .and_then(Operation::parse)
        ))),
        "responseSummary" => Ok(response_summary(
            &str_arg(0),
            args.get(1).and_then(Value::as_i64).unwrap_or(0),
            args.get(2).and_then(Value::as_str),
        )),
        "parseMixLink" => Ok(serde_json::to_value(parse_mix_link(&str_arg(0))).unwrap()),
        "isDouyinHost" => Ok(json!(mylike_douyin::mix_link::is_douyin_host(&str_arg(0)))),
        other => Err(AppError::new(
            "UNKNOWN_FN",
            format!("unknown oracle fn {other}"),
        )),
    };
    match result {
        Ok(data) => ok_value(data),
        Err(error) => error_value(&error),
    }
}

fn leak(value: &str) -> &'static str {
    match value {
        "AUTH_REQUIRED" => "AUTH_REQUIRED",
        "VERIFICATION_REQUIRED" => "VERIFICATION_REQUIRED",
        "RATE_LIMITED" => "RATE_LIMITED",
        "NETWORK_ERROR" => "NETWORK_ERROR",
        "TIMEOUT" => "TIMEOUT",
        "BROWSER_NOT_READY" => "BROWSER_NOT_READY",
        "BROWSER_CRASHED" => "BROWSER_CRASHED",
        "PAGE_CHANGED" => "PAGE_CHANGED",
        "UPSTREAM_CHANGED" => "UPSTREAM_CHANGED",
        "UPSTREAM_RISK_CONTROL" => "UPSTREAM_RISK_CONTROL",
        "CONTENT_UNAVAILABLE" => "CONTENT_UNAVAILABLE",
        "EMPTY_RESPONSE" => "EMPTY_RESPONSE",
        "INVALID_RESPONSE" => "INVALID_RESPONSE",
        "API_REJECTED" => "API_REJECTED",
        "WRITE_UNCONFIRMED" => "WRITE_UNCONFIRMED",
        "http.auth" => "http.auth",
        "http.rate_limit" => "http.rate_limit",
        "http.error" => "http.error",
        "body.empty" => "body.empty",
        "body.html" => "body.html",
        "body.invalid_json" => "body.invalid_json",
        "body.oversized" => "body.oversized",
        "envelope.verification" => "envelope.verification",
        "envelope.risk_code" => "envelope.risk_code",
        "envelope.business_code" => "envelope.business_code",
        "envelope.rejected" => "envelope.rejected",
        "payload.empty_object" => "payload.empty_object",
        "payload.bare_envelope" => "payload.bare_envelope",
        "payload.invalid_type" => "payload.invalid_type",
        "payload.schema" => "payload.schema",
        "payload.target_mismatch" => "payload.target_mismatch",
        "payload.explained_absence" => "payload.explained_absence",
        "payload.unexplained_absence" => "payload.unexplained_absence",
        "payload.favorite_state" => "payload.favorite_state",
        "payload.identity" => "payload.identity",
        "page.login" => "page.login",
        "page.challenge" => "page.challenge",
        "page.not_ready" => "page.not_ready",
        "page.changed" => "page.changed",
        "page.crashed" => "page.crashed",
        "transport.timeout" => "transport.timeout",
        "transport.network" => "transport.network",
        "request.mismatch" => "request.mismatch",
        _ => "UNKNOWN_CODE",
    }
}
