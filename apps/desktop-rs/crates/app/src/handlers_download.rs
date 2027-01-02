//! The four download commands (`index.ts` special cases). They run **before**
//! the global gates, exactly like the TypeScript entry.

use crate::error::CommandError;
use crate::progress::single_download_progress;
use crate::state::AppState;
use mylike_core::AppError;
use mylike_services::download::{
    ByteProgressFn, DownloadImageInput, DownloadService, DownloadVideoInput, DownloadWorkInput,
    GalleryLayout, MediaType,
};
use serde_json::{json, Value};
use std::sync::Arc;

impl AppState {
    pub(crate) async fn execute_download(
        self: &Arc<Self>,
        command: &str,
        input: Value,
    ) -> Result<Value, CommandError> {
        match command {
            "downloadVideo" => self
                .download_video(&input)
                .await
                .map_err(CommandError::from),
            "downloadWork" => self.download_work(&input).await.map_err(CommandError::from),
            "setDownloadTaskPaused" => {
                let task_id = input["taskId"].as_str().unwrap_or("").to_string();
                let paused = input["paused"].as_bool().unwrap_or(false);
                let token = self
                    .downloads
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&task_id)
                    .cloned();
                if let Some(token) = token {
                    if paused {
                        token.pause();
                    } else {
                        token.resume();
                    }
                }
                Ok(Value::Null)
            }
            "cancelDownloadTask" => {
                let task_id = input["taskId"].as_str().unwrap_or("").to_string();
                let token = self
                    .downloads
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&task_id);
                if let Some(token) = token {
                    token.resume();
                    token.cancel();
                }
                Ok(Value::Null)
            }
            other => {
                debug_assert!(false, "{other} is not a download command");
                Err(CommandError::invalid_command())
            }
        }
    }

    async fn download_video(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let work_id = input["workId"].as_str().unwrap_or("").to_string();
        let emitter = self.progress.clone();
        let report: ByteProgressFn = {
            let account_id = account_id.clone();
            let work_id = work_id.clone();
            Arc::new(move |received: u64, total: Option<u64>| {
                emitter.download(single_download_progress(
                    &account_id,
                    &work_id,
                    received,
                    total,
                ));
            })
        };
        let request = DownloadVideoInput {
            account_id,
            work_id,
            title: input["title"].as_str().unwrap_or("").to_string(),
            url: input["url"].as_str().unwrap_or("").to_string(),
            folder: None,
        };
        let result = self
            .download
            .download_video(&request, None, Some(report))
            .await?;
        Ok(json!({ "fileName": result.file_name }))
    }

    async fn download_work(self: &Arc<Self>, input: &Value) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or("").to_string();
        let work_id = input["workId"].as_str().unwrap_or("").to_string();
        let task_id = input
            .get("taskId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let token = task_id.as_ref().map(|id| self.download_token(id));
        if let Some(token) = &token {
            if token.is_cancelled() {
                return Err(AppError::new("DOWNLOAD_CANCELLED", "下载已终止。"));
            }
        }
        let media_type = match input["mediaType"].as_str() {
            Some("gallery") => MediaType::Gallery,
            Some("text") => MediaType::Text,
            _ => MediaType::Video,
        };
        let gallery_layout = match input.get("galleryLayout").and_then(Value::as_str) {
            Some("flat") => Some(GalleryLayout::Flat),
            Some("folder") => Some(GalleryLayout::Folder),
            _ => None,
        };
        let videos: Vec<String> = input["videos"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let images: Vec<DownloadImageInput> = input["images"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .map(|item| DownloadImageInput {
                        url: item["url"].as_str().unwrap_or("").to_string(),
                        live_url: item
                            .get("liveUrl")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    })
                    .collect()
            })
            .unwrap_or_default();
        let request = DownloadWorkInput {
            account_id: account_id.clone(),
            work_id: work_id.clone(),
            media_type,
            title: input["title"].as_str().unwrap_or("").to_string(),
            author: input["author"].as_str().unwrap_or("").to_string(),
            published_at: input["publishedAt"].as_i64().unwrap_or(0),
            caption: input["caption"].as_str().unwrap_or("").to_string(),
            videos,
            images,
            folder: input
                .get("folder")
                .and_then(Value::as_str)
                .map(str::to_string),
            gallery_layout,
        };
        let emitter: mylike_services::download::DownloadProgressFn =
            self.download.progress_emitter(&account_id, &work_id);
        let result = self
            .download
            .download_work(&request, token, Some(emitter))
            .await;
        if let Some(task_id) = &task_id {
            self.forget_download(task_id);
        }
        let result = result?;
        Ok(json!({ "fileNames": result.file_names }))
    }
}

/// Keeps the `DownloadService` type in scope for the module docs.
#[allow(dead_code)]
type _Service = DownloadService;
