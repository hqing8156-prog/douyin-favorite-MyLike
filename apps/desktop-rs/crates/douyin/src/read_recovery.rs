//! `read-recovery.ts`: retry policy for read-only collectors and its state guards.

use mylike_core::AppError;
use serde_json::{json, Value};
use std::collections::HashSet;

pub fn retryable_read(code: &str) -> bool {
    [
        "NETWORK_ERROR",
        "TIMEOUT",
        "BROWSER_NOT_READY",
        "PAGE_CHANGED",
        "INVALID_RESPONSE",
        "EMPTY_RESPONSE",
        "EMPTY_PAGE",
    ]
    .contains(&code)
}

pub fn rebuild_read_page(code: &str, retries: i64, visible: bool) -> bool {
    retries == 1
        && !visible
        && [
            "TIMEOUT",
            "BROWSER_NOT_READY",
            "PAGE_CHANGED",
            "INVALID_RESPONSE",
            "EMPTY_PAGE",
            "EMPTY_RESPONSE",
        ]
        .contains(&code)
}

pub fn read_retry_delay(code: &str, retry: i64, base: i64) -> i64 {
    let factor = if ["EMPTY_PAGE", "EMPTY_RESPONSE"].contains(&code) {
        5
    } else {
        1
    };
    base * factor * 3_i64.pow(retry as u32)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TraversalCheck {
    Confirm,
    Advance,
}

pub struct EmptyPageTraversal {
    cursors: Vec<String>,
    candidate: String,
    changes: i64,
}

impl EmptyPageTraversal {
    pub fn new(anchor: &str) -> Self {
        Self {
            cursors: vec![anchor.to_string()],
            candidate: String::new(),
            changes: 0,
        }
    }
    pub fn cursor(&self) -> &str {
        self.cursors.last().map(String::as_str).unwrap_or("")
    }
    pub fn requests(&self) -> Vec<String> {
        self.cursors.clone()
    }
    pub fn check(&mut self, next: &str) -> Result<TraversalCheck, AppError> {
        if self.cursors.iter().any(|c| c == next) {
            return Err(AppError::new(
                "EMPTY_PAGE",
                "空页返回重复或循环游标，断点未推进。",
            ));
        }
        if self.candidate != next {
            self.candidate = next.to_string();
            self.changes += 1;
            if self.changes >= 3 {
                return Err(AppError::new(
                    "EMPTY_PAGE",
                    "空页返回游标反复变化，断点未推进。",
                ));
            }
            return Ok(TraversalCheck::Confirm);
        }
        if self.cursors.len() >= 6 {
            return Err(AppError::new(
                "EMPTY_PAGE_LIMIT",
                "连续空页探查达到上限，尚未确认末尾，原断点保留。",
            ));
        }
        self.cursors.push(next.to_string());
        self.candidate.clear();
        self.changes = 0;
        Ok(TraversalCheck::Advance)
    }
}

fn fingerprint(ids: &[String]) -> String {
    let mut seen = HashSet::new();
    let mut unique: Vec<String> = Vec::new();
    for id in ids {
        if seen.insert(id.clone()) {
            unique.push(id.clone());
        }
    }
    unique.sort();
    serde_json::to_string(&unique).unwrap_or_else(|_| "[]".to_string())
}

pub struct EndConfirmation {
    scope: String,
    previous: String,
    attempts: i64,
}

impl Default for EndConfirmation {
    fn default() -> Self {
        Self::new()
    }
}

impl EndConfirmation {
    pub fn new() -> Self {
        Self {
            scope: String::new(),
            previous: String::new(),
            attempts: 0,
        }
    }
    pub fn reset(&mut self) {
        self.scope.clear();
        self.previous.clear();
        self.attempts = 0;
    }
    pub fn check(&mut self, scope: &str, ids: &[String], has_more: bool) -> Result<bool, AppError> {
        if has_more {
            self.reset();
            return Ok(true);
        }
        if self.scope != scope {
            self.reset();
            self.scope = scope.to_string();
        }
        let current = fingerprint(ids);
        if self.attempts > 0 && self.previous == current {
            return Ok(true);
        }
        self.previous = current;
        self.attempts += 1;
        if self.attempts >= 3 {
            return Err(AppError::new(
                "END_UNCONFIRMED",
                "平台结束标记反复变化，未确认列表末尾，已暂停并保留断点。",
            ));
        }
        Ok(false)
    }
}

pub struct PageProgress {
    previous: String,
    repeats: i64,
}

impl Default for PageProgress {
    fn default() -> Self {
        Self::new()
    }
}

impl PageProgress {
    pub fn new() -> Self {
        Self {
            previous: String::new(),
            repeats: 0,
        }
    }
    pub fn check(&mut self, scope: &str, ids: &[String], has_more: bool) -> Result<(), AppError> {
        let mut seen = HashSet::new();
        let mut unique: Vec<String> = Vec::new();
        for id in ids {
            if seen.insert(id.clone()) {
                unique.push(id.clone());
            }
        }
        unique.sort();
        let value = json!([scope, unique]);
        let current = serde_json::to_string(&value).unwrap_or_default();
        self.repeats = if current == self.previous {
            self.repeats + 1
        } else {
            1
        };
        self.previous = current;
        if has_more && !ids.is_empty() && self.repeats >= 3 {
            return Err(AppError::new(
                "CURSOR_STALLED",
                "平台连续返回相同内容，已暂停并保留断点，请稍后继续。",
            ));
        }
        Ok(())
    }
}

#[allow(dead_code)]
fn _keep_used() {
    let _ = Value::Null;
}
