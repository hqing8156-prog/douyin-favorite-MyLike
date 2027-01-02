//! Worker pool for subtitle OCR.
//!
//! The TypeScript implementation keeps one native OCR engine per worker thread.
//! This port preserves that isolation with one [`SubtitleOcrWorker`] per pool
//! slot, adds a Rust wall-clock timeout, restarts failed slots, and caches raw
//! blocks by frame-content hash.  The cache namespace is tied to
//! [`crate::video_transcription::TRANSCRIPTION_CACHE_VERSION`] so it cannot
//! survive a transcription-contract version change.

use crate::subtitle_ocr_worker::{select_subtitle_ocr_reading, SubtitleOcrWorker};
use crate::transcription::{OcrSource, SubtitleOcrBlock};
use crate::transcription_engine::OcrEngine;
use crate::transcription_reconcile::SubtitleOcrLine;
use crate::video_transcription::TRANSCRIPTION_CACHE_VERSION;
use crate::BoxFuture;
use mylike_core::AppError;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

/// Creates a fresh worker-local engine.  Native adapters can load one ONNX
/// session per call; CLI adapters can return a stateless `CommandOcrEngine`.
pub trait OcrEngineFactory: Send + Sync {
    fn create(&self) -> Result<Arc<dyn OcrEngine>, AppError>;
}

impl<F> OcrEngineFactory for F
where
    F: Fn() -> Result<Arc<dyn OcrEngine>, AppError> + Send + Sync,
{
    fn create(&self) -> Result<Arc<dyn OcrEngine>, AppError> {
        self()
    }
}

#[derive(Debug, Clone)]
pub struct OcrPoolOptions {
    pub worker_count: usize,
    pub task_timeout: Duration,
    pub cache_capacity: usize,
    /// Defaults to the transcription cache version (`subtitle-ocr-sensevoice-v13`).
    pub cache_version: String,
}

impl Default for OcrPoolOptions {
    fn default() -> Self {
        Self {
            worker_count: default_worker_count(),
            task_timeout: Duration::from_secs(60),
            cache_capacity: 200,
            cache_version: TRANSCRIPTION_CACHE_VERSION.to_string(),
        }
    }
}

/// Uses the OS-visible CPU count, matching the TS pool's core-based sizing.
pub fn default_worker_count() -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .max(1)
        .min(4)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OcrPoolMetrics {
    pub worker_count: usize,
    pub live_workers: usize,
    pub busy_workers: usize,
    pub cache_entries: usize,
    pub restarts: usize,
    pub created_engines: usize,
}

struct WorkerSlot {
    worker: Option<Arc<SubtitleOcrWorker>>,
    busy: bool,
}

struct FrameCache {
    capacity: usize,
    entries: HashMap<String, Vec<SubtitleOcrBlock>>,
    order: VecDeque<String>,
}

impl FrameCache {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn key(frame: &Path, width: u32, height: u32, version: &str) -> Option<String> {
        let bytes = std::fs::read(frame).ok()?;
        let digest = Sha256::digest(&bytes);
        Some(format!("{version}\0{width}x{height}\0{digest:x}"))
    }

    fn get(&mut self, key: &str) -> Option<Vec<SubtitleOcrBlock>> {
        let value = self.entries.get(key).cloned()?;
        if let Some(index) = self.order.iter().position(|candidate| candidate == key) {
            self.order.remove(index);
        }
        self.order.push_back(key.to_string());
        Some(value)
    }

    fn insert(&mut self, key: String, blocks: Vec<SubtitleOcrBlock>) {
        if self.capacity == 0 {
            return;
        }
        if self.entries.contains_key(&key) {
            self.entries.insert(key, blocks);
            return;
        }
        self.entries.insert(key.clone(), blocks);
        self.order.push_back(key);
        while self.order.len() > self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
    }

    fn len(&self) -> usize {
        self.entries.len()
    }
}

struct PoolState {
    started: bool,
    start_attempted: bool,
    disposed: bool,
    slots: Vec<WorkerSlot>,
    idle: Vec<usize>,
    cache: FrameCache,
    source: OcrSource,
    restarts: usize,
    created_engines: usize,
}

struct PoolInner {
    factory: Arc<dyn OcrEngineFactory>,
    options: OcrPoolOptions,
    state: Mutex<PoolState>,
    notify: Notify,
}

/// A CPU-sized pool of worker-local OCR engines.
#[derive(Clone)]
pub struct SubtitleOcrPool {
    inner: Arc<PoolInner>,
}

struct Lease {
    slot_id: usize,
    worker: Arc<SubtitleOcrWorker>,
}

impl SubtitleOcrPool {
    pub fn new(factory: Arc<dyn OcrEngineFactory>) -> Self {
        Self::with_options(factory, OcrPoolOptions::default())
    }

    pub fn with_options(factory: Arc<dyn OcrEngineFactory>, mut options: OcrPoolOptions) -> Self {
        options.worker_count = options.worker_count.max(1);
        if options.task_timeout.is_zero() {
            options.task_timeout = Duration::from_millis(1);
        }
        Self {
            inner: Arc::new(PoolInner {
                factory,
                options,
                state: Mutex::new(PoolState {
                    started: false,
                    start_attempted: false,
                    disposed: false,
                    slots: Vec::new(),
                    idle: Vec::new(),
                    cache: FrameCache::new(0),
                    source: OcrSource::Guten,
                    restarts: 0,
                    created_engines: 0,
                }),
                notify: Notify::new(),
            }),
        }
    }

    /// Starts all workers.  A partial failure releases every created engine and
    /// returns `false`, which the transcription layer maps to speech-only mode.
    pub fn start(&self) -> bool {
        let mut state = self.lock();
        if state.disposed || state.started {
            return state.started && !state.disposed;
        }
        if state.start_attempted {
            return false;
        }
        state.start_attempted = true;
        let mut slots = Vec::with_capacity(self.inner.options.worker_count);
        for _ in 0..self.inner.options.worker_count {
            match self.inner.factory.create() {
                Ok(engine) => {
                    state.created_engines += 1;
                    if slots.is_empty() {
                        state.source = engine.source();
                    }
                    slots.push(WorkerSlot {
                        worker: Some(Arc::new(SubtitleOcrWorker::new(engine))),
                        busy: false,
                    });
                }
                Err(_) => {
                    for slot in slots {
                        if let Some(worker) = slot.worker {
                            worker.engine().release();
                        }
                    }
                    state.slots.clear();
                    state.idle.clear();
                    return false;
                }
            }
        }
        state.idle = (0..slots.len()).rev().collect();
        state.slots = slots;
        state.cache = FrameCache::new(self.inner.options.cache_capacity);
        state.started = true;
        true
    }

    /// Soft model unload used by `OcrEngine::release`; the pool can start again.
    pub fn unload(&self) {
        let workers = {
            let mut state = self.lock();
            state.started = false;
            state.start_attempted = false;
            let workers = state
                .slots
                .drain(..)
                .filter_map(|slot| slot.worker)
                .collect::<Vec<_>>();
            state.idle.clear();
            workers
        };
        for worker in workers {
            worker.engine().release();
        }
        self.inner.notify.notify_waiters();
    }

    /// Terminal disposal.  Waiting and future calls fail with
    /// `TRANSCRIPTION_OCR_LOAD_FAILED`.
    pub fn dispose(&self) {
        {
            let mut state = self.lock();
            if state.disposed {
                return;
            }
            state.disposed = true;
        }
        self.unload();
    }

    pub fn is_disposed(&self) -> bool {
        self.lock().disposed
    }

    pub fn metrics(&self) -> OcrPoolMetrics {
        let state = self.lock();
        OcrPoolMetrics {
            worker_count: state.slots.len(),
            live_workers: state
                .slots
                .iter()
                .filter(|slot| slot.worker.is_some())
                .count(),
            busy_workers: state.slots.iter().filter(|slot| slot.busy).count(),
            cache_entries: state.cache.len(),
            restarts: state.restarts,
            created_engines: state.created_engines,
        }
    }

    pub async fn recognize(
        &self,
        frame: &Path,
        frame_width: u32,
        frame_height: u32,
    ) -> Result<Vec<SubtitleOcrBlock>, AppError> {
        self.recognize_blocks(frame, frame_width, frame_height)
            .await
    }

    /// Worker-equivalent entry point that also applies subtitle-band selection.
    pub async fn recognize_line(
        &self,
        frame: &Path,
        frame_width: u32,
        frame_height: u32,
    ) -> Result<SubtitleOcrLine, AppError> {
        let blocks = self
            .recognize_blocks(frame, frame_width, frame_height)
            .await?;
        Ok(select_subtitle_ocr_reading(
            &blocks,
            frame_width,
            frame_height,
        ))
    }

    async fn recognize_blocks(
        &self,
        frame: &Path,
        frame_width: u32,
        frame_height: u32,
    ) -> Result<Vec<SubtitleOcrBlock>, AppError> {
        if self.is_disposed() {
            return Err(ocr_load_failed());
        }
        let cache_key = FrameCache::key(
            frame,
            frame_width,
            frame_height,
            &self.inner.options.cache_version,
        );
        if let Some(key) = &cache_key {
            let cached = self.lock().cache.get(key);
            if let Some(blocks) = cached {
                return Ok(blocks);
            }
        }

        let lease = self.acquire().await?;
        let result = tokio::time::timeout(
            self.inner.options.task_timeout,
            lease.worker.recognize(frame, frame_width, frame_height),
        )
        .await;
        match result {
            Ok(Ok(blocks)) => {
                if let Some(key) = cache_key {
                    self.lock().cache.insert(key, blocks.clone());
                }
                self.finish(lease, false);
                Ok(blocks)
            }
            Ok(Err(error)) => {
                self.finish(lease, true);
                Err(error)
            }
            Err(_) => {
                self.finish(lease, true);
                Err(AppError::new(
                    "TRANSCRIPTION_OCR_TIMEOUT",
                    "字幕识别超时，已重启 OCR worker。",
                ))
            }
        }
    }

    async fn acquire(&self) -> Result<Lease, AppError> {
        if !self.start() {
            return Err(ocr_load_failed());
        }
        loop {
            let notified = self.inner.notify.notified();
            let acquired = {
                let mut state = self.lock();
                if state.disposed || !state.started {
                    return Err(ocr_load_failed());
                }
                if let Some(slot_id) = state.idle.pop() {
                    let slot = &mut state.slots[slot_id];
                    slot.busy = true;
                    slot.worker.clone().map(|worker| Lease { slot_id, worker })
                } else if state.slots.iter().any(|slot| slot.worker.is_some()) {
                    None
                } else {
                    return Err(ocr_load_failed());
                }
            };
            if let Some(lease) = acquired {
                return Ok(lease);
            }
            notified.await;
        }
    }

    fn finish(&self, lease: Lease, restart: bool) {
        let (notify_all, old_worker) = {
            let mut state = self.lock();
            if lease.slot_id >= state.slots.len() {
                return;
            }
            let mut old_worker = None;
            if restart {
                state.restarts += 1;
                old_worker = state.slots[lease.slot_id].worker.take();
                if !state.disposed {
                    match self.inner.factory.create() {
                        Ok(engine) => {
                            state.created_engines += 1;
                            state.source = engine.source();
                            state.slots[lease.slot_id].worker =
                                Some(Arc::new(SubtitleOcrWorker::new(engine)));
                        }
                        Err(_) => state.slots[lease.slot_id].worker = None,
                    }
                }
            }
            state.slots[lease.slot_id].busy = false;
            if !state.disposed && state.slots[lease.slot_id].worker.is_some() {
                state.idle.push(lease.slot_id);
            }
            let notify_all = !state.disposed
                && !state
                    .slots
                    .iter()
                    .any(|candidate| candidate.worker.is_some());
            (notify_all, old_worker)
        };
        if let Some(worker) = old_worker {
            worker.engine().release();
        }
        if notify_all {
            self.inner.notify.notify_waiters();
        } else {
            self.inner.notify.notify_one();
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, PoolState> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl OcrEngine for SubtitleOcrPool {
    fn recognize<'a>(
        &'a self,
        frame: &'a Path,
        frame_width: u32,
        frame_height: u32,
    ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
        Box::pin(self.recognize(frame, frame_width, frame_height))
    }

    fn source(&self) -> OcrSource {
        self.lock().source
    }

    fn release(&self) {
        self.unload();
    }
}

fn ocr_load_failed() -> AppError {
    AppError::new(
        "TRANSCRIPTION_OCR_LOAD_FAILED",
        "无法加载本机字幕识别模型。",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcription::BoundingBox;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeEngine {
        calls: Arc<AtomicUsize>,
        releases: Arc<AtomicUsize>,
        delay: Duration,
        fail: bool,
    }

    impl FakeEngine {
        fn new(
            calls: Arc<AtomicUsize>,
            releases: Arc<AtomicUsize>,
            delay: Duration,
            fail: bool,
        ) -> Self {
            Self {
                calls,
                releases,
                delay,
                fail,
            }
        }
    }

    impl OcrEngine for FakeEngine {
        fn recognize<'a>(
            &'a self,
            _frame: &'a Path,
            _frame_width: u32,
            _frame_height: u32,
        ) -> BoxFuture<'a, Result<Vec<SubtitleOcrBlock>, AppError>> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                if !self.delay.is_zero() {
                    tokio::time::sleep(self.delay).await;
                }
                if self.fail {
                    return Err(AppError::new(
                        "TRANSCRIPTION_OCR_LOAD_FAILED",
                        "fake failure",
                    ));
                }
                Ok(vec![SubtitleOcrBlock {
                    text: "缓存字幕".into(),
                    confidence: 0.96,
                    bbox: BoundingBox {
                        x0: 10.0,
                        y0: 460.0,
                        x1: 110.0,
                        y1: 500.0,
                    },
                }])
            })
        }

        fn release(&self) {
            self.releases.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn frame_with(contents: &[u8]) -> (tempfile::TempDir, std::path::PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("frame.jpg");
        std::fs::write(&path, contents).unwrap();
        (temp, path)
    }

    fn options(worker_count: usize) -> OcrPoolOptions {
        OcrPoolOptions {
            worker_count,
            task_timeout: Duration::from_secs(2),
            cache_capacity: 8,
            cache_version: TRANSCRIPTION_CACHE_VERSION.to_string(),
        }
    }

    #[tokio::test]
    async fn lifecycle_starts_cpu_sized_slots_and_dispose_is_terminal() {
        let calls = Arc::new(AtomicUsize::new(0));
        let releases = Arc::new(AtomicUsize::new(0));
        let factory = Arc::new({
            let calls = calls.clone();
            let releases = releases.clone();
            move || {
                Ok(Arc::new(FakeEngine::new(
                    calls.clone(),
                    releases.clone(),
                    Duration::ZERO,
                    false,
                )) as Arc<dyn OcrEngine>)
            }
        });
        let pool = SubtitleOcrPool::with_options(factory, options(2));
        assert!(pool.start());
        assert_eq!(pool.metrics().live_workers, 2);
        assert_eq!(pool.metrics().created_engines, 2);
        pool.dispose();
        assert_eq!(pool.metrics().live_workers, 0);
        assert_eq!(releases.load(Ordering::SeqCst), 2);
        let error = pool
            .recognize(Path::new("missing.jpg"), 640, 540)
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_LOAD_FAILED");
    }

    #[tokio::test]
    async fn identical_frame_content_is_deduplicated_across_paths() {
        let calls = Arc::new(AtomicUsize::new(0));
        let releases = Arc::new(AtomicUsize::new(0));
        let factory = Arc::new({
            let calls = calls.clone();
            let releases = releases.clone();
            move || {
                Ok(Arc::new(FakeEngine::new(
                    calls.clone(),
                    releases.clone(),
                    Duration::ZERO,
                    false,
                )) as Arc<dyn OcrEngine>)
            }
        });
        let pool = SubtitleOcrPool::with_options(factory, options(1));
        let (_first_temp, first) = frame_with(b"same-frame");
        let (_second_temp, second) = frame_with(b"same-frame");
        pool.recognize(&first, 640, 540).await.unwrap();
        pool.recognize(&second, 640, 540).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(pool.metrics().cache_entries, 1);
    }

    #[tokio::test]
    async fn cache_version_is_part_of_the_frame_key() {
        let calls = Arc::new(AtomicUsize::new(0));
        let releases = Arc::new(AtomicUsize::new(0));
        let factory = Arc::new({
            let calls = calls.clone();
            let releases = releases.clone();
            move || {
                Ok(Arc::new(FakeEngine::new(
                    calls.clone(),
                    releases.clone(),
                    Duration::ZERO,
                    false,
                )) as Arc<dyn OcrEngine>)
            }
        });
        let mut old_options = options(1);
        old_options.cache_version = "subtitle-ocr-sensevoice-v13".into();
        let mut new_options = options(1);
        new_options.cache_version = "subtitle-ocr-sensevoice-v14".into();
        let old_pool = SubtitleOcrPool::with_options(factory.clone(), old_options);
        let new_pool = SubtitleOcrPool::with_options(factory, new_options);
        let (_temp, frame) = frame_with(b"versioned-frame");
        old_pool.recognize(&frame, 640, 540).await.unwrap();
        new_pool.recognize(&frame, 640, 540).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn factory_failure_degrades_to_ocr_load_failed() {
        let factory = Arc::new(|| Err::<Arc<dyn OcrEngine>, AppError>(ocr_load_failed()));
        let pool = SubtitleOcrPool::with_options(factory, options(2));
        assert!(!pool.start());
        let error = pool
            .recognize(Path::new("frame.jpg"), 640, 540)
            .await
            .unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_LOAD_FAILED");
        assert_eq!(pool.metrics().created_engines, 0);
    }

    #[tokio::test]
    async fn timeout_restarts_the_worker_and_next_request_succeeds() {
        let calls = Arc::new(AtomicUsize::new(0));
        let releases = Arc::new(AtomicUsize::new(0));
        let created = Arc::new(AtomicUsize::new(0));
        let factory = Arc::new({
            let calls = calls.clone();
            let releases = releases.clone();
            let created = created.clone();
            move || {
                let index = created.fetch_add(1, Ordering::SeqCst);
                Ok(Arc::new(FakeEngine::new(
                    calls.clone(),
                    releases.clone(),
                    if index == 0 {
                        Duration::from_secs(5)
                    } else {
                        Duration::ZERO
                    },
                    false,
                )) as Arc<dyn OcrEngine>)
            }
        });
        let mut pool_options = options(1);
        pool_options.task_timeout = Duration::from_millis(20);
        let pool = SubtitleOcrPool::with_options(factory, pool_options);
        let (_temp, frame) = frame_with(b"timeout-frame");
        let error = pool.recognize(&frame, 640, 540).await.unwrap_err();
        assert_eq!(error.code, "TRANSCRIPTION_OCR_TIMEOUT");
        assert_eq!(pool.metrics().restarts, 1);
        pool.recognize(&frame, 640, 540).await.unwrap();
        assert_eq!(pool.metrics().created_engines, 2);
    }

    #[tokio::test]
    async fn engine_error_also_restarts_the_slot() {
        let calls = Arc::new(AtomicUsize::new(0));
        let releases = Arc::new(AtomicUsize::new(0));
        let created = Arc::new(AtomicUsize::new(0));
        let factory = Arc::new({
            let calls = calls.clone();
            let releases = releases.clone();
            let created = created.clone();
            move || {
                let index = created.fetch_add(1, Ordering::SeqCst);
                Ok(Arc::new(FakeEngine::new(
                    calls.clone(),
                    releases.clone(),
                    Duration::ZERO,
                    index == 0,
                )) as Arc<dyn OcrEngine>)
            }
        });
        let pool = SubtitleOcrPool::with_options(factory, options(1));
        let (_temp, frame) = frame_with(b"error-frame");
        assert!(pool.recognize(&frame, 640, 540).await.is_err());
        assert_eq!(pool.metrics().restarts, 1);
        pool.recognize(&frame, 640, 540).await.unwrap();
        assert_eq!(pool.metrics().created_engines, 2);
    }

    #[test]
    fn default_worker_count_is_at_least_one() {
        assert!(default_worker_count() >= 1);
    }
}
