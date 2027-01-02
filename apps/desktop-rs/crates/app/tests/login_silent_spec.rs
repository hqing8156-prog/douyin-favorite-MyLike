//! `login` must verify an existing session silently before showing the
//! interactive Douyin window.

use mylike_app::testing::{build, ACCOUNT};
use mylike_core::AppError;
use mylike_douyin::Operation;
use serde_json::{json, Value};

fn self_reply() -> Value {
    json!({ "user": { "sec_uid": "remote-a", "nickname": "A" } })
}

#[tokio::test]
async fn login_verifies_silently_when_the_session_still_works() {
    let harness = build();
    harness
        .engine
        .reply(Operation::SelfProfile, self_reply());

    let result = harness
        .app
        .dispatch("login", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap();

    assert_eq!(result, json!({ "status": "valid" }));
    assert!(
        harness.engine.shown.lock().unwrap().is_empty(),
        "a valid session must not flash the Douyin window"
    );
    let calls = harness.engine.calls.lock().unwrap();
    assert!(calls.iter().any(|(account, operation, _, options)| {
        account == ACCOUNT
            && *operation == Operation::SelfProfile
            && options.recovery
            && options.login_check
    }));
    drop(calls);
    let snapshot = harness.app.dispatch("snapshot", json!({})).await.unwrap();
    assert_eq!(snapshot["authentication"], Value::Null);
}

#[tokio::test]
async fn login_opens_the_window_when_the_session_needs_a_person() {
    let harness = build();
    harness.engine.fail(
        Operation::SelfProfile,
        AppError::new("API_REJECTED", "尚未登录"),
    );

    let result = harness
        .app
        .dispatch("login", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap();

    assert_eq!(result, json!({ "status": "window" }));
    assert_eq!(
        harness.engine.shown.lock().unwrap().as_slice(),
        &[ACCOUNT.to_string()]
    );
    let snapshot = harness.app.dispatch("snapshot", json!({})).await.unwrap();
    assert_eq!(snapshot["authentication"]["status"], "waiting");
    assert_eq!(snapshot["authentication"]["kind"], "login");
}

#[tokio::test]
async fn login_opens_a_verification_window_when_the_page_shows_a_captcha() {
    let harness = build();
    harness.engine.fail(
        Operation::SelfProfile,
        AppError::new("VERIFICATION_REQUIRED", "请完成验证"),
    );
    harness.engine.set_page_state(mylike_douyin::page_state::PageState {
        ready: true,
        captcha: true,
    });

    let result = harness
        .app
        .dispatch("login", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap();

    assert_eq!(result, json!({ "status": "window" }));
    assert_eq!(
        harness.engine.shown.lock().unwrap().as_slice(),
        &[ACCOUNT.to_string()]
    );
    let snapshot = harness.app.dispatch("snapshot", json!({})).await.unwrap();
    assert_eq!(snapshot["authentication"]["kind"], "verification");
}
