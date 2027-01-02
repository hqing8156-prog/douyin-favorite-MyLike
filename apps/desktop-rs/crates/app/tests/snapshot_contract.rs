//! Full-field contract test for `snapshot()` — the gap
//! `docs/rust-migration/test-inventory.md` §4.2 recorded.

use mylike_app::progress::{DrawerImportBatchProgress, DrawerImportProgress};
use mylike_app::state::DrawerImportState;
use mylike_app::testing::{build, ACCOUNT};
use mylike_app::SNAPSHOT_FIELDS;
use serde_json::{json, Value};

fn field<'a>(snapshot: &'a Value, name: &str) -> &'a Value {
    snapshot
        .get(name)
        .unwrap_or_else(|| panic!("snapshot is missing the `{name}` field"))
}

#[tokio::test]
async fn snapshot_always_carries_every_contract_field() {
    let harness = build();
    let snapshot = harness.app.snapshot().await.unwrap();
    assert!(snapshot.is_object());
    for name in SNAPSHOT_FIELDS {
        assert!(
            snapshot.get(name).is_some(),
            "snapshot is missing the `{name}` field"
        );
    }
    // No extra keys either: the renderer type is exhaustive.
    let object = snapshot.as_object().unwrap();
    assert_eq!(object.len(), SNAPSHOT_FIELDS.len());
    for key in object.keys() {
        assert!(
            SNAPSHOT_FIELDS.contains(&key.as_str()),
            "unexpected snapshot field `{key}`"
        );
    }
}

#[tokio::test]
async fn idle_snapshot_uses_explicit_null_and_empty_defaults() {
    let harness = build();
    let snapshot = harness.app.snapshot().await.unwrap();

    assert_eq!(field(&snapshot, "update"), &Value::Null);
    assert!(field(&snapshot, "accounts").is_array());
    assert_eq!(field(&snapshot, "coverRefresh"), &Value::Null);
    assert_eq!(field(&snapshot, "durationRefresh"), &Value::Null);
    assert_eq!(field(&snapshot, "authorIdRefresh"), &Value::Null);
    assert_eq!(field(&snapshot, "authorIdRefreshStats"), &Value::Null);
    assert_eq!(field(&snapshot, "unavailableRefresh"), &Value::Null);
    assert_eq!(field(&snapshot, "unavailableRefreshStats"), &Value::Null);
    assert_eq!(field(&snapshot, "tailCheck"), &Value::Null);
    assert_eq!(field(&snapshot, "tailCheckStats"), &Value::Null);
    assert_eq!(field(&snapshot, "favoriteWritePending"), &json!(0));
    assert_eq!(field(&snapshot, "favoriteSync"), &Value::Null);
    assert_eq!(field(&snapshot, "favoriteSyncLast"), &Value::Null);
    assert_eq!(field(&snapshot, "aiClassification"), &Value::Null);
    assert_eq!(
        field(&snapshot, "aiPendingAssignments"),
        &json!({ "likes": 0, "favorites": 0 })
    );
    assert_eq!(field(&snapshot, "drawerImport"), &Value::Null);
    assert_eq!(field(&snapshot, "activeAccountId"), &json!(ACCOUNT));
    assert_eq!(field(&snapshot, "theme"), &json!("dark"));
    assert!(field(&snapshot, "engine").is_object());
    assert_eq!(field(&snapshot, "engine")["status"], "stopped");
    assert_eq!(field(&snapshot, "engine")["accountId"], Value::Null);
    assert_eq!(field(&snapshot, "authentication"), &Value::Null);

    let health = field(&snapshot, "health");
    assert_eq!(health["accountId"], ACCOUNT);
    assert_eq!(health["status"], "uncertain");
    assert_eq!(health["checking"], false);
    assert_eq!(health["checkedAt"], Value::Null);
    assert_eq!(health["entries"], json!([]));

    assert_eq!(field(&snapshot, "busy"), &json!(false));
    assert_eq!(field(&snapshot, "collection"), &Value::Null);
    assert_eq!(field(&snapshot, "recovery"), &json!([]));
    assert_eq!(field(&snapshot, "accessChecks"), &json!([]));
    assert_eq!(field(&snapshot, "collectionActivity"), &Value::Null);
    assert_eq!(field(&snapshot, "collectionProgress"), &Value::Null);
    assert_eq!(field(&snapshot, "unlike"), &Value::Null);
    assert_eq!(field(&snapshot, "favorites"), &Value::Null);
    assert_eq!(field(&snapshot, "favoritesActivity"), &Value::Null);
    assert_eq!(field(&snapshot, "favoritesUpdate"), &Value::Null);
    assert_eq!(field(&snapshot, "libraryRevision"), &json!(0));
    assert_eq!(field(&snapshot, "playback"), &Value::Null);
    assert!(field(&snapshot, "playbackPreferences").is_object());
    assert!(field(&snapshot, "appPreferences").is_object());
    assert_eq!(field(&snapshot, "version"), &json!("2.3.2"));
}

#[tokio::test]
async fn a_checkpoint_is_reported_as_a_paused_task() {
    let harness = build();
    harness.store.set("snapshot", |_| {
        Ok(json!({
            "accounts": [],
            "active": ACCOUNT,
            "theme": "light",
            "activeAccountId": ACCOUNT,
            "favoriteWritePending": 3,
            "coverRefreshCheckpoint": Value::Null,
            "durationRefreshCheckpoint": {
                "accountId": ACCOUNT,
                "workIds": ["1", "2", "3"],
                "nextIndex": 1,
                "updated": 2,
                "failed": 1,
                "lastRequestAt": 0,
                "pauseReason": "limited"
            },
            "authorIdRefreshCheckpoint": Value::Null,
            "authorIdRefreshStats": { "total": 4, "authorId": 1, "cover": 2, "duration": 3, "diggCount": 4 },
            "unavailableRefreshCheckpoint": {
                "accountId": ACCOUNT,
                "workIds": ["9"],
                "nextIndex": 0,
                "updated": 0,
                "stillUnavailable": 5,
                "failed": 0,
                "lastRequestAt": 0,
                "pauseReason": Value::Null
            },
            "unavailableRefreshStats": { "total": 7 },
            "tailCheckCheckpoint": {
                "accountId": ACCOUNT,
                "workIds": ["8"],
                "nextIndex": 0,
                "unavailable": 2,
                "failed": 0,
                "lastRequestAt": 0,
                "pauseReason": "manual"
            },
            "tailCheckStats": { "total": 9 },
            "aiAssignmentStats": { "likes": 1, "favorites": 2 },
            "collection": Value::Null,
            "unlikeTask": Value::Null,
            "favoritesTask": Value::Null,
            "favoritesUpdate": Value::Null,
            "queueState": Value::Null,
            "playbackPreferences": Value::Null,
            "appPreferences": Value::Null,
        }))
    });
    let snapshot = harness.app.snapshot().await.unwrap();

    let duration = field(&snapshot, "durationRefresh");
    assert_eq!(duration["accountId"], ACCOUNT);
    assert_eq!(duration["current"], 1);
    assert_eq!(duration["total"], 3);
    assert_eq!(duration["updated"], 2);
    assert_eq!(duration["failed"], 1);
    assert_eq!(duration["status"], "paused");
    assert_eq!(duration["pauseReason"], "limited");
    assert_eq!(duration["stopping"], false);

    let unavailable = field(&snapshot, "unavailableRefresh");
    assert_eq!(unavailable["stillUnavailable"], 5);
    assert_eq!(unavailable["pauseReason"], "interrupted");

    let tail = field(&snapshot, "tailCheck");
    assert_eq!(tail["unavailable"], 2);
    assert_eq!(tail["pauseReason"], "manual");
    assert!(tail.get("updated").is_none());

    assert_eq!(field(&snapshot, "favoriteWritePending"), &json!(3));
    assert_eq!(field(&snapshot, "theme"), &json!("light"));
    assert_eq!(
        field(&snapshot, "aiPendingAssignments"),
        &json!({ "likes": 1, "favorites": 2 })
    );
    assert_eq!(field(&snapshot, "authorIdRefreshStats")["total"], json!(4));
}

#[tokio::test]
async fn without_an_active_account_health_and_recovery_are_empty() {
    let harness = build();
    harness.store.set("snapshot", |_| {
        Ok(json!({
            "accounts": [],
            "active": Value::Null,
            "theme": "dark",
            "activeAccountId": Value::Null,
            "favoriteWritePending": 0,
            "coverRefreshCheckpoint": Value::Null,
            "durationRefreshCheckpoint": Value::Null,
            "authorIdRefreshCheckpoint": Value::Null,
            "authorIdRefreshStats": Value::Null,
            "unavailableRefreshCheckpoint": Value::Null,
            "unavailableRefreshStats": Value::Null,
            "tailCheckCheckpoint": Value::Null,
            "tailCheckStats": Value::Null,
            "aiAssignmentStats": { "likes": 0, "favorites": 0 },
            "collection": Value::Null,
            "unlikeTask": Value::Null,
            "favoritesTask": Value::Null,
            "favoritesUpdate": Value::Null,
            "queueState": Value::Null,
            "playbackPreferences": Value::Null,
            "appPreferences": Value::Null,
        }))
    });
    let snapshot = harness.app.snapshot().await.unwrap();
    assert_eq!(field(&snapshot, "activeAccountId"), &Value::Null);
    assert_eq!(field(&snapshot, "health"), &Value::Null);
    assert_eq!(field(&snapshot, "recovery"), &json!([]));
    assert_eq!(field(&snapshot, "accessChecks"), &json!([]));
    assert_eq!(field(&snapshot, "coverRefresh"), &Value::Null);
}

#[tokio::test]
async fn a_drawer_import_is_published_with_explicit_batch_and_failures() {
    let harness = build();
    let mut progress = DrawerImportProgress::new("run-1", ACCOUNT, "import", "合集");
    progress.phase = "importing".into();
    progress.page = 2;
    progress.imported = 7;
    progress.skipped = 1;
    progress.drawer_id = Some("local-1".into());
    progress.batch = Some(DrawerImportBatchProgress {
        index: 1,
        total: 3,
        succeeded: 0,
        skipped_collections: 0,
        failed: 0,
        added: 7,
    });
    harness.app.set_drawer_import(Some(DrawerImportState {
        progress,
        cancel: false,
    }));
    let snapshot = harness.app.snapshot().await.unwrap();
    let import = field(&snapshot, "drawerImport");
    assert_eq!(import["id"], "run-1");
    assert_eq!(import["accountId"], ACCOUNT);
    assert_eq!(import["mode"], "import");
    assert_eq!(import["phase"], "importing");
    assert_eq!(import["page"], 2);
    assert_eq!(import["imported"], 7);
    assert_eq!(import["skipped"], 1);
    assert_eq!(import["title"], "合集");
    assert_eq!(import["drawerId"], "local-1");
    assert_eq!(import["message"], Value::Null);
    assert_eq!(import["batch"]["total"], 3);
    // `failures` is always present in the snapshot, even when empty.
    assert_eq!(import["failures"], json!([]));
    // The internal cancel flag never leaves the process.
    assert!(import.get("cancel").is_none());
}
