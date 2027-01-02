//! `CommandError` + `publicError` (`src/main/errors.ts`).
//!
//! The command boundary must never leak stacks, platform URLs, signed request
//! addresses or response bodies to the renderer: anything that is not an
//! [`AppError`] collapses into one fixed `INTERNAL_ERROR` envelope.

use mylike_core::AppError;
use serde_json::{json, Map, Value};

/// `INVALID_COMMAND` — the command is not in the `contracts.ts` whitelist.
pub const INVALID_COMMAND: &str = "INVALID_COMMAND";
/// `INVALID_INPUT` — zod-equivalent validation failed (no field details).
pub const INVALID_INPUT: &str = "INVALID_INPUT";
/// `FORBIDDEN` — the caller is not the trusted main frame (shell layer).
pub const FORBIDDEN: &str = "FORBIDDEN";
/// `INTERNAL_ERROR` — everything that is not an `AppError`.
pub const INTERNAL_ERROR: &str = "INTERNAL_ERROR";
/// Explicit code for a command whose service module is not ported yet.
pub const NOT_IMPLEMENTED: &str = "NOT_IMPLEMENTED";

pub const INVALID_COMMAND_MESSAGE: &str = "不支持的操作。";
pub const INVALID_INPUT_MESSAGE: &str = "操作参数无效。";
pub const FORBIDDEN_MESSAGE: &str = "此页面无权调用应用能力。";
pub const INTERNAL_ERROR_MESSAGE: &str = "操作未完成，请重试；本地数据不会因此重置。";

#[derive(Debug, Clone)]
pub enum CommandError {
    InvalidCommand,
    InvalidInput,
    Forbidden,
    App(AppError),
    /// Unexpected failure. The diagnostic stays inside the process.
    Internal(String),
}

impl CommandError {
    pub fn invalid_command() -> Self {
        Self::InvalidCommand
    }
    pub fn invalid_input() -> Self {
        Self::InvalidInput
    }
    pub fn forbidden() -> Self {
        Self::Forbidden
    }
    pub fn internal(diagnostic: impl Into<String>) -> Self {
        Self::Internal(diagnostic.into())
    }
    pub fn not_implemented(message: impl Into<String>) -> Self {
        Self::App(AppError::new(NOT_IMPLEMENTED, message))
    }

    pub fn code(&self) -> &str {
        match self {
            Self::InvalidCommand => INVALID_COMMAND,
            Self::InvalidInput => INVALID_INPUT,
            Self::Forbidden => FORBIDDEN,
            Self::App(error) => error.code,
            Self::Internal(_) => INTERNAL_ERROR,
        }
    }

    /// `{code, message, retryAt?}` — `retryAt` is omitted when absent, exactly
    /// like `publicError`'s `...(error.retryAt === undefined ? {} : {...})`.
    pub fn public(&self) -> Value {
        match self {
            Self::App(error) => {
                // Defence in depth: transport diagnostics must never become a
                // public message even if a future service passes one through.
                let public = error.payload();
                let message = public.get("message").and_then(Value::as_str).unwrap_or("");
                let looks_like_url = message.contains("http://") || message.contains("https://");
                let looks_signed = ["token=", "sign=", "signature=", "X-Amz-", "auth_key="]
                    .iter()
                    .any(|marker| message.contains(marker));
                if looks_like_url && looks_signed {
                    envelope(error.code, "网络请求失败，请稍后重试。", error.retry_at)
                } else {
                    public
                }
            }
            Self::InvalidCommand => envelope(INVALID_COMMAND, INVALID_COMMAND_MESSAGE, None),
            Self::InvalidInput => envelope(INVALID_INPUT, INVALID_INPUT_MESSAGE, None),
            Self::Forbidden => envelope(FORBIDDEN, FORBIDDEN_MESSAGE, None),
            Self::Internal(_) => envelope(INTERNAL_ERROR, INTERNAL_ERROR_MESSAGE, None),
        }
    }

    /// Diagnostic text for the local log; never part of [`CommandError::public`].
    pub fn diagnostic(&self) -> Option<&str> {
        match self {
            Self::App(error) => error.diagnostic.as_deref(),
            Self::Internal(diagnostic) => Some(diagnostic.as_str()),
            _ => None,
        }
    }

    pub fn app(&self) -> Option<&AppError> {
        match self {
            Self::App(error) => Some(error),
            _ => None,
        }
    }
}

fn envelope(code: &str, message: &str, retry_at: Option<i64>) -> Value {
    let mut map = Map::new();
    map.insert("code".into(), json!(code));
    map.insert("message".into(), json!(message));
    if let Some(at) = retry_at {
        map.insert("retryAt".into(), json!(at));
    }
    Value::Object(map)
}

impl From<AppError> for CommandError {
    fn from(error: AppError) -> Self {
        Self::App(error)
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::App(error) => write!(f, "{error}"),
            other => write!(f, "{}", other.code()),
        }
    }
}

impl std::error::Error for CommandError {}

/// `{ok:true,data}` / `{ok:false,error}` — the single transport envelope.
pub fn ok_envelope(data: Value) -> Value {
    json!({ "ok": true, "data": data })
}

pub fn error_envelope(error: &CommandError) -> Value {
    json!({ "ok": false, "error": error.public() })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_error_never_leaks_diagnostics() {
        let error = CommandError::internal("https://signed.example/x?token=secret");
        let public = error.public();
        assert_eq!(public["code"], INTERNAL_ERROR);
        assert_eq!(public["message"], INTERNAL_ERROR_MESSAGE);
        assert!(public.get("retryAt").is_none());
        let rendered = public.to_string();
        assert!(!rendered.contains("signed.example"));
        assert!(!rendered.contains("secret"));
    }

    #[test]
    fn signed_url_app_error_is_not_public() {
        let error = CommandError::App(AppError::new(
            "NETWORK_ERROR",
            "网络请求失败：https://cdn.example/v?token=secret&sign=abc",
        ));
        let public = error.public().to_string();
        assert_eq!(public.contains("secret"), false);
        assert_eq!(public.contains("cdn.example"), false);
        assert_eq!(error.diagnostic(), None);
    }

    #[test]
    fn app_errors_keep_their_code_and_optional_retry_at() {
        let error = CommandError::App(
            AppError::new("RATE_LIMITED", "请稍后重试。").with_retry_at(1_700_000_000_000),
        );
        let public = error.public();
        assert_eq!(public["code"], "RATE_LIMITED");
        assert_eq!(public["retryAt"], 1_700_000_000_000i64);
        let plain = CommandError::App(AppError::new("BUSY", "忙"));
        assert!(plain.public().get("retryAt").is_none());
    }

    #[test]
    fn envelope_shapes_match_the_transport_contract() {
        assert_eq!(
            ok_envelope(Value::Null),
            json!({ "ok": true, "data": null })
        );
        let failed = error_envelope(&CommandError::invalid_command());
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["error"]["code"], INVALID_COMMAND);
        assert_eq!(failed["error"]["message"], INVALID_COMMAND_MESSAGE);
    }
}
