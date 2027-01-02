//! `recovery.ts`: account/operation-scoped admission gate and read-recovery decisions.

use crate::read_recovery::{read_retry_delay, rebuild_read_page, retryable_read};
use mylike_core::AppError;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

const RESTRICTED_CODES: &[&str] = &["RATE_LIMITED", "UPSTREAM_RISK_CONTROL"];
const BASE_WAIT_MS: i64 = 60_000;
const MAX_WAIT_MS: i64 = 10 * 60_000;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryState {
    pub account_id: String,
    pub operation: String,
    pub code: String,
    pub retry_at: i64,
}

#[derive(Debug, Clone)]
struct GateEntry {
    state: RecoveryState,
    failures: i64,
}

type NowFn = Box<dyn Fn() -> i64 + Send + Sync>;

/// Account/operation-scoped admission for real platform refusals.
/// Navigation, login and a successful different endpoint never clear this
/// state. Expired entries retain their failure streak until that same
/// operation succeeds.
pub struct RecoveryGate {
    entries: Vec<GateEntry>,
    now: NowFn,
}

impl Default for RecoveryGate {
    fn default() -> Self {
        Self::new()
    }
}

impl RecoveryGate {
    pub fn new() -> Self {
        Self {
            entries: Vec::new(),
            now: Box::new(now_ms),
        }
    }
    pub fn with_clock(now: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        Self {
            entries: Vec::new(),
            now: Box::new(now),
        }
    }
    fn position(&self, account_id: &str, operation: &str) -> Option<usize> {
        self.entries.iter().position(|entry| {
            entry.state.account_id == account_id && entry.state.operation == operation
        })
    }
    pub fn assert_ready(&self, account_id: &str, operation: &str) -> Result<(), AppError> {
        if let Some(index) = self.position(account_id, operation) {
            let entry = &self.entries[index];
            if entry.state.retry_at > (self.now)() {
                let code: &'static str = if entry.state.code == "RATE_LIMITED" {
                    "RATE_LIMITED"
                } else {
                    "UPSTREAM_RISK_CONTROL"
                };
                return Err(
                    AppError::new(code, "抖音暂时无法处理这项操作，请稍后重试。")
                        .with_retry_at(entry.state.retry_at),
                );
            }
        }
        Ok(())
    }
    pub fn failure(
        &mut self,
        account_id: &str,
        operation: &str,
        code: &str,
    ) -> Option<RecoveryState> {
        if !RESTRICTED_CODES.contains(&code) {
            return None;
        }
        let previous = self
            .position(account_id, operation)
            .map(|index| self.entries[index].failures)
            .unwrap_or(0);
        let failures = (previous + 1).min(20);
        let wait = (BASE_WAIT_MS * 2_i64.pow((failures - 1) as u32)).min(MAX_WAIT_MS);
        let state = RecoveryState {
            account_id: account_id.to_string(),
            operation: operation.to_string(),
            code: code.to_string(),
            retry_at: (self.now)() + wait,
        };
        if let Some(index) = self.position(account_id, operation) {
            self.entries[index] = GateEntry {
                state: state.clone(),
                failures,
            };
        } else {
            self.entries.push(GateEntry {
                state: state.clone(),
                failures,
            });
        }
        Some(state)
    }
    pub fn success(&mut self, account_id: &str, operation: &str) {
        if let Some(index) = self.position(account_id, operation) {
            self.entries.remove(index);
        }
    }
    pub fn snapshot(&self, account_id: &str) -> Vec<RecoveryState> {
        let now = (self.now)();
        self.entries
            .iter()
            .filter(|entry| entry.state.account_id == account_id && entry.state.retry_at > now)
            .map(|entry| entry.state.clone())
            .collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadRecoverySource {
    Likes,
    Favorites,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveryActivity {
    Waiting,
    Cooling,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadRecoveryDecision {
    pub delay: i64,
    pub rebuild: bool,
    pub activity: RecoveryActivity,
}

/// Only read-only collectors can use this budget; writes never enter it.
pub fn read_recovery(
    source: ReadRecoverySource,
    code: &str,
    retries: i64,
    base_delay: i64,
    visible: bool,
) -> Option<ReadRecoveryDecision> {
    if source == ReadRecoverySource::Favorites {
        if retries >= 1
            || ![
                "NETWORK_ERROR",
                "TIMEOUT",
                "BROWSER_NOT_READY",
                "PAGE_CHANGED",
            ]
            .contains(&code)
        {
            return None;
        }
        return Some(ReadRecoveryDecision {
            delay: base_delay,
            rebuild: !visible && ["BROWSER_NOT_READY", "PAGE_CHANGED"].contains(&code),
            activity: RecoveryActivity::Waiting,
        });
    }
    if retries >= 2 || !retryable_read(code) {
        return None;
    }
    Some(ReadRecoveryDecision {
        delay: read_retry_delay(code, retries, base_delay),
        rebuild: rebuild_read_page(code, retries, visible),
        activity: if ["EMPTY_PAGE", "EMPTY_RESPONSE"].contains(&code) {
            RecoveryActivity::Cooling
        } else {
            RecoveryActivity::Waiting
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Arc;

    #[test]
    fn blocks_early_attempts_without_extending_wait() {
        let now = Arc::new(AtomicI64::new(1000));
        let clock_now = now.clone();
        let mut gate = RecoveryGate::with_clock(move || clock_now.load(Ordering::SeqCst));
        let state = gate.failure("a", "favorites", "RATE_LIMITED").unwrap();
        assert_eq!(
            state,
            RecoveryState {
                account_id: "a".into(),
                operation: "favorites".into(),
                code: "RATE_LIMITED".into(),
                retry_at: 61_000
            }
        );
        for _ in 0..10 {
            let err = gate.assert_ready("a", "favorites").unwrap_err();
            assert_eq!(err.code, "RATE_LIMITED");
            assert_eq!(err.retry_at, Some(61_000));
        }
        assert_eq!(gate.snapshot("a"), vec![state]);
        assert!(gate.snapshot("b").is_empty());
        assert!(gate.assert_ready("a", "detail").is_ok());
        assert!(gate.assert_ready("b", "favorites").is_ok());
        now.store(61_000, Ordering::SeqCst);
        assert!(gate.snapshot("a").is_empty());
        assert!(gate.assert_ready("a", "favorites").is_ok());
    }

    #[test]
    fn escalates_only_after_new_refusals_and_resets_on_same_success() {
        let now = Arc::new(AtomicI64::new(10_000));
        let clock_now = now.clone();
        let mut gate = RecoveryGate::with_clock(move || clock_now.load(Ordering::SeqCst));
        for duration in [60_000, 120_000, 240_000, 480_000, 600_000, 600_000] {
            let state = gate.failure("a", "likes", "UPSTREAM_RISK_CONTROL").unwrap();
            assert_eq!(state.retry_at - now.load(Ordering::SeqCst), duration);
            gate.success("a", "self");
            gate.success("b", "likes");
            assert!(gate.assert_ready("a", "likes").is_err());
            now.store(state.retry_at, Ordering::SeqCst);
        }
        gate.success("a", "likes");
        let state = gate.failure("a", "likes", "RATE_LIMITED").unwrap();
        assert_eq!(state.retry_at - now.load(Ordering::SeqCst), 60_000);
    }

    #[test]
    fn ignores_non_restricted_codes() {
        let mut gate = RecoveryGate::with_clock(|| 1000);
        for code in [
            "NETWORK_ERROR",
            "TIMEOUT",
            "CONTENT_UNAVAILABLE",
            "UPSTREAM_CHANGED",
            "INVALID_RESPONSE",
            "AUTH_REQUIRED",
            "VERIFICATION_REQUIRED",
            "CANCELLED",
            "ITEM_SKIPPED",
        ] {
            assert!(gate.failure("a", "favorites", code).is_none());
        }
        assert!(gate.snapshot("a").is_empty());
    }

    #[test]
    fn read_recovery_budgets() {
        let base = 3000;
        let d = read_recovery(ReadRecoverySource::Likes, "NETWORK_ERROR", 0, base, false).unwrap();
        assert_eq!((d.delay, d.rebuild), (3000, false));
        let d = read_recovery(ReadRecoverySource::Likes, "NETWORK_ERROR", 1, base, false).unwrap();
        assert_eq!(d.delay, 9000);
        assert!(
            read_recovery(ReadRecoverySource::Likes, "NETWORK_ERROR", 2, base, false).is_none()
        );
        let d = read_recovery(ReadRecoverySource::Likes, "EMPTY_RESPONSE", 0, base, false).unwrap();
        assert_eq!(d.delay, 15000);
        assert_eq!(d.activity, RecoveryActivity::Cooling);
        let d = read_recovery(ReadRecoverySource::Likes, "EMPTY_RESPONSE", 1, base, false).unwrap();
        assert_eq!(d.delay, 45000);
        let d = read_recovery(ReadRecoverySource::Favorites, "TIMEOUT", 0, base, false).unwrap();
        assert_eq!((d.delay, d.rebuild), (3000, false));
        let d = read_recovery(
            ReadRecoverySource::Favorites,
            "BROWSER_NOT_READY",
            0,
            base,
            false,
        )
        .unwrap();
        assert!(d.rebuild);
        let d =
            read_recovery(ReadRecoverySource::Favorites, "PAGE_CHANGED", 0, base, true).unwrap();
        assert!(!d.rebuild);
        assert!(read_recovery(
            ReadRecoverySource::Favorites,
            "BROWSER_NOT_READY",
            1,
            base,
            false
        )
        .is_none());
        assert!(read_recovery(
            ReadRecoverySource::Favorites,
            "NETWORK_ERROR",
            1,
            base,
            false
        )
        .is_none());
        for source in [ReadRecoverySource::Likes, ReadRecoverySource::Favorites] {
            for code in [
                "RATE_LIMITED",
                "UPSTREAM_RISK_CONTROL",
                "UPSTREAM_CHANGED",
                "AUTH_REQUIRED",
                "VERIFICATION_REQUIRED",
                "IDENTITY_MISMATCH",
                "CONTENT_UNAVAILABLE",
                "UNRESOLVED_WRITE",
                "CANCELLED",
            ] {
                assert!(
                    read_recovery(source, code, 0, base, false).is_none(),
                    "{code}"
                );
            }
        }
    }
}
