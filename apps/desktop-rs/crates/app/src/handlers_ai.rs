//! G-group AI commands. Inputs have already passed `validate` (zod parity).

use crate::state::AppState;
use mylike_core::AppError;
use mylike_services::ai_classifier::{AiProvider, ApplyOptions, ClassificationOptions};
use serde_json::Value;
use std::sync::Arc;

impl AppState {
    pub(crate) async fn handle_ai_classify(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or_default();
        self.active(account_id).await?;
        self.favorites.pause().await;
        if self.with_state(|state| {
            state
                .ai_classification
                .as_ref()
                .is_some_and(|progress| progress.status == "running")
        }) {
            return Err(AppError::new(
                "BUSY",
                "AI 分类正在运行，请等待当前分类完成。",
            ));
        }
        let options: ClassificationOptions =
            serde_json::from_value(input.clone()).map_err(|_| AppError::invalid_input())?;
        let classifier = self.ai()?.clone();
        let account_id = account_id.to_string();
        self.run_background(&account_id.clone(), move |check| {
            Box::pin(async move {
                classifier
                    .run_classification(&account_id, options, check)
                    .await
            })
        })
        .await
        .map(|result| serde_json::to_value(result).unwrap_or(Value::Null))
    }

    pub(crate) async fn handle_ai_suggest(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or_default();
        self.active(account_id).await?;
        self.favorites.pause().await;
        let classifier = self.ai()?.clone();
        let account_id = account_id.to_string();
        let source = input
            .get("source")
            .and_then(Value::as_str)
            .map(str::to_string);
        self.run(&account_id.clone(), false, move |check| {
            Box::pin(async move {
                classifier
                    .suggest_folder_names(&account_id, source.as_deref(), check)
                    .await
            })
        })
        .await
    }

    pub(crate) async fn handle_ai_resume(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or_default();
        self.active(account_id).await?;
        self.favorites.pause().await;
        let classifier = self.ai()?.clone();
        let account_id = account_id.to_string();
        let source = input["source"].as_str().unwrap_or("favorites").to_string();
        let options = ApplyOptions {
            create_missing_folders: input
                .get("createMissingFolders")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        };
        self.run(&account_id.clone(), false, move |check| {
            Box::pin(async move {
                classifier
                    .resume_classification(&account_id, &source, check, options)
                    .await
            })
        })
        .await
        .map(|result| serde_json::to_value(result).unwrap_or(Value::Null))
    }

    pub(crate) async fn handle_ai_import(
        self: &Arc<Self>,
        input: &Value,
    ) -> Result<Value, AppError> {
        let account_id = input["accountId"].as_str().unwrap_or_default();
        self.active(account_id).await?;
        self.favorites.pause().await;
        let classifier = self.ai()?.clone();
        let account_id = account_id.to_string();
        let source = input["source"].as_str().unwrap_or("favorites").to_string();
        let text = input["text"].as_str().unwrap_or_default().to_string();
        let options = ApplyOptions {
            create_missing_folders: input
                .get("createMissingFolders")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        };
        self.run(&account_id.clone(), false, move |check| {
            Box::pin(async move {
                classifier
                    .import_classification_log(&account_id, &source, &text, check, options)
                    .await
            })
        })
        .await
        .map(|result| serde_json::to_value(result).unwrap_or(Value::Null))
    }

    pub(crate) async fn handle_ai_test_connection(&self, input: &Value) -> Result<Value, AppError> {
        let provider = match input["provider"].as_str() {
            Some("deepseek") => AiProvider::DeepSeek,
            Some("siliconflow") => AiProvider::SiliconFlow,
            _ => return Err(AppError::invalid_input()),
        };
        self.ai()?.test_connection(provider).await?;
        Ok(Value::Null)
    }

    /// Test/shell hook used to verify the exact snapshot row while a fake task
    /// is running, without exposing the internal service graph.
    pub fn set_ai_classification_for_test(
        &self,
        progress: Option<mylike_services::ai_classifier::AiClassificationProgress>,
    ) {
        self.with_state(|state| state.ai_classification = progress);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{build, ACCOUNT};
    use mylike_services::ai_classifier::AiClassificationProgress;
    use serde_json::json;

    #[test]
    fn ai_validation_keeps_zod_defaults_and_limits() {
        let parsed = crate::validate::validate(
            "aiClassifyFavorites",
            &json!({
                "accountId": ACCOUNT, "folderIds": [], "createAiFolders": false, "aiFolderNames": []
            }),
        )
        .unwrap();
        assert_eq!(parsed["onlyUnclassified"], false);
        assert!(crate::validate::validate("aiClassifyFavorites", &json!({
            "accountId": ACCOUNT, "folderIds": ["x", "x"], "createAiFolders": false, "aiFolderNames": []
        })).is_err());
        assert!(crate::validate::validate(
            "aiClassifyFavorites",
            &json!({
                "accountId": ACCOUNT, "folderIds": [], "createAiFolders": true,
                "aiFolderNames": (0..31).map(|_| "name").collect::<Vec<_>>()
            })
        )
        .is_err());
        assert_eq!(
            crate::validate::validate(
                "aiResumeClassification",
                &json!({ "accountId": ACCOUNT, "source": "favorites" })
            )
            .unwrap()["createMissingFolders"],
            true
        );
        assert_eq!(
            crate::validate::validate(
                "aiImportClassificationLog",
                &json!({ "accountId": ACCOUNT, "source": "favorites", "text": "x" })
            )
            .unwrap()["createMissingFolders"],
            true
        );
        assert!(crate::validate::validate(
            "aiImportClassificationLog",
            &json!({ "accountId": ACCOUNT, "source": "favorites", "text": "" })
        )
        .is_err());
        assert!(crate::validate::validate(
            "aiImportClassificationLog",
            &json!({ "accountId": ACCOUNT, "source": "favorites", "text": "x".repeat(4_000_001) })
        )
        .is_err());
        assert!(
            crate::validate::validate("aiTestConnection", &json!({ "provider": "other" })).is_err()
        );
    }

    #[tokio::test]
    async fn all_five_ai_commands_are_dispatched_not_not_implemented() {
        for (command, input) in [
            ("aiTestConnection", json!({ "provider": "deepseek" })),
            ("aiSuggestFolders", json!({ "accountId": ACCOUNT })),
            (
                "aiResumeClassification",
                json!({ "accountId": ACCOUNT, "source": "favorites" }),
            ),
            (
                "aiImportClassificationLog",
                json!({ "accountId": ACCOUNT, "source": "favorites", "text": "作品 1234567890123456789 → 旅行：失败" }),
            ),
            (
                "aiClassifyFavorites",
                json!({ "accountId": ACCOUNT, "folderIds": [], "createAiFolders": false, "aiFolderNames": [] }),
            ),
        ] {
            let harness = build();
            let error = harness.app.dispatch(command, input).await.unwrap_err();
            assert_ne!(error.code(), "NOT_IMPLEMENTED", "{command}");
            assert_eq!(error.code(), "AI_CLIENT_UNAVAILABLE", "{command}");
        }
    }

    #[tokio::test]
    async fn snapshot_keeps_the_ai_classification_contract_shape() {
        let harness = build();
        harness
            .app
            .set_ai_classification_for_test(Some(AiClassificationProgress {
                account_id: ACCOUNT.into(),
                status: "running".into(),
                phase: "调用 AI 分类".into(),
                current: 2,
                total: 5,
                started_at: 123,
                error: None,
            }));
        let snapshot = harness.app.snapshot().await.unwrap();
        assert_eq!(
            snapshot["aiClassification"],
            json!({
                "accountId": ACCOUNT, "status": "running", "phase": "调用 AI 分类",
                "current": 2, "total": 5, "startedAt": 123
            })
        );
        harness.app.set_ai_classification_for_test(None);
        assert_eq!(
            harness.app.snapshot().await.unwrap()["aiClassification"],
            Value::Null
        );
    }
}
