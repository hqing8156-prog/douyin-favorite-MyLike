//! `mylike-douyin`: port of `src/main/douyin/*.ts`, `authentication.ts` and `recovery.ts`.
//!
//! Pure logic modules (parse / response policy / mix links / page scripts /
//! recovery) have no window dependency. The engine talks to the page through
//! the [`engine::PageHost`] trait; `engine::testing::FakeHost` drives unit tests
//! without WebView2, and the optional `webview` feature provides a Tauri
//! WebView2 adapter.

use std::future::Future;
use std::pin::Pin;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub mod authentication;
pub mod engine;
pub mod json;
pub mod lane;
pub mod mix_link;
pub mod page_media;
pub mod page_request;
pub mod page_state;
pub mod parse;
pub mod read_recovery;
pub mod recovery;
pub mod response_policy;
pub mod response_summary;
pub mod testing;

#[cfg(feature = "webview")]
pub mod webview;

pub use engine::{
    DouyinEngine, Engine, EngineConfig, EngineSnapshot, EngineStatus, HostFactory, HostKind,
    PageEvent, PageHost, RequestOptions,
};
pub use page_request::{Operation, PageRequest};
pub use page_state::{AccessEvent, AccessTarget, InteractionKind, PageState};
pub use recovery::{RecoveryGate, RecoveryState};
