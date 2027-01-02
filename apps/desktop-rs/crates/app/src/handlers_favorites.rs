//! Handlers for the favourite folders / drawers / local media / writeback
//! commands (`application.ts` C, D and E groups).

use crate::progress::{
    DrawerImportBatchProgress, DrawerImportFailure, DrawerImportProgress, DRAWER_IMPORT_PROGRESS,
};
use crate::state::{AppState, DrawerImportState, FavoriteSyncState};
use mylike_core::AppError;
use mylike_douyin::mix_link::{parse_mix_link, MixLink};
use mylike_douyin::Operation;
use mylike_services::favorite_actions::{
    DrawerImportProgress as ServiceDrawerProgress, WritebackProgress,
};
use mylike_services::local_media::{scan_local_folder, ScannedLocalFolder, ScannedLocalWork};
use mylike_services::traits::EventSink;
use serde_json::{json, Value};
use std::sync::Arc;

const LOCAL_IMPORT_BATCH_SIZE: usize = 200;
const DRAWER_IMPORT_NOTICE_MS: u64 = 12_000;

fn string_list(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

impl AppState {
    // ------------------------------------------------------------- read faces

    pub(crate) async fn handle_favorite_read(
        self: &Arc<Self>,
        method: &str,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        self.store.call(method, input.clone())
    }

    pub(crate) async fn handle_favorite_drawers(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        self.store
            .call("favoriteDrawers", json!({ "accountId": account_id }))
    }

    pub(crate) async fn handle_favorite_folders_refresh(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.assert_available(&account_id, &[Operation::Folders])?;
        if self.collection.running() || self.favorites.running() || self.unlike.running() {
            return Err(AppError::new(
                "BUSY",
                "请先停止其他采集或取消点赞 / 收藏任务，再核实收藏夹。",
            ));
        }
        let folders = self.favorite_actions.refresh_folders(&account_id).await?;
        Ok(Value::Array(folders))
    }

    pub(crate) async fn handle_favorite_folders_reconcile(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.assert_available(&account_id, &[Operation::Folders])?;
        if self.collection.running() || self.favorites.running() || self.unlike.running() {
            return Err(AppError::new(
                "BUSY",
                "请先停止其他采集或取消点赞 / 收藏任务，再核对收藏夹。",
            ));
        }
        let result = self.favorite_actions.reconcile_folders(&account_id).await?;
        if result["removed"].as_i64().unwrap_or(0) != 0
            || result["unlinked"].as_i64().unwrap_or(0) != 0
        {
            self.bump_library_revision();
        }
        Ok(result)
    }

    pub(crate) async fn handle_favorite_folder_diff(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_id = input["folderId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folder = folders
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(folder_id.as_str()))
            })
            .cloned()
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "收藏夹已变化，请重新核对。"))?;
        if !folder["localOnly"].as_bool().unwrap_or(false) {
            self.assert_available(&account_id, &[Operation::FolderItems])?;
        }
        if self.collection.running() || self.favorites.running() || self.unlike.running() {
            return Err(AppError::new(
                "BUSY",
                "请先暂停采集或取消点赞 / 收藏任务，再核对收藏夹差异。",
            ));
        }
        self.favorite_actions
            .diff_folder(&account_id, &folder_id)
            .await
    }

    async fn quiesce_folder_writes(&self, message: &str) -> Result<(), AppError> {
        self.collection.pause().await;
        self.favorites.pause().await;
        self.favorite_actions.idle(false);
        self.lane.idle().await;
        if self.collection.running() || self.favorites.running() || self.unlike.running() {
            return Err(AppError::new("BUSY", message));
        }
        Ok(())
    }

    pub(crate) async fn handle_favorite_folder_remove_works(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_id = input["folderId"].as_str().unwrap_or("").to_string();
        let work_ids = string_list(input, "workIds");
        self.active(&account_id).await?;
        self.quiesce_folder_writes("请先停止其他采集或取消点赞 / 收藏任务，再移出收藏夹。")
            .await?;
        self.favorite_actions
            .remove_from_folder(&account_id, &folder_id, &work_ids)
            .await
    }

    pub(crate) async fn handle_favorite_folder_move_works(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let from = input["fromFolderId"].as_str().unwrap_or("").to_string();
        let to = input["toFolderId"].as_str().unwrap_or("").to_string();
        let work_ids = string_list(input, "workIds");
        self.active(&account_id).await?;
        self.quiesce_folder_writes("请先停止其他采集或取消点赞 / 收藏任务，再移动收藏夹内容。")
            .await?;
        self.favorite_actions
            .move_to_folder(&account_id, &from, &to, &work_ids)
            .await
    }

    pub(crate) async fn handle_favorite_folder_update_works(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let from = input["fromFolderId"].as_str().unwrap_or("").to_string();
        let add = string_list(input, "addFolderIds");
        let remove = string_list(input, "removeFolderIds");
        let work_ids = string_list(input, "workIds");
        self.active(&account_id).await?;
        self.quiesce_folder_writes("请先停止其他采集或取消点赞 / 收藏任务，再更新收藏夹内容。")
            .await?;
        self.favorite_actions
            .update_folder_memberships(&account_id, &from, &add, &remove, &work_ids)
            .await
    }

    pub(crate) async fn handle_favorite_folder_add_works(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let add = string_list(input, "addFolderIds");
        let work_ids = string_list(input, "workIds");
        self.active(&account_id).await?;
        self.quiesce_folder_writes("请先停止其他采集或取消点赞 / 收藏任务，再添加到收藏夹。")
            .await?;
        self.favorite_actions
            .add_to_folders(&account_id, &add, &work_ids)
            .await
    }

    // ------------------------------------------------------- local folder CRUD

    pub(crate) async fn handle_favorite_folder_create_local(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let account = self.active(&account_id).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        let folder = self.store.call(
            "favoriteLocalFolderCreate",
            json!({
                "accountId": account_id,
                "remoteId": remote_id,
                "id": format!("local-{}", mylike_core::uuid_v4()),
                "title": input["title"],
                "private": input["private"],
                "queueWrite": !remote_id.is_empty()
                    && preferences["syncFavoritesToCloud"].as_bool().unwrap_or(false),
            }),
        )?;
        self.library_changed();
        Ok(folder)
    }

    pub(crate) async fn handle_favorite_folder_edit_local(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_id = input["folderId"].as_str().unwrap_or("").to_string();
        let title = input["title"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.favorites.pause().await;
        let result = self
            .favorite_actions
            .rename_folder(&account_id, &folder_id, &title)
            .await?;
        self.bump_library_revision();
        Ok(result)
    }

    pub(crate) async fn handle_favorite_folder_delete_local(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        let result = self
            .store
            .call("favoriteLocalFolderDelete", input.clone())?;
        self.library_changed();
        Ok(result)
    }

    pub(crate) async fn handle_favorite_folder_rename_cloud(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_id = input["folderId"].as_str().unwrap_or("").to_string();
        let title = input["title"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.assert_available(&account_id, &[Operation::FavoriteFolderCreate])?;
        self.favorites.pause().await;
        match self
            .favorite_actions
            .rename_cloud_folder(&account_id, &folder_id, &title)
            .await
        {
            Ok(result) => {
                self.bump_library_revision();
                Ok(result)
            }
            Err(error) => {
                if error.code == "WRITE_UNCONFIRMED" {
                    self.sink.record(
                        &account_id,
                        json!({
                            "kind": "request",
                            "operation": "favoriteFolderRenameCloud",
                            "message": "云端收藏夹改名未获成功确认。",
                            "responseType": "api-error",
                            "code": error.code,
                        }),
                    );
                }
                Err(error)
            }
        }
    }

    pub(crate) async fn handle_favorite_folder_delete_cloud(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_id = input["folderId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.assert_available(&account_id, &[Operation::FavoriteFolderCreate])?;
        self.favorites.pause().await;
        let result = self
            .favorite_actions
            .delete_cloud_folder(&account_id, &folder_id)
            .await?;
        self.bump_library_revision();
        Ok(result)
    }

    // ----------------------------------------------------------------- drawers

    pub(crate) async fn handle_favorite_drawer_create(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let account = self.active(&account_id).await?;
        let drawer = self.store.call(
            "favoriteDrawerCreate",
            json!({
                "accountId": account_id,
                "remoteId": account["remoteId"].as_str().unwrap_or(""),
                "title": input["title"],
                "folderId": input.get("folderId").cloned().unwrap_or(Value::Null),
            }),
        )?;
        self.library_changed();
        Ok(drawer)
    }

    pub(crate) async fn handle_favorite_drawer_delete(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        let drawer = self.store.call("favoriteDrawerDelete", input.clone())?;
        self.library_changed();
        Ok(drawer)
    }

    pub(crate) async fn handle_favorite_drawer_rename(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let drawer_id = input["drawerId"].as_str().unwrap_or("").to_string();
        let title = input["title"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        let drawers = self
            .store
            .call("favoriteDrawers", json!({ "accountId": account_id }))?;
        let exists = drawers
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .any(|entry| entry["id"].as_str() == Some(drawer_id.as_str()))
            })
            .unwrap_or(false);
        if !exists {
            return Err(AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folder = folders.as_array().and_then(|items| {
            items
                .iter()
                .find(|entry| entry["id"].as_str() == Some(drawer_id.as_str()))
                .cloned()
        });
        match folder {
            Some(folder) => {
                self.favorites.pause().await;
                if folder["managedLocally"].as_bool().unwrap_or(false) {
                    self.favorite_actions
                        .rename_folder(&account_id, &drawer_id, &title)
                        .await?;
                } else {
                    self.favorite_actions
                        .rename_cloud_folder(&account_id, &drawer_id, &title)
                        .await?;
                }
                self.bump_library_revision();
            }
            None => {
                self.store.call("favoriteDrawerRename", input.clone())?;
                self.library_changed();
            }
        }
        let updated = self
            .store
            .call("favoriteDrawers", json!({ "accountId": account_id }))?;
        updated
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(drawer_id.as_str()))
                    .cloned()
            })
            .ok_or_else(|| AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"))
    }

    pub(crate) async fn handle_favorite_drawer_folders(
        self: &Arc<Self>,
        input: &Value,
        add: bool,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        let method = if add {
            "favoriteDrawerAddFolders"
        } else {
            "favoriteDrawerRemoveFolders"
        };
        let drawer = self.store.call(method, input.clone())?;
        self.library_changed();
        Ok(drawer)
    }

    // ---------------------------------------------------------- drawer import

    fn assert_drawer_import_ready(&self, action: &str) -> Result<(), AppError> {
        let busy = self.with_state(|state| {
            state
                .drawer_import
                .as_ref()
                .map(|import| matches!(import.progress.phase.as_str(), "resolving" | "importing"))
                .unwrap_or(false)
        });
        if busy {
            return Err(AppError::new(
                "BUSY",
                format!("已有一个合集正在导入，请等待完成或先停止它，再{action}。"),
            ));
        }
        if self.collection.running() || self.favorites.running() || self.unlike.running() {
            return Err(AppError::new(
                "BUSY",
                format!("请先停止其他采集或取消点赞 / 收藏任务，再{action}。"),
            ));
        }
        Ok(())
    }

    fn publish_drawer_import(&self) {
        let payload = self.with_state(|state| {
            state
                .drawer_import
                .as_ref()
                .map(|import| import.progress.to_value())
        });
        if let Some(payload) = payload {
            self.sink.emit(DRAWER_IMPORT_PROGRESS, payload);
            self.changed();
        }
    }

    fn finish_drawer_import(self: &Arc<Self>, id: &str, terminal: DrawerImportTerminal) {
        let keep = self.with_state(|state| {
            let Some(import) = state.drawer_import.as_mut() else {
                return false;
            };
            if import.progress.id != id {
                return false;
            }
            import.progress.phase = terminal.phase.to_string();
            if let Some(message) = terminal.message {
                import.progress.message = Some(message);
            }
            if let Some(page) = terminal.page {
                import.progress.page = page;
            }
            if let Some(imported) = terminal.imported {
                import.progress.imported = imported;
            }
            if let Some(skipped) = terminal.skipped {
                import.progress.skipped = skipped;
            }
            if let Some(title) = terminal.title {
                import.progress.title = title;
            }
            if let Some(drawer_id) = terminal.drawer_id {
                import.progress.drawer_id = Some(drawer_id);
            }
            import
                .progress
                .failures
                .as_ref()
                .map(|failures| !failures.is_empty())
                .unwrap_or(false)
        });
        self.publish_drawer_import();
        if keep {
            // Failures stay on screen until the user retries or dismisses them.
            return;
        }
        let app = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(DRAWER_IMPORT_NOTICE_MS)).await;
            let cleared = app.with_state(|state| {
                if state
                    .drawer_import
                    .as_ref()
                    .map(|import| import.progress.id == id)
                    .unwrap_or(false)
                {
                    state.drawer_import = None;
                    true
                } else {
                    false
                }
            });
            if cleared {
                app.changed();
            }
        });
    }

    /// `startDrawerCollectionImport`.
    fn start_drawer_collection_import<F>(
        self: &Arc<Self>,
        account_id: &str,
        mode: &str,
        initial_title: &str,
        run: F,
    ) -> String
    where
        F: FnOnce(
                Arc<dyn Fn(ServiceDrawerProgress) + Send + Sync>,
                crate::Check,
            ) -> crate::BoxFuture<'static, Result<Value, AppError>>
            + Send
            + 'static,
    {
        let id = mylike_core::uuid_v4();
        let progress = DrawerImportProgress::new(id.clone(), account_id, mode, initial_title);
        self.with_state(|state| {
            state.drawer_import = Some(DrawerImportState {
                progress,
                cancel: false,
            });
        });
        self.publish_drawer_import();

        let app = self.clone();
        let account = account_id.to_string();
        let run_id = id.clone();
        let mode = mode.to_string();
        let verb = if mode == "update" { "更新" } else { "导入" };
        let verb = verb.to_string();
        tokio::spawn(async move {
            let state_id = run_id.clone();
            let report = {
                let app = app.clone();
                let state_id = state_id.clone();
                Arc::new(move |update: ServiceDrawerProgress| {
                    let applied = app.with_state(|state| {
                        let Some(import) = state.drawer_import.as_mut() else {
                            return false;
                        };
                        if import.progress.id != state_id {
                            return false;
                        }
                        import.progress.phase = update.phase.to_string();
                        import.progress.page = update.page as i64;
                        import.progress.imported = update.imported;
                        import.progress.skipped = update.skipped;
                        if !update.title.is_empty() {
                            import.progress.title = update.title.clone();
                        }
                        import.progress.drawer_id = update.drawer_id.clone();
                        true
                    });
                    if applied {
                        app.publish_drawer_import();
                    }
                })
            };
            let _guard = crate::Check::new({
                let app = app.clone();
                let state_id = state_id.clone();
                let verb = verb.clone();
                move || {
                    let cancelled = app.with_state(|state| {
                        state
                            .drawer_import
                            .as_ref()
                            .map(|import| import.progress.id != state_id || import.cancel)
                            .unwrap_or(true)
                    });
                    if cancelled {
                        return Err(AppError::new("CANCELLED", format!("已停止{verb}合集。")));
                    }
                    Ok(())
                }
            });
            let outcome = app
                .run_background(&account, move |check| run(report, check))
                .await;
            match outcome {
                Ok(result) => {
                    let title = result
                        .get("drawer")
                        .and_then(|drawer| drawer.get("title"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| {
                            result
                                .get("mixTitle")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .unwrap_or_default();
                    let added = result["added"].as_i64().unwrap_or(0);
                    let skipped = result["skipped"].as_i64().unwrap_or(0);
                    let pages = result["pages"].as_i64().unwrap_or(0);
                    let drawer_id = result
                        .get("drawer")
                        .and_then(|drawer| drawer.get("id"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let cancelled = result["cancelled"].as_bool().unwrap_or(false);
                    if cancelled {
                        app.finish_drawer_import(
                            &run_id,
                            DrawerImportTerminal {
                                phase: "cancelled",
                                page: Some(pages),
                                imported: Some(added),
                                skipped: Some(skipped),
                                title: Some(title.clone()),
                                drawer_id,
                                message: Some(if added > 0 {
                                    format!("已停止{verb}，已新增的 {added} 条作品保留在抽屉中。")
                                } else {
                                    format!("已停止{verb}合集。")
                                }),
                            },
                        );
                    } else if mode == "update" {
                        app.finish_drawer_import(
                            &run_id,
                            DrawerImportTerminal {
                                phase: "completed",
                                page: Some(pages),
                                imported: Some(added),
                                skipped: Some(skipped),
                                title: Some(title.clone()),
                                drawer_id,
                                message: Some(if added > 0 {
                                    format!(
                                        "合集“{title}”已更新，新增 {added} 条作品{}。",
                                        if skipped > 0 {
                                            format!("（{skipped} 条已在抽屉中）")
                                        } else {
                                            String::new()
                                        }
                                    )
                                } else {
                                    format!(
                                        "合集“{title}”已是最新，没有新增作品{}。",
                                        if skipped > 0 {
                                            format!("（共 {skipped} 条）")
                                        } else {
                                            String::new()
                                        }
                                    )
                                }),
                            },
                        );
                    } else {
                        app.finish_drawer_import(
                            &run_id,
                            DrawerImportTerminal {
                                phase: "completed",
                                page: Some(pages),
                                imported: Some(added),
                                skipped: Some(skipped),
                                title: Some(title.clone()),
                                drawer_id,
                                message: Some(format!(
                                    "已导入合集“{title}”，共 {added} 条作品{}。",
                                    if skipped > 0 {
                                        format!("（{skipped} 条已在抽屉中）")
                                    } else {
                                        String::new()
                                    }
                                )),
                            },
                        );
                    }
                }
                Err(error) => {
                    let partial = app.with_state(|state| {
                        state
                            .drawer_import
                            .as_ref()
                            .filter(|import| import.progress.id == run_id)
                            .map(|import| import.progress.imported)
                            .unwrap_or(0)
                    });
                    let cancelled = error.code == "CANCELLED";
                    app.finish_drawer_import(
                        &run_id,
                        DrawerImportTerminal {
                            phase: if cancelled { "cancelled" } else { "failed" },
                            page: None,
                            imported: None,
                            skipped: None,
                            title: None,
                            drawer_id: None,
                            message: Some(if partial > 0 {
                                format!(
                                    "{}（已导入的 {partial} 条作品保留在抽屉中）",
                                    error.message
                                )
                            } else {
                                error.message.clone()
                            }),
                        },
                    );
                }
            }
            app.bump_library_revision();
            app.changed();
        });
        id
    }

    pub(crate) async fn handle_favorite_drawer_import(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let link = input["link"].as_str().unwrap_or("").to_string();
        let title = input
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string);
        self.active(&account_id).await?;
        self.assert_drawer_import_ready("导入合集")?;
        self.assert_available(&account_id, &[Operation::MixItems])?;
        let actions = self.favorite_actions.clone();
        let account = account_id.clone();
        let initial_title = title.clone().unwrap_or_default();
        let id = self.start_drawer_collection_import(
            &account_id,
            "import",
            &initial_title,
            move |report, check| {
                Box::pin(async move {
                    actions
                        .import_drawer_from_link(
                            &account,
                            &link,
                            title.as_deref(),
                            &check,
                            Some(report),
                        )
                        .await
                })
            },
        );
        Ok(json!({ "started": true, "id": id }))
    }

    pub(crate) async fn handle_favorite_mixes_list(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let link = input["link"].as_str().unwrap_or("");
        self.active(&account_id).await?;
        let parsed = parse_mix_link(link);
        match &parsed {
            MixLink::Mix { .. } | MixLink::Short { .. } | MixLink::Work { .. } => {
                return Ok(json!({ "kind": "single" }))
            }
            MixLink::FavoriteMixes => {}
            MixLink::Invalid { reason } => {
                return Ok(json!({ "kind": "invalid", "reason": reason }))
            }
        }
        self.assert_drawer_import_ready("读取收藏合集")?;
        self.assert_available(&account_id, &[Operation::MixList])?;
        let check = crate::Check::new({
            let app = self.clone();
            move || {
                if app.closing() {
                    return Err(AppError::new("CLOSING", "应用正在退出，未发送新的请求。"));
                }
                Ok(())
            }
        });
        let mixes = self
            .favorite_actions
            .list_favorite_mixes(&account_id, &check)
            .await?;
        Ok(json!({ "kind": "favoriteMixes", "mixes": mixes }))
    }

    pub(crate) async fn handle_favorite_drawer_import_batch(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let mix_ids = string_list(input, "mixIds");
        let retry = input["retry"].as_bool().unwrap_or(false);
        self.active(&account_id).await?;
        self.assert_drawer_import_ready("导入合集")?;
        self.assert_available(&account_id, &[Operation::MixItems])?;

        let id = mylike_core::uuid_v4();
        let mut progress = DrawerImportProgress::new(id.clone(), &account_id, "import", "");
        progress.batch = Some(DrawerImportBatchProgress {
            index: 0,
            total: mix_ids.len() as i64,
            succeeded: 0,
            skipped_collections: 0,
            failed: 0,
            added: 0,
        });
        progress.failures = Some(Vec::new());
        self.with_state(|state| {
            state.drawer_import = Some(DrawerImportState {
                progress,
                cancel: false,
            });
        });
        self.publish_drawer_import();

        let app = self.clone();
        let account = account_id.clone();
        let run_id = id.clone();
        let total = mix_ids.len() as i64;
        tokio::spawn(async move {
            let state_id = run_id.clone();
            let report = {
                let app = app.clone();
                let state_id = state_id.clone();
                Arc::new(move |update: ServiceDrawerProgress| {
                    let applied = app.with_state(|state| {
                        let Some(import) = state.drawer_import.as_mut() else {
                            return false;
                        };
                        if import.progress.id != state_id {
                            return false;
                        }
                        import.progress.phase = update.phase.to_string();
                        import.progress.page = update.page as i64;
                        import.progress.imported = update.imported;
                        import.progress.skipped = update.skipped;
                        if !update.title.is_empty() {
                            import.progress.title = update.title.clone();
                        }
                        import.progress.drawer_id = update.drawer_id.clone();
                        true
                    });
                    if applied {
                        app.publish_drawer_import();
                    }
                })
            };
            let _guard = crate::Check::new({
                let app = app.clone();
                let state_id = state_id.clone();
                move || {
                    let cancelled = app.with_state(|state| {
                        state
                            .drawer_import
                            .as_ref()
                            .map(|import| import.progress.id != state_id || import.cancel)
                            .unwrap_or(true)
                    });
                    if cancelled {
                        return Err(AppError::new("CANCELLED", "已停止导入合集。"));
                    }
                    Ok(())
                }
            });
            let actions = app.favorite_actions.clone();
            let run_account = account.clone();
            let outcome = app
                .run_background(&account, move |check| {
                    Box::pin(async move {
                        actions
                            .import_drawers_from_mixes(
                                &run_account,
                                &mix_ids,
                                retry,
                                &check,
                                Some(report),
                            )
                            .await
                    })
                })
                .await;
            match outcome {
                Ok(result) => {
                    let succeeded = result["succeeded"].as_i64().unwrap_or(0);
                    let skipped_collections = result["skippedCollections"].as_i64().unwrap_or(0);
                    let added = result["added"].as_i64().unwrap_or(0);
                    let failures: Vec<DrawerImportFailure> = result
                        .get("failures")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .map(|item| DrawerImportFailure {
                                    mix_id: item["mixId"].as_str().unwrap_or("").to_string(),
                                    title: item["title"].as_str().unwrap_or("").to_string(),
                                    message: item["message"].as_str().unwrap_or("").to_string(),
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let cancelled = result["cancelled"].as_bool().unwrap_or(false);
                    app.with_state(|state| {
                        if let Some(import) = state.drawer_import.as_mut() {
                            if import.progress.id == run_id {
                                import.progress.failures = Some(failures.clone());
                                import.progress.batch = Some(DrawerImportBatchProgress {
                                    index: total,
                                    total,
                                    succeeded,
                                    skipped_collections,
                                    failed: failures.len() as i64,
                                    added,
                                });
                            }
                        }
                    });
                    let mut parts = vec![format!("已导入 {succeeded} 个合集（共 {added} 条作品）")];
                    if skipped_collections > 0 {
                        parts.push(format!("跳过 {skipped_collections} 个已导入的合集"));
                    }
                    if !failures.is_empty() {
                        parts.push(format!("{} 个合集导入失败", failures.len()));
                    }
                    let summary = parts.join("，");
                    if cancelled {
                        app.finish_drawer_import(
                            &run_id,
                            DrawerImportTerminal {
                                phase: "cancelled",
                                page: None,
                                imported: None,
                                skipped: None,
                                title: None,
                                drawer_id: None,
                                message: Some(format!("已停止导入：{summary}。")),
                            },
                        );
                    } else {
                        app.finish_drawer_import(
                            &run_id,
                            DrawerImportTerminal {
                                phase: if !failures.is_empty() && succeeded == 0 {
                                    "failed"
                                } else {
                                    "completed"
                                },
                                page: None,
                                imported: None,
                                skipped: None,
                                title: None,
                                drawer_id: None,
                                message: Some(format!("{summary}。")),
                            },
                        );
                    }
                }
                Err(error) => {
                    app.finish_drawer_import(
                        &run_id,
                        DrawerImportTerminal {
                            phase: if error.code == "CANCELLED" {
                                "cancelled"
                            } else {
                                "failed"
                            },
                            page: None,
                            imported: None,
                            skipped: None,
                            title: None,
                            drawer_id: None,
                            message: Some(error.message.clone()),
                        },
                    );
                }
            }
            app.bump_library_revision();
            app.changed();
        });
        Ok(json!({ "started": true, "id": id }))
    }

    pub(crate) async fn handle_favorite_drawer_import_dismiss(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        let cleared = self.with_state(|state| {
            let matches = state
                .drawer_import
                .as_ref()
                .map(|import| {
                    import.progress.account_id == account_id
                        && !matches!(import.progress.phase.as_str(), "resolving" | "importing")
                })
                .unwrap_or(false);
            if matches {
                state.drawer_import = None;
            }
            matches
        });
        if cleared {
            self.changed();
        }
        Ok(Value::Null)
    }

    pub(crate) async fn handle_favorite_drawer_import_cancel(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.with_state(|state| {
            if let Some(import) = state.drawer_import.as_mut() {
                if import.progress.account_id == account_id && !import.cancel {
                    import.cancel = true;
                }
            }
        });
        Ok(Value::Null)
    }

    // ----------------------------------------------------------- local import

    fn build_local_work_entry(&self, work: &ScannedLocalWork, folder_path: &str) -> Value {
        let id = format!("local-{}", mylike_core::uuid_v4());
        let video_paths: Vec<String> = if work.kind == "video" {
            if work.video_paths.is_empty() {
                work.video_path.clone().into_iter().collect()
            } else {
                work.video_paths.clone()
            }
        } else {
            Vec::new()
        };
        let title = mylike_core::slice_utf16(&work.title, 500);
        let author = mylike_core::slice_utf16(&work.author, 500);
        json!({
            "work": {
                "id": id,
                "title": if title.is_empty() { "未命名作品".to_string() } else { title },
                "author": author,
                "authorId": work.author_id,
                "authorUrl": Value::Null,
                "publishedAt": work.published_at,
                "coverUrl": if work.kind == "text" {
                    Value::Null
                } else {
                    json!(self.config.origin.local_cover(&id))
                },
                "mediaType": work.kind,
                "isLive": false,
                "durationMs": 0,
                "awemeType": if work.kind == "gallery" { json!(68) } else { Value::Null },
                "diggCount": Value::Null,
            },
            "kind": work.kind,
            "videoPath": video_paths.first().cloned().or_else(|| work.video_path.clone()),
            "videoPaths": video_paths,
            "imagePaths": work.image_paths,
            "textPath": work.text_path,
            "coverPath": Value::Null,
            "folderPath": folder_path,
        })
    }

    pub(crate) async fn handle_favorite_drawer_import_local(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        if self.with_state(|state| state.local_import_running) {
            return Err(AppError::new(
                "BUSY",
                "本地视频夹正在后台导入内容，请稍候再试。",
            ));
        }
        let account = self.active(&account_id).await?;
        let picked = self.os.pick_directories("选择一个或多个本地视频夹")?;
        let Some(directories) = picked else {
            return Ok(json!({ "drawers": [], "cancelled": true }));
        };
        let mut scanned: Vec<ScannedLocalFolder> = directories
            .iter()
            .map(|directory| scan_local_folder(std::path::Path::new(directory)))
            .collect();
        if let Some(custom) = input.get("title").and_then(Value::as_str) {
            let custom = custom.trim();
            if !custom.is_empty() {
                if let Some(first) = scanned.first_mut() {
                    first.title = custom.to_string();
                }
            }
        }
        let folders: Vec<Value> = scanned
            .iter()
            .map(|folder| {
                json!({
                    "title": folder.title,
                    "children": folder.children.iter().map(|child| json!(child.title)).collect::<Vec<_>>(),
                })
            })
            .collect();
        let registered = self.store.call(
            "localFolderRegister",
            json!({
                "accountId": account_id,
                "remoteId": account["remoteId"].as_str().unwrap_or(""),
                "folders": folders,
            }),
        )?;
        self.library_changed();

        let drawers: Vec<Value> = registered
            .get("drawers")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let app = self.clone();
        let account = account_id.clone();
        let scanned_for_task = scanned.clone();
        let drawers_for_task = drawers.clone();
        tokio::spawn(async move {
            app.with_state(|state| state.local_import_running = true);
            for (index, folder) in scanned_for_task.iter().enumerate() {
                let Some(registered) = drawers_for_task.get(index) else {
                    continue;
                };
                let folder_id = registered["id"].as_str().unwrap_or("").to_string();
                let mut jobs: Vec<(String, String, Vec<ScannedLocalWork>)> =
                    vec![(folder_id.clone(), folder.path.clone(), folder.works.clone())];
                for (child_index, child) in folder.children.iter().enumerate() {
                    if let Some(child_id) = registered
                        .get("childIds")
                        .and_then(Value::as_array)
                        .and_then(|ids| ids.get(child_index))
                        .and_then(Value::as_str)
                    {
                        jobs.push((
                            child_id.to_string(),
                            child.path.clone(),
                            child.works.clone(),
                        ));
                    }
                }
                for (job_folder, job_path, works) in jobs {
                    for start in (0..works.len()).step_by(LOCAL_IMPORT_BATCH_SIZE) {
                        if app.closing() {
                            app.with_state(|state| state.local_import_running = false);
                            return;
                        }
                        let entries: Vec<Value> = works
                            [start..(start + LOCAL_IMPORT_BATCH_SIZE).min(works.len())]
                            .iter()
                            .map(|work| app.build_local_work_entry(work, &job_path))
                            .collect();
                        let batch = app.store.call(
                            "localFolderAddWorks",
                            json!({
                                "accountId": account,
                                "folderId": job_folder,
                                "works": entries,
                            }),
                        );
                        if let Err(error) = batch {
                            // One bad row must not drop the rest of the batch.
                            app.sink.log(&format!(
                                "[local-media] import batch failed folder={job_folder}: {}",
                                error.message
                            ));
                        }
                        app.library_changed();
                    }
                }
            }
            app.with_state(|state| state.local_import_running = false);
            app.library_changed();
        });

        let ids: Vec<String> = drawers
            .iter()
            .filter_map(|drawer| drawer["id"].as_str().map(str::to_string))
            .collect();
        let all = self
            .store
            .call("favoriteDrawers", json!({ "accountId": account_id }))?;
        let filtered: Vec<Value> = all
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter(|drawer| {
                        drawer["id"]
                            .as_str()
                            .map(|id| ids.iter().any(|candidate| candidate == id))
                            .unwrap_or(false)
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({ "drawers": filtered, "cancelled": false }))
    }

    pub(crate) async fn handle_favorite_drawer_update_local(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let drawer_id = input["drawerId"].as_str().unwrap_or("").to_string();
        if self.with_state(|state| state.local_import_running) {
            return Err(AppError::new(
                "BUSY",
                "本地视频夹正在后台导入内容，请稍候再试。",
            ));
        }
        self.active(&account_id).await?;
        let source = self.store.call(
            "localFolderSource",
            json!({ "accountId": account_id, "drawerId": drawer_id }),
        )?;
        if source.is_null() {
            return Err(AppError::new(
                "DRAWER_CHANGED",
                "找不到这个本地视频夹的原始文件夹，请删除后重新导入。",
            ));
        }
        let path = source["path"].as_str().unwrap_or("").to_string();
        let is_directory = std::fs::metadata(&path)
            .map(|info| info.is_dir())
            .unwrap_or(false);
        if !is_directory {
            return Err(AppError::new(
                "DRAWER_CHANGED",
                format!("找不到原始文件夹：{path}，请确认磁盘上的文件夹仍在。"),
            ));
        }
        self.with_state(|state| state.local_import_running = true);
        let scanned = scan_local_folder(std::path::Path::new(&path));
        let result = self.store.call(
            "localFolderSync",
            json!({
                "accountId": account_id,
                "drawerId": drawer_id,
                "rootPath": path,
                "works": scanned.works.iter().map(ScannedLocalWork::to_value).collect::<Vec<_>>(),
                "children": scanned.children.iter().map(|child| json!({
                    "title": child.title,
                    "path": child.path,
                    "works": child.works.iter().map(ScannedLocalWork::to_value).collect::<Vec<_>>(),
                })).collect::<Vec<_>>(),
            }),
        );
        self.with_state(|state| state.local_import_running = false);
        let synced = result?;
        // New or re-grouped videos need fresh thumbnails; the shell queues
        // them after the cards on screen, like an Electron rescan did.
        if let Some(local_covers) = &self.local_covers {
            local_covers.retry();
            for cover in synced
                .get("covers")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let (Some(work_id), Some(source_path)) = (
                    cover.get("workId").and_then(Value::as_str),
                    cover.get("sourcePath").and_then(Value::as_str),
                ) {
                    local_covers.prefetch(work_id, source_path);
                }
            }
        }
        self.library_changed();
        Ok(json!({ "started": true }))
    }

    pub(crate) async fn handle_favorite_drawer_update_collection(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let drawer_id = input["drawerId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        self.assert_drawer_import_ready("更新合集")?;
        self.assert_available(&account_id, &[Operation::MixItems])?;
        let drawers = self
            .store
            .call("favoriteDrawers", json!({ "accountId": account_id }))?;
        let drawer = drawers
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(drawer_id.as_str()))
            })
            .cloned()
            .ok_or_else(|| AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"))?;
        if drawer
            .get("source")
            .map(|source| source.is_null())
            .unwrap_or(true)
        {
            return Err(AppError::invalid_input());
        }
        let title = drawer["title"].as_str().unwrap_or("").to_string();
        let actions = self.favorite_actions.clone();
        let account = account_id.clone();
        let id = self.start_drawer_collection_import(
            &account_id,
            "update",
            &title,
            move |report, check| {
                Box::pin(async move {
                    actions
                        .refresh_drawer_from_collection(&account, &drawer_id, &check, Some(report))
                        .await
                })
            },
        );
        Ok(json!({ "started": true, "id": id }))
    }

    pub(crate) async fn handle_favorite_local_media_remove_works(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        let result = self
            .store
            .call("favoriteLocalMediaRemoveWorks", input.clone())?;
        self.library_changed();
        Ok(result)
    }

    pub(crate) async fn handle_local_work_duration(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("");
        self.active(account_id).await?;
        self.store.call(
            "localWorkDuration",
            json!({ "workId": input["workId"], "durationMs": input["durationMs"] }),
        )
    }

    pub(crate) async fn handle_local_work_media(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.store.call("localWorkMedia", input.clone())
    }

    // -------------------------------------------------------- favourite editor

    pub(crate) async fn handle_favorite_editor(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        self.active(&account_id).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        if preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false)
        {
            self.assert_available(&account_id, &[Operation::Detail, Operation::Folders])?;
        }
        let refresh = input["refresh"].as_bool().unwrap_or(false);
        self.favorite_actions.open(input, refresh).await
    }

    pub(crate) async fn handle_favorite_save(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let token = input["token"].as_str().unwrap_or("").to_string();
        let folder_ids = string_list(input, "folderIds");
        let remove_folder_ids = string_list(input, "removeFolderIds");
        self.active(&account_id).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        if preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false)
        {
            self.assert_available(
                &account_id,
                &[
                    Operation::Detail,
                    Operation::Folders,
                    Operation::FavoriteFolderRemove,
                ],
            )?;
        } else if !remove_folder_ids.is_empty() {
            self.assert_available(&account_id, &[Operation::FavoriteFolderRemove])?;
        }
        self.favorites.pause().await;
        self.favorite_actions
            .save(&account_id, &token, &folder_ids, &remove_folder_ids)
            .await
    }

    pub(crate) async fn handle_favorite_create_folder(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let token = input["token"].as_str().unwrap_or("").to_string();
        let name = input["name"].as_str().unwrap_or("").to_string();
        let private = input["private"].as_bool().unwrap_or(false);
        self.active(&account_id).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        if preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false)
        {
            self.assert_available(&account_id, &[Operation::FavoriteFolderCreate])?;
        }
        self.favorites.pause().await;
        self.favorite_actions
            .create_folder(&account_id, &token, &name, private)
            .await
    }

    // --------------------------------------------------------------- writeback

    async fn prepare_favorite_writeback(&self, account_id: &str) -> Result<Value, AppError> {
        self.active(account_id).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        if !preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false)
        {
            return Err(AppError::new(
                "SYNC_DISABLED",
                "请先在设置中启用收藏夹云端写回。",
            ));
        }
        self.assert_available(
            account_id,
            &[
                Operation::Folders,
                Operation::FolderItems,
                Operation::FavoriteAdd,
                Operation::FavoriteFolderAdd,
                Operation::FavoriteFolderRemove,
                Operation::FavoriteFolderCreate,
                Operation::Detail,
            ],
        )?;
        self.collection.pause().await;
        self.favorites.pause().await;
        self.favorite_actions.idle(false);
        self.lane.idle().await;
        if self.collection.running() || self.favorites.running() || self.unlike.running() {
            return Err(AppError::new(
                "BUSY",
                "请先停止其他采集或取消点赞 / 收藏任务，再写回收藏夹。",
            ));
        }
        Ok(preferences)
    }

    /// `perOpMs.value` initial value (`application.ts:769`).
    const WRITEBACK_INITIAL_PER_OP_MS: i64 = 1500;

    fn writeback_progress(&self, preferences: &Value, auto_continue: bool) -> Value {
        json!({
            "phase": "checking",
            "current": 0,
            "total": 0,
            "scopeRemaining": 0,
            "nextBatchAt": Value::Null,
            "estimatedFinishAt": Value::Null,
            "autoContinue": auto_continue,
            "batchIntervalSec": preferences["writebackBatchIntervalSec"].as_i64().unwrap_or(60),
            "batch": 0,
        })
    }

    pub(crate) async fn handle_favorite_sync_to_cloud(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_ids = string_list(input, "folderIds");
        let include_default = input["includeDefault"].as_bool().unwrap_or(false);
        if self.with_state(|state| state.favorite_sync.is_some()) {
            return Err(AppError::new(
                "BUSY",
                "写回正在进行，请等待完成或停止后再试。",
            ));
        }
        let preferences = self.prepare_favorite_writeback(&account_id).await?;
        let progress = self.writeback_progress(&preferences, false);
        let started_at = self.clock.now_ms();
        self.with_state(|state| {
            state.favorite_sync = Some(FavoriteSyncState {
                account_id: account_id.clone(),
                started_at,
                progress: progress.clone(),
            });
            state.favorite_sync_stop = false;
            state.favorite_sync_last = None;
            state.favorite_writeback_per_op_ms = Self::WRITEBACK_INITIAL_PER_OP_MS;
        });
        let epoch = self.epoch();
        let result = self
            .run_writeback_batch(&account_id, &folder_ids, include_default, progress)
            .await;
        let stop_requested = self.with_state(|state| state.favorite_sync_stop);
        let outcome = match result {
            Ok(value) => {
                if epoch != self.epoch() {
                    Err(AppError::new("CANCELLED", "操作已停止，旧结果已丢弃。"))
                } else {
                    let skipped = value["skipped"].as_i64().unwrap_or(0);
                    self.with_state(|state| {
                        state.favorite_sync_last = Some(json!({
                            "accountId": account_id,
                            "status": if stop_requested { "stopped" } else { "completed" },
                            "message": if skipped > 0 {
                                json!(format!("跳过 {skipped} 个不可见或未确认作品，详情见本地写回日志"))
                            } else {
                                Value::Null
                            },
                            "at": self.clock.now_ms(),
                        }));
                    });
                    Ok(value)
                }
            }
            Err(error) => {
                if !matches!(error.code, "CANCELLED" | "CLOSING") {
                    self.record_writeback_failure(&account_id, &error).await;
                    self.with_state(|state| {
                        state.favorite_sync_last = Some(json!({
                            "accountId": account_id,
                            "status": "failed",
                            "message": error.message,
                            "at": self.clock.now_ms(),
                        }));
                    });
                }
                Err(error)
            }
        };
        self.with_state(|state| {
            state.favorite_sync = None;
            state.favorite_sync_stop = false;
        });
        self.sync_idle.notify_waiters();
        self.changed();
        outcome
    }

    async fn run_writeback_batch(
        self: &Arc<Self>,
        account_id: &str,
        folder_ids: &[String],
        include_default: bool,
        progress: Value,
    ) -> Result<Value, AppError> {
        // `application.ts::runFavoriteWritebackBatch`: the batch counter bumps
        // and the batch-scoped progress fields reset before the work starts,
        // then `changed()` notifies the renderer. Both the single batch path
        // and the auto-continue loop go through here.
        let fallback_batch = progress["batch"].as_i64().unwrap_or(0) + 1;
        let batch = self.with_state(|state| match state.favorite_sync.as_mut() {
            Some(sync) => {
                let next = sync.progress["batch"].as_i64().unwrap_or(0) + 1;
                sync.progress["batch"] = json!(next);
                sync.progress["phase"] = json!("checking");
                sync.progress["current"] = json!(0);
                sync.progress["total"] = json!(0);
                sync.progress["nextBatchAt"] = Value::Null;
                next
            }
            None => fallback_batch,
        });
        self.changed();
        let batch_started_at = self.clock.now_ms();
        let app = self.clone();
        let account = account_id.to_string();
        let folder_ids = folder_ids.to_vec();
        self.run_unlaned(account_id, move |check| {
            Box::pin(async move {
                let state = app.state.clone();
                let clock = app.clock.clone();
                let log_clock = app.clock.clone();
                let started = batch_started_at;
                let notifier = app.clone();
                let on_progress: mylike_services::favorite_actions::ProgressFn =
                    Arc::new(move |update: WritebackProgress| {
                        let now = clock.now_ms();
                        {
                            let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
                            let shared = &mut *guard;
                            // `perOpMs` is shared across the batches of one
                            // session; only a positive `current` moves it.
                            if update.current > 0 {
                                shared.favorite_writeback_per_op_ms =
                                    ((now - started) / update.current as i64).max(1);
                            }
                            let per_op = if shared.favorite_writeback_per_op_ms >= 1 {
                                shared.favorite_writeback_per_op_ms
                            } else {
                                Self::WRITEBACK_INITIAL_PER_OP_MS
                            };
                            let Some(sync) = shared.favorite_sync.as_mut() else {
                                return;
                            };
                            sync.progress["phase"] = json!(update.phase);
                            sync.progress["current"] = json!(update.current);
                            sync.progress["total"] = json!(update.total);
                            sync.progress["scopeRemaining"] = json!(update.scope_remaining);
                            if update.phase == "writing" {
                                let auto = sync.progress["autoContinue"].as_bool().unwrap_or(false);
                                let interval = sync.progress["batchIntervalSec"].as_i64().unwrap_or(60);
                                sync.progress["estimatedFinishAt"] = if auto {
                                    json!(now
                                        + update.scope_remaining as i64 * per_op
                                        + ((((update.scope_remaining as i64) + 99) / 100) - 1).max(0)
                                            * interval
                                            * 1000)
                                } else {
                                    Value::Null
                                };
                            }
                        }
                        // Release the state lock before notifying so a listener
                        // that reads `snapshot()` cannot re-enter the mutex.
                        notifier.changed();
                    });
                let result = app
                    .favorite_actions
                    .sync_to_cloud(
                        &account,
                        &check,
                        Some((&folder_ids, include_default)),
                        Some(on_progress),
                    )
                    .await?;
                let mut lines = vec![
                    format!(
                        "===== {} 写回批次 {} 完成",
                        crate::cover_precache::iso_timestamp(log_clock.now_ms()),
                        batch
                    ),
                    format!(
                        "范围 folderIds={} includeDefault={include_default}",
                        folder_ids.join(",")
                    ),
                    format!(
                        "本批处理 {} 个操作，跳过 {} 个作品；范围剩余 {} 个操作；全局队列剩余 {} 个操作",
                        result["synced"].as_i64().unwrap_or(0),
                        result["skipped"].as_i64().unwrap_or(0),
                        result["scopeRemaining"].as_i64().unwrap_or(0),
                        result["remaining"].as_i64().unwrap_or(0)
                    ),
                ];
                if let Some(items) = result.get("completedItems").and_then(Value::as_array) {
                    for item in items {
                        lines.push(format!(
                            "已处理 kind={} outcome={} folderId={} workId={} title={}",
                            item["kind"].as_str().unwrap_or(""),
                            item["outcome"].as_str().unwrap_or(""),
                            item["folderId"].as_str().unwrap_or(""),
                            item["workId"].as_str().unwrap_or(""),
                            item["title"].as_str().unwrap_or("")
                        ));
                    }
                }
                if let Some(items) = result.get("skippedItems").and_then(Value::as_array) {
                    for item in items {
                        lines.push(format!(
                            "跳过 workId={} kind={} reason={}",
                            item["workId"].as_str().unwrap_or(""),
                            item["kind"].as_str().unwrap_or(""),
                            item["reason"].as_str().unwrap_or("")
                        ));
                    }
                }
                app.logs.append("favorite-writeback.log", &lines.join("\n"));
                Ok(result)
            })
        })
        .await
    }

    async fn record_writeback_failure(&self, account_id: &str, error: &AppError) {
        if matches!(error.code, "CANCELLED" | "CLOSING") {
            return;
        }
        let pending = self
            .store
            .call("favoriteWriteOps", json!({ "accountId": account_id }))
            .unwrap_or_else(|_| json!([]));
        let items = pending.as_array().cloned().unwrap_or_default();
        let listed: Vec<&Value> = items.iter().take(100).collect();
        let mut lines = vec![format!(
            "===== {} 写回失败：{} {}",
            crate::cover_precache::iso_timestamp(self.clock.now_ms()),
            error.code,
            error.message
        )];
        if let Some(diagnostic) = &error.diagnostic {
            lines.push(format!("诊断：{diagnostic}"));
        }
        lines.push(format!("剩余 {} 项：", items.len()));
        for operation in listed {
            lines.push(format!(
                "{}\t{}\t{}\t{}",
                operation["kind"].as_str().unwrap_or(""),
                operation["folderId"].as_str().unwrap_or(""),
                operation["workId"].as_str().unwrap_or(""),
                operation["title"].as_str().unwrap_or("")
            ));
        }
        if items.len() > 100 {
            lines.push(format!("…其余 {} 项未列出", items.len() - 100));
        }
        self.logs
            .append("favorite-writeback.log", &format!("{}\n", lines.join("\n")));
    }

    pub(crate) async fn handle_favorite_sync_auto_start(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let folder_ids = string_list(input, "folderIds");
        let include_default = input["includeDefault"].as_bool().unwrap_or(false);
        if self.with_state(|state| state.favorite_sync.is_some()) {
            return Err(AppError::new(
                "BUSY",
                "写回正在进行，请等待完成或停止后再试。",
            ));
        }
        let auto_preferences = self.store.call("appPreferences", json!({}))?;
        if !auto_preferences["autoContinueWriteback"]
            .as_bool()
            .unwrap_or(false)
        {
            return Err(AppError::new("AUTO_DISABLED", "请先在任务页开启自动续批。"));
        }
        let preferences = self.prepare_favorite_writeback(&account_id).await?;
        let progress = self.writeback_progress(&preferences, true);
        let started_at = self.clock.now_ms();
        self.with_state(|state| {
            state.favorite_sync = Some(FavoriteSyncState {
                account_id: account_id.clone(),
                started_at,
                progress,
            });
            state.favorite_sync_stop = false;
            state.favorite_sync_last = None;
            state.favorite_writeback_per_op_ms = Self::WRITEBACK_INITIAL_PER_OP_MS;
        });
        let epoch = self.epoch();
        let app = self.clone();
        tokio::spawn(async move {
            let mut skipped_total = 0i64;
            let mut stopped = false;
            let mut failed = false;
            loop {
                let progress = app
                    .with_state(|state| {
                        state
                            .favorite_sync
                            .as_ref()
                            .map(|sync| sync.progress.clone())
                    })
                    .unwrap_or(Value::Null);
                let result = app
                    .run_writeback_batch(&account_id, &folder_ids, include_default, progress)
                    .await;
                match result {
                    Ok(value) => {
                        skipped_total += value["skipped"].as_i64().unwrap_or(0);
                        let scope_remaining = value["scopeRemaining"].as_i64().unwrap_or(0);
                        let stop_requested = app.with_state(|state| state.favorite_sync_stop);
                        if scope_remaining == 0 || stop_requested || epoch != app.epoch() {
                            stopped = stop_requested;
                            break;
                        }
                        let latest = match app.store.call("appPreferences", json!({})) {
                            Ok(latest) => latest,
                            Err(error) => {
                                // `application.ts` lets this error reach the
                                // auto loop's catch: a non-cancel failure logs
                                // the pending queue and records `failed`.
                                if !matches!(error.code, "CANCELLED" | "CLOSING") {
                                    app.record_writeback_failure(&account_id, &error).await;
                                    app.with_state(|state| {
                                        state.favorite_sync_last = Some(json!({
                                            "accountId": account_id,
                                            "status": "failed",
                                            "message": error.message,
                                            "at": app.clock.now_ms(),
                                        }));
                                    });
                                }
                                failed = true;
                                break;
                            }
                        };
                        let auto = latest["autoContinueWriteback"].as_bool().unwrap_or(false);
                        let interval = latest["writebackBatchIntervalSec"].as_i64().unwrap_or(60);
                        app.with_state(|state| {
                            if let Some(sync) = state.favorite_sync.as_mut() {
                                sync.progress["autoContinue"] = json!(auto);
                                sync.progress["batchIntervalSec"] = json!(interval);
                            }
                        });
                        if !auto {
                            stopped = true;
                            break;
                        }
                        let interval_ms = interval * 1000;
                        let next_batch_at = app.clock.now_ms() + interval_ms;
                        app.with_state(|state| {
                            let per_op = if state.favorite_writeback_per_op_ms >= 1 {
                                state.favorite_writeback_per_op_ms
                            } else {
                                Self::WRITEBACK_INITIAL_PER_OP_MS
                            };
                            if let Some(sync) = state.favorite_sync.as_mut() {
                                sync.progress["phase"] = json!("waiting");
                                sync.progress["nextBatchAt"] = json!(next_batch_at);
                                let scope_remaining =
                                    sync.progress["scopeRemaining"].as_i64().unwrap_or(0);
                                sync.progress["estimatedFinishAt"] = json!(
                                    next_batch_at
                                        + scope_remaining * per_op
                                        + ((((scope_remaining + 99) / 100) - 1).max(0))
                                            * interval_ms
                                );
                            }
                        });
                        app.changed();
                        app.wait_for_writeback_batch(interval_ms, epoch).await;
                        if app.with_state(|state| state.favorite_sync_stop) || epoch != app.epoch()
                        {
                            break;
                        }
                    }
                    Err(error) => {
                        if !matches!(error.code, "CANCELLED" | "CLOSING") {
                            app.record_writeback_failure(&account_id, &error).await;
                            app.with_state(|state| {
                                state.favorite_sync_last = Some(json!({
                                    "accountId": account_id,
                                    "status": "failed",
                                    "message": error.message,
                                    "at": app.clock.now_ms(),
                                }));
                            });
                        }
                        failed = true;
                        break;
                    }
                }
            }
            if app.with_state(|state| state.favorite_sync_stop) {
                stopped = true;
            }
            if epoch != app.epoch() {
                app.with_state(|state| {
                    state.favorite_sync = None;
                    state.favorite_sync_stop = false;
                });
                app.sync_idle.notify_waiters();
                app.changed();
                return;
            }
            app.with_state(|state| {
                if !failed {
                    state.favorite_sync_last = Some(json!({
                        "accountId": account_id,
                        "status": if stopped { "stopped" } else { "completed" },
                        "message": if skipped_total > 0 {
                            json!(format!("跳过 {skipped_total} 个不可见或未确认作品，详情见本地写回日志"))
                        } else {
                            Value::Null
                        },
                        "at": app.clock.now_ms(),
                    }));
                }
                state.favorite_sync = None;
                state.favorite_sync_stop = false;
            });
            app.sync_idle.notify_waiters();
            app.changed();
        });
        Ok(json!({ "started": true }))
    }

    async fn wait_for_writeback_batch(&self, ms: i64, epoch: u64) {
        let end = self.clock.now_ms() + ms;
        loop {
            let now = self.clock.now_ms();
            if now >= end {
                return;
            }
            let stop = self.with_state(|state| state.favorite_sync_stop);
            if stop || self.closing() || epoch != self.epoch() {
                return;
            }
            let step = (end - now).clamp(1, 250) as u64;
            tokio::time::sleep(std::time::Duration::from_millis(step)).await;
        }
    }

    pub(crate) async fn handle_favorite_sync_stop(self: &Arc<Self>) -> Result<Value, AppError> {
        self.with_state(|state| state.favorite_sync_stop = true);
        Ok(Value::Null)
    }
}

/// Terminal fields merged by `finishDrawerImport`.
struct DrawerImportTerminal {
    phase: &'static str,
    page: Option<i64>,
    imported: Option<i64>,
    skipped: Option<i64>,
    title: Option<String>,
    drawer_id: Option<String>,
    message: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::FavoriteSyncState;
    use crate::testing::{build, TestApp, ACCOUNT};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn identity_reply() -> Value {
        json!({
            "user": {
                "sec_uid": "MS4wLjABAAAA_test_identity",
                "nickname": "测试账号",
                "avatar_thumb": { "url_list": [] }
            }
        })
    }

    fn seed_writeback(app: &Arc<AppState>, progress: Value) {
        app.with_state(|state| {
            state.favorite_sync = Some(FavoriteSyncState {
                account_id: ACCOUNT.to_string(),
                started_at: 1,
                progress,
            });
            state.favorite_sync_stop = false;
        });
    }

    fn progress_of(app: &Arc<AppState>) -> Value {
        app.with_state(|state| {
            state
                .favorite_sync
                .as_ref()
                .expect("favorite_sync state")
                .progress
                .clone()
        })
    }

    fn writeback_log(harness: &TestApp) -> String {
        std::fs::read_to_string(
            harness
                .user_data
                .path()
                .join("logs")
                .join("favorite-writeback.log"),
        )
        .unwrap_or_default()
    }

    #[tokio::test]
    async fn writeback_batch_bumps_batch_and_resets_fields_for_each_batch() {
        let harness = build();
        let app = harness.app.clone();
        harness
            .engine
            .reply(Operation::SelfProfile, identity_reply());
        harness
            .store
            .set("favoriteStageLocalFolders", |_| Ok(Value::Null));

        let mut progress =
            app.writeback_progress(&json!({ "writebackBatchIntervalSec": 45 }), true);
        // Stale snapshot left behind by a previous batch's waiting phase.
        progress["phase"] = json!("waiting");
        progress["current"] = json!(4);
        progress["total"] = json!(9);
        progress["nextBatchAt"] = json!(1_700_000_060_000i64);
        progress["estimatedFinishAt"] = json!(1_700_000_120_000i64);
        seed_writeback(&app, progress.clone());

        let first = app
            .run_writeback_batch(ACCOUNT, &[], true, progress.clone())
            .await
            .unwrap();
        assert_eq!(first["synced"], 0);
        let after_first = progress_of(&app);
        assert_eq!(after_first["batch"], 1);
        // The batch now emits its initial writing progress before checking.
        assert_eq!(after_first["phase"], "writing");
        assert_eq!(after_first["current"], 0);
        assert_eq!(after_first["total"], 0);
        assert_eq!(after_first["nextBatchAt"], Value::Null);

        // Auto-continue leaves the previous batch in `waiting`; the next batch
        // resets the fields again and keeps counting from the stored batch.
        app.with_state(|state| {
            let sync = state.favorite_sync.as_mut().unwrap();
            sync.progress["phase"] = json!("waiting");
            sync.progress["current"] = json!(2);
            sync.progress["total"] = json!(5);
            sync.progress["nextBatchAt"] = json!(1_700_000_090_000i64);
        });
        let second = app
            .run_writeback_batch(ACCOUNT, &[], true, progress_of(&app))
            .await
            .unwrap();
        assert_eq!(second["synced"], 0);
        let after_second = progress_of(&app);
        assert_eq!(after_second["batch"], 2);
        assert_eq!(after_second["phase"], "writing");
        assert_eq!(after_second["current"], 0);
        assert_eq!(after_second["total"], 0);
        assert_eq!(after_second["nextBatchAt"], Value::Null);

        // The batch log uses the bumped counter, not a stale `+ 1` offset.
        let log = writeback_log(&harness);
        assert!(log.contains("写回批次 1 完成"), "{log}");
        assert!(log.contains("写回批次 2 完成"), "{log}");
        assert!(!log.contains("写回批次 3"), "{log}");
    }

    #[tokio::test]
    async fn writeback_progress_callback_emits_changed() {
        let harness = build();
        let app = harness.app.clone();
        harness
            .engine
            .reply(Operation::SelfProfile, identity_reply());
        let mut progress = app.writeback_progress(&json!({}), false);
        progress["phase"] = json!("waiting");
        progress["scopeRemaining"] = json!(7);
        seed_writeback(&app, progress.clone());

        let before = harness.sink.changed_count();
        // Neither a folder nor the default list is selected: `sync_to_cloud`
        // reports progress once ("checking") and then fails with INVALID_INPUT.
        let error = app
            .run_writeback_batch(ACCOUNT, &[], false, progress)
            .await
            .unwrap_err();
        assert_eq!(error.code, "INVALID_INPUT");
        let after = progress_of(&app);
        // The progress callback wrote its fields ...
        assert_eq!(after["scopeRemaining"], 0);
        assert_eq!(after["phase"], "checking");
        // ... and notified the renderer: batch reset (1) + guarded enter/leave
        // (2) + the on_progress callback itself (1).
        let emitted = harness.sink.changed_count() - before;
        assert_eq!(
            emitted, 4,
            "expected reset + 2 guarded + 1 on_progress changed()"
        );
    }

    fn pending_favorite_add_ops(count: usize) -> Value {
        json!((0..count)
            .map(|index| json!({
                "id": format!("op-{index}"),
                "kind": "favorite-add",
                "folderId": Value::Null,
                "workId": format!("work-{index}"),
                "title": format!("作品 {index}"),
            }))
            .collect::<Vec<_>>())
    }

    fn auto_preferences(interval_sec: i64) -> Value {
        let mut preferences = mylike_core::AppPreferences::default().to_value();
        preferences["syncFavoritesToCloud"] = json!(true);
        preferences["autoContinueWriteback"] = json!(true);
        preferences["writebackBatchIntervalSec"] = json!(interval_sec);
        preferences
    }

    /// 101 queued `favorite-add` operations: the first batch takes 100 of them
    /// and skips each as `WORK_UNAVAILABLE`, leaving `scopeRemaining = 1`.
    fn seed_pending_writeback(harness: &TestApp) {
        harness.engine.fail(
            Operation::Detail,
            AppError::new("WORK_UNAVAILABLE", "作品不可见"),
        );
        harness
            .store
            .set("favoriteStageLocalFolders", |_| Ok(Value::Null));
        harness
            .store
            .set("favoriteWriteOps", |_| Ok(pending_favorite_add_ops(101)));
        harness
            .store
            .set("favoriteWriteComplete", |_| Ok(Value::Null));
    }

    async fn wait_for_snapshot(app: &Arc<AppState>, predicate: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..2_000 {
            let snapshot = app.snapshot().await.expect("snapshot");
            if predicate(&snapshot) {
                return snapshot;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let last = app.snapshot().await.unwrap_or(Value::Null);
        panic!("snapshot condition not reached; last={last}");
    }

    #[tokio::test]
    async fn writeback_auto_waiting_recomputes_estimated_finish_at() {
        let harness = build();
        let app = harness.app.clone();
        harness
            .engine
            .reply(Operation::SelfProfile, identity_reply());
        seed_pending_writeback(&harness);
        // Each skipped operation advances the manual clock by 100ms before the
        // progress callback runs, so the shared per-op estimate settles at 100.
        let clock = harness.clock.clone();
        harness.store.set("favoriteWriteComplete", move |_| {
            clock.advance(100);
            Ok(Value::Null)
        });
        let preferences = auto_preferences(45);
        harness
            .store
            .set("appPreferences", move |_| Ok(preferences.clone()));

        let started = app
            .handle_favorite_sync_auto_start(&json!({
                "accountId": ACCOUNT,
                "folderIds": [],
                "includeDefault": true,
            }))
            .await
            .unwrap();
        assert_eq!(started["started"], true);

        let snapshot = wait_for_snapshot(&app, |snapshot| {
            snapshot["favoriteSync"]["phase"] == "waiting"
        })
        .await;
        let progress = &snapshot["favoriteSync"];
        let next_batch_at = progress["nextBatchAt"].as_i64().expect("nextBatchAt");
        let estimated = progress["estimatedFinishAt"]
            .as_i64()
            .expect("waiting phase must publish estimatedFinishAt");
        let scope_remaining = progress["scopeRemaining"].as_i64().unwrap();
        assert_eq!(scope_remaining, 1);
        let interval_ms = 45_000i64;
        let per_op_ms = 100i64;
        let expected = next_batch_at
            + scope_remaining * per_op_ms
            + (((scope_remaining + 99) / 100) - 1).max(0) * interval_ms;
        assert_eq!(estimated, expected);

        app.handle_favorite_sync_stop().await.unwrap();
        harness.clock.advance(interval_ms);
        wait_for_snapshot(&app, |snapshot| snapshot["favoriteSync"].is_null()).await;
    }

    #[tokio::test]
    async fn writeback_auto_records_failed_when_app_preferences_read_fails() {
        let harness = build();
        let app = harness.app.clone();
        harness
            .engine
            .reply(Operation::SelfProfile, identity_reply());
        seed_pending_writeback(&harness);
        let preferences = auto_preferences(45);
        let reads = Arc::new(AtomicUsize::new(0));
        let counter = reads.clone();
        harness.store.set("appPreferences", move |_| {
            // 1: auto start guard, 2: prepare_favorite_writeback, 3+: loop.
            let index = counter.fetch_add(1, Ordering::SeqCst) + 1;
            if index <= 2 {
                Ok(preferences.clone())
            } else {
                Err(AppError::new("STORAGE_READ_FAILED", "读取设置失败"))
            }
        });

        app.handle_favorite_sync_auto_start(&json!({
            "accountId": ACCOUNT,
            "folderIds": [],
            "includeDefault": true,
        }))
        .await
        .unwrap();

        let snapshot = wait_for_snapshot(&app, |snapshot| {
            snapshot["favoriteSync"].is_null() && !snapshot["favoriteSyncLast"].is_null()
        })
        .await;
        assert_eq!(snapshot["favoriteSyncLast"]["status"], "failed");
        assert_eq!(snapshot["favoriteSyncLast"]["message"], "读取设置失败");
    }
}
