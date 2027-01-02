//! `main/accounts.ts`: account rename / logout / remove orchestration.
//!
//! The `exclusive` gate and `quiesce` (stopping other tasks) belong to S5's
//! `Application`; S4 keeps the ordered business steps and takes them as
//! injected hooks so the sequence stays testable.

use crate::traits::{EventSink, Store};
use crate::BoxFuture;
use mylike_core::AppError;
use serde_json::{json, Value};
use std::sync::Arc;

/// Engine capabilities the account service needs.
pub trait AccountEngine: Send + Sync {
    fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
    fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>>;
}

impl AccountEngine for mylike_douyin::DouyinEngine {
    fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        Box::pin(async move { mylike_douyin::DouyinEngine::logout(self, account_id).await })
    }
    fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
        Box::pin(async move { mylike_douyin::DouyinEngine::purge_account(self, account_id).await })
    }
}

pub type ActiveFn =
    Arc<dyn Fn(String) -> BoxFuture<'static, Result<Value, AppError>> + Send + Sync>;
pub type QuiesceFn = Arc<dyn Fn() -> BoxFuture<'static, Result<(), AppError>> + Send + Sync>;

pub struct AccountService {
    store: Arc<dyn Store>,
    engine: Arc<dyn AccountEngine>,
    sink: Arc<dyn EventSink>,
    active: ActiveFn,
    quiesce: QuiesceFn,
}

impl AccountService {
    pub fn new(
        store: Arc<dyn Store>,
        engine: Arc<dyn AccountEngine>,
        sink: Arc<dyn EventSink>,
        active: ActiveFn,
        quiesce: QuiesceFn,
    ) -> Self {
        Self {
            store,
            engine,
            sink,
            active,
            quiesce,
        }
    }

    pub async fn rename(&self, account_id: &str, name: &str) -> Result<Value, AppError> {
        (self.active)(account_id.to_string()).await?;
        let account = self.store.call(
            "renameAccount",
            json!({ "accountId": account_id, "name": name }),
        )?;
        self.sink.changed(false);
        Ok(account)
    }

    pub async fn logout(&self, account_id: &str) -> Result<(), AppError> {
        (self.active)(account_id.to_string()).await?;
        (self.quiesce)().await?;
        (self.active)(account_id.to_string()).await?;
        self.engine.logout(account_id).await?;
        self.store
            .call("clearAccountAuth", json!({ "accountId": account_id }))?;
        self.sink.changed(false);
        Ok(())
    }

    pub async fn remove(&self, account_id: &str) -> Result<(), AppError> {
        (self.active)(account_id.to_string()).await?;
        (self.quiesce)().await?;
        (self.active)(account_id.to_string()).await?;
        self.engine.purge_account(account_id).await?;
        self.store
            .call("removeAccount", json!({ "accountId": account_id }))?;
        self.sink.changed(false);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::{FakeStore, RecordingSink};
    use std::sync::Mutex;

    #[derive(Default)]
    struct FakeEngine {
        logged_out: Mutex<Vec<String>>,
        purged: Mutex<Vec<String>>,
        fail: bool,
    }

    impl AccountEngine for FakeEngine {
        fn logout<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
            self.logged_out.lock().unwrap().push(account_id.to_string());
            let fail = self.fail;
            Box::pin(async move {
                if fail {
                    Err(AppError::new("LOGOUT_FAILED", "会话清理未能完成"))
                } else {
                    Ok(())
                }
            })
        }
        fn purge_account<'a>(&'a self, account_id: &'a str) -> BoxFuture<'a, Result<(), AppError>> {
            self.purged.lock().unwrap().push(account_id.to_string());
            Box::pin(async { Ok(()) })
        }
    }

    fn service(
        engine: Arc<FakeEngine>,
    ) -> (
        AccountService,
        Arc<FakeStore>,
        Arc<RecordingSink>,
        Arc<Mutex<Vec<String>>>,
    ) {
        let store = Arc::new(FakeStore::new());
        store.on_value("renameAccount", json!({ "id": "a", "name": "新名字" }));
        store.on_value("clearAccountAuth", Value::Null);
        store.on_value("removeAccount", Value::Null);
        let sink = Arc::new(RecordingSink::new());
        let calls = Arc::new(Mutex::new(Vec::new()));
        let active: ActiveFn = {
            let calls = calls.clone();
            Arc::new(move |account_id: String| {
                let calls = calls.clone();
                Box::pin(async move {
                    calls.lock().unwrap().push(format!("active:{account_id}"));
                    Ok(json!({ "id": account_id }))
                })
            })
        };
        let quiesce: QuiesceFn = {
            let calls = calls.clone();
            Arc::new(move || {
                let calls = calls.clone();
                Box::pin(async move {
                    calls.lock().unwrap().push("quiesce".into());
                    Ok(())
                })
            })
        };
        let service = AccountService::new(store.clone(), engine, sink.clone(), active, quiesce);
        (service, store, sink, calls)
    }

    #[tokio::test]
    async fn rename_returns_the_updated_account() {
        let engine = Arc::new(FakeEngine::default());
        let (service, store, sink, calls) = service(engine);
        let account = service.rename("a", "新名字").await.unwrap();
        assert_eq!(account["name"], "新名字");
        assert_eq!(calls.lock().unwrap().as_slice(), ["active:a"]);
        assert_eq!(store.calls_of("renameAccount").len(), 1);
        assert_eq!(sink.changed_count(), 1);
    }

    #[tokio::test]
    async fn logout_clears_engine_and_local_auth_in_order() {
        let engine = Arc::new(FakeEngine::default());
        let (service, store, sink, calls) = service(engine.clone());
        service.logout("a").await.unwrap();
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            ["active:a", "quiesce", "active:a"]
        );
        assert_eq!(engine.logged_out.lock().unwrap().as_slice(), ["a"]);
        assert_eq!(store.calls_of("clearAccountAuth").len(), 1);
        assert_eq!(sink.changed_count(), 1);
    }

    #[tokio::test]
    async fn logout_failure_keeps_local_auth() {
        let engine = Arc::new(FakeEngine {
            fail: true,
            ..Default::default()
        });
        let (service, store, _sink, _calls) = service(engine);
        let error = service.logout("a").await.unwrap_err();
        assert_eq!(error.code, "LOGOUT_FAILED");
        assert!(store.calls_of("clearAccountAuth").is_empty());
    }

    #[tokio::test]
    async fn remove_purges_the_profile_then_the_rows() {
        let engine = Arc::new(FakeEngine::default());
        let (service, store, _sink, calls) = service(engine.clone());
        service.remove("a").await.unwrap();
        assert_eq!(
            calls.lock().unwrap().as_slice(),
            ["active:a", "quiesce", "active:a"]
        );
        assert_eq!(engine.purged.lock().unwrap().as_slice(), ["a"]);
        assert_eq!(store.calls_of("removeAccount").len(), 1);
    }
}
