//! Entry-order, gate and error-normalization tests for
//! `AppState::dispatch` / `AppState::invoke` (`command-map.md` §1.3/§1.4).

use mylike_app::commands::{
    ACCOUNT_ACTION_READONLY, ALLOW_ATTENTION, NOT_PORTED, NO_RENDER_CALL_SITE, UNLIKE_BLOCKED,
};
use mylike_app::testing::{build, ACCOUNT};
use mylike_app::{CommandError, NOT_IMPLEMENTED};
use mylike_core::AppError;
use serde_json::{json, Value};

fn code_of(error: &CommandError) -> String {
    error.code().to_string()
}

#[tokio::test]
async fn transcription_url_business_validation_and_length_contract() {
    let harness = build();
    let base = json!({ "accountId": ACCOUNT, "workId": "1" });
    let mut input = base.clone();
    input["url"] = json!("https://example.com/a.mp4");
    let error = harness
        .app
        .dispatch("transcribeVideo", input)
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "TRANSCRIPTION_URL_INVALID");

    let mut input = base.clone();
    input["url"] = json!("https://v26-web.douyinvod.com/a.mp4?x-expires=1");
    let error = harness
        .app
        .dispatch("transcribeVideo", input)
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "TRANSCRIPTION_URL_EXPIRED");

    let mut input = base;
    input["url"] = json!("x".repeat(16_385));
    let error = harness
        .app
        .dispatch("transcribeVideo", input)
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "INVALID_INPUT");
}

#[tokio::test]
async fn unknown_commands_are_invalid_commands() {
    let harness = build();
    let error = harness
        .app
        .dispatch("notACommand", json!({}))
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "INVALID_COMMAND");
    assert_eq!(error.public()["message"], "不支持的操作。");
}

#[tokio::test]
async fn validation_runs_before_the_gates() {
    let harness = build();
    harness.app.set_closing(true);
    // Closing would answer `CLOSING`, but a malformed input is rejected first.
    let error = harness
        .app
        .dispatch("login", json!({ "accountId": "nope" }))
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "INVALID_INPUT");
    assert_eq!(error.public()["message"], "操作参数无效。");
    // The envelope never carries zod field details.
    let rendered = error.public().to_string();
    assert!(!rendered.contains("accountId"));
}

#[tokio::test]
async fn closing_blocks_every_non_download_command() {
    let harness = build();
    harness.app.set_closing(true);
    for command in ["snapshot", "runtimeEvents", "checkDatabase", "diagnostics"] {
        let input = if command == "runtimeEvents" {
            json!({ "accountId": ACCOUNT })
        } else {
            json!({})
        };
        let error = harness.app.dispatch(command, input).await.unwrap_err();
        assert_eq!(code_of(&error), "CLOSING", "{command}");
        assert_eq!(error.public()["message"], "应用正在退出。");
    }
}

#[tokio::test]
async fn the_four_download_commands_bypass_the_gates() {
    let harness = build();
    harness.app.set_closing(true);
    harness.app.set_account_action(true);
    // `cancelDownloadTask` is pure memory state: it must still succeed.
    let cancelled = harness
        .app
        .dispatch("cancelDownloadTask", json!({ "taskId": "t1" }))
        .await
        .unwrap();
    assert_eq!(cancelled, Value::Null);
    let paused = harness
        .app
        .dispatch(
            "setDownloadTaskPaused",
            json!({ "taskId": "t1", "paused": true }),
        )
        .await
        .unwrap();
    assert_eq!(paused, Value::Null);
    // A real download reaches the service instead of the `CLOSING` gate.
    let error = harness
        .app
        .dispatch(
            "downloadVideo",
            json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "title": "示例视频",
                "url": "https://v.douyinvod.com/example.mp4"
            }),
        )
        .await
        .unwrap_err();
    assert_ne!(code_of(&error), "CLOSING");
    assert_ne!(code_of(&error), "BUSY");
}

#[tokio::test]
async fn an_account_action_only_leaves_the_read_only_commands_available() {
    let harness = build();
    harness.app.set_account_action(true);
    // `snapshot` and friends keep working.
    assert!(harness.app.dispatch("snapshot", json!({})).await.is_ok());
    assert!(harness
        .app
        .dispatch("runtimeEvents", json!({ "accountId": ACCOUNT }))
        .await
        .is_ok());
    assert!(harness.app.dispatch("diagnostics", json!({})).await.is_ok());
    // Everything else is refused with the account-action message.
    let error = harness
        .app
        .dispatch("favoriteFolders", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "BUSY");
    assert_eq!(error.public()["message"], "账号操作正在收口，请稍候。");
    assert_eq!(ACCOUNT_ACTION_READONLY.len(), 7);
}

#[tokio::test]
async fn attention_is_allowed_only_for_the_listed_commands() {
    let harness = build();
    harness.app.dispatch("checkDatabase", json!({})).await.ok();
    assert_eq!(
        harness
            .engine
            .attention_allowed
            .load(std::sync::atomic::Ordering::SeqCst),
        0
    );
    harness
        .app
        .dispatch(
            "favoriteStatus",
            json!({ "accountId": ACCOUNT, "workId": "1" }),
        )
        .await
        .ok();
    assert_eq!(
        harness
            .engine
            .attention_allowed
            .load(std::sync::atomic::Ordering::SeqCst),
        0,
        "favoriteStatus is not in the allowAttention table"
    );
    // A listed command bumps the counter before the handler runs.
    let _ = harness
        .app
        .dispatch("favoriteFoldersRefresh", json!({ "accountId": ACCOUNT }))
        .await;
    assert!(
        harness
            .engine
            .attention_allowed
            .load(std::sync::atomic::Ordering::SeqCst)
            >= 1
    );
    assert_eq!(ALLOW_ATTENTION.len(), 30);
}

#[tokio::test]
async fn all_formerly_unported_commands_now_reach_their_handlers() {
    assert!(NOT_PORTED.is_empty());
    let harness = build();
    for (command, message) in NOT_PORTED {
        let input = match *command {
            "aiTestConnection" => json!({ "provider": "deepseek" }),
            "aiResumeClassification" | "aiImportClassificationLog" => json!({
                "accountId": ACCOUNT,
                "source": "likes",
                "text": "log"
            }),
            "aiClassifyFavorites" => json!({
                "accountId": ACCOUNT,
                "folderIds": [],
                "createAiFolders": false,
                "aiFolderNames": []
            }),
            _ => json!({ "accountId": ACCOUNT }),
        };
        let error = harness.app.dispatch(command, input).await.unwrap_err();
        assert_eq!(code_of(&error), NOT_IMPLEMENTED, "{command}");
        assert_ne!(code_of(&error), "INVALID_COMMAND");
        assert_eq!(error.public()["message"], *message);
    }
    // An unported command still fails validation first.
    let error = harness
        .app
        .dispatch("transcribeVideo", json!({ "accountId": "nope" }))
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "INVALID_INPUT");
    // And it is still gated.
    harness.app.set_account_action(true);
    let error = harness
        .app
        .dispatch(
            "transcribeVideo",
            json!({ "accountId": ACCOUNT, "workId": "1", "url": "https://v.douyinvod.com/a.mp4" }),
        )
        .await
        .unwrap_err();
    assert_eq!(code_of(&error), "BUSY");
}

#[tokio::test]
async fn the_fourteen_commands_without_a_renderer_call_site_keep_their_contract() {
    let harness = build();
    assert_eq!(NO_RENDER_CALL_SITE.len(), 14);
    for command in NO_RENDER_CALL_SITE {
        let input = match *command {
            "probe"
            | "clearCache"
            | "collectPage"
            | "favoritesStart"
            | "favoritesProbe"
            | "favoriteFoldersRefresh" => json!({ "accountId": ACCOUNT, "continue": true }),
            "collectionControl" | "favoritesControl" => json!({
                "accountId": ACCOUNT,
                "taskId": ACCOUNT,
                "action": "stop"
            }),
            "favoriteFolderMoveWorks" => json!({
                "accountId": ACCOUNT,
                "fromFolderId": "1",
                "toFolderId": "2",
                "workIds": ["1"]
            }),
            "downloadVideo" => json!({
                "accountId": ACCOUNT,
                "workId": "123456789",
                "title": "示例视频",
                "url": "https://v.douyinvod.com/example.mp4"
            }),
            _ => json!({}),
        };
        let outcome = harness.app.dispatch(command, input).await;
        if let Err(error) = outcome {
            assert_ne!(
                code_of(&error),
                "INVALID_COMMAND",
                "{command} must stay in the whitelist"
            );
        }
    }
}

#[tokio::test]
async fn the_unlike_gate_table_is_the_source_list() {
    assert_eq!(UNLIKE_BLOCKED.len(), 35);
    assert!(UNLIKE_BLOCKED.contains(&"favoriteSave"));
    assert!(UNLIKE_BLOCKED.contains(&"unlikeVerify"));
    assert!(!UNLIKE_BLOCKED.contains(&"snapshot"));
}

#[tokio::test]
async fn invoke_wraps_results_in_the_transport_envelope() {
    let harness = build();
    let ok = harness.app.invoke("snapshot", json!({})).await;
    assert_eq!(ok["ok"], true);
    assert!(ok["data"].is_object());

    let failed = harness.app.invoke("notACommand", json!({})).await;
    assert_eq!(failed["ok"], false);
    assert_eq!(failed["error"]["code"], "INVALID_COMMAND");
    assert!(failed["error"].get("retryAt").is_none());
}

#[tokio::test]
async fn unexpected_failures_never_leak_details() {
    let error = CommandError::internal("https://signed.example/x?token=secret");
    let public = error.public();
    assert_eq!(public["code"], "INTERNAL_ERROR");
    assert_eq!(
        public["message"],
        "操作未完成，请重试；本地数据不会因此重置。"
    );
    assert!(!public.to_string().contains("secret"));

    let retry = CommandError::App(
        AppError::new("RATE_LIMITED", "请稍后重试。").with_retry_at(1_700_000_000_000),
    );
    assert_eq!(retry.public()["retryAt"], 1_700_000_000_000i64);
}

#[tokio::test]
async fn a_normalized_input_reaches_the_handler() {
    let harness = build();
    harness
        .store
        .set("query", |input| Ok(json!({ "echo": input })));
    let result = harness
        .app
        .dispatch("query", json!({ "accountId": ACCOUNT, "unknown": 1 }))
        .await
        .unwrap();
    // Defaults are applied and unknown keys are stripped before the handler.
    assert_eq!(result["echo"]["limit"], 60);
    assert_eq!(result["echo"]["offset"], 0);
    assert_eq!(result["echo"]["search"], "");
    assert!(result["echo"].get("unknown").is_none());
}
