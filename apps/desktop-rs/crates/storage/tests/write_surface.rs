//! Integration tests for the S2 write surface (favorites/collection/unlike/
//! playback/runtime events/removeAccount/snapshot). The cross-language oracle
//! fixtures (`s2-write-scenario.json`) cover the same ground against the TS Store.

use mylike_core::{AppError, ResourceOrigin};
use mylike_storage::Storage;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);
const ACC: &str = "11111111-1111-4111-8111-111111111111";

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mylike-write-{tag}-{}-{}",
        mylike_storage::now_ms(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn open_with_account(tag: &str) -> (PathBuf, Storage) {
    let dir = temp_dir(tag);
    let mut st = Storage::open(dir.join("db.sqlite"), ResourceOrigin::Scheme).expect("open");
    st.call("createAccount", json!({ "id": ACC, "name": "主号" }))
        .unwrap();
    st.call(
        "bindAccount",
        json!({ "accountId": ACC, "remoteId": "remote-a", "nickname": "昵称", "avatarUrl": null }),
    )
    .unwrap();
    (dir, st)
}

fn call(st: &mut Storage, method: &str, input: Value) -> Value {
    st.call(method, input)
        .unwrap_or_else(|e| panic!("{method} failed: {e:?}"))
}

fn work(id: &str, title: &str) -> Value {
    json!({
        "id": id, "title": title, "author": "作者", "publishedAt": 1700000000,
        "coverUrl": null, "mediaType": "video", "isLive": false, "durationMs": 12000,
        "awemeType": 0, "diggCount": 5
    })
}

#[test]
fn favorites_write_queue_and_snapshot() {
    let (_dir, mut st) = open_with_account("fav");
    let created = call(
        &mut st,
        "favoriteLocalFolderCreate",
        json!({
            "accountId": ACC, "remoteId": "remote-a", "id": "local-folder-1",
            "title": "美食", "private": false, "queueWrite": true
        }),
    );
    assert_eq!(created["id"], "local-folder-1");
    assert_eq!(created["localOnly"], true);
    assert_eq!(
        call(&mut st, "favoriteWritePending", json!({ "accountId": ACC })),
        1
    );

    let folder_obj = json!({
        "id": "local-folder-1", "title": "美食", "remoteId": null, "localOnly": true,
        "managedLocally": true, "remoteCount": 0, "localCount": 0, "private": false
    });
    call(
        &mut st,
        "favoriteConfirm",
        json!({
            "accountId": ACC, "remoteId": "remote-a", "work": work("100000000000000001", "收藏一"),
            "folder": folder_obj, "queueWrite": true, "favoriteAddIntent": true
        }),
    );
    // folder-create + folder-add ops + one pending member override
    assert_eq!(
        call(&mut st, "favoriteWritePending", json!({ "accountId": ACC })),
        3
    );
    let ops = call(&mut st, "favoriteWriteOps", json!({ "accountId": ACC }));
    assert_eq!(ops.as_array().unwrap().len(), 2);
    call(
        &mut st,
        "favoriteWriteComplete",
        json!({ "accountId": ACC, "operationId": ops[0]["id"] }),
    );
    assert_eq!(
        call(&mut st, "favoriteWriteOps", json!({ "accountId": ACC }))
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let status = call(
        &mut st,
        "favoriteStatus",
        json!({ "accountId": ACC, "workId": "100000000000000001" }),
    );
    assert_eq!(status["collected"], true);
    assert_eq!(status["synced"], false);

    // Local-media container drawer + one synced local work.
    let registered = call(
        &mut st,
        "localFolderRegister",
        json!({ "accountId": ACC, "remoteId": "remote-a", "folders": [{ "title": "本地视频夹", "children": ["子夹A"] }] }),
    );
    let drawer_id = registered["drawers"][0]["id"].as_str().unwrap().to_string();
    let child_id = registered["drawers"][0]["childIds"][0]
        .as_str()
        .unwrap()
        .to_string();
    let entry = json!({
        "work": { "id": "local-10000000-0000-4000-8000-000000000001", "title": "本地视频一", "author": "",
                  "publishedAt": 1700000000, "coverUrl": null, "mediaType": "video", "isLive": false },
        "kind": "video", "videoPath": "C:\\v\\a.mp4", "videoPaths": ["C:\\v\\a.mp4"],
        "imagePaths": [], "coverPath": null, "folderPath": "C:\\v\\sub"
    });
    let added = call(
        &mut st,
        "localFolderAddWorks",
        json!({ "accountId": ACC, "folderId": child_id, "works": [entry] }),
    );
    assert_eq!(added["added"], 1);
    let media = call(
        &mut st,
        "localWorkMedia",
        json!({ "workId": "local-10000000-0000-4000-8000-000000000001" }),
    );
    assert_eq!(media["kind"], "video");
    assert_eq!(media["videoPath"], "C:\\v\\a.mp4");
    let source = call(
        &mut st,
        "localFolderSource",
        json!({ "accountId": ACC, "drawerId": drawer_id }),
    );
    assert_eq!(source["path"], "C:\\v");

    // Snapshot returns every first-screen field.
    let snapshot = call(&mut st, "snapshot", json!({}));
    assert_eq!(snapshot["activeAccountId"], ACC);
    assert_eq!(snapshot["favoriteWritePending"], 3);
    assert_eq!(snapshot["playbackPreferences"]["volume"], 0.7);
    assert_eq!(snapshot["favoritesTask"], Value::Null);
    assert_eq!(snapshot["queueState"], Value::Null);
    assert_eq!(snapshot["appPreferences"]["startupPage"], "library");
    assert_eq!(
        snapshot["aiAssignmentStats"],
        json!({ "likes": 0, "favorites": 0 })
    );
}

#[test]
fn collection_then_unlike_lifecycle() {
    let (_dir, mut st) = open_with_account("col");
    let started = call(
        &mut st,
        "startCollection",
        json!({ "accountId": ACC, "id": "col-1", "mode": "full" }),
    );
    assert_eq!(started["status"], "running");
    assert_eq!(started["phase"], "backfill");

    let page = call(
        &mut st,
        "saveCollectionPage",
        json!({
            "accountId": ACC, "taskId": "col-1", "remoteId": "remote-a",
            "requestCursor": "0", "items": [work("100000000000000011", "Alpha"), work("100000000000000012", "Beta")],
            "cursor": "2", "hasMore": true
        }),
    );
    assert_eq!(page["added"], 2);
    let done = call(
        &mut st,
        "saveCollectionPage",
        json!({
            "accountId": ACC, "taskId": "col-1", "remoteId": "remote-a",
            "requestCursor": "2", "items": [work("100000000000000013", "Gamma")],
            "cursor": "3", "hasMore": false
        }),
    );
    assert_eq!(done["status"], "completed");
    assert_eq!(done["pages"], 2);
    // Full traversal recorded the likes order and filled liked-order sort keys.
    let liked = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "search": "", "mediaType": "all", "year": null, "month": null,
                "sort": "liked", "direction": "desc", "offset": 0, "limit": 60 }),
    );
    assert_eq!(liked["total"], 3);
    let again = st.call(
        "saveCollectionPage",
        json!({ "accountId": ACC, "taskId": "col-1", "remoteId": "remote-a", "requestCursor": "3", "items": [], "cursor": "3", "hasMore": false }),
    );
    assert_eq!(again.unwrap_err().code, "CANCELLED");

    // Unlike a like, reserve it, finish successfully: the work leaves the library.
    let task = call(
        &mut st,
        "unlikeCreate",
        json!({ "accountId": ACC, "id": "un-1", "workIds": ["100000000000000011"], "mode": "single", "source": "likes" }),
    );
    assert_eq!(task["total"], 1);
    let next = call(
        &mut st,
        "unlikeNext",
        json!({ "accountId": ACC, "taskId": "un-1" }),
    );
    assert_eq!(next["workId"], "100000000000000011");
    assert_eq!(next["platformSeen"], true);
    call(
        &mut st,
        "unlikeReserve",
        json!({ "accountId": ACC, "taskId": "un-1", "workId": "100000000000000011" }),
    );
    let finished = call(
        &mut st,
        "unlikeFinish",
        json!({ "accountId": ACC, "taskId": "un-1", "workId": "100000000000000011", "status": "success", "reason": null, "errorCode": null }),
    );
    assert_eq!(finished["success"], 1);
    let listed = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "search": "", "mediaType": "all", "year": null, "month": null,
                "sort": "published", "direction": "desc", "offset": 0, "limit": 60 }),
    );
    assert_eq!(listed["total"], 2);
    // Running task blocks a second create until it is completed.
    assert_eq!(
        st.call("unlikeCreate", json!({ "accountId": ACC, "id": "un-2", "workIds": ["100000000000000012"], "mode": "single" }))
            .unwrap_err()
            .code,
        "BUSY"
    );
    call(
        &mut st,
        "unlikeUpdate",
        json!({ "accountId": ACC, "taskId": "un-1", "status": "completed", "reason": null }),
    );
}

#[test]
fn playback_queue_lifecycle_and_preferences() {
    let (_dir, mut st) = open_with_account("play");
    let mut items = Vec::new();
    for (i, title) in ["Alpha", "Beta", "Gamma"].iter().enumerate() {
        items.push(work(&format!("10000000000000002{i}"), title));
    }
    call(
        &mut st,
        "savePage",
        json!({ "accountId": ACC, "remoteId": "remote-a", "items": items, "cursor": "1", "hasMore": false }),
    );
    let state = call(
        &mut st,
        "queueCreate",
        json!({
            "accountId": ACC, "mode": "sequence",
            "source": { "type": "filter", "filter": { "search": "", "mediaType": "all", "year": null, "month": null,
                "sort": "name", "direction": "asc", "source": "likes" } },
            "startWorkId": "100000000000000020"
        }),
    );
    assert_eq!(state["total"], 3);
    assert_eq!(state["index"], 0);
    assert_eq!(state["work"]["title"], "Alpha");
    let queue_id = state["queueId"].as_str().unwrap().to_string();
    let revision = state["revision"].as_i64().unwrap();

    let progressed = call(
        &mut st,
        "queueProgress",
        json!({ "accountId": ACC, "queueId": queue_id, "revision": revision,
                "position": { "seconds": 12.5, "slide": 1, "musicSeconds": 3 }, "sequence": 1 }),
    );
    assert_eq!(progressed["position"]["seconds"], 12.5);
    let ignored = call(
        &mut st,
        "queueProgress",
        json!({ "accountId": ACC, "queueId": queue_id, "revision": revision,
                "position": { "seconds": 99.0, "slide": 2, "musicSeconds": 4 }, "sequence": 1 }),
    );
    assert_eq!(ignored["position"]["seconds"], 12.5);

    let moved = call(
        &mut st,
        "queueMove",
        json!({ "accountId": ACC, "queueId": queue_id, "target": "next" }),
    );
    assert_eq!(moved["index"], 1);
    assert_eq!(moved["revision"], revision + 1);
    let ended = call(
        &mut st,
        "queueEnd",
        json!({ "accountId": ACC, "queueId": queue_id, "revision": moved["revision"],
                "advance": true, "position": { "seconds": 0, "slide": 0, "musicSeconds": 0 } }),
    );
    assert_eq!(ended["index"], 2);
    let finished = call(
        &mut st,
        "queueEnd",
        json!({ "accountId": ACC, "queueId": queue_id, "revision": ended["revision"],
                "advance": true, "position": { "seconds": 7, "slide": 0, "musicSeconds": 0 } }),
    );
    assert_eq!(finished["completed"], true);
    assert_eq!(
        st.call(
            "queueResume",
            json!({ "accountId": ACC, "queueId": queue_id })
        )
        .unwrap_err()
        .code,
        "QUEUE_FINISHED"
    );
    let replays = call(
        &mut st,
        "queueReplay",
        json!({ "accountId": ACC, "queueId": queue_id, "revision": finished["revision"] }),
    );
    assert_eq!(replays["completed"], false);
    let reversed = call(
        &mut st,
        "queueMode",
        json!({ "accountId": ACC, "queueId": queue_id, "mode": "reverse" }),
    );
    assert_eq!(reversed["mode"], "reverse");
    let dismissed = call(
        &mut st,
        "queueDismiss",
        json!({ "accountId": ACC, "queueId": queue_id, "revision": reversed["revision"] }),
    );
    assert_eq!(dismissed["completed"], true);

    let defaults = call(&mut st, "playbackPreferences", json!({}));
    assert_eq!(defaults["shortcutVersion"], 2);
    assert_eq!(defaults["shortcuts"]["playPause"], "Space");
    let saved = call(
        &mut st,
        "playbackPreferences",
        json!({ "preferences": { "volume": 0.5, "memo": "x" } }),
    );
    assert_eq!(saved["volume"], 0.5);
    assert!(saved.get("memo").is_none());
    let reread = call(&mut st, "playbackPreferences", json!({}));
    assert_eq!(reread["volume"], 0.5);
    assert_eq!(
        st.call(
            "playbackPreferences",
            json!({ "preferences": { "volume": 2 } })
        )
        .unwrap_err()
        .code,
        "STORAGE_ERROR"
    );
}

#[test]
fn runtime_events_compaction_and_account_removal() {
    let (_dir, mut st) = open_with_account("events");
    let appended = call(
        &mut st,
        "appendRuntimeEvent",
        json!({ "accountId": ACC, "event": { "kind": "task", "message": "自定义事件", "code": "CUSTOM_CODE", "durationMs": 12 } }),
    );
    assert_eq!(appended, Value::Null);
    // Uncategorized events (progress notices) are not persisted.
    call(
        &mut st,
        "appendRuntimeEvent",
        json!({ "accountId": ACC, "event": { "kind": "task", "message": "取消", "code": "CANCELLED" } }),
    );
    let events = call(&mut st, "runtimeEvents", json!({ "accountId": ACC }));
    let events = events.as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["message"], "自定义事件");
    // `durationMs` is stripped by compaction, and `id`/`time` are stamped by the store.
    assert!(events[0].get("durationMs").is_none());
    assert!(mylike_core::runtime_events::is_uuid(
        events[0]["id"].as_str().unwrap()
    ));
    assert!(events[0]["time"].as_i64().unwrap() > 0);

    assert_eq!(
        st.call("appendRuntimeEvent", json!({ "accountId": ACC, "event": { "kind": "task", "message": "坏", "rule": "nope" } }))
            .unwrap_err()
            .code,
        "STORAGE_ERROR"
    );

    // Add a second account, then remove the first: backups are redacted and active switches.
    let second = "22222222-2222-4222-8222-222222222222";
    call(
        &mut st,
        "createAccount",
        json!({ "id": second, "name": "副号" }),
    );
    call(
        &mut st,
        "setting",
        json!({ "key": "activeAccount", "value": ACC }),
    );
    let backup = call(&mut st, "backup", json!({ "reason": "manual" }));
    let file_name = backup["fileName"].as_str().unwrap().to_string();
    call(&mut st, "removeAccount", json!({ "accountId": ACC }));
    assert_eq!(
        call(&mut st, "accounts", json!({}))
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        call(&mut st, "setting", json!({ "key": "activeAccount" })),
        json!(second)
    );
    // The pre-deletion backup was redacted in place: the removed account is gone from it.
    let backups = _dir.join("backups");
    let backup_path = backups.join(&file_name);
    let backup_db = rusqlite::Connection::open(&backup_path).unwrap();
    let remaining: i64 = backup_db
        .query_row("SELECT count(*) FROM accounts WHERE id=?", [ACC], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(remaining, 0);
    let err = st
        .call("runtimeEvents", json!({ "accountId": ACC }))
        .unwrap_err();
    assert_eq!(err.code, "ACCOUNT_NOT_FOUND");
    assert_eq!(err.message, "账号不存在。");
    let removed_err: AppError = st
        .call("removeAccount", json!({ "accountId": ACC }))
        .unwrap_err();
    assert_eq!(removed_err.code, "ACCOUNT_NOT_FOUND");
}

#[test]
fn startup_recovery_marks_interrupted_task_and_records_event() {
    let dir = temp_dir("recover");
    let path = dir.join("db.sqlite");
    {
        let mut st = Storage::open(&path, ResourceOrigin::Scheme).unwrap();
        st.call("createAccount", json!({ "id": ACC, "name": "主号" }))
            .unwrap();
        st.call(
            "bindAccount",
            json!({ "accountId": ACC, "remoteId": "remote-a", "nickname": "昵称", "avatarUrl": null }),
        )
        .unwrap();
        st.call(
            "startCollection",
            json!({ "accountId": ACC, "id": "col-1", "mode": "full" }),
        )
        .unwrap();
    }
    let mut st = Storage::open(&path, ResourceOrigin::Scheme).unwrap();
    let task = call(&mut st, "collection", json!({ "accountId": ACC }));
    assert_eq!(task["status"], "paused");
    assert_eq!(task["errorCode"], "INTERRUPTED");
    let events = call(&mut st, "runtimeEvents", json!({ "accountId": ACC }));
    let events = events.as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["code"], "INTERRUPTED");
    assert_eq!(events[0]["kind"], "task");
    assert_eq!(
        events[0]["message"],
        "喜欢采集因上次应用中断而暂停，已恢复已保存进度；未确认写入不会自动重发。"
    );
}

#[test]
fn deleting_imported_collection_drawer_drops_its_works() {
    let (_dir, mut st) = open_with_account("drawer-del");
    // A work that the user also keeps in another folder.
    call(
        &mut st,
        "favoriteLocalFolderCreate",
        json!({
            "accountId": ACC, "remoteId": "remote-a", "id": "local-keep",
            "title": "保留", "private": true, "queueWrite": false
        }),
    );
    call(
        &mut st,
        "favoriteConfirm",
        json!({
            "accountId": ACC, "remoteId": "remote-a",
            "work": work("100000000000000007", "同时在别的收藏夹"),
            "folder": {
                "id": "local-keep", "title": "保留", "remoteId": null, "localOnly": true,
                "managedLocally": true, "remoteCount": 0, "localCount": 0, "private": true
            }
        }),
    );
    let imported = call(
        &mut st,
        "favoriteDrawerImport",
        json!({
            "accountId": ACC,
            "remoteId": "remote-a",
            "title": "合集 206755",
            "source": { "kind": "mix", "id": "7705370644599048232" },
            "works": [
                work("100000000000000011", "云健身分享作品"),
                work("100000000000000007", "同时在别的收藏夹")
            ]
        }),
    );
    let drawer_id = imported["drawer"]["id"].as_str().unwrap().to_string();
    assert_eq!(imported["drawer"]["container"], true);
    assert_eq!(imported["drawer"]["ownCount"], 2);

    call(
        &mut st,
        "favoriteDrawerDelete",
        json!({ "accountId": ACC, "drawerId": drawer_id }),
    );
    assert_eq!(call(&mut st, "favoriteDrawers", json!({ "accountId": ACC })), json!([]));
    // The unrelated folder stays, but it is empty: shared works are deleted too.
    let folders = call(&mut st, "favoriteFolders", json!({ "accountId": ACC }));
    assert_eq!(folders.as_array().unwrap().len(), 1);
    assert_eq!(folders[0]["id"], "local-keep");
    assert_eq!(folders[0]["localCount"], 0);
    assert_eq!(
        call(
            &mut st,
            "favoriteDrawerSource",
            json!({ "accountId": ACC, "drawerId": drawer_id })
        ),
        Value::Null
    );
    // Neither imported works remains in likes, folders, or works.
    assert_eq!(
        call(
            &mut st,
            "favoriteStatus",
            json!({ "accountId": ACC, "workId": "100000000000000011" })
        )["collected"],
        false
    );
    assert_eq!(
        call(
            &mut st,
            "favoriteStatus",
            json!({ "accountId": ACC, "workId": "100000000000000007" })
        )["collected"],
        false
    );
    let overview = call(&mut st, "libraryOverview", json!({ "accountId": ACC }));
    assert_eq!(overview["favorites"], 0);
}
