//! The 134-command whitelist and the three gate tables of
//! `Application.execute` (`src/main/application.ts:3190-3288`).
//!
//! Every list here is transcribed from the TypeScript source; the unit tests at
//! the bottom pin the counts so a future edit cannot silently drop a command.

/// `commands` in `src/shared/contracts.ts`, in declaration order.
pub const COMMANDS: &[&str] = &[
    "snapshot",
    "checkHealth",
    "collectionAction",
    "createAccount",
    "switchAccount",
    "renameAccount",
    "logoutAccount",
    "removeAccount",
    "login",
    "probe",
    "releaseEngine",
    "collectPage",
    "collectionStart",
    "runtimeEvents",
    "favoritesStart",
    "favoritesProbe",
    "favoritesControl",
    "favoriteFolders",
    "favoriteFoldersRefresh",
    "favoriteFoldersReconcile",
    "favoriteFolderMemberships",
    "favoriteFolderWorkIds",
    "favoriteSyncToCloud",
    "favoriteSyncAutoStart",
    "favoriteWritebackPending",
    "favoriteSyncStop",
    "favoriteFolderDiff",
    "favoriteFolderRemoveWorks",
    "favoriteFolderMoveWorks",
    "favoriteFolderUpdateWorks",
    "favoriteFolderAddWorks",
    "favoriteFolderCreateLocal",
    "favoriteFolderEditLocal",
    "favoriteFolderDeleteLocal",
    "favoriteDrawers",
    "favoriteDrawerCreate",
    "favoriteDrawerDelete",
    "favoriteDrawerRename",
    "favoriteDrawerAddFolders",
    "favoriteDrawerRemoveFolders",
    "favoriteDrawerImport",
    "favoriteMixesList",
    "favoriteDrawerImportBatch",
    "favoriteDrawerImportDismiss",
    "favoriteDrawerImportCancel",
    "favoriteDrawerImportLocal",
    "favoriteDrawerUpdateLocal",
    "favoriteLocalMediaRemoveWorks",
    "localWorkDuration",
    "localWorkMedia",
    "favoriteDrawerUpdateCollection",
    "favoriteFolderRenameCloud",
    "favoriteFolderDeleteCloud",
    "favoriteStatus",
    "favoriteEditor",
    "favoriteSave",
    "favoriteCreateFolder",
    "aiClassifyFavorites",
    "aiSuggestFolders",
    "aiResumeClassification",
    "aiImportClassificationLog",
    "fetchMissingCovers",
    "stopMissingCovers",
    "syncVideoDurations",
    "stopVideoDurationSync",
    "syncMissingAuthorIds",
    "stopMissingAuthorIds",
    "refreshUnavailable",
    "stopUnavailableRefresh",
    "startTailCheck",
    "stopTailCheck",
    "aiTestConnection",
    "collectionControl",
    "stopRequest",
    "query",
    "libraryOverview",
    "matchingIds",
    "deleteLocal",
    "unlikeStart",
    "unlikeControl",
    "unlikeItems",
    "unlikeHistory",
    "unlikeVerify",
    "queueCreate",
    "queueMode",
    "queueResume",
    "queueMove",
    "queueProgress",
    "queueEnd",
    "queueReplay",
    "queueDismiss",
    "cancelMedia",
    "queueItems",
    "playbackPreferences",
    "appPreferences",
    "checkDatabase",
    "copyText",
    "openAuthorProfile",
    "copyDiagnostics",
    "openReleases",
    "openExternalUrl",
    "checkUpdate",
    "downloadUpdate",
    "backup",
    "dataInfo",
    "openDataFolder",
    "openCacheFolder",
    "openDownloadFolder",
    "openLogFile",
    "pickCoverCacheDirectory",
    "pickMediaCacheDirectory",
    "pickBackupDirectory",
    "clearCoverCache",
    "clearMediaCache",
    "pickDownloadDirectory",
    "pickSenseVoiceModelDirectory",
    "senseVoiceModelStatus",
    "downloadSenseVoiceModel",
    "pickFolioDirectory",
    "folioResourcesStatus",
    "downloadFolioResources",
    "downloadVideo",
    "downloadWork",
    "setDownloadTaskPaused",
    "cancelDownloadTask",
    "clearCache",
    "media",
    "transcribeVideo",
    "comments",
    "danmaku",
    "theme",
    "windowPresentation",
    "openProject",
    "diagnostics",
];

/// `index.ts` handles these four before `Application.execute`, so they never
/// reach the global gates (`command-map.md` §1.3 step 4).
pub const DOWNLOAD_COMMANDS: &[&str] = &[
    "downloadVideo",
    "downloadWork",
    "setDownloadTaskPaused",
    "cancelDownloadTask",
];

/// Commands that call `engine.allowAttention()` unconditionally (30).
pub const ALLOW_ATTENTION: &[&str] = &[
    "login",
    "probe",
    "collectionStart",
    "favoritesStart",
    "favoritesProbe",
    "unlikeStart",
    "collectPage",
    "favoriteEditor",
    "favoriteSave",
    "favoriteCreateFolder",
    "favoriteFolderEditLocal",
    "favoriteFolderRenameCloud",
    "favoriteFolderDeleteCloud",
    "favoriteFoldersReconcile",
    "favoriteFolderRemoveWorks",
    "favoriteFolderMoveWorks",
    "favoriteFolderUpdateWorks",
    "favoriteFolderAddWorks",
    "aiClassifyFavorites",
    "aiSuggestFolders",
    "aiResumeClassification",
    "aiImportClassificationLog",
    "favoriteFoldersRefresh",
    "favoriteFolderDiff",
    "favoriteSyncToCloud",
    "favoriteSyncAutoStart",
    "favoriteDrawerImport",
    "favoriteMixesList",
    "favoriteDrawerImportBatch",
    "favoriteDrawerUpdateCollection",
];

/// Task-control commands that allow attention only for `action === 'resume'`.
pub const RESUME_CONTROLS: &[&str] = &["collectionControl", "favoritesControl", "unlikeControl"];

/// Read-only commands that stay available while an account action settles.
///
/// NOTE: `command-map.md` §1.3 says "8 个只读命令"; the TypeScript source lists
/// **7** (`application.ts:3236-3245`). The source is authoritative — see
/// `docs/rust-migration/s5-handoff.md` §S5a.
pub const ACCOUNT_ACTION_READONLY: &[&str] = &[
    "snapshot",
    "query",
    "runtimeEvents",
    "diagnostics",
    "dataInfo",
    "theme",
    "windowPresentation",
];

/// Commands refused with `BUSY` while the un-like / un-collect task runs (35).
pub const UNLIKE_BLOCKED: &[&str] = &[
    "createAccount",
    "switchAccount",
    "collectPage",
    "collectionStart",
    "deleteLocal",
    "favoriteEditor",
    "favoriteSave",
    "favoriteCreateFolder",
    "favoriteFolderCreateLocal",
    "favoriteFolderEditLocal",
    "favoriteFolderRenameCloud",
    "favoriteFolderDeleteCloud",
    "favoriteFolderDeleteLocal",
    "favoriteDrawerCreate",
    "favoriteDrawerDelete",
    "favoriteDrawerAddFolders",
    "favoriteDrawerRemoveFolders",
    "favoriteDrawerImport",
    "favoriteMixesList",
    "favoriteDrawerImportBatch",
    "favoriteDrawerImportDismiss",
    "favoriteDrawerUpdateCollection",
    "favoriteFoldersReconcile",
    "favoriteFolderMoveWorks",
    "favoriteFolderUpdateWorks",
    "favoriteFolderAddWorks",
    "aiClassifyFavorites",
    "aiSuggestFolders",
    "aiResumeClassification",
    "aiImportClassificationLog",
    "favoriteFoldersRefresh",
    "favoriteFolderDiff",
    "favoriteSyncToCloud",
    "favoriteSyncAutoStart",
    "unlikeVerify",
];

pub const CLOSING_MESSAGE: &str = "应用正在退出。";
pub const ACCOUNT_ACTION_BUSY_MESSAGE: &str = "账号操作正在收口，请稍候。";
pub const UNLIKE_BUSY_MESSAGE: &str = "请先停止取消点赞或收藏任务，等待当前请求结果保存。";

/// Commands whose service module is not ported yet. They stay in the whitelist
/// and answer with an explicit `NOT_IMPLEMENTED` instead of `INVALID_COMMAND`.
pub const NOT_PORTED: &[(&str, &str)] = &[];

/// The 14 commands with no renderer call site. Their contract stays in the
/// whitelist (`command-map.md` §6.4): dropping them would make old bundles,
/// e2e scripts and dynamic `invoke(command, …)` sites fail with
/// `INVALID_COMMAND`.
pub const NO_RENDER_CALL_SITE: &[&str] = &[
    "probe",
    "releaseEngine",
    "collectPage",
    "favoritesStart",
    "favoritesProbe",
    "favoritesControl",
    "favoriteFoldersRefresh",
    "favoriteFolderMoveWorks",
    "collectionControl",
    "stopRequest",
    "checkDatabase",
    "pickBackupDirectory",
    "downloadVideo",
    "clearCache",
];

pub fn is_command(command: &str) -> bool {
    COMMANDS.contains(&command)
}

pub fn is_download_command(command: &str) -> bool {
    DOWNLOAD_COMMANDS.contains(&command)
}

pub fn not_ported_message(command: &str) -> Option<&'static str> {
    NOT_PORTED
        .iter()
        .find(|(name, _)| *name == command)
        .map(|(_, message)| *message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn whitelist_has_the_134_contract_commands() {
        assert_eq!(COMMANDS.len(), 134);
        let unique: BTreeSet<&&str> = COMMANDS.iter().collect();
        assert_eq!(unique.len(), 134, "duplicate command names");
    }

    #[test]
    fn gate_tables_match_the_typescript_source() {
        assert_eq!(DOWNLOAD_COMMANDS.len(), 4);
        assert_eq!(ALLOW_ATTENTION.len(), 30);
        assert_eq!(RESUME_CONTROLS.len(), 3);
        assert_eq!(ACCOUNT_ACTION_READONLY.len(), 7);
        assert_eq!(UNLIKE_BLOCKED.len(), 35);
        assert!(
            NOT_PORTED.is_empty(),
            "all previously deferred commands are now dispatched"
        );
        assert_eq!(NO_RENDER_CALL_SITE.len(), 14);
    }

    #[test]
    fn every_gated_command_is_in_the_whitelist() {
        for table in [
            DOWNLOAD_COMMANDS,
            ALLOW_ATTENTION,
            RESUME_CONTROLS,
            ACCOUNT_ACTION_READONLY,
            UNLIKE_BLOCKED,
            NO_RENDER_CALL_SITE,
        ] {
            for command in table {
                assert!(is_command(command), "{command} missing from COMMANDS");
            }
        }
        for (command, _) in NOT_PORTED {
            assert!(is_command(command), "{command} missing from COMMANDS");
        }
    }

    #[test]
    fn gate_tables_are_disjoint_where_the_source_is() {
        // The download special cases never reach `Application.execute`.
        for command in DOWNLOAD_COMMANDS {
            assert!(!ALLOW_ATTENTION.contains(command));
            assert!(!UNLIKE_BLOCKED.contains(command));
            assert!(!ACCOUNT_ACTION_READONLY.contains(command));
        }
        // A command that is blocked by `unlike.running` is never a read-only
        // command allowed during an account action.
        for command in UNLIKE_BLOCKED {
            assert!(!ACCOUNT_ACTION_READONLY.contains(command));
        }
    }

    #[test]
    fn unported_commands_are_never_invalid_commands() {
        for (command, message) in NOT_PORTED {
            assert!(is_command(command));
            assert_eq!(not_ported_message(command), Some(*message));
            assert!(!message.is_empty());
        }
        assert!(not_ported_message("snapshot").is_none());
    }
}
