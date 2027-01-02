//! `douyin/page-state.ts`: page readiness / challenge detection and access events.

use crate::json::{get, js_string};
use crate::page_request::Operation;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const PAGE_STATE_SCRIPT: &str = include_str!("js/page_state.js");

pub fn page_state_script() -> &'static str {
    PAGE_STATE_SCRIPT
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct PageState {
    pub ready: bool,
    pub captcha: bool,
}

impl PageState {
    pub fn not_ready() -> Self {
        Self {
            ready: false,
            captcha: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InteractionKind {
    Login,
    Verification,
}

impl InteractionKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            InteractionKind::Login => "login",
            InteractionKind::Verification => "verification",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessTarget {
    pub operation: Operation,
    pub parameters: BTreeMap<String, String>,
}

impl AccessTarget {
    pub fn new(operation: Operation, parameters: BTreeMap<String, String>) -> Self {
        Self {
            operation,
            parameters,
        }
    }
    pub fn self_target() -> Self {
        Self {
            operation: Operation::SelfProfile,
            parameters: BTreeMap::new(),
        }
    }
}

/// Engine access notifications (`AccessEvent` in `page-state.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AccessEvent {
    #[serde(rename = "changed")]
    Changed {
        #[serde(rename = "accountId")]
        account_id: String,
    },
    #[serde(rename = "required")]
    Required {
        #[serde(rename = "accountId")]
        account_id: String,
        kind: InteractionKind,
        target: AccessTarget,
    },
    #[serde(rename = "closed")]
    Closed {
        #[serde(rename = "accountId")]
        account_id: String,
    },
}

impl AccessEvent {
    pub fn account_id(&self) -> &str {
        match self {
            AccessEvent::Changed { account_id }
            | AccessEvent::Required { account_id, .. }
            | AccessEvent::Closed { account_id } => account_id,
        }
    }
}

/// Parse a value returned by `PAGE_STATE_SCRIPT` (or a fake host).
pub fn parse_page_state(value: &Value) -> PageState {
    PageState {
        ready: get(value, "ready")
            .map(|v| v == &Value::Bool(true))
            .unwrap_or(false),
        captcha: get(value, "captcha")
            .map(|v| v == &Value::Bool(true))
            .unwrap_or(false),
    }
}

#[allow(dead_code)]
fn _keep_string_used() {
    let _ = js_string;
}
