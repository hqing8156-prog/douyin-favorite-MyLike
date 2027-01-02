//! `mylike-services`: port of the Electron main-process service layer
//! (`src/main/*.ts`, plus the pure business logic of `application.ts` and the
//! `downloadVideo` / `downloadWork` commands in `index.ts`).
//!
//! Boundaries (see `docs/rust-migration/module-boundaries.md` §3.4/§4.4):
//!
//! * every external capability is a narrow trait ([`traits`]) — no Tauri types,
//!   no `AppHandle`, no `window.mylike` bridge;
//! * storage is reached through [`traits::Store`] (implemented for
//!   `Arc<Mutex<mylike_storage::Storage>>` and for test doubles);
//! * the platform is reached through [`traits::CloudClient`], adapted from
//!   `mylike_douyin::Engine` / `DouyinEngine` or from a hand-written fake;
//! * long tasks use [`task::TaskRegistry`] (`start` returns immediately, work
//!   runs in a `tokio` task, `snapshot()` reads the state);
//! * every platform write goes through [`verify::write_and_verify`]
//!   (8 × 600 ms read-back; `status_code=0` alone is never success).

use std::future::Future;
use std::pin::Pin;

/// Same boxed-future alias as `mylike-douyin`, so engine adapters compose.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub mod accounts;
pub mod ai_classifier;
#[cfg(feature = "http")]
pub mod ai_http;
pub mod article_export;
pub mod collection;
pub mod cover_cache;
pub mod download;
pub mod favorite_actions;
pub mod favorites;
pub mod folio_resources;
pub mod health;
pub mod http;
pub mod local_covers;
pub mod local_media;
pub mod log_file;
pub mod maintenance;
pub mod media_cache;
#[cfg(feature = "native-ocr")]
pub mod native_ocr;
pub mod node_ocr;
pub mod sense_voice_model;
pub mod subtitle_ocr_models;
pub mod subtitle_ocr_pool;
pub mod subtitle_ocr_worker;
pub mod task;
pub mod traits;
pub mod transcription;
pub mod transcription_engine;
pub mod transcription_reconcile;
pub mod unlike;
pub mod update;
pub mod verify;
pub mod video_transcription;
pub mod zip;

pub use task::{CancelToken, TaskHandle, TaskRegistry, TaskStatus};
pub use traits::{
    Check, Clock, CloudClient, CookieProvider, EventSink, HttpClient, HttpRequest, HttpResponse,
    Identity, Lane, OsServices, Runner, Store, SystemClock,
};
pub use verify::{write_and_verify, VERIFY_ATTEMPTS, VERIFY_INTERVAL_MS};
