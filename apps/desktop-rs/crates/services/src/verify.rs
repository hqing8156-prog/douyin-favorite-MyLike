//! Write-then-read-back verification (README pitfalls 15 and 17).
//!
//! A platform write answering `status_code=0` is **not** proof the write took
//! effect: favourite actions are silently rate-limited and folder writes are
//! eventually consistent. Every write therefore polls a read-back probe
//! (`detail` / `folders` / `folderItems`) up to 8 times, 600 ms apart.

use crate::BoxFuture;
use mylike_core::AppError;
use std::future::Future;

/// Default read-back attempts (README pitfall 15: "最多 8 次 × 600 ms").
pub const VERIFY_ATTEMPTS: u32 = 8;
/// Default spacing between read-back attempts.
pub const VERIFY_INTERVAL_MS: i64 = 600;

/// Codes that must stop the poll loop instead of being retried: the platform
/// asked us to back off (or the session is no longer usable).
const ABORT_CODES: &[&str] = &[
    "RATE_LIMITED",
    "UPSTREAM_RISK_CONTROL",
    "VERIFICATION_REQUIRED",
    "AUTH_REQUIRED",
    "LOGIN_PENDING",
    "IDENTITY_MISMATCH",
    "CANCELLED",
];

#[derive(Debug, Clone, Copy)]
pub struct VerifyOptions {
    pub attempts: u32,
    pub interval_ms: i64,
}

impl Default for VerifyOptions {
    fn default() -> Self {
        Self {
            attempts: VERIFY_ATTEMPTS,
            interval_ms: VERIFY_INTERVAL_MS,
        }
    }
}

/// Polls `read_back` until it reports the write took effect.
///
/// * `Ok(attempts_used)` — confirmed.
/// * `Err(WRITE_UNCONFIRMED)` — the platform accepted the request but the
///   read-back never showed the effect (silent rate limiting); the caller must
///   keep the local record and **not** resend automatically.
/// * any other error — a read-back failure that must stop the loop (cooldown,
///   verification, cancellation); `retry_at` is preserved.
pub async fn write_and_verify<F, Fut>(
    mut read_back: F,
    options: VerifyOptions,
) -> Result<u32, AppError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<bool, AppError>>,
{
    let attempts = options.attempts.max(1);
    for attempt in 1..=attempts {
        match read_back().await {
            Ok(true) => return Ok(attempt),
            Ok(false) => {}
            Err(error) => {
                if ABORT_CODES.contains(&error.code) {
                    return Err(error);
                }
                // A transient read failure is evidence-free; keep polling until
                // the budget runs out, then report the original failure.
                if attempt == attempts {
                    return Err(error);
                }
            }
        }
        if attempt < attempts {
            tokio::time::sleep(std::time::Duration::from_millis(
                options.interval_ms.max(0) as u64
            ))
            .await;
        }
    }
    Err(AppError::new(
        "WRITE_UNCONFIRMED",
        "平台接受了请求，但多次读回仍未确认结果；本地记录已保留，未自动重发，请在抖音原页核对。",
    ))
}

/// Convenience wrapper for probes that need to build a boxed future (closures
/// capturing an `Arc` client).
pub fn verify_with<F>(
    read_back: F,
    options: VerifyOptions,
) -> BoxFuture<'static, Result<u32, AppError>>
where
    F: FnMut() -> BoxFuture<'static, Result<bool, AppError>> + Send + 'static,
{
    Box::pin(async move {
        let mut read_back = read_back;
        write_and_verify(move || read_back(), options).await
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    #[tokio::test(start_paused = true)]
    async fn confirms_on_a_later_attempt() {
        let calls = Arc::new(AtomicU32::new(0));
        let counter = calls.clone();
        let result = write_and_verify(
            move || {
                let counter = counter.clone();
                async move {
                    let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(n >= 3)
                }
            },
            VerifyOptions::default(),
        )
        .await;
        assert_eq!(result.unwrap(), 3);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn reports_unconfirmed_after_the_budget() {
        let calls = Arc::new(AtomicU32::new(0));
        let counter = calls.clone();
        let error = write_and_verify(
            move || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    Ok(false)
                }
            },
            VerifyOptions::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "WRITE_UNCONFIRMED");
        assert_eq!(calls.load(Ordering::SeqCst), VERIFY_ATTEMPTS);
    }

    #[tokio::test(start_paused = true)]
    async fn cooldown_errors_stop_the_loop_immediately() {
        let calls = Arc::new(AtomicU32::new(0));
        let counter = calls.clone();
        let error = write_and_verify(
            move || {
                let counter = counter.clone();
                async move {
                    counter.fetch_add(1, Ordering::SeqCst);
                    Err(AppError::new("RATE_LIMITED", "限流").with_retry_at(42))
                }
            },
            VerifyOptions::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "RATE_LIMITED");
        assert_eq!(error.retry_at, Some(42));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
