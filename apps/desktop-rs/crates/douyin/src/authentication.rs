//! `authentication.ts`: bounded, account-scoped login / verification interaction.

use crate::page_state::{AccessEvent, AccessTarget, InteractionKind, PageState};
use mylike_core::AppError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub type AuthBoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;
pub type CheckFn = Arc<dyn Fn() -> Result<(), AppError> + Send + Sync>;

pub trait AuthHost: Send + Sync {
    fn show<'a>(&'a self, account_id: &'a str) -> AuthBoxFuture<'a, Result<(), AppError>>;
    fn hide(&self, account_id: &str);
    fn set_interaction(&self, kind: Option<InteractionKind>);
    fn page_state<'a>(&'a self, account_id: &'a str) -> AuthBoxFuture<'a, PageState>;
    fn cancel_recovery(&self, account_id: &str) {
        let _ = account_id;
    }
}

pub trait AuthRunner: Send + Sync {
    fn run(
        &self,
        account_id: &str,
        action: std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), AppError>> + Send>>,
    ) -> AuthBoxFuture<'_, Result<(), AppError>>;
}

pub struct DirectRunner;
impl AuthRunner for DirectRunner {
    fn run(
        &self,
        _account_id: &str,
        action: std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), AppError>> + Send>>,
    ) -> AuthBoxFuture<'_, Result<(), AppError>> {
        action
    }
}

pub trait AuthProbe: Send + Sync {
    fn probe<'a>(
        &'a self,
        account_id: &'a str,
        target: Option<AccessTarget>,
        check: CheckFn,
        kind: InteractionKind,
    ) -> AuthBoxFuture<'a, Result<(), AppError>>;
}

#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub initial: u64,
    pub page: u64,
    pub login: u64,
    pub retry: u64,
    pub rejected: u64,
    pub wake_min: u64,
    pub session_ttl: u64,
    pub changed_delay: u64,
}

impl Default for AuthConfig {
    fn default() -> Self {
        Self {
            initial: 300,
            page: 500,
            login: 2000,
            retry: 3000,
            rejected: 30_000,
            wake_min: 500,
            session_ttl: 10 * 60_000,
            changed_delay: 100,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthSnapshot {
    pub account_id: String,
    pub kind: InteractionKind,
    pub status: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at: Option<i64>,
}

pub type ChangedFn = Arc<dyn Fn() + Send + Sync>;
pub type ReportFn = Arc<dyn Fn(&str, Value) + Send + Sync>;

#[derive(Clone)]
struct Session {
    id: u64,
    account_id: String,
    kind: InteractionKind,
    target: Option<AccessTarget>,
    revision: u64,
    expires: i64,
    retry_after: i64,
    last_wake: i64,
    started: i64,
}

struct AuthState {
    current: Option<Session>,
    snapshot: Option<AuthSnapshot>,
    timer_gen: u64,
    checking: bool,
}

type NowFn = Box<dyn Fn() -> i64 + Send + Sync>;

pub fn interaction_message(code: &str, kind: InteractionKind) -> &'static str {
    match code {
        "IDENTITY_MISMATCH" => "登录的抖音账号与当前账号不一致，请切回原账号。",
        "DUPLICATE_ACCOUNT" => "这个抖音账号已经添加，请切换到已有账号。",
        "WORK_UNAVAILABLE" | "CONTENT_UNAVAILABLE" => {
            "这条内容暂时无法访问，请返回后换一条内容再试。"
        }
        "UPSTREAM_CHANGED" => "当前版本暂时无法读取这部分内容，请查看更新或反馈问题。",
        "RATE_LIMITED" | "UPSTREAM_RISK_CONTROL" | "API_REJECTED" => {
            "抖音暂时无法完成检查，请稍后再试。已同步的内容会保留。"
        }
        "INVALID_RESPONSE" | "EMPTY_RESPONSE" | "EMPTY_PAGE" | "NO_AVAILABLE_ITEMS" => {
            "抖音暂时没有返回可用内容，请稍后再试；已同步的内容会保留。"
        }
        "NETWORK_ERROR" | "TIMEOUT" => "暂时无法连接抖音，正在重新尝试。",
        "BROWSER_NOT_READY" | "BROWSER_CRASHED" | "PAGE_CHANGED" => {
            "抖音窗口尚未准备好，请稍候；仍无响应时重新打开窗口。"
        }
        "AUTH_REQUIRED" | "LOGIN_PENDING" => "请在抖音窗口完成登录，完成后窗口会自动收起。",
        "VERIFICATION_REQUIRED" => "请完成抖音窗口中的验证，完成后窗口会自动收起。",
        _ => {
            if kind == InteractionKind::Login {
                "暂时无法确认登录状态，请稍后再试。"
            } else {
                "暂时无法完成检查，请稍后重试；已同步的内容会保留。"
            }
        }
    }
}

pub struct Authentication {
    inner: Arc<AuthInner>,
}

struct AuthInner {
    host: Arc<dyn AuthHost>,
    runner: Arc<dyn AuthRunner>,
    probe: Arc<dyn AuthProbe>,
    changed: ChangedFn,
    report: ReportFn,
    config: AuthConfig,
    now: NowFn,
    state: Mutex<AuthState>,
    seq: AtomicU64,
}

impl Authentication {
    pub fn new(
        host: Arc<dyn AuthHost>,
        runner: Arc<dyn AuthRunner>,
        probe: Arc<dyn AuthProbe>,
        changed: ChangedFn,
        report: ReportFn,
    ) -> Self {
        Self::with_config(
            host,
            runner,
            probe,
            changed,
            report,
            AuthConfig::default(),
            Box::new(crate::recovery::now_ms),
        )
    }
    pub fn with_config(
        host: Arc<dyn AuthHost>,
        runner: Arc<dyn AuthRunner>,
        probe: Arc<dyn AuthProbe>,
        changed: ChangedFn,
        report: ReportFn,
        config: AuthConfig,
        now: NowFn,
    ) -> Self {
        Self {
            inner: Arc::new(AuthInner {
                host,
                runner,
                probe,
                changed,
                report,
                config,
                now,
                state: Mutex::new(AuthState {
                    current: None,
                    snapshot: None,
                    timer_gen: 0,
                    checking: false,
                }),
                seq: AtomicU64::new(1),
            }),
        }
    }
    pub fn snapshot(&self) -> Option<AuthSnapshot> {
        self.inner.state.lock().unwrap().snapshot.clone()
    }
    pub fn target(&self, account_id: &str) -> Option<AccessTarget> {
        let state = self.inner.state.lock().unwrap();
        state
            .current
            .as_ref()
            .filter(|session| session.account_id == account_id)
            .and_then(|session| session.target.clone())
    }
    pub async fn open(
        &self,
        account_id: &str,
        kind: InteractionKind,
        target: Option<AccessTarget>,
        automatic: bool,
    ) -> Result<(), AppError> {
        self.inner
            .clone()
            .open_owned(account_id.to_string(), kind, target, automatic)
            .await
    }
    pub fn handle(&self, event: AccessEvent) {
        match event {
            AccessEvent::Changed { account_id } => {
                let session_id = {
                    let mut state = self.inner.state.lock().unwrap();
                    let Some(session) = state.current.as_mut() else {
                        return;
                    };
                    if session.account_id != account_id
                        || session.kind != InteractionKind::Login
                        || (self.inner.now)() < session.retry_after
                        || (self.inner.now)() - session.last_wake
                            < self.inner.config.wake_min as i64
                    {
                        return;
                    }
                    session.last_wake = (self.inner.now)();
                    session.revision += 1;
                    session.id
                };
                self.inner.host.cancel_recovery(&account_id);
                self.inner.report(
                    &account_id,
                    json!({ "kind": "auth", "message": "检测到登录态变化，作废旧核验并立即复查；尚未确认身份。" }),
                );
                self.inner
                    .schedule(session_id, self.inner.config.changed_delay);
            }
            AccessEvent::Closed { account_id } => {
                let state = self.inner.state.lock().unwrap();
                if state
                    .current
                    .as_ref()
                    .map(|s| s.account_id == account_id)
                    .unwrap_or(false)
                {
                    drop(state);
                    self.inner.report(
                        &account_id,
                        json!({
                            "kind": "auth",
                            "message": "登录 / 验证检测已取消，任务不会自动恢复。",
                            "code": "CANCELLED"
                        }),
                    );
                    self.inner.stop();
                }
            }
            AccessEvent::Required {
                account_id,
                kind,
                target,
            } => {
                let inner = self.inner.clone();
                tokio::spawn(async move {
                    let _ = inner.open_owned(account_id, kind, Some(target), true).await;
                });
            }
        }
    }
    pub fn stop(&self) {
        self.inner.stop();
    }
    pub fn session_expired_at_for_test(&self) -> Option<i64> {
        self.inner
            .state
            .lock()
            .unwrap()
            .current
            .as_ref()
            .map(|s| s.expires)
    }
}

impl AuthInner {
    fn now(&self) -> i64 {
        (self.now)()
    }
    fn update_state(
        &self,
        session: &Session,
        status: &str,
        message: &str,
        code: Option<&str>,
        retry_at: Option<i64>,
    ) {
        let snapshot = AuthSnapshot {
            account_id: session.account_id.clone(),
            kind: session.kind,
            status: status.to_string(),
            message: message.to_string(),
            code: code.filter(|c| !c.is_empty()).map(str::to_string),
            retry_at,
        };
        self.state.lock().unwrap().snapshot = Some(snapshot);
        (self.changed)();
    }
    fn stop(self: &Arc<Self>) {
        {
            let mut state = self.state.lock().unwrap();
            state.timer_gen = state.timer_gen.wrapping_add(1);
            state.current = None;
            state.snapshot = None;
        }
        self.host.set_interaction(None);
        (self.changed)();
    }
    fn schedule(self: &Arc<Self>, session_id: u64, delay_ms: u64) {
        let (generation, active) = {
            let mut state = self.state.lock().unwrap();
            state.timer_gen = state.timer_gen.wrapping_add(1);
            (
                state.timer_gen,
                state
                    .current
                    .as_ref()
                    .map(|s| s.id == session_id)
                    .unwrap_or(false),
            )
        };
        if !active {
            return;
        }
        let inner = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
            let still = {
                let state = inner.state.lock().unwrap();
                state.timer_gen == generation
                    && state
                        .current
                        .as_ref()
                        .map(|s| s.id == session_id)
                        .unwrap_or(false)
            };
            if still {
                inner.check(session_id).await;
            }
        });
    }
    fn valid(&self, session_id: u64, revision: u64) -> Result<(), AppError> {
        let state = self.state.lock().unwrap();
        let ok = state
            .current
            .as_ref()
            .map(|s| s.id == session_id && s.revision == revision)
            .unwrap_or(false);
        if ok {
            Ok(())
        } else {
            Err(AppError::new("CANCELLED", "登录或验证检测已取消。"))
        }
    }
    async fn open_owned(
        self: Arc<Self>,
        account_id: String,
        kind: InteractionKind,
        target: Option<AccessTarget>,
        automatic: bool,
    ) -> Result<(), AppError> {
        let existing_same = {
            let state = self.state.lock().unwrap();
            state
                .current
                .as_ref()
                .map(|s| s.account_id == account_id)
                .unwrap_or(false)
        };
        if existing_same {
            let mut effective_kind = kind;
            let mut schedule: Option<(u64, u64)> = None;
            {
                let mut state = self.state.lock().unwrap();
                if let Some(session) = state.current.as_mut() {
                    if kind == InteractionKind::Verification {
                        session.kind = kind;
                    }
                    if (session.target.is_none()
                        || session
                            .target
                            .as_ref()
                            .map(|t| t.operation == crate::page_request::Operation::SelfProfile)
                            .unwrap_or(false))
                        && target.is_some()
                        && target
                            .as_ref()
                            .map(|t| t.operation != crate::page_request::Operation::SelfProfile)
                            .unwrap_or(false)
                    {
                        session.target = target.clone();
                        session.revision += 1;
                    }
                    effective_kind = session.kind;
                    if !automatic {
                        let now = self.now();
                        session.expires = now + self.config.session_ttl as i64;
                        let delay = self
                            .config
                            .initial
                            .max((session.retry_after - now).max(0) as u64);
                        schedule = Some((session.id, delay));
                    }
                }
            }
            self.host.set_interaction(Some(effective_kind));
            if !automatic {
                if let Some((session_id, delay)) = schedule {
                    self.schedule(session_id, delay);
                }
                self.host.show(&account_id).await?;
            }
            return Ok(());
        }
        self.stop();
        let now = self.now();
        let session = Session {
            id: self.seq.fetch_add(1, Ordering::SeqCst),
            account_id: account_id.clone(),
            kind,
            target: target.clone(),
            revision: 0,
            expires: now + self.config.session_ttl as i64,
            retry_after: 0,
            last_wake: 0,
            started: now,
        };
        {
            let mut state = self.state.lock().unwrap();
            state.current = Some(session.clone());
        }
        self.report(
            &account_id,
            json!({
                "kind": "auth",
                "message": if kind == InteractionKind::Login { "开始登录检测。" } else { "开始人工验证检测，任务保持暂停。" }
            }),
        );
        self.host.set_interaction(Some(kind));
        self.update_state(
            &session,
            "waiting",
            if kind == InteractionKind::Login {
                "请在抖音窗口登录，完成后窗口会自动收起。"
            } else {
                "请完成抖音窗口中的验证，完成后窗口会自动收起。"
            },
            None,
            None,
        );
        match self.host.show(&account_id).await {
            Ok(()) => {
                let still = {
                    let state = self.state.lock().unwrap();
                    state
                        .current
                        .as_ref()
                        .map(|s| s.id == session.id)
                        .unwrap_or(false)
                };
                if still {
                    self.host.set_interaction(Some(session.kind));
                    self.report(
                        &account_id,
                        json!({
                            "kind": "auth",
                            "message": "登录 / 验证页面已就绪。",
                            "durationMs": self.now() - session.started
                        }),
                    );
                    self.schedule(session.id, self.config.initial);
                }
                Ok(())
            }
            Err(error) => {
                let still = {
                    let state = self.state.lock().unwrap();
                    state
                        .current
                        .as_ref()
                        .map(|s| s.id == session.id)
                        .unwrap_or(false)
                };
                if still {
                    let (code, message, retry_at) = public_error_parts(&error);
                    let text = interaction_message(&code, session.kind);
                    self.update_state(&session, "failed", text, Some(&code), retry_at);
                    let mut event = Map::new();
                    event.insert("kind".into(), json!("auth"));
                    event.insert("message".into(), json!(message));
                    event.insert("code".into(), json!(code));
                    self.report(&account_id, Value::Object(event));
                    self.schedule(session.id, self.config.page);
                }
                Err(error)
            }
        }
    }
    fn report(&self, account_id: &str, event: Value) {
        (self.report)(account_id, event);
    }
    async fn check(self: Arc<Self>, session_id: u64) {
        let session = {
            let mut state = self.state.lock().unwrap();
            let Some(current) = state.current.clone() else {
                return;
            };
            if current.id != session_id {
                return;
            }
            if state.checking {
                drop(state);
                self.schedule(session_id, self.config.page);
                return;
            }
            let now = self.now();
            if now >= current.expires {
                drop(state);
                self.update_state(
                    &current,
                    "failed",
                    "暂时无法确认登录状态，请重新打开抖音窗口后再试一次。",
                    Some("TIMEOUT"),
                    None,
                );
                self.report(
                    &current.account_id,
                    json!({
                        "kind": "auth",
                        "message": "自动检测达到 10 分钟上限，已暂停。",
                        "code": "TIMEOUT"
                    }),
                );
                return;
            }
            if now < current.retry_after {
                let wait = (current.retry_after - now) as u64;
                drop(state);
                self.schedule(session_id, wait);
                return;
            }
            state.checking = true;
            current
        };
        let revision = session.revision;
        let mut delay = self.config.retry;
        enum CheckOutcome {
            Completed,
            PageSkip,
        }
        let result: Result<CheckOutcome, AppError> = async {
            let state = self.host.page_state(&session.account_id).await;
            self.valid(session_id, revision)?;
            if !state.ready || state.captcha {
                return Ok(CheckOutcome::PageSkip);
            }
            self.update_state(
                &session,
                "checking",
                "正在检查登录状态，请稍候…",
                None,
                None,
            );
            let inner = self.clone();
            let session_clone = session.clone();
            let probe = self.probe.clone();
            let check_fn: CheckFn = {
                let inner = self.clone();
                Arc::new(move || inner.valid(session_id, revision))
            };
            let action = Box::pin(async move {
                check_fn()?;
                probe
                    .probe(
                        &session_clone.account_id,
                        session_clone.target.clone(),
                        check_fn.clone(),
                        session_clone.kind,
                    )
                    .await?;
                check_fn()?;
                let after = inner.host.page_state(&session_clone.account_id).await;
                check_fn()?;
                if !after.ready || after.captcha {
                    return Err(AppError::new(
                        "VERIFICATION_REQUIRED",
                        "请先完成窗口中的验证。",
                    ));
                }
                inner.host.hide(&session_clone.account_id);
                inner.report(
                    &session_clone.account_id,
                    json!({
                        "kind": "auth",
                        "message": "身份及所需接口核验成功，窗口已自动收起。",
                        "durationMs": inner.now() - session_clone.started
                    }),
                );
                inner.stop();
                Ok(())
            });
            let runner = self.runner.clone();
            let account_for_runner = session.account_id.clone();
            match runner.run(&account_for_runner, action).await {
                Ok(()) => Ok(CheckOutcome::Completed),
                Err(error) => Err(error),
            }
        }
        .await;
        let result = match result {
            Ok(CheckOutcome::PageSkip) => {
                delay = self.config.page;
                Ok(())
            }
            Ok(CheckOutcome::Completed) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = result {
            if matches!(
                error.code,
                "RATE_LIMITED" | "API_REJECTED" | "UPSTREAM_RISK_CONTROL"
            ) {
                let now = self.now();
                let mut state = self.state.lock().unwrap();
                if let Some(current) = state.current.as_mut().filter(|s| s.id == session_id) {
                    let wait = error.retry_at.unwrap_or(now + self.config.rejected as i64);
                    if current.retry_after < wait {
                        current.retry_after = wait;
                    }
                }
            }
            let still = {
                let state = self.state.lock().unwrap();
                state
                    .current
                    .as_ref()
                    .map(|s| s.id == session_id)
                    .unwrap_or(false)
            };
            if still {
                let (code, message, _retry_at) = public_error_parts(&error);
                let retry_after_now = {
                    let state = self.state.lock().unwrap();
                    state
                        .current
                        .as_ref()
                        .filter(|s| s.id == session_id)
                        .map(|s| s.retry_after)
                        .unwrap_or(0)
                };
                if !["AUTH_REQUIRED", "LOGIN_PENDING", "CANCELLED"].contains(&code.as_str()) {
                    let mut event = Map::new();
                    event.insert("kind".into(), json!("auth"));
                    event.insert("message".into(), json!(message));
                    event.insert("code".into(), json!(code));
                    self.report(&session.account_id, Value::Object(event));
                }
                let needs_decision = [
                    "IDENTITY_MISMATCH",
                    "DUPLICATE_ACCOUNT",
                    "WORK_UNAVAILABLE",
                    "CONTENT_UNAVAILABLE",
                    "UPSTREAM_CHANGED",
                ]
                .contains(&code.as_str());
                let rejected = needs_decision
                    || ["RATE_LIMITED", "API_REJECTED", "UPSTREAM_RISK_CONTROL"]
                        .contains(&code.as_str());
                let login = ["AUTH_REQUIRED", "LOGIN_PENDING"].contains(&code.as_str());
                let page = [
                    "BROWSER_NOT_READY",
                    "PAGE_CHANGED",
                    "VERIFICATION_REQUIRED",
                    "CANCELLED",
                ]
                .contains(&code.as_str());
                delay = if rejected {
                    self.config.rejected
                } else if login {
                    self.config.login
                } else if page {
                    self.config.page
                } else {
                    self.config.retry
                };
                let now = self.now();
                let wait = (retry_after_now - now).max(0) as u64;
                delay = delay.max(wait);
                let text = interaction_message(&code, session.kind);
                let retry_at_display = if retry_after_now > now {
                    Some(retry_after_now)
                } else {
                    None
                };
                self.update_state(
                    &session,
                    if needs_decision { "failed" } else { "waiting" },
                    text,
                    Some(&code),
                    retry_at_display,
                );
            }
        }
        {
            let mut state = self.state.lock().unwrap();
            state.checking = false;
            let still = state
                .current
                .as_ref()
                .map(|s| s.id == session_id)
                .unwrap_or(false);
            drop(state);
            if still {
                self.schedule(session_id, delay);
            }
        }
    }
}

pub fn public_error_parts(error: &AppError) -> (String, String, Option<i64>) {
    (
        error.code.to_string(),
        error.message.clone(),
        error.retry_at,
    )
}
