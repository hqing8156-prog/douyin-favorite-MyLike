//! Port of `tests/unit/authentication.test.ts` using paused tokio time.

use mylike_core::AppError;
use mylike_douyin::authentication::{
    AuthBoxFuture, AuthConfig, AuthHost, AuthProbe, Authentication, CheckFn, DirectRunner,
};
use mylike_douyin::page_state::{AccessEvent, AccessTarget, InteractionKind, PageState};
use mylike_douyin::read_recovery::{rebuild_read_page, retryable_read, PageProgress};
use mylike_douyin::Operation;
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;

#[derive(Clone)]
struct TestClock(Arc<AtomicI64>);

impl TestClock {
    fn new() -> Self {
        Self(Arc::new(AtomicI64::new(1_000_000)))
    }
    fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
    fn add(&self, ms: u64) {
        self.0.fetch_add(ms as i64, Ordering::SeqCst);
    }
}

struct HostState {
    show_results: VecDeque<Result<(), AppError>>,
    page_state: PageState,
    show_calls: usize,
    hidden: Vec<String>,
    cancel_calls: Vec<String>,
    interactions: Vec<Option<InteractionKind>>,
    on_cancel: Option<Arc<dyn Fn() + Send + Sync>>,
}

struct MockHost {
    state: Mutex<HostState>,
}

impl MockHost {
    fn new() -> Self {
        Self {
            state: Mutex::new(HostState {
                show_results: VecDeque::new(),
                page_state: PageState {
                    ready: true,
                    captcha: false,
                },
                show_calls: 0,
                hidden: Vec::new(),
                cancel_calls: Vec::new(),
                interactions: Vec::new(),
                on_cancel: None,
            }),
        }
    }
    fn push_show_error(&self, error: AppError) {
        self.state
            .lock()
            .unwrap()
            .show_results
            .push_back(Err(error));
    }
    fn set_page_state(&self, state: PageState) {
        self.state.lock().unwrap().page_state = state;
    }
    fn set_on_cancel(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        self.state.lock().unwrap().on_cancel = Some(callback);
    }
    fn hide_calls(&self) -> usize {
        self.state.lock().unwrap().hidden.len()
    }
    fn show_calls(&self) -> usize {
        self.state.lock().unwrap().show_calls
    }
    fn cancel_calls(&self) -> usize {
        self.state.lock().unwrap().cancel_calls.len()
    }
}

impl AuthHost for MockHost {
    fn show<'a>(&'a self, _account_id: &'a str) -> AuthBoxFuture<'a, Result<(), AppError>> {
        let result = {
            let mut state = self.state.lock().unwrap();
            state.show_calls += 1;
            state.show_results.pop_front().unwrap_or(Ok(()))
        };
        Box::pin(async move { result })
    }
    fn hide(&self, account_id: &str) {
        self.state
            .lock()
            .unwrap()
            .hidden
            .push(account_id.to_string());
    }
    fn set_interaction(&self, kind: Option<InteractionKind>) {
        self.state.lock().unwrap().interactions.push(kind);
    }
    fn page_state<'a>(&'a self, _account_id: &'a str) -> AuthBoxFuture<'a, PageState> {
        let state = self.state.lock().unwrap().page_state;
        Box::pin(async move { state })
    }
    fn cancel_recovery(&self, account_id: &str) {
        let callback = {
            let mut state = self.state.lock().unwrap();
            state.cancel_calls.push(account_id.to_string());
            state.on_cancel.clone()
        };
        if let Some(callback) = callback {
            callback();
        }
    }
}

type ProbeHandler = Arc<
    dyn Fn(
            String,
            Option<AccessTarget>,
            CheckFn,
            InteractionKind,
        ) -> AuthBoxFuture<'static, Result<(), AppError>>
        + Send
        + Sync,
>;

struct ProbeCall {
    account_id: String,
    target: Option<AccessTarget>,
    kind: InteractionKind,
}

struct MockProbe {
    calls: Mutex<Vec<ProbeCall>>,
    handler: Mutex<ProbeHandler>,
}

impl MockProbe {
    fn new() -> Self {
        let default: ProbeHandler = Arc::new(|_account, _target, check, _kind| {
            let result = check();
            Box::pin(async move { result })
        });
        Self {
            calls: Mutex::new(Vec::new()),
            handler: Mutex::new(default),
        }
    }
    fn set_handler(&self, handler: ProbeHandler) {
        *self.handler.lock().unwrap() = handler;
    }
    fn calls(&self) -> Vec<(String, Option<AccessTarget>, InteractionKind)> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|call| (call.account_id.clone(), call.target.clone(), call.kind))
            .collect()
    }
    fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

impl AuthProbe for MockProbe {
    fn probe<'a>(
        &'a self,
        account_id: &'a str,
        target: Option<AccessTarget>,
        check: CheckFn,
        kind: InteractionKind,
    ) -> AuthBoxFuture<'a, Result<(), AppError>> {
        self.calls.lock().unwrap().push(ProbeCall {
            account_id: account_id.to_string(),
            target: target.clone(),
            kind,
        });
        let handler = self.handler.lock().unwrap().clone();
        let account = account_id.to_string();
        Box::pin(async move { handler(account, target, check, kind).await })
    }
}

fn success_handler() -> ProbeHandler {
    Arc::new(|_account, _target, check, _kind| {
        let result = check();
        Box::pin(async move { result })
    })
}

fn reject_handler(code: &'static str, message: &'static str) -> ProbeHandler {
    Arc::new(move |_account, _target, _check, _kind| {
        Box::pin(async move { Err(AppError::new(code, message)) })
    })
}

fn error_handler(errors: Vec<AppError>) -> ProbeHandler {
    let queue = Arc::new(Mutex::new(VecDeque::from(errors)));
    Arc::new(move |_account, _target, check, _kind| {
        let next = queue.lock().unwrap().pop_front();
        match next {
            Some(error) => Box::pin(async move { Err(error) }),
            None => {
                let result = check();
                Box::pin(async move { result })
            }
        }
    })
}

fn hanging_handler() -> (
    ProbeHandler,
    Arc<Mutex<Option<oneshot::Sender<Result<(), AppError>>>>>,
) {
    let slot: Arc<Mutex<Option<oneshot::Sender<Result<(), AppError>>>>> =
        Arc::new(Mutex::new(None));
    let slot_clone = slot.clone();
    let handler: ProbeHandler = Arc::new(move |_account, _target, check, _kind| {
        let (tx, rx) = oneshot::channel();
        *slot_clone.lock().unwrap() = Some(tx);
        Box::pin(async move {
            match rx.await {
                Ok(Ok(())) => check(),
                Ok(Err(error)) => Err(error),
                Err(_) => Err(AppError::new("CANCELLED", "dropped")),
            }
        })
    });
    (handler, slot)
}

struct Fixture {
    auth: Authentication,
    host: Arc<MockHost>,
    probe: Arc<MockProbe>,
    reports: Arc<Mutex<Vec<(String, Value)>>>,
    clock: TestClock,
}

fn fixture() -> Fixture {
    let clock = TestClock::new();
    let host = Arc::new(MockHost::new());
    let probe = Arc::new(MockProbe::new());
    let reports = Arc::new(Mutex::new(Vec::new()));
    let report_fn = {
        let reports = reports.clone();
        Arc::new(move |account: &str, event: Value| {
            reports.lock().unwrap().push((account.to_string(), event));
        })
    };
    let changed_fn = Arc::new(|| {});
    let now_clock = clock.clone();
    let auth = Authentication::with_config(
        host.clone(),
        Arc::new(DirectRunner),
        probe.clone(),
        changed_fn,
        report_fn,
        AuthConfig::default(),
        Box::new(move || now_clock.now()),
    );
    Fixture {
        auth,
        host,
        probe,
        reports,
        clock,
    }
}

async fn flush() {
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
}

async fn advance(clock: &TestClock, ms: u64) {
    // Let newly spawned timer tasks register their sleep before moving time.
    flush().await;
    clock.add(ms);
    tokio::time::advance(Duration::from_millis(ms)).await;
    flush().await;
}

fn target(operation: Operation, pairs: &[(&str, &str)]) -> AccessTarget {
    AccessTarget {
        operation,
        parameters: pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect::<BTreeMap<_, _>>(),
    }
}

#[tokio::test(start_paused = true)]
async fn hides_login_only_after_scoped_identity_probe_succeeds() {
    let f = fixture();
    f.auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap();
    assert_eq!(f.host.hide_calls(), 0);
    advance(&f.clock, 299).await;
    assert_eq!(f.probe.call_count(), 0);
    advance(&f.clock, 1).await;
    let calls = f.probe.calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "a");
    assert_eq!(calls[0].1, None);
    assert_eq!(calls[0].2, InteractionKind::Login);
    assert_eq!(f.host.hide_calls(), 1);
    assert!(f.auth.snapshot().is_none());
    advance(&f.clock, 60_000).await;
    assert_eq!(f.probe.call_count(), 1);
}

#[tokio::test(start_paused = true)]
async fn continues_bounded_detection_after_initial_navigation_failure() {
    let f = fixture();
    f.host.push_show_error(AppError::new(
        "BROWSER_NOT_READY",
        "initial navigation failed",
    ));
    let error = f
        .auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap_err();
    assert!(error.message.contains("initial navigation failed"));
    let reports = f.reports.lock().unwrap().clone();
    assert!(reports
        .iter()
        .any(|(_, event)| event["kind"] == "auth" && event["code"] == "BROWSER_NOT_READY"));
    f.host.set_page_state(PageState {
        ready: false,
        captcha: false,
    });
    advance(&f.clock, 500).await;
    assert_eq!(f.probe.call_count(), 0);
    f.host.set_page_state(PageState {
        ready: true,
        captcha: false,
    });
    advance(&f.clock, 500).await;
    assert_eq!(f.host.hide_calls(), 1);
    assert_eq!(f.host.show_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn does_not_probe_or_hide_while_captcha_is_visible() {
    let f = fixture();
    f.host.set_page_state(PageState {
        ready: true,
        captcha: true,
    });
    let target = target(Operation::Likes, &[("max_cursor", "123")]);
    f.auth
        .open(
            "a",
            InteractionKind::Verification,
            Some(target.clone()),
            false,
        )
        .await
        .unwrap();
    advance(&f.clock, 7000).await;
    assert_eq!(f.probe.call_count(), 0);
    assert_eq!(f.host.hide_calls(), 0);
    f.host.set_page_state(PageState {
        ready: true,
        captcha: false,
    });
    advance(&f.clock, 500).await;
    let calls = f.probe.calls();
    assert_eq!(calls[0].1, Some(target));
    assert_eq!(f.host.hide_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn bounded_probe_frequency_while_original_interface_is_limited() {
    let f = fixture();
    f.probe
        .set_handler(reject_handler("RATE_LIMITED", "limited"));
    f.auth
        .open(
            "a",
            InteractionKind::Verification,
            Some(target(
                Operation::FolderItems,
                &[("collects_id", "99"), ("cursor", "8")],
            )),
            false,
        )
        .await
        .unwrap();
    advance(&f.clock, 300).await;
    assert_eq!(f.probe.call_count(), 1);
    advance(&f.clock, 29_700).await;
    assert_eq!(f.probe.call_count(), 1);
    assert_eq!(f.host.hide_calls(), 0);
    f.probe.set_handler(success_handler());
    advance(&f.clock, 300).await;
    assert_eq!(f.host.hide_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn discards_late_completion_after_window_closed_or_account_changed() {
    let f = fixture();
    let (handler, finish) = hanging_handler();
    f.probe.set_handler(handler);
    f.auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap();
    advance(&f.clock, 1200).await;
    f.auth.handle(AccessEvent::Closed {
        account_id: "a".into(),
    });
    let sender = finish.lock().unwrap().take().unwrap();
    let _ = sender.send(Ok(()));
    advance(&f.clock, 10_000).await;
    assert_eq!(f.host.hide_calls(), 0);
    assert_eq!(f.probe.call_count(), 1);
    assert!(f.auth.snapshot().is_none());
}

#[tokio::test(start_paused = true)]
async fn outdated_self_only_probe_cannot_finish_after_upgrade() {
    let f = fixture();
    let (handler, finish) = hanging_handler();
    f.probe.set_handler(handler);
    f.auth
        .open("a", InteractionKind::Verification, None, false)
        .await
        .unwrap();
    advance(&f.clock, 1200).await;
    let upgraded = target(Operation::Likes, &[("max_cursor", "10")]);
    f.auth.handle(AccessEvent::Required {
        account_id: "a".into(),
        kind: InteractionKind::Verification,
        target: upgraded.clone(),
    });
    flush().await;
    let sender = finish.lock().unwrap().take().unwrap();
    let _ = sender.send(Ok(()));
    advance(&f.clock, 1).await;
    assert_eq!(f.host.hide_calls(), 0);
    f.probe.set_handler(success_handler());
    advance(&f.clock, 5000).await;
    let calls = f.probe.calls();
    assert!(calls.len() >= 2);
    assert_eq!(calls[1].1, Some(upgraded));
    assert_eq!(f.host.hide_calls(), 1);
    assert_eq!(f.host.show_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn leaves_mismatched_accounts_visible_and_bounds_automatic_checking() {
    let f = fixture();
    f.probe
        .set_handler(reject_handler("IDENTITY_MISMATCH", "账号不一致"));
    f.auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap();
    advance(&f.clock, 1200).await;
    let snapshot = f.auth.snapshot().unwrap();
    assert_eq!(snapshot.status, "failed");
    assert_eq!(snapshot.code.as_deref(), Some("IDENTITY_MISMATCH"));
    assert_eq!(
        snapshot.message,
        "登录的抖音账号与当前账号不一致，请切回原账号。"
    );
    assert_eq!(f.host.hide_calls(), 0);
    advance(&f.clock, 630_000).await;
    let count = f.probe.call_count();
    assert!(count <= 21, "probe count {count}");
    advance(&f.clock, 60_000).await;
    assert_eq!(f.probe.call_count(), count);
}

#[tokio::test(start_paused = true)]
async fn polls_login_every_two_seconds_after_auth_required() {
    for code in ["AUTH_REQUIRED", "LOGIN_PENDING"] {
        let f = fixture();
        f.probe
            .set_handler(error_handler(vec![AppError::new(code, "not logged in")]));
        f.auth
            .open("a", InteractionKind::Login, None, false)
            .await
            .unwrap();
        advance(&f.clock, 300).await;
        assert_eq!(f.probe.call_count(), 1);
        assert_eq!(f.host.hide_calls(), 0);
        advance(&f.clock, 1999).await;
        assert_eq!(f.probe.call_count(), 1);
        advance(&f.clock, 1).await;
        assert_eq!(f.probe.call_count(), 2);
        assert_eq!(f.host.hide_calls(), 1);
    }
}

#[tokio::test(start_paused = true)]
async fn does_not_overlap_slow_probes_or_close_before_identity_result() {
    let f = fixture();
    let (handler, finish) = hanging_handler();
    f.probe.set_handler(handler);
    f.auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap();
    advance(&f.clock, 10_000).await;
    assert_eq!(f.probe.call_count(), 1);
    assert_eq!(f.host.hide_calls(), 0);
    let sender = finish.lock().unwrap().take().unwrap();
    let _ = sender.send(Ok(()));
    advance(&f.clock, 1).await;
    assert_eq!(f.host.hide_calls(), 1);
}

#[test]
fn verification_rate_limit_mismatch_and_rejection_are_not_retryable() {
    for code in [
        "VERIFICATION_REQUIRED",
        "AUTH_REQUIRED",
        "RATE_LIMITED",
        "IDENTITY_MISMATCH",
        "API_REJECTED",
        "PAGINATION_STALLED",
    ] {
        assert!(!retryable_read(code), "{code}");
    }
    assert!(retryable_read("INVALID_RESPONSE"));
    assert!(rebuild_read_page("TIMEOUT", 1, false));
    assert!(!rebuild_read_page("TIMEOUT", 0, false));
    assert!(!rebuild_read_page("TIMEOUT", 1, true));
}

#[tokio::test(start_paused = true)]
async fn wakes_login_check_on_changed_credentials_and_discards_old_probe() {
    let f = fixture();
    let (handler, finish) = hanging_handler();
    f.probe.set_handler(handler);
    let slot = finish.clone();
    f.host.set_on_cancel(Arc::new(move || {
        if let Some(sender) = slot.lock().unwrap().take() {
            let _ = sender.send(Err(AppError::new("CANCELLED", "old probe")));
        }
    }));
    f.auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap();
    advance(&f.clock, 300).await;
    f.auth.handle(AccessEvent::Changed {
        account_id: "b".into(),
    });
    assert_eq!(f.host.cancel_calls(), 0);
    f.auth.handle(AccessEvent::Changed {
        account_id: "a".into(),
    });
    assert_eq!(f.host.hide_calls(), 0);
    assert_eq!(f.host.cancel_calls(), 1);
    f.probe.set_handler(success_handler());
    advance(&f.clock, 600).await;
    assert_eq!(f.probe.call_count(), 2);
    assert_eq!(f.host.hide_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn changed_cookie_hints_do_not_bypass_explicit_rate_limit_cooldown() {
    let f = fixture();
    f.probe.set_handler(error_handler(vec![AppError::new(
        "RATE_LIMITED",
        "limited",
    )]));
    f.auth
        .open("a", InteractionKind::Login, None, false)
        .await
        .unwrap();
    advance(&f.clock, 300).await;
    f.auth.handle(AccessEvent::Changed {
        account_id: "a".into(),
    });
    advance(&f.clock, 29_000).await;
    assert_eq!(f.probe.call_count(), 1);
    assert_eq!(f.host.cancel_calls(), 0);
    advance(&f.clock, 1000).await;
    assert_eq!(f.probe.call_count(), 2);
    assert_eq!(f.host.hide_calls(), 1);
}

#[test]
fn page_progress_is_scoped_to_phase_or_folder_and_accepts_terminal_page() {
    let mut progress = PageProgress::new();
    progress
        .check("all", &["1".into(), "2".into()], true)
        .unwrap();
    progress
        .check("all", &["2".into(), "1".into()], true)
        .unwrap();
    progress
        .check("folder:8", &["1".into(), "2".into()], true)
        .unwrap();
    progress
        .check("folder:8", &["2".into(), "1".into()], true)
        .unwrap();
    progress
        .check("folder:8", &["1".into(), "2".into()], false)
        .unwrap();
    assert!(progress
        .check("folder:9", &["1".into(), "2".into()], true)
        .is_ok());
}

#[tokio::test(start_paused = true)]
async fn reopening_window_does_not_bypass_shared_wait() {
    let f = fixture();
    let retry_at = f.clock.now() + 60_000;
    f.probe.set_handler(error_handler(vec![AppError::new(
        "UPSTREAM_RISK_CONTROL",
        "limited",
    )
    .with_rule("envelope.risk_code")
    .with_retry_at(retry_at)]));
    f.auth
        .open(
            "a",
            InteractionKind::Verification,
            Some(target(Operation::Favorites, &[("cursor", "0")])),
            false,
        )
        .await
        .unwrap();
    advance(&f.clock, 300).await;
    let snapshot = f.auth.snapshot().unwrap();
    assert_eq!(snapshot.status, "waiting");
    assert_eq!(snapshot.code.as_deref(), Some("UPSTREAM_RISK_CONTROL"));
    assert_eq!(snapshot.retry_at, Some(retry_at));
    f.auth
        .open("a", InteractionKind::Verification, None, false)
        .await
        .unwrap();
    f.auth.handle(AccessEvent::Changed {
        account_id: "a".into(),
    });
    advance(&f.clock, 59_699).await;
    assert_eq!(f.probe.call_count(), 1);
    assert_eq!(f.host.hide_calls(), 0);
    f.probe.set_handler(success_handler());
    advance(&f.clock, 1).await;
    assert_eq!(f.probe.call_count(), 2);
    assert_eq!(f.host.hide_calls(), 1);
}

#[tokio::test(start_paused = true)]
async fn technical_codes_never_claim_verification_or_login_success() {
    for code in [
        "INVALID_RESPONSE",
        "EMPTY_RESPONSE",
        "EMPTY_PAGE",
        "NO_AVAILABLE_ITEMS",
    ] {
        let f = fixture();
        f.probe
            .set_handler(reject_handler(code, "fixture technical response"));
        f.auth
            .open(
                "a",
                InteractionKind::Verification,
                Some(target(Operation::Favorites, &[("cursor", "0")])),
                false,
            )
            .await
            .unwrap();
        advance(&f.clock, 300).await;
        let snapshot = f.auth.snapshot().unwrap();
        assert_eq!(snapshot.code.as_deref(), Some(code));
        assert_eq!(
            snapshot.message,
            "抖音暂时没有返回可用内容，请稍后再试；已同步的内容会保留。"
        );
        assert!(!snapshot.message.contains("fixture"));
        assert_eq!(f.host.hide_calls(), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn unclassified_failure_is_neutral_and_requests_login_only_on_auth_evidence() {
    let f = fixture();
    f.probe.set_handler(error_handler(vec![
        AppError::new("INTERNAL_ERROR", "fixture internal failure"),
        AppError::new("AUTH_REQUIRED", "fixture expired login"),
    ]));
    f.auth
        .open(
            "a",
            InteractionKind::Verification,
            Some(target(Operation::Favorites, &[("cursor", "0")])),
            false,
        )
        .await
        .unwrap();
    advance(&f.clock, 300).await;
    assert_eq!(
        f.auth.snapshot().unwrap().message,
        "暂时无法完成检查，请稍后重试；已同步的内容会保留。"
    );
    advance(&f.clock, 3000).await;
    assert_eq!(
        f.auth.snapshot().unwrap().message,
        "请在抖音窗口完成登录，完成后窗口会自动收起。"
    );
}
