//! `cover-precache`: the scheduling and paging logic of
//! `Application.precacheExpiringCovers` / `scheduleCoverPrecache`
//! (`application.ts:1193-1280`).
//!
//! The timer itself belongs to the shell; everything that decides *what* to
//! download, *what* to skip and *what* to log is pure enough to drive with
//! fakes (`tests/cover_precache_spec.rs`).

use crate::ports::CoverCache;
use crate::recovery::failure_reason;
use mylike_core::media_url_expired;
use mylike_services::log_file::LogFile;
use mylike_services::traits::Store;
use serde_json::{json, Value};
use std::sync::Mutex;

/// `expiringCoverWorks` page size.
pub const PRECACHE_PAGE: usize = 120;
/// `COVER_DOWNLOAD_INTERVAL_MS`.
pub const COVER_DOWNLOAD_INTERVAL_MS: i64 = 200;
/// Default delay before a queued precache run starts.
pub const PRECACHE_DELAY_MS: i64 = 5_000;
/// Delay before the pending account is retried after a busy run.
pub const PRECACHE_RETRY_DELAY_MS: i64 = 1_000;

/// `coverPrecache*` fields of `Application`.
#[derive(Debug, Default, Clone)]
pub struct PrecacheState {
    pub queued_account: Option<String>,
    pub pending_account: Option<String>,
    pub running: bool,
    pub announced: bool,
}

/// Conditions that stop a precache run from the outside.
pub trait PrecacheGate: Send + Sync {
    fn closing(&self) -> bool;
    fn cover_refresh_running(&self) -> bool;
}

/// Never stops a run (unit tests that do not exercise the gate).
#[derive(Debug, Default, Clone, Copy)]
pub struct OpenGate;

impl PrecacheGate for OpenGate {
    fn closing(&self) -> bool {
        false
    }
    fn cover_refresh_running(&self) -> bool {
        false
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PrecacheOutcome {
    pub cached: usize,
    pub skipped: usize,
    pub failed: usize,
    /// The run stopped early because the app is closing or the manual cover
    /// task took over.
    pub interrupted: bool,
}

/// `scheduleCoverPrecache`: remembers the account and reports whether the
/// caller still has to arm a timer (a pending timer keeps its slot).
pub fn schedule(state: &mut PrecacheState, account_id: &str, enabled: bool, closing: bool) -> bool {
    if !enabled || account_id.is_empty() || closing {
        return false;
    }
    state.queued_account = Some(account_id.to_string());
    true
}

/// Pops the account a fired timer should run for.
pub fn take_queued(state: &mut PrecacheState) -> Option<String> {
    state.queued_account.take()
}

/// `precacheExpiringCovers`: copies soon-expiring signed covers into the local
/// cache. It never calls the detail endpoint, so it cannot trigger a
/// verification prompt.
#[allow(clippy::too_many_arguments)]
pub async fn precache_expiring_covers(
    store: &dyn Store,
    covers: &dyn CoverCache,
    logs: &LogFile,
    state: &Mutex<PrecacheState>,
    gate: &dyn PrecacheGate,
    account_id: &str,
    now_ms: i64,
) -> PrecacheOutcome {
    let mut outcome = PrecacheOutcome::default();
    {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.running || gate.cover_refresh_running() {
            guard.pending_account = Some(account_id.to_string());
            return outcome;
        }
        guard.running = true;
    }

    let mut announced = false;
    let run = async {
        let mut offset = 0usize;
        loop {
            if gate.closing() || gate.cover_refresh_running() {
                outcome.interrupted = true;
                return;
            }
            let page = match store.call(
                "expiringCoverWorks",
                json!({ "accountId": account_id, "offset": offset, "limit": PRECACHE_PAGE }),
            ) {
                Ok(page) => page,
                Err(error) => {
                    logs.append(
                        "cover-refresh.log",
                        &format!(
                            "{} 自动预缓存中断：{}",
                            iso_timestamp(now_ms),
                            error.message
                        ),
                    );
                    outcome.interrupted = true;
                    return;
                }
            };
            let Some(items) = page.as_array() else {
                break;
            };
            if items.is_empty() {
                break;
            }
            for work in items {
                if gate.closing() || gate.cover_refresh_running() {
                    outcome.interrupted = true;
                    return;
                }
                let url = work
                    .get("coverUrl")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if url.is_empty() || media_url_expired(&url, now_ms) {
                    continue;
                }
                if covers.cached(&url).await.unwrap_or(false) {
                    outcome.skipped += 1;
                    continue;
                }
                match covers.cache(&url, Some(account_id)).await {
                    Ok(()) => outcome.cached += 1,
                    Err(error) => {
                        outcome.failed += 1;
                        let work_id = work.get("id").and_then(Value::as_str).unwrap_or("");
                        logs.append(
                            "cover-refresh.log",
                            &format!(
                                "{} 自动预缓存失败，作品 {}：{}",
                                iso_timestamp(now_ms),
                                work_id,
                                failure_reason(&error)
                            ),
                        );
                    }
                }
                if COVER_DOWNLOAD_INTERVAL_MS > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(
                        COVER_DOWNLOAD_INTERVAL_MS as u64,
                    ))
                    .await;
                }
            }
            if items.len() < PRECACHE_PAGE {
                break;
            }
            offset += PRECACHE_PAGE;
        }
        announced = outcome.cached > 0
            || outcome.failed > 0
            || (outcome.skipped > 0 && !state.lock().unwrap_or_else(|p| p.into_inner()).announced);
        if announced {
            logs.append(
                "cover-refresh.log",
                &format!(
                    "{} 自动预缓存结束：下载 {} 张，已有缓存 {} 张，失败 {} 条。",
                    iso_timestamp(now_ms),
                    outcome.cached,
                    outcome.skipped,
                    outcome.failed
                ),
            );
        }
    }
    .await;

    let _ = run;
    let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
    if announced {
        guard.announced = true;
    }
    guard.running = false;
    let pending = guard.pending_account.take();
    if let Some(pending) = pending {
        if !gate.closing() {
            guard.queued_account = Some(pending);
        }
    }
    outcome
}

/// `new Date().toISOString()` for a millisecond epoch (UTC).
pub fn iso_timestamp(ms: i64) -> String {
    let (days, millis_of_day) = {
        let day = ms.div_euclid(86_400_000);
        let rest = ms.rem_euclid(86_400_000);
        (day, rest)
    };
    let (year, month, day) = civil_from_days(days);
    let hours = millis_of_day / 3_600_000;
    let minutes = (millis_of_day % 3_600_000) / 60_000;
    let seconds = (millis_of_day % 60_000) / 1000;
    let millis = millis_of_day % 1000;
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z")
}

/// Howard Hinnant's `civil_from_days`.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_timestamps_match_javascript() {
        assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_timestamp(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
        assert_eq!(iso_timestamp(1_709_164_800_000), "2024-02-29T00:00:00.000Z");
        assert_eq!(iso_timestamp(-1), "1969-12-31T23:59:59.999Z");
    }

    #[test]
    fn scheduling_requires_a_cache_and_a_live_app() {
        let mut state = PrecacheState::default();
        assert!(!schedule(&mut state, "", true, false));
        assert!(!schedule(&mut state, "a", false, false));
        assert!(!schedule(&mut state, "a", true, true));
        assert!(state.queued_account.is_none());

        assert!(schedule(&mut state, "a", true, false));
        assert_eq!(state.queued_account.as_deref(), Some("a"));
        // A newer account replaces the queued one; the timer slot is unchanged.
        assert!(schedule(&mut state, "b", true, false));
        assert_eq!(take_queued(&mut state).as_deref(), Some("b"));
        assert_eq!(take_queued(&mut state), None);
    }
}
