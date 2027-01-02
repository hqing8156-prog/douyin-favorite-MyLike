//! Engine orchestration tests driven by `FakeHostFactory` (no WebView2).

use mylike_core::AppError;
use mylike_douyin::engine::{
    author_profile_page, profile_dir_for, DouyinEngine, HostKind, PageEvent, PageHost,
};
use mylike_douyin::page_state::{AccessEvent, AccessTarget, InteractionKind, PageState};
use mylike_douyin::testing::{FakeFetchReply, FakeHostFactory, FakeReply};
use mylike_douyin::{EngineConfig, Operation, RequestOptions};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn params(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn test_config(label: &str) -> EngineConfig {
    let dir =
        std::env::temp_dir().join(format!("mylike-douyin-{label}-{}", mylike_core::uuid_v4()));
    EngineConfig {
        poll_interval_ms: 5,
        request_timeout_ms: 150,
        wall_timeout_ms: 500,
        page_ready_timeout_ms: 500,
        page_ready_poll_ms: 5,
        probe_page_state_timeout_ms: 100,
        idle_release_ms: 0,
        watch_interval_ms: 60_000,
        max_attempts: 1,
        user_data_dir: dir,
    }
}

#[allow(dead_code)]
struct Harness {
    engine: DouyinEngine,
    factory: Arc<FakeHostFactory>,
    events: Arc<Mutex<Vec<Value>>>,
    attention: Arc<Mutex<Vec<AccessEvent>>>,
    availability: Arc<Mutex<Vec<(String, String, bool)>>>,
    clock: Arc<Mutex<i64>>,
}

fn harness(label: &str, mutate: impl FnOnce(&mut EngineConfig)) -> Harness {
    let mut config = test_config(label);
    mutate(&mut config);
    let factory = Arc::new(FakeHostFactory::new());
    let events = Arc::new(Mutex::new(Vec::new()));
    let attention = Arc::new(Mutex::new(Vec::new()));
    let availability = Arc::new(Mutex::new(Vec::new()));
    let engine = DouyinEngine::new(factory.clone(), config, Arc::new(|| {}));
    let e = events.clone();
    engine.set_observer(Some(Arc::new(move |_account, event| {
        e.lock().unwrap().push(event);
    })));
    let a = attention.clone();
    engine.set_attention_handler(Some(Arc::new(move |event| {
        a.lock().unwrap().push(event);
    })));
    let av = availability.clone();
    engine.set_availability_handler(Some(Arc::new(move |account, work, available| {
        av.lock()
            .unwrap()
            .push((account.to_string(), work.to_string(), available));
    })));
    Harness {
        engine,
        factory,
        events,
        attention,
        availability,
        clock: Arc::new(Mutex::new(0)),
    }
}

fn self_body(sec_uid: &str) -> String {
    json!({
        "status_code": 0,
        "user": { "sec_uid": sec_uid, "nickname": "tester" }
    })
    .to_string()
}

fn likes_body(work_id: &str) -> String {
    json!({
        "status_code": 0,
        "aweme_list": [{ "aweme_id": work_id, "desc": "hello" }],
        "has_more": 0,
        "max_cursor": "0"
    })
    .to_string()
}

#[tokio::test]
async fn normal_response_parses_records_event_and_releases() {
    let h = harness("normal", |_| {});
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: likes_body("7381234567890123456"),
            after_page_state: None,
        },
    );
    let data = h
        .engine
        .request(
            "a",
            Operation::Likes,
            params(&[("max_cursor", "0")]),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        data["aweme_list"][0]["aweme_id"],
        json!("7381234567890123456")
    );
    let created = h.factory.created();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].kind, HostKind::Account);
    assert_eq!(
        created[0].profile_dir,
        profile_dir_for(&h.engine_config_user_dir(), "a")
    );
    let host = h.factory.last_host("a").unwrap();
    assert_eq!(
        host.loaded_urls(),
        vec!["https://www.douyin.com/user/self?showTab=like".to_string()]
    );
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], json!("request"));
    assert_eq!(events[0]["operation"], json!("likes"));
    assert_eq!(events[0]["status"], json!(200));
    assert_eq!(events[0]["responseType"], json!("terminal-list"));
    assert_eq!(events[0]["count"], json!(1));
    assert!(events[0].get("code").is_none());

    let snapshot = h.engine.snapshot();
    assert_eq!(snapshot.account_id.as_deref(), Some("a"));
    h.engine.release();
    assert!(host.is_closed());
    let snapshot = h.engine.snapshot();
    assert_eq!(snapshot.account_id, None);
    assert_eq!(snapshot.status, mylike_douyin::EngineStatus::Stopped);
}

trait EngineUserDir {
    fn engine_config_user_dir(&self) -> std::path::PathBuf;
}
impl EngineUserDir for Harness {
    fn engine_config_user_dir(&self) -> std::path::PathBuf {
        self.factory
            .created()
            .first()
            .map(|c| {
                c.profile_dir
                    .parent()
                    .and_then(|p| p.parent())
                    .map(|p| p.to_path_buf())
                    .unwrap()
            })
            .unwrap_or_default()
    }
}

#[tokio::test]
async fn wall_timeout_aborts_page_and_returns_timeout_without_internal_retry() {
    let h = harness("retry-ok", |config| {
        config.wall_timeout_ms = 80;
        config.poll_interval_ms = 5;
    });
    h.factory.push_reply("a", FakeReply::Hang);
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: self_body("MS4wLjABAAAA_example-123"),
            after_page_state: None,
        },
    );
    let started = Instant::now();
    let error = h
        .engine
        .request(
            "a",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    let elapsed = started.elapsed();
    assert_eq!(error.code, "TIMEOUT");
    assert!(elapsed >= Duration::from_millis(70), "elapsed {elapsed:?}");
    let host = h.factory.last_host("a").unwrap();
    // The abort evaluation is spawned fire-and-forget; give it a moment.
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(host.abort_calls() >= 1);
    assert_eq!(host.request_calls(), 1, "engine must not retry internally");
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["code"], json!("TIMEOUT"));
    assert_eq!(events[0]["rule"], json!("transport.timeout"));
}

#[tokio::test]
async fn retry_that_still_times_out_reports_timeout_without_recovery_penalty() {
    let h = harness("retry-fail", |config| {
        config.wall_timeout_ms = 40;
        config.poll_interval_ms = 4;
    });
    h.factory.push_reply("a", FakeReply::Hang);
    h.factory.push_reply("a", FakeReply::Hang);
    let error = h
        .engine
        .request(
            "a",
            Operation::Likes,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "TIMEOUT");
    assert_eq!(error.rule, None);
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["code"], json!("TIMEOUT"));
    assert_eq!(events[0]["rule"], json!("transport.timeout"));
    assert!(h.engine.recovery("a").is_empty());
    let host = h.factory.last_host("a").unwrap();
    assert_eq!(host.request_calls(), 1, "engine must not retry internally");
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(host.abort_calls() >= 1);
}

#[tokio::test]
async fn page_reported_timeout_and_network_error_are_returned_without_retry() {
    for name in ["TIMEOUT", "NETWORK_ERROR"] {
        let h = harness(&format!("slot-{}", name.to_lowercase()), |_| {});
        h.factory.push_reply("a", FakeReply::SlotError(name.into()));
        h.factory.push_reply(
            "a",
            FakeReply::Immediate {
                status: 200,
                body: likes_body("1"),
                after_page_state: None,
            },
        );
        let error = h
            .engine
            .request(
                "a",
                Operation::Likes,
                params(&[]),
                RequestOptions::default(),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, name);
        let host = h.factory.last_host("a").unwrap();
        assert_eq!(host.request_calls(), 1, "{name} must not trigger a retry");
    }
}

#[tokio::test]
async fn host_eval_timeout_and_network_error_are_returned_without_retry() {
    for name in ["TIMEOUT", "NETWORK_ERROR"] {
        let h = harness(&format!("eval-{}", name.to_lowercase()), |_| {});
        h.factory.push_reply(
            "a",
            FakeReply::StartError(AppError::new(name, "页面脚本执行失败。")),
        );
        h.factory.push_reply(
            "a",
            FakeReply::Immediate {
                status: 200,
                body: likes_body("1"),
                after_page_state: None,
            },
        );
        let error = h
            .engine
            .request(
                "a",
                Operation::Likes,
                params(&[]),
                RequestOptions::default(),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, name);
        let host = h.factory.last_host("a").unwrap();
        assert_eq!(host.request_calls(), 1, "{name} must not trigger a retry");
    }
}

#[tokio::test]
async fn page_not_ready_is_rejected_before_sending_a_request() {
    let h = harness("not-ready", |_| {});
    h.engine.show("a").await.unwrap();
    h.factory.set_page_state(
        "a",
        PageState {
            ready: false,
            captcha: false,
        },
    );
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: likes_body("1"),
            after_page_state: None,
        },
    );
    let error = h
        .engine
        .request(
            "a",
            Operation::Likes,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "BROWSER_NOT_READY");
    assert_eq!(error.message, "抖音页面尚未就绪，请稍候再试。");
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["code"], json!("BROWSER_NOT_READY"));
    assert_eq!(events[0]["rule"], json!("page.not_ready"));
}

#[tokio::test]
async fn visible_captcha_before_request_requires_attention() {
    let h = harness("captcha-before", |_| {});
    h.engine.show("a").await.unwrap();
    h.factory.set_page_state(
        "a",
        PageState {
            ready: true,
            captcha: true,
        },
    );
    let error = h
        .engine
        .request(
            "a",
            Operation::Favorites,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "VERIFICATION_REQUIRED");
    assert!(error.message.contains("检测到安全验证"));
    let attention = h.attention.lock().unwrap().clone();
    assert!(attention.iter().any(|event| matches!(
        event,
        AccessEvent::Required { account_id, kind: InteractionKind::Verification, .. } if account_id == "a"
    )));
    assert!(h.engine.recovery("a").is_empty());
}

#[tokio::test]
async fn captcha_after_response_rejects_uncommitted_read() {
    let h = harness("captcha-after", |_| {});
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: self_body("MS4wLjABAAAA_example-123"),
            after_page_state: Some(PageState {
                ready: true,
                captcha: true,
            }),
        },
    );
    let error = h
        .engine
        .request(
            "a",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "VERIFICATION_REQUIRED");
    assert!(error.message.contains("当前响应未提交"));
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["code"], json!("VERIFICATION_REQUIRED"));
    assert_eq!(events[0]["rule"], json!("page.challenge"));
}

#[tokio::test]
async fn catch_upgrades_failure_when_captcha_dom_evidence_appears() {
    let h = harness("captcha-upgrade", |_| {});
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: "{\"status_code\":8}".to_string(),
            after_page_state: Some(PageState {
                ready: true,
                captcha: true,
            }),
        },
    );
    let error = h
        .engine
        .request(
            "a",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "VERIFICATION_REQUIRED");
    assert!(error.message.contains("请在抖音窗口完成后继续"));
    assert!(h.engine.recovery("a").is_empty());
    let attention = h.attention.lock().unwrap().clone();
    assert!(attention.iter().any(|event| matches!(
        event,
        AccessEvent::Required {
            kind: InteractionKind::Verification,
            ..
        }
    )));
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events[0]["code"], json!("VERIFICATION_REQUIRED"));
    assert_eq!(events[0]["rule"], json!("page.challenge"));
}

#[tokio::test]
async fn non_zero_status_code_write_is_rejected_and_write_ack_skips_after_state() {
    let h = harness("write-status", |_| {});
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: json!({ "status_code": 3009006, "status_msg": "文字含有敏感信息" }).to_string(),
            after_page_state: None,
        },
    );
    let error = h
        .engine
        .request(
            "a",
            Operation::FavoriteFolderCreate,
            params(&[("action", "1"), ("collects_name", "x")]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "API_REJECTED");
    assert_eq!(error.rule, Some("envelope.rejected"));
    assert!(h.engine.recovery("a").is_empty());

    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: "{\"status_code\":0}".to_string(),
            after_page_state: Some(PageState {
                ready: true,
                captcha: true,
            }),
        },
    );
    let data = h
        .engine
        .request(
            "a",
            Operation::FavoriteFolderCreate,
            params(&[("action", "0"), ("collects_name", "renamed")]),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(data["status_code"], json!(0));
    let events = h.events.lock().unwrap().clone();
    assert_eq!(events.len(), 2);
    assert_eq!(events[1]["operation"], json!("favoriteFolderRenameCloud"));
    assert_eq!(events[1]["status"], json!(200));
}

#[tokio::test]
async fn early_retry_is_refused_without_touching_window_or_observer() {
    let h = harness("early-reject", |_| {});
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 429,
            body: "{}".to_string(),
            after_page_state: None,
        },
    );
    let first = h
        .engine
        .request(
            "a",
            Operation::Favorites,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(first.code, "RATE_LIMITED");
    assert!(first.retry_at.is_some());
    let state = h.engine.recovery("a");
    assert_eq!(state.len(), 1);
    assert_eq!(state[0].code, "RATE_LIMITED");
    assert_eq!(state[0].retry_at, first.retry_at.unwrap());
    assert_eq!(h.events.lock().unwrap().len(), 1);
    let host = h.factory.last_host("a").unwrap();
    let eval_count = host.eval_count();
    let created_before = h.factory.created().len();

    for _ in 0..3 {
        let error = h
            .engine
            .request(
                "a",
                Operation::Favorites,
                params(&[]),
                RequestOptions::default(),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, "RATE_LIMITED");
        assert_eq!(error.retry_at, Some(state[0].retry_at));
    }
    assert_eq!(h.events.lock().unwrap().len(), 1);
    assert_eq!(h.factory.created().len(), created_before);
    assert_eq!(host.eval_count(), eval_count);
    h.engine.assert_available("a", Operation::Detail).unwrap();

    h.engine.release();
    assert_eq!(h.engine.recovery("a").len(), 1);
    assert_eq!(h.events.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn interaction_guard_and_attention_gate() {
    let h = harness("attention", |_| {});
    h.engine.show("a").await.unwrap();
    h.engine.set_interaction(Some(InteractionKind::Login));
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: self_body("MS4wLjABAAAA_example-123"),
            after_page_state: None,
        },
    );
    let error = h
        .engine
        .request(
            "a",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "AUTH_REQUIRED");
    assert_eq!(
        error.message,
        "请先在抖音窗口完成登录或验证，再手动继续任务。"
    );
    let attention = h.attention.lock().unwrap().clone();
    assert!(attention.iter().any(|event| matches!(
        event,
        AccessEvent::Required {
            kind: InteractionKind::Login,
            ..
        }
    )));

    h.engine.set_interaction(None);
    h.attention.lock().unwrap().clear();
    h.engine.dismiss_attention("a");
    let host = h.factory.last_host("a").unwrap();
    assert!(host.hide_count() >= 1);
    assert!(h
        .attention
        .lock()
        .unwrap()
        .iter()
        .any(|event| matches!(event, AccessEvent::Closed { account_id } if account_id == "a")));
    let count = h.attention.lock().unwrap().len();
    h.engine.require_attention(
        "a",
        InteractionKind::Verification,
        AccessTarget::self_target(),
    );
    assert_eq!(
        h.attention.lock().unwrap().len(),
        count,
        "suppressed attention"
    );
    h.engine.allow_attention();
    h.engine.require_attention(
        "a",
        InteractionKind::Verification,
        AccessTarget::self_target(),
    );
    assert_eq!(h.attention.lock().unwrap().len(), count + 1);
}

#[tokio::test]
async fn multi_account_slots_are_isolated_and_run_concurrently() {
    let h = harness("multi", |config| {
        config.wall_timeout_ms = 120;
        config.poll_interval_ms = 5;
    });
    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: self_body("MS4wLjABAAAA_account_a"),
            after_page_state: None,
        },
    );
    h.factory.push_reply(
        "b",
        FakeReply::Immediate {
            status: 200,
            body: self_body("MS4wLjABAAAA_account_b"),
            after_page_state: None,
        },
    );
    let (a, b) = tokio::join!(
        h.engine.request(
            "a",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default()
        ),
        h.engine.request(
            "b",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default()
        )
    );
    assert_eq!(
        a.unwrap()["user"]["sec_uid"],
        json!("MS4wLjABAAAA_account_a")
    );
    assert_eq!(
        b.unwrap()["user"]["sec_uid"],
        json!("MS4wLjABAAAA_account_b")
    );
    let created = h.factory.created();
    assert_eq!(created.len(), 2);
    assert_ne!(created[0].profile_dir, created[1].profile_dir);
    assert!(
        created[0].profile_dir.ends_with("profiles/a")
            || created[0].profile_dir.ends_with("profiles\\a")
    );
    assert!(
        created[1].profile_dir.ends_with("profiles/b")
            || created[1].profile_dir.ends_with("profiles\\b")
    );
    // Releasing one account must not close the other.
    h.engine.release();
    assert!(h.factory.last_host("a").unwrap().is_closed());
    assert!(h.factory.last_host("b").unwrap().is_closed());

    // Concurrency: two hanging accounts each hit their own wall timeout in
    // parallel (~120ms) rather than serializing (~240ms).
    let h = harness("multi-concurrent", |config| {
        config.wall_timeout_ms = 120;
        config.poll_interval_ms = 5;
    });
    h.factory.push_reply("a", FakeReply::Hang);
    h.factory.push_reply("a", FakeReply::Hang);
    h.factory.push_reply("b", FakeReply::Hang);
    h.factory.push_reply("b", FakeReply::Hang);
    let started = Instant::now();
    let (a, b) = tokio::join!(
        h.engine.request(
            "a",
            Operation::Likes,
            params(&[]),
            RequestOptions::default()
        ),
        h.engine.request(
            "b",
            Operation::Likes,
            params(&[]),
            RequestOptions::default()
        )
    );
    let elapsed = started.elapsed();
    assert_eq!(a.unwrap_err().code, "TIMEOUT");
    assert_eq!(b.unwrap_err().code, "TIMEOUT");
    assert!(
        elapsed < Duration::from_millis(220),
        "expected concurrent wall timeouts, got {elapsed:?}"
    );
}

#[tokio::test]
async fn release_logout_clear_caches_and_purge() {
    let h = harness("lifecycle", |_| {});
    h.engine.show("a").await.unwrap();
    let host = h.factory.last_host("a").unwrap();
    assert!(host.is_visible());
    h.engine.release();
    assert!(host.is_closed());

    h.factory.push_reply(
        "a",
        FakeReply::Immediate {
            status: 200,
            body: self_body("MS4wLjABAAAA_example-123"),
            after_page_state: None,
        },
    );
    h.engine
        .request(
            "a",
            Operation::SelfProfile,
            params(&[]),
            RequestOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(h.factory.created().len(), 2);
    let host2 = h.factory.last_host("a").unwrap();
    h.engine.logout("a").await.unwrap();
    assert_eq!(host2.clear_data_calls(), 1);
    h.engine.clear_caches("a").await.unwrap();
    assert_eq!(host2.clear_cache_calls(), 1);

    let profile = profile_dir_for(
        &h.factory.created()[0]
            .profile_dir
            .parent()
            .unwrap()
            .parent()
            .unwrap(),
        "a",
    );
    std::fs::create_dir_all(&profile).unwrap();
    h.engine.purge_account("a").await.unwrap();
    assert!(host2.is_closed());
    assert!(!profile.exists());
}

#[tokio::test]
async fn author_profile_window_reuses_whitelists_and_reports_failures() {
    let h = harness("author", |_| {});
    h.engine
        .open_author_profile("account-a", Some("author_123"), None)
        .await
        .unwrap();
    let created = h.factory.created();
    assert_eq!(created.len(), 1);
    assert_eq!(created[0].kind, HostKind::Author);
    assert!(
        created[0].profile_dir.ends_with("profiles/account-a")
            || created[0].profile_dir.ends_with("profiles\\account-a")
    );
    let host = created[0].host.clone();
    assert_eq!(
        host.loaded_urls(),
        vec!["https://www.douyin.com/user/author_123".to_string()]
    );
    assert_eq!(host.show_count(), 1);

    h.engine
        .open_author_profile("account-a", Some("author_123"), None)
        .await
        .unwrap();
    assert_eq!(h.factory.created().len(), 1);
    assert_eq!(host.show_count(), 2);
    assert_eq!(host.focus_count(), 1);
    assert_eq!(host.loaded_urls().len(), 1);

    h.engine
        .open_author_profile("account-a", Some("author_456"), None)
        .await
        .unwrap();
    assert_eq!(h.factory.created().len(), 1);
    assert_eq!(host.loaded_urls().len(), 2);
    assert_eq!(
        host.loaded_urls()[1],
        "https://www.douyin.com/user/author_456"
    );

    let error = h
        .engine
        .open_author_profile("account-a", Some("bad/id"), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");
    let error = h
        .engine
        .open_author_profile("account-a", None, Some("https://example.com/user/nope"))
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_INPUT");
    assert_eq!(h.factory.created().len(), 1);

    // Failed navigation on reuse destroys the window and reports a clear error.
    h.factory.fail_next_load(
        "https://www.douyin.com/user/author_789",
        AppError::new("X", "network unavailable"),
    );
    let error = h
        .engine
        .open_author_profile("account-a", Some("author_789"), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "OPEN_BROWSER_FAILED");
    assert!(host.is_closed());
    h.engine
        .open_author_profile("account-a", Some("author_789"), None)
        .await
        .unwrap();
    assert_eq!(h.factory.created().len(), 2);
    let host2 = h.factory.last_host("account-a").unwrap();
    assert_eq!(
        host2.loaded_urls(),
        vec!["https://www.douyin.com/user/author_789".to_string()]
    );

    // New-window load failure also destroys the window and reports failure.
    h.factory.fail_next_load(
        "https://www.douyin.com/user/author_fail",
        AppError::new("X", "fail"),
    );
    let error = h
        .engine
        .open_author_profile("account-b", Some("author_fail"), None)
        .await
        .unwrap_err();
    assert_eq!(error.code, "OPEN_BROWSER_FAILED");
    let failed_host = h.factory.last_host("account-b").unwrap();
    assert!(failed_host.is_closed());
    assert!(author_profile_page(
        "https://www.douyin.com/user/author_123"
    ));
    assert!(!author_profile_page(
        "https://www.douyin.com:8443/user/author_123"
    ));
    assert!(!author_profile_page("https://example.com/user/author_123"));
}

#[tokio::test]
async fn fetch_bytes_roundtrips_through_page_and_reports_size_errors() {
    let h = harness("fetch-bytes", |_| {});
    h.factory.push_fetch_reply(FakeFetchReply::Bytes {
        status: 200,
        content_type: Some("image/jpeg".into()),
        bytes: vec![1, 2, 3, 4, 5],
    });
    let response = h
        .engine
        .fetch_bytes("a", "https://p3.douyinpic.com/a.jpg")
        .await
        .unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.content_type.as_deref(), Some("image/jpeg"));
    assert_eq!(response.bytes, vec![1, 2, 3, 4, 5]);

    h.factory
        .push_fetch_reply(FakeFetchReply::SlotError("TOO_LARGE".into()));
    let error = h
        .engine
        .fetch_bytes("a", "https://p3.douyinpic.com/big.jpg")
        .await
        .unwrap_err();
    assert_eq!(error.code, "INVALID_RESPONSE");
    assert_eq!(error.rule, Some("body.oversized"));
}

#[tokio::test]
async fn watcher_cancels_in_flight_read_when_captcha_appears() {
    let h = harness("watcher", |config| {
        config.watch_interval_ms = 10;
        config.wall_timeout_ms = 500;
        config.poll_interval_ms = 5;
    });
    h.engine.show("a").await.unwrap();
    h.factory.push_reply("a", FakeReply::Hang);
    let engine = h.engine.clone();
    let request = tokio::spawn(async move {
        engine
            .request(
                "a",
                Operation::Likes,
                params(&[]),
                RequestOptions::default(),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    h.factory.set_page_state(
        "a",
        PageState {
            ready: true,
            captcha: true,
        },
    );
    let result = tokio::time::timeout(Duration::from_millis(300), request)
        .await
        .expect("watcher should cancel request")
        .unwrap();
    let error = result.unwrap_err();
    assert_eq!(error.code, "VERIFICATION_REQUIRED");
    assert!(error.message.contains("检测到安全验证"));
    let attention = h.attention.lock().unwrap().clone();
    assert!(attention.iter().any(|event| matches!(
        event,
        AccessEvent::Required {
            kind: InteractionKind::Verification,
            ..
        }
    )));
}

#[tokio::test]
async fn navigation_event_discards_in_flight_response() {
    let h = harness("nav", |config| {
        config.wall_timeout_ms = 500;
        config.poll_interval_ms = 5;
    });
    h.engine.show("a").await.unwrap();
    h.factory.push_reply("a", FakeReply::Hang);
    let engine = h.engine.clone();
    let request = tokio::spawn(async move {
        engine
            .request(
                "a",
                Operation::Likes,
                params(&[]),
                RequestOptions::default(),
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    let host = h.factory.last_host("a").unwrap();
    host.emit_event(PageEvent::NavigationStarted { main_frame: true });
    let result = tokio::time::timeout(Duration::from_millis(200), request)
        .await
        .expect("navigation should cancel request")
        .unwrap();
    assert_eq!(result.unwrap_err().code, "PAGE_CHANGED");
}

#[tokio::test]
async fn cookie_changes_notify_login_attention() {
    let h = harness("cookies", |_| {});
    h.engine.show("a").await.unwrap();
    h.engine.set_interaction(Some(InteractionKind::Login));
    let host = h.factory.last_host("a").unwrap();
    host.emit_event(PageEvent::CookieChanged {
        name: "sessionid".into(),
        value: "v1".into(),
        domain: ".douyin.com".into(),
        removed: false,
    });
    let attention = h.attention.lock().unwrap().clone();
    assert!(attention
        .iter()
        .any(|event| matches!(event, AccessEvent::Changed { account_id } if account_id == "a")));
    // Same value again does not emit a second hint.
    host.emit_event(PageEvent::CookieChanged {
        name: "sessionid".into(),
        value: "v1".into(),
        domain: ".douyin.com".into(),
        removed: false,
    });
    assert_eq!(h.attention.lock().unwrap().len(), attention.len());
    // Cookie changes for other domains / removed cookies are ignored.
    host.emit_event(PageEvent::CookieChanged {
        name: "sessionid".into(),
        value: "v2".into(),
        domain: ".example.com".into(),
        removed: false,
    });
    assert_eq!(h.attention.lock().unwrap().len(), attention.len());
}
