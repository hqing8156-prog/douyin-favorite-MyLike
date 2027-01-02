//! `main/health.ts` + `shared/health.ts`: in-memory health observation state
//! machine and the aggregate status rule.

use crate::traits::Clock;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub const HEALTH_MAX_AGE: i64 = 10 * 60_000;

const OPERATIONS: [&str; 5] = ["self", "likes", "favorites", "folders", "folderItems"];
const REQUIRED: [&str; 4] = ["self", "likes", "favorites", "folders"];
const DEFINITE: [&str; 8] = [
    "AUTH_REQUIRED",
    "LOGIN_PENDING",
    "IDENTITY_MISMATCH",
    "DUPLICATE_ACCOUNT",
    "VERIFICATION_REQUIRED",
    "RATE_LIMITED",
    "API_REJECTED",
    "UPSTREAM_CHANGED",
];
const IGNORED: [&str; 4] = ["CANCELLED", "ACCOUNT_CHANGED", "CLOSING", "BUSY"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HealthEntry {
    pub operation: String,
    pub status: String,
    pub code: Option<String>,
    pub at: i64,
    pub failures: i64,
    pub rule: Option<String>,
    pub retry_at: Option<i64>,
}

impl HealthEntry {
    pub fn to_value(&self) -> Value {
        let mut out = serde_json::Map::new();
        out.insert("operation".into(), json!(self.operation));
        out.insert("status".into(), json!(self.status));
        out.insert(
            "code".into(),
            match &self.code {
                Some(code) => json!(code),
                None => Value::Null,
            },
        );
        out.insert("at".into(), json!(self.at));
        out.insert("failures".into(), json!(self.failures));
        if let Some(rule) = &self.rule {
            out.insert("rule".into(), json!(rule));
        }
        if let Some(retry_at) = self.retry_at {
            out.insert("retryAt".into(), json!(retry_at));
        }
        Value::Object(out)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Round {
    baseline: BTreeMap<String, i64>,
    failed: BTreeSet<String>,
}

/// `healthStatus(entries, now)`.
pub fn health_status(entries: &[HealthEntry], now: i64) -> &'static str {
    if entries.iter().any(|entry| entry.status == "abnormal") {
        return "abnormal";
    }
    if REQUIRED
        .iter()
        .any(|op| !entries.iter().any(|entry| entry.operation == *op))
    {
        return "uncertain";
    }
    let all_fresh = entries.iter().all(|entry| {
        entry.status == "normal"
            && (entry.operation == "folderItems" || now - entry.at < HEALTH_MAX_AGE)
    });
    if all_fresh {
        "normal"
    } else {
        "uncertain"
    }
}

/// `HealthMonitor`: per-account observation rows, manual rounds and the
/// `checking` / `checkedAt` flags.
pub struct HealthMonitor {
    clock: Arc<dyn Clock>,
    accounts: BTreeMap<String, BTreeMap<String, HealthEntry>>,
    manual: BTreeSet<String>,
    rounds: BTreeMap<String, Round>,
    checked: BTreeMap<String, i64>,
}

impl HealthMonitor {
    pub fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            accounts: BTreeMap::new(),
            manual: BTreeSet::new(),
            rounds: BTreeMap::new(),
            checked: BTreeMap::new(),
        }
    }

    pub fn begin(&mut self, account_id: &str) {
        self.manual.insert(account_id.to_string());
        let baseline = self
            .accounts
            .get(account_id)
            .map(|rows| {
                rows.iter()
                    .map(|(operation, entry)| (operation.clone(), entry.failures))
                    .collect()
            })
            .unwrap_or_default();
        self.rounds.insert(
            account_id.to_string(),
            Round {
                baseline,
                failed: BTreeSet::new(),
            },
        );
    }

    pub fn finish(&mut self, account_id: &str, completed: bool) {
        self.manual.remove(account_id);
        if completed {
            self.checked
                .insert(account_id.to_string(), self.clock.now_ms());
        }
        if let Some(rows) = self.accounts.get_mut(account_id) {
            for entry in rows.values_mut() {
                if entry.status == "normal" {
                    entry.failures = 0;
                }
            }
        }
        self.rounds.remove(account_id);
    }

    pub fn clear(&mut self, account_id: &str) {
        self.accounts.remove(account_id);
        self.manual.remove(account_id);
        self.checked.remove(account_id);
        self.rounds.remove(account_id);
    }

    /// Records one observation. `explicit` marks a user-initiated check (only
    /// those count towards the repeated-failure budget).
    pub fn observe(
        &mut self,
        account_id: &str,
        operation: &str,
        code: Option<&str>,
        retry_at: Option<i64>,
        explicit: bool,
        rule: Option<&str>,
    ) {
        if !OPERATIONS.contains(&operation) || code.map(|c| IGNORED.contains(&c)).unwrap_or(false) {
            return;
        }
        let now = self.clock.now_ms();
        let round = self.rounds.get(account_id).cloned();
        let rows = self.accounts.entry(account_id.to_string()).or_default();
        let prior = rows.get(operation).cloned();
        if code.is_none() {
            if let Some(round) = &round {
                if round.failed.contains(operation) {
                    return;
                }
            }
        }
        let baseline = round
            .as_ref()
            .and_then(|r| r.baseline.get(operation).copied())
            .or_else(|| prior.as_ref().map(|p| p.failures))
            .unwrap_or(0);
        let failures = if code.is_some() {
            prior
                .as_ref()
                .map(|p| p.failures)
                .unwrap_or(0)
                .max(baseline + i64::from(explicit))
        } else if round.is_some() {
            baseline
        } else {
            0
        };
        if code.is_some() {
            if let Some(round) = self.rounds.get_mut(account_id) {
                round.failed.insert(operation.to_string());
            }
        }
        let same_code = prior
            .as_ref()
            .and_then(|p| p.code.as_deref())
            .map(|prior_code| Some(prior_code) == code)
            .unwrap_or(false);
        let evidence = rule.map(str::to_string).or_else(|| {
            if same_code {
                prior.as_ref().and_then(|p| p.rule.clone())
            } else {
                None
            }
        });
        let risk = code == Some("UPSTREAM_RISK_CONTROL")
            && evidence.as_deref() == Some("envelope.risk_code");
        let definite = code
            .map(|c| DEFINITE.contains(&c) && (c != "API_REJECTED" || operation == "self"))
            .unwrap_or(false);
        let status = if code.is_none() {
            "normal"
        } else if definite || risk || failures >= 3 {
            "abnormal"
        } else {
            "uncertain"
        };
        let entry = HealthEntry {
            operation: operation.to_string(),
            status: status.to_string(),
            code: code.map(str::to_string),
            at: now,
            failures,
            rule: rule.map(str::to_string).or_else(|| {
                if same_code {
                    prior.as_ref().and_then(|p| p.rule.clone())
                } else {
                    None
                }
            }),
            retry_at,
        };
        rows.insert(operation.to_string(), entry);
    }

    pub fn snapshot(&self, account_id: &str) -> Value {
        let entries: Vec<HealthEntry> = self
            .accounts
            .get(account_id)
            .map(|rows| rows.values().cloned().collect())
            .unwrap_or_default();
        let now = self.clock.now_ms();
        json!({
            "accountId": account_id,
            "entries": entries.iter().map(HealthEntry::to_value).collect::<Vec<_>>(),
            "status": health_status(&entries, now),
            "checking": self.manual.contains(account_id),
            "checkedAt": self.checked.get(account_id).copied().map(Value::from).unwrap_or(Value::Null),
        })
    }

    pub fn entries(&self, account_id: &str) -> Vec<HealthEntry> {
        self.accounts
            .get(account_id)
            .map(|rows| rows.values().cloned().collect())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::ManualClock;

    fn monitor() -> (ManualClock, HealthMonitor) {
        let clock = ManualClock::new(10_000);
        let monitor = HealthMonitor::new(Arc::new(clock.clone()));
        (clock, monitor)
    }

    #[test]
    fn requires_all_read_capabilities_then_expires_old_evidence() {
        let (clock, mut h) = monitor();
        for op in ["self", "likes", "favorites"] {
            h.observe("a", op, None, None, false, None);
        }
        assert_eq!(h.snapshot("a")["status"], "uncertain");
        h.observe("a", "folders", None, None, false, None);
        assert_eq!(h.snapshot("a")["status"], "normal");
        clock.advance(HEALTH_MAX_AGE);
        assert_eq!(h.snapshot("a")["status"], "uncertain");
        assert_eq!(h.snapshot("b")["entries"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn counts_a_failed_manual_round_once_and_ignores_automatic_retries() {
        let (_clock, mut h) = monitor();
        for round in 1..=3 {
            h.begin("a");
            h.observe("a", "likes", Some("TIMEOUT"), None, false, None);
            h.observe("a", "likes", Some("TIMEOUT"), None, false, None);
            h.observe("a", "likes", Some("TIMEOUT"), None, true, None);
            h.finish("a", true);
            let entry = &h.entries("a")[0];
            assert_eq!(entry.failures, round);
            assert_eq!(
                entry.status,
                if round == 3 { "abnormal" } else { "uncertain" }
            );
        }
        h.begin("a");
        h.observe(
            "a",
            "likes",
            Some("TIMEOUT"),
            Some(h.clock.now_ms() + 60_000),
            false,
            None,
        );
        h.finish("a", true);
        assert_eq!(h.entries("a")[0].failures, 3);
        h.begin("a");
        h.observe("a", "likes", None, None, false, None);
        h.finish("a", true);
        let entry = &h.entries("a")[0];
        assert_eq!(entry.status, "normal");
        assert_eq!(entry.failures, 0);
    }

    #[test]
    fn does_not_clear_a_failed_folder_with_a_successful_one_in_the_same_check() {
        let (_clock, mut h) = monitor();
        h.begin("a");
        h.observe(
            "a",
            "folderItems",
            Some("INVALID_RESPONSE"),
            None,
            true,
            None,
        );
        h.observe("a", "folderItems", None, None, false, None);
        h.finish("a", true);
        let entry = &h.entries("a")[0];
        assert_eq!(entry.status, "uncertain");
        assert_eq!(entry.failures, 1);
    }

    #[test]
    fn marks_explicit_refusal_and_ignores_cancellations_and_write_results() {
        let (_clock, mut h) = monitor();
        h.observe("a", "favorites", Some("RATE_LIMITED"), None, false, None);
        h.observe("a", "likes", None, None, false, None);
        h.observe("a", "favorites", Some("CANCELLED"), None, false, None);
        h.observe("a", "favoriteRemove", None, None, false, None);
        assert_eq!(h.snapshot("a")["status"], "abnormal");
        assert_eq!(h.entries("a").len(), 2);
        h.begin("a");
        h.finish("a", false);
        assert!(h.snapshot("a")["checkedAt"].is_null());
    }

    #[test]
    fn escalates_repeated_manual_favorites_rejections() {
        let (_clock, mut h) = monitor();
        for round in 1..=3 {
            h.begin("a");
            h.observe("a", "favorites", Some("API_REJECTED"), None, true, None);
            h.finish("a", true);
            let entry = &h.entries("a")[0];
            assert_eq!(entry.failures, round);
            assert_eq!(
                entry.status,
                if round == 3 { "abnormal" } else { "uncertain" }
            );
        }
        h.observe("b", "self", Some("API_REJECTED"), None, false, None);
        assert_eq!(h.entries("b")[0].status, "abnormal");
    }

    #[test]
    fn counts_multiple_failed_folders_once_per_round() {
        let (_clock, mut h) = monitor();
        for round in 1..=3 {
            h.begin("a");
            for folder in 0..3 {
                h.observe(
                    "a",
                    "folderItems",
                    Some("INVALID_RESPONSE"),
                    None,
                    false,
                    None,
                );
                h.observe(
                    "a",
                    "folderItems",
                    Some("INVALID_RESPONSE"),
                    None,
                    folder == 0,
                    None,
                );
            }
            h.finish("a", true);
            let entry = &h.entries("a")[0];
            assert_eq!(entry.failures, round);
            assert_eq!(
                entry.status,
                if round == 3 { "abnormal" } else { "uncertain" }
            );
        }
    }

    #[test]
    fn distinguishes_a_withheld_payload_from_an_explicit_risk_refusal() {
        let (clock, mut h) = monitor();
        h.begin("a");
        h.observe(
            "a",
            "favorites",
            Some("UPSTREAM_RISK_CONTROL"),
            Some(clock.now_ms() + 60_000),
            true,
            Some("payload.bare_envelope"),
        );
        h.finish("a", true);
        let entry = &h.entries("a")[0];
        assert_eq!(entry.status, "uncertain");
        assert_eq!(entry.failures, 1);

        h.begin("a");
        h.observe(
            "a",
            "favorites",
            Some("UPSTREAM_RISK_CONTROL"),
            Some(clock.now_ms() + 60_000),
            false,
            None,
        );
        h.finish("a", true);
        let entry = &h.entries("a")[0];
        assert_eq!(entry.status, "uncertain");
        assert_eq!(entry.failures, 1);

        h.observe(
            "b",
            "favorites",
            Some("UPSTREAM_RISK_CONTROL"),
            None,
            false,
            Some("envelope.risk_code"),
        );
        assert_eq!(h.snapshot("b")["status"], "abnormal");
    }

    #[test]
    fn expired_optional_success_does_not_override_fresh_required_checks() {
        let (clock, mut h) = monitor();
        h.observe("a", "folderItems", None, None, false, None);
        clock.advance(HEALTH_MAX_AGE + 1);
        for op in ["self", "likes", "favorites", "folders"] {
            h.observe("a", op, None, None, false, None);
        }
        assert_eq!(h.snapshot("a")["status"], "normal");
        h.observe(
            "a",
            "folderItems",
            Some("INVALID_RESPONSE"),
            None,
            false,
            None,
        );
        assert_eq!(h.snapshot("a")["status"], "uncertain");
        h.observe("a", "folderItems", Some("RATE_LIMITED"), None, false, None);
        assert_eq!(h.snapshot("a")["status"], "abnormal");
    }
}
