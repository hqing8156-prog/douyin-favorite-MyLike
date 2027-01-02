//! `main/local-covers.ts`: sidecar cover discovery, thumbnail pruning and the
//! bounded-concurrency cover queue.

use crate::BoxFuture;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

/// Image extensions a downloader may save beside a video as its cover.
const SIDECAR_EXTENSIONS: [&str; 4] = [".jpg", ".jpeg", ".png", ".webp"];
const SIDECAR_MAX_BYTES: u64 = 16 * 1024 * 1024;

fn is_local_thumb_name(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".jpg")?;
    let rest = stem.strip_prefix("local-")?;
    if rest.len() != 36 {
        return None;
    }
    let ok = rest.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
    if !ok {
        return None;
    }
    Some(stem.to_string())
}

fn stem_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn extension_of(path: &Path) -> String {
    path.extension()
        .map(|s| format!(".{}", s.to_string_lossy().to_ascii_lowercase()))
        .unwrap_or_default()
}

/// Finds an image saved beside the video under the same base name, the way
/// downloads often keep covers. Reading it replaces decoding the first frame.
pub fn find_sidecar_cover(source_path: &str) -> Option<PathBuf> {
    let source = Path::new(source_path);
    let directory = source.parent()?;
    let base = stem_of(source);
    for extension in SIDECAR_EXTENSIONS {
        // Both spellings are tried so uppercase extensions on case-sensitive
        // volumes are found too; on Windows both names hit the same file.
        for name in [
            format!("{base}{extension}"),
            format!("{base}{}", extension.to_ascii_uppercase()),
        ] {
            let candidate = directory.join(&name);
            let Ok(info) = std::fs::metadata(&candidate) else {
                continue;
            };
            if info.is_file() && info.len() > 0 && info.len() <= SIDECAR_MAX_BYTES {
                return Some(candidate);
            }
        }
    }
    None
}

/// Keeps at most `max_files` thumbnails in the directory, moving the oldest
/// ones to the trash. Returns the work ids whose files were removed.
pub fn prune_local_thumbs(
    directory: &Path,
    max_files: usize,
    trash: &mut dyn FnMut(&Path) -> Result<(), String>,
) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut files: Vec<(String, String, std::time::SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(work_id) = is_local_thumb_name(&name) else {
            continue;
        };
        let Ok(info) = entry.metadata() else { continue };
        if !info.is_file() {
            continue;
        }
        let modified = info.modified().unwrap_or(std::time::UNIX_EPOCH);
        files.push((name, work_id, modified));
    }
    if files.len() <= max_files {
        return Vec::new();
    }
    files.sort_by(|left, right| left.2.cmp(&right.2).then_with(|| left.0.cmp(&right.0)));
    let mut removed = Vec::new();
    for (name, work_id, _) in files.iter().take(files.len() - max_files) {
        if trash(&directory.join(name)).is_ok() {
            removed.push(work_id.clone());
        }
    }
    removed
}

pub type ProduceFn =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, Result<Option<String>, String>> + Send + Sync>;
pub type CommitFn =
    Arc<dyn Fn(String, String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;
pub type ErrorFn = Arc<dyn Fn(&str, String) + Send + Sync>;

struct Job {
    work_id: String,
    source_path: String,
}

type Slot = watch::Sender<Option<Option<String>>>;

struct State {
    jobs: VecDeque<Job>,
    pending: HashMap<String, Slot>,
    failed: HashSet<String>,
    running: usize,
    closed: bool,
}

struct Inner {
    state: Mutex<State>,
    concurrency: usize,
    produce: ProduceFn,
    commit: CommitFn,
    on_error: Option<ErrorFn>,
}

/// Produces local video covers on demand with a small concurrency limit, so a
/// folder import writes rows immediately and covers are made only for cards
/// that actually ask for them. Cards waiting on screen are queued ahead of
/// background fills.
#[derive(Clone)]
pub struct LocalCoverQueue {
    inner: Arc<Inner>,
}

impl LocalCoverQueue {
    pub fn new(
        concurrency: usize,
        produce: ProduceFn,
        commit: CommitFn,
        on_error: Option<ErrorFn>,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State {
                    jobs: VecDeque::new(),
                    pending: HashMap::new(),
                    failed: HashSet::new(),
                    running: 0,
                    closed: false,
                }),
                concurrency: concurrency.max(1),
                produce,
                commit,
                on_error,
            }),
        }
    }

    /// Queues a cover for a card that is waiting for it, ahead of background work.
    pub fn request(&self, work_id: &str, source_path: &str) -> BoxFuture<'static, Option<String>> {
        let slot = self.enqueue(work_id, source_path, true);
        Box::pin(async move { wait_slot(slot).await })
    }

    /// Queues a cover to fill in after the cards on screen, without waiting.
    pub fn prefetch(&self, work_id: &str, source_path: &str) {
        let _ = self.enqueue(work_id, source_path, false);
    }

    /// Forgets recorded failures (all works when `None`) after a rescan.
    pub fn retry(&self, work_ids: Option<&[String]>) {
        let mut state = self.inner.state.lock().unwrap();
        match work_ids {
            None => state.failed.clear(),
            Some(ids) => {
                for id in ids {
                    state.failed.remove(id);
                }
            }
        }
    }

    /// Stops starting new covers; queued requests resolve with no cover.
    pub fn close(&self) {
        let mut state = self.inner.state.lock().unwrap();
        state.closed = true;
        let jobs: Vec<Job> = state.jobs.drain(..).collect();
        for job in jobs {
            if let Some(slot) = state.pending.remove(&job.work_id) {
                slot.send_replace(Some(None));
            }
        }
    }

    fn enqueue(&self, work_id: &str, source_path: &str, front: bool) -> Option<Slot> {
        let mut state = self.inner.state.lock().unwrap();
        if state.closed || state.failed.contains(work_id) {
            return None;
        }
        if let Some(existing) = state.pending.get(work_id) {
            return Some(existing.clone());
        }
        let (tx, _rx) = watch::channel(None);
        state.pending.insert(work_id.to_string(), tx.clone());
        let job = Job {
            work_id: work_id.to_string(),
            source_path: source_path.to_string(),
        };
        if front {
            state.jobs.push_front(job);
        } else {
            state.jobs.push_back(job);
        }
        drop(state);
        self.pump();
        Some(tx)
    }

    fn pump(&self) {
        loop {
            let job = {
                let mut state = self.inner.state.lock().unwrap();
                if state.closed || state.running >= self.inner.concurrency {
                    return;
                }
                match state.jobs.pop_front() {
                    Some(job) => {
                        state.running += 1;
                        job
                    }
                    None => return,
                }
            };
            let inner = self.inner.clone();
            tokio::spawn(async move {
                run_job(inner, job).await;
            });
        }
    }
}

async fn run_job(inner: Arc<Inner>, job: Job) {
    let produced = (inner.produce)(job.work_id.clone(), job.source_path.clone()).await;
    let cover = match produced {
        Ok(cover) => cover,
        Err(error) => {
            if let Some(on_error) = &inner.on_error {
                on_error(&job.work_id, error);
            }
            None
        }
    };
    let resolved = match cover {
        None => None,
        Some(path) => {
            if let Err(error) = (inner.commit)(job.work_id.clone(), path.clone()).await {
                // The file exists on disk, so the waiting card can still show it.
                if let Some(on_error) = &inner.on_error {
                    on_error(&job.work_id, error);
                }
            }
            Some(path)
        }
    };
    let mut state = inner.state.lock().unwrap();
    if resolved.is_none() {
        state.failed.insert(job.work_id.clone());
    }
    if let Some(slot) = state.pending.remove(&job.work_id) {
        slot.send_replace(Some(resolved));
    }
    state.running -= 1;
    drop(state);
    // Keep the queue moving.
    let inner_for_pump = inner.clone();
    tokio::spawn(async move {
        let queue = LocalCoverQueue {
            inner: inner_for_pump,
        };
        queue.pump();
    });
}

async fn wait_slot(slot: Option<Slot>) -> Option<String> {
    let slot = slot?;
    let mut rx = slot.subscribe();
    loop {
        if let Some(value) = rx.borrow().clone() {
            return value;
        }
        if rx.changed().await.is_err() {
            return None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn local_id(suffix: &str) -> String {
        format!("local-00000000-0000-0000-0000-{suffix:0>12}")
    }

    fn touch(path: &Path, modified: std::time::SystemTime) {
        let file = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(modified).unwrap();
    }

    #[test]
    fn prefers_a_same_named_image_saved_beside_the_video() {
        let root = tempfile::tempdir().unwrap();
        let video = root.path().join("作品.mp4");
        std::fs::write(&video, "").unwrap();
        assert!(find_sidecar_cover(video.to_str().unwrap()).is_none());
        let cover = root.path().join("作品.jpg");
        std::fs::write(&cover, "jpeg").unwrap();
        assert_eq!(find_sidecar_cover(video.to_str().unwrap()).unwrap(), cover);

        std::fs::write(root.path().join("另一段.mp4"), "").unwrap();
        std::fs::write(root.path().join("另一段.PNG"), "png").unwrap();
        let found = find_sidecar_cover(root.path().join("另一段.mp4").to_str().unwrap()).unwrap();
        assert_eq!(
            found.to_string_lossy().to_lowercase(),
            root.path()
                .join("另一段.png")
                .to_string_lossy()
                .to_lowercase()
        );
    }

    #[test]
    fn ignores_empty_and_oversized_sidecar_candidates() {
        let root = tempfile::tempdir().unwrap();
        let video = root.path().join("a.mp4");
        std::fs::write(&video, "").unwrap();
        std::fs::write(root.path().join("a.jpg"), "").unwrap();
        assert!(find_sidecar_cover(video.to_str().unwrap()).is_none());

        let huge = root.path().join("a.webp");
        std::fs::write(&huge, "").unwrap();
        let file = std::fs::OpenOptions::new().write(true).open(&huge).unwrap();
        file.set_len(16 * 1024 * 1024 + 1).unwrap();
        assert!(find_sidecar_cover(video.to_str().unwrap()).is_none());

        let valid = root.path().join("a.jpeg");
        std::fs::write(&valid, "jpeg").unwrap();
        assert_eq!(find_sidecar_cover(video.to_str().unwrap()).unwrap(), valid);
    }

    #[test]
    fn moves_the_oldest_thumbnails_beyond_the_limit_to_the_trash() {
        let root = tempfile::tempdir().unwrap();
        let ids: Vec<String> = ["1", "2", "3", "4", "5"]
            .iter()
            .map(|s| local_id(s))
            .collect();
        let base = std::time::UNIX_EPOCH + std::time::Duration::from_millis(1_700_000_000_000);
        for (index, work_id) in ids.iter().enumerate() {
            let file = root.path().join(format!("{work_id}.jpg"));
            std::fs::write(&file, "thumb").unwrap();
            touch(
                &file,
                base + std::time::Duration::from_millis(index as u64 * 1_000),
            );
        }
        std::fs::write(root.path().join("notes.txt"), "keep").unwrap();
        std::fs::write(root.path().join("other.jpg"), "keep").unwrap();

        let mut trashed: Vec<String> = Vec::new();
        let removed = prune_local_thumbs(root.path(), 2, &mut |file| {
            trashed.push(file.file_name().unwrap().to_string_lossy().to_string());
            std::fs::remove_file(file).map_err(|e| e.to_string())
        });
        assert_eq!(
            removed,
            vec![ids[0].clone(), ids[1].clone(), ids[2].clone()]
        );
        let mut expected: Vec<String> = removed.iter().map(|id| format!("{id}.jpg")).collect();
        trashed.sort();
        expected.sort();
        assert_eq!(trashed, expected);

        let mut none: Vec<String> = Vec::new();
        assert!(prune_local_thumbs(root.path(), 5, &mut |_| Ok(())).is_empty());
        assert!(prune_local_thumbs(root.path(), 2, &mut |file| {
            none.push(file.to_string_lossy().to_string());
            Ok(())
        })
        .is_empty());
        assert!(none.is_empty());
    }

    fn queue(
        concurrency: usize,
        produce: ProduceFn,
        commit: CommitFn,
        on_error: Option<ErrorFn>,
    ) -> LocalCoverQueue {
        LocalCoverQueue::new(concurrency, produce, commit, on_error)
    }

    #[tokio::test]
    async fn produces_covers_for_at_most_two_works_at_once() {
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let produce: ProduceFn = {
            let active = active.clone();
            let peak = peak.clone();
            Arc::new(move |work_id: String, _source: String| {
                let active = active.clone();
                let peak = peak.clone();
                Box::pin(async move {
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(now, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(Some(format!("/thumbs/{work_id}.jpg")))
                })
            })
        };
        let commit: CommitFn =
            Arc::new(|_work_id: String, _path: String| Box::pin(async { Ok(()) }));
        let queue = queue(2, produce, commit, None);
        let ids: Vec<String> = ["1", "2", "3", "4", "5"]
            .iter()
            .map(|n| format!("local-{n}"))
            .collect();
        // Enqueue every request first (as `Promise.all` does) so the queue runs
        // them concurrently up to its limit.
        let pending: Vec<_> = ids
            .iter()
            .map(|id| queue.request(id, &format!("/v/{id}.mp4")))
            .collect();
        let mut results = Vec::new();
        for future in pending {
            results.push(future.await);
        }
        assert_eq!(peak.load(Ordering::SeqCst), 2);
        assert_eq!(
            results,
            ids.iter()
                .map(|id| Some(format!("/thumbs/{id}.jpg")))
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn shares_one_production_between_requests_for_the_same_work() {
        let calls = Arc::new(AtomicUsize::new(0));
        let commits = Arc::new(Mutex::new(Vec::new()));
        let produce: ProduceFn = {
            let calls = calls.clone();
            Arc::new(move |work_id: String, _source: String| {
                let calls = calls.clone();
                Box::pin(async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                    Ok(Some(format!("/thumbs/{work_id}.jpg")))
                })
            })
        };
        let commit: CommitFn = {
            let commits = commits.clone();
            Arc::new(move |work_id: String, _path: String| {
                let commits = commits.clone();
                Box::pin(async move {
                    commits.lock().unwrap().push(work_id);
                    Ok(())
                })
            })
        };
        let queue = queue(2, produce, commit, None);
        let first = queue.request("local-1", "/v/1.mp4");
        let second = queue.request("local-1", "/v/1.mp4");
        let (first, second) = tokio::join!(first, second);
        assert_eq!(first.as_deref(), Some("/thumbs/local-1.jpg"));
        assert_eq!(first, second);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(commits.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn queues_a_waiting_card_ahead_of_background_covers() {
        let started = Arc::new(Mutex::new(Vec::new()));
        let releases = Arc::new(Mutex::new(HashMap::<
            String,
            tokio::sync::oneshot::Sender<()>,
        >::new()));
        let produce: ProduceFn = {
            let started = started.clone();
            let releases = releases.clone();
            Arc::new(move |work_id: String, _source: String| {
                let started = started.clone();
                let releases = releases.clone();
                Box::pin(async move {
                    started.lock().unwrap().push(work_id.clone());
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    releases.lock().unwrap().insert(work_id.clone(), tx);
                    let _ = rx.await;
                    Ok(Some(format!("/thumbs/{work_id}.jpg")))
                })
            })
        };
        let commit: CommitFn = Arc::new(|_w: String, _p: String| Box::pin(async { Ok(()) }));
        let queue = queue(1, produce, commit, None);
        queue.prefetch("local-bg-1", "/v/1.mp4");
        queue.prefetch("local-bg-2", "/v/2.mp4");
        tokio::task::yield_now().await;
        assert_eq!(started.lock().unwrap().as_slice(), ["local-bg-1"]);
        let card = queue.request("local-card", "/v/3.mp4");
        tokio::task::yield_now().await;
        assert_eq!(started.lock().unwrap().len(), 1);

        let release = |id: &str| {
            releases
                .lock()
                .unwrap()
                .remove(id)
                .unwrap()
                .send(())
                .unwrap();
        };
        release("local-bg-1");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert_eq!(
            started.lock().unwrap().as_slice(),
            ["local-bg-1", "local-card"]
        );
        release("local-card");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert_eq!(
            started.lock().unwrap().as_slice(),
            ["local-bg-1", "local-card", "local-bg-2"]
        );
        release("local-bg-2");
        assert_eq!(card.await.as_deref(), Some("/thumbs/local-card.jpg"));
    }

    #[tokio::test]
    async fn remembers_works_without_a_usable_cover_and_retries_after_a_rescan() {
        let calls = Arc::new(AtomicUsize::new(0));
        let commits = Arc::new(Mutex::new(Vec::new()));
        let produce: ProduceFn = {
            let calls = calls.clone();
            Arc::new(move |_work_id: String, _source: String| {
                let calls = calls.clone();
                Box::pin(async move {
                    let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
                    Ok(if n == 1 {
                        None
                    } else {
                        Some("/thumbs/local-1.jpg".into())
                    })
                })
            })
        };
        let commit: CommitFn = {
            let commits = commits.clone();
            Arc::new(move |work_id: String, _path: String| {
                let commits = commits.clone();
                Box::pin(async move {
                    commits.lock().unwrap().push(work_id);
                    Ok(())
                })
            })
        };
        let queue = queue(1, produce, commit, None);
        assert!(queue.request("local-1", "/v/1.mp4").await.is_none());
        assert!(queue.request("local-1", "/v/1.mp4").await.is_none());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(commits.lock().unwrap().is_empty());
        queue.retry(Some(&["local-1".to_string()]));
        assert_eq!(
            queue.request("local-1", "/v/1.mp4").await.as_deref(),
            Some("/thumbs/local-1.jpg")
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(commits.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn keeps_the_generated_cover_usable_when_storing_its_path_fails() {
        let errors = Arc::new(Mutex::new(Vec::new()));
        let produce: ProduceFn = Arc::new(|work_id: String, _source: String| {
            Box::pin(async move { Ok(Some(format!("/thumbs/{work_id}.jpg"))) })
        });
        let commit: CommitFn =
            Arc::new(|_w: String, _p: String| Box::pin(async { Err("disk full".to_string()) }));
        let on_error: ErrorFn = {
            let errors = errors.clone();
            Arc::new(move |work_id: &str, _error: String| {
                errors.lock().unwrap().push(work_id.to_string());
            })
        };
        let queue = queue(1, produce, commit, Some(on_error));
        assert_eq!(
            queue.request("local-1", "/v/1.mp4").await.as_deref(),
            Some("/thumbs/local-1.jpg")
        );
        assert_eq!(errors.lock().unwrap().as_slice(), ["local-1"]);
    }

    #[tokio::test]
    async fn resolves_queued_requests_with_no_cover_after_close() {
        let releases = Arc::new(Mutex::new(HashMap::<
            String,
            tokio::sync::oneshot::Sender<()>,
        >::new()));
        let produce: ProduceFn = {
            let releases = releases.clone();
            Arc::new(move |work_id: String, _source: String| {
                let releases = releases.clone();
                Box::pin(async move {
                    let (tx, rx) = tokio::sync::oneshot::channel();
                    releases.lock().unwrap().insert(work_id.clone(), tx);
                    let _ = rx.await;
                    Ok(Some(format!("/thumbs/{work_id}.jpg")))
                })
            })
        };
        let commit: CommitFn = Arc::new(|_w: String, _p: String| Box::pin(async { Ok(()) }));
        let queue = queue(1, produce, commit, None);
        let running = queue.request("local-1", "/v/1.mp4");
        let queued = queue.request("local-2", "/v/2.mp4");
        tokio::task::yield_now().await;
        queue.close();
        assert!(queued.await.is_none());
        assert!(queue.request("local-3", "/v/3.mp4").await.is_none());
        let release = releases.lock().unwrap().remove("local-1").unwrap();
        release.send(()).unwrap();
        assert_eq!(running.await.as_deref(), Some("/thumbs/local-1.jpg"));
    }
}
