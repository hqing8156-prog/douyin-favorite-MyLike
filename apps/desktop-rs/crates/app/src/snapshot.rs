//! `Application.snapshot()` (`application.ts:422-495`).
//!
//! Every field of the `Snapshot` interface is present on every call — the
//! TypeScript object literal always sets the optional keys, so `null` / `[]`
//! is the contract, not an omitted key. `tests/snapshot_contract.rs` pins it.

use crate::recovery::{checkpoint_progress, cover_refresh_progress, MaintenanceKind};
use crate::state::AppState;
use mylike_core::AppError;
use serde_json::{json, Map, Value};
use std::sync::Arc;

impl AppState {
    /// The full first-screen payload.
    pub async fn snapshot(self: &Arc<Self>) -> Result<Value, AppError> {
        let data = self.store.call("snapshot", json!({}))?;
        let active_account_id = data["activeAccountId"].as_str().map(str::to_string);
        let active = active_account_id.as_deref();
        let favorite_write_pending = data["favoriteWritePending"].clone();
        let theme = data["theme"].as_str().unwrap_or("dark");

        let (cover_live, cover_live_account, cover_running, cover_running_account) = self
            .with_state(|state| {
                (
                    state.cover_refresh_task.clone(),
                    state
                        .cover_refresh_task
                        .as_ref()
                        .and_then(|task| task["accountId"].as_str().map(str::to_string)),
                    state.cover_refresh.running,
                    state.cover_refresh.account_id.clone(),
                )
            });
        let cover_refresh = cover_refresh_progress(
            active,
            cover_live.as_ref(),
            cover_live_account.as_deref(),
            cover_running,
            cover_running_account.as_deref(),
            &data["coverRefreshCheckpoint"],
        );

        let live = |kind: MaintenanceKind| -> Option<Value> {
            self.with_state(|state| match kind {
                MaintenanceKind::Duration => state.duration_refresh.progress.clone(),
                MaintenanceKind::AuthorId => state.author_id_refresh.progress.clone(),
                MaintenanceKind::Unavailable => state.unavailable_refresh.progress.clone(),
                MaintenanceKind::TailCheck => state.tail_check.progress.clone(),
                MaintenanceKind::Cover => None,
            })
        };

        let mut out = Map::new();
        out.insert(
            "update".into(),
            self.with_state(|state| state.update_info.clone())
                .unwrap_or(Value::Null),
        );
        out.insert("accounts".into(), data["accounts"].clone());
        out.insert("coverRefresh".into(), cover_refresh);
        out.insert(
            "durationRefresh".into(),
            checkpoint_progress(
                MaintenanceKind::Duration,
                active,
                live(MaintenanceKind::Duration).as_ref(),
                &data["durationRefreshCheckpoint"],
            ),
        );
        out.insert(
            "authorIdRefresh".into(),
            checkpoint_progress(
                MaintenanceKind::AuthorId,
                active,
                live(MaintenanceKind::AuthorId).as_ref(),
                &data["authorIdRefreshCheckpoint"],
            ),
        );
        out.insert(
            "authorIdRefreshStats".into(),
            data["authorIdRefreshStats"].clone(),
        );
        out.insert(
            "unavailableRefresh".into(),
            checkpoint_progress(
                MaintenanceKind::Unavailable,
                active,
                live(MaintenanceKind::Unavailable).as_ref(),
                &data["unavailableRefreshCheckpoint"],
            ),
        );
        out.insert(
            "unavailableRefreshStats".into(),
            data["unavailableRefreshStats"].clone(),
        );
        out.insert(
            "tailCheck".into(),
            checkpoint_progress(
                MaintenanceKind::TailCheck,
                active,
                live(MaintenanceKind::TailCheck).as_ref(),
                &data["tailCheckCheckpoint"],
            ),
        );
        out.insert("tailCheckStats".into(), data["tailCheckStats"].clone());
        out.insert(
            "favoriteWritePending".into(),
            favorite_write_pending.clone(),
        );

        let favorite_sync = self.with_state(|state| {
            state
                .favorite_sync
                .as_ref()
                .filter(|sync| Some(sync.account_id.as_str()) == active)
                .map(|sync| {
                    let mut progress = sync.progress.clone();
                    if let Value::Object(map) = &mut progress {
                        map.insert("remaining".into(), favorite_write_pending.clone());
                        map.insert("startedAt".into(), json!(sync.started_at));
                    }
                    progress
                })
        });
        out.insert("favoriteSync".into(), favorite_sync.unwrap_or(Value::Null));

        let favorite_sync_last = self.with_state(|state| {
            state
                .favorite_sync_last
                .as_ref()
                .filter(|last| last["accountId"].as_str() == active)
                .map(|last| {
                    json!({
                        "status": last["status"],
                        "message": last["message"],
                        "at": last["at"],
                    })
                })
        });
        out.insert(
            "favoriteSyncLast".into(),
            favorite_sync_last.unwrap_or(Value::Null),
        );

        out.insert(
            "aiClassification".into(),
            self.with_state(|state| state.ai_classification.clone())
                .map(|progress| serde_json::to_value(progress).unwrap_or(Value::Null))
                .unwrap_or(Value::Null),
        );
        out.insert(
            "aiPendingAssignments".into(),
            data["aiAssignmentStats"].clone(),
        );

        let drawer_import = self.with_state(|state| {
            state
                .drawer_import
                .as_ref()
                .filter(|import| Some(import.progress.account_id.as_str()) == active)
                .map(|import| {
                    let progress = &import.progress;
                    json!({
                        "id": progress.id,
                        "accountId": progress.account_id,
                        "mode": progress.mode,
                        "phase": progress.phase,
                        "page": progress.page,
                        "imported": progress.imported,
                        "skipped": progress.skipped,
                        "title": progress.title,
                        "drawerId": progress.drawer_id,
                        "message": progress.message,
                        "batch": progress.batch,
                        "failures": progress.failures.clone().unwrap_or_default(),
                    })
                })
        });
        out.insert("drawerImport".into(), drawer_import.unwrap_or(Value::Null));

        out.insert(
            "activeAccountId".into(),
            active_account_id
                .as_ref()
                .map(|id| json!(id))
                .unwrap_or(Value::Null),
        );
        out.insert(
            "theme".into(),
            json!(if theme == "light" { "light" } else { "dark" }),
        );
        let engine = self.engine.snapshot();
        out.insert(
            "engine".into(),
            serde_json::to_value(&engine).unwrap_or(Value::Null),
        );
        let authentication = self
            .authentication()
            .and_then(|authentication| authentication.snapshot())
            .and_then(|snapshot| serde_json::to_value(snapshot).ok())
            .unwrap_or(Value::Null);
        out.insert("authentication".into(), authentication);
        out.insert(
            "health".into(),
            match active {
                Some(account_id) => self.health_snapshot(account_id),
                None => Value::Null,
            },
        );
        out.insert("busy".into(), json!(self.busy()));
        out.insert("collection".into(), data["collection"].clone());
        out.insert(
            "recovery".into(),
            match active {
                Some(account_id) => {
                    serde_json::to_value(self.engine.recovery(account_id)).unwrap_or(json!([]))
                }
                None => json!([]),
            },
        );
        let access_checks = self.with_state(|state| {
            state
                .access_checks
                .values()
                .filter(|item| Some(item.account_id.as_str()) == active)
                .map(|item| {
                    json!({
                        "accountId": item.account_id,
                        "operation": item.operation,
                        "at": item.at,
                    })
                })
                .collect::<Vec<_>>()
        });
        out.insert("accessChecks".into(), Value::Array(access_checks));
        out.insert(
            "collectionActivity".into(),
            self.collection
                .activity()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        out.insert("collectionProgress".into(), self.collection.progress());
        out.insert("unlike".into(), data["unlikeTask"].clone());
        out.insert("favorites".into(), data["favoritesTask"].clone());
        out.insert(
            "favoritesActivity".into(),
            self.favorites
                .activity()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        out.insert("favoritesUpdate".into(), data["favoritesUpdate"].clone());
        out.insert("libraryRevision".into(), json!(self.library_revision()));
        out.insert("playback".into(), data["queueState"].clone());
        out.insert(
            "playbackPreferences".into(),
            data["playbackPreferences"].clone(),
        );
        out.insert("appPreferences".into(), data["appPreferences"].clone());
        out.insert("version".into(), json!(self.config.version));
        Ok(Value::Object(out))
    }
}

/// Field names of the `Snapshot` interface, in declaration order.
pub const SNAPSHOT_FIELDS: &[&str] = &[
    "update",
    "accounts",
    "coverRefresh",
    "durationRefresh",
    "authorIdRefresh",
    "authorIdRefreshStats",
    "unavailableRefresh",
    "unavailableRefreshStats",
    "tailCheck",
    "tailCheckStats",
    "favoriteWritePending",
    "favoriteSync",
    "favoriteSyncLast",
    "aiClassification",
    "aiPendingAssignments",
    "drawerImport",
    "activeAccountId",
    "theme",
    "engine",
    "authentication",
    "health",
    "busy",
    "collection",
    "recovery",
    "accessChecks",
    "collectionActivity",
    "collectionProgress",
    "unlike",
    "favorites",
    "favoritesActivity",
    "favoritesUpdate",
    "libraryRevision",
    "playback",
    "playbackPreferences",
    "appPreferences",
    "version",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_field_list_has_no_duplicates() {
        let mut seen = std::collections::BTreeSet::new();
        for field in SNAPSHOT_FIELDS {
            assert!(seen.insert(*field), "duplicate snapshot field {field}");
        }
        assert_eq!(SNAPSHOT_FIELDS.len(), 36);
    }
}
