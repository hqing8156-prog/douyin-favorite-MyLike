//! Integration tests for `mylike-storage` (S2).
//! They create throw-away SQLite files and exercise the same protocol surface as
//! the TS `Store.call(method, input)` oracle.

use mylike_core::{AppError, ResourceOrigin};
use mylike_storage::{schema, Storage};
use rusqlite::Connection;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mylike-storage-{tag}-{}-{}",
        mylike_storage::now_ms(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn open(dir: &PathBuf) -> Storage {
    Storage::open(dir.join("db.sqlite"), ResourceOrigin::Scheme).expect("open fresh storage")
}

fn call(st: &mut Storage, method: &str, input: Value) -> Value {
    st.call(method, input)
        .unwrap_or_else(|e| panic!("{method} failed: {e:?}"))
}

fn call_err(st: &mut Storage, method: &str, input: Value) -> AppError {
    st.call(method, input).expect_err("expected error")
}

fn work(id: &str, title: &str, media_type: &str) -> Value {
    match media_type {
        "video" => json!({
            "id": id, "title": title, "author": "作者甲", "publishedAt": 1700000000,
            "coverUrl": "https://p3.douyinpic.com/cover.jpg?x-expires=2000000000",
            "mediaType": "video", "isLive": false, "durationMs": 12000, "awemeType": 0, "diggCount": 42
        }),
        "gallery" => json!({
            "id": id, "title": title, "author": "作者乙", "publishedAt": 1700000100,
            "coverUrl": null, "mediaType": "gallery", "isLive": true, "durationMs": 0, "awemeType": 68, "diggCount": null
        }),
        _ => json!({
            "id": id, "title": title, "author": "作者甲", "publishedAt": 1699999900,
            "coverUrl": "https://p9.douyinpic.com/a.jpg", "authorId": "MS4wLjABAAAA1234", "authorUrl": "https://www.douyin.com/user/MS4wLjABAAAA1234",
            "mediaType": "text", "isLive": false, "durationMs": 0, "awemeType": 163, "diggCount": 7
        }),
    }
}

const ACC: &str = "11111111-1111-4111-8111-111111111111";

#[test]
fn fresh_database_migrates_to_v30_with_full_schema() {
    let dir = temp_dir("migrate");
    let st = open(&dir);
    let version: i64 = st
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, schema::MAX_SCHEMA_VERSION);
    let mut tables: Vec<String> = {
        let mut stmt = st
            .conn()
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    for expected in [
        "accounts",
        "works",
        "account_items",
        "checkpoints",
        "settings",
        "collection_tasks",
        "collection_cursors",
        "playback_queues",
        "playback_items",
        "unlike_tasks",
        "unlike_items",
        "saved_items",
        "saved_folders",
        "saved_members",
        "saved_tasks",
        "saved_jobs",
        "saved_cursors",
        "cover_refresh_tasks",
        "cover_refresh_completed",
        "duration_refresh_tasks",
        "author_id_refresh_tasks",
        "favorite_drawers",
        "favorite_drawer_members",
        "favorite_drawer_sources",
        "unavailable_refresh_tasks",
        "liked_order_tail_tasks",
        "local_works",
        "saved_task_meta",
        "saved_job_meta",
        "saved_scan_members",
        "saved_item_scans",
        "saved_updates",
        "saved_update_cursors",
        "favorite_folder_links",
        "favorite_folder_overrides",
        "favorite_member_overrides",
        "ai_assignments",
        "favorite_default_overrides",
        "favorite_write_ops",
        "liked_order",
        "liked_order_progress",
        "liked_order_unfillable",
        "liked_order_tail_confirmed",
        "liked_order_tail_extra",
        "liked_fallback_keys",
    ] {
        assert!(
            tables.contains(&expected.to_string()),
            "missing table {expected}"
        );
    }
    // favorite_folder_links gained all constructor columns.
    let cols: Vec<String> = {
        let mut stmt = st
            .conn()
            .prepare("PRAGMA table_info(favorite_folder_links)")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(1)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    for col in [
        "managedLocally",
        "localTitle",
        "hiddenLocally",
        "localMedia",
    ] {
        assert!(cols.contains(&col.to_string()), "missing column {col}");
    }
    // local_works v30 shape
    assert!(schema::V30_LOCAL_WORKS.contains("textPath"));
    let v: String = st
        .conn()
        .query_row("SELECT sqlite_version()", [], |r| r.get(0))
        .unwrap();
    assert!(!v.is_empty());
    assert_eq!(
        call(&mut open(&dir), "checkDatabase", json!({}))["ok"],
        true
    );
}

#[test]
fn rejects_newer_database_version() {
    let dir = temp_dir("newer");
    let file = dir.join("db.sqlite");
    {
        let conn = Connection::open(&file).unwrap();
        conn.execute_batch("PRAGMA user_version=31;").unwrap();
    }
    match Storage::open(&file, ResourceOrigin::Scheme) {
        Err(mylike_storage::OpenError::VersionTooNew(31)) => {}
        other => panic!(
            "expected VersionTooNew, got {:?}",
            other.err().map(|e| e.to_string())
        ),
    }
}

#[test]
fn rewrites_legacy_local_cover_urls_for_the_http_origin() {
    let dir = temp_dir("local-cover-url");
    let file = dir.join("db.sqlite");
    {
        let st = Storage::open(&file, ResourceOrigin::Scheme).unwrap();
        for (id, cover) in [
            ("local-legacy", "mylike://local/cover/local-legacy"),
            (
                "local-http",
                "http://mylike.localhost/local/cover/local-http",
            ),
            ("remote", "https://p3.douyinpic.com/cover.jpg"),
        ] {
            st.conn()
                .execute(
                    "INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive) VALUES(?,?,?,?,?,?,0)",
                    rusqlite::params![id, "t", "a", 1700000000i64, cover, "video"],
                )
                .unwrap();
        }
    }
    let cover_of = |st: &Storage, id: &str| -> Option<String> {
        st.conn()
            .query_row("SELECT coverUrl FROM works WHERE id=?", [id], |r| r.get(0))
            .unwrap()
    };

    // The Electron origin keeps its stored addresses.
    let scheme = Storage::open(&file, ResourceOrigin::Scheme).unwrap();
    assert_eq!(
        cover_of(&scheme, "local-legacy").as_deref(),
        Some("mylike://local/cover/local-legacy")
    );
    drop(scheme);

    // Opening under the WebView2 origin rewrites only the legacy local covers.
    let st = Storage::open(&file, ResourceOrigin::HttpLocalhost).unwrap();
    assert_eq!(
        cover_of(&st, "local-legacy").as_deref(),
        Some("http://mylike.localhost/local/cover/local-legacy")
    );
    assert_eq!(
        cover_of(&st, "local-http").as_deref(),
        Some("http://mylike.localhost/local/cover/local-http")
    );
    assert_eq!(
        cover_of(&st, "remote").as_deref(),
        Some("https://p3.douyinpic.com/cover.jpg")
    );
    drop(st);

    // Reopening is a no-op.
    let again = Storage::open(&file, ResourceOrigin::HttpLocalhost).unwrap();
    assert_eq!(
        cover_of(&again, "local-legacy").as_deref(),
        Some("http://mylike.localhost/local/cover/local-legacy")
    );
}

#[test]
fn migrates_v1_database_and_writes_backups() {
    let dir = temp_dir("v1");
    let file = dir.join("db.sqlite");
    {
        let conn = Connection::open(&file).unwrap();
        conn.execute_batch(schema::V1).unwrap();
    }
    let st = Storage::open(&file, ResourceOrigin::Scheme).unwrap();
    let version: i64 = st
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 30);
    let backups: Vec<String> = std::fs::read_dir(dir.join("backups"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        backups
            .iter()
            .any(|n| n.starts_with("before-v6-") && n.ends_with(".sqlite")),
        "{backups:?}"
    );
}

#[test]
fn accounts_and_preferences() {
    let dir = temp_dir("prefs");
    let mut st = open(&dir);
    assert_eq!(call(&mut st, "accounts", json!({})), json!([]));
    let created = call(
        &mut st,
        "createAccount",
        json!({ "id": ACC, "name": "主号" }),
    );
    assert_eq!(created["name"], "主号");
    assert!(created["remoteId"].is_null());
    let bound = call(
        &mut st,
        "bindAccount",
        json!({ "accountId": ACC, "remoteId": "MS4w", "nickname": "昵称", "avatarUrl": null }),
    );
    assert_eq!(bound["remoteId"], "MS4w");
    // Duplicate identity on another account is rejected.
    let other = "22222222-2222-4222-8222-222222222222";
    call(
        &mut st,
        "createAccount",
        json!({ "id": other, "name": "小号" }),
    );
    assert_eq!(
        call_err(
            &mut st,
            "bindAccount",
            json!({ "accountId": other, "remoteId": "MS4w", "nickname": "x", "avatarUrl": null })
        )
        .code,
        "DUPLICATE_ACCOUNT"
    );
    // Identity mismatch when rebinding to a different remote id.
    assert_eq!(
        call_err(
            &mut st,
            "bindAccount",
            json!({ "accountId": ACC, "remoteId": "OTHER", "nickname": "x", "avatarUrl": null })
        )
        .code,
        "IDENTITY_MISMATCH"
    );
    assert_eq!(
        call(
            &mut st,
            "renameAccount",
            json!({ "accountId": ACC, "name": "新名字" })
        )["name"],
        "新名字"
    );
    assert_eq!(
        call(
            &mut st,
            "setting",
            json!({ "key": "activeAccount", "value": ACC })
        ),
        ACC
    );
    assert_eq!(
        call(&mut st, "setting", json!({ "key": "theme" })),
        Value::Null
    );

    let defaults = call(&mut st, "appPreferences", json!({}));
    assert_eq!(defaults["startupPage"], "library");
    assert_eq!(defaults["mediaCacheLimitMb"], 5120);
    let updated = call(
        &mut st,
        "appPreferences",
        json!({ "preferences": { "hideUnavailableWorks": true, "coverCachePath": "  D:\\covers  " } }),
    );
    assert_eq!(updated["hideUnavailableWorks"], true);
    assert_eq!(updated["coverCachePath"], "D:\\covers");
    let read_back = call(&mut st, "appPreferences", json!({}));
    assert_eq!(read_back["hideUnavailableWorks"], true);
    let with_sort = call(
        &mut st,
        "appPreferences",
        json!({ "preferences": { "librarySort": {
            "drawer:local-a": { "sort": "collected", "directions": { "collected": "asc" } }
        } } }),
    );
    assert_eq!(
        with_sort["librarySort"]["drawer:local-a"]["sort"],
        "collected"
    );
    assert_eq!(
        with_sort["librarySort"]["drawer:local-a"]["directions"]["collected"],
        "asc"
    );
    assert_eq!(
        with_sort["librarySort"]["drawer:local-a"]["directions"]["digg"],
        "desc"
    );
    let read_back = call(&mut st, "appPreferences", json!({}));
    assert_eq!(
        read_back["librarySort"]["drawer:local-a"]["sort"],
        "collected"
    );
    // A later partial update for another list must keep the drawer scope.
    let with_likes_sort = call(
        &mut st,
        "appPreferences",
        json!({ "preferences": { "librarySort": {
            "likes": { "sort": "digg", "directions": { "digg": "asc" } }
        } } }),
    );
    assert_eq!(with_likes_sort["librarySort"]["likes"]["sort"], "digg");
    assert_eq!(
        with_likes_sort["librarySort"]["drawer:local-a"]["sort"],
        "collected"
    );
    let read_back = call(&mut st, "appPreferences", json!({}));
    assert_eq!(read_back["librarySort"]["likes"]["sort"], "digg");
    assert_eq!(
        read_back["librarySort"]["drawer:local-a"]["sort"],
        "collected"
    );
    assert_eq!(read_back["hideUnavailableWorks"], true);
    let err = call_err(
        &mut st,
        "appPreferences",
        json!({ "preferences": { "zoom": 2 } }),
    );
    assert_eq!(err.code, "STORAGE_ERROR");

    let state = json!({"x": 10, "y": 20, "width": 1200, "height": 800, "maximized": false});
    assert_eq!(
        call(&mut st, "windowState", json!({ "state": state })),
        state
    );
    assert_eq!(call(&mut st, "windowState", json!({})), state);
    assert_eq!(
        call(&mut st, "clearAccountAuth", json!({ "accountId": ACC })),
        Value::Null
    );
    assert!(
        call(&mut st, "accounts", json!({})).as_array().unwrap()[0]["lastVerifiedAt"].is_null()
    );
}

#[test]
fn save_page_and_query_surface() {
    let dir = temp_dir("query");
    let mut st = open(&dir);
    call(&mut st, "createAccount", json!({ "id": ACC, "name": "a" }));
    call(
        &mut st,
        "bindAccount",
        json!({ "accountId": ACC, "remoteId": "remote-a", "nickname": "a", "avatarUrl": null }),
    );

    let items = vec![
        work("7706577855416948507", "第二个 作品", "video"),
        work("100000000000000001", "First Work 2", "gallery"),
        work("100000000000000002", "文字作品", "text"),
    ];
    let page = call(
        &mut st,
        "savePage",
        json!({ "accountId": ACC, "remoteId": "remote-a", "items": items, "cursor": "1798469213000", "hasMore": true }),
    );
    assert_eq!(page["received"], 3);
    assert_eq!(page["added"], 3);
    assert_eq!(page["addedWorkIds"].as_array().unwrap().len(), 3);
    assert_eq!(page["hasMore"], true);
    assert_eq!(page["previouslyCollected"], 0);
    assert_eq!(
        call(&mut st, "checkpoint", json!({ "accountId": ACC })),
        json!({"cursor": "1798469213000", "hasMore": true})
    );

    // Re-saving the same page adds nothing and preserves stored cover when omitted.
    let again = call(
        &mut st,
        "savePage",
        json!({ "accountId": ACC, "remoteId": "remote-a", "items": [work("100000000000000001", "First Work 2", "gallery")], "cursor": "1", "hasMore": false, "preserveCheckpoint": true }),
    );
    assert_eq!(again["added"], 0);
    assert_eq!(again["previouslyCollected"], 1);
    assert_eq!(
        call(&mut st, "checkpoint", json!({ "accountId": ACC }))["cursor"],
        "1798469213000"
    );

    // Identity mismatch aborts.
    assert_eq!(
        call_err(&mut st, "savePage", json!({ "accountId": ACC, "remoteId": "other", "items": [], "cursor": "0", "hasMore": false })).code,
        "IDENTITY_MISMATCH"
    );

    // Default query: published DESC, id DESC.
    let q = call(&mut st, "query", json!({ "accountId": ACC }));
    let ids: Vec<&str> = q["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        vec![
            "100000000000000001",
            "7706577855416948507",
            "100000000000000002"
        ]
    );
    assert_eq!(q["total"], 3);
    assert!(q["years"].as_array().unwrap().contains(&json!(2023)));
    // big id survives untouched
    assert_eq!(q["items"][1]["id"], "7706577855416948507");
    // isLive coerced to bool; diggCount null kept as null; missing keys omitted
    assert_eq!(q["items"][0]["isLive"], true);
    assert!(q["items"][0]["diggCount"].is_null());
    assert!(q["items"][1].get("authorUrl").is_none() || q["items"][1]["authorUrl"].is_null());

    // Search by title, by id, by title search
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "search": "文字" }),
    );
    assert_eq!(q["total"], 1);
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "search": "7706577855416948507 100000000000000001" }),
    );
    assert_eq!(q["total"], 2);
    // name sort uses the pinyin-pro parity table (R7): 第二个 → dierge… < firstwork… < 文字 → wenzi…
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "sort": "name", "direction": "asc" }),
    );
    let titles: Vec<&str> = q["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, vec!["第二个 作品", "First Work 2", "文字作品"]);
    // digg sort handles null last
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "sort": "digg", "direction": "desc" }),
    );
    assert_eq!(q["items"][0]["id"], "7706577855416948507");
    assert_eq!(q["items"][2]["id"], "100000000000000001");
    // media type filter + year filter
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "mediaType": "text" }),
    );
    assert_eq!(q["total"], 1);
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "year": 2023, "month": 11 }),
    );
    assert_eq!(q["total"], 3);
    // limit/offset
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "limit": 1, "offset": 1 }),
    );
    assert_eq!(q["items"].as_array().unwrap().len(), 1);
    // liked sort runs fallback ordering
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "sort": "liked" }),
    );
    assert_eq!(q["items"].as_array().unwrap().len(), 3);
    // folder filters require favorites source
    let err = call_err(
        &mut st,
        "query",
        json!({ "accountId": ACC, "folderIds": ["f1"], "source": "likes" }),
    );
    assert_eq!(err.code, "INVALID_INPUT");

    let ids = call(
        &mut st,
        "matchingIds",
        json!({ "accountId": ACC, "mediaType": "video" }),
    );
    assert_eq!(ids, json!(["7706577855416948507"]));

    let overview = call(&mut st, "libraryOverview", json!({ "accountId": ACC }));
    assert_eq!(overview["total"], 3);
    assert_eq!(overview["videos"], 1);
    assert_eq!(overview["galleries"], 1);
    assert_eq!(overview["live"], 1);
    assert_eq!(overview["likes"], 3);
    assert_eq!(overview["favorites"], 0);
    assert_eq!(overview["recent"].as_array().unwrap().len(), 3);

    // hideUnavailableWorks filter
    call(
        &mut st,
        "appPreferences",
        json!({ "preferences": { "hideUnavailableWorks": true } }),
    );
    assert_eq!(
        call(
            &mut st,
            "setWorkAvailability",
            json!({ "workId": "7706577855416948507", "unavailable": true, "coverCached": false, "at": 123 })
        ),
        true
    );
    assert_eq!(
        call(
            &mut st,
            "setWorkAvailability",
            json!({ "workId": "7706577855416948507", "unavailable": true, "coverCached": false, "at": 456 })
        ),
        false
    );
    let q = call(&mut st, "query", json!({ "accountId": ACC }));
    assert_eq!(q["total"], 2);
    // platform-id search deliberately still finds it
    let q = call(
        &mut st,
        "query",
        json!({ "accountId": ACC, "search": "7706577855416948507" }),
    );
    assert_eq!(q["total"], 1);
    assert_eq!(
        call(
            &mut st,
            "setWorkAvailability",
            json!({ "workId": "7706577855416948507", "unavailable": false, "coverCached": false, "at": 456 })
        ),
        true
    );
    // unavailable maintenance views
    call(
        &mut st,
        "setWorkAvailability",
        json!({ "workId": "7706577855416948507", "unavailable": true, "coverCached": false, "at": 123 }),
    );
    assert_eq!(
        call(
            &mut st,
            "unavailableRefreshStats",
            json!({ "accountId": ACC })
        )["total"],
        1
    );
    assert_eq!(
        call(
            &mut st,
            "unavailableWorks",
            json!({ "accountId": ACC, "limit": 10, "offset": 0 })
        )
        .as_array()
        .unwrap()
        .len(),
        1
    );
    call(&mut st, "clearUnavailableCovers", json!({}));

    // worksByIds / workCover / updateWork / deleteLocal
    let by_ids = call(
        &mut st,
        "worksByIds",
        json!({ "workIds": ["7706577855416948507", "nope"] }),
    );
    assert_eq!(by_ids.as_array().unwrap().len(), 1);
    assert_eq!(
        call(
            &mut st,
            "workCover",
            json!({ "workId": "100000000000000001" })
        ),
        Value::Null
    );
    let mut updated = work("100000000000000001", "改名了", "gallery");
    updated["coverUrl"] = json!("https://p3.douyinpic.com/new.jpg");
    call(&mut st, "updateWork", json!({ "work": updated }));
    assert_eq!(
        call(
            &mut st,
            "workCover",
            json!({ "workId": "100000000000000001" })
        ),
        "https://p3.douyinpic.com/new.jpg"
    );
    // mediaType never downgrades from text
    let mut text_update = work("100000000000000002", "文字作品", "text");
    text_update["mediaType"] = json!("video");
    call(&mut st, "updateWork", json!({ "work": text_update }));
    assert_eq!(
        call(
            &mut st,
            "query",
            json!({ "accountId": ACC, "mediaType": "text" })
        )["total"],
        1
    );
    let removed = call(
        &mut st,
        "deleteLocal",
        json!({ "accountId": ACC, "workIds": ["100000000000000002", "100000000000000002"] }),
    );
    assert_eq!(removed["removed"], 1);
    // hideUnavailableWorks is still on and the video is marked unavailable.
    assert_eq!(
        call(&mut st, "query", json!({ "accountId": ACC }))["total"],
        1
    );
    call(
        &mut st,
        "setWorkAvailability",
        json!({ "workId": "7706577855416948507", "unavailable": false, "coverCached": false, "at": 999 }),
    );
    assert_eq!(
        call(&mut st, "query", json!({ "accountId": ACC }))["total"],
        2
    );
}

#[test]
fn maintenance_backfill_and_ai_assignments() {
    let dir = temp_dir("maint");
    let mut st = open(&dir);
    call(&mut st, "createAccount", json!({ "id": ACC, "name": "a" }));
    call(
        &mut st,
        "bindAccount",
        json!({ "accountId": ACC, "remoteId": "remote-a", "nickname": "a", "avatarUrl": null }),
    );
    call(
        &mut st,
        "savePage",
        json!({
            "accountId": ACC, "remoteId": "remote-a",
            "items": [work("100000000000000001", "", "gallery"), work("100000000000000002", "视频", "video")],
            "cursor": "0", "hasMore": false
        }),
    );
    // gallery has null cover, video has x-expires
    let missing = call(
        &mut st,
        "missingCoverWorks",
        json!({ "accountId": ACC, "limit": 10, "offset": 0 }),
    );
    assert_eq!(missing.as_array().unwrap().len(), 1);
    let expiring = call(
        &mut st,
        "expiringCoverWorks",
        json!({ "accountId": ACC, "limit": 10, "offset": 0 }),
    );
    // x-expires=2000000000 is far beyond the 30-day refresh horizon -> not expiring.
    assert_eq!(expiring.as_array().unwrap().len(), 0);
    // Rewrite the signature to expire within 30 days: appears in both views now.
    let soon = mylike_storage::now_ms() / 1000 + 5 * 24 * 60 * 60;
    st.conn()
        .execute(
            "UPDATE works SET coverUrl=? WHERE id='100000000000000002'",
            [format!(
                "https://p3.douyinpic.com/cover.jpg?x-expires={soon}"
            )],
        )
        .unwrap();
    assert_eq!(
        call(
            &mut st,
            "missingCoverWorks",
            json!({ "accountId": ACC, "limit": 10, "offset": 0 })
        )
        .as_array()
        .unwrap()
        .len(),
        2
    );
    assert_eq!(
        call(
            &mut st,
            "expiringCoverWorks",
            json!({ "accountId": ACC, "limit": 10, "offset": 0 })
        )
        .as_array()
        .unwrap()
        .len(),
        1
    );
    st.conn().execute(
        "UPDATE works SET coverUrl='https://p3.douyinpic.com/cover.jpg?x-expires=2000000000' WHERE id='100000000000000002'",
        [],
    ).unwrap();
    let stats = call(&mut st, "missingAuthorIdStats", json!({ "accountId": ACC }));
    assert_eq!(stats["total"], 2);
    assert_eq!(stats["authorId"], 2);
    assert_eq!(stats["cover"], 1);
    assert!(
        call(
            &mut st,
            "missingAuthorIdWorks",
            json!({ "accountId": ACC, "limit": 10, "offset": 0 })
        )
        .as_array()
        .unwrap()
        .len()
            >= 2
    );

    // AI assignments
    assert_eq!(
        call(
            &mut st,
            "aiAssignmentSave",
            json!({
                "accountId": ACC, "source": "likes",
                "items": [{"workId": "100000000000000001", "category": "美食"}, {"workId": "100000000000000002", "category": "旅行"}]
            })
        ),
        2
    );
    let pending = call(
        &mut st,
        "aiAssignmentPending",
        json!({ "accountId": ACC, "source": "likes" }),
    );
    assert_eq!(pending.as_array().unwrap().len(), 2);
    assert_eq!(
        call(&mut st, "aiAssignmentStats", json!({ "accountId": ACC })),
        json!({"likes": 2, "favorites": 0})
    );
    call(
        &mut st,
        "aiAssignmentComplete",
        json!({ "accountId": ACC, "source": "likes", "workId": "100000000000000002", "category": "旅行" }),
    );
    assert_eq!(
        call(&mut st, "aiAssignmentStats", json!({ "accountId": ACC }))["likes"],
        1
    );
    assert_eq!(
        call(
            &mut st,
            "aiAssignmentClear",
            json!({ "accountId": ACC, "source": "likes" })
        ),
        1
    );
    assert_eq!(
        call(
            &mut st,
            "unclassifiedWorkIds",
            json!({ "accountId": ACC, "source": "likes" })
        )
        .as_array()
        .unwrap()
        .len(),
        2
    );
    assert_eq!(
        call_err(
            &mut st,
            "unclassifiedWorkIds",
            json!({ "accountId": ACC, "source": "x" })
        )
        .code,
        "INVALID_INPUT"
    );
}

#[test]
fn checkpoints_roundtrip_and_validation() {
    let dir = temp_dir("ckpt");
    let mut st = open(&dir);
    call(&mut st, "createAccount", json!({ "id": ACC, "name": "a" }));
    let cp = json!({
        "accountId": ACC, "workIds": ["100000000000000001", "100000000000000002"],
        "nextIndex": 1, "updated": 2, "failed": 0, "lastRequestAt": 1700000000000i64,
        "pauseReason": null
    });
    call(
        &mut st,
        "saveDurationRefreshCheckpoint",
        json!({ "checkpoint": cp }),
    );
    let got = call(
        &mut st,
        "durationRefreshCheckpoint",
        json!({ "accountId": ACC }),
    );
    assert_eq!(
        got["workIds"],
        json!(["100000000000000001", "100000000000000002"])
    );
    assert_eq!(got["nextIndex"], 1);
    assert_eq!(got["updated"], 2);
    assert!(got["pauseReason"].is_null());
    // duplicate workIds rejected
    let mut bad = cp.clone();
    bad["workIds"] = json!(["100000000000000001", "100000000000000001"]);
    let err = call_err(
        &mut st,
        "saveDurationRefreshCheckpoint",
        json!({ "checkpoint": bad }),
    );
    assert_eq!(err.code, "INVALID_INPUT");
    assert_eq!(err.message, "视频时长同步断点无效，未保存。");
    call(
        &mut st,
        "deleteDurationRefreshCheckpoint",
        json!({ "accountId": ACC }),
    );
    assert_eq!(
        call(
            &mut st,
            "durationRefreshCheckpoint",
            json!({ "accountId": ACC })
        ),
        Value::Null
    );

    // Cover checkpoint allows duplicate ids (matches TS validation) and updated/failed shape.
    let cover = json!({
        "accountId": ACC, "workIds": ["100000000000000001"], "nextIndex": 0,
        "updated": 0, "failed": 0, "lastRequestAt": 0, "pauseReason": "limited"
    });
    call(
        &mut st,
        "saveCoverRefreshCheckpoint",
        json!({ "checkpoint": cover }),
    );
    let got = call(
        &mut st,
        "coverRefreshCheckpoint",
        json!({ "accountId": ACC }),
    );
    assert_eq!(got["pauseReason"], "limited");
    assert_eq!(got["nextIndex"], 0);

    // Tail & unavailable checkpoints have extra counters.
    let tail = json!({
        "accountId": ACC, "workIds": ["100000000000000001"], "nextIndex": 0,
        "unavailable": 1, "failed": 0, "lastRequestAt": 0, "pauseReason": null
    });
    call(
        &mut st,
        "saveTailCheckCheckpoint",
        json!({ "checkpoint": tail }),
    );
    assert_eq!(
        call(&mut st, "tailCheckCheckpoint", json!({ "accountId": ACC }))["unavailable"],
        1
    );
    let unavailable = json!({
        "accountId": ACC, "workIds": ["100000000000000001"], "nextIndex": 1,
        "updated": 1, "stillUnavailable": 1, "failed": 0, "lastRequestAt": 0, "pauseReason": null
    });
    call(
        &mut st,
        "saveUnavailableRefreshCheckpoint",
        json!({ "checkpoint": unavailable }),
    );
    assert_eq!(
        call(
            &mut st,
            "unavailableRefreshCheckpoint",
            json!({ "accountId": ACC })
        )["stillUnavailable"],
        1
    );
    let author = json!({
        "accountId": ACC, "workIds": ["100000000000000001"], "nextIndex": 0,
        "updated": 0, "failed": 0, "lastRequestAt": 0, "pauseReason": "manual"
    });
    call(
        &mut st,
        "saveAuthorIdRefreshCheckpoint",
        json!({ "checkpoint": author }),
    );
    assert_eq!(
        call(
            &mut st,
            "authorIdRefreshCheckpoint",
            json!({ "accountId": ACC })
        )["pauseReason"],
        "manual"
    );
    // corrupt stored JSON -> DATABASE_CORRUPT with TS message
    st.conn()
        .execute(
            "UPDATE duration_refresh_tasks SET workIds='not-json' WHERE accountId=?",
            [ACC],
        )
        .unwrap();
    call(
        &mut st,
        "saveDurationRefreshCheckpoint",
        json!({ "checkpoint": cp }),
    );
    st.conn()
        .execute(
            "UPDATE duration_refresh_tasks SET workIds='not-json' WHERE accountId=?1",
            [ACC],
        )
        .unwrap();
    let err = call_err(
        &mut st,
        "durationRefreshCheckpoint",
        json!({ "accountId": ACC }),
    );
    assert_eq!(err.code, "DATABASE_CORRUPT");
    assert_eq!(
        err.message,
        "视频时长同步断点无法读取；数据库中的进度已保留。"
    );
    // unknown account
    assert_eq!(
        call_err(
            &mut st,
            "tailCheckCheckpoint",
            json!({ "accountId": "missing" })
        )
        .code,
        "ACCOUNT_NOT_FOUND"
    );
}

#[test]
fn favorites_read_surface() {
    let dir = temp_dir("fav");
    let mut st = open(&dir);
    call(&mut st, "createAccount", json!({ "id": ACC, "name": "a" }));
    call(
        &mut st,
        "bindAccount",
        json!({ "accountId": ACC, "remoteId": "remote-a", "nickname": "a", "avatarUrl": null }),
    );
    call(
        &mut st,
        "savePage",
        json!({
            "accountId": ACC, "remoteId": "remote-a",
            "items": [work("100000000000000001", "A", "video"), work("100000000000000002", "", "gallery")],
            "cursor": "0", "hasMore": false
        }),
    );
    {
        let c = st.conn();
        c.execute_batch(&format!(
            "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun,syncedAt,remoteReadCount) VALUES('{ACC}','f1','旅行',2,'t',0,1);
             INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localTitle,hiddenLocally,localMedia) VALUES('{ACC}','f1','r1',0,1,0,NULL,0,0);
             INSERT INTO saved_items(accountId,workId,firstSeen,origin) VALUES('{ACC}','100000000000000001',1,'favorite');
             INSERT INTO saved_items(accountId,workId,firstSeen,origin) VALUES('{ACC}','100000000000000002',2,'drawer-import');
             INSERT INTO saved_members(accountId,folderId,workId,seenRun) VALUES('{ACC}','f1','100000000000000001','t');
             INSERT INTO favorite_member_overrides(accountId,folderId,workId,desired,synced,updatedAt) VALUES('{ACC}','f1','100000000000000002',1,0,0);
             INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun,syncedAt,remoteReadCount) VALUES('{ACC}','d1','收藏柜',1,'t',0,NULL);
             INSERT INTO favorite_drawers(accountId,folderId,position,createdAt,container,localMedia) VALUES('{ACC}','d1',0,5,0,0);
             INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES('{ACC}','d1','f1',0);
             INSERT INTO favorite_drawer_sources(accountId,drawerId,kind,sourceId,createdAt,updatedAt) VALUES('{ACC}','d1','mix','mix123',5,5);"
        )).unwrap();
    }
    let folders = call(&mut st, "favoriteFolders", json!({ "accountId": ACC }));
    let arr = folders.as_array().unwrap();
    assert_eq!(arr.len(), 2);
    let travel = arr.iter().find(|f| f["id"] == "f1").unwrap();
    assert_eq!(travel["title"], "旅行");
    assert_eq!(travel["private"], true);
    assert_eq!(travel["isPrivate"], 1);
    assert_eq!(travel["localCount"], 1);
    assert_eq!(travel["pendingWrites"], 1);
    let drawer_row = arr.iter().find(|f| f["id"] == "d1").unwrap();
    assert!(drawer_row["remoteId"].is_null());

    let hidden = call(
        &mut st,
        "favoriteHiddenFolderIds",
        json!({ "accountId": ACC }),
    );
    assert_eq!(hidden, json!([]));

    let drawers = call(&mut st, "favoriteDrawers", json!({ "accountId": ACC }));
    let d = &drawers[0];
    assert_eq!(d["id"], "d1");
    assert_eq!(d["folderCount"], 1);
    assert_eq!(d["ownCount"], 0);
    assert_eq!(d["totalCount"], 1);
    assert_eq!(d["source"], json!({"kind": "mix", "id": "mix123"}));
    assert_eq!(d["importedContent"], false);
    assert_eq!(d["children"][0]["id"], "f1");
    assert_eq!(d["children"][0]["private"], Value::Null); // child has no `private` key
    assert_eq!(d["children"][0]["textCover"], Value::Null);

    assert_eq!(
        call(
            &mut st,
            "favoriteFolderWorkIds",
            json!({ "accountId": ACC, "folderId": "f1" })
        ),
        json!(["100000000000000001"])
    );
    assert_eq!(
        call_err(
            &mut st,
            "favoriteFolderWorkIds",
            json!({ "accountId": ACC, "folderId": "nope" })
        )
        .code,
        "FOLDER_CHANGED"
    );
    assert_eq!(
        call(
            &mut st,
            "favoriteFolderUnsyncedWorkIds",
            json!({ "accountId": ACC, "folderId": "f1" })
        ),
        json!(["100000000000000002"])
    );
    assert_eq!(
        call(
            &mut st,
            "favoriteFolderMemberships",
            json!({ "accountId": ACC, "workIds": ["100000000000000001", "100000000000000001", "x"] })
        ),
        json!([{"folderId": "f1", "count": 1}])
    );
    let works = call(
        &mut st,
        "favoriteFolderWorks",
        json!({ "accountId": ACC, "folderId": "f1" }),
    );
    assert_eq!(works.as_array().unwrap().len(), 1);
    assert_eq!(works[0]["isLive"], false);
    assert_eq!(
        call(
            &mut st,
            "favoriteDrawerSource",
            json!({ "accountId": ACC, "drawerId": "d1" })
        ),
        json!({"kind": "mix", "id": "mix123"})
    );
    assert_eq!(
        call(
            &mut st,
            "favoriteStatus",
            json!({ "accountId": ACC, "workId": "100000000000000001" })
        ),
        json!({"collected": true, "synced": true})
    );
    assert_eq!(
        call(
            &mut st,
            "favoriteStatus",
            json!({ "accountId": ACC, "workId": "100000000000000002" })
        ),
        json!({"collected": false, "synced": false})
    );
}

#[test]
fn playback_and_unlike_reads() {
    let dir = temp_dir("playback");
    let mut st = open(&dir);
    call(&mut st, "createAccount", json!({ "id": ACC, "name": "a" }));
    call(
        &mut st,
        "bindAccount",
        json!({ "accountId": ACC, "remoteId": "remote-a", "nickname": "a", "avatarUrl": null }),
    );
    call(
        &mut st,
        "savePage",
        json!({
            "accountId": ACC, "remoteId": "remote-a",
            "items": [work("100000000000000001", "A", "video"), work("100000000000000002", "B", "gallery")],
            "cursor": "0", "hasMore": false
        }),
    );
    assert_eq!(
        call(&mut st, "queueState", json!({ "accountId": ACC })),
        Value::Null
    );
    let qid = "33333333-3333-4333-8333-333333333333";
    {
        let c = st.conn();
        c.execute_batch(&format!(
            "INSERT INTO playback_queues(id,accountId,mode,currentIndex,total,revision,seconds,slide,musicSeconds,completed,progressSequence,updatedAt,source) VALUES('{qid}','{ACC}','sequence',0,2,3,12.5,1,7.25,0,4,100,'likes');
             INSERT INTO playback_items(queueId,position,workId,basePosition) VALUES('{qid}',0,'100000000000000001',0);
             INSERT INTO playback_items(queueId,position,workId,basePosition) VALUES('{qid}',1,'100000000000000002',1);"
        )).unwrap();
    }
    let state = call(&mut st, "queueState", json!({ "accountId": ACC }));
    assert_eq!(state["queueId"], qid);
    assert_eq!(state["index"], 0);
    assert_eq!(state["completed"], false);
    assert_eq!(
        state["position"],
        json!({"seconds": 12.5, "slide": 1, "musicSeconds": 7.25})
    );
    assert_eq!(state["work"]["id"], "100000000000000001");
    assert_eq!(state["next"]["id"], "100000000000000002");
    let items = call(
        &mut st,
        "queueItems",
        json!({ "accountId": ACC, "queueId": qid, "limit": 10, "offset": 0 }),
    );
    assert_eq!(items["total"], 2);
    assert_eq!(items["items"][0]["index"], 0);
    assert_eq!(items["items"][0]["work"]["title"], "A");
    assert_eq!(
        call_err(
            &mut st,
            "queueItems",
            json!({ "accountId": ACC, "queueId": "bad", "limit": 10, "offset": 0 })
        )
        .code,
        "QUEUE_CHANGED"
    );

    // Unlike read surface
    assert_eq!(
        call(&mut st, "unlikeTask", json!({ "accountId": ACC })),
        Value::Null
    );
    assert_eq!(
        call(&mut st, "unlikeHistory", json!({ "accountId": ACC })),
        json!([])
    );
    assert_eq!(
        call_err(
            &mut st,
            "unlikeItems",
            json!({ "accountId": ACC, "taskId": "missing", "limit": 10, "offset": 0 })
        )
        .message,
        "任务不存在或账号已变化。"
    );
    let tid = "44444444-4444-4444-8444-444444444444";
    {
        let c = st.conn();
        c.execute_batch(&format!(
            "INSERT INTO unlike_tasks(id,accountId,mode,remoteId,status,reason,errorCode,createdAt,updatedAt,source) VALUES('{tid}','{ACC}','batch','remote-a','running',NULL,NULL,10,20,'likes');
             INSERT INTO unlike_items(taskId,position,workId,title,status,errorCode,reason,updatedAt) VALUES('{tid}',0,'100000000000000001','A','success',NULL,NULL,20);
             INSERT INTO unlike_items(taskId,position,workId,title,status,errorCode,reason,updatedAt) VALUES('{tid}',1,'100000000000000002','B','failed','RATE_LIMITED','限流',20);"
        )).unwrap();
    }
    let task = call(&mut st, "unlikeTask", json!({ "accountId": ACC }));
    assert_eq!(task["id"], tid);
    assert_eq!(task["total"], 2);
    assert_eq!(task["success"], 1);
    assert_eq!(task["failed"], 1);
    assert_eq!(task["pending"], 0);
    let history = call(&mut st, "unlikeHistory", json!({ "accountId": ACC }));
    assert_eq!(history.as_array().unwrap().len(), 1);
    let items = call(
        &mut st,
        "unlikeItems",
        json!({ "accountId": ACC, "taskId": tid, "limit": 10, "offset": 0 }),
    );
    assert_eq!(items["total"], 2);
    assert_eq!(items["items"][0]["position"], 0);
    let issues = call(
        &mut st,
        "unlikeItems",
        json!({ "accountId": ACC, "taskId": tid, "limit": 10, "offset": 0, "issuesOnly": true }),
    );
    assert_eq!(issues["total"], 1);
    assert_eq!(issues["items"][0]["status"], "failed");
    assert_eq!(
        call(
            &mut st,
            "favoriteWriteGuard",
            json!({ "accountId": ACC, "workId": "100000000000000001" })
        ),
        Value::Null
    );
}

#[test]
fn returns_error_payload_with_optional_retry_at() {
    let err = AppError::new("BUSY", "请稍候");
    assert_eq!(err.payload(), json!({"code": "BUSY", "message": "请稍候"}));
}
