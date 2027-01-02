//! `main/favorite-actions.ts`: the favourite editor, cloud folder maintenance
//! (`collects/maintain` action 0/1/2), folder membership moves, the writeback
//! batch and drawer imports.
//!
//! S4 additions on top of the TS behaviour: **every platform write is confirmed
//! by a read-back** (`verify::write_and_verify`, 8 × 600 ms). `status_code=0`
//! alone is never treated as success (README pitfalls 15/17), the 3002184
//! rename cooldown and 3009006 sensitive-word rejections surface as
//! `API_REJECTED` from the response policy, and every id stays a string so
//! `collects_id` values above 2^53 survive.

use crate::task::CancelToken;
use crate::traits::{Check, Clock, CloudClient, EventSink, Identity, Lane, Store};
use crate::verify::{write_and_verify, VerifyOptions};
use mylike_core::AppError;
use mylike_douyin::mix_link::{parse_mix_link, resolve_mix_short_link, MixLink, ShortLinkFetcher};
use mylike_douyin::{Operation, RequestOptions};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Space between individual platform writes; batch spacing is a separate setting.
pub const WRITEBACK_WRITE_INTERVAL_MS: i64 = 1000;
/// Spacing between collection pages keeps a large import well below write-back rates.
pub const IMPORT_PAGE_INTERVAL_MS: i64 = 800;
/// Bounds a runaway mix cursor to at most 10,000 works before stopping.
pub const MAX_IMPORT_PAGES: usize = 500;
pub const WRITEBACK_BATCH_LIMIT: usize = 100;
pub const WRITEBACK_SESSION_TTL_MS: i64 = 30 * 60_000;

/// Failures that do not prove a write was ignored; a follow-up cloud listing decides.
const UNCONFIRMED_WRITE_CODES: [&str; 6] = [
    "EMPTY_RESPONSE",
    "END_UNCONFIRMED",
    "TIMEOUT",
    "NETWORK_ERROR",
    "API_REJECTED",
    "WRITE_UNCONFIRMED",
];

fn unconfirmed_write(code: &str) -> bool {
    UNCONFIRMED_WRITE_CODES.contains(&code)
}

/// Appends “ (n)” to a drawer title while keeping the dialog's 30-char limit.
fn suffixed_mix_title(base: &str, index: usize) -> String {
    let suffix = format!(" ({index})");
    let keep = 30usize.saturating_sub(suffix.chars().count()).max(1);
    let head: String = base.chars().take(keep).collect();
    format!("{head}{suffix}")
}

fn folder_secret(folder: &Value) -> Result<&'static str, AppError> {
    match folder.get("private") {
        Some(Value::Bool(private)) => Ok(if *private { "1" } else { "0" }),
        _ => Err(AppError::new(
            "FOLDER_CHANGED",
            "无法确认云端收藏夹的隐私状态，请重新核实收藏夹后重试。",
        )),
    }
}

fn string_list(value: &Value, key: &str) -> Vec<String> {
    value[key]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn unique(values: Vec<String>) -> Vec<String> {
    let mut seen = BTreeSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(value.clone()))
        .collect()
}

#[derive(Clone)]
struct Editor {
    scope: Value,
    remote_id: String,
    expires: i64,
    folders: Vec<Value>,
    folder_ids: Vec<String>,
}

#[derive(Clone)]
struct SyncPlan {
    account_id: String,
    scope: String,
    scanned: BTreeSet<String>,
    refreshed_at: i64,
}

#[derive(Default)]
struct State {
    editors: BTreeMap<String, Editor>,
    locked: BTreeSet<String>,
    sync_plan: Option<SyncPlan>,
}

/// Progress of the writeback batch (`favoriteSyncToCloud`).
#[derive(Debug, Clone)]
pub struct WritebackProgress {
    pub phase: &'static str,
    pub current: usize,
    pub total: usize,
    pub scope_remaining: usize,
}

/// Progress of a drawer import (`DRAWER_IMPORT_PROGRESS`).
#[derive(Debug, Clone)]
pub struct DrawerImportProgress {
    pub phase: &'static str,
    pub page: usize,
    pub imported: i64,
    pub skipped: i64,
    pub title: String,
    pub drawer_id: Option<String>,
}

pub type ProgressFn = Arc<dyn Fn(WritebackProgress) + Send + Sync>;
pub type DrawerProgressFn = Arc<dyn Fn(DrawerImportProgress) + Send + Sync>;

pub struct FavoriteActions {
    store: Arc<dyn Store>,
    cloud: Arc<dyn CloudClient>,
    identity: Arc<dyn Identity>,
    sink: Arc<dyn EventSink>,
    lane: Arc<dyn Lane>,
    clock: Arc<dyn Clock>,
    verify: VerifyOptions,
    state: Mutex<State>,
    write_epoch: Arc<AtomicU64>,
    short_link: Option<Arc<dyn ShortLinkFetcher>>,
}

impl FavoriteActions {
    pub fn new(
        store: Arc<dyn Store>,
        cloud: Arc<dyn CloudClient>,
        identity: Arc<dyn Identity>,
        sink: Arc<dyn EventSink>,
        lane: Arc<dyn Lane>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        Self {
            store,
            cloud,
            identity,
            sink,
            lane,
            clock,
            verify: VerifyOptions::default(),
            state: Mutex::new(State::default()),
            write_epoch: Arc::new(AtomicU64::new(0)),
            short_link: None,
        }
    }

    pub fn with_verify(mut self, options: VerifyOptions) -> Self {
        self.verify = options;
        self
    }

    pub fn with_short_link(mut self, fetcher: Arc<dyn ShortLinkFetcher>) -> Self {
        self.short_link = Some(fetcher);
        self
    }

    /// Stops in-flight writes (S5 calls this on `releaseEngine` / quit).
    pub fn idle(&self, stop: bool) {
        if stop {
            self.write_epoch.fetch_add(1, Ordering::SeqCst);
        }
    }

    // ----------------------------------------------------------------- helpers

    async fn request(
        &self,
        account_id: &str,
        operation: Operation,
        parameters: BTreeMap<String, String>,
    ) -> Result<Value, AppError> {
        self.cloud
            .request(account_id, operation, parameters, RequestOptions::default())
            .await
    }

    fn params(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect()
    }

    async fn account_snapshot(&self, account_id: &str) -> Result<Value, AppError> {
        let accounts = self.store.call("accounts", Value::Null)?;
        accounts
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(account_id))
                    .cloned()
            })
            .ok_or_else(|| AppError::new("AUTH_REQUIRED", "请先选择账号。"))
    }

    async fn identity_account(&self, account_id: &str, check: &Check) -> Result<Value, AppError> {
        self.identity.identity(account_id, check.clone()).await
    }

    async fn guard(&self, scope: &Value, check: &Check) -> Result<(), AppError> {
        check.call()?;
        let account_id = scope["accountId"].as_str().unwrap_or("");
        let queue = self
            .store
            .call("queueState", json!({ "accountId": account_id }))?;
        if queue.is_null()
            || queue["queueId"] != scope["queueId"]
            || queue["revision"] != scope["revision"]
            || queue["work"]["id"] != scope["workId"]
        {
            return Err(AppError::new(
                "QUEUE_CHANGED",
                "播放作品已变化，请为当前作品重新打开收藏。",
            ));
        }
        self.store.call(
            "favoriteWriteGuard",
            json!({ "accountId": account_id, "workId": scope["workId"] }),
        )?;
        check.call()
    }

    /// Cloud folder list merged with the local records (hidden folders removed,
    /// locally managed titles preserved).
    async fn folders(
        &self,
        account_id: &str,
        check: &Check,
        remote_id: &str,
    ) -> Result<Vec<Value>, AppError> {
        let local = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let local: Vec<Value> = local.as_array().cloned().unwrap_or_default();
        let mut by_remote: BTreeMap<String, Value> = BTreeMap::new();
        for folder in &local {
            let key = folder["remoteId"]
                .as_str()
                .unwrap_or_else(|| folder["id"].as_str().unwrap_or(""))
                .to_string();
            by_remote.insert(key, folder.clone());
        }
        let hidden: BTreeSet<String> = self
            .store
            .call(
                "favoriteHiddenFolderIds",
                json!({ "accountId": account_id }),
            )?
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let mut result: Vec<Value> = Vec::new();
        let mut seen: BTreeSet<String> = BTreeSet::new();
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut cursor = "0".to_string();
        for _ in 0..100 {
            check.call()?;
            let mut parameters = Self::params(&[("cursor", &cursor), ("count", "20")]);
            if !remote_id.is_empty() {
                parameters.insert("sec_user_id".into(), remote_id.to_string());
            }
            let raw = self
                .request(account_id, Operation::Folders, parameters)
                .await?;
            check.call()?;
            let data = mylike_douyin::parse::parse_favorite_folders(&raw, false)?;
            for folder in data["folders"].as_array().cloned().unwrap_or_default() {
                let remote_folder_id = folder["id"].as_str().unwrap_or("").to_string();
                if hidden.contains(&remote_folder_id) {
                    continue;
                }
                let known = by_remote.get(&remote_folder_id);
                let mut mapped = folder.clone();
                if let Some(known) = known {
                    if known["managedLocally"].as_bool().unwrap_or(false) {
                        mapped["title"] = known["title"].clone();
                    }
                    mapped["id"] = known["id"].clone();
                    mapped["managedLocally"] = known["managedLocally"].clone();
                    mapped["localCount"] = known["localCount"].clone();
                } else {
                    mapped["managedLocally"] = json!(false);
                    mapped["localCount"] = json!(0);
                }
                mapped["remoteId"] = json!(remote_folder_id);
                mapped["localOnly"] = json!(false);
                if seen.insert(mapped["id"].as_str().unwrap_or("").to_string()) {
                    result.push(mapped);
                }
            }
            if !data["hasMore"].as_bool().unwrap_or(false) {
                for folder in local
                    .iter()
                    .filter(|entry| entry["localOnly"].as_bool().unwrap_or(false))
                {
                    if seen.insert(folder["id"].as_str().unwrap_or("").to_string()) {
                        result.push(folder.clone());
                    }
                }
                return Ok(result);
            }
            visited.insert(cursor.clone());
            let next = data["cursor"].as_str().unwrap_or("").to_string();
            if visited.contains(&next) {
                return Err(AppError::new(
                    "CURSOR_STALLED",
                    "收藏夹列表游标重复，请稍后重新读取。",
                ));
            }
            cursor = next;
        }
        Err(AppError::new(
            "TOO_MANY_FOLDERS",
            "收藏夹列表过长，本次未完整读取，未发送收藏请求。",
        ))
    }

    async fn remote_folder_work_ids(
        &self,
        account_id: &str,
        remote_folder_id: &str,
        expected_count: i64,
        check: &Check,
    ) -> Result<BTreeSet<String>, AppError> {
        let mut work_ids: BTreeSet<String> = BTreeSet::new();
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut cursor = "0".to_string();
        for _ in 0..1000 {
            check.call()?;
            if visited.contains(&cursor) {
                return Err(AppError::new(
                    "CURSOR_STALLED",
                    "收藏夹分页游标重复，未继续写回。",
                ));
            }
            visited.insert(cursor.clone());
            let raw = self
                .request(
                    account_id,
                    Operation::FolderItems,
                    Self::params(&[
                        ("collects_id", remote_folder_id),
                        ("cursor", &cursor),
                        ("count", "20"),
                    ]),
                )
                .await?;
            check.call()?;
            let page = mylike_douyin::parse::parse_favorites_page(&raw, false)?;
            if page["skipped"]
                .as_array()
                .map(|a| !a.is_empty())
                .unwrap_or(false)
            {
                return Err(AppError::new(
                    "INVALID_ITEMS",
                    "云端收藏夹包含无法读取的作品，已停止写回以避免遗漏。",
                ));
            }
            for work in page["items"].as_array().cloned().unwrap_or_default() {
                work_ids.insert(work["id"].as_str().unwrap_or("").to_string());
            }
            if !page["hasMore"].as_bool().unwrap_or(false) {
                if work_ids.len() as i64 != expected_count {
                    self.sink.log(&format!(
                        "[writeback] cloud folder={remote_folder_id} reports={expected_count} readable={}",
                        work_ids.len()
                    ));
                }
                return Ok(work_ids);
            }
            cursor = page["cursor"].as_str().unwrap_or("").to_string();
        }
        Err(AppError::new(
            "TOO_MANY_ITEMS",
            "收藏夹分页过多，已停止写回。",
        ))
    }

    /// Read-only cloud listing for the writeback diff; unreadable rows only mark
    /// it incomplete.
    async fn remote_folder_works(
        &self,
        account_id: &str,
        remote_folder_id: &str,
        expected_count: i64,
        check: &Check,
    ) -> Result<(Vec<Value>, bool, i64), AppError> {
        let mut works: BTreeMap<String, Value> = BTreeMap::new();
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut complete = true;
        let mut skipped = 0i64;
        let mut cursor = "0".to_string();
        for _ in 0..1000 {
            check.call()?;
            if visited.contains(&cursor) {
                return Err(AppError::new(
                    "CURSOR_STALLED",
                    "收藏夹分页游标重复，已停止核对。",
                ));
            }
            visited.insert(cursor.clone());
            let raw = self
                .request(
                    account_id,
                    Operation::FolderItems,
                    Self::params(&[
                        ("collects_id", remote_folder_id),
                        ("cursor", &cursor),
                        ("count", "20"),
                    ]),
                )
                .await?;
            check.call()?;
            let page = mylike_douyin::parse::parse_favorites_page(&raw, false)?;
            let page_skipped = page["skipped"].as_array().map(|a| a.len()).unwrap_or(0);
            if page_skipped > 0 {
                complete = false;
                skipped += page_skipped as i64;
            }
            for work in page["items"].as_array().cloned().unwrap_or_default() {
                works.insert(work["id"].as_str().unwrap_or("").to_string(), work);
            }
            if !page["hasMore"].as_bool().unwrap_or(false) {
                let listed: Vec<Value> = works.into_values().collect();
                let complete = complete && listed.len() as i64 == expected_count;
                return Ok((listed, complete, skipped));
            }
            cursor = page["cursor"].as_str().unwrap_or("").to_string();
        }
        Err(AppError::new(
            "TOO_MANY_ITEMS",
            "收藏夹分页过多，已停止核对。",
        ))
    }

    // ------------------------------------------------------------- read-backs

    async fn verify_collected(
        &self,
        account_id: &str,
        work_id: &str,
        expected: bool,
    ) -> Result<u32, AppError> {
        let options = self.verify;
        write_and_verify(
            || async {
                let raw = self
                    .request(
                        account_id,
                        Operation::Detail,
                        Self::params(&[("aweme_id", work_id)]),
                    )
                    .await?;
                let state = mylike_douyin::parse::parse_favorite_state(&raw, work_id)?;
                Ok(state["collected"].as_bool().unwrap_or(false) == expected)
            },
            options,
        )
        .await
    }

    async fn verify_folder_contains(
        &self,
        account_id: &str,
        remote_folder_id: &str,
        work_id: &str,
        expected: bool,
    ) -> Result<u32, AppError> {
        let options = self.verify;
        let check = Check::noop();
        write_and_verify(
            || async {
                let ids = self
                    .remote_folder_work_ids(account_id, remote_folder_id, -1, &check)
                    .await?;
                Ok(ids.contains(work_id) == expected)
            },
            options,
        )
        .await
    }

    async fn verify_folder_listing(
        &self,
        account_id: &str,
        remote_id: &str,
        predicate: impl Fn(&[Value]) -> bool,
    ) -> Result<u32, AppError> {
        let options = self.verify;
        let check = Check::noop();
        write_and_verify(
            || async {
                let folders = self.folders(account_id, &check, remote_id).await?;
                Ok(predicate(&folders))
            },
            options,
        )
        .await
    }

    // ------------------------------------------------------------ public API

    pub async fn refresh_folders(&self, account_id: &str) -> Result<Vec<Value>, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("");
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        self.folders(account_id, &check, remote_id).await
    }

    /// Read-only comparison used by the writeback dialog.
    pub async fn diff_folder(&self, account_id: &str, folder_id: &str) -> Result<Value, AppError> {
        let limit = 2000usize;
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folder = folders
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(folder_id))
                    .cloned()
            })
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "收藏夹已变化，请重新核对。"))?;
        let local = self.store.call(
            "favoriteFolderWorks",
            json!({ "accountId": account_id, "folderId": folder_id }),
        )?;
        let local: Vec<Value> = local.as_array().cloned().unwrap_or_default();
        let base = json!({
            "folderId": folder_id,
            "title": folder["title"],
            "localCount": local.len(),
            "checkedAt": self.clock.now_ms(),
        });
        let local_only = folder["localOnly"].as_bool().unwrap_or(false);
        let remote_folder_id = folder["remoteId"].as_str().map(str::to_string);
        if local_only || remote_folder_id.is_none() {
            let mut out = base.as_object().cloned().unwrap_or_default();
            out.insert("localOnly".into(), json!(true));
            out.insert("complete".into(), json!(true));
            out.insert("skipped".into(), json!(0));
            out.insert("remoteCount".into(), json!(0));
            out.insert(
                "add".into(),
                Value::Array(local.iter().take(limit).cloned().collect()),
            );
            out.insert("remoteOnly".into(), json!([]));
            out.insert("truncated".into(), json!(local.len() > limit));
            return Ok(Value::Object(out));
        }
        let remote_folder_id = remote_folder_id.unwrap();
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("");
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let cloud_folders = self.folders(account_id, &check, remote_id).await?;
        let cloud_folder = cloud_folders
            .iter()
            .find(|entry| entry["remoteId"].as_str() == Some(remote_folder_id.as_str()))
            .cloned()
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "云端收藏夹已变化，请重新核对。"))?;
        let expected_remote_count = cloud_folder["remoteCount"].as_i64().unwrap_or(0);
        let (remote_works, complete, skipped) = self
            .remote_folder_works(account_id, &remote_folder_id, expected_remote_count, &check)
            .await?;
        self.store.call(
            "favoriteFolderSetRemoteCount",
            json!({
                "accountId": account_id,
                "accountRemoteId": remote_id,
                "folderId": folder_id,
                "folderRemoteId": remote_folder_id,
                "remoteCount": expected_remote_count,
                "remoteReadCount": remote_works.len(),
            }),
        )?;
        self.sink.changed(false);
        let local_ids: BTreeSet<String> = local
            .iter()
            .filter_map(|work| work["id"].as_str().map(str::to_string))
            .collect();
        let remote_ids: BTreeSet<String> = remote_works
            .iter()
            .filter_map(|work| work["id"].as_str().map(str::to_string))
            .collect();
        let add: Vec<Value> = local
            .iter()
            .filter(|work| !remote_ids.contains(work["id"].as_str().unwrap_or("")))
            .cloned()
            .collect();
        let remote_only: Vec<Value> = remote_works
            .iter()
            .filter(|work| !local_ids.contains(work["id"].as_str().unwrap_or("")))
            .cloned()
            .collect();
        let mut out = base.as_object().cloned().unwrap_or_default();
        out.insert("localOnly".into(), json!(false));
        out.insert("complete".into(), json!(complete));
        out.insert("skipped".into(), json!(skipped));
        out.insert("remoteCount".into(), json!(remote_works.len()));
        out.insert("expectedRemoteCount".into(), json!(expected_remote_count));
        out.insert(
            "add".into(),
            Value::Array(add.iter().take(limit).cloned().collect()),
        );
        out.insert(
            "remoteOnly".into(),
            Value::Array(remote_only.iter().take(limit).cloned().collect()),
        );
        out.insert(
            "truncated".into(),
            json!(add.len() > limit || remote_only.len() > limit),
        );
        Ok(Value::Object(out))
    }

    /// Opens the favourite editor (`favoriteEditor`).
    pub async fn open(&self, scope: &Value, refresh_folders: bool) -> Result<Value, AppError> {
        let account_id = scope["accountId"].as_str().unwrap_or("").to_string();
        let check = Check::noop();
        let _guard = self.lane.enter(&account_id, false).await?;
        self.guard(scope, &check).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        let sync_to_cloud = preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false);
        let refresh = refresh_folders && sync_to_cloud;
        let account = if refresh {
            self.identity_account(&account_id, &check).await?
        } else {
            self.account_snapshot(&account_id).await?
        };
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if sync_to_cloud && remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        let state = self.store.call(
            "favoriteStatus",
            json!({ "accountId": account_id, "workId": scope["workId"] }),
        )?;
        let folders: Vec<Value> = if refresh {
            self.folders(&account_id, &check, &remote_id).await?
        } else {
            self.store
                .call("favoriteFolders", json!({ "accountId": account_id }))?
                .as_array()
                .cloned()
                .unwrap_or_default()
        };
        let memberships = self.store.call(
            "favoriteFolderMemberships",
            json!({ "accountId": account_id, "workIds": [scope["workId"]] }),
        )?;
        let folder_ids: Vec<String> = memberships
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|entry| entry["folderId"].as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        self.guard(scope, &check).await?;
        let now = self.clock.now_ms();
        let token = mylike_core::uuid_v4();
        {
            let mut state = self.state.lock().unwrap();
            state.editors.retain(|_, editor| {
                editor.expires >= now
                    && editor.scope["accountId"].as_str() != Some(account_id.as_str())
            });
            state.editors.insert(
                token.clone(),
                Editor {
                    scope: scope.clone(),
                    remote_id: remote_id.clone(),
                    expires: now + 10 * 60_000,
                    folders: folders.clone(),
                    folder_ids: folder_ids.clone(),
                },
            );
        }
        let overview = self
            .store
            .call("libraryOverview", json!({ "accountId": account_id }))?;
        Ok(json!({
            "token": token,
            "accountId": account_id,
            "workId": scope["workId"],
            "collected": state["collected"],
            "localCount": overview["favorites"],
            "folders": folders,
            "folderIds": folder_ids,
        }))
    }

    fn editor(&self, account_id: &str, token: &str) -> Result<Editor, AppError> {
        let state = self.state.lock().unwrap();
        let editor = state.editors.get(token).cloned().ok_or_else(|| {
            AppError::new("EDITOR_EXPIRED", "收藏选择已失效，请重新读取后再保存。")
        })?;
        if editor.scope["accountId"].as_str() != Some(account_id)
            || editor.expires < self.clock.now_ms()
        {
            return Err(AppError::new(
                "EDITOR_EXPIRED",
                "收藏选择已失效，请重新读取后再保存。",
            ));
        }
        Ok(editor)
    }

    fn lock_editor(&self, token: &str) -> Result<(), AppError> {
        let mut state = self.state.lock().unwrap();
        if state.locked.contains(token) {
            return Err(AppError::new("BUSY", "收藏操作正在保存，请等待结果。"));
        }
        state.locked.insert(token.to_string());
        Ok(())
    }

    fn unlock_editor(&self, token: &str) {
        self.state.lock().unwrap().locked.remove(token);
    }

    /// `favoriteSave`: collect the work and add/remove folder memberships.
    pub async fn save(
        &self,
        account_id: &str,
        token: &str,
        folder_ids: &[String],
        remove_folder_ids: &[String],
    ) -> Result<Value, AppError> {
        let editor = self.editor(account_id, token)?;
        self.lock_editor(token)?;
        let epoch = self.write_epoch.load(Ordering::SeqCst);
        let epoch_ref = self.write_epoch.clone();
        let check = Check::new(move || {
            if epoch_ref.load(Ordering::SeqCst) != epoch {
                return Err(AppError::new(
                    "CANCELLED",
                    "后续收藏操作已停止，已确认的结果保留。",
                ));
            }
            Ok(())
        });
        let result = self
            .save_inner(
                account_id,
                token,
                &editor,
                folder_ids,
                remove_folder_ids,
                &check,
            )
            .await;
        self.unlock_editor(token);
        self.state.lock().unwrap().editors.remove(token);
        result
    }

    async fn save_inner(
        &self,
        account_id: &str,
        token: &str,
        editor: &Editor,
        folder_ids: &[String],
        remove_folder_ids: &[String],
        check: &Check,
    ) -> Result<Value, AppError> {
        let _guard = self.lane.enter(account_id, false).await?;
        self.guard(&editor.scope, check).await?;
        let preferences = self.store.call("appPreferences", json!({}))?;
        let sync_to_cloud = preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false);
        let known_folders: Option<Vec<Value>> = if sync_to_cloud {
            None
        } else {
            Some(
                self.store
                    .call("favoriteFolders", json!({ "accountId": account_id }))?
                    .as_array()
                    .cloned()
                    .unwrap_or_default(),
            )
        };
        let mut needs_cloud_identity = sync_to_cloud;
        if let Some(known) = &known_folders {
            for id in remove_folder_ids {
                let folder = known
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(id.as_str()));
                let Some(folder) = folder else { continue };
                if folder["remoteId"].as_str().is_none()
                    || folder["localOnly"].as_bool().unwrap_or(false)
                {
                    continue;
                }
                let unsynced = self.store.call(
                    "favoriteFolderUnsyncedWorkIds",
                    json!({ "accountId": account_id, "folderId": folder["id"] }),
                )?;
                let unsynced_ids = string_list(&unsynced, "workIds");
                let unsynced_ids = if unsynced.is_array() {
                    unsynced
                        .as_array()
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| item.as_str().map(str::to_string))
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default()
                } else {
                    unsynced_ids
                };
                let work_id = editor.scope["workId"].as_str().unwrap_or("");
                if !unsynced_ids.iter().any(|id| id == work_id) {
                    needs_cloud_identity = true;
                    break;
                }
            }
        }
        let account = if needs_cloud_identity {
            self.identity_account(account_id, check).await?
        } else {
            self.account_snapshot(account_id).await?
        };
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if sync_to_cloud && remote_id != editor.remote_id {
            return Err(AppError::new(
                "IDENTITY_MISMATCH",
                "当前抖音身份已变化，未发送收藏请求。",
            ));
        }
        if !sync_to_cloud && !editor.remote_id.is_empty() && remote_id != editor.remote_id {
            return Err(AppError::new(
                "IDENTITY_MISMATCH",
                "当前抖音身份已变化，未发送收藏请求。",
            ));
        }

        let work_id = editor.scope["workId"].as_str().unwrap_or("").to_string();
        let (state, state_synced, folders): (Value, bool, Vec<Value>) = if sync_to_cloud {
            let raw = self
                .request(
                    account_id,
                    Operation::Detail,
                    Self::params(&[("aweme_id", &work_id)]),
                )
                .await?;
            let state = mylike_douyin::parse::parse_favorite_state(&raw, &work_id)?;
            let collected = state["collected"].as_bool().unwrap_or(false);
            let folders = self.folders(account_id, check, &remote_id).await?;
            (state, collected, folders)
        } else {
            let queue = self
                .store
                .call("queueState", json!({ "accountId": account_id }))?;
            if queue.is_null()
                || queue["queueId"] != editor.scope["queueId"]
                || queue["work"]["id"] != work_id
            {
                return Err(AppError::new(
                    "QUEUE_CHANGED",
                    "播放作品已变化，请为当前作品重新打开收藏。",
                ));
            }
            let local_status = self.store.call(
                "favoriteStatus",
                json!({ "accountId": account_id, "workId": work_id }),
            )?;
            let state = json!({
                "work": queue["work"],
                "collected": local_status["collected"],
            });
            let folders = known_folders.clone().unwrap_or_default();
            (
                state,
                local_status["synced"].as_bool().unwrap_or(false),
                folders,
            )
        };

        let targets: Vec<Value> = unique(folder_ids.to_vec())
            .into_iter()
            .map(|id| {
                folders
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(id.as_str()))
                    .cloned()
                    .ok_or_else(|| {
                        AppError::new("FOLDER_CHANGED", "所选收藏夹已变化，请重新读取后再保存。")
                    })
            })
            .collect::<Result<_, _>>()?;
        let removals: Vec<Value> = unique(remove_folder_ids.to_vec())
            .into_iter()
            .map(|id| {
                if !editor.folder_ids.contains(&id) {
                    return Err(AppError::new(
                        "INVALID_INPUT",
                        "只能取消当前作品已加入的收藏夹。",
                    ));
                }
                if targets
                    .iter()
                    .any(|folder| folder["id"].as_str() == Some(id.as_str()))
                {
                    return Err(AppError::new(
                        "INVALID_INPUT",
                        "同一收藏夹不能同时加入和移出。",
                    ));
                }
                folders
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(id.as_str()))
                    .cloned()
                    .ok_or_else(|| {
                        AppError::new(
                            "FOLDER_CHANGED",
                            "要移出的收藏夹已变化，请重新读取后再保存。",
                        )
                    })
            })
            .collect::<Result<_, _>>()?;

        let work = state["work"].clone();
        let work_id = work["id"].as_str().unwrap_or("").to_string();
        let mut collected = state["collected"].as_bool().unwrap_or(false);
        let mut folders_added = 0usize;
        let mut folders_removed = 0usize;
        let mut inflight = false;

        let outcome: Result<Value, AppError> = async {
            self.guard(&editor.scope, check).await?;
            if !sync_to_cloud {
                self.store.call(
                    "favoriteConfirm",
                    json!({
                        "accountId": account_id,
                        "remoteId": editor.remote_id,
                        "work": work,
                        "favoriteAddIntent": true,
                        "synced": state_synced,
                    }),
                )?;
                self.sink.changed(false);
                for folder in &targets {
                    self.store.call(
                        "favoriteConfirm",
                        json!({
                            "accountId": account_id,
                            "remoteId": editor.remote_id,
                            "work": work,
                            "folder": folder,
                            "queueWrite": false,
                        }),
                    )?;
                    folders_added += 1;
                    self.sink.changed(false);
                }
                self.remove_memberships(
                    account_id,
                    editor,
                    &removals,
                    &work_id,
                    check,
                    &mut folders_removed,
                )
                .await?;
                return Ok(json!({ "collected": true, "foldersAdded": folders_added }));
            }

            if !collected {
                let aweme_type = state["type"].as_str().ok_or_else(|| {
                    AppError::new("INVALID_RESPONSE", "无法确认作品类型，未发送收藏请求。")
                })?;
                inflight = true;
                let response = self
                    .request(
                        account_id,
                        Operation::FavoriteAdd,
                        Self::params(&[("aweme_id", &work_id), ("aweme_type", aweme_type)]),
                    )
                    .await?;
                mylike_douyin::parse::parse_write_result(&response)?;
                self.verify_collected(account_id, &work_id, true).await?;
                inflight = false;
                collected = true;
            }
            self.store.call(
                "favoriteConfirm",
                json!({
                    "accountId": account_id,
                    "remoteId": editor.remote_id,
                    "work": work,
                    "favoriteAddIntent": !state["collected"].as_bool().unwrap_or(false),
                    "synced": true,
                }),
            )?;
            self.sink.changed(false);
            for folder in &targets {
                if folder["localOnly"].as_bool().unwrap_or(false) {
                    self.store.call(
                        "favoriteConfirm",
                        json!({
                            "accountId": account_id,
                            "remoteId": editor.remote_id,
                            "work": work,
                            "folder": folder,
                            "queueWrite": sync_to_cloud,
                        }),
                    )?;
                    folders_added += 1;
                    self.sink.changed(false);
                    continue;
                }
                self.guard(&editor.scope, check).await?;
                let remote_folder_id = folder["remoteId"]
                    .as_str()
                    .unwrap_or_else(|| folder["id"].as_str().unwrap_or(""))
                    .to_string();
                let title = folder["title"].as_str().unwrap_or("").to_string();
                inflight = true;
                let response = self
                    .request(
                        account_id,
                        Operation::FavoriteFolderAdd,
                        Self::params(&[
                            ("aweme_id", &work_id),
                            ("item_ids", &work_id),
                            ("item_type", "2"),
                            ("to_collects_id", &remote_folder_id),
                            ("collects_name", &title),
                            ("update_collects_sort", "true"),
                        ]),
                    )
                    .await?;
                mylike_douyin::parse::parse_write_result(&response)?;
                self.verify_folder_contains(account_id, &remote_folder_id, &work_id, true)
                    .await?;
                inflight = false;
                let mut bumped = folder.clone();
                bumped["remoteCount"] = json!(folder["remoteCount"].as_i64().unwrap_or(0) + 1);
                self.store.call(
                    "favoriteConfirm",
                    json!({
                        "accountId": account_id,
                        "remoteId": editor.remote_id,
                        "work": work,
                        "folder": bumped,
                        "synced": true,
                    }),
                )?;
                folders_added += 1;
                self.sink.changed(false);
            }
            self.remove_memberships(
                account_id,
                editor,
                &removals,
                &work_id,
                check,
                &mut folders_removed,
            )
            .await?;
            Ok(json!({ "collected": true, "foldersAdded": folders_added }))
        }
        .await;

        match outcome {
            Ok(value) => Ok(value),
            Err(error) => {
                let code = error.code;
                let mut message = String::new();
                if collected {
                    message.push_str("作品已收藏，已确认的结果已同步到本地。");
                }
                if folders_added > 0 || folders_removed > 0 {
                    message.push_str(&format!(
                        "已确认加入 {folders_added} 个收藏夹、移出 {folders_removed} 个收藏夹。"
                    ));
                }
                if inflight && code != "API_REJECTED" {
                    message
                        .push_str("部分操作结果未确认，未自动重发；请重新读取，并在抖音原页核对。");
                } else {
                    message.push_str(&error.message);
                }
                Err(AppError::new(code, message))
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn remove_memberships(
        &self,
        account_id: &str,
        editor: &Editor,
        removals: &[Value],
        work_id: &str,
        check: &Check,
        folders_removed: &mut usize,
    ) -> Result<(), AppError> {
        for folder in removals {
            let cloud = !folder["localOnly"].as_bool().unwrap_or(false)
                && folder["remoteId"].as_str().is_some();
            let unsynced: BTreeSet<String> = if cloud {
                self.unsynced_work_ids(account_id, folder["id"].as_str().unwrap_or(""))
                    .await?
            } else {
                BTreeSet::new()
            };
            if cloud && !unsynced.contains(work_id) {
                self.guard(&editor.scope, check).await?;
                let remote_folder_id = folder["remoteId"].as_str().unwrap_or("").to_string();
                let title = folder["title"].as_str().unwrap_or("").to_string();
                let response = self
                    .request(
                        account_id,
                        Operation::FavoriteFolderRemove,
                        Self::params(&[
                            ("aweme_id", work_id),
                            ("item_ids", work_id),
                            ("item_type", "2"),
                            ("from_collects_id", &remote_folder_id),
                            ("collects_name", &title),
                        ]),
                    )
                    .await?;
                mylike_douyin::parse::parse_write_result(&response)?;
                self.verify_folder_contains(account_id, &remote_folder_id, work_id, false)
                    .await?;
            }
            self.store.call(
                "favoriteForgetFolderWork",
                json!({
                    "accountId": account_id,
                    "remoteId": editor.remote_id,
                    "folderId": folder["id"],
                    "workId": work_id,
                }),
            )?;
            *folders_removed += 1;
            self.sink.changed(false);
        }
        Ok(())
    }

    async fn unsynced_work_ids(
        &self,
        account_id: &str,
        folder_id: &str,
    ) -> Result<BTreeSet<String>, AppError> {
        let value = self.store.call(
            "favoriteFolderUnsyncedWorkIds",
            json!({ "accountId": account_id, "folderId": folder_id }),
        )?;
        Ok(match value.as_array() {
            Some(items) => items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect(),
            None => string_list(&value, "workIds").into_iter().collect(),
        })
    }

    /// `favoriteCreateFolder`: `collects/maintain` action=1 (cloud) or a local folder.
    pub async fn create_folder(
        &self,
        account_id: &str,
        token: &str,
        name: &str,
        secret: bool,
    ) -> Result<Value, AppError> {
        let editor = self.editor(account_id, token)?;
        self.lock_editor(token)?;
        let check = Check::noop();
        let result = async {
            let _guard = self.lane.enter(account_id, false).await?;
            self.guard(&editor.scope, &check).await?;
            let preferences = self.store.call("appPreferences", json!({}))?;
            let sync_to_cloud = preferences["syncFavoritesToCloud"]
                .as_bool()
                .unwrap_or(false);
            let account = if sync_to_cloud {
                self.identity_account(account_id, &check).await?
            } else {
                self.account_snapshot(account_id).await?
            };
            let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
            if sync_to_cloud && remote_id != editor.remote_id {
                return Err(AppError::new(
                    "IDENTITY_MISMATCH",
                    "当前抖音身份已变化，收藏夹未创建。",
                ));
            }
            if !sync_to_cloud && !editor.remote_id.is_empty() && remote_id != editor.remote_id {
                return Err(AppError::new(
                    "IDENTITY_MISMATCH",
                    "当前抖音身份已变化，收藏夹未创建。",
                ));
            }
            let existing: Vec<Value> = if sync_to_cloud {
                self.folders(account_id, &check, &remote_id).await?
            } else {
                self.store
                    .call("favoriteFolders", json!({ "accountId": account_id }))?
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
            };
            if existing
                .iter()
                .any(|folder| folder["title"].as_str() == Some(name))
            {
                return Err(AppError::new(
                    "FOLDER_EXISTS",
                    "已有同名收藏夹，请直接选择。",
                ));
            }
            self.guard(&editor.scope, &check).await?;
            let id = format!("local-{}", mylike_core::uuid_v4());
            if !sync_to_cloud {
                let folder = self.store.call(
                    "favoriteLocalFolderCreate",
                    json!({
                        "accountId": account_id,
                        "remoteId": editor.remote_id,
                        "id": id,
                        "title": name,
                        "private": secret,
                        "queueWrite": false,
                    }),
                )?;
                self.state
                    .lock()
                    .unwrap()
                    .editors
                    .entry(token.to_string())
                    .and_modify(|editor| editor.folders.insert(0, folder.clone()));
                self.sink.changed(false);
                return Ok(folder);
            }
            let response = self
                .request(
                    account_id,
                    Operation::FavoriteFolderCreate,
                    Self::params(&[
                        ("action", "1"),
                        ("collects_name", name),
                        ("secret", if secret { "1" } else { "0" }),
                    ]),
                )
                .await?;
            mylike_douyin::parse::parse_write_result(&response)?;
            let mut remote =
                mylike_douyin::parse::parse_favorite_folder(&response["collects_info"])?;
            remote["localCount"] = json!(0);
            let remote_folder_id = remote["remoteId"]
                .as_str()
                .unwrap_or_else(|| remote["id"].as_str().unwrap_or(""))
                .to_string();
            // Read the folder list back before linking the local record.
            self.verify_folder_listing(account_id, &remote_id, |folders| {
                folders
                    .iter()
                    .any(|folder| folder["remoteId"].as_str() == Some(remote_folder_id.as_str()))
            })
            .await?;
            self.store.call(
                "favoriteLocalFolderCreate",
                json!({
                    "accountId": account_id,
                    "remoteId": editor.remote_id,
                    "id": id,
                    "title": name,
                    "private": secret,
                    "queueWrite": false,
                }),
            )?;
            self.store.call(
                "favoriteLinkFolder",
                json!({
                    "accountId": account_id,
                    "folderId": id,
                    "remoteId": remote_folder_id,
                    "title": remote["title"],
                    "remoteCount": remote["remoteCount"],
                    "private": remote["private"],
                }),
            )?;
            let folders = self
                .store
                .call("favoriteFolders", json!({ "accountId": account_id }))?;
            let folder = folders
                .as_array()
                .and_then(|items| {
                    items
                        .iter()
                        .find(|entry| entry["id"].as_str() == Some(id.as_str()))
                        .cloned()
                })
                .ok_or_else(|| AppError::new("FOLDER_CHANGED", "收藏夹已变化，请重新读取。"))?;
            self.state
                .lock()
                .unwrap()
                .editors
                .entry(token.to_string())
                .and_modify(|editor| editor.folders.insert(0, folder.clone()));
            self.sink.changed(false);
            Ok(folder)
        }
        .await;
        self.unlock_editor(token);
        result
    }

    /// Renames a locally managed folder (cloud rename when it is linked).
    pub async fn rename_folder(
        &self,
        account_id: &str,
        folder_id: &str,
        title: &str,
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folders: Vec<Value> = folders.as_array().cloned().unwrap_or_default();
        let folder = folders
            .iter()
            .find(|entry| entry["id"].as_str() == Some(folder_id))
            .cloned()
            .ok_or_else(|| {
                AppError::new("LOCAL_FOLDER_ONLY", "只有本地创建的收藏夹可以在本机改名。")
            })?;
        if !folder["managedLocally"].as_bool().unwrap_or(false) {
            return Err(AppError::new(
                "LOCAL_FOLDER_ONLY",
                "只有本地创建的收藏夹可以在本机改名。",
            ));
        }
        if folders.iter().any(|entry| {
            entry["id"].as_str() != Some(folder_id) && entry["title"].as_str() == Some(title)
        }) {
            return Err(AppError::new(
                "FOLDER_EXISTS",
                "已有同名收藏夹，请选择其他名称。",
            ));
        }
        if let Some(remote_folder_id) = folder["remoteId"].as_str() {
            if !folder["localOnly"].as_bool().unwrap_or(false) {
                let secret = folder_secret(&folder)?;
                let response = self
                    .request(
                        account_id,
                        Operation::FavoriteFolderCreate,
                        Self::params(&[
                            ("action", "0"),
                            ("collects_id", remote_folder_id),
                            ("collects_name", title),
                            ("secret", secret),
                        ]),
                    )
                    .await?;
                mylike_douyin::parse::parse_write_result(&response)?;
                let expected = title.to_string();
                let remote_folder = remote_folder_id.to_string();
                self.verify_folder_listing(account_id, &remote_id, move |folders| {
                    folders.iter().any(|folder| {
                        folder["remoteId"].as_str() == Some(remote_folder.as_str())
                            && folder["title"].as_str() == Some(expected.as_str())
                    })
                })
                .await?;
            }
        }
        let updated = self.store.call(
            "favoriteLocalFolderEdit",
            json!({ "accountId": account_id, "folderId": folder_id, "title": title }),
        )?;
        self.sink.changed(false);
        Ok(updated)
    }

    /// Renames a cloud-owned folder (`collects/maintain` action=0).
    pub async fn rename_cloud_folder(
        &self,
        account_id: &str,
        folder_id: &str,
        title: &str,
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folders: Vec<Value> = folders.as_array().cloned().unwrap_or_default();
        let folder = folders
            .iter()
            .find(|entry| entry["id"].as_str() == Some(folder_id))
            .cloned()
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "云端收藏夹已变化，请重新读取。"))?;
        if folder["remoteId"].as_str().is_none()
            || folder["localOnly"].as_bool().unwrap_or(false)
            || folder["managedLocally"].as_bool().unwrap_or(false)
        {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "云端收藏夹已变化，请重新读取。",
            ));
        }
        if folders.iter().any(|entry| {
            entry["id"].as_str() != Some(folder_id) && entry["title"].as_str() == Some(title)
        }) {
            return Err(AppError::new(
                "FOLDER_EXISTS",
                "已有同名收藏夹，请选择其他名称。",
            ));
        }
        let remote_folder_id = folder["remoteId"].as_str().unwrap_or("").to_string();
        let secret = folder_secret(&folder)?;
        let response = self
            .request(
                account_id,
                Operation::FavoriteFolderCreate,
                Self::params(&[
                    ("action", "0"),
                    ("collects_id", &remote_folder_id),
                    ("collects_name", title),
                    ("secret", secret),
                ]),
            )
            .await?;
        mylike_douyin::parse::parse_write_result(&response)?;
        let expected = title.to_string();
        let remote_folder = remote_folder_id.clone();
        self.verify_folder_listing(account_id, &remote_id, move |folders| {
            folders.iter().any(|folder| {
                folder["remoteId"].as_str() == Some(remote_folder.as_str())
                    && folder["title"].as_str() == Some(expected.as_str())
            })
        })
        .await?;
        let updated = self.store.call(
            "favoriteCloudFolderEdit",
            json!({ "accountId": account_id, "folderId": folder_id, "title": title }),
        )?;
        self.sink.changed(false);
        Ok(updated)
    }

    /// Deletes a cloud folder (`collects/maintain` action=2).
    pub async fn delete_cloud_folder(
        &self,
        account_id: &str,
        folder_id: &str,
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folder = folders
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(folder_id))
                    .cloned()
            })
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "云端收藏夹已变化，请重新读取。"))?;
        let remote_folder_id = folder["remoteId"].as_str().map(str::to_string);
        if remote_folder_id.is_none() || folder["localOnly"].as_bool().unwrap_or(false) {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "云端收藏夹已变化，请重新读取。",
            ));
        }
        let remote_folder_id = remote_folder_id.unwrap();
        let write = self
            .request(
                account_id,
                Operation::FavoriteFolderCreate,
                Self::params(&[("action", "2"), ("collects_id", &remote_folder_id)]),
            )
            .await
            .and_then(|response| mylike_douyin::parse::parse_write_result(&response));
        match write {
            Ok(()) => {
                let expected = remote_folder_id.clone();
                self.verify_folder_listing(account_id, &remote_id, move |folders| {
                    !folders
                        .iter()
                        .any(|folder| folder["remoteId"].as_str() == Some(expected.as_str()))
                })
                .await?;
            }
            Err(error) => {
                // The platform sometimes acknowledges a deletion with an empty
                // or unexplained reply; only the cloud listing decides.
                if !unconfirmed_write(error.code) {
                    return Err(error);
                }
                let remaining = self.folders(account_id, &check, &remote_id).await?;
                if remaining
                    .iter()
                    .any(|entry| entry["remoteId"].as_str() == Some(remote_folder_id.as_str()))
                {
                    return Err(error);
                }
            }
        }
        let result = self.store.call(
            "favoriteCloudFolderDelete",
            json!({ "accountId": account_id, "folderId": folder_id }),
        )?;
        self.sink.changed(false);
        Ok(result)
    }

    /// Aligns the local folder list with the live cloud list.
    pub async fn reconcile_folders(&self, account_id: &str) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let live = self.folders(account_id, &check, &remote_id).await?;
        let live_remote_ids: Vec<String> = unique(
            live.iter()
                .filter_map(|folder| folder["remoteId"].as_str().map(str::to_string))
                .collect(),
        );
        let result = self.store.call(
            "favoriteFoldersReconcile",
            json!({ "accountId": account_id, "liveRemoteIds": live_remote_ids }),
        )?;
        if result["removed"].as_i64().unwrap_or(0) != 0
            || result["unlinked"].as_i64().unwrap_or(0) != 0
        {
            self.sink.changed(false);
        }
        Ok(json!({
            "removed": result["removed"],
            "unlinked": result["unlinked"],
            "folders": self.store.call("favoriteFolders", json!({ "accountId": account_id }))?,
        }))
    }

    async fn folder_with_containers(
        &self,
        account_id: &str,
        folder_id: &str,
    ) -> Result<Option<Value>, AppError> {
        let folders = self.store.call(
            "favoriteFolders",
            json!({ "accountId": account_id, "includeContainers": true }),
        )?;
        Ok(folders.as_array().and_then(|items| {
            items
                .iter()
                .find(|entry| entry["id"].as_str() == Some(folder_id))
                .cloned()
        }))
    }

    /// `favoriteFolderRemoveWorks`.
    pub async fn remove_from_folder(
        &self,
        account_id: &str,
        folder_id: &str,
        work_ids: &[String],
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        let folder = self
            .folder_with_containers(account_id, folder_id)
            .await?
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "收藏夹已不存在，请重新读取。"))?;
        let targets = unique(work_ids.to_vec());
        let cloud = !folder["localOnly"].as_bool().unwrap_or(false)
            && folder["remoteId"].as_str().is_some();
        let unsynced = if cloud {
            self.unsynced_work_ids(account_id, folder_id).await?
        } else {
            BTreeSet::new()
        };
        let title = folder["title"].as_str().unwrap_or("").to_string();
        let mut removed = 0usize;
        let outcome: Result<(), AppError> = async {
            for work_id in &targets {
                check.call()?;
                if cloud && !unsynced.contains(work_id) {
                    let remote_folder_id = folder["remoteId"].as_str().unwrap_or("").to_string();
                    let response = self
                        .request(
                            account_id,
                            Operation::FavoriteFolderRemove,
                            Self::params(&[
                                ("aweme_id", work_id),
                                ("item_ids", work_id),
                                ("item_type", "2"),
                                ("from_collects_id", &remote_folder_id),
                                ("collects_name", &title),
                            ]),
                        )
                        .await?;
                    mylike_douyin::parse::parse_write_result(&response)?;
                    self.verify_folder_contains(account_id, &remote_folder_id, work_id, false)
                        .await?;
                }
                self.store.call(
                    "favoriteForgetFolderWork",
                    json!({
                        "accountId": account_id,
                        "remoteId": remote_id,
                        "folderId": folder_id,
                        "workId": work_id,
                    }),
                )?;
                removed += 1;
            }
            Ok(())
        }
        .await;
        self.sink.changed(false);
        match outcome {
            Ok(()) => Ok(json!({
                "folderId": folder_id,
                "folderTitle": title,
                "removed": removed,
            })),
            Err(error) => {
                let prefix = if removed > 0 {
                    format!("已从“{title}”移出 {removed} 条；")
                } else {
                    String::new()
                };
                Err(AppError::new(
                    error.code,
                    format!("{prefix}{}", error.message),
                ))
            }
        }
    }

    /// `favoriteFolderMoveWorks`: add to the target before removing from the source.
    pub async fn move_to_folder(
        &self,
        account_id: &str,
        from_folder_id: &str,
        to_folder_id: &str,
        work_ids: &[String],
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        if from_folder_id == to_folder_id {
            return Err(AppError::new(
                "INVALID_INPUT",
                "目标收藏夹不能与原收藏夹相同。",
            ));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folders: Vec<Value> = folders.as_array().cloned().unwrap_or_default();
        let from = self
            .folder_with_containers(account_id, from_folder_id)
            .await?
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "原收藏夹已不存在，请重新读取。"))?;
        let to = folders
            .iter()
            .find(|entry| entry["id"].as_str() == Some(to_folder_id))
            .cloned()
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "目标收藏夹已不存在，请重新读取。"))?;
        let from_remote = from["remoteId"].as_str().map(str::to_string).or_else(|| {
            if from["localOnly"].as_bool().unwrap_or(false) {
                None
            } else {
                from["id"].as_str().map(str::to_string)
            }
        });
        let to_remote = to["remoteId"].as_str().map(str::to_string).or_else(|| {
            if to["localOnly"].as_bool().unwrap_or(false) {
                None
            } else {
                to["id"].as_str().map(str::to_string)
            }
        });
        if let (Some(from_id), Some(to_id)) = (&from_remote, &to_remote) {
            if from_id == to_id {
                return Err(AppError::new(
                    "INVALID_INPUT",
                    "目标收藏夹与原收藏夹是同一个云端收藏夹。",
                ));
            }
        }
        let targets = unique(work_ids.to_vec());
        let works = self
            .store
            .call("worksByIds", json!({ "workIds": targets }))?;
        let works: Vec<Value> = works.as_array().cloned().unwrap_or_default();
        let by_id: BTreeMap<String, Value> = works
            .into_iter()
            .map(|work| (work["id"].as_str().unwrap_or("").to_string(), work))
            .collect();
        if targets.iter().any(|id| !by_id.contains_key(id)) {
            return Err(AppError::new(
                "WORK_UNAVAILABLE",
                "部分作品已不在本地列表中，请刷新后重试。",
            ));
        }
        let preferences = self.store.call("appPreferences", json!({}))?;
        let cloud_sync = preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false);
        let remote_from = cloud_sync && from_remote.is_some();
        let remote_to = cloud_sync && to_remote.is_some();
        let unsynced_source = if remote_from {
            self.unsynced_work_ids(account_id, from["id"].as_str().unwrap_or(""))
                .await?
        } else {
            BTreeSet::new()
        };
        let from_title = from["title"].as_str().unwrap_or("").to_string();
        let to_title = to["title"].as_str().unwrap_or("").to_string();
        let mut moved = 0usize;
        let mut added = 0usize;
        let outcome: Result<(), AppError> = async {
            for work_id in &targets {
                check.call()?;
                let work = by_id.get(work_id).cloned().unwrap_or(Value::Null);
                if let Some(to_remote_id) = &to_remote {
                    if remote_to {
                        let response = self
                            .request(
                                account_id,
                                Operation::FavoriteFolderAdd,
                                Self::params(&[
                                    ("aweme_id", work_id),
                                    ("item_ids", work_id),
                                    ("item_type", "2"),
                                    ("to_collects_id", to_remote_id),
                                    ("collects_name", &to_title),
                                    ("update_collects_sort", "true"),
                                ]),
                            )
                            .await?;
                        mylike_douyin::parse::parse_write_result(&response)?;
                        self.verify_folder_contains(account_id, to_remote_id, work_id, true)
                            .await?;
                    }
                }
                let mut folder = to.clone();
                if remote_to {
                    folder["remoteCount"] = json!(to["remoteCount"].as_i64().unwrap_or(0) + 1);
                }
                self.store.call(
                    "favoriteConfirm",
                    json!({
                        "accountId": account_id,
                        "remoteId": remote_id,
                        "work": work,
                        "folder": folder,
                        "queueWrite": cloud_sync && !remote_to,
                        "synced": remote_to,
                    }),
                )?;
                added += 1;
                self.sink.changed(false);
                if remote_from && !unsynced_source.contains(work_id) {
                    let from_remote_id = from_remote.clone().unwrap_or_default();
                    let response = self
                        .request(
                            account_id,
                            Operation::FavoriteFolderRemove,
                            Self::params(&[
                                ("aweme_id", work_id),
                                ("item_ids", work_id),
                                ("item_type", "2"),
                                ("from_collects_id", &from_remote_id),
                                ("collects_name", &from_title),
                            ]),
                        )
                        .await?;
                    mylike_douyin::parse::parse_write_result(&response)?;
                    self.verify_folder_contains(account_id, &from_remote_id, work_id, false)
                        .await?;
                }
                self.store.call(
                    "favoriteForgetFolderWork",
                    json!({
                        "accountId": account_id,
                        "remoteId": remote_id,
                        "folderId": from["id"],
                        "workId": work_id,
                        "synced": cloud_sync,
                    }),
                )?;
                moved += 1;
                self.sink.changed(false);
            }
            Ok(())
        }
        .await;
        self.sink.changed(false);
        match outcome {
            Ok(()) => Ok(json!({
                "fromFolderId": from["id"],
                "fromFolderTitle": from_title,
                "toFolderId": to["id"],
                "toFolderTitle": to_title,
                "moved": moved,
                "cloudSync": cloud_sync,
            })),
            Err(error) => {
                let prefix = if moved > 0 {
                    format!("已移动 {moved} 条；")
                } else if added > 0 {
                    format!("{added} 条已加入目标收藏夹，但未能从原收藏夹移出；")
                } else {
                    String::new()
                };
                Err(AppError::new(
                    error.code,
                    format!("{prefix}{}", error.message),
                ))
            }
        }
    }

    /// `favoriteFolderAddWorks`.
    pub async fn add_to_folders(
        &self,
        account_id: &str,
        add_folder_ids: &[String],
        work_ids: &[String],
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folders: Vec<Value> = folders.as_array().cloned().unwrap_or_default();
        let additions: Vec<Value> = unique(add_folder_ids.to_vec())
            .into_iter()
            .map(|id| {
                folders
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(id.as_str()))
                    .cloned()
                    .ok_or_else(|| {
                        AppError::new("FOLDER_CHANGED", "目标收藏夹已不存在，请重新读取。")
                    })
            })
            .collect::<Result<_, _>>()?;
        let targets = unique(work_ids.to_vec());
        let works = self
            .store
            .call("worksByIds", json!({ "workIds": targets }))?;
        let by_id: BTreeMap<String, Value> = works
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|work| (work["id"].as_str().unwrap_or("").to_string(), work))
            .collect();
        if targets.iter().any(|id| !by_id.contains_key(id)) {
            return Err(AppError::new(
                "WORK_UNAVAILABLE",
                "部分作品已不在本地列表中，请刷新后重试。",
            ));
        }
        let preferences = self.store.call("appPreferences", json!({}))?;
        let cloud_sync = preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false);
        struct Membership {
            folder: Value,
            work_ids: BTreeSet<String>,
            remote_id: Option<String>,
            remote_count: i64,
        }
        let mut memberships = Vec::new();
        for folder in &additions {
            let work_ids: BTreeSet<String> = self
                .store
                .call(
                    "favoriteFolderWorkIds",
                    json!({ "accountId": account_id, "folderId": folder["id"] }),
                )?
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let remote_id_for_folder = if cloud_sync {
                folder["remoteId"].as_str().map(str::to_string).or_else(|| {
                    if folder["localOnly"].as_bool().unwrap_or(false) {
                        None
                    } else {
                        folder["id"].as_str().map(str::to_string)
                    }
                })
            } else {
                None
            };
            memberships.push(Membership {
                folder: folder.clone(),
                work_ids,
                remote_id: remote_id_for_folder,
                remote_count: folder["remoteCount"].as_i64().unwrap_or(0),
            });
        }
        let mut added = 0usize;
        let outcome: Result<(), AppError> = async {
            for work_id in &targets {
                check.call()?;
                let work = by_id.get(work_id).cloned().unwrap_or(Value::Null);
                for membership in memberships.iter_mut() {
                    if membership.work_ids.contains(work_id) {
                        continue;
                    }
                    if let Some(remote_folder_id) = membership.remote_id.clone() {
                        let title = membership.folder["title"]
                            .as_str()
                            .unwrap_or("")
                            .to_string();
                        let response = self
                            .request(
                                account_id,
                                Operation::FavoriteFolderAdd,
                                Self::params(&[
                                    ("aweme_id", work_id),
                                    ("item_ids", work_id),
                                    ("item_type", "2"),
                                    ("to_collects_id", &remote_folder_id),
                                    ("collects_name", &title),
                                    ("update_collects_sort", "true"),
                                ]),
                            )
                            .await?;
                        mylike_douyin::parse::parse_write_result(&response)?;
                        self.verify_folder_contains(account_id, &remote_folder_id, work_id, true)
                            .await?;
                    }
                    let mut folder = membership.folder.clone();
                    if membership.remote_id.is_some() {
                        folder["remoteCount"] = json!(membership.remote_count + 1);
                    }
                    self.store.call(
                        "favoriteConfirm",
                        json!({
                            "accountId": account_id,
                            "remoteId": remote_id,
                            "work": work,
                            "folder": folder,
                            "queueWrite": cloud_sync && membership.remote_id.is_none(),
                            "synced": membership.remote_id.is_some(),
                        }),
                    )?;
                    if membership.remote_id.is_some() {
                        membership.remote_count += 1;
                    }
                    membership.work_ids.insert(work_id.clone());
                    added += 1;
                    self.sink.changed(false);
                }
            }
            Ok(())
        }
        .await;
        self.sink.changed(false);
        match outcome {
            Ok(()) => Ok(json!({
                "added": added,
                "folderTitles": additions
                    .iter()
                    .map(|folder| folder["title"].clone())
                    .collect::<Vec<_>>(),
                "cloudSync": cloud_sync,
            })),
            Err(error) => {
                let prefix = if added > 0 {
                    format!("已添加 {added} 项；")
                } else {
                    String::new()
                };
                Err(AppError::new(
                    error.code,
                    format!("{prefix}{}", error.message),
                ))
            }
        }
    }

    /// `favoriteFolderUpdateWorks`: add to several folders, remove from others
    /// and from the source folder.
    pub async fn update_folder_memberships(
        &self,
        account_id: &str,
        from_folder_id: &str,
        add_folder_ids: &[String],
        remove_folder_ids: &[String],
        work_ids: &[String],
    ) -> Result<Value, AppError> {
        let check = Check::noop();
        let _guard = self.lane.enter(account_id, false).await?;
        let account = self.identity_account(account_id, &check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验账号。"));
        }
        if add_folder_ids.iter().any(|id| id == from_folder_id)
            || remove_folder_ids.iter().any(|id| id == from_folder_id)
        {
            return Err(AppError::new(
                "INVALID_INPUT",
                "原收藏夹不能同时作为目标收藏夹。",
            ));
        }
        if add_folder_ids
            .iter()
            .any(|id| remove_folder_ids.contains(id))
        {
            return Err(AppError::new(
                "INVALID_INPUT",
                "同一收藏夹不能同时加入和移出。",
            ));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folders: Vec<Value> = folders.as_array().cloned().unwrap_or_default();
        let from = self
            .folder_with_containers(account_id, from_folder_id)
            .await?
            .ok_or_else(|| AppError::new("FOLDER_CHANGED", "原收藏夹已不存在，请重新读取。"))?;
        let additions: Vec<Value> = unique(add_folder_ids.to_vec())
            .into_iter()
            .map(|id| {
                folders
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(id.as_str()))
                    .cloned()
                    .ok_or_else(|| {
                        AppError::new("FOLDER_CHANGED", "目标收藏夹已不存在，请重新读取。")
                    })
            })
            .collect::<Result<_, _>>()?;
        let removals: Vec<Value> = unique(remove_folder_ids.to_vec())
            .into_iter()
            .map(|id| {
                folders
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(id.as_str()))
                    .cloned()
                    .ok_or_else(|| {
                        AppError::new("FOLDER_CHANGED", "要移出的收藏夹已不存在，请重新读取。")
                    })
            })
            .collect::<Result<_, _>>()?;
        let targets = unique(work_ids.to_vec());
        let works = self
            .store
            .call("worksByIds", json!({ "workIds": targets }))?;
        let by_id: BTreeMap<String, Value> = works
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|work| (work["id"].as_str().unwrap_or("").to_string(), work))
            .collect();
        if targets.iter().any(|id| !by_id.contains_key(id)) {
            return Err(AppError::new(
                "WORK_UNAVAILABLE",
                "部分作品已不在本地列表中，请刷新后重试。",
            ));
        }
        let preferences = self.store.call("appPreferences", json!({}))?;
        let cloud_sync = preferences["syncFavoritesToCloud"]
            .as_bool()
            .unwrap_or(false);
        let remote_of = |folder: &Value| -> Option<String> {
            if !cloud_sync {
                return None;
            }
            folder["remoteId"].as_str().map(str::to_string).or_else(|| {
                if folder["localOnly"].as_bool().unwrap_or(false) {
                    None
                } else {
                    folder["id"].as_str().map(str::to_string)
                }
            })
        };
        let remote_from = remote_of(&from);
        struct Membership {
            folder_id: String,
            work_ids: BTreeSet<String>,
            unsynced: BTreeSet<String>,
        }
        let mut membership_by_folder: BTreeMap<String, Membership> = BTreeMap::new();
        for folder in std::iter::once(&from).chain(removals.iter()) {
            let folder_id = folder["id"].as_str().unwrap_or("").to_string();
            let work_ids: BTreeSet<String> = self
                .store
                .call(
                    "favoriteFolderWorkIds",
                    json!({ "accountId": account_id, "folderId": folder_id }),
                )?
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let unsynced = self.unsynced_work_ids(account_id, &folder_id).await?;
            membership_by_folder.insert(
                folder_id.clone(),
                Membership {
                    folder_id,
                    work_ids,
                    unsynced,
                },
            );
        }

        let mut updated = 0usize;
        let mut added = 0usize;
        let mut removed = 0usize;
        let outcome: Result<(), AppError> = async {
            for work_id in &targets {
                check.call()?;
                let work = by_id.get(work_id).cloned().unwrap_or(Value::Null);
                for folder in &additions {
                    if let Some(remote_folder_id) = remote_of(folder) {
                        let title = folder["title"].as_str().unwrap_or("").to_string();
                        let response = self
                            .request(
                                account_id,
                                Operation::FavoriteFolderAdd,
                                Self::params(&[
                                    ("aweme_id", work_id),
                                    ("item_ids", work_id),
                                    ("item_type", "2"),
                                    ("to_collects_id", &remote_folder_id),
                                    ("collects_name", &title),
                                    ("update_collects_sort", "true"),
                                ]),
                            )
                            .await?;
                        mylike_douyin::parse::parse_write_result(&response)?;
                        self.verify_folder_contains(account_id, &remote_folder_id, work_id, true)
                            .await?;
                    }
                    let mut bumped = folder.clone();
                    if remote_of(folder).is_some() {
                        bumped["remoteCount"] =
                            json!(folder["remoteCount"].as_i64().unwrap_or(0) + 1);
                    }
                    self.store.call(
                        "favoriteConfirm",
                        json!({
                            "accountId": account_id,
                            "remoteId": remote_id,
                            "work": work,
                            "folder": bumped,
                            "queueWrite": cloud_sync && remote_of(folder).is_none(),
                            "synced": remote_of(folder).is_some(),
                        }),
                    )?;
                    added += 1;
                    self.sink.changed(false);
                }
                for folder in &removals {
                    let folder_id = folder["id"].as_str().unwrap_or("").to_string();
                    let Some(membership) = membership_by_folder.get(&folder_id) else {
                        continue;
                    };
                    if !membership.work_ids.contains(work_id) {
                        continue;
                    }
                    if let Some(remote_folder_id) = remote_of(folder) {
                        if !membership.unsynced.contains(work_id) {
                            let title = folder["title"].as_str().unwrap_or("").to_string();
                            let response = self
                                .request(
                                    account_id,
                                    Operation::FavoriteFolderRemove,
                                    Self::params(&[
                                        ("aweme_id", work_id),
                                        ("item_ids", work_id),
                                        ("item_type", "2"),
                                        ("from_collects_id", &remote_folder_id),
                                        ("collects_name", &title),
                                    ]),
                                )
                                .await?;
                            mylike_douyin::parse::parse_write_result(&response)?;
                            self.verify_folder_contains(
                                account_id,
                                &remote_folder_id,
                                work_id,
                                false,
                            )
                            .await?;
                        }
                    }
                    self.store.call(
                        "favoriteForgetFolderWork",
                        json!({
                            "accountId": account_id,
                            "remoteId": remote_id,
                            "folderId": folder_id,
                            "workId": work_id,
                            "synced": cloud_sync,
                        }),
                    )?;
                    removed += 1;
                    self.sink.changed(false);
                }
                let from_id = from["id"].as_str().unwrap_or("").to_string();
                if let Some(membership) = membership_by_folder.get(&from_id) {
                    if membership.work_ids.contains(work_id) {
                        if let Some(remote_folder_id) = &remote_from {
                            if !membership.unsynced.contains(work_id) {
                                let title = from["title"].as_str().unwrap_or("").to_string();
                                let response = self
                                    .request(
                                        account_id,
                                        Operation::FavoriteFolderRemove,
                                        Self::params(&[
                                            ("aweme_id", work_id),
                                            ("item_ids", work_id),
                                            ("item_type", "2"),
                                            ("from_collects_id", remote_folder_id),
                                            ("collects_name", &title),
                                        ]),
                                    )
                                    .await?;
                                mylike_douyin::parse::parse_write_result(&response)?;
                                self.verify_folder_contains(
                                    account_id,
                                    remote_folder_id,
                                    work_id,
                                    false,
                                )
                                .await?;
                            }
                        }
                        self.store.call(
                            "favoriteForgetFolderWork",
                            json!({
                                "accountId": account_id,
                                "remoteId": remote_id,
                                "folderId": from_id,
                                "workId": work_id,
                                "synced": cloud_sync,
                            }),
                        )?;
                        removed += 1;
                        self.sink.changed(false);
                    }
                }
                updated += 1;
            }
            Ok(())
        }
        .await;
        self.sink.changed(false);
        match outcome {
            Ok(()) => {
                let mut removed_titles: Vec<Value> = removals
                    .iter()
                    .map(|folder| folder["title"].clone())
                    .collect();
                removed_titles.push(from["title"].clone());
                Ok(json!({
                    "fromFolderTitle": from["title"],
                    "addedFolderTitles": additions
                        .iter()
                        .map(|folder| folder["title"].clone())
                        .collect::<Vec<_>>(),
                    "removedFolderTitles": removed_titles,
                    "updated": updated,
                    "cloudSync": cloud_sync,
                }))
            }
            Err(error) => {
                let mut prefix = String::new();
                if updated > 0 {
                    prefix.push_str(&format!("已更新 {updated} 条作品；"));
                }
                if added > 0 || removed > 0 {
                    prefix.push_str(&format!("已确认加入 {added} 项、移出 {removed} 项；"));
                }
                Err(AppError::new(
                    error.code,
                    format!("{prefix}{}", error.message),
                ))
            }
        }
    }

    /// Completes one unconfirmed folder add the platform explicitly rejected
    /// (unavailable content) and drops it from `pending`, mirroring `skip` in
    /// `favorite-actions.ts::syncToCloud`.
    fn skip_unconfirmed(
        &self,
        account_id: &str,
        operation: &Value,
        reason: &str,
        pending: &mut Vec<Value>,
        skipped: &mut usize,
        skipped_items: &mut Vec<Value>,
    ) -> Result<(), AppError> {
        self.store.call(
            "favoriteWriteComplete",
            json!({ "accountId": account_id, "operationId": operation["id"] }),
        )?;
        *skipped += 1;
        skipped_items.push(json!({
            "workId": operation["workId"],
            "kind": operation["kind"],
            "reason": reason,
        }));
        let operation_id = operation["id"].as_str();
        pending.retain(|entry| entry["id"].as_str() != operation_id);
        Ok(())
    }

    /// `favoriteSyncToCloud`: one writeback batch (≤100 operations).
    pub async fn sync_to_cloud(
        &self,
        account_id: &str,
        check: &Check,
        scope: Option<(&[String], bool)>,
        on_progress: Option<ProgressFn>,
    ) -> Result<Value, AppError> {
        let report = |phase: &'static str, current: usize, total: usize, remaining: usize| {
            if let Some(on_progress) = &on_progress {
                on_progress(WritebackProgress {
                    phase,
                    current,
                    total,
                    scope_remaining: remaining,
                });
            }
        };
        report("checking", 0, 0, 0);
        let account = self.identity_account(account_id, check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let folders = self
            .store
            .call("favoriteFolders", json!({ "accountId": account_id }))?;
        let folders: Vec<Value> = folders.as_array().cloned().unwrap_or_default();
        let (folder_ids, include_default) = match scope {
            Some((ids, include_default)) => (ids.to_vec(), include_default),
            None => (
                folders
                    .iter()
                    .filter_map(|folder| folder["id"].as_str().map(str::to_string))
                    .collect(),
                true,
            ),
        };
        if !include_default && folder_ids.is_empty() {
            return Err(AppError::new(
                "INVALID_INPUT",
                "请选择要写回的收藏夹或默认收藏列表。",
            ));
        }
        if folder_ids.iter().any(|id| {
            !folders
                .iter()
                .any(|folder| folder["id"].as_str() == Some(id.as_str()))
        }) {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "收藏夹列表已变化，请重新选择写回范围。",
            ));
        }
        let mut sorted = folder_ids.clone();
        sorted.sort();
        let scope_key = format!(
            "{}|{}",
            if include_default { "1" } else { "0" },
            sorted.join(",")
        );
        let started = self.clock.now_ms();
        {
            let mut state = self.state.lock().unwrap();
            let reuse = state
                .sync_plan
                .as_ref()
                .map(|plan| {
                    plan.account_id == account_id
                        && plan.scope == scope_key
                        && started - plan.refreshed_at <= WRITEBACK_SESSION_TTL_MS
                })
                .unwrap_or(false);
            if reuse {
                if let Some(plan) = state.sync_plan.as_mut() {
                    plan.refreshed_at = started;
                }
            } else {
                state.sync_plan = Some(SyncPlan {
                    account_id: account_id.to_string(),
                    scope: scope_key.clone(),
                    scanned: BTreeSet::new(),
                    refreshed_at: started,
                });
            }
        }
        let scanned: BTreeSet<String> = self
            .state
            .lock()
            .unwrap()
            .sync_plan
            .as_ref()
            .map(|plan| plan.scanned.clone())
            .unwrap_or_default();
        let folders_to_scan: Vec<Value> = folders
            .iter()
            .filter(|entry| {
                folder_ids.contains(&entry["id"].as_str().unwrap_or("").to_string())
                    && !entry["localOnly"].as_bool().unwrap_or(false)
                    && !scanned.contains(entry["id"].as_str().unwrap_or(""))
            })
            .cloned()
            .collect();
        let cloud_folders = if folders_to_scan.is_empty() {
            Vec::new()
        } else {
            self.folders(account_id, check, &remote_id).await?
        };
        let mut remote_work_ids_by_folder: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut newly_scanned: Vec<String> = Vec::new();
        for folder in &folders_to_scan {
            let folder_id = folder["id"].as_str().unwrap_or("").to_string();
            let remote_folder_id = folder["remoteId"]
                .as_str()
                .unwrap_or_else(|| folder["id"].as_str().unwrap_or(""))
                .to_string();
            let cloud_folder = cloud_folders
                .iter()
                .find(|entry| entry["remoteId"].as_str() == Some(remote_folder_id.as_str()))
                .cloned()
                .ok_or_else(|| {
                    AppError::new("FOLDER_CHANGED", "云端收藏夹已变化，请重新选择写回范围。")
                })?;
            let local_work_ids = self.store.call(
                "favoriteFolderWorkIds",
                json!({ "accountId": account_id, "folderId": folder_id }),
            )?;
            let local_work_ids: Vec<String> = local_work_ids
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let remote_work_ids = self
                .remote_folder_work_ids(
                    account_id,
                    &remote_folder_id,
                    cloud_folder["remoteCount"].as_i64().unwrap_or(0),
                    check,
                )
                .await?;
            self.store.call(
                "favoriteFolderSetRemoteCount",
                json!({
                    "accountId": account_id,
                    "accountRemoteId": remote_id,
                    "folderId": folder_id,
                    "folderRemoteId": remote_folder_id,
                    "remoteCount": cloud_folder["remoteCount"],
                    "remoteReadCount": remote_work_ids.len(),
                }),
            )?;
            self.sink.changed(false);
            for work_id in &local_work_ids {
                if remote_work_ids.contains(work_id) {
                    continue;
                }
                self.store.call(
                    "favoriteQueueWrite",
                    json!({
                        "accountId": account_id,
                        "remoteId": remote_id,
                        "kind": "favorite-add",
                        "workId": work_id,
                    }),
                )?;
                self.store.call(
                    "favoriteQueueWrite",
                    json!({
                        "accountId": account_id,
                        "remoteId": remote_id,
                        "kind": "folder-add",
                        "folderId": folder_id,
                        "workId": work_id,
                    }),
                )?;
            }
            remote_work_ids_by_folder.insert(folder_id.clone(), remote_work_ids);
            newly_scanned.push(folder_id);
        }
        if !newly_scanned.is_empty() {
            let mut state = self.state.lock().unwrap();
            if let Some(plan) = state.sync_plan.as_mut() {
                plan.scanned.extend(newly_scanned);
            }
        }
        self.store.call(
            "favoriteStageLocalFolders",
            json!({
                "accountId": account_id,
                "remoteId": remote_id,
                "folderIds": folder_ids,
                "includeDefault": include_default,
            }),
        )?;
        let staged = self
            .store
            .call("favoriteWriteOps", json!({ "accountId": account_id }))?;
        let staged: Vec<Value> = staged.as_array().cloned().unwrap_or_default();
        let selected: BTreeSet<String> = folder_ids.iter().cloned().collect();
        let selected_folder_works: BTreeSet<String> = staged
            .iter()
            .filter(|operation| {
                operation["kind"] == "folder-add"
                    && selected.contains(operation["folderId"].as_str().unwrap_or(""))
            })
            .filter_map(|operation| operation["workId"].as_str().map(str::to_string))
            .collect();
        let already_remote: Vec<Value> = staged
            .iter()
            .filter(|operation| {
                operation["kind"] == "folder-add"
                    && selected.contains(operation["folderId"].as_str().unwrap_or(""))
                    && operation["workId"].as_str().is_some()
                    && remote_work_ids_by_folder
                        .get(operation["folderId"].as_str().unwrap_or(""))
                        .map(|ids| ids.contains(operation["workId"].as_str().unwrap_or("")))
                        .unwrap_or(false)
            })
            .cloned()
            .collect();
        for operation in &already_remote {
            self.store.call(
                "favoriteWriteComplete",
                json!({ "accountId": account_id, "operationId": operation["id"] }),
            )?;
        }
        let already_remote_ids: BTreeSet<String> = already_remote
            .iter()
            .filter_map(|operation| operation["id"].as_str().map(str::to_string))
            .collect();
        let operations: Vec<Value> = staged
            .iter()
            .filter(|operation| {
                if operation["kind"] == "favorite-add" {
                    include_default
                        || selected_folder_works
                            .contains(operation["workId"].as_str().unwrap_or(""))
                } else {
                    selected.contains(operation["folderId"].as_str().unwrap_or(""))
                        && !already_remote_ids.contains(operation["id"].as_str().unwrap_or(""))
                }
            })
            .cloned()
            .collect();
        let batch: Vec<Value> = operations
            .iter()
            .take(WRITEBACK_BATCH_LIMIT)
            .cloned()
            .collect();
        let mut synced = already_remote.len();
        let mut skipped = 0usize;
        let mut processed = 0usize;
        let mut completed_items: Vec<Value> = already_remote
            .iter()
            .map(|operation| {
                json!({
                    "kind": operation["kind"],
                    "folderId": operation["folderId"],
                    "workId": operation["workId"],
                    "title": operation["title"],
                    "outcome": "already-in-folder",
                })
            })
            .collect();
        let mut skipped_items: Vec<Value> = Vec::new();
        let mut skipped_work_ids: BTreeSet<String> = BTreeSet::new();
        let mut folder_adds_to_verify: Vec<Value> = Vec::new();

        // First progress of the batch: current=0, total=batch size, remaining=all operations.
        report(
            "writing",
            processed,
            batch.len(),
            operations.len() - processed,
        );
        for operation in &batch {
            check.call()?;
            let work_id = operation["workId"].as_str().map(str::to_string);
            if let Some(work_id) = &work_id {
                if skipped_work_ids.contains(work_id) {
                    self.store.call(
                        "favoriteWriteComplete",
                        json!({ "accountId": account_id, "operationId": operation["id"] }),
                    )?;
                    processed += 1;
                    report(
                        "writing",
                        processed,
                        batch.len(),
                        operations.len() - processed,
                    );
                    continue;
                }
            }
            let kind = operation["kind"].as_str().unwrap_or("").to_string();
            let outcome: Result<Option<String>, AppError> = async {
                let mut outcome = "request-accepted".to_string();
                if kind == "favorite-add" {
                    let work_id = work_id.clone().ok_or_else(AppError::invalid_input)?;
                    let raw = self
                        .request(
                            account_id,
                            Operation::Detail,
                            Self::params(&[("aweme_id", &work_id)]),
                        )
                        .await?;
                    let state = mylike_douyin::parse::parse_favorite_state(&raw, &work_id)?;
                    check.call()?;
                    if !state["collected"].as_bool().unwrap_or(false) {
                        let aweme_type = state["type"].as_str().unwrap_or("0").to_string();
                        let response = self
                            .request(
                                account_id,
                                Operation::FavoriteAdd,
                                Self::params(&[
                                    ("aweme_id", &work_id),
                                    ("aweme_type", &aweme_type),
                                ]),
                            )
                            .await?;
                        mylike_douyin::parse::parse_write_result(&response)?;
                        self.verify_collected(account_id, &work_id, true).await?;
                    } else {
                        outcome = "already-collected".to_string();
                    }
                    Ok(Some(outcome))
                } else if kind == "folder-create" {
                    let title = operation["title"].as_str().unwrap_or("").to_string();
                    let folders = self.folders(account_id, check, &remote_id).await?;
                    let existing = folders
                        .iter()
                        .find(|folder| {
                            !folder["localOnly"].as_bool().unwrap_or(false)
                                && folder["title"].as_str() == Some(title.as_str())
                        })
                        .cloned();
                    let remote_folder = match existing {
                        Some(folder) => {
                            outcome = "already-existed".to_string();
                            folder
                        }
                        None => {
                            let response = self
                                .request(
                                    account_id,
                                    Operation::FavoriteFolderCreate,
                                    Self::params(&[
                                        ("action", "1"),
                                        ("collects_name", &title),
                                        (
                                            "secret",
                                            if operation["private"].as_bool().unwrap_or(false) {
                                                "1"
                                            } else {
                                                "0"
                                            },
                                        ),
                                    ]),
                                )
                                .await?;
                            mylike_douyin::parse::parse_write_result(&response)?;
                            let mut remote = mylike_douyin::parse::parse_favorite_folder(
                                &response["collects_info"],
                            )?;
                            remote["localCount"] = json!(0);
                            remote
                        }
                    };
                    self.store.call(
                        "favoriteLinkFolder",
                        json!({
                            "accountId": account_id,
                            "folderId": operation["folderId"],
                            "remoteId": remote_folder["remoteId"].clone(),
                            "title": remote_folder["title"],
                            "remoteCount": remote_folder["remoteCount"],
                            "private": remote_folder["private"],
                        }),
                    )?;
                    Ok(Some(outcome))
                } else {
                    let folder_id = operation["folderId"].as_str().unwrap_or("").to_string();
                    let folders = self
                        .store
                        .call("favoriteFolders", json!({ "accountId": account_id }))?;
                    let folder = folders
                        .as_array()
                        .and_then(|items| {
                            items
                                .iter()
                                .find(|entry| entry["id"].as_str() == Some(folder_id.as_str()))
                                .cloned()
                        })
                        .ok_or_else(|| {
                            AppError::new(
                                "FOLDER_UNSYNCED",
                                format!("收藏夹“{folder_id}”尚未创建到云端。"),
                            )
                        })?;
                    let remote_folder_id = folder["remoteId"].as_str().map(str::to_string);
                    if remote_folder_id.is_none() || folder["localOnly"].as_bool().unwrap_or(false)
                    {
                        return Err(AppError::new(
                            "FOLDER_UNSYNCED",
                            format!(
                                "收藏夹“{}”尚未创建到云端。",
                                folder["title"].as_str().unwrap_or(&folder_id)
                            ),
                        ));
                    }
                    let remote_folder_id = remote_folder_id.unwrap();
                    let title = folder["title"].as_str().unwrap_or("").to_string();
                    let work_id = work_id.clone().ok_or_else(AppError::invalid_input)?;
                    if kind == "folder-add" {
                        let response = self
                            .request(
                                account_id,
                                Operation::FavoriteFolderAdd,
                                Self::params(&[
                                    ("aweme_id", &work_id),
                                    ("item_ids", &work_id),
                                    ("item_type", "2"),
                                    ("to_collects_id", &remote_folder_id),
                                    ("collects_name", &title),
                                    ("update_collects_sort", "true"),
                                ]),
                            )
                            .await?;
                        mylike_douyin::parse::parse_write_result(&response)?;
                        Ok(None)
                    } else if kind == "folder-remove" {
                        let response = self
                            .request(
                                account_id,
                                Operation::FavoriteFolderRemove,
                                Self::params(&[
                                    ("aweme_id", &work_id),
                                    ("item_ids", &work_id),
                                    ("item_type", "2"),
                                    ("from_collects_id", &remote_folder_id),
                                    ("collects_name", &title),
                                ]),
                            )
                            .await?;
                        mylike_douyin::parse::parse_write_result(&response)?;
                        self.verify_folder_contains(account_id, &remote_folder_id, &work_id, false)
                            .await?;
                        self.store.call(
                            "favoriteForgetFolderWork",
                            json!({
                                "accountId": account_id,
                                "remoteId": remote_id,
                                "folderId": folder_id,
                                "workId": work_id,
                            }),
                        )?;
                        Ok(Some(outcome))
                    } else {
                        Err(AppError::new("INVALID_INPUT", "收藏夹写回操作类型无效。"))
                    }
                }
            }
            .await;

            match outcome {
                Ok(outcome) => {
                    if kind == "folder-add" && operation["folderId"].as_str().is_some() {
                        folder_adds_to_verify.push(operation.clone());
                        let folders = self
                            .store
                            .call("favoriteFolders", json!({ "accountId": account_id }))?;
                        if let Some(folder) = folders.as_array().and_then(|items| {
                            items.iter().find(|entry| {
                                entry["id"].as_str() == operation["folderId"].as_str()
                            })
                        }) {
                            if !folder["localOnly"].as_bool().unwrap_or(false) {
                                self.store.call(
                                    "favoriteRememberFolder",
                                    json!({
                                        "accountId": account_id,
                                        "remoteId": remote_id,
                                        "folder": folder,
                                    }),
                                )?;
                            }
                        }
                    } else {
                        self.store.call(
                            "favoriteWriteComplete",
                            json!({ "accountId": account_id, "operationId": operation["id"] }),
                        )?;
                        completed_items.push(json!({
                            "kind": operation["kind"],
                            "folderId": operation["folderId"],
                            "workId": operation["workId"],
                            "title": operation["title"],
                            "outcome": outcome.unwrap_or_else(|| "request-accepted".into()),
                        }));
                        synced += 1;
                    }
                    processed += 1;
                    report(
                        "writing",
                        processed,
                        batch.len(),
                        operations.len() - processed,
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(
                        WRITEBACK_WRITE_INTERVAL_MS as u64,
                    ))
                    .await;
                }
                Err(error) => {
                    let skippable = kind == "favorite-add" || kind == "folder-add";
                    if skippable && matches!(error.code, "WORK_UNAVAILABLE" | "CONTENT_UNAVAILABLE")
                    {
                        if let Some(work_id) = &work_id {
                            if skipped_work_ids.insert(work_id.clone()) {
                                skipped += 1;
                                skipped_items.push(json!({
                                    "workId": work_id,
                                    "kind": kind,
                                    "reason": error.message,
                                }));
                            }
                        }
                        self.store.call(
                            "favoriteWriteComplete",
                            json!({ "accountId": account_id, "operationId": operation["id"] }),
                        )?;
                        processed += 1;
                        report(
                            "writing",
                            processed,
                            batch.len(),
                            operations.len() - processed,
                        );
                        continue;
                    }
                    let remaining = self
                        .store
                        .call("favoriteWritePending", json!({ "accountId": account_id }))?;
                    self.state.lock().unwrap().sync_plan = None;
                    let target = [
                        format!("kind={kind}"),
                        operation["folderId"]
                            .as_str()
                            .map(|id| format!("folderId={id}"))
                            .unwrap_or_default(),
                        work_id
                            .as_ref()
                            .map(|id| format!("workId={id}"))
                            .unwrap_or_default(),
                    ]
                    .into_iter()
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                    let prefix = if synced > 0 {
                        format!("已完成 {synced} 项；")
                    } else {
                        String::new()
                    };
                    return Err(AppError::new(
                        error.code,
                        format!(
                            "{prefix}写回失败（{target}）：{}队列中仍有 {} 项，未自动重试。",
                            error.message, remaining
                        ),
                    ));
                }
            }
        }

        if !folder_adds_to_verify.is_empty() {
            let current_cloud = self.folders(account_id, check, &remote_id).await?;
            let current_local = self
                .store
                .call("favoriteFolders", json!({ "accountId": account_id }))?;
            let current_local: Vec<Value> = current_local.as_array().cloned().unwrap_or_default();
            let mut unconfirmed: Vec<Value> = Vec::new();
            let folder_ids_to_verify: BTreeSet<String> = folder_adds_to_verify
                .iter()
                .filter_map(|operation| operation["folderId"].as_str().map(str::to_string))
                .collect();
            for folder_id in folder_ids_to_verify {
                let folder = current_local
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(folder_id.as_str()))
                    .cloned();
                let remote_folder_id = folder
                    .as_ref()
                    .and_then(|folder| folder["remoteId"].as_str().map(str::to_string))
                    .unwrap_or_else(|| folder_id.clone());
                let cloud_folder = current_cloud
                    .iter()
                    .find(|entry| entry["remoteId"].as_str() == Some(remote_folder_id.as_str()))
                    .cloned();
                if folder.is_none() || cloud_folder.is_none() {
                    return Err(AppError::new(
                        "FOLDER_CHANGED",
                        "写回后无法核实目标云端收藏夹，待写回操作已保留。",
                    ));
                }
                let remote_work_ids = self
                    .remote_folder_work_ids(
                        account_id,
                        &remote_folder_id,
                        cloud_folder.unwrap()["remoteCount"].as_i64().unwrap_or(0),
                        check,
                    )
                    .await?;
                self.store.call(
                    "favoriteFolderSetRemoteCount",
                    json!({
                        "accountId": account_id,
                        "accountRemoteId": remote_id,
                        "folderId": folder_id,
                        "folderRemoteId": remote_folder_id,
                        "remoteCount": current_cloud
                            .iter()
                            .find(|entry| entry["remoteId"].as_str() == Some(remote_folder_id.as_str()))
                            .map(|entry| entry["remoteCount"].clone())
                            .unwrap_or(Value::Null),
                        "remoteReadCount": remote_work_ids.len(),
                    }),
                )?;
                for operation in folder_adds_to_verify
                    .iter()
                    .filter(|entry| entry["folderId"].as_str() == Some(folder_id.as_str()))
                {
                    let Some(work_id) = operation["workId"].as_str() else {
                        continue;
                    };
                    if !remote_work_ids.contains(work_id) {
                        unconfirmed.push(operation.clone());
                        continue;
                    }
                    self.store.call(
                        "favoriteWriteComplete",
                        json!({ "accountId": account_id, "operationId": operation["id"] }),
                    )?;
                    completed_items.push(json!({
                        "kind": operation["kind"],
                        "folderId": operation["folderId"],
                        "workId": operation["workId"],
                        "title": operation["title"],
                        "outcome": "visible-after-refresh",
                    }));
                    synced += 1;
                }
            }
            if !unconfirmed.is_empty() {
                // A single work the platform silently drops must not stall the
                // whole queue: explicit unavailability is skipped, every other
                // item gets one more add attempt, and anything still pending
                // after the refresh is reported instead of silently dropped.
                let mut pending: Vec<Value> = unconfirmed.clone();
                let mut retried: Vec<Value> = Vec::new();
                for operation in &unconfirmed {
                    let folder_id = operation["folderId"].as_str().unwrap_or("").to_string();
                    let folder = current_local
                        .iter()
                        .find(|entry| entry["id"].as_str() == Some(folder_id.as_str()))
                        .cloned();
                    let Some(work_id) = operation["workId"].as_str().map(str::to_string) else {
                        continue;
                    };
                    let Some(remote_folder_id) = folder
                        .as_ref()
                        .and_then(|f| f["remoteId"].as_str().map(str::to_string))
                    else {
                        continue;
                    };
                    let mut item_type = "2".to_string();
                    match self
                        .request(
                            account_id,
                            Operation::Detail,
                            Self::params(&[("aweme_id", &work_id)]),
                        )
                        .await
                        .and_then(|raw| mylike_douyin::parse::parse_favorite_state(&raw, &work_id))
                    {
                        Ok(state) => {
                            if state["work"]["mediaType"].as_str() == Some("gallery") {
                                item_type = state["type"].as_str().unwrap_or("68").to_string();
                            }
                        }
                        Err(error) => {
                            if matches!(error.code, "CONTENT_UNAVAILABLE" | "WORK_UNAVAILABLE") {
                                self.skip_unconfirmed(
                                    account_id,
                                    operation,
                                    &error.message,
                                    &mut pending,
                                    &mut skipped,
                                    &mut skipped_items,
                                )?;
                                continue;
                            }
                            return Err(error);
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(
                        WRITEBACK_WRITE_INTERVAL_MS as u64,
                    ))
                    .await;
                    let title = folder
                        .as_ref()
                        .and_then(|f| f["title"].as_str().map(str::to_string))
                        .unwrap_or_default();
                    let response = self
                        .request(
                            account_id,
                            Operation::FavoriteFolderAdd,
                            Self::params(&[
                                ("aweme_id", &work_id),
                                ("item_ids", &work_id),
                                ("item_type", &item_type),
                                ("to_collects_id", &remote_folder_id),
                                ("collects_name", &title),
                                ("update_collects_sort", "true"),
                            ]),
                        )
                        .await;
                    match response {
                        Ok(response) => {
                            mylike_douyin::parse::parse_write_result(&response)?;
                            retried.push(operation.clone());
                        }
                        Err(error) => {
                            if matches!(error.code, "CONTENT_UNAVAILABLE" | "WORK_UNAVAILABLE") {
                                self.skip_unconfirmed(
                                    account_id,
                                    operation,
                                    &error.message,
                                    &mut pending,
                                    &mut skipped,
                                    &mut skipped_items,
                                )?;
                                continue;
                            }
                            return Err(error);
                        }
                    }
                }
                if !retried.is_empty() {
                    let refreshed = self.folders(account_id, check, &remote_id).await?;
                    let retried_folders: BTreeSet<String> = retried
                        .iter()
                        .filter_map(|operation| operation["folderId"].as_str().map(str::to_string))
                        .collect();
                    for folder_id in retried_folders {
                        let folder = current_local
                            .iter()
                            .find(|entry| entry["id"].as_str() == Some(folder_id.as_str()))
                            .cloned();
                        let folder_remote_id = folder
                            .as_ref()
                            .and_then(|f| f["remoteId"].as_str())
                            .filter(|id| !id.is_empty())
                            .map(str::to_string);
                        let remote_folder_id = folder_remote_id
                            .clone()
                            .unwrap_or_else(|| folder_id.clone());
                        let cloud_folder = refreshed
                            .iter()
                            .find(|entry| {
                                entry["remoteId"].as_str() == Some(remote_folder_id.as_str())
                            })
                            .cloned();
                        let Some(cloud_folder) =
                            cloud_folder.filter(|_| folder_remote_id.is_some())
                        else {
                            return Err(AppError::new(
                                "FOLDER_CHANGED",
                                "写回后无法核实目标云端收藏夹，待写回操作已保留。",
                            ));
                        };
                        let remote_work_ids = self
                            .remote_folder_work_ids(
                                account_id,
                                &remote_folder_id,
                                cloud_folder["remoteCount"].as_i64().unwrap_or(0),
                                check,
                            )
                            .await?;
                        self.store.call(
                            "favoriteFolderSetRemoteCount",
                            json!({
                                "accountId": account_id,
                                "accountRemoteId": remote_id,
                                "folderId": folder_id,
                                "folderRemoteId": remote_folder_id,
                                "remoteCount": cloud_folder["remoteCount"],
                                "remoteReadCount": remote_work_ids.len(),
                            }),
                        )?;
                        for operation in retried
                            .iter()
                            .filter(|entry| entry["folderId"].as_str() == Some(folder_id.as_str()))
                        {
                            let Some(work_id) = operation["workId"].as_str() else {
                                continue;
                            };
                            let operation_id = operation["id"].as_str();
                            if !pending
                                .iter()
                                .any(|entry| entry["id"].as_str() == operation_id)
                            {
                                continue;
                            }
                            if !remote_work_ids.contains(work_id) {
                                self.skip_unconfirmed(
                                    account_id,
                                    operation,
                                    "平台接受写回但刷新后仍未出现在收藏夹；已跳过（本机关联保留，下次写回会再核对）。",
                                    &mut pending,
                                    &mut skipped,
                                    &mut skipped_items,
                                )?;
                                continue;
                            }
                            self.store.call(
                                "favoriteWriteComplete",
                                json!({ "accountId": account_id, "operationId": operation["id"] }),
                            )?;
                            completed_items.push(json!({
                                "kind": operation["kind"],
                                "folderId": operation["folderId"],
                                "workId": operation["workId"],
                                "title": operation["title"],
                                "outcome": "visible-after-retry",
                            }));
                            synced += 1;
                            pending.retain(|entry| entry["id"].as_str() != operation_id);
                        }
                    }
                }
                if !pending.is_empty() {
                    self.state.lock().unwrap().sync_plan = None;
                    let first = &pending[0];
                    let diagnostic = pending
                        .iter()
                        .map(|operation| {
                            format!(
                                "{}:{}",
                                operation["folderId"].as_str().unwrap_or(""),
                                operation["workId"].as_str().unwrap_or("")
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(",");
                    return Err(AppError::new(
                        "WRITE_UNCONFIRMED",
                        format!(
                            "云端接口接受了写回请求，但刷新后仍有 {} 个作品未出现在收藏夹列表；队列已保留。folderId={} workId={}",
                            pending.len(),
                            first["folderId"].as_str().unwrap_or(""),
                            first["workId"].as_str().unwrap_or(""),
                        ),
                    )
                    .with_diagnostic(format!("未确认项目 folderId:workId={diagnostic}")));
                }
            }
        }

        let remaining = self
            .store
            .call("favoriteWritePending", json!({ "accountId": account_id }))?;
        if operations.len() <= batch.len() {
            self.state.lock().unwrap().sync_plan = None;
        }
        self.sink.changed(false);
        Ok(json!({
            "synced": synced,
            "remaining": remaining,
            "scopeRemaining": operations.len() - batch.len(),
            "skipped": skipped,
            "completedItems": completed_items,
            "skippedItems": skipped_items,
            "truncated": operations.len() > batch.len(),
        }))
    }

    // ------------------------------------------------------------ drawer import

    /// `favoriteDrawerImport`: import a collection link into a local drawer.
    pub async fn import_drawer_from_link(
        &self,
        account_id: &str,
        link: &str,
        title: Option<&str>,
        check: &Check,
        on_progress: Option<DrawerProgressFn>,
    ) -> Result<Value, AppError> {
        let account = self.identity_account(account_id, check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        if let Some(on_progress) = &on_progress {
            on_progress(DrawerImportProgress {
                phase: "resolving",
                page: 0,
                imported: 0,
                skipped: 0,
                title: title.unwrap_or("").trim().to_string(),
                drawer_id: None,
            });
        }
        let mut parsed = parse_mix_link(link);
        if let MixLink::Short { url } = &parsed {
            let fetcher = self
                .short_link
                .clone()
                .ok_or_else(|| AppError::new("NETWORK_ERROR", "短链接解析不可用。"))?;
            parsed = resolve_mix_short_link(url, fetcher.as_ref());
            check.call()?;
        }
        let mut mix_title = title.unwrap_or("").trim().to_string();
        let mix_id = match &parsed {
            MixLink::Mix { mix_id } => mix_id.clone(),
            MixLink::Work { work_id } => {
                let raw = self
                    .request(
                        account_id,
                        Operation::Detail,
                        Self::params(&[("aweme_id", work_id)]),
                    )
                    .await?;
                check.call()?;
                let mix = mylike_douyin::parse::parse_work_mix(&raw, work_id)?;
                if mix.is_null() {
                    return Err(AppError::new(
                        "INVALID_INPUT",
                        "这个作品不属于任何合集，无法作为合集导入。",
                    ));
                }
                if mix_title.is_empty() {
                    if let Some(name) = mix["name"].as_str() {
                        mix_title = name.chars().take(30).collect();
                    }
                }
                mix["id"].as_str().unwrap_or("").to_string()
            }
            other => {
                return Err(AppError::new(
                    "INVALID_INPUT",
                    match other {
                        MixLink::Invalid { reason } => reason.clone(),
                        MixLink::FavoriteMixes => {
                            "这是收藏合集页链接，请在选择要导入的合集后再导入。".to_string()
                        }
                        _ => "链接无法识别，请粘贴抖音合集链接。".to_string(),
                    },
                ))
            }
        };
        self.pull_collection(
            account_id,
            &remote_id,
            &mix_id,
            None,
            &mix_title,
            Some(json!({ "kind": "mix", "id": mix_id })),
            false,
            check,
            on_progress,
        )
        .await
    }

    /// `favoriteDrawerUpdateCollection`: re-read a drawer's collection.
    pub async fn refresh_drawer_from_collection(
        &self,
        account_id: &str,
        drawer_id: &str,
        check: &Check,
        on_progress: Option<DrawerProgressFn>,
    ) -> Result<Value, AppError> {
        let account = self.identity_account(account_id, check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let drawers = self
            .store
            .call("favoriteDrawers", json!({ "accountId": account_id }))?;
        let drawer = drawers
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|entry| entry["id"].as_str() == Some(drawer_id))
                    .cloned()
            })
            .ok_or_else(|| AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"))?;
        let source_id = drawer["source"]["id"].as_str().map(str::to_string);
        let Some(source_id) = source_id else {
            return Err(AppError::new(
                "INVALID_INPUT",
                "这个抽屉不是从合集链接导入的，没有可更新的合集。",
            ));
        };
        if let Some(on_progress) = &on_progress {
            on_progress(DrawerImportProgress {
                phase: "resolving",
                page: 0,
                imported: 0,
                skipped: 0,
                title: drawer["title"].as_str().unwrap_or("").to_string(),
                drawer_id: Some(drawer_id.to_string()),
            });
        }
        let title = drawer["title"].as_str().unwrap_or("").to_string();
        self.pull_collection(
            account_id,
            &remote_id,
            &source_id,
            Some(drawer_id.to_string()),
            &title,
            None,
            false,
            check,
            on_progress,
        )
        .await
    }

    /// `favoriteMixesList`: starred collections, marking imported ones.
    pub async fn list_favorite_mixes(
        &self,
        account_id: &str,
        check: &Check,
    ) -> Result<Vec<Value>, AppError> {
        let account = self.identity_account(account_id, check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let mut mixes: Vec<Value> = Vec::new();
        let mut seen: BTreeSet<String> = BTreeSet::new();
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut cursor = "0".to_string();
        for page in 0..MAX_IMPORT_PAGES {
            check.call()?;
            if visited.contains(&cursor) {
                return Err(AppError::new(
                    "CURSOR_STALLED",
                    "收藏合集分页游标重复，已停止读取。",
                ));
            }
            visited.insert(cursor.clone());
            let raw = self
                .request(
                    account_id,
                    Operation::MixList,
                    Self::params(&[("cursor", &cursor), ("count", "12")]),
                )
                .await?;
            check.call()?;
            let parsed = mylike_douyin::parse::parse_mix_list(&raw, true)?;
            let page_mixes = parsed["mixes"].as_array().cloned().unwrap_or_default();
            for mix in &page_mixes {
                let mix_id = mix["mixId"].as_str().unwrap_or("").to_string();
                if seen.insert(mix_id) {
                    mixes.push(mix.clone());
                }
            }
            if !parsed["hasMore"].as_bool().unwrap_or(false) {
                break;
            }
            if page_mixes.is_empty() {
                return Err(AppError::new(
                    "EMPTY_PAGE",
                    "收藏合集返回空列表但仍标记更多，已停止读取。",
                ));
            }
            if page + 1 >= MAX_IMPORT_PAGES {
                return Err(AppError::new(
                    "TOO_MANY_ITEMS",
                    "收藏合集分页过多，已停止读取，请稍后重试。",
                ));
            }
            cursor = parsed["cursor"].as_str().unwrap_or("").to_string();
            self.pause_import(check).await?;
        }
        let drawers = self
            .store
            .call("favoriteDrawers", json!({ "accountId": account_id }))?;
        let mut imported: BTreeMap<String, String> = BTreeMap::new();
        for drawer in drawers.as_array().cloned().unwrap_or_default() {
            if drawer["source"]["kind"].as_str() == Some("mix") {
                if let Some(id) = drawer["source"]["id"].as_str() {
                    imported.insert(
                        id.to_string(),
                        drawer["id"].as_str().unwrap_or("").to_string(),
                    );
                }
            }
        }
        Ok(mixes
            .into_iter()
            .map(|mut mix| {
                let mix_id = mix["mixId"].as_str().unwrap_or("").to_string();
                mix["importedDrawerId"] = imported
                    .get(&mix_id)
                    .map(|id| json!(id))
                    .unwrap_or(Value::Null);
                mix
            })
            .collect())
    }

    /// `favoriteDrawerImportBatch`.
    pub async fn import_drawers_from_mixes(
        &self,
        account_id: &str,
        mix_ids: &[String],
        retry: bool,
        check: &Check,
        on_progress: Option<DrawerProgressFn>,
    ) -> Result<Value, AppError> {
        let account = self.identity_account(account_id, check).await?;
        let remote_id = account["remoteId"].as_str().unwrap_or("").to_string();
        if remote_id.is_empty() {
            return Err(AppError::new("AUTH_REQUIRED", "请先登录并核验抖音账号。"));
        }
        let mut succeeded = 0usize;
        let mut skipped_collections = 0usize;
        let mut added = 0i64;
        let mut failures: Vec<Value> = Vec::new();
        let mut cancelled = false;
        for (index, mix_id) in mix_ids.iter().enumerate() {
            if index > 0 {
                if let Err(error) = self.pause_import(check).await {
                    if error.code == "CANCELLED" {
                        cancelled = true;
                        break;
                    }
                    return Err(error);
                }
            }
            let drawers = self
                .store
                .call("favoriteDrawers", json!({ "accountId": account_id }))?;
            let existing = drawers.as_array().and_then(|items| {
                items
                    .iter()
                    .find(|drawer| {
                        drawer["source"]["kind"].as_str() == Some("mix")
                            && drawer["source"]["id"].as_str() == Some(mix_id.as_str())
                    })
                    .cloned()
            });
            if existing.is_some() && !retry {
                skipped_collections += 1;
                if let Some(on_progress) = &on_progress {
                    let drawer = existing.clone().unwrap();
                    on_progress(DrawerImportProgress {
                        phase: "importing",
                        page: 0,
                        imported: 0,
                        skipped: 0,
                        title: drawer["title"].as_str().unwrap_or("").to_string(),
                        drawer_id: drawer["id"].as_str().map(str::to_string),
                    });
                }
                continue;
            }
            let tail: String = {
                let chars: Vec<char> = mix_id.chars().collect();
                chars[chars.len().saturating_sub(6)..].iter().collect()
            };
            let mut current_title = existing
                .as_ref()
                .and_then(|drawer| drawer["title"].as_str().map(str::to_string))
                .unwrap_or_else(|| format!("合集 {tail}"));
            let drawer_id = existing
                .as_ref()
                .and_then(|drawer| drawer["id"].as_str().map(str::to_string));
            let source = if existing.is_some() {
                None
            } else {
                Some(json!({ "kind": "mix", "id": mix_id }))
            };
            match self
                .pull_collection(
                    account_id,
                    &remote_id,
                    mix_id,
                    drawer_id,
                    existing
                        .as_ref()
                        .and_then(|drawer| drawer["title"].as_str())
                        .unwrap_or(""),
                    source,
                    true,
                    check,
                    on_progress.clone(),
                )
                .await
            {
                Ok(result) => {
                    if result["cancelled"].as_bool().unwrap_or(false) {
                        cancelled = true;
                        break;
                    }
                    succeeded += 1;
                    added += result["added"].as_i64().unwrap_or(0);
                    current_title = result["mixTitle"].as_str().unwrap_or("").to_string();
                }
                Err(error) => {
                    if error.code == "CANCELLED" {
                        cancelled = true;
                        break;
                    }
                    failures.push(json!({
                        "mixId": mix_id,
                        "title": current_title,
                        "message": error.message,
                    }));
                }
            }
        }
        Ok(json!({
            "cancelled": cancelled,
            "succeeded": succeeded,
            "skippedCollections": skipped_collections,
            "added": added,
            "failures": failures,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    async fn pull_collection(
        &self,
        account_id: &str,
        remote_id: &str,
        mix_id: &str,
        mut drawer_id: Option<String>,
        title: &str,
        mut source: Option<Value>,
        auto_suffix_title: bool,
        check: &Check,
        on_progress: Option<DrawerProgressFn>,
    ) -> Result<Value, AppError> {
        let mut mix_title = title.to_string();
        let mut drawer = Value::Null;
        let mut added = 0i64;
        let mut skipped = 0i64;
        let mut pages = 0usize;
        let mut visited: BTreeSet<String> = BTreeSet::new();
        let mut cursor = "0".to_string();
        let token = CancelToken::new();
        let result: Result<Value, AppError> = async {
            for page in 0..MAX_IMPORT_PAGES {
                check.call()?;
                if visited.contains(&cursor) {
                    return Err(AppError::new(
                        "CURSOR_STALLED",
                        "合集分页游标重复，已停止导入。",
                    ));
                }
                visited.insert(cursor.clone());
                let raw = self
                    .request(
                        account_id,
                        Operation::MixItems,
                        Self::params(&[
                            ("mix_id", mix_id),
                            ("cursor", &cursor),
                            ("count", "20"),
                        ]),
                    )
                    .await?;
                check.call()?;
                let data = mylike_douyin::parse::parse_mix_page(&raw, mix_id, true)?;
                let items = data["items"].as_array().cloned().unwrap_or_default();
                let has_more = data["hasMore"].as_bool().unwrap_or(false);
                if page == 0 {
                    if items.is_empty() && !has_more {
                        return Err(AppError::new(
                            "EMPTY_PAGE",
                            "这个合集里没有可以导入的作品。",
                        ));
                    }
                    if mix_title.is_empty() {
                        let fallback = format!("合集 {}", {
                            let chars: Vec<char> = mix_id.chars().collect();
                            chars[chars.len().saturating_sub(6)..].iter().collect::<String>()
                        });
                        let name = data["mix"]["name"].as_str().unwrap_or(&fallback);
                        mix_title = name.chars().take(30).collect();
                    }
                }
                let mut saved: Option<Value> = None;
                let mut title_candidate = mix_title.clone();
                let mut attempt = 0usize;
                while saved.is_none() {
                    match self.store.call(
                        "favoriteDrawerImport",
                        json!({
                            "accountId": account_id,
                            "remoteId": remote_id,
                            "title": title_candidate,
                            "drawerId": drawer_id,
                            "source": source,
                            "works": items,
                        }),
                    ) {
                        Ok(value) => {
                            saved = Some(value);
                            mix_title = title_candidate.clone();
                        }
                        Err(error) => {
                            if error.code != "FOLDER_EXISTS" {
                                return Err(error);
                            }
                            if !auto_suffix_title || drawer_id.is_some() || attempt >= 99 {
                                return Err(AppError::new(
                                    "FOLDER_EXISTS",
                                    format!(
                                        "已有同名抽屉或收藏夹“{title_candidate}”，请填写其他抽屉名称后重试。"
                                    ),
                                ));
                            }
                            title_candidate = suffixed_mix_title(&mix_title, attempt + 2);
                            attempt += 1;
                        }
                    }
                }
                let saved = saved.unwrap();
                drawer_id = saved["drawer"]["id"].as_str().map(str::to_string);
                source = None;
                drawer = saved["drawer"].clone();
                added += saved["added"].as_i64().unwrap_or(0);
                skipped += saved["skipped"].as_i64().unwrap_or(0);
                pages += 1;
                if let Some(on_progress) = &on_progress {
                    on_progress(DrawerImportProgress {
                        phase: "importing",
                        page: pages,
                        imported: added,
                        skipped,
                        title: mix_title.clone(),
                        drawer_id: drawer_id.clone(),
                    });
                }
                self.sink.changed(false);
                if !has_more {
                    return Ok(json!({
                        "cancelled": false,
                        "drawer": drawer,
                        "mixId": mix_id,
                        "mixTitle": mix_title,
                        "added": added,
                        "skipped": skipped,
                        "pages": pages,
                    }));
                }
                cursor = data["cursor"].as_str().unwrap_or("").to_string();
                self.pause_import(check).await?;
            }
            Err(AppError::new(
                "TOO_MANY_ITEMS",
                "合集分页过多，已停止导入；已导入的内容保留在抽屉中。",
            ))
        }
        .await;
        match result {
            Ok(value) => Ok(value),
            Err(error) => {
                if error.code == "CANCELLED" {
                    return Ok(json!({
                        "cancelled": true,
                        "drawer": drawer,
                        "mixId": mix_id,
                        "mixTitle": mix_title,
                        "added": added,
                        "skipped": skipped,
                        "pages": pages,
                    }));
                }
                if added > 0 {
                    self.sink.changed(false);
                }
                Err(error)
            }
        }
        .map(|value| {
            let _ = &token;
            value
        })
    }

    async fn pause_import(&self, check: &Check) -> Result<(), AppError> {
        let until = self.clock.now_ms() + IMPORT_PAGE_INTERVAL_MS;
        while self.clock.now_ms() < until {
            let remaining = until - self.clock.now_ms();
            tokio::time::sleep(std::time::Duration::from_millis(
                remaining.clamp(0, 200) as u64
            ))
            .await;
            check.call()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::traits::{FakeCloud, FakeStore, FixedIdentity, ManualClock, RecordingSink};
    use crate::verify::VerifyOptions;

    const ACC: &str = "account-a";
    const BIG_FOLDER: &str = "9007199254740993999";

    fn scope() -> Value {
        json!({
            "accountId": ACC,
            "queueId": "queue-1",
            "revision": 3,
            "workId": "1001",
        })
    }

    fn detail(collected: bool) -> Value {
        json!({
            "status_code": 0,
            "aweme_detail": {
                "aweme_id": "1001",
                "desc": "作品",
                "create_time": 1_700_000_000,
                "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA1234" },
                "video": { "duration": 1000 },
                "statistics": { "digg_count": 1 },
                "collect_stat": if collected { "1" } else { "0" },
                "user_digged": 1,
                "aweme_type": 0
            }
        })
    }

    fn folders_reply(ids: &[(&str, &str)]) -> Value {
        json!({
            "status_code": 0,
            "has_more": 0,
            "cursor": 0,
            "collects_list": ids.iter().map(|(id, title)| json!({
                "collects_id_str": id,
                "collects_name": title,
                "aweme_count": 1,
                "status": 1
            })).collect::<Vec<_>>(),
        })
    }

    fn folder_items_reply(ids: &[&str]) -> Value {
        json!({
            "status_code": 0,
            "has_more": 0,
            "cursor": 0,
            "aweme_list": ids.iter().map(|id| json!({
                "aweme_id": id,
                "desc": "作品",
                "create_time": 1_700_000_000,
                "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA1234" },
                "video": { "duration": 1000 },
                "statistics": { "digg_count": 1 }
            })).collect::<Vec<_>>(),
        })
    }

    struct Harness {
        actions: FavoriteActions,
        store: Arc<FakeStore>,
        cloud: Arc<FakeCloud>,
    }

    fn harness(sync_to_cloud: bool) -> Harness {
        let store = Arc::new(FakeStore::new());
        let cloud = Arc::new(FakeCloud::new());
        let sink = Arc::new(RecordingSink::new());
        store
            .set("accounts", |_| {
                Ok(json!([{ "id": ACC, "remoteId": "remote-a", "name": "主号" }]))
            })
            .set("queueState", |_| {
                Ok(json!({
                    "queueId": "queue-1",
                    "revision": 3,
                    "work": { "id": "1001", "title": "作品", "author": "作者",
                              "publishedAt": 1_700_000_000, "coverUrl": Value::Null,
                              "mediaType": "video", "isLive": false }
                }))
            })
            .set("favoriteWriteGuard", |_| Ok(Value::Null))
            .set("appPreferences", move |_| {
                Ok(json!({ "syncFavoritesToCloud": sync_to_cloud }))
            })
            .set("favoriteStatus", |_| {
                Ok(json!({ "collected": false, "synced": true }))
            })
            .set("favoriteFolders", |_| {
                Ok(json!([{
                    "id": BIG_FOLDER,
                    "title": "云端夹",
                    "remoteId": BIG_FOLDER,
                    "localOnly": false,
                    "managedLocally": false,
                    "remoteCount": 1,
                    "localCount": 0,
                    "private": false
                }]))
            })
            .set("favoriteFolderMemberships", |_| Ok(json!([])))
            .set("libraryOverview", |_| Ok(json!({ "favorites": 12 })))
            .set("favoriteConfirm", |_| Ok(Value::Null))
            .set("favoriteForgetFolderWork", |_| Ok(Value::Null))
            .set("favoriteFolderUnsyncedWorkIds", |_| Ok(json!([])))
            .set("favoriteLocalFolderCreate", |input| {
                Ok(json!({
                    "id": input["id"],
                    "title": input["title"],
                    "localOnly": true,
                    "managedLocally": true,
                    "remoteCount": 0,
                    "localCount": 0
                }))
            })
            .set("favoriteLinkFolder", |_| Ok(Value::Null))
            .set("favoriteLocalFolderEdit", |input| {
                Ok(json!({ "id": input["folderId"], "title": input["title"] }))
            })
            .set("favoriteCloudFolderEdit", |input| {
                Ok(json!({ "id": input["folderId"], "title": input["title"] }))
            })
            .set("favoriteCloudFolderDelete", |input| {
                Ok(json!({ "folderId": input["folderId"], "title": "云端夹", "localCount": 0 }))
            })
            .set("favoriteHiddenFolderIds", |_| Ok(json!([])));
        let actions = FavoriteActions::new(
            store.clone(),
            cloud.clone(),
            Arc::new(FixedIdentity::remote(ACC, "remote-a")),
            sink,
            Arc::new(crate::traits::DirectLane),
            Arc::new(ManualClock::new(1_000)),
        )
        .with_verify(VerifyOptions {
            attempts: 3,
            interval_ms: 1,
        });
        Harness {
            actions,
            store,
            cloud,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn opens_locally_without_cloud_reads_when_writeback_is_off() {
        let h = harness(false);
        let editor = h.actions.open(&scope(), true).await.unwrap();
        assert!(editor["token"].as_str().is_some());
        assert_eq!(editor["collected"], false);
        assert_eq!(editor["localCount"], 12);
        assert_eq!(h.cloud.call_count(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn save_with_writeback_off_stays_local() {
        let h = harness(false);
        let editor = h.actions.open(&scope(), false).await.unwrap();
        let token = editor["token"].as_str().unwrap().to_string();
        let result = h
            .actions
            .save(ACC, &token, &[BIG_FOLDER.to_string()], &[])
            .await
            .unwrap();
        assert_eq!(result["collected"], true);
        assert_eq!(result["foldersAdded"], 1);
        assert_eq!(h.cloud.call_count(), 0);
        assert_eq!(h.store.calls_of("favoriteConfirm").len(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn save_writes_and_reads_back_before_confirming() {
        let h = harness(true);
        h.cloud.reply(Operation::Detail, detail(false));
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        h.cloud
            .reply(Operation::FavoriteAdd, json!({ "status_code": 0 }));
        // Read-back: the first detail after the write already reports collected.
        h.cloud.reply(Operation::Detail, detail(true));
        h.cloud
            .reply(Operation::FavoriteFolderAdd, json!({ "status_code": 0 }));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["1001"]));

        let editor = h.actions.open(&scope(), false).await.unwrap();
        let token = editor["token"].as_str().unwrap().to_string();
        let result = h
            .actions
            .save(ACC, &token, &[BIG_FOLDER.to_string()], &[])
            .await
            .unwrap();
        assert_eq!(result["foldersAdded"], 1);
        // The folder id stays a string above 2^53 all the way to the platform.
        let folder_adds = h.cloud.calls_of(Operation::FavoriteFolderAdd);
        assert_eq!(folder_adds[0]["to_collects_id"], BIG_FOLDER);
        // Both writes were confirmed by a read-back.
        assert!(h.cloud.calls_of(Operation::Detail).len() >= 2);
        assert!(!h.cloud.calls_of(Operation::FolderItems).is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn unconfirmed_write_keeps_the_local_record_and_reports_it() {
        let h = harness(true);
        h.cloud.reply(Operation::Detail, detail(false));
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        h.cloud
            .reply(Operation::FavoriteAdd, json!({ "status_code": 0 }));
        // Every read-back still reports "not collected" (silent rate limiting).
        h.cloud.reply(Operation::Detail, detail(false));

        let editor = h.actions.open(&scope(), false).await.unwrap();
        let token = editor["token"].as_str().unwrap().to_string();
        let error = h.actions.save(ACC, &token, &[], &[]).await.unwrap_err();
        assert_eq!(error.code, "WRITE_UNCONFIRMED");
        assert!(h.store.calls_of("favoriteConfirm").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn creates_a_cloud_folder_and_links_it_after_read_back() {
        let h = harness(true);
        // The list before the create does not contain the new folder yet.
        h.cloud.reply(Operation::Folders, folders_reply(&[]));
        h.cloud.reply(
            Operation::FavoriteFolderCreate,
            json!({
                "status_code": 0,
                "collects_info": {
                    "collects_id_str": BIG_FOLDER,
                    "collects_name": "新夹",
                    "aweme_count": 0,
                    "status": 1
                }
            }),
        );
        // The read-back listing does contain it.
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "新夹")]));
        let created = Arc::new(Mutex::new(String::new()));
        {
            let created = created.clone();
            h.store.set("favoriteLocalFolderCreate", move |input| {
                *created.lock().unwrap() = input["id"].as_str().unwrap_or("").to_string();
                Ok(json!({
                    "id": input["id"],
                    "title": input["title"],
                    "localOnly": true,
                    "managedLocally": true,
                    "remoteCount": 0,
                    "localCount": 0,
                    "private": false
                }))
            });
        }
        {
            let created = created.clone();
            h.store.set("favoriteFolders", move |_| {
                let id = created.lock().unwrap().clone();
                if id.is_empty() {
                    return Ok(json!([]));
                }
                Ok(json!([{
                    "id": id,
                    "title": "新夹",
                    "remoteId": BIG_FOLDER,
                    "localOnly": false,
                    "managedLocally": true,
                    "remoteCount": 0,
                    "localCount": 0,
                    "private": false
                }]))
            });
        }
        let editor = h.actions.open(&scope(), false).await.unwrap();
        let token = editor["token"].as_str().unwrap().to_string();
        let folder = h
            .actions
            .create_folder(ACC, &token, "新夹", false)
            .await
            .unwrap();
        assert_eq!(folder["title"], "新夹");
        let creates = h.cloud.calls_of(Operation::FavoriteFolderCreate);
        assert_eq!(creates[0]["action"], "1");
        assert_eq!(creates[0]["secret"], "0");
        let links = h.store.calls_of("favoriteLinkFolder");
        assert_eq!(links[0]["remoteId"], BIG_FOLDER);
    }

    #[tokio::test(start_paused = true)]
    async fn rename_cooldown_is_not_reported_as_success() {
        let h = harness(true);
        h.cloud.fail(
            Operation::FavoriteFolderCreate,
            AppError::new("API_REJECTED", "操作失败，请等待约 30 秒后重试。"),
        );
        let error = h
            .actions
            .rename_cloud_folder(ACC, BIG_FOLDER, "改名")
            .await
            .unwrap_err();
        assert_eq!(error.code, "API_REJECTED");
        assert!(h.store.calls_of("favoriteCloudFolderEdit").is_empty());
        let calls = h.cloud.calls_of(Operation::FavoriteFolderCreate);
        assert_eq!(calls[0]["action"], "0");
    }

    #[tokio::test(start_paused = true)]
    async fn finishes_a_deletion_the_listing_shows_as_gone() {
        let h = harness(true);
        h.cloud.fail(
            Operation::FavoriteFolderCreate,
            AppError::new("EMPTY_RESPONSE", "平台未返回明确的成功确认。"),
        );
        h.cloud.reply(Operation::Folders, folders_reply(&[]));
        let result = h
            .actions
            .delete_cloud_folder(ACC, BIG_FOLDER)
            .await
            .unwrap();
        assert_eq!(result["folderId"], BIG_FOLDER);
        assert_eq!(h.store.calls_of("favoriteCloudFolderDelete").len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn keeps_a_folder_the_listing_still_shows() {
        let h = harness(true);
        h.cloud.fail(
            Operation::FavoriteFolderCreate,
            AppError::new("EMPTY_RESPONSE", "平台未返回明确的成功确认。"),
        );
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        let error = h
            .actions
            .delete_cloud_folder(ACC, BIG_FOLDER)
            .await
            .unwrap_err();
        assert_eq!(error.code, "EMPTY_RESPONSE");
        assert!(h.store.calls_of("favoriteCloudFolderDelete").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn diff_is_read_only() {
        let h = harness(true);
        h.store.set("favoriteFolderWorks", |_| {
            Ok(json!([{ "id": "1001", "title": "作品" }]))
        });
        h.store
            .set("favoriteFolderSetRemoteCount", |_| Ok(Value::Null));
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["1002"]));
        let diff = h.actions.diff_folder(ACC, BIG_FOLDER).await.unwrap();
        assert_eq!(diff["localCount"], 1);
        assert_eq!(diff["add"][0]["id"], "1001");
        assert_eq!(diff["remoteOnly"][0]["id"], "1002");
        assert_eq!(diff["localOnly"], false);
        // No write operation was issued.
        assert!(h.cloud.calls_of(Operation::FavoriteFolderAdd).is_empty());
        assert!(h.cloud.calls_of(Operation::FavoriteAdd).is_empty());
    }

    /// Store handlers `sync_to_cloud` needs to write back one staged folder add.
    fn writeback_store(h: &Harness, operations: Value) {
        h.store
            .set("favoriteFolderWorkIds", |_| Ok(json!(["1001"])))
            .set("favoriteFolderSetRemoteCount", |_| Ok(Value::Null))
            .set("favoriteQueueWrite", |_| Ok(Value::Null))
            .set("favoriteStageLocalFolders", |_| Ok(Value::Null))
            .set("favoriteWriteOps", move |_| Ok(operations.clone()))
            .set("favoriteRememberFolder", |_| Ok(Value::Null))
            .set("favoriteWriteComplete", |_| Ok(Value::Null))
            .set("favoriteWritePending", |_| Ok(json!(0)));
    }

    #[tokio::test(start_paused = true)]
    async fn leftover_pending_folder_add_reports_write_unconfirmed() {
        use std::sync::atomic::AtomicBool;

        let h = harness(true);
        writeback_store(
            &h,
            json!([{
                "id": "op-1",
                "kind": "folder-add",
                "folderId": BIG_FOLDER,
                "workId": "1001",
                "title": "作品"
            }]),
        );
        // The platform accepts the add while the local folder is still linked;
        // the linkage then disappears (favoriteRememberFolder), so the item can
        // neither be retried nor confirmed and must stay pending.
        let linked = Arc::new(AtomicBool::new(true));
        {
            let linked = linked.clone();
            h.store.set("favoriteFolders", move |_| {
                Ok(json!([{
                    "id": BIG_FOLDER,
                    "title": "云端夹",
                    "remoteId": if linked.load(Ordering::SeqCst) {
                        json!(BIG_FOLDER)
                    } else {
                        Value::Null
                    },
                    "localOnly": false,
                    "managedLocally": false,
                    "remoteCount": 1,
                    "localCount": 0,
                    "private": false
                }]))
            });
        }
        {
            let linked = linked.clone();
            h.store.set("favoriteRememberFolder", move |_| {
                linked.store(false, Ordering::SeqCst);
                Ok(Value::Null)
            });
        }
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["2002"]));
        h.cloud
            .reply(Operation::FavoriteFolderAdd, json!({ "status_code": 0 }));

        let error = h
            .actions
            .sync_to_cloud(ACC, &Check::noop(), None, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, "WRITE_UNCONFIRMED");
        assert!(
            error.message.contains("仍有 1 个作品未出现在收藏夹列表"),
            "{}",
            error.message
        );
        assert!(
            error.message.contains(&format!("folderId={BIG_FOLDER}")),
            "{}",
            error.message
        );
        assert!(error.message.contains("workId=1001"), "{}", error.message);
        assert!(
            error
                .diagnostic
                .as_deref()
                .unwrap_or("")
                .contains(&format!("未确认项目 folderId:workId={BIG_FOLDER}:1001")),
            "{:?}",
            error.diagnostic
        );
        // The platform did accept the add itself; only the read-back never
        // showed the work in the folder listing.
        assert_eq!(h.cloud.calls_of(Operation::FavoriteFolderAdd).len(), 1);
        // A leftover pending item drops the cached sync plan.
        assert!(h.actions.state.lock().unwrap().sync_plan.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn retried_folder_add_visible_after_refresh_completes_and_records_counts() {
        let h = harness(true);
        writeback_store(
            &h,
            json!([{
                "id": "op-retry",
                "kind": "folder-add",
                "folderId": BIG_FOLDER,
                "workId": "1001",
                "title": "作品"
            }]),
        );
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        // The scan and the first read-back both miss the work; the listing
        // refreshed after the retry lists it.
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["2002"]));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["2002"]));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["1001"]));
        h.cloud.reply(Operation::Detail, detail(false));
        h.cloud
            .reply(Operation::FavoriteFolderAdd, json!({ "status_code": 0 }));

        let result = h
            .actions
            .sync_to_cloud(ACC, &Check::noop(), None, None)
            .await
            .unwrap();
        assert_eq!(result["synced"], 1);
        assert_eq!(result["skipped"], 0);
        assert_eq!(result["remaining"], 0);
        let completed = result["completedItems"].as_array().unwrap();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0]["outcome"], "visible-after-retry");
        assert_eq!(completed[0]["folderId"], BIG_FOLDER);
        assert_eq!(completed[0]["workId"], "1001");
        // One add in the batch and one on the retry; the detail read decides
        // the retry item type.
        assert_eq!(h.cloud.calls_of(Operation::FavoriteFolderAdd).len(), 2);
        assert_eq!(h.cloud.calls_of(Operation::Detail).len(), 1);
        assert_eq!(h.store.calls_of("favoriteWriteComplete").len(), 1);
        // Scan, first refresh and the refresh after the retry each record the
        // cloud listing counts; the last one comes from the retry refresh.
        let counts = h.store.calls_of("favoriteFolderSetRemoteCount");
        assert_eq!(counts.len(), 3);
        assert_eq!(counts[2]["accountId"], ACC);
        assert_eq!(counts[2]["accountRemoteId"], "remote-a");
        assert_eq!(counts[2]["folderId"], BIG_FOLDER);
        assert_eq!(counts[2]["folderRemoteId"], BIG_FOLDER);
        assert_eq!(counts[2]["remoteCount"], 1);
        assert_eq!(counts[2]["remoteReadCount"], 1);
    }

    #[tokio::test(start_paused = true)]
    async fn retried_folder_add_still_missing_after_refresh_is_skipped() {
        let h = harness(true);
        writeback_store(
            &h,
            json!([{
                "id": "op-skip",
                "kind": "folder-add",
                "folderId": BIG_FOLDER,
                "workId": "1001",
                "title": "作品"
            }]),
        );
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["2002"]));
        h.cloud.reply(Operation::Detail, detail(false));
        h.cloud
            .reply(Operation::FavoriteFolderAdd, json!({ "status_code": 0 }));

        let result = h
            .actions
            .sync_to_cloud(ACC, &Check::noop(), None, None)
            .await
            .unwrap();
        assert_eq!(result["synced"], 0);
        assert_eq!(result["skipped"], 1);
        let skipped = result["skippedItems"].as_array().unwrap();
        assert_eq!(skipped.len(), 1);
        assert_eq!(skipped[0]["workId"], "1001");
        assert!(skipped[0]["reason"]
            .as_str()
            .unwrap()
            .contains("平台接受写回但刷新后仍未出现在收藏夹"));
        // The skip completed the operation locally and emptied the queue.
        assert_eq!(h.store.calls_of("favoriteWriteComplete").len(), 1);
        assert_eq!(h.cloud.calls_of(Operation::FavoriteFolderAdd).len(), 2);
        assert!(h.actions.state.lock().unwrap().sync_plan.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn writeback_batch_reports_initial_writing_progress_before_processing() {
        let h = harness(true);
        writeback_store(
            &h,
            json!([
                {
                    "id": "op-1",
                    "kind": "favorite-add",
                    "folderId": Value::Null,
                    "workId": "1001",
                    "title": "作品一"
                },
                {
                    "id": "op-2",
                    "kind": "favorite-add",
                    "folderId": Value::Null,
                    "workId": "1002",
                    "title": "作品二"
                }
            ]),
        );
        h.cloud
            .reply(Operation::Folders, folders_reply(&[(BIG_FOLDER, "云端夹")]));
        h.cloud
            .reply(Operation::FolderItems, folder_items_reply(&["2002"]));
        h.cloud.reply(Operation::Detail, detail(false));
        h.cloud.reply(Operation::Detail, detail(true));
        let mut detail_1002 = detail(true);
        detail_1002["aweme_detail"]["aweme_id"] = json!("1002");
        h.cloud.reply(Operation::Detail, detail_1002);
        h.cloud
            .reply(Operation::FavoriteAdd, json!({ "status_code": 0 }));

        let events: Arc<Mutex<Vec<WritebackProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let on_progress: ProgressFn = {
            let events = events.clone();
            Arc::new(move |progress: WritebackProgress| {
                events.lock().unwrap().push(progress);
            })
        };
        let result = h
            .actions
            .sync_to_cloud(ACC, &Check::noop(), None, Some(on_progress))
            .await
            .unwrap();
        assert_eq!(result["synced"], 2);

        let events = events.lock().unwrap();
        assert_eq!(events[0].phase, "checking");
        let first_writing_index = events
            .iter()
            .position(|event| event.phase == "writing")
            .expect("initial writing progress");
        let first = &events[first_writing_index];
        assert_eq!(first.current, 0);
        assert_eq!(first.total, 2);
        assert_eq!(first.scope_remaining, 2);
        // The initial writing event precedes every processed-item event.
        assert!(events[..first_writing_index]
            .iter()
            .all(|event| event.phase != "writing"));
        let processed_writing: Vec<&WritebackProgress> = events
            .iter()
            .filter(|event| event.phase == "writing" && event.current > 0)
            .collect();
        assert_eq!(processed_writing.len(), 2);
        assert_eq!(processed_writing[0].current, 1);
        assert_eq!(processed_writing[0].total, 2);
        assert_eq!(processed_writing[0].scope_remaining, 1);
        assert_eq!(processed_writing[1].current, 2);
        assert_eq!(processed_writing[1].scope_remaining, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn missing_source_folder_reports_original_folder_gone() {
        let h = harness(false);
        let missing = "missing-folder";

        let moved = h
            .actions
            .move_to_folder(ACC, missing, BIG_FOLDER, &["1001".to_string()])
            .await
            .unwrap_err();
        assert_eq!(moved.code, "FOLDER_CHANGED");
        assert_eq!(moved.message, "原收藏夹已不存在，请重新读取。");

        let updated = h
            .actions
            .update_folder_memberships(ACC, missing, &[], &[], &["1001".to_string()])
            .await
            .unwrap_err();
        assert_eq!(updated.code, "FOLDER_CHANGED");
        assert_eq!(updated.message, "原收藏夹已不存在，请重新读取。");

        assert!(h.store.calls_of("favoriteForgetFolderWork").is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn missing_remove_folder_keeps_its_own_message() {
        let h = harness(false);
        let error = h
            .actions
            .remove_from_folder(ACC, "missing-folder", &["1001".to_string()])
            .await
            .unwrap_err();
        assert_eq!(error.code, "FOLDER_CHANGED");
        assert_eq!(error.message, "收藏夹已不存在，请重新读取。");
        assert!(h.store.calls_of("favoriteForgetFolderWork").is_empty());
    }
}
