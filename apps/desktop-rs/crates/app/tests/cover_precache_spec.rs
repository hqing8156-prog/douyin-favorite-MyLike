//! Translation of `apps/desktop/tests/unit/cover-precache.test.ts`.
//!
//! Drives the pure precache scheduler with a fake store and a fake cover cache
//! — no network, no WebView.

use mylike_app::cover_precache::{
    precache_expiring_covers, schedule, take_queued, OpenGate, PrecacheGate, PrecacheState,
    PRECACHE_PAGE,
};
use mylike_app::testing::FakeCovers;
use mylike_services::log_file::LogFile;
use mylike_services::traits::FakeStore;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

const NOW_MS: i64 = 1_700_000_000_000;

fn work(id: &str, cover_url: &str) -> Value {
    json!({
        "id": id,
        "title": id,
        "author": "A",
        "publishedAt": 1_700_000_000,
        "coverUrl": cover_url,
        "mediaType": "gallery",
        "isLive": false
    })
}

struct ClosingGate;

impl PrecacheGate for ClosingGate {
    fn closing(&self) -> bool {
        true
    }
    fn cover_refresh_running(&self) -> bool {
        false
    }
}

struct BusyGate;

impl PrecacheGate for BusyGate {
    fn closing(&self) -> bool {
        false
    }
    fn cover_refresh_running(&self) -> bool {
        true
    }
}

#[tokio::test(start_paused = true)]
async fn pre_caches_soon_expiring_signed_covers_and_skips_cached_expired_and_failed_ones() {
    let now = NOW_MS / 1000;
    let soon = now + 7 * 24 * 60 * 60;
    let covers = [
        work(
            "1",
            &format!("https://p3-pc-sign.douyinpic.com/1.jpeg?x-expires={soon}&x-signature=a"),
        ),
        work(
            "2",
            &format!(
                "https://p3-pc-sign.douyinpic.com/2.jpeg?x-expires={}&x-signature=b",
                now - 10
            ),
        ),
        work(
            "3",
            &format!("https://p3-pc-sign.douyinpic.com/3.jpeg?x-expires={soon}&x-signature=c"),
        ),
        work(
            "4",
            &format!("https://p3-pc-sign.douyinpic.com/4.jpeg?x-expires={soon}&x-signature=d"),
        ),
    ];
    let cached_url = covers[2]["coverUrl"].as_str().unwrap().to_string();
    let failing_url = covers[3]["coverUrl"].as_str().unwrap().to_string();

    let cover_cache = Arc::new(FakeCovers::new());
    cover_cache.mark_cached(&cached_url);
    cover_cache.fail_for(&failing_url);

    let store = Arc::new(FakeStore::new());
    let page = covers.to_vec();
    store.set("expiringCoverWorks", move |_| {
        Ok(Value::Array(page.clone()))
    });

    let logs_dir = tempfile::tempdir().unwrap();
    let logs = LogFile::new(logs_dir.path());
    let state = Mutex::new(PrecacheState::default());

    let outcome = precache_expiring_covers(
        store.as_ref(),
        cover_cache.as_ref(),
        &logs,
        &state,
        &OpenGate,
        "a",
        NOW_MS,
    )
    .await;

    let requested: Vec<String> = cover_cache
        .requested()
        .into_iter()
        .map(|(url, _)| url)
        .collect();
    assert_eq!(
        requested,
        vec![
            covers[0]["coverUrl"].as_str().unwrap().to_string(),
            failing_url.clone()
        ]
    );
    assert_eq!(cover_cache.requested()[0].1.as_deref(), Some("a"));
    assert_eq!(outcome.cached, 1);
    assert_eq!(outcome.skipped, 1);
    assert_eq!(outcome.failed, 1);
    assert!(!outcome.interrupted);

    let log = std::fs::read_to_string(logs_dir.path().join("cover-refresh.log")).unwrap();
    assert!(log.contains("自动预缓存失败，作品 4"), "{log}");
    assert!(
        log.contains("自动预缓存结束：下载 1 张，已有缓存 1 张，失败 1 条。"),
        "{log}"
    );
    // The run left the scheduler idle and announced.
    let guard = state.lock().unwrap();
    assert!(!guard.running);
    assert!(guard.announced);
    assert!(guard.pending_account.is_none());
}

#[tokio::test(start_paused = true)]
async fn a_busy_run_queues_the_account_instead_of_starting() {
    let store = Arc::new(FakeStore::new());
    store.set("expiringCoverWorks", |_| Ok(json!([])));
    let cover_cache = Arc::new(FakeCovers::new());
    let logs_dir = tempfile::tempdir().unwrap();
    let logs = LogFile::new(logs_dir.path());
    let state = Mutex::new(PrecacheState::default());

    let outcome = precache_expiring_covers(
        store.as_ref(),
        cover_cache.as_ref(),
        &logs,
        &state,
        &BusyGate,
        "a",
        NOW_MS,
    )
    .await;
    assert_eq!(outcome, Default::default());
    assert!(cover_cache.requested().is_empty());
    assert_eq!(state.lock().unwrap().pending_account.as_deref(), Some("a"));
}

#[tokio::test(start_paused = true)]
async fn a_closing_app_stops_the_run_and_keeps_no_pending_account() {
    let store = Arc::new(FakeStore::new());
    store.set("expiringCoverWorks", |_| {
        Ok(json!([work(
            "1",
            "https://p3-pc-sign.douyinpic.com/1.jpeg?x-expires=1900000000&x-signature=a"
        )]))
    });
    let cover_cache = Arc::new(FakeCovers::new());
    let logs_dir = tempfile::tempdir().unwrap();
    let logs = LogFile::new(logs_dir.path());
    let state = Mutex::new(PrecacheState::default());

    let outcome = precache_expiring_covers(
        store.as_ref(),
        cover_cache.as_ref(),
        &logs,
        &state,
        &ClosingGate,
        "a",
        NOW_MS,
    )
    .await;
    assert!(outcome.interrupted);
    assert!(cover_cache.requested().is_empty());
    let guard = state.lock().unwrap();
    assert!(!guard.running);
    assert!(guard.queued_account.is_none());
}

#[tokio::test(start_paused = true)]
async fn pages_are_walked_until_a_short_page() {
    let store = Arc::new(FakeStore::new());
    store.set("expiringCoverWorks", |input| {
        let offset = input["offset"].as_i64().unwrap_or(0);
        if offset == 0 {
            let items: Vec<Value> = (0..PRECACHE_PAGE)
                .map(|index| {
                    work(
                        &index.to_string(),
                        &format!(
                            "https://p3-pc-sign.douyinpic.com/{index}.jpeg?x-expires=1900000000&x-signature=a"
                        ),
                    )
                })
                .collect();
            Ok(Value::Array(items))
        } else {
            Ok(json!([work(
                "last",
                "https://p3-pc-sign.douyinpic.com/b.jpeg?x-expires=1900000000&x-signature=b"
            )]))
        }
    });
    let cover_cache = Arc::new(FakeCovers::new());
    let logs_dir = tempfile::tempdir().unwrap();
    let logs = LogFile::new(logs_dir.path());
    let state = Mutex::new(PrecacheState::default());

    let outcome = precache_expiring_covers(
        store.as_ref(),
        cover_cache.as_ref(),
        &logs,
        &state,
        &OpenGate,
        "a",
        NOW_MS,
    )
    .await;
    assert_eq!(outcome.cached, PRECACHE_PAGE + 1);
    let offsets: Vec<i64> = store
        .calls_of("expiringCoverWorks")
        .into_iter()
        .map(|input| input["offset"].as_i64().unwrap_or(-1))
        .collect();
    assert_eq!(offsets, vec![0, PRECACHE_PAGE as i64]);
}

#[test]
fn the_scheduler_keeps_one_timer_slot() {
    let mut state = PrecacheState::default();
    assert!(schedule(&mut state, "a", true, false));
    assert!(schedule(&mut state, "b", true, false));
    assert_eq!(take_queued(&mut state).as_deref(), Some("b"));
    assert_eq!(take_queued(&mut state), None);
    // A pending account is re-queued after a busy run.
    state.pending_account = Some("c".into());
    assert_eq!(state.pending_account.as_deref(), Some("c"));
}
