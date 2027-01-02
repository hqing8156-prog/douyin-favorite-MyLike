//! Handlers for settings / data / cache / pickers / update / resources /
//! diagnostics (`application.ts` H, J and K groups).

use crate::progress::{
    folio_progress, sense_voice_progress, update_progress, ResourceDownloadState,
    UpdateDownloadState,
};
use crate::state::AppState;
use mylike_core::AppError;
use mylike_services::cover_cache::{
    clear_cover_cache_files, cover_cache_bytes, migrate_cover_cache, resolve_cover_cache_dir,
};
use mylike_services::folio_resources::{
    download_folio_resources, inspect_folio_resources, resolve_folio_directory, FolioDownloadInput,
    FOLIO_ARCHIVE_SIZE_BYTES,
};
use mylike_services::media_cache::{migrate_media_cache, resolve_media_cache_dir};
use mylike_services::sense_voice_model::{
    download_sense_voice_model, inspect_sense_voice_model, resolve_sense_voice_model_directory,
    SENSE_VOICE_MODEL_SIZE_BYTES,
};
use mylike_services::traits::EventSink;
use mylike_services::update::{
    check_latest_release, download_update_asset, install_update_file, CheckOptions, CmdLauncher,
    Platform, UpdateAssetInput, UpdateInstallKind, PROJECT_RELEASES_URL,
};
use mylike_storage::resolve_backup_dir;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const PROJECT_URL: &str = "https://github.com/hqing8156-prog/douyin-favorite-MyLike";

fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

impl AppState {
    fn user_data(&self) -> &Path {
        &self.config.user_data
    }

    // ------------------------------------------------------------ preferences

    pub(crate) async fn handle_app_preferences(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let previous = self.store.call("appPreferences", json!({}))?;
        let value = self.store.call("appPreferences", input.clone())?;
        let user_data = self.user_data().to_path_buf();

        if text(&value, "coverCachePath") != text(&previous, "coverCachePath") {
            let source = resolve_cover_cache_dir(
                Some(&text(&previous, "coverCachePath")),
                &user_data.to_string_lossy(),
            )
            .to_string_lossy()
            .to_string();
            let destination = resolve_cover_cache_dir(
                Some(&text(&value, "coverCachePath")),
                &user_data.to_string_lossy(),
            )
            .to_string_lossy()
            .to_string();
            let sink = self.sink.clone();
            // `migrateCoverCache(...).then(...)`: fire-and-forget, never block
            // the preference update; only log something actually moved.
            tokio::task::spawn_blocking(move || {
                let moved = migrate_cover_cache(&source, &destination);
                if moved > 0 {
                    sink.log(&format!("[cover] migrated {moved} covers to {destination}"));
                }
            });
        }
        if text(&value, "mediaCachePath") != text(&previous, "mediaCachePath") {
            let source = resolve_media_cache_dir(
                Some(&text(&previous, "mediaCachePath")),
                &user_data.to_string_lossy(),
            )
            .to_string_lossy()
            .to_string();
            let destination = resolve_media_cache_dir(
                Some(&text(&value, "mediaCachePath")),
                &user_data.to_string_lossy(),
            )
            .to_string_lossy()
            .to_string();
            let sink = self.sink.clone();
            tokio::task::spawn_blocking(move || {
                let moved = migrate_media_cache(&source, &destination);
                if moved > 0 {
                    sink.log(&format!(
                        "[media-cache] migrated {moved} works to {destination}"
                    ));
                }
            });
        }
        if text(&value, "backupPath") != text(&previous, "backupPath") {
            let source = resolve_backup_dir(&text(&previous, "backupPath"), &user_data);
            let destination = resolve_backup_dir(&text(&value, "backupPath"), &user_data);
            let sink = self.sink.clone();
            tokio::task::spawn_blocking(move || {
                let moved = migrate_backups(&source, &destination);
                if moved > 0 {
                    sink.log(&format!(
                        "[backup] migrated {moved} backups to {destination}"
                    ));
                }
            });
        }
        if let Some(cache) = &self.media_cache {
            let preferences = mylike_core::AppPreferences::parse(&value)?;
            cache.update_preferences(&preferences);
            let enabled = value["mediaCacheEnabled"].as_bool().unwrap_or(false);
            let limit_changed =
                value["mediaCacheLimitMb"].as_i64() != previous["mediaCacheLimitMb"].as_i64();
            let was_enabled = previous["mediaCacheEnabled"].as_bool().unwrap_or(false);
            if enabled && (limit_changed || !was_enabled) {
                cache.trim(&preferences).await;
            }
        }
        let hide_changed = value["hideUnavailableWorks"].as_bool()
            != previous["hideUnavailableWorks"].as_bool()
            || (value["hideUnavailableWorks"].as_bool().unwrap_or(false)
                && value["hideUnavailableIncludeCovers"].as_bool()
                    != previous["hideUnavailableIncludeCovers"].as_bool());
        if hide_changed {
            self.bump_library_revision();
        }
        self.changed();
        Ok(value)
    }

    pub(crate) async fn handle_check_database(self: &Arc<Self>) -> Result<Value, AppError> {
        self.store.call("checkDatabase", json!({}))
    }

    pub(crate) async fn handle_backup(self: &Arc<Self>) -> Result<Value, AppError> {
        self.store.call("backup", json!({ "reason": "manual" }))
    }

    // -------------------------------------------------------------- data info

    pub(crate) async fn handle_data_info(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input
            .get("accountId")
            .and_then(Value::as_str)
            .map(str::to_string);
        if let Some(account_id) = &account_id {
            self.active(account_id).await?;
        }
        let preferences = self.store.call("appPreferences", json!({}))?;
        let user_data = self.user_data().to_string_lossy().to_string();
        let backups = resolve_backup_dir(&text(&preferences, "backupPath"), self.user_data());
        let mut info = self.maintenance.info(&backups)?;
        let stats = self
            .media_cache
            .as_ref()
            .map(|cache| cache.stats())
            .unwrap_or_else(
                || json!({ "bytes": 0, "works": 0, "videos": 0, "galleries": 0, "texts": 0 }),
            );
        let cover_directory =
            resolve_cover_cache_dir(Some(&text(&preferences, "coverCachePath")), &user_data);
        let unfillable = match &account_id {
            Some(account_id) => self
                .store
                .call("unfillableLikes", json!({ "accountId": account_id }))?,
            None => json!(0),
        };
        if let Value::Object(map) = &mut info {
            map.insert(
                "coverCacheBytes".into(),
                json!(cover_cache_bytes(&cover_directory)),
            );
            map.insert("unfillableLikes".into(), unfillable);
            let mut media = stats;
            if let Value::Object(media) = &mut media {
                media.insert(
                    "folder".into(),
                    json!(resolve_media_cache_dir(
                        Some(&text(&preferences, "mediaCachePath")),
                        &user_data
                    )
                    .to_string_lossy()),
                );
                media.insert(
                    "limitBytes".into(),
                    json!(preferences["mediaCacheLimitMb"].as_i64().unwrap_or(0) * 1024 * 1024),
                );
            }
            map.insert("mediaCache".into(), media);
        }
        Ok(info)
    }

    pub(crate) async fn handle_open_data_folder(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let target = input["target"].as_str().unwrap_or("data");
        let user_data = self.user_data().to_path_buf();
        if target == "data" {
            self.maintenance.open(&user_data.to_string_lossy())?;
            return Ok(Value::Null);
        }
        if target == "logs" {
            self.maintenance
                .open(&user_data.join("logs").to_string_lossy())?;
            return Ok(Value::Null);
        }
        let preferences = self.store.call("appPreferences", json!({}))?;
        let backups = resolve_backup_dir(&text(&preferences, "backupPath"), &user_data);
        self.maintenance.open(&backups)?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_open_cache_folder(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let preferences = self.store.call("appPreferences", json!({}))?;
        let user_data = self.user_data().to_string_lossy().to_string();
        let folder = if input["kind"].as_str() == Some("cover") {
            resolve_cover_cache_dir(Some(&text(&preferences, "coverCachePath")), &user_data)
        } else {
            resolve_media_cache_dir(Some(&text(&preferences, "mediaCachePath")), &user_data)
        };
        std::fs::create_dir_all(&folder)
            .map_err(|_| AppError::new("OPEN_FOLDER_FAILED", "无法打开缓存目录，请稍后重试。"))?;
        self.os
            .open_path(&folder.to_string_lossy())
            .map_err(|_| AppError::new("OPEN_FOLDER_FAILED", "无法打开缓存目录，请稍后重试。"))?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_open_download_folder(self: &Arc<Self>) -> Result<Value, AppError> {
        let preferences = self.store.call("appPreferences", json!({}))?;
        let configured = text(&preferences, "downloadPath");
        let folder: PathBuf = if configured.trim().is_empty() {
            self.config.downloads_dir.join("MyLike")
        } else {
            PathBuf::from(configured)
        };
        std::fs::create_dir_all(&folder).map_err(|_| {
            AppError::new("OPEN_FOLDER_FAILED", "无法打开视频下载目录，请稍后重试。")
        })?;
        self.os.open_path(&folder.to_string_lossy()).map_err(|_| {
            AppError::new("OPEN_FOLDER_FAILED", "无法打开视频下载目录，请稍后重试。")
        })?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_open_log_file(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.maintenance
            .open_log(input["name"].as_str().unwrap_or(""))?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_pick_directory(
        self: &Arc<Self>,
        title: &str,
    ) -> Result<Value, AppError> {
        Ok(self
            .os
            .pick_directory(title)?
            .map(Value::String)
            .unwrap_or(Value::Null))
    }

    pub(crate) async fn handle_clear_cover_cache(self: &Arc<Self>) -> Result<Value, AppError> {
        let preferences = self.store.call("appPreferences", json!({}))?;
        let directory = resolve_cover_cache_dir(
            Some(&text(&preferences, "coverCachePath")),
            &self.user_data().to_string_lossy(),
        );
        clear_cover_cache_files(&directory);
        self.store.call("clearUnavailableCovers", Value::Null)?;
        self.library_changed();
        Ok(Value::Null)
    }

    pub(crate) async fn handle_clear_media_cache(self: &Arc<Self>) -> Result<Value, AppError> {
        if let Some(cache) = &self.media_cache {
            cache.clear();
        }
        self.changed();
        Ok(Value::Null)
    }

    // --------------------------------------------------------- model / reader

    async fn sense_voice_status(&self) -> Result<Value, AppError> {
        let preferences = self.store.call("appPreferences", json!({}))?;
        let directory = resolve_sense_voice_model_directory(
            &text(&preferences, "senseVoiceModelPath"),
            self.user_data(),
        );
        let inspection = inspect_sense_voice_model(&directory).await;
        Ok(json!({
            "directory": directory.to_string_lossy(),
            "installed": inspection.installed,
            "missing": inspection.missing,
            "sizeBytes": SENSE_VOICE_MODEL_SIZE_BYTES,
        }))
    }

    pub(crate) async fn handle_sense_voice_status(self: &Arc<Self>) -> Result<Value, AppError> {
        self.sense_voice_status().await
    }

    pub(crate) async fn handle_download_sense_voice(self: &Arc<Self>) -> Result<Value, AppError> {
        if self.with_state(|state| state.sense_voice_running) {
            return Ok(Value::Null);
        }
        let status = self.sense_voice_status().await?;
        if status["installed"].as_bool().unwrap_or(false) {
            return Ok(Value::Null);
        }
        let directory = PathBuf::from(text(&status, "directory"));
        let total = SENSE_VOICE_MODEL_SIZE_BYTES;
        self.with_state(|state| state.sense_voice_running = true);
        let emitter = self.progress.clone();
        emitter.sense_voice(&sense_voice_progress(
            ResourceDownloadState::Downloading,
            0,
            total,
            None,
        ));
        let app = self.clone();
        tokio::spawn(async move {
            let report = {
                let emitter = emitter.clone();
                Arc::new(move |received: u64, total_bytes: u64| {
                    emitter.sense_voice(&sense_voice_progress(
                        ResourceDownloadState::Downloading,
                        received,
                        total_bytes,
                        None,
                    ));
                })
            };
            let http = app.http.clone();
            match download_sense_voice_model(http.as_ref(), &directory, report).await {
                Ok(()) => {
                    let installed = inspect_sense_voice_model(&directory).await;
                    if installed.installed {
                        emitter.sense_voice(&sense_voice_progress(
                            ResourceDownloadState::Done,
                            total,
                            total,
                            None,
                        ));
                        app.changed();
                    } else {
                        emitter.sense_voice(&sense_voice_progress(
                            ResourceDownloadState::Failed,
                            0,
                            total,
                            Some(format!(
                                "模型文件不完整：缺少 {}",
                                installed.missing.join("、")
                            )),
                        ));
                    }
                }
                Err(error) => {
                    emitter.sense_voice(&sense_voice_progress(
                        ResourceDownloadState::Failed,
                        0,
                        total,
                        Some(format!("模型下载失败：{}", error.message)),
                    ));
                }
            }
            app.with_state(|state| state.sense_voice_running = false);
        });
        Ok(Value::Null)
    }

    async fn folio_status(&self) -> Result<Value, AppError> {
        let preferences = self.store.call("appPreferences", json!({}))?;
        let directory = resolve_folio_directory(&text(&preferences, "folioPath"), self.user_data());
        let inspection = inspect_folio_resources(&directory).await;
        Ok(json!({
            "directory": directory.to_string_lossy(),
            "installed": inspection.installed,
            "missing": inspection.missing,
            "sizeBytes": FOLIO_ARCHIVE_SIZE_BYTES,
            "bundled": (self.config.bundled_folio)(),
        }))
    }

    pub(crate) async fn handle_folio_status(self: &Arc<Self>) -> Result<Value, AppError> {
        self.folio_status().await
    }

    pub(crate) async fn handle_download_folio(self: &Arc<Self>) -> Result<Value, AppError> {
        if self.with_state(|state| state.folio_running) {
            return Ok(Value::Null);
        }
        let status = self.folio_status().await?;
        if status["installed"].as_bool().unwrap_or(false) {
            return Ok(Value::Null);
        }
        let directory = PathBuf::from(text(&status, "directory"));
        let total = FOLIO_ARCHIVE_SIZE_BYTES;
        self.with_state(|state| state.folio_running = true);
        let emitter = self.progress.clone();
        emitter.folio(&folio_progress(
            ResourceDownloadState::Downloading,
            0,
            total,
            None,
        ));
        let app = self.clone();
        tokio::spawn(async move {
            let report = {
                let emitter = emitter.clone();
                Arc::new(move |received: u64, total_bytes: u64| {
                    emitter.folio(&folio_progress(
                        ResourceDownloadState::Downloading,
                        received,
                        total_bytes,
                        None,
                    ));
                })
            };
            let http = app.http.clone();
            let input = FolioDownloadInput {
                directory: &directory,
                sources: None,
                archive_sha256: None,
                archive_size_bytes: None,
            };
            match download_folio_resources(http.as_ref(), input, report).await {
                Ok(()) => {
                    let installed = inspect_folio_resources(&directory).await;
                    if installed.installed {
                        emitter.folio(&folio_progress(
                            ResourceDownloadState::Done,
                            total,
                            total,
                            None,
                        ));
                        app.changed();
                    } else {
                        emitter.folio(&folio_progress(
                            ResourceDownloadState::Failed,
                            0,
                            total,
                            Some(format!(
                                "资源文件不完整：缺少 {}",
                                installed.missing.join("、")
                            )),
                        ));
                    }
                }
                Err(error) => {
                    emitter.folio(&folio_progress(
                        ResourceDownloadState::Failed,
                        0,
                        total,
                        Some(format!("Folio 资源下载失败：{}", error.message)),
                    ));
                }
            }
            app.with_state(|state| state.folio_running = false);
        });
        Ok(Value::Null)
    }

    // ------------------------------------------------------------------ update

    /// `checkUpdate(silent)` — coalesced, never throws on a network failure
    /// unless the caller asked for a loud check.
    pub(crate) async fn handle_check_update(
        self: &Arc<Self>,
        silent: bool,
    ) -> Result<Value, AppError> {
        let before = self.with_state(|state| state.update_check_generation);
        let _guard = self.update_lock.lock().await;
        let after = self.with_state(|state| state.update_check_generation);
        if after != before {
            if let Some(info) = self.with_state(|state| state.update_info.clone()) {
                return Ok(info);
            }
        }
        let info = check_latest_release(
            &self.config.version,
            self.http.as_ref(),
            self.clock.as_ref(),
            CheckOptions::default(),
        )
        .await;
        let value = serde_json::to_value(&info).unwrap_or(Value::Null);
        let has_error = info.error.is_some();
        self.with_state(|state| {
            state.update_info = Some(value.clone());
            state.update_check_generation += 1;
        });
        self.changed();
        if has_error && !silent {
            return Err(AppError::new(
                "UPDATE_CHECK_FAILED",
                info.error.clone().unwrap_or_default(),
            ));
        }
        Ok(value)
    }

    /// Shell hook: the silent check a packaged build runs a few seconds after
    /// startup (`service.checkUpdate(true)`); network failures stay quiet.
    pub async fn check_update_silent(self: &Arc<Self>) -> Result<Value, AppError> {
        self.handle_check_update(true).await
    }

    pub(crate) async fn handle_download_update(self: &Arc<Self>) -> Result<Value, AppError> {
        if self.with_state(|state| state.update_download_running) {
            return Ok(Value::Null);
        }
        let update = self
            .with_state(|state| state.update_info.clone())
            .ok_or_else(|| AppError::new("UPDATE_UNAVAILABLE", "当前没有可下载的更新。"))?;
        let asset_name = update["assetName"].as_str().unwrap_or("").to_string();
        let asset_url = update["assetUrl"].as_str().unwrap_or("").to_string();
        if !update["available"].as_bool().unwrap_or(false)
            || asset_name.is_empty()
            || asset_url.is_empty()
        {
            return Err(AppError::new(
                "UPDATE_UNAVAILABLE",
                "当前没有可下载的更新。",
            ));
        }
        let install_kind: UpdateInstallKind = serde_json::from_value(update["installKind"].clone())
            .map_err(|_| AppError::new("UPDATE_UNAVAILABLE", "当前没有可下载的更新。"))?;
        let asset_size = update["assetSize"].as_i64().map(|size| size as u64);
        self.with_state(|state| state.update_download_running = true);
        let emitter = self.progress.clone();
        let report = {
            let emitter = emitter.clone();
            let asset_name = asset_name.clone();
            Arc::new(
                move |state: UpdateDownloadState,
                      received: u64,
                      total: Option<u64>,
                      message: Option<String>| {
                    emitter.update(&update_progress(
                        state,
                        &asset_name,
                        received,
                        total,
                        message,
                    ));
                },
            )
        };
        report(UpdateDownloadState::Downloading, 0, asset_size, None);

        let app = self.clone();
        let user_agent = format!("MyLike/{}", self.config.version);
        tokio::spawn(async move {
            let outcome: Result<(), String> = async {
                let mut target_directory = app.user_data().join("updates");
                if install_kind == UpdateInstallKind::Archive {
                    let preferences = app
                        .store
                        .call("appPreferences", json!({}))
                        .map_err(|error| error.message)?;
                    let configured = text(&preferences, "downloadPath");
                    target_directory = if configured.trim().is_empty() {
                        app.config.downloads_dir.join("MyLike")
                    } else {
                        PathBuf::from(configured)
                    };
                }
                let progress = {
                    let report = report.clone();
                    Arc::new(move |received: u64, total: Option<u64>| {
                        report(UpdateDownloadState::Downloading, received, total, None);
                    })
                };
                let http = app.http.clone();
                let asset = download_update_asset(
                    http.as_ref(),
                    UpdateAssetInput {
                        asset_name: &asset_name,
                        asset_url: &asset_url,
                        target_directory: &target_directory,
                        size: asset_size,
                        user_agent: &user_agent,
                    },
                    progress,
                )
                .await
                .map_err(|error| error.message)?;
                report(
                    UpdateDownloadState::Installing,
                    asset.size,
                    Some(asset.size),
                    None,
                );
                let portable_directory = std::env::var("PORTABLE_EXECUTABLE_DIR")
                    .ok()
                    .filter(|value| !value.is_empty())
                    .map(PathBuf::from);
                let quit = app.config.quit.clone();
                let quit: Box<dyn Fn() + Send + Sync> = Box::new(move || quit());
                let installed = install_update_file(
                    install_kind,
                    &asset.path,
                    &asset_name,
                    portable_directory.as_deref(),
                    Platform::Win32,
                    &CmdLauncher,
                    quit.as_ref(),
                )
                .await
                .map_err(|error| error.message)?;
                if installed.kind == "downloaded" {
                    report(
                        UpdateDownloadState::Done,
                        asset.size,
                        Some(asset.size),
                        Some(format!(
                            "新版本已下载到 {}，请解压后替换当前程序文件夹。",
                            installed.path.display()
                        )),
                    );
                    // `shell.showItemInFolder`: reveal the archive in its
                    // folder instead of executing/opening the zip itself.
                    let _ = app.os.reveal_in_folder(&installed.path.to_string_lossy());
                }
                Ok(())
            }
            .await;
            if let Err(message) = outcome {
                report(
                    UpdateDownloadState::Failed,
                    0,
                    asset_size,
                    Some(format!("更新下载失败：{message}")),
                );
            }
            app.with_state(|state| state.update_download_running = false);
        });
        Ok(Value::Null)
    }

    // ------------------------------------------------------ window / system

    pub(crate) async fn handle_theme(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        self.store.call(
            "setting",
            json!({ "key": "theme", "value": input["theme"] }),
        )?;
        self.changed();
        Ok(Value::Null)
    }

    pub(crate) async fn handle_window_presentation(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.with_state(|state| state.player_visible = input["player"].as_bool().unwrap_or(false));
        self.changed();
        Ok(Value::Null)
    }

    /// Title-bar colour the shell should apply (`applyAppearance`).
    pub fn appearance(&self, theme: &str) -> String {
        let light = theme == "light";
        let player = self.with_state(|state| state.player_visible);
        match (player, light) {
            (true, true) => "#d1d4db".to_string(),
            (true, false) => "#1d1d23".to_string(),
            (false, true) => "#eef0f4".to_string(),
            (false, false) => "#101014".to_string(),
        }
    }

    pub(crate) async fn handle_diagnostics(self: &Arc<Self>) -> Result<Value, AppError> {
        let sqlite = self.store.call("sqliteVersion", Value::Null)?;
        Ok(json!({
            "electron": self.config.runtime.shell,
            "chromium": self.config.runtime.webview,
            "node": self.config.runtime.runtime,
            "sqlite": sqlite,
            "packaged": self.config.packaged,
            "processes": [],
        }))
    }

    pub(crate) async fn handle_copy_diagnostics(self: &Arc<Self>) -> Result<Value, AppError> {
        let diagnostic = self.handle_diagnostics().await?;
        let payload = json!({
            "application": "MyLike",
            "version": self.config.version,
            "platform": node_platform(std::env::consts::OS),
            "arch": node_arch(std::env::consts::ARCH),
            "runtime": diagnostic,
        });
        self.os
            .write_clipboard(&serde_json::to_string_pretty(&payload).unwrap_or_default())?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_copy_text(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        self.os
            .write_clipboard(input["text"].as_str().unwrap_or(""))?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_open_project(self: &Arc<Self>) -> Result<Value, AppError> {
        self.os.open_url(PROJECT_URL).map_err(|_| {
            AppError::new(
                "OPEN_BROWSER_FAILED",
                "无法打开系统默认浏览器，请检查默认浏览器设置后重试。",
            )
        })?;
        Ok(Value::Null)
    }

    pub(crate) async fn handle_open_releases(self: &Arc<Self>) -> Result<Value, AppError> {
        self.os.open_url(PROJECT_RELEASES_URL).map_err(|_| {
            AppError::new(
                "OPEN_BROWSER_FAILED",
                "无法打开系统默认浏览器，请稍后重试。",
            )
        })?;
        Ok(Value::Null)
    }

    /// `openExternalUrl`: open a link found in a work (article body or
    /// caption) in the system browser. Only http/https targets are accepted;
    /// the input validator rejects anything else before this runs.
    pub(crate) async fn handle_open_external_url(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let url = text(input, "url");
        if !crate::validate::is_external_url(&url) {
            return Err(AppError::new("INVALID_INPUT", "操作参数无效。"));
        }
        self.os.open_url(&url).map_err(|_| {
            AppError::new(
                "OPEN_BROWSER_FAILED",
                "无法打开链接，请检查默认浏览器设置后重试。",
            )
        })?;
        Ok(Value::Null)
    }
}

/// `process.platform` value expected by the desktop spec: this app only ships
/// for Windows, where Node reports `"win32"` (Rust's `std::env::consts::OS`
/// says `"windows"`).
fn node_platform(rust_os: &str) -> &str {
    match rust_os {
        "windows" => "win32",
        other => other,
    }
}

/// `process.arch` value expected by the desktop spec (Node naming instead of
/// Rust's `std::env::consts::ARCH` names). Unknown values pass through as-is.
fn node_arch(rust_arch: &str) -> &str {
    match rust_arch {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" | "i686" => "ia32",
        other => other,
    }
}

/// `migrateBackups` (`src/main/backup-dir.ts`): move `*.sqlite` files, never
/// overwriting an existing destination file.
fn migrate_backups(source: &str, destination: &str) -> usize {
    if Path::new(source) == Path::new(destination) {
        return 0;
    }
    let Ok(entries) = std::fs::read_dir(source) else {
        return 0;
    };
    let names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .filter(|name| name.ends_with(".sqlite"))
        .collect();
    if names.is_empty() {
        return 0;
    }
    if std::fs::create_dir_all(destination).is_err() {
        return 0;
    }
    let mut moved = 0usize;
    for name in names {
        let from = Path::new(source).join(&name);
        let to = Path::new(destination).join(&name);
        if to.exists() {
            continue;
        }
        if std::fs::rename(&from, &to).is_ok() {
            moved += 1;
            continue;
        }
        if std::fs::copy(&from, &to).is_ok() && std::fs::remove_file(&from).is_ok() {
            moved += 1;
        }
    }
    moved
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::progress::{
        FolioDownloadProgress, SenseVoiceDownloadProgress, UpdateDownloadProgress,
    };

    #[test]
    fn node_platform_maps_windows_to_win32() {
        assert_eq!(node_platform("windows"), "win32");
        assert_eq!(node_platform("linux"), "linux");
        assert_eq!(node_platform("macos"), "macos");
    }

    #[test]
    fn node_arch_maps_rust_arch_names_to_node_names() {
        assert_eq!(node_arch("x86_64"), "x64");
        assert_eq!(node_arch("aarch64"), "arm64");
        assert_eq!(node_arch("x86"), "ia32");
        assert_eq!(node_arch("i686"), "ia32");
        assert_eq!(node_arch("riscv64"), "riscv64");
    }

    #[tokio::test]
    async fn copy_diagnostics_reports_node_platform_and_arch() {
        let harness = crate::testing::build();
        harness.app.handle_copy_diagnostics().await.unwrap();
        let clipboard = harness.os.clipboard.lock().unwrap().clone();
        assert_eq!(clipboard.len(), 1, "clipboard should be written once");
        let payload: Value = serde_json::from_str(&clipboard[0]).unwrap();
        assert_eq!(payload["application"], "MyLike");
        assert_eq!(payload["platform"], "win32");
        assert_eq!(payload["arch"], node_arch(std::env::consts::ARCH));
        #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
        assert_eq!(payload["arch"], "x64");
        assert!(payload["version"].is_string());
        assert_eq!(payload["runtime"]["sqlite"], "3.55.0");
        assert!(payload["runtime"].get("processes").is_some());
    }

    /// In-memory `appPreferences` store: empty input reads, `preferences`
    /// patch merges and returns the full value (like the storage layer).
    fn install_preferences_store(harness: &crate::testing::TestApp) {
        let state = Arc::new(std::sync::Mutex::new(
            mylike_core::AppPreferences::default().to_value(),
        ));
        harness.store.set("appPreferences", move |input| {
            let mut current = state.lock().unwrap();
            if let Some(patch) = input.get("preferences").and_then(Value::as_object) {
                if let Some(target) = current.as_object_mut() {
                    for (key, value) in patch {
                        target.insert(key.clone(), value.clone());
                    }
                }
            }
            Ok(current.clone())
        });
    }

    #[tokio::test]
    async fn cover_cache_migration_with_nothing_to_move_does_not_log() {
        let harness = crate::testing::build();
        install_preferences_store(&harness);
        std::fs::create_dir_all(harness.user_data.path().join("covers")).unwrap();
        let destination = tempfile::tempdir().unwrap();
        let destination_value = destination.path().to_string_lossy().to_string();
        let returned = harness
            .app
            .handle_app_preferences(&json!({
                "preferences": { "coverCachePath": destination_value }
            }))
            .await
            .unwrap();
        assert_eq!(returned["coverCachePath"], destination_value);
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        let logs = harness.sink.logs();
        assert!(
            logs.iter().all(|line| !line.contains("[cover] migrated")),
            "moved==0 must not write a migrated log line: {logs:?}"
        );
    }

    #[tokio::test]
    async fn cover_cache_migration_runs_in_background_and_logs_moved_count() {
        let harness = crate::testing::build();
        install_preferences_store(&harness);
        let source = harness.user_data.path().join("covers");
        std::fs::create_dir_all(&source).unwrap();
        const COUNT: usize = 2000;
        for index in 0..COUNT {
            std::fs::write(source.join(format!("{index:064x}.jpg")), b"cover").unwrap();
        }
        let destination = tempfile::tempdir().unwrap();
        let destination_value = destination.path().to_string_lossy().to_string();
        let returned = harness
            .app
            .handle_app_preferences(&json!({
                "preferences": { "coverCachePath": destination_value }
            }))
            .await
            .unwrap();
        assert_eq!(returned["coverCachePath"], destination_value);
        // The command must not wait for the migration: when it returns the
        // destination is not fully populated yet.
        let moved_at_return = std::fs::read_dir(destination.path())
            .map(|entries| entries.count())
            .unwrap_or(0);
        assert!(
            moved_at_return < COUNT,
            "appPreferences blocked on migration: {moved_at_return}/{COUNT} already moved"
        );
        // The background task finishes the move and then logs it.
        let expected = format!("[cover] migrated {COUNT} covers to {destination_value}");
        let mut logged = false;
        for _ in 0..500 {
            if harness.sink.logs().iter().any(|line| line == &expected) {
                logged = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(logged, "expected {expected:?} in {:?}", harness.sink.logs());
        assert_eq!(
            std::fs::read_dir(destination.path()).unwrap().count(),
            COUNT
        );
        assert_eq!(std::fs::read_dir(&source).unwrap().count(), 0);
    }

    #[test]
    fn backup_migration_never_overwrites_an_existing_file() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        std::fs::write(source.path().join("a.sqlite"), b"a").unwrap();
        std::fs::write(source.path().join("b.sqlite"), b"b").unwrap();
        std::fs::write(source.path().join("note.txt"), b"n").unwrap();
        std::fs::write(destination.path().join("b.sqlite"), b"existing").unwrap();
        let moved = migrate_backups(
            &source.path().to_string_lossy(),
            &destination.path().to_string_lossy(),
        );
        assert_eq!(moved, 1);
        assert!(destination.path().join("a.sqlite").exists());
        assert_eq!(
            std::fs::read(destination.path().join("b.sqlite")).unwrap(),
            b"existing"
        );
        assert!(source.path().join("b.sqlite").exists());
        assert!(source.path().join("note.txt").exists());
        // Same directory is a no-op.
        assert_eq!(
            migrate_backups(
                &source.path().to_string_lossy(),
                &source.path().to_string_lossy()
            ),
            0
        );
    }

    #[tokio::test]
    async fn open_external_url_opens_work_links_in_the_browser() {
        let harness = crate::testing::build();
        harness
            .app
            .dispatch(
                "openExternalUrl",
                json!({ "url": "https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html" }),
            )
            .await
            .unwrap();
        assert_eq!(
            harness.os.urls.lock().unwrap().clone(),
            vec!["https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html"]
        );

        // Non-http(s) links never reach the shell.
        let rejected = harness
            .app
            .dispatch("openExternalUrl", json!({ "url": "javascript:alert(1)" }))
            .await
            .expect_err("must reject non-http schemes");
        assert_eq!(rejected.code(), "INVALID_INPUT");
        assert_eq!(
            harness.os.urls.lock().unwrap().len(),
            1,
            "rejected link must not be opened"
        );
    }

    #[test]
    fn progress_dtos_are_the_ones_the_emitter_publishes() {
        let value = serde_json::to_value(update_progress(
            UpdateDownloadState::Installing,
            "MyLike-1.0.0-win-x64-setup.exe",
            10,
            Some(10),
            None,
        ))
        .unwrap();
        assert_eq!(value["state"], "installing");
        let _: UpdateDownloadProgress = serde_json::from_value(value).unwrap();
        let sense: SenseVoiceDownloadProgress = serde_json::from_value(
            serde_json::to_value(sense_voice_progress(
                ResourceDownloadState::Done,
                1,
                2,
                None,
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(sense.total_bytes, 2);
        let folio: FolioDownloadProgress = serde_json::from_value(
            serde_json::to_value(folio_progress(ResourceDownloadState::Failed, 0, 5, None))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(folio.received_bytes, 0);
    }

    /// Archive updates only download: `shell.showItemInFolder` must reveal the
    /// zip in Explorer (never execute/open it), and the done message stays.
    #[tokio::test]
    async fn archive_update_done_reveals_the_file_instead_of_opening_it() {
        use crate::progress::UPDATE_PROGRESS;
        use mylike_services::traits::HttpResponse;

        let harness = crate::testing::build();
        let asset_name = "MyLike-2.4.0-win-x64.zip";
        harness.app.with_state(|state| {
            state.update_info = Some(json!({
                "current": "2.3.2",
                "latest": "2.4.0",
                "available": true,
                "url": PROJECT_URL,
                "assetName": asset_name,
                "assetUrl": "https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/download/v2.4.0/MyLike-2.4.0-win-x64.zip",
                "assetSize": 5,
                "installKind": "archive",
                "checkedAt": 1,
                "error": null
            }));
        });
        harness.http.on(HttpResponse {
            status: 200,
            content_type: Some("application/zip".to_string()),
            headers: Vec::new(),
            body: b"zip!!".to_vec(),
        });

        harness.app.handle_download_update().await.unwrap();
        let mut finished = false;
        for _ in 0..500 {
            if !harness
                .app
                .with_state(|state| state.update_download_running)
            {
                finished = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(finished, "update download task did not finish");

        let expected = harness
            .user_data
            .path()
            .join("downloads")
            .join("MyLike")
            .join(asset_name);
        let expected = expected.to_string_lossy().to_string();
        assert!(
            std::path::Path::new(&expected).exists(),
            "archive was not saved"
        );
        assert_eq!(
            harness.os.revealed.lock().unwrap().clone(),
            vec![expected.clone()],
            "archive completion must reveal the archive in its folder"
        );
        assert!(
            harness.os.opened.lock().unwrap().is_empty(),
            "archive completion must not open/execute the zip via open_path"
        );

        let done = harness
            .sink
            .emitted()
            .into_iter()
            .filter(|(channel, _)| channel == UPDATE_PROGRESS)
            .map(|(_, payload)| payload)
            .find(|payload| payload["state"] == "done")
            .expect("done progress event");
        assert_eq!(
            done["message"],
            format!("新版本已下载到 {expected}，请解压后替换当前程序文件夹。")
        );
        assert_eq!(done["assetName"], asset_name);
    }
}
