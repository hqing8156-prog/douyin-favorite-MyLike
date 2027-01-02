//! The request entry (`src/main/index.ts:1306-1384` + `application.ts:3190-3289`).
//!
//! Fixed order (`command-map.md` §1.3):
//! 1. command whitelist → `INVALID_COMMAND`;
//! 2. zod-equivalent input validation → `INVALID_INPUT` (no field details);
//! 3. the four download commands are special-cased **before** the gates;
//! 4. global gates: `CLOSING` → `allowAttention` → `dismissAttention` →
//!    `accountAction` (7 read-only commands) → `unlike.running` (35 commands);
//! 5. dispatch to the handler;
//! 6. `{ok:true,data}` / `publicError` normalization.
//!
//! Step 1 of the TypeScript entry (`FORBIDDEN`, "is this the trusted main
//! frame?") stays in `src-tauri`: it needs the window label, which this crate
//! deliberately does not know about.

use crate::commands::{
    is_command, is_download_command, not_ported_message, ACCOUNT_ACTION_BUSY_MESSAGE,
    ACCOUNT_ACTION_READONLY, ALLOW_ATTENTION, CLOSING_MESSAGE, RESUME_CONTROLS, UNLIKE_BLOCKED,
    UNLIKE_BUSY_MESSAGE,
};
use crate::error::{error_envelope, ok_envelope, CommandError};
use crate::state::AppState;
use crate::validate::validate;
use mylike_core::AppError;
use mylike_services::traits::EventSink;
use serde_json::Value;
use std::sync::Arc;

impl AppState {
    /// `dispatch(command, input) -> Result<Value, CommandError>`.
    pub async fn dispatch(
        self: &Arc<Self>,
        command: &str,
        input: Value,
    ) -> Result<Value, CommandError> {
        // 2. whitelist
        if !is_command(command) {
            return Err(CommandError::invalid_command());
        }
        // 3. validation — the handler receives the normalized object
        let parsed = validate(command, &input).map_err(|_| CommandError::invalid_input())?;
        // 4. download special cases never reach the global gates
        if is_download_command(command) {
            return self.execute_download(command, parsed).await;
        }
        // 5. global gates
        self.apply_gates(command, &parsed)?;
        // 6. dispatch
        self.execute(command, parsed).await
    }

    /// Boxed re-entry for handlers that call back into the dispatcher
    /// (`collectionAction` does, exactly like the TS `this.execute(...)`).
    pub(crate) fn dispatch_boxed(
        self: &Arc<Self>,
        command: &str,
        input: Value,
    ) -> crate::BoxFuture<'static, Result<Value, CommandError>> {
        let app = self.clone();
        let command = command.to_string();
        Box::pin(async move { app.dispatch(&command, input).await })
    }

    /// The transport envelope the injected `window.mylike.invoke` expects.
    pub async fn invoke(self: &Arc<Self>, command: &str, input: Value) -> Value {
        match self.dispatch(command, input).await {
            Ok(data) => ok_envelope(data),
            Err(error) => {
                if let Some(diagnostic) = error.diagnostic() {
                    self.sink.log(&format!(
                        "[MyLike] command {command} failed: {} ({diagnostic})",
                        error.code()
                    ));
                }
                error_envelope(&error)
            }
        }
    }

    /// `Application.execute`'s prologue.
    fn apply_gates(&self, command: &str, input: &Value) -> Result<(), CommandError> {
        if self.closing() {
            return Err(CommandError::App(AppError::new("CLOSING", CLOSING_MESSAGE)));
        }
        let action = input.get("action").and_then(Value::as_str);
        if ALLOW_ATTENTION.contains(&command)
            || (RESUME_CONTROLS.contains(&command) && action == Some("resume"))
        {
            self.engine.allow_attention();
        }
        if RESUME_CONTROLS.contains(&command) && action == Some("stop") {
            let account_id = input.get("accountId").and_then(Value::as_str);
            let interacting = self
                .authentication()
                .and_then(|authentication| authentication.snapshot())
                .map(|snapshot| snapshot.account_id);
            if let (Some(account_id), Some(interacting)) = (account_id, interacting) {
                if interacting == account_id {
                    self.engine.dismiss_attention(account_id);
                }
            }
        }
        if self.account_action() && !ACCOUNT_ACTION_READONLY.contains(&command) {
            return Err(CommandError::App(AppError::new(
                "BUSY",
                ACCOUNT_ACTION_BUSY_MESSAGE,
            )));
        }
        if self.unlike.running() && UNLIKE_BLOCKED.contains(&command) {
            return Err(CommandError::App(AppError::new(
                "BUSY",
                UNLIKE_BUSY_MESSAGE,
            )));
        }
        Ok(())
    }

    async fn execute(self: &Arc<Self>, command: &str, input: Value) -> Result<Value, CommandError> {
        // Commands whose service module is not ported yet still passed the
        // whitelist, the validation and the gates — they answer with an
        // explicit error instead of `INVALID_COMMAND`.
        if let Some(message) = not_ported_message(command) {
            return Err(CommandError::not_implemented(message));
        }
        let result = match command {
            // ---- A. accounts & connection --------------------------------
            "checkHealth" => self.handle_check_health(&input).await,
            "createAccount" => self.handle_create_account(&input).await,
            "switchAccount" => self.handle_switch_account(&input).await,
            "renameAccount" => self.handle_rename_account(&input).await,
            "logoutAccount" => self.handle_logout_account(&input).await,
            "removeAccount" => self.handle_remove_account(&input).await,
            "login" => self.handle_login(&input).await,
            "probe" => self.handle_probe(&input).await,
            "releaseEngine" => self.handle_release_engine().await,
            "stopRequest" => self.handle_stop_request().await,
            "clearCache" => self.handle_clear_cache(&input).await,
            "openAuthorProfile" => self.handle_open_author_profile(&input).await,
            "collectionAction" => self.handle_collection_action(&input).await,

            // ---- B. collection / favourites / un-like --------------------
            "collectionStart" => self.handle_collection_start(&input).await,
            "collectionControl" => self.handle_collection_control(&input).await,
            "collectPage" => self.handle_collect_page(&input).await,
            "runtimeEvents" => self.handle_runtime_events(&input).await,
            "favoritesStart" => self.handle_favorites_start(&input).await,
            "favoritesProbe" => self.handle_favorites_probe(&input).await,
            "favoritesControl" => self.handle_favorites_control(&input).await,
            "unlikeStart" => self.handle_unlike_start(&input).await,
            "unlikeControl" => self.handle_unlike_control(&input).await,
            "unlikeItems" => self.handle_unlike_read(command, &input).await,
            "unlikeHistory" => self.handle_unlike_read(command, &input).await,
            "unlikeVerify" => self.handle_unlike_verify(&input).await,

            // ---- C. folders / drawers / local media ----------------------
            "favoriteFolders" => self.handle_favorite_read("favoriteFolders", &input).await,
            "favoriteFolderMemberships" => {
                self.handle_favorite_read("favoriteFolderMemberships", &input)
                    .await
            }
            "favoriteFolderWorkIds" => {
                self.handle_favorite_read("favoriteFolderWorkIds", &input)
                    .await
            }
            "favoriteWritebackPending" => {
                self.handle_favorite_read("favoriteWritebackPending", &input)
                    .await
            }
            "favoriteStatus" => self.handle_favorite_read("favoriteStatus", &input).await,
            "favoriteDrawers" => self.handle_favorite_drawers(&input).await,
            "favoriteFoldersRefresh" => self.handle_favorite_folders_refresh(&input).await,
            "favoriteFoldersReconcile" => self.handle_favorite_folders_reconcile(&input).await,
            "favoriteFolderDiff" => self.handle_favorite_folder_diff(&input).await,
            "favoriteFolderRemoveWorks" => self.handle_favorite_folder_remove_works(&input).await,
            "favoriteFolderMoveWorks" => self.handle_favorite_folder_move_works(&input).await,
            "favoriteFolderUpdateWorks" => self.handle_favorite_folder_update_works(&input).await,
            "favoriteFolderAddWorks" => self.handle_favorite_folder_add_works(&input).await,
            "favoriteFolderCreateLocal" => self.handle_favorite_folder_create_local(&input).await,
            "favoriteFolderEditLocal" => self.handle_favorite_folder_edit_local(&input).await,
            "favoriteFolderDeleteLocal" => self.handle_favorite_folder_delete_local(&input).await,
            "favoriteFolderRenameCloud" => self.handle_favorite_folder_rename_cloud(&input).await,
            "favoriteFolderDeleteCloud" => self.handle_favorite_folder_delete_cloud(&input).await,
            "favoriteDrawerCreate" => self.handle_favorite_drawer_create(&input).await,
            "favoriteDrawerDelete" => self.handle_favorite_drawer_delete(&input).await,
            "favoriteDrawerRename" => self.handle_favorite_drawer_rename(&input).await,
            "favoriteDrawerAddFolders" => self.handle_favorite_drawer_folders(&input, true).await,
            "favoriteDrawerRemoveFolders" => {
                self.handle_favorite_drawer_folders(&input, false).await
            }
            "favoriteDrawerImport" => self.handle_favorite_drawer_import(&input).await,
            "favoriteMixesList" => self.handle_favorite_mixes_list(&input).await,
            "favoriteDrawerImportBatch" => self.handle_favorite_drawer_import_batch(&input).await,
            "favoriteDrawerImportDismiss" => {
                self.handle_favorite_drawer_import_dismiss(&input).await
            }
            "favoriteDrawerImportCancel" => self.handle_favorite_drawer_import_cancel(&input).await,
            "favoriteDrawerImportLocal" => self.handle_favorite_drawer_import_local(&input).await,
            "favoriteDrawerUpdateLocal" => self.handle_favorite_drawer_update_local(&input).await,
            "favoriteDrawerUpdateCollection" => {
                self.handle_favorite_drawer_update_collection(&input).await
            }
            "favoriteLocalMediaRemoveWorks" => {
                self.handle_favorite_local_media_remove_works(&input).await
            }
            "localWorkDuration" => self.handle_local_work_duration(&input).await,
            "localWorkMedia" => self.handle_local_work_media(&input).await,

            // ---- D. writeback --------------------------------------------
            "favoriteSyncToCloud" => self.handle_favorite_sync_to_cloud(&input).await,
            "favoriteSyncAutoStart" => self.handle_favorite_sync_auto_start(&input).await,
            "favoriteSyncStop" => self.handle_favorite_sync_stop().await,

            // ---- E. favourite editor -------------------------------------
            "favoriteEditor" => self.handle_favorite_editor(&input).await,
            "favoriteSave" => self.handle_favorite_save(&input).await,
            "favoriteCreateFolder" => self.handle_favorite_create_folder(&input).await,

            // ---- F. library / playback -----------------------------------
            "query" => self.handle_query(&input).await,
            "libraryOverview" => self.handle_library_overview(&input).await,
            "matchingIds" => self.handle_matching_ids(&input).await,
            "deleteLocal" => self.handle_delete_local(&input).await,
            "queueCreate" | "queueMode" | "queueResume" | "queueMove" | "queueProgress"
            | "queueEnd" | "queueReplay" | "queueDismiss" => {
                self.handle_queue_write(command, &input).await
            }
            "queueItems" => self.handle_queue_items(&input).await,
            "cancelMedia" => self.handle_cancel_media(&input).await,
            "playbackPreferences" => self.handle_playback_preferences(&input).await,
            "media" => self.handle_media(&input).await,
            "transcribeVideo" => self.handle_transcribe_video(&input).await,
            "comments" => self.handle_comments(&input).await,
            "danmaku" => self.handle_danmaku(&input).await,

            // ---- G. AI classification / metadata maintenance -------------
            "aiClassifyFavorites" => self.handle_ai_classify(&input).await,
            "aiSuggestFolders" => self.handle_ai_suggest(&input).await,
            "aiResumeClassification" => self.handle_ai_resume(&input).await,
            "aiImportClassificationLog" => self.handle_ai_import(&input).await,
            "aiTestConnection" => self.handle_ai_test_connection(&input).await,
            "fetchMissingCovers" => self.handle_fetch_missing_covers(&input).await,
            "stopMissingCovers" => self.handle_stop_maintenance(&input, "cover").await,
            "syncVideoDurations" => self.handle_sync_video_durations(&input).await,
            "stopVideoDurationSync" => self.handle_stop_maintenance(&input, "duration").await,
            "syncMissingAuthorIds" => self.handle_sync_missing_author_ids(&input).await,
            "stopMissingAuthorIds" => self.handle_stop_maintenance(&input, "authorId").await,
            "refreshUnavailable" => self.handle_refresh_unavailable(&input).await,
            "stopUnavailableRefresh" => self.handle_stop_maintenance(&input, "unavailable").await,
            "startTailCheck" => self.handle_start_tail_check(&input).await,
            "stopTailCheck" => self.handle_stop_maintenance(&input, "tail").await,

            // ---- H. settings / data / cache ------------------------------
            "snapshot" => self.snapshot().await,
            "appPreferences" => self.handle_app_preferences(&input).await,
            "checkDatabase" => self.handle_check_database().await,
            "backup" => self.handle_backup().await,
            "dataInfo" => self.handle_data_info(&input).await,
            "openDataFolder" => self.handle_open_data_folder(&input).await,
            "openCacheFolder" => self.handle_open_cache_folder(&input).await,
            "openDownloadFolder" => self.handle_open_download_folder().await,
            "openLogFile" => self.handle_open_log_file(&input).await,
            "pickCoverCacheDirectory" => self.handle_pick_directory("选择封面缓存目录").await,
            "pickMediaCacheDirectory" => self.handle_pick_directory("选择媒体缓存目录").await,
            "pickBackupDirectory" => self.handle_pick_directory("选择备份目录").await,
            "pickDownloadDirectory" => self.handle_pick_directory("选择视频下载目录").await,
            "pickSenseVoiceModelDirectory" => {
                self.handle_pick_directory("选择 SenseVoice 模型目录").await
            }
            "pickFolioDirectory" => {
                self.handle_pick_directory("选择 Folio 阅读器资源目录")
                    .await
            }
            "clearCoverCache" => self.handle_clear_cover_cache().await,
            "clearMediaCache" => self.handle_clear_media_cache().await,

            // ---- J. model / reader / update ------------------------------
            "senseVoiceModelStatus" => self.handle_sense_voice_status().await,
            "downloadSenseVoiceModel" => self.handle_download_sense_voice().await,
            "folioResourcesStatus" => self.handle_folio_status().await,
            "downloadFolioResources" => self.handle_download_folio().await,
            "checkUpdate" => self.handle_check_update(false).await,
            "downloadUpdate" => self.handle_download_update().await,

            // ---- K. window / system / diagnostics ------------------------
            "theme" => self.handle_theme(&input).await,
            "windowPresentation" => self.handle_window_presentation(&input).await,
            "diagnostics" => self.handle_diagnostics().await,
            "copyDiagnostics" => self.handle_copy_diagnostics().await,
            "copyText" => self.handle_copy_text(&input).await,
            "openProject" => self.handle_open_project().await,
            "openReleases" => self.handle_open_releases().await,
            "openExternalUrl" => self.handle_open_external_url(&input).await,

            other => {
                debug_assert!(false, "command {other} has no handler");
                Err(AppError::new(
                    "INTERNAL_ERROR",
                    "操作未完成，请重试；本地数据不会因此重置。",
                ))
            }
        };
        result.map_err(CommandError::from)
    }
}
