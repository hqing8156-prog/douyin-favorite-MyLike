//! `mylike-app`: the application layer of the Rust port — the 133-command
//! dispatcher, the global gates, `snapshot()` and the progress events
//! (`src/main/application.ts` + the `index.ts` request entry).
//!
//! Boundaries (`docs/rust-migration/module-boundaries.md` §3.5/§4.5):
//!
//! * **no Tauri** — every OS / window / engine capability is a trait in
//!   [`ports`] or re-used from `mylike-services`;
//! * [`state::AppState`] owns the `Application` fields (task registry, gates,
//!   `epoch`, `libraryRevision`, active-account cache) and the service graph;
//! * [`validate::validate`] reproduces the zod contract, [`commands`] the
//!   whitelist and the three gate tables;
//! * [`recovery`] and [`cover_precache`] hold the pure `Application` business
//!   logic that can be driven by fakes.

use std::future::Future;
use std::pin::Pin;

/// Same boxed-future alias as `mylike-douyin` / `mylike-services`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub mod commands;
pub mod cover_precache;
pub mod dispatch;
pub mod error;
pub mod handlers;
pub mod handlers_ai;
pub mod handlers_download;
pub mod handlers_favorites;
pub mod handlers_library;
pub mod handlers_maintenance;
pub mod handlers_system;
pub mod handlers_tasks;
pub mod handlers_transcription;
pub mod ports;
pub mod progress;
pub mod recovery;
pub mod snapshot;
pub mod state;
pub mod testing;
pub mod transcription_config;
pub mod validate;

pub use commands::{is_command, COMMANDS};
pub use error::{
    error_envelope, ok_envelope, CommandError, INTERNAL_ERROR, INVALID_COMMAND, INVALID_INPUT,
    NOT_IMPLEMENTED,
};
pub use mylike_services::traits::Check;
pub use ports::{AppLane, CoverCache, EnginePort, SerialAppLane};
pub use snapshot::SNAPSHOT_FIELDS;
pub use state::{AppConfig, AppDeps, AppState, RuntimeInfo};
