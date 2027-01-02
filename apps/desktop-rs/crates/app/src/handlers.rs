//! Handlers for the account / connection commands (`application.ts` A-group)
//! plus `collectionAction`, which re-enters the dispatcher like the TS source.

use crate::state::AppState;
use mylike_core::AppError;
use mylike_douyin::page_state::{AccessTarget, InteractionKind};
use mylike_douyin::{Operation, RequestOptions};
use mylike_services::traits::EventSink;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Arc;

const HEALTH_ATTENTION_CODES: [&str; 5] = [
    "AUTH_REQUIRED",
    "LOGIN_PENDING",
    "IDENTITY_MISMATCH",
    "DUPLICATE_ACCOUNT",
    "VERIFICATION_REQUIRED",
];

impl AppState {
    pub(crate) fn health_snapshot(&self, account_id: &str) -> Value {
        self.health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .snapshot(account_id)
    }

    // ----------------------------------------------------------------- health

    /// `checkHealth` — a read-only round over `self` + the four read endpoints,
    /// coalesced per account (`healthRuns`).
    pub(crate) async fn handle_check_health(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let before = self.with_state(|state| {
            state
                .health_generation
                .get(&account_id)
                .copied()
                .unwrap_or(0)
        });
        let lock = self.health_lock(&account_id);
        let _guard = lock.lock().await;
        let after = self.with_state(|state| {
            state
                .health_generation
                .get(&account_id)
                .copied()
                .unwrap_or(0)
        });
        if after != before {
            // Another caller already ran this round while we waited.
            return Ok(self.health_snapshot(&account_id));
        }

        let mut completed = false;
        let outcome: Result<(), AppError> = async {
            self.active(&account_id).await?;
            self.engine.allow_attention();
            self.health
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .begin(&account_id);
            self.changed();

            let app = self.clone();
            let account = account_id.clone();
            self.run(&account_id, false, move |check| {
                Box::pin(async move { app.health_round(&account, check).await })
            })
            .await?;
            completed = true;
            Ok(())
        }
        .await;

        match outcome {
            Ok(()) => {}
            Err(error) => {
                if matches!(
                    error.code,
                    "CANCELLED" | "ACCOUNT_CHANGED" | "CLOSING" | "BUSY"
                ) {
                    self.health
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .finish(&account_id, completed);
                    self.changed();
                    return Err(error);
                }
                self.health
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .observe(
                        &account_id,
                        "self",
                        Some(error.code),
                        error.retry_at,
                        true,
                        error.rule,
                    );
                completed = true;
                self.sink.record(
                    &account_id,
                    json!({
                        "kind": "task",
                        "operation": "self",
                        "code": error.code,
                        "message": "状态核验未完成，请查看诊断详情。",
                    }),
                );
            }
        }
        self.health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .finish(&account_id, completed);
        self.changed();
        self.with_state(|state| {
            *state
                .health_generation
                .entry(account_id.clone())
                .or_insert(0) += 1;
        });
        Ok(self.health_snapshot(&account_id))
    }

    /// One read-only health round (`checkHealth`'s `this.run` body).
    async fn health_round(
        self: &Arc<Self>,
        account_id: &str,
        check: crate::Check,
    ) -> Result<(), AppError> {
        let identity_waiting = self
            .engine
            .recovery(account_id)
            .iter()
            .any(|state| state.operation == "self");
        let identity = match self.verify_access(account_id, None, &check, true).await {
            Ok(identity) => identity,
            Err(error) => {
                self.health
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .observe(
                        account_id,
                        "self",
                        Some(error.code),
                        error.retry_at,
                        !identity_waiting,
                        error.rule,
                    );
                if HEALTH_ATTENTION_CODES.contains(&error.code) {
                    self.with_state(|state| {
                        state.health_after_auth.insert(account_id.to_string());
                    });
                    self.engine.require_attention(
                        account_id,
                        if error.code == "VERIFICATION_REQUIRED" {
                            InteractionKind::Verification
                        } else {
                            InteractionKind::Login
                        },
                        AccessTarget::self_target(),
                    );
                }
                if matches!(error.code, "CANCELLED" | "ACCOUNT_CHANGED" | "CLOSING") {
                    return Err(error);
                }
                return Ok(());
            }
        };
        let remote_id = identity["remoteId"].as_str().unwrap_or("").to_string();
        let likes = self
            .store
            .call("collection", json!({ "accountId": account_id }))?;
        let favorites = self
            .store
            .call("favoritesTask", json!({ "accountId": account_id }))?;

        let mut targets: Vec<AccessTarget> = vec![
            AccessTarget::new(
                Operation::Likes,
                params(&[
                    ("sec_user_id", &remote_id),
                    ("max_cursor", "0"),
                    ("count", "18"),
                ]),
            ),
            AccessTarget::new(
                Operation::Favorites,
                params(&[("cursor", "0"), ("count", "20")]),
            ),
            AccessTarget::new(
                Operation::Folders,
                params(&[
                    ("sec_user_id", &remote_id),
                    ("cursor", "0"),
                    ("count", "20"),
                ]),
            ),
        ];
        if let Some(cursor) = likes.get("cursor").and_then(Value::as_str) {
            if likes.get("errorCode").is_some_and(|code| !code.is_null()) && cursor != "0" {
                targets.push(AccessTarget::new(
                    Operation::Likes,
                    params(&[
                        ("sec_user_id", &remote_id),
                        ("max_cursor", cursor),
                        ("count", "18"),
                    ]),
                ));
            }
        }
        if favorites.get("stage").and_then(Value::as_str) == Some("folder") {
            if let Some(folder_id) = favorites.get("folderId").and_then(Value::as_str) {
                let cursor = favorites
                    .get("cursor")
                    .and_then(Value::as_str)
                    .unwrap_or("0");
                targets.push(AccessTarget::new(
                    Operation::FolderItems,
                    params(&[
                        ("collects_id", folder_id),
                        ("cursor", cursor),
                        ("count", "20"),
                    ]),
                ));
            }
        }
        if let Some(issues) = favorites.get("issues").and_then(Value::as_array) {
            for issue in issues.iter().take(5) {
                if let Some(folder_id) = issue.get("folderId").and_then(Value::as_str) {
                    targets.push(AccessTarget::new(
                        Operation::FolderItems,
                        params(&[("collects_id", folder_id), ("cursor", "0"), ("count", "20")]),
                    ));
                }
            }
        }
        if let Some(original) = self.engine.recovery_target(account_id) {
            if matches!(
                original.operation,
                Operation::Likes
                    | Operation::Favorites
                    | Operation::Folders
                    | Operation::FolderItems
            ) {
                targets.push(original);
            }
        }

        let mut seen: Vec<String> = Vec::new();
        let mut failed: Vec<Operation> = Vec::new();
        let mut attention = false;
        let mut index = 0usize;
        while index < targets.len() {
            let target = targets[index].clone();
            index += 1;
            check.call()?;
            let key = serde_json::to_string(&target).unwrap_or_default();
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            let mut attempted = false;
            let outcome = async {
                self.engine.assert_available(account_id, target.operation)?;
                attempted = true;
                let data = self
                    .engine
                    .request(
                        account_id,
                        target.operation,
                        target.parameters.clone(),
                        RequestOptions {
                            recovery: true,
                            login_check: false,
                        },
                    )
                    .await?;
                let page = match target.operation {
                    Operation::Likes => mylike_douyin::parse::parse_liked_page(&data, true)?,
                    Operation::Folders => {
                        mylike_douyin::parse::parse_favorite_folders(&data, true)?
                    }
                    _ => mylike_douyin::parse::parse_favorites_page(&data, true)?,
                };
                if let Some(folders) = page.get("folders").and_then(Value::as_array) {
                    if !folders.is_empty()
                        && !targets
                            .iter()
                            .any(|candidate| candidate.operation == Operation::FolderItems)
                    {
                        if let Some(id) = folders[0].get("id").and_then(Value::as_str) {
                            targets.push(AccessTarget::new(
                                Operation::FolderItems,
                                params(&[("collects_id", id), ("cursor", "0"), ("count", "20")]),
                            ));
                        }
                    }
                }
                let has_more = page
                    .get("hasMore")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let empty = match page.get("folders").and_then(Value::as_array) {
                    Some(folders) => folders.is_empty(),
                    None => page
                        .get("items")
                        .and_then(Value::as_array)
                        .map(|items| items.is_empty())
                        .unwrap_or(true),
                };
                if has_more && empty {
                    return Err(AppError::new(
                        "EMPTY_PAGE",
                        "暂时未能取得可用内容，请稍后核验。",
                    ));
                }
                check.call()?;
                Ok::<(), AppError>(())
            }
            .await;
            match outcome {
                Ok(()) => {
                    if failed.contains(&target.operation) {
                        continue;
                    }
                    self.health
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .observe(
                            account_id,
                            target.operation.as_str(),
                            None,
                            None,
                            false,
                            None,
                        );
                }
                Err(error) => {
                    if matches!(error.code, "CANCELLED" | "ACCOUNT_CHANGED" | "CLOSING") {
                        return Err(error);
                    }
                    let first = !failed.contains(&target.operation);
                    failed.push(target.operation);
                    self.health
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .observe(
                            account_id,
                            target.operation.as_str(),
                            Some(error.code),
                            error.retry_at,
                            first && attempted,
                            error.rule,
                        );
                    if matches!(error.code, "AUTH_REQUIRED" | "VERIFICATION_REQUIRED") {
                        self.with_state(|state| {
                            state.health_after_auth.insert(account_id.to_string());
                        });
                        attention = true;
                        self.engine.require_attention(
                            account_id,
                            if error.code == "AUTH_REQUIRED" {
                                InteractionKind::Login
                            } else {
                                InteractionKind::Verification
                            },
                            target,
                        );
                        break;
                    }
                }
            }
        }
        // A healthy folder must not erase another folder's failure.
        for operation in &failed {
            let entry = self
                .health
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .snapshot(account_id);
            let normal = entry
                .get("entries")
                .and_then(Value::as_array)
                .and_then(|entries| {
                    entries
                        .iter()
                        .find(|item| item["operation"].as_str() == Some(operation.as_str()))
                })
                .and_then(|item| item["status"].as_str())
                == Some("normal");
            if normal {
                self.health
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .observe(
                        account_id,
                        operation.as_str(),
                        Some("INVALID_RESPONSE"),
                        None,
                        false,
                        None,
                    );
            }
        }
        if favorites
            .get("issues")
            .and_then(Value::as_array)
            .map(|issues| issues.len() > 5)
            .unwrap_or(false)
        {
            self.health
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .observe(
                    account_id,
                    "folderItems",
                    Some("MORE_CHECKS"),
                    None,
                    false,
                    None,
                );
        }
        if !attention {
            self.engine.hide(account_id);
            if let Some(authentication) = self.authentication() {
                authentication.stop();
            }
        }
        Ok(())
    }

    // ---------------------------------------------------------------- accounts

    pub(crate) async fn handle_create_account(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let name = input["name"].as_str().unwrap_or("").to_string();
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                if app.lane.pending()
                    || app.collection.running()
                    || app.favorites.running()
                    || app.unlike.running()
                {
                    return Err(AppError::new("BUSY", "请先暂停采集并等待当前请求结束。"));
                }
                let account = app.store.call(
                    "createAccount",
                    json!({ "id": mylike_core::uuid_v4(), "name": name }),
                )?;
                app.bump_epoch();
                app.engine.release();
                app.store.call(
                    "setting",
                    json!({ "key": "activeAccount", "value": account["id"] }),
                )?;
                app.invalidate_active();
                app.changed();
                Ok(account)
            })
        })
        .await
    }

    pub(crate) async fn handle_switch_account(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                if app.lane.pending()
                    || app.collection.running()
                    || app.favorites.running()
                    || app.unlike.running()
                {
                    return Err(AppError::new(
                        "BUSY",
                        "请先暂停采集，等待请求收口后再切换账号。",
                    ));
                }
                let accounts = app.store.call("accounts", Value::Null)?;
                let exists = accounts
                    .as_array()
                    .map(|rows| {
                        rows.iter()
                            .any(|row| row["id"].as_str() == Some(account_id.as_str()))
                    })
                    .unwrap_or(false);
                if !exists {
                    return Err(AppError::new("ACCOUNT_NOT_FOUND", "账号不存在。"));
                }
                if app.busy() {
                    return Err(AppError::new("BUSY", "请先停止当前请求。"));
                }
                app.bump_epoch();
                app.engine.release();
                app.store.call(
                    "setting",
                    json!({ "key": "activeAccount", "value": account_id }),
                )?;
                app.invalidate_active();
                app.changed();
                Ok(Value::Null)
            })
        })
        .await
    }

    pub(crate) async fn handle_rename_account(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let name = input["name"].as_str().unwrap_or("").to_string();
        let accounts = self.accounts()?.clone();
        let account = accounts.rename(&account_id, &name).await?;
        self.invalidate_active();
        Ok(account)
    }

    pub(crate) async fn handle_logout_account(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.account_action_command(input, true).await
    }

    pub(crate) async fn handle_remove_account(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.account_action_command(input, false).await
    }

    async fn account_action_command(
        self: &Arc<Self>,
        input: &Value,
        logout: bool,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear(&account_id);
        self.with_state(|state| {
            state.health_after_auth.remove(&account_id);
        });
        self.clear_access_checks(&account_id);
        let accounts = self.accounts()?.clone();
        self.with_state(|state| state.account_action = true);
        let result = if logout {
            accounts.logout(&account_id).await
        } else {
            accounts.remove(&account_id).await
        };
        self.with_state(|state| state.account_action = false);
        self.invalidate_active();
        result.map(|_| Value::Null)
    }

    // ------------------------------------------------------------- connection

    /// `login` — verify silently first: a session that still works must not
    /// flash a Douyin window. Only when the silent probe says a person is
    /// needed does the interactive window open (and then auto-hide after the
    /// probe succeeds). Returns `{ "status": "valid" }` or
    /// `{ "status": "window" }`.
    pub(crate) async fn handle_login(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let app = self.clone();
        let account = account_id.clone();
        self.run(&account_id, false, move |check| {
            Box::pin(async move {
                let account_id = account;
                let target = app.engine.recovery_target(&account_id);
                if let Some(target) = &target {
                    if target.operation != Operation::SelfProfile
                        && app
                            .engine
                            .recovery(&account_id)
                            .iter()
                            .any(|state| state.operation == target.operation.as_str())
                    {
                        // A temporarily unavailable business API is not a
                        // captcha: only show the page.
                        app.engine.show(&account_id).await?;
                        return Ok(json!({ "status": "window" }));
                    }
                }
                let existing = app
                    .authentication()
                    .and_then(|authentication| authentication.snapshot())
                    .filter(|snapshot| snapshot.account_id == account_id);
                check.call()?;
                app.active(&account_id).await?;
                check.call()?;
                if existing.is_none() {
                    match app.verify_access(&account_id, None, &check, true).await {
                        Ok(_) => {
                            check.call()?;
                            let flagged = app.with_state(|state| {
                                state.health_after_auth.remove(&account_id)
                            });
                            app.changed();
                            app.sink.record(
                                &account_id,
                                json!({
                                    "kind": "auth",
                                    "message": "登录态静默核验成功，无需打开抖音窗口。"
                                }),
                            );
                            if flagged {
                                // The previous health round asked for a
                                // re-check after auth; run it once this run
                                // releases the account lane.
                                let worker = app.clone();
                                let account_for_health = account_id.clone();
                                tokio::spawn(async move {
                                    let _ = worker
                                        .handle_check_health(
                                            &json!({ "accountId": account_for_health }),
                                        )
                                        .await;
                                });
                            }
                            return Ok(json!({ "status": "valid" }));
                        }
                        Err(error)
                            if matches!(
                                error.code,
                                "CANCELLED" | "ACCOUNT_CHANGED" | "CLOSING" | "BUSY"
                            ) =>
                        {
                            return Err(error);
                        }
                        Err(_) => {}
                    }
                }
                let kind = match existing {
                    Some(snapshot) => snapshot.kind,
                    None => {
                        if app.engine.page_state(&account_id).await.captcha {
                            InteractionKind::Verification
                        } else {
                            InteractionKind::Login
                        }
                    }
                };
                check.call()?;
                if let Some(authentication) = app.authentication() {
                    authentication
                        .open(&account_id, kind, target, false)
                        .await?;
                }
                Ok(json!({ "status": "window" }))
            })
        })
        .await
    }

    pub(crate) async fn handle_probe(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let app = self.clone();
        let account = account_id.clone();
        self.run(&account_id, false, move |check| {
            Box::pin(async move {
                let account_id = account;
                let target = app
                    .authentication()
                    .and_then(|authentication| authentication.target(&account_id))
                    .or_else(|| app.engine.recovery_target(&account_id));
                let account = app
                    .verify_access(&account_id, target.as_ref(), &check, false)
                    .await?;
                check.call()?;
                app.engine.hide(&account_id);
                if let Some(authentication) = app.authentication() {
                    authentication.stop();
                }
                app.sink.record(
                    &account_id,
                    json!({ "kind": "auth", "message": "手动身份核验成功，窗口已收起。" }),
                );
                Ok(account)
            })
        })
        .await
    }

    pub(crate) async fn handle_release_engine(self: &Arc<Self>) -> Result<Value, AppError> {
        self.unlike.stop().await;
        self.favorite_actions.idle(true);
        self.bump_epoch();
        self.engine.release();
        self.collection.pause().await;
        self.favorites.pause().await;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_stop_request(self: &Arc<Self>) -> Result<Value, AppError> {
        let account_id = self.engine.snapshot().account_id;
        if let Some(account_id) = account_id {
            self.engine.dismiss_attention(&account_id);
        }
        self.unlike.stop().await;
        self.favorite_actions.idle(true);
        self.bump_epoch();
        self.engine.cancel();
        self.collection.pause().await;
        self.favorites.pause().await;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_clear_cache(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.quiesce().await?;
        let app = self.clone();
        self.exclusive(move || {
            Box::pin(async move {
                app.active(&account_id).await?;
                app.engine.clear_caches(&account_id).await?;
                app.changed();
                Ok(Value::Null)
            })
        })
        .await
    }

    pub(crate) async fn handle_open_author_profile(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        let author_id = input
            .get("authorId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let author_url = input
            .get("authorUrl")
            .and_then(Value::as_str)
            .map(str::to_string);
        self.engine
            .open_author_profile(&account_id, author_id.as_deref(), author_url.as_deref())
            .await?;
        Ok(Value::Null)
    }

    // -------------------------------------------------------- collectionAction

    pub(crate) async fn handle_collection_action(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let source = input["source"].as_str().unwrap_or("likes").to_string();
        let action = input["action"].as_str().unwrap_or("").to_string();
        let folder_id = input
            .get("folderId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let outcome = self
            .collection_action(&account_id, &source, &action, folder_id.as_deref())
            .await;
        match outcome {
            Ok(()) => Ok(Value::Null),
            Err(error) => {
                let operation = if source == "likes" {
                    "likes"
                } else if action == "folders" {
                    if folder_id.is_some() {
                        "folderItems"
                    } else {
                        "folders"
                    }
                } else {
                    "favorites"
                };
                self.health
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .observe(
                        &account_id,
                        operation,
                        Some(error.code),
                        error.retry_at,
                        false,
                        error.rule,
                    );
                self.changed();
                Err(error)
            }
        }
    }

    async fn collection_action(
        self: &Arc<Self>,
        account_id: &str,
        source: &str,
        action: &str,
        folder_id: Option<&str>,
    ) -> Result<(), AppError> {
        self.active(account_id).await?;
        if action == "rescan" {
            if self.any_maintenance_running() {
                return Err(AppError::new(
                    "BUSY",
                    "请先停止元数据补全任务，再重新扫描列表。",
                ));
            }
            if self.collection.running() || self.favorites.running() || self.unlike.running() {
                return Err(AppError::new("BUSY", "请先停止当前任务，再重新扫描列表。"));
            }
            self.store.call(
                "deleteAuthorIdRefreshCheckpoint",
                json!({ "accountId": account_id }),
            )?;
            self.with_state(|state| state.author_id_refresh.progress = None);
            self.changed();
            if source == "favorites" {
                self.dispatch_boxed(
                    "favoritesStart",
                    json!({ "accountId": account_id, "mode": "sync" }),
                )
                .await
                .map_err(command_error)?;
                return Ok(());
            }
            let app = self.clone();
            let account = account_id.to_string();
            self.exclusive(move || {
                Box::pin(async move {
                    app.active(&account).await?;
                    app.assert_available(&account, &[Operation::Likes])?;
                    if app.collection.running() || app.favorites.running() || app.unlike.running() {
                        return Err(AppError::new(
                            "BUSY",
                            "请先停止其他采集或取消点赞 / 收藏任务。",
                        ));
                    }
                    app.collection
                        .start(&account, "full", Some("rescan"))
                        .await
                        .map(|_| ())
                })
            })
            .await?;
            return Ok(());
        }

        if source == "favorites" {
            if action == "stop" {
                let normal = self
                    .store
                    .call("favoritesTask", json!({ "accountId": account_id }))?;
                let top = self.store.call(
                    "favoritesTask",
                    json!({ "accountId": account_id, "mode": "update" }),
                )?;
                for task in [normal, top] {
                    let status = task["status"].as_str().unwrap_or("");
                    if !task.is_null() && status != "completed" && status != "stopped" {
                        self.dispatch_boxed(
                            "favoritesControl",
                            json!({
                                "accountId": account_id,
                                "taskId": task["id"],
                                "mode": task["mode"],
                                "action": "stop",
                            }),
                        )
                        .await
                        .map_err(command_error)?;
                    }
                }
            } else if action == "folders" && folder_id.is_some() {
                self.dispatch_boxed(
                    "favoritesStart",
                    json!({
                        "accountId": account_id,
                        "mode": "sync",
                        "stage": "folder",
                        "folderId": folder_id,
                    }),
                )
                .await
                .map_err(command_error)?;
            } else {
                let mut request = json!({
                    "accountId": account_id,
                    "mode": if action == "top" { "update" } else { "sync" },
                });
                if action == "folders" {
                    request["stage"] = json!("folders");
                }
                self.dispatch_boxed("favoritesStart", request)
                    .await
                    .map_err(command_error)?;
            }
            return Ok(());
        }

        let task = self
            .store
            .call("collection", json!({ "accountId": account_id }))?;
        if action == "stop" {
            let status = task["status"].as_str().unwrap_or("");
            if !task.is_null() && status != "completed" && status != "stopped" {
                self.dispatch_boxed(
                    "collectionControl",
                    json!({ "accountId": account_id, "taskId": task["id"], "action": "stop" }),
                )
                .await
                .map_err(command_error)?;
            }
            return Ok(());
        }
        if action == "top" {
            self.dispatch_boxed(
                "collectionStart",
                json!({ "accountId": account_id, "mode": "incremental" }),
            )
            .await
            .map_err(command_error)?;
            return Ok(());
        }
        let status = task["status"].as_str().unwrap_or("");
        if !task.is_null() && status != "completed" {
            self.assert_available(account_id, &[Operation::Likes])?;
            if task["mode"].as_str() == Some("incremental") {
                let app = self.clone();
                let account = account_id.to_string();
                let task_id = task["id"].as_str().unwrap_or("").to_string();
                self.exclusive(move || {
                    Box::pin(async move {
                        app.active(&account).await?;
                        if app.collection.running()
                            || app.favorites.running()
                            || app.unlike.running()
                        {
                            return Err(AppError::new("BUSY", "请先停止当前任务。"));
                        }
                        app.assert_available(&account, &[Operation::Likes])?;
                        app.store.call(
                            "updateCollection",
                            json!({
                                "accountId": account,
                                "taskId": task_id,
                                "status": task["status"],
                                "reason": task["reason"],
                                "mode": "update",
                            }),
                        )?;
                        app.collection
                            .control(&account, &task_id, "resume")
                            .await
                            .map(|_| ())
                    })
                })
                .await?;
            } else {
                self.dispatch_boxed(
                    "collectionControl",
                    json!({ "accountId": account_id, "taskId": task["id"], "action": "resume" }),
                )
                .await
                .map_err(command_error)?;
            }
        } else {
            let checkpoint = self
                .store
                .call("checkpoint", json!({ "accountId": account_id }))?;
            let has_tail = task
                .get("tailCursor")
                .map(|value| !value.is_null())
                .unwrap_or(false);
            let checkpoint_done = checkpoint
                .get("hasMore")
                .and_then(Value::as_bool)
                .map(|more| !more)
                .unwrap_or(true);
            let mode = if has_tail && checkpoint_done {
                "recheck"
            } else {
                "update"
            };
            self.dispatch_boxed(
                "collectionStart",
                json!({ "accountId": account_id, "mode": mode }),
            )
            .await
            .map_err(command_error)?;
        }
        Ok(())
    }
}

fn params(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
}

fn command_error(error: crate::CommandError) -> AppError {
    match error {
        crate::CommandError::App(error) => error,
        other => AppError::new("INTERNAL_ERROR", other.code()),
    }
}
