//! `application-recovery`: the metadata tasks must keep their checkpoint when
//! the platform pauses them (`apps/desktop/tests/unit/application-recovery.test.ts`).

use mylike_app::testing::{build, ACCOUNT};
use mylike_core::AppError;
use mylike_douyin::Operation;
use mylike_services::traits::Clock;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

fn self_reply() -> Value {
    json!({ "user": { "sec_uid": "remote-a", "nickname": "A" } })
}

#[tokio::test(start_paused = true)]
async fn preserves_the_duration_checkpoint_when_risk_control_pauses_the_task() {
    let harness = build();
    let initial = json!({
        "accountId": ACCOUNT,
        "workIds": ["1", "2"],
        "nextIndex": 1,
        "updated": 1,
        "failed": 0,
        "lastRequestAt": harness.clock.now_ms() - 2_000,
        "pauseReason": Value::Null
    });
    let saved: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    harness.store.set("durationRefreshCheckpoint", {
        let initial = initial.clone();
        move |_| Ok(initial.clone())
    });
    harness.store.set("missingDurationWorks", |_| {
        Ok(json!([{
            "id": "2",
            "title": "video",
            "author": "A",
            "publishedAt": 1,
            "coverUrl": Value::Null,
            "mediaType": "video",
            "isLive": false,
            "durationMs": 0
        }]))
    });
    harness.store.set("saveDurationRefreshCheckpoint", {
        let saved = saved.clone();
        move |input| {
            saved.lock().unwrap().push(input["checkpoint"].clone());
            Ok(Value::Null)
        }
    });
    harness
        .store
        .set("deleteDurationRefreshCheckpoint", |_| Ok(Value::Null));
    harness.engine.reply(Operation::SelfProfile, self_reply());
    harness.engine.fail(
        Operation::Detail,
        AppError::new("UPSTREAM_RISK_CONTROL", "test rate limit"),
    );

    let result = harness
        .app
        .dispatch("syncVideoDurations", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap();

    assert_eq!(result["total"], 2);
    assert_eq!(result["updated"], 1);
    assert_eq!(result["deferred"], 1);
    assert_eq!(result["stopped"], false);
    assert_eq!(result["needsVerification"], false);

    let checkpoints = saved.lock().unwrap();
    let last = checkpoints.last().expect("a checkpoint was saved");
    assert_eq!(last["workIds"], json!(["1", "2"]));
    assert_eq!(last["nextIndex"], 1);
    assert_eq!(last["updated"], 1);
    assert_eq!(last["pauseReason"], "limited");
    // The checkpoint was never deleted: the run did not complete.
    assert!(harness
        .store
        .calls_of("deleteDurationRefreshCheckpoint")
        .is_empty());
}

#[tokio::test(start_paused = true)]
async fn saves_a_valid_author_id_returned_by_the_detail_endpoint() {
    let harness = build();
    let saved: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    harness
        .store
        .set("authorIdRefreshCheckpoint", |_| Ok(Value::Null));
    harness.store.set("missingAuthorIdWorks", |_| {
        Ok(json!([{
            "id": "1",
            "title": "video",
            "author": "A",
            "publishedAt": 1,
            "coverUrl": Value::Null,
            "mediaType": "video",
            "isLive": false
        }]))
    });
    harness.store.set("saveAuthorIdRefreshCheckpoint", {
        let saved = saved.clone();
        move |input| {
            saved.lock().unwrap().push(input["checkpoint"].clone());
            Ok(Value::Null)
        }
    });
    harness
        .store
        .set("deleteAuthorIdRefreshCheckpoint", |_| Ok(Value::Null));
    harness.store.set("updateWork", |_| Ok(Value::Null));
    harness.engine.reply(Operation::SelfProfile, self_reply());
    harness.engine.reply(
        Operation::Detail,
        json!({
            "aweme_detail": {
                "aweme_id": "1",
                "desc": "作品",
                "author": { "nickname": "A", "sec_uid": "MS4wLjABAAAA_example-123" }
            }
        }),
    );

    let result = harness
        .app
        .dispatch("syncMissingAuthorIds", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap();

    assert_eq!(result["total"], 1);
    assert_eq!(result["updated"], 1);
    assert_eq!(result["failed"], 0);
    assert_eq!(result["deferred"], 0);
    let updates = harness.store.calls_of("updateWork");
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["work"]["id"], "1");
    assert_eq!(updates[0]["work"]["authorId"], "MS4wLjABAAAA_example-123");
    // A completed run clears its checkpoint.
    assert_eq!(
        harness
            .store
            .calls_of("deleteAuthorIdRefreshCheckpoint")
            .len(),
        1
    );
}

#[tokio::test(start_paused = true)]
async fn rechecks_unavailable_works_and_imports_the_reachable_ones() {
    let harness = build();
    harness
        .store
        .set("unavailableRefreshCheckpoint", |_| Ok(Value::Null));
    harness.store.set("unavailableWorks", |_| {
        Ok(json!([
            { "id": "1", "title": "video", "author": "A", "publishedAt": 1, "coverUrl": Value::Null, "mediaType": "video", "isLive": false },
            { "id": "2", "title": "video2", "author": "B", "publishedAt": 1, "coverUrl": Value::Null, "mediaType": "video", "isLive": false }
        ]))
    });
    harness
        .store
        .set("saveUnavailableRefreshCheckpoint", |_| Ok(Value::Null));
    harness
        .store
        .set("deleteUnavailableRefreshCheckpoint", |_| Ok(Value::Null));
    harness.store.set("updateWork", |_| Ok(Value::Null));
    harness
        .store
        .set("setWorkAvailability", |_| Ok(json!(true)));
    harness.engine.reply(Operation::SelfProfile, self_reply());
    // The first work is reachable again; the second stays unavailable.
    harness.engine.push(
        Operation::Detail,
        Ok(json!({
            "aweme_detail": {
                "aweme_id": "1",
                "desc": "恢复可见",
                "author": { "nickname": "A" }
            }
        })),
    );
    harness.engine.push(
        Operation::Detail,
        Err(AppError::new(
            "CONTENT_UNAVAILABLE",
            "平台明确返回此作品仅作者可见，当前无法读取。",
        )),
    );

    let result = harness
        .app
        .dispatch("refreshUnavailable", json!({ "accountId": ACCOUNT }))
        .await
        .unwrap();

    assert_eq!(result["total"], 2);
    assert_eq!(result["updated"], 1);
    assert_eq!(result["stillUnavailable"], 1);
    assert_eq!(result["failed"], 0);
    assert_eq!(result["deferred"], 0);

    let updates = harness.store.calls_of("updateWork");
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["work"]["id"], "1");
    assert_eq!(updates[0]["work"]["title"], "恢复可见");

    let availability = harness.store.calls_of("setWorkAvailability");
    assert_eq!(availability.len(), 1);
    assert_eq!(availability[0]["workId"], "1");
    assert_eq!(availability[0]["unavailable"], false);
}
