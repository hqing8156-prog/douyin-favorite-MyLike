//! Favorites write surface: local/cloud folders, drawers, local media, write
//! queue staging, confirmation helpers (`storage/favorites.ts`).

use crate::favorites::{drawer_children, drawers, folders};
use crate::{bool_of, now_ms, opt_s, query_int, query_opt, query_rows, s, sql_err, Storage};
use mylike_core::{kept_cover_url, uuid_v4, AppError};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Map, Value};

pub(crate) fn verify_identity(
    st: &Storage,
    account_id: &str,
    remote_id: &str,
) -> Result<(), AppError> {
    let remote: Option<String> = query_opt(
        &st.conn,
        "SELECT remoteId FROM accounts WHERE id=?",
        [account_id],
    )?
    .and_then(|row| row["remoteId"].as_str().map(String::from));
    if remote.as_deref() != Some(remote_id) {
        return Err(AppError::new(
            "IDENTITY_MISMATCH",
            "账号身份已变化，收藏结果未写入其他账号。",
        ));
    }
    Ok(())
}

pub(crate) fn find_folder(
    st: &Storage,
    account_id: &str,
    folder_id: &str,
    include_containers: bool,
) -> Result<Option<Value>, AppError> {
    let list = folders(st, account_id, include_containers)?;
    Ok(list.as_array().and_then(|arr| {
        arr.iter()
            .find(|f| f["id"].as_str() == Some(folder_id))
            .cloned()
    }))
}

pub(crate) fn find_drawer(
    st: &Storage,
    account_id: &str,
    drawer_id: &str,
) -> Result<Option<Value>, AppError> {
    let list = drawers(st, account_id)?;
    Ok(list.as_array().and_then(|arr| {
        arr.iter()
            .find(|f| f["id"].as_str() == Some(drawer_id))
            .cloned()
    }))
}

pub(crate) fn queue_op(
    st: &Storage,
    account_id: &str,
    kind: &str,
    folder_id: &str,
    work_id: &str,
    title: &str,
    is_private: bool,
) -> Result<(), AppError> {
    st.conn
        .execute(
            "INSERT INTO favorite_write_ops(accountId,kind,folderId,workId,title,isPrivate,createdAt)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(accountId,kind,folderId,workId)
            DO UPDATE SET title=excluded.title,isPrivate=excluded.isPrivate",
            params![account_id, kind, folder_id, work_id, title, if is_private { 1 } else { 0 }, now_ms()],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn is_drawer(st: &Storage, account_id: &str, folder_id: &str) -> Result<bool, AppError> {
    Ok(query_opt(
        &st.conn,
        "SELECT 1 FROM favorite_drawers WHERE accountId=? AND folderId=?",
        params![account_id, folder_id],
    )?
    .is_some())
}

fn drawer_owner(
    st: &Storage,
    account_id: &str,
    folder_id: &str,
) -> Result<Option<String>, AppError> {
    Ok(query_opt(
        &st.conn,
        "SELECT drawerId FROM favorite_drawer_members WHERE accountId=? AND folderId=?",
        params![account_id, folder_id],
    )?
    .and_then(|row| row["drawerId"].as_str().map(String::from)))
}

/// `writeWork`: upsert work + insert `saved_items` with the given origin.
pub(crate) fn write_work(
    st: &Storage,
    account_id: &str,
    work: &Value,
    origin: &str,
) -> Result<bool, AppError> {
    let id = s(work, "id")?;
    let stored: Option<String> = st
        .conn
        .query_row("SELECT coverUrl FROM works WHERE id=?", [id], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()
        .map_err(sql_err)?
        .flatten();
    let cover = kept_cover_url(
        stored.as_deref(),
        work.get("coverUrl").and_then(Value::as_str),
        now_ms(),
    );
    st.conn
        .execute(
            "INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId,authorUrl,durationMs,awemeType,diggCount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=coalesce(excluded.coverUrl,works.coverUrl),mediaType=CASE WHEN works.mediaType='text' THEN 'text' ELSE excluded.mediaType END,isLive=excluded.isLive,authorId=coalesce(excluded.authorId,works.authorId),authorUrl=coalesce(excluded.authorUrl,works.authorUrl),durationMs=CASE WHEN excluded.durationMs>0 THEN excluded.durationMs ELSE works.durationMs END,awemeType=coalesce(excluded.awemeType,works.awemeType),diggCount=coalesce(excluded.diggCount,works.diggCount)",
            params![
                id,
                s(work, "title")?,
                s(work, "author")?,
                work.get("publishedAt").and_then(Value::as_i64).ok_or_else(AppError::invalid_input)?,
                cover,
                s(work, "mediaType")?,
                if bool_of(work, "isLive") { 1 } else { 0 },
                opt_s(work, "authorId"),
                opt_s(work, "authorUrl"),
                work.get("durationMs").and_then(Value::as_i64).unwrap_or(0),
                work.get("awemeType").and_then(Value::as_i64),
                work.get("diggCount").and_then(Value::as_i64),
            ],
        )
        .map_err(sql_err)?;
    st.conn
        .execute(
            "UPDATE works SET unavailableAt=NULL,unavailableCoverCached=0 WHERE id=? AND unavailableAt IS NOT NULL",
            [id],
        )
        .map_err(sql_err)?;
    let changed = st
        .conn
        .execute(
            "INSERT OR IGNORE INTO saved_items(accountId,workId,firstSeen,origin) VALUES(?,?,?,?)",
            params![account_id, id, now_ms(), origin],
        )
        .map_err(sql_err)?;
    Ok(changed > 0)
}

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

pub fn local_folder_create(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    let id = s(input, "id")?.to_string();
    let title = s(input, "title")?.to_string();
    let is_private = bool_of(input, "private");
    let queue_write = bool_of(input, "queueWrite");
    st.tx(|st| {
        if !remote_id.is_empty() {
            verify_identity(st, &account_id, &remote_id)?;
        }
        if folders(st, &account_id, false)?
            .as_array()
            .map(|arr| arr.iter().any(|f| f["title"].as_str() == Some(&title)))
            .unwrap_or(false)
        {
            return Err(AppError::new("FOLDER_EXISTS", "已有同名收藏夹，请直接选择。"));
        }
        let run = crate::favorites_task::current_task_id(st, &account_id)?.unwrap_or_else(|| "manual".into());
        st.conn
            .execute(
                "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)",
                params![&account_id, &id, &title, &run],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally) VALUES(?,?,NULL,1,?,1)",
                params![&account_id, &id, if is_private { 1 } else { 0 }],
            )
            .map_err(sql_err)?;
        if queue_write {
            queue_op(st, &account_id, "folder-create", &id, "", &title, is_private)?;
        }
        Ok(json!({
            "id": id,
            "remoteId": Value::Null,
            "localOnly": true,
            "managedLocally": true,
            "title": title,
            "remoteCount": 0,
            "localCount": 0,
            "private": is_private,
        }))
    })
}

pub fn local_folder_edit(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    let title = s(input, "title")?.to_string();
    st.tx(|st| {
        let folder = find_folder(st, &account_id, &folder_id, false)?;
        match &folder {
            Some(f) if bool_of(f, "managedLocally") => {}
            _ => return Err(AppError::new("LOCAL_FOLDER_ONLY", "只有本地创建的收藏夹可以在本机改名。")),
        }
        if folders(st, &account_id, false)?
            .as_array()
            .map(|arr| {
                arr.iter()
                    .any(|f| f["id"].as_str() != Some(folder_id.as_str()) && f["title"].as_str() == Some(&title))
            })
            .unwrap_or(false)
        {
            return Err(AppError::new("FOLDER_EXISTS", "已有同名收藏夹，请选择其他名称。"));
        }
        st.conn
            .execute(
                "UPDATE saved_folders SET title=? WHERE accountId=? AND id=?",
                params![&title, &account_id, &folder_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE favorite_folder_links SET localTitle=? WHERE accountId=? AND localId=?",
                params![&title, &account_id, &folder_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE favorite_write_ops SET title=? WHERE accountId=? AND folderId=? AND kind='folder-create'",
                params![&title, &account_id, &folder_id],
            )
            .map_err(sql_err)?;
        Ok(find_folder(st, &account_id, &folder_id, false)?.unwrap_or(Value::Null))
    })
}

pub fn cloud_folder_edit(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    let title = s(input, "title")?.to_string();
    st.tx(|st| {
        let list = folders(st, &account_id, false)?;
        let folder = list.as_array().and_then(|arr| {
            arr.iter()
                .find(|f| f["id"].as_str() == Some(&folder_id))
                .cloned()
        });
        let Some(folder) = folder else {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "云端收藏夹已变化，请重新读取。",
            ));
        };
        let remote = folder["remoteId"].as_str().unwrap_or("");
        if remote.is_empty() || bool_of(&folder, "localOnly") || bool_of(&folder, "managedLocally")
        {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "云端收藏夹已变化，请重新读取。",
            ));
        }
        if list
            .as_array()
            .map(|arr| {
                arr.iter().any(|f| {
                    f["id"].as_str() != Some(folder_id.as_str())
                        && f["title"].as_str() == Some(&title)
                })
            })
            .unwrap_or(false)
        {
            return Err(AppError::new(
                "FOLDER_EXISTS",
                "已有同名收藏夹，请选择其他名称。",
            ));
        }
        st.conn
            .execute(
                "UPDATE saved_folders SET title=? WHERE accountId=? AND id=?",
                params![&title, &account_id, &folder_id],
            )
            .map_err(sql_err)?;
        Ok(find_folder(st, &account_id, &folder_id, false)?.unwrap_or(Value::Null))
    })
}

pub fn cloud_folder_delete(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    st.tx(|st| {
        let folder = find_folder(st, &account_id, &folder_id, false)?;
        let Some(folder) = folder else {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "云端收藏夹已变化，请重新读取。",
            ));
        };
        let remote = folder["remoteId"].as_str().unwrap_or("");
        if remote.is_empty() || bool_of(&folder, "localOnly") {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "云端收藏夹已变化，请重新读取。",
            ));
        }
        let result = json!({
            "folderId": folder["id"],
            "title": folder["title"],
            "localCount": folder["localCount"],
        });
        for sql in [
            "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?",
            "DELETE FROM favorite_folder_overrides WHERE accountId=? AND folderId=?",
            "DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?",
        ] {
            st.conn
                .execute(sql, params![&account_id, &folder_id])
                .map_err(sql_err)?;
        }
        st.conn
            .execute(
                "UPDATE favorite_folder_links SET hiddenLocally=1 WHERE accountId=? AND localId=?",
                params![&account_id, &folder_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "DELETE FROM saved_members WHERE accountId=? AND folderId=?",
                params![&account_id, &folder_id],
            )
            .map_err(sql_err)?;
        Ok(result)
    })
}

fn remove_folder_record(st: &Storage, account_id: &str, folder_id: &str) -> Result<(), AppError> {
    for table in [
        "favorite_write_ops",
        "favorite_folder_overrides",
        "favorite_member_overrides",
    ] {
        st.conn
            .execute(
                &format!("DELETE FROM {table} WHERE accountId=? AND folderId=?"),
                params![account_id, folder_id],
            )
            .map_err(sql_err)?;
    }
    st.conn
        .execute(
            "DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?",
            params![account_id, folder_id],
        )
        .map_err(sql_err)?;
    st.conn
        .execute(
            "DELETE FROM saved_folders WHERE accountId=? AND id=?",
            params![account_id, folder_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn unlink_folder_record(st: &Storage, account_id: &str, folder_id: &str) -> Result<(), AppError> {
    st.conn
        .execute(
            "UPDATE favorite_folder_links SET localOnly=1,remoteId=NULL,managedLocally=1 WHERE accountId=? AND localId=?",
            params![account_id, folder_id],
        )
        .map_err(sql_err)?;
    st.conn
        .execute(
            "UPDATE saved_folders SET remoteCount=0 WHERE accountId=? AND id=?",
            params![account_id, folder_id],
        )
        .map_err(sql_err)?;
    st.conn
        .execute(
            "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=? AND kind IN ('folder-add','folder-remove')",
            params![account_id, folder_id],
        )
        .map_err(sql_err)?;
    Ok(())
}

pub fn reconcile_folders(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let live: std::collections::HashSet<String> = input
        .get("liveRemoteIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    st.tx(|st| {
        let mut removed = 0i64;
        let mut unlinked = 0i64;
        let list = folders(st, &account_id, false)?;
        for folder in list.as_array().cloned().unwrap_or_default() {
            if bool_of(&folder, "localOnly") {
                continue;
            }
            let Some(remote) = folder["remoteId"].as_str() else {
                continue;
            };
            if live.contains(remote) {
                continue;
            }
            let folder_id = folder["id"].as_str().unwrap_or("").to_string();
            let local_count = folder["localCount"].as_i64().unwrap_or(0);
            let pending = folder["pendingWrites"].as_i64().unwrap_or(0);
            if local_count == 0 && pending == 0 {
                remove_folder_record(st, &account_id, &folder_id)?;
                removed += 1;
            } else {
                unlink_folder_record(st, &account_id, &folder_id)?;
                unlinked += 1;
            }
        }
        Ok(json!({ "removed": removed, "unlinked": unlinked }))
    })
}

pub fn local_folder_delete(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    st.tx(|st| {
        let folder = find_folder(st, &account_id, &folder_id, false)?;
        let Some(folder) = folder else {
            return Err(AppError::new("LOCAL_FOLDER_ONLY", "只有本地创建的收藏夹可以在本机删除。"));
        };
        if !bool_of(&folder, "managedLocally") {
            return Err(AppError::new("LOCAL_FOLDER_ONLY", "只有本地创建的收藏夹可以在本机删除。"));
        }
        let result = json!({
            "folderId": folder["id"],
            "title": folder["title"],
            "localCount": folder["localCount"],
        });
        for sql in [
            "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?",
            "DELETE FROM favorite_folder_overrides WHERE accountId=? AND folderId=?",
            "DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?",
        ] {
            st.conn.execute(sql, params![&account_id, &folder_id]).map_err(sql_err)?;
        }
        let remote = folder["remoteId"].as_str().unwrap_or("");
        if !remote.is_empty() && !bool_of(&folder, "localOnly") {
            st.conn
                .execute(
                    "UPDATE favorite_folder_links SET hiddenLocally=1 WHERE accountId=? AND localId=?",
                    params![&account_id, &folder_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute("DELETE FROM saved_members WHERE accountId=? AND folderId=?", params![&account_id, &folder_id])
                .map_err(sql_err)?;
        } else {
            st.conn
                .execute("DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?", params![&account_id, &folder_id])
                .map_err(sql_err)?;
            st.conn
                .execute("DELETE FROM saved_folders WHERE accountId=? AND id=?", params![&account_id, &folder_id])
                .map_err(sql_err)?;
        }
        Ok(result)
    })
}

// ---------------------------------------------------------------------------
// Drawers
// ---------------------------------------------------------------------------

fn create_drawer(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = opt_s(input, "remoteId").unwrap_or("").to_string();
    let input_folder_id = input
        .get("folderId")
        .and_then(Value::as_str)
        .map(String::from);
    let folders_all = folders(st, &account_id, true)?;
    let drawer_id: String;
    let container: i64;
    if let Some(folder_id) = input_folder_id {
        container = 0;
        let folder = folders_all.as_array().and_then(|arr| {
            arr.iter()
                .find(|f| f["id"].as_str() == Some(folder_id.as_str()))
                .cloned()
        });
        if folder.is_none() {
            return Err(AppError::new(
                "FOLDER_CHANGED",
                "收藏夹已变化，请重新选择。",
            ));
        }
        if is_drawer(st, &account_id, &folder_id)? {
            return Err(AppError::new(
                "DRAWER_EXISTS",
                "这个收藏夹已经是抽屉了，请直接进入。",
            ));
        }
        if drawer_owner(st, &account_id, &folder_id)?.is_some() {
            return Err(AppError::new(
                "DRAWER_FOLDER_USED",
                "这个收藏夹已在其他抽屉中，请先从原抽屉移除。",
            ));
        }
        drawer_id = folder_id;
    } else {
        container = 1;
        let title = s(input, "title")?.trim().to_string();
        if !remote_id.is_empty() {
            verify_identity(st, &account_id, &remote_id)?;
        }
        if folders_all
            .as_array()
            .map(|arr| arr.iter().any(|f| f["title"].as_str() == Some(&title)))
            .unwrap_or(false)
        {
            return Err(AppError::new(
                "FOLDER_EXISTS",
                "已有同名收藏夹，请直接选择它作为抽屉。",
            ));
        }
        drawer_id = format!("local-{}", uuid_v4());
        let run = crate::favorites_task::current_task_id(st, &account_id)?
            .unwrap_or_else(|| "manual".into());
        st.conn
            .execute(
                "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)",
                params![&account_id, &drawer_id, &title, &run],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally) VALUES(?,?,NULL,1,1,1)",
                params![&account_id, &drawer_id],
            )
            .map_err(sql_err)?;
    }
    let position = query_int(
        &st.conn,
        "SELECT coalesce(max(position),-1)+1 AS p FROM favorite_drawers WHERE accountId=?",
        [&account_id],
    )?;
    st.conn
        .execute(
            "INSERT INTO favorite_drawers(accountId,folderId,position,createdAt,container) VALUES(?,?,?,?,?)",
            params![&account_id, &drawer_id, position, now_ms(), container],
        )
        .map_err(sql_err)?;
    find_drawer(st, &account_id, &drawer_id)?
        .ok_or_else(|| AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"))
}

pub fn drawer_create(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    st.tx(|st| create_drawer(st, input))
}

pub fn drawer_import(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    st.tx(|st| {
        let mut drawer_id = input.get("drawerId").and_then(Value::as_str).map(String::from);
        if drawer_id.is_none() {
            let title = input.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
            if title.is_empty() {
                return Err(AppError::new("INVALID_INPUT", "缺少抽屉名称。"));
            }
            let created = create_drawer(
                st,
                &json!({ "accountId": account_id, "remoteId": opt_s(input, "remoteId").unwrap_or(""), "title": title, "folderId": null }),
            )?;
            drawer_id = created["id"].as_str().map(String::from);
        } else if let Some(id) = &drawer_id {
            let row = query_opt(
                &st.conn,
                "SELECT container FROM favorite_drawers WHERE accountId=? AND folderId=?",
                params![&account_id, id],
            )?;
            let Some(row) = row else {
                return Err(AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"));
            };
            if row["container"].as_i64().unwrap_or(0) == 0 {
                return Err(AppError::new("INVALID_INPUT", "只能向本地容器抽屉导入合集。"));
            }
        }
        let drawer_id = drawer_id.unwrap_or_default();
        if let Some(source) = input.get("source").filter(|v| !v.is_null()) {
            let kind = source.get("kind").and_then(Value::as_str).unwrap_or("");
            let source_id = source.get("id").and_then(Value::as_str).unwrap_or("");
            let valid_id = (1..=30).contains(&source_id.len()) && source_id.bytes().all(|b| b.is_ascii_digit());
            if kind != "mix" || !valid_id {
                return Err(AppError::new("INVALID_INPUT", "合集来源无效。"));
            }
            let now = now_ms();
            st.conn
                .execute(
                    "INSERT INTO favorite_drawer_sources(accountId,drawerId,kind,sourceId,createdAt,updatedAt) VALUES(?,?,?,?,?,?)
                    ON CONFLICT(accountId,drawerId) DO UPDATE SET kind=excluded.kind,sourceId=excluded.sourceId,updatedAt=excluded.updatedAt",
                    params![&account_id, &drawer_id, kind, source_id, now, now],
                )
                .map_err(sql_err)?;
        }
        let run = crate::favorites_task::current_task_id(st, &account_id)?.unwrap_or_else(|| "manual".into());
        let works = input.get("works").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut added = 0i64;
        let mut skipped = 0i64;
        for work in &works {
            let work_id = s(work, "id")?.to_string();
            write_work(st, &account_id, work, "drawer-import")?;
            let changed = st
                .conn
                .execute(
                    "INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)",
                    params![&account_id, &drawer_id, &work_id, &run],
                )
                .map_err(sql_err)?;
            if changed > 0 {
                added += 1;
            } else {
                skipped += 1;
            }
        }
        Ok(json!({
            "drawer": find_drawer(st, &account_id, &drawer_id)?.unwrap_or(Value::Null),
            "added": added,
            "skipped": skipped,
        }))
    })
}

fn unique_drawer_title(st: &Storage, account_id: &str, raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    let base_src = if trimmed.is_empty() {
        "本地视频夹"
    } else {
        trimmed
    };
    let base: String = base_src.chars().take(30).collect();
    let titles: std::collections::HashSet<String> = folders(st, account_id, true)?
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|f| f["title"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if !titles.contains(&base) {
        return Ok(base);
    }
    for index in 2..1000 {
        let suffix = format!(" ({index})");
        let keep = 30 - suffix.chars().count();
        let candidate = format!("{}{}", base.chars().take(keep).collect::<String>(), suffix);
        if !titles.contains(&candidate) {
            return Ok(candidate);
        }
    }
    let head: String = base.chars().take(20).collect();
    Ok(format!("{head} {}", now_ms()))
}

pub fn local_folder_register(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    st.tx(|st| {
        let mut created: Vec<Value> = Vec::new();
        let input_folders = input.get("folders").and_then(Value::as_array).cloned().unwrap_or_default();
        for folder in &input_folders {
            let raw_title = folder.get("title").and_then(Value::as_str).unwrap_or("");
            let title = unique_drawer_title(st, &account_id, raw_title)?;
            let drawer = create_drawer(
                st,
                &json!({ "accountId": account_id, "remoteId": remote_id, "title": title, "folderId": null }),
            )?;
            let drawer_id = drawer["id"].as_str().unwrap_or("").to_string();
            st.conn
                .execute(
                    "UPDATE favorite_drawers SET localMedia=1 WHERE accountId=? AND folderId=?",
                    params![&account_id, &drawer_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "UPDATE favorite_folder_links SET localMedia=1 WHERE accountId=? AND localId=?",
                    params![&account_id, &drawer_id],
                )
                .map_err(sql_err)?;
            let mut child_ids: Vec<Value> = Vec::new();
            let mut position = 0i64;
            let children = folder.get("children").and_then(Value::as_array).cloned().unwrap_or_default();
            for child in &children {
                let child_title = child.as_str().unwrap_or("");
                let child_id = format!("local-{}", uuid_v4());
                let trimmed: String = child_title.trim().chars().take(30).collect();
                let title_value = if trimmed.is_empty() { "未命名文件夹".to_string() } else { trimmed };
                st.conn
                    .execute(
                        "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)",
                        params![&account_id, &child_id, &title_value, "local"],
                    )
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localMedia) VALUES(?,?,NULL,1,1,1,1)",
                        params![&account_id, &child_id],
                    )
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)",
                        params![&account_id, &drawer_id, &child_id, position],
                    )
                    .map_err(sql_err)?;
                position += 1;
                child_ids.push(json!(child_id));
            }
            created.push(json!({ "id": drawer_id, "childIds": Value::Array(child_ids) }));
        }
        Ok(json!({ "drawers": Value::Array(created) }))
    })
}

fn json_string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

fn write_local_work(st: &Storage, entry: &Value) -> Result<(), AppError> {
    let work = entry.get("work").ok_or_else(AppError::invalid_input)?;
    let work_id = s(work, "id")?;
    let video_path = entry.get("videoPath").and_then(Value::as_str);
    let mut video_paths = json_string_list(entry.get("videoPaths"));
    if video_paths.is_empty() {
        if let Some(v) = video_path {
            video_paths.push(v.to_string());
        }
    }
    let image_paths = json_string_list(entry.get("imagePaths"));
    let first_video = video_path
        .map(String::from)
        .or_else(|| video_paths.first().cloned());
    st.conn
        .execute(
            "INSERT INTO local_works(workId,mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath,folderPath,scannedAt)
            VALUES(?,?,?,?,?,?,?,?,?)
            ON CONFLICT(workId) DO UPDATE SET mediaKind=excluded.mediaKind,videoPath=excluded.videoPath,
              videoPaths=excluded.videoPaths,imagePaths=excluded.imagePaths,textPath=excluded.textPath,
              coverPath=excluded.coverPath,folderPath=excluded.folderPath,scannedAt=excluded.scannedAt",
            params![
                work_id,
                s(entry, "kind")?,
                first_video,
                serde_json::to_string(&video_paths).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&image_paths).unwrap_or_else(|_| "[]".into()),
                entry.get("textPath").and_then(Value::as_str),
                entry.get("coverPath").and_then(Value::as_str),
                entry.get("folderPath").and_then(Value::as_str).unwrap_or(""),
                now_ms(),
            ],
        )
        .map_err(sql_err)?;
    Ok(())
}

pub fn local_folder_add_works(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    st.tx(|st| {
        let link = query_opt(
            &st.conn,
            "SELECT localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?",
            params![&account_id, &folder_id],
        )?;
        if link.and_then(|l| l["localMedia"].as_i64()).unwrap_or(0) == 0 {
            return Err(AppError::new("FOLDER_CHANGED", "本地视频夹已变化，请重新读取。"));
        }
        let works = input.get("works").and_then(Value::as_array).cloned().unwrap_or_default();
        let mut added = 0i64;
        for entry in &works {
            let work = entry.get("work").ok_or_else(AppError::invalid_input)?;
            let work_id = s(work, "id")?.to_string();
            write_work(st, &account_id, work, "local-import")?;
            write_local_work(st, entry)?;
            let changed = st
                .conn
                .execute(
                    "INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)",
                    params![&account_id, &folder_id, &work_id, "local"],
                )
                .map_err(sql_err)?;
            if changed > 0 {
                added += 1;
            }
        }
        Ok(json!({ "added": added }))
    })
}

pub fn parent_folder_path(folder_path: &str) -> Option<String> {
    let trimmed = folder_path.trim_end_matches(['\\', '/']);
    let chars: Vec<char> = trimmed.chars().collect();
    let index = chars
        .iter()
        .rposition(|c| *c == '\\' || *c == '/')
        .map(|i| i as i64)
        .unwrap_or(-1);
    if index <= 0 {
        return None;
    }
    let parent: String = chars[..index as usize].iter().collect();
    let is_drive = parent.len() == 2
        && parent.as_bytes()[0].is_ascii_alphabetic()
        && parent.as_bytes()[1] == b':';
    Some(if is_drive {
        format!("{parent}\\")
    } else {
        parent
    })
}

pub fn local_folder_source(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let drawer_id = s(input, "drawerId")?;
    let row = query_opt(
        &st.conn,
        "SELECT d.folderId AS id, coalesce(l.localTitle,f.title) AS title
        FROM favorite_drawers d
        JOIN saved_folders f ON f.accountId=d.accountId AND f.id=d.folderId
        LEFT JOIN favorite_folder_links l ON l.accountId=f.accountId AND l.localId=f.id
        WHERE d.accountId=? AND d.folderId=? AND coalesce(l.localMedia,0)=1
          AND coalesce(l.hiddenLocally,0)=0",
        params![account_id, drawer_id],
    )?;
    let Some(row) = row else {
        return Ok(Value::Null);
    };
    let folder_paths = |folder_id: &str| -> Result<Vec<String>, AppError> {
        let rows = query_rows(
            &st.conn,
            "SELECT DISTINCT lw.folderPath FROM saved_members s
            JOIN local_works lw ON lw.workId=s.workId
            WHERE s.accountId=? AND s.folderId=?",
            params![account_id, folder_id],
        )?;
        Ok(rows
            .into_iter()
            .filter_map(|r| r["folderPath"].as_str().map(String::from))
            .collect())
    };
    let id = row["id"].as_str().unwrap_or("").to_string();
    let children_rows = drawer_children(st, account_id, &id)?;
    let mut children: Vec<Value> = Vec::new();
    for child in &children_rows {
        let child_id = child["id"].as_str().unwrap_or("");
        let paths = folder_paths(child_id)?;
        children.push(json!({
            "id": child["id"],
            "title": child["title"],
            "path": paths.first().cloned().map(Value::String).unwrap_or(Value::Null),
        }));
    }
    let child_path = children
        .iter()
        .find_map(|c| c["path"].as_str().map(String::from));
    let roots = folder_paths(&id)?;
    let root = roots
        .first()
        .cloned()
        .or_else(|| child_path.as_deref().and_then(parent_folder_path));
    let Some(root) = root else {
        return Ok(Value::Null);
    };
    Ok(json!({
        "id": row["id"],
        "title": row["title"],
        "path": root,
        "children": Value::Array(children),
    }))
}

// --- local media sync ---------------------------------------------------------

pub(crate) fn parse_stored_paths(value: Option<&Value>) -> Vec<String> {
    let Some(text) = value.and_then(Value::as_str) else {
        return Vec::new();
    };
    if text.is_empty() {
        return Vec::new();
    }
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|v| {
            v.as_array().map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
        })
        .unwrap_or_default()
}

fn stored_work_files(
    kind: &str,
    video_path: Option<&Value>,
    video_paths: Option<&Value>,
    image_paths: Option<&Value>,
    text_path: Option<&Value>,
) -> Vec<String> {
    if kind == "video" {
        let paths = parse_stored_paths(video_paths);
        if !paths.is_empty() {
            return paths;
        }
        return video_path
            .and_then(Value::as_str)
            .map(|v| vec![v.to_string()])
            .unwrap_or_default();
    }
    if kind == "text" {
        return text_path
            .and_then(Value::as_str)
            .map(|v| vec![v.to_string()])
            .unwrap_or_default();
    }
    parse_stored_paths(image_paths)
}

fn scanned_work_files(work: &Value) -> Vec<String> {
    let kind = work.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "video" {
        let video_paths = work.get("videoPaths").and_then(Value::as_array).map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect::<Vec<_>>()
        });
        if let Some(paths) = video_paths.filter(|p| !p.is_empty()) {
            return paths;
        }
        return work
            .get("videoPath")
            .and_then(Value::as_str)
            .map(|v| vec![v.to_string()])
            .unwrap_or_default();
    }
    if kind == "text" {
        return work
            .get("textPath")
            .and_then(Value::as_str)
            .map(|v| vec![v.to_string()])
            .unwrap_or_default();
    }
    work.get("imagePaths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

fn scanned_work_cover_url(st: &Storage, kind: &str, work_id: &str) -> Value {
    if kind == "text" {
        Value::Null
    } else {
        Value::String(st.origin.local_cover(work_id))
    }
}

fn work_from_scan(st: &Storage, id: &str, scanned: &Value) -> Value {
    let kind = scanned
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("video");
    let title_src = scanned.get("title").and_then(Value::as_str).unwrap_or("");
    let title = mylike_core::slice_utf16(title_src, 500);
    let author_src = scanned.get("author").and_then(Value::as_str).unwrap_or("");
    let author = mylike_core::slice_utf16(author_src, 500);
    json!({
        "id": id,
        "title": if title.is_empty() { "未命名作品".to_string() } else { title },
        "author": author,
        "authorId": scanned.get("authorId").cloned().unwrap_or(Value::Null),
        "authorUrl": Value::Null,
        "publishedAt": scanned.get("publishedAt").cloned().unwrap_or(json!(0)),
        "coverUrl": scanned_work_cover_url(st, kind, id),
        "mediaType": kind,
        "isLive": false,
        "durationMs": 0,
        "awemeType": if kind == "gallery" { json!(68) } else { Value::Null },
        "diggCount": Value::Null,
    })
}

pub fn local_folder_sync(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let drawer_id = s(input, "drawerId")?.to_string();
    let root_path = s(input, "rootPath")?.to_string();
    st.tx(|st| {
        let link = query_opt(
            &st.conn,
            "SELECT localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?",
            params![&account_id, &drawer_id],
        )?;
        if link.and_then(|l| l["localMedia"].as_i64()).unwrap_or(0) == 0 {
            return Err(AppError::new("DRAWER_CHANGED", "本地视频夹已变化，请重新读取。"));
        }
        let run = "local";
        let before = query_rows(
            &st.conn,
            "SELECT m.folderId AS id, f.title AS title
            FROM favorite_drawer_members m
            JOIN saved_folders f ON f.accountId=m.accountId AND f.id=m.folderId
            WHERE m.accountId=? AND m.drawerId=?",
            params![&account_id, &drawer_id],
        )?;
        let mut child_by_title: std::collections::HashMap<String, String> = std::collections::HashMap::new();
        for child in &before {
            if let (Some(title), Some(id)) = (child["title"].as_str(), child["id"].as_str()) {
                child_by_title.insert(title.to_string(), id.to_string());
            }
        }
        let mut targets: Vec<(String, String, Vec<Value>)> = Vec::new();
        let mut kept: std::collections::HashSet<String> = std::collections::HashSet::new();
        let input_children = input.get("children").and_then(Value::as_array).cloned().unwrap_or_default();
        for child in &input_children {
            let raw_title = child.get("title").and_then(Value::as_str).unwrap_or("").trim();
            let title: String = raw_title.chars().take(30).collect();
            let title = if title.is_empty() { "未命名文件夹".to_string() } else { title };
            let mut folder_id = child_by_title.get(&title).cloned();
            if folder_id.as_ref().map(|id| kept.contains(id)).unwrap_or(false) {
                folder_id = None;
            }
            let folder_id = match folder_id {
                Some(id) => id,
                None => {
                    let id = format!("local-{}", uuid_v4());
                    st.conn
                        .execute(
                            "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)",
                            params![&account_id, &id, &title, run],
                        )
                        .map_err(sql_err)?;
                    st.conn
                        .execute(
                            "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localMedia) VALUES(?,?,NULL,1,1,1,1)",
                            params![&account_id, &id],
                        )
                        .map_err(sql_err)?;
                    id
                }
            };
            kept.insert(folder_id.clone());
            targets.push((
                folder_id,
                child.get("path").and_then(Value::as_str).unwrap_or("").to_string(),
                child.get("works").and_then(Value::as_array).cloned().unwrap_or_default(),
            ));
        }
        let removed_child_ids: Vec<String> = before
            .iter()
            .filter_map(|c| c["id"].as_str().map(String::from))
            .filter(|id| !kept.contains(id))
            .collect();
        let mut removed_child_work_ids: Vec<String> = Vec::new();
        if !removed_child_ids.is_empty() {
            let placeholders = vec!["?"; removed_child_ids.len()].join(",");
            let sql = format!(
                "SELECT DISTINCT workId FROM saved_members WHERE accountId=? AND folderId IN ({placeholders})"
            );
            let mut params_all: Vec<rusqlite::types::Value> =
                vec![rusqlite::types::Value::Text(account_id.clone())];
            params_all.extend(removed_child_ids.iter().map(|id| rusqlite::types::Value::Text(id.clone())));
            let rows = query_rows(&st.conn, &sql, rusqlite::params_from_iter(params_all.iter()))?;
            removed_child_work_ids = rows.iter().filter_map(|r| r["workId"].as_str().map(String::from)).collect();
            let _ = placeholders;
        }
        st.conn
            .execute(
                "DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=?",
                params![&account_id, &drawer_id],
            )
            .map_err(sql_err)?;
        for (position, (folder_id, _, _)) in targets.iter().enumerate() {
            st.conn
                .execute(
                    "INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)",
                    params![&account_id, &drawer_id, folder_id, position as i64],
                )
                .map_err(sql_err)?;
        }
        for folder_id in &removed_child_ids {
            st.conn
                .execute(
                    "DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?",
                    params![&account_id, folder_id],
                )
                .map_err(sql_err)?;
            for table in ["favorite_write_ops", "favorite_folder_overrides", "favorite_member_overrides"] {
                st.conn
                    .execute(
                        &format!("DELETE FROM {table} WHERE accountId=? AND folderId=?"),
                        params![&account_id, folder_id],
                    )
                    .map_err(sql_err)?;
            }
            st.conn
                .execute(
                    "DELETE FROM favorite_drawer_members WHERE accountId=? AND folderId=?",
                    params![&account_id, folder_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?",
                    params![&account_id, folder_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "DELETE FROM saved_folders WHERE accountId=? AND id=?",
                    params![&account_id, folder_id],
                )
                .map_err(sql_err)?;
        }
        let mut keep_folder_ids: Vec<String> = vec![drawer_id.clone()];
        keep_folder_ids.extend(targets.iter().map(|(id, _, _)| id.clone()));
        let placeholders = vec!["?"; keep_folder_ids.len()].join(",");
        let existing_sql = format!(
            "SELECT s.folderId AS folderId, lw.workId AS workId, lw.mediaKind AS mediaKind,
            lw.videoPath AS videoPath, lw.videoPaths AS videoPaths, lw.imagePaths AS imagePaths,
            lw.textPath AS textPath
            FROM saved_members s JOIN local_works lw ON lw.workId=s.workId
            WHERE s.accountId=? AND s.folderId IN ({placeholders})"
        );
        let mut params_all: Vec<rusqlite::types::Value> =
            vec![rusqlite::types::Value::Text(account_id.clone())];
        params_all.extend(keep_folder_ids.iter().map(|id| rusqlite::types::Value::Text(id.clone())));
        let existing_rows = query_rows(&st.conn, &existing_sql, rusqlite::params_from_iter(params_all.iter()))?;
        #[derive(Clone)]
        struct Existing {
            work_id: String,
            kind: String,
            files: Vec<String>,
        }
        let mut existing_by_folder: std::collections::HashMap<String, Vec<Existing>> = std::collections::HashMap::new();
        for row in &existing_rows {
            let kind = row["mediaKind"].as_str().unwrap_or("video").to_string();
            let files = stored_work_files(
                &kind,
                row.get("videoPath"),
                row.get("videoPaths"),
                row.get("imagePaths"),
                row.get("textPath"),
            );
            existing_by_folder
                .entry(row["folderId"].as_str().unwrap_or("").to_string())
                .or_default()
                .push(Existing { work_id: row["workId"].as_str().unwrap_or("").to_string(), kind, files });
        }
        let mut covers: Vec<Value> = Vec::new();
        let mut removed: Vec<(String, String)> = removed_child_work_ids
            .iter()
            .map(|id| (id.clone(), String::new()))
            .collect();
        let mut added = 0i64;
        let mut updated = 0i64;

        let mut sync_folder = |st: &mut Storage,
                               folder_id: &str,
                               folder_path: &str,
                               scanned_works: &[Value],
                               covers: &mut Vec<Value>,
                               removed: &mut Vec<(String, String)>,
                               added: &mut i64,
                               updated: &mut i64|
         -> Result<(), AppError> {
            let existing = existing_by_folder.get(folder_id).cloned().unwrap_or_default();
            let mut matched: std::collections::HashSet<String> = std::collections::HashSet::new();
            for scanned in scanned_works {
                let scan_files = scanned_work_files(scanned);
                let scan_set: std::collections::HashSet<&String> = scan_files.iter().collect();
                let kind = scanned.get("kind").and_then(Value::as_str).unwrap_or("video");
                let mut best: Option<(String, usize, Option<String>)> = None;
                for candidate in &existing {
                    if matched.contains(&candidate.work_id) || candidate.kind != kind {
                        continue;
                    }
                    let overlap = candidate.files.iter().filter(|f| scan_set.contains(f)).count();
                    if overlap == 0 {
                        continue;
                    }
                    if best.as_ref().map(|b| overlap > b.1).unwrap_or(true) {
                        best = Some((candidate.work_id.clone(), overlap, candidate.files.first().cloned()));
                    }
                }
                let video_paths: Vec<String> = if kind == "video" { scan_files.clone() } else { Vec::new() };
                let image_paths: Vec<String> = if kind == "gallery" { scan_files.clone() } else { Vec::new() };
                let text_path: Option<String> = if kind == "text" {
                    scanned.get("textPath").and_then(Value::as_str).map(String::from)
                } else {
                    None
                };
                let first_video: Option<String> = scanned
                    .get("videoPath")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .or_else(|| video_paths.first().cloned());
                if let Some((work_id, _, previous_first)) = best {
                    matched.insert(work_id.clone());
                    let work = work_from_scan(st, &work_id, scanned);
                    write_work(st, &account_id, &work, "local-import")?;
                    st.conn
                        .execute(
                            "UPDATE local_works SET mediaKind=?,videoPath=?,videoPaths=?,imagePaths=?,textPath=?,folderPath=?,scannedAt=? WHERE workId=?",
                            params![
                                kind,
                                first_video,
                                serde_json::to_string(&video_paths).unwrap_or_else(|_| "[]".into()),
                                serde_json::to_string(&image_paths).unwrap_or_else(|_| "[]".into()),
                                text_path,
                                folder_path,
                                now_ms(),
                                &work_id,
                            ],
                        )
                        .map_err(sql_err)?;
                    let next_first = scan_files.first().cloned();
                    if let Some(next_first) = next_first {
                        if Some(&next_first) != previous_first.as_ref() && kind == "video" {
                            covers.push(json!({ "workId": work_id, "sourcePath": next_first }));
                        }
                    }
                    *updated += 1;
                    continue;
                }
                let work_id = format!("local-{}", uuid_v4());
                let work = work_from_scan(st, &work_id, scanned);
                write_work(st, &account_id, &work, "local-import")?;
                st.conn
                    .execute(
                        "INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)",
                        params![&account_id, folder_id, &work_id, run],
                    )
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "INSERT OR IGNORE INTO local_works(workId,mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath,folderPath,scannedAt)
                        VALUES(?,?,?,?,?,?,NULL,?,?)",
                        params![
                            &work_id,
                            kind,
                            first_video,
                            serde_json::to_string(&video_paths).unwrap_or_else(|_| "[]".into()),
                            serde_json::to_string(&image_paths).unwrap_or_else(|_| "[]".into()),
                            text_path,
                            folder_path,
                            now_ms(),
                        ],
                    )
                    .map_err(sql_err)?;
                if let Some(first) = scan_files.first() {
                    if kind == "video" {
                        covers.push(json!({ "workId": work_id, "sourcePath": first }));
                    }
                }
                *added += 1;
            }
            for candidate in &existing {
                if !matched.contains(&candidate.work_id) {
                    removed.push((candidate.work_id.clone(), folder_id.to_string()));
                }
            }
            Ok(())
        };

        let root_works = input.get("works").and_then(Value::as_array).cloned().unwrap_or_default();
        sync_folder(st, &drawer_id, &root_path, &root_works, &mut covers, &mut removed, &mut added, &mut updated)?;
        for (folder_id, folder_path, works) in &targets {
            sync_folder(st, folder_id, folder_path, works, &mut covers, &mut removed, &mut added, &mut updated)?;
        }
        for (work_id, folder_id) in &removed {
            if !folder_id.is_empty() {
                st.conn
                    .execute(
                        "DELETE FROM saved_members WHERE accountId=? AND folderId=? AND workId=?",
                        params![&account_id, folder_id, work_id],
                    )
                    .map_err(sql_err)?;
            }
        }
        let mut unique_removed: Vec<String> = Vec::new();
        for (work_id, _) in &removed {
            if !unique_removed.contains(work_id) {
                unique_removed.push(work_id.clone());
            }
        }
        let mut removed_count = 0i64;
        for work_id in &unique_removed {
            let still = query_opt(
                &st.conn,
                "SELECT 1 FROM saved_members WHERE accountId=? AND workId=? LIMIT 1",
                params![&account_id, work_id],
            )?;
            if still.is_some() {
                continue;
            }
            st.conn
                .execute("DELETE FROM saved_items WHERE accountId=? AND workId=?", params![&account_id, work_id])
                .map_err(sql_err)?;
            if work_id.starts_with("local-") {
                st.conn
                    .execute(
                        "DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)",
                        [work_id],
                    )
                    .map_err(sql_err)?;
            }
            removed_count += 1;
        }
        Ok(json!({
            "added": added,
            "updated": updated,
            "removed": removed_count,
            "covers": Value::Array(covers),
        }))
    })
}

pub fn local_work_cover(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let work_id = s(input, "workId")?;
    let cover_path = input.get("coverPath").and_then(Value::as_str);
    st.conn
        .execute(
            "UPDATE local_works SET coverPath=? WHERE workId=?",
            params![cover_path, work_id],
        )
        .map_err(sql_err)?;
    Ok(Value::Null)
}

pub fn local_folder_import(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    st.tx(|st| {
        let mut created: Vec<String> = Vec::new();
        let run = "local";
        let add_work = |st: &Storage, folder_id: &str, entry: &Value| -> Result<(), AppError> {
            let work = entry.get("work").ok_or_else(AppError::invalid_input)?;
            let work_id = s(work, "id")?;
            write_work(st, &account_id, work, "local-import")?;
            write_local_work(st, entry)?;
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO saved_members(accountId,folderId,workId,seenRun) VALUES(?,?,?,?)",
                    params![&account_id, folder_id, work_id, run],
                )
                .map_err(sql_err)?;
            Ok(())
        };
        let input_folders = input.get("folders").and_then(Value::as_array).cloned().unwrap_or_default();
        for folder in &input_folders {
            let raw_title = folder.get("title").and_then(Value::as_str).unwrap_or("");
            let title = unique_drawer_title(st, &account_id, raw_title)?;
            let drawer = create_drawer(
                st,
                &json!({ "accountId": account_id, "remoteId": remote_id, "title": title, "folderId": null }),
            )?;
            let drawer_id = drawer["id"].as_str().unwrap_or("").to_string();
            st.conn
                .execute(
                    "UPDATE favorite_drawers SET localMedia=1 WHERE accountId=? AND folderId=?",
                    params![&account_id, &drawer_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "UPDATE favorite_folder_links SET localMedia=1 WHERE accountId=? AND localId=?",
                    params![&account_id, &drawer_id],
                )
                .map_err(sql_err)?;
            for work in folder.get("works").and_then(Value::as_array).cloned().unwrap_or_default() {
                add_work(st, &drawer_id, &work)?;
            }
            let mut position = 0i64;
            for child in folder.get("children").and_then(Value::as_array).cloned().unwrap_or_default() {
                let child_id = format!("local-{}", uuid_v4());
                let child_title = child.get("title").and_then(Value::as_str).unwrap_or("");
                let trimmed: String = child_title.trim().chars().take(30).collect();
                let title_value = if trimmed.is_empty() { "未命名文件夹".to_string() } else { trimmed };
                st.conn
                    .execute(
                        "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,0,?)",
                        params![&account_id, &child_id, &title_value, run],
                    )
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localMedia) VALUES(?,?,NULL,1,1,1,1)",
                        params![&account_id, &child_id],
                    )
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "INSERT INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)",
                        params![&account_id, &drawer_id, &child_id, position],
                    )
                    .map_err(sql_err)?;
                position += 1;
                for work in child.get("works").and_then(Value::as_array).cloned().unwrap_or_default() {
                    add_work(st, &child_id, &work)?;
                }
            }
            created.push(drawer_id);
        }
        let all = drawers(st, &account_id)?;
        let filtered: Vec<Value> = all
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|d| d["id"].as_str().map(|id| created.iter().any(|c| c == id)).unwrap_or(false))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        Ok(json!({ "drawers": Value::Array(filtered) }))
    })
}

pub fn remove_local_media_works(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    st.tx(|st| {
        let folder = find_folder(st, &account_id, &folder_id, true)?;
        if folder.as_ref().map(|f| bool_of(f, "localMedia")).unwrap_or(false) == false {
            return Err(AppError::new("FOLDER_CHANGED", "本地视频夹已变化，请重新读取。"));
        }
        let work_ids: Vec<String> = input
            .get("workIds")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        let mut removed = 0i64;
        for work_id in work_ids {
            if !seen.insert(work_id.clone()) {
                continue;
            }
            let changed = st
                .conn
                .execute(
                    "DELETE FROM saved_members WHERE accountId=? AND folderId=? AND workId=?",
                    params![&account_id, &folder_id, &work_id],
                )
                .map_err(sql_err)?;
            if changed == 0 {
                continue;
            }
            removed += 1;
            let still = query_opt(
                &st.conn,
                "SELECT 1 FROM saved_members WHERE accountId=? AND workId=? LIMIT 1",
                params![&account_id, &work_id],
            )?;
            if still.is_some() {
                continue;
            }
            st.conn
                .execute("DELETE FROM saved_items WHERE accountId=? AND workId=?", params![&account_id, &work_id])
                .map_err(sql_err)?;
            if work_id.starts_with("local-") {
                st.conn
                    .execute(
                        "DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)",
                        [&work_id],
                    )
                    .map_err(sql_err)?;
            }
        }
        Ok(json!({ "folderId": folder_id, "removed": removed }))
    })
}

fn delete_local_media_folders(
    st: &Storage,
    account_id: &str,
    folder_ids: &[String],
) -> Result<(), AppError> {
    let mut work_ids: Vec<String> = Vec::new();
    for folder_id in folder_ids {
        for row in query_rows(
            &st.conn,
            "SELECT workId FROM saved_members WHERE accountId=? AND folderId=?",
            params![account_id, folder_id],
        )? {
            if let Some(id) = row["workId"].as_str() {
                if !work_ids.iter().any(|w| w == id) {
                    work_ids.push(id.to_string());
                }
            }
        }
    }
    for folder_id in folder_ids {
        st.conn
            .execute(
                "DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?",
                params![account_id, folder_id],
            )
            .map_err(sql_err)?;
        for table in [
            "favorite_write_ops",
            "favorite_folder_overrides",
            "favorite_member_overrides",
        ] {
            st.conn
                .execute(
                    &format!("DELETE FROM {table} WHERE accountId=? AND folderId=?"),
                    params![account_id, folder_id],
                )
                .map_err(sql_err)?;
        }
        st.conn
            .execute(
                "DELETE FROM favorite_drawer_members WHERE accountId=? AND folderId=?",
                params![account_id, folder_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?",
                params![account_id, folder_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "DELETE FROM saved_folders WHERE accountId=? AND id=?",
                params![account_id, folder_id],
            )
            .map_err(sql_err)?;
    }
    for work_id in &work_ids {
        let still = query_opt(
            &st.conn,
            "SELECT 1 FROM saved_members WHERE accountId=? AND workId=? LIMIT 1",
            params![account_id, work_id],
        )?;
        if still.is_some() {
            continue;
        }
        st.conn
            .execute(
                "DELETE FROM saved_items WHERE accountId=? AND workId=?",
                params![account_id, work_id],
            )
            .map_err(sql_err)?;
        if work_id.starts_with("local-") {
            st.conn
                .execute(
                    "DELETE FROM works WHERE id=? AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)",
                    [work_id],
                )
                .map_err(sql_err)?;
        }
    }
    Ok(())
}

fn delete_local_media_drawer(
    st: &Storage,
    account_id: &str,
    drawer_id: &str,
) -> Result<(), AppError> {
    let children: Vec<String> = query_rows(
        &st.conn,
        "SELECT m.folderId FROM favorite_drawer_members m
        JOIN favorite_folder_links l ON l.accountId=m.accountId AND l.localId=m.folderId
        WHERE m.accountId=? AND m.drawerId=? AND coalesce(l.localMedia,0)=1",
        params![account_id, drawer_id],
    )?
    .into_iter()
    .filter_map(|r| r["folderId"].as_str().map(String::from))
    .collect();
    let mut ids = vec![drawer_id.to_string()];
    ids.extend(children);
    delete_local_media_folders(st, account_id, &ids)
}

/// Container drawers own the local-only folder created for them (new local
/// drawers and collection-link imports). Deleting such a drawer removes that
/// folder with the works it imported: works no other folder still holds lose
/// their favorite mark and are dropped once nothing else references them.
/// Child folders only lose their grouping and keep their own works.
fn delete_drawer_container(st: &Storage, account_id: &str, drawer_id: &str) -> Result<(), AppError> {
    let work_ids: Vec<String> = query_rows(
        &st.conn,
        "SELECT workId FROM saved_members WHERE accountId=? AND folderId=?",
        params![account_id, drawer_id],
    )?
    .into_iter()
    .filter_map(|row| row["workId"].as_str().map(String::from))
    .collect();
    st.conn
        .execute(
            "DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?",
            params![account_id, drawer_id],
        )
        .map_err(sql_err)?;
    for sql in [
        "DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=?",
        "DELETE FROM favorite_drawer_sources WHERE accountId=? AND drawerId=?",
        "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?",
        "DELETE FROM favorite_folder_overrides WHERE accountId=? AND folderId=?",
        "DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?",
        "DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?",
        "DELETE FROM saved_members WHERE accountId=? AND folderId=?",
        "DELETE FROM saved_folders WHERE accountId=? AND id=?",
    ] {
        st.conn
            .execute(sql, params![account_id, drawer_id])
            .map_err(sql_err)?;
    }
    purge_works(st, &work_ids)?;
    Ok(())
}

/// Drops the given works from every table that references them: likes, favorite
/// folders, saved markers, playback queues, cover refresh bookkeeping and local
/// indexes. Deleting a drawer deletes its works outright, even when they also
/// live in the likes list or another folder.
fn purge_works(st: &Storage, work_ids: &[String]) -> Result<(), AppError> {
    if work_ids.is_empty() {
        return Ok(());
    }
    let doomed: std::collections::HashSet<&str> =
        work_ids.iter().map(String::as_str).collect();
    // Read the affected queues first so positions and currentIndex can be
    // rebuilt after the rows disappear.
    let mut queue_ids: Vec<String> = Vec::new();
    for work_id in work_ids {
        for row in query_rows(
            &st.conn,
            "SELECT DISTINCT queueId FROM playback_items WHERE workId=?",
            [work_id],
        )? {
            if let Some(id) = row["queueId"].as_str() {
                if !queue_ids.iter().any(|q| q == id) {
                    queue_ids.push(id.to_string());
                }
            }
        }
    }
    let mut queues: Vec<(String, Vec<(i64, String)>, usize)> = Vec::new();
    for queue_id in queue_ids {
        let items: Vec<(i64, String)> = query_rows(
            &st.conn,
            "SELECT rowid AS rid, workId FROM playback_items WHERE queueId=? ORDER BY position",
            [&queue_id],
        )?
        .iter()
        .map(|row| {
            (
                row["rid"].as_i64().unwrap_or(0),
                row["workId"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect();
        let current_index = query_opt(
            &st.conn,
            "SELECT currentIndex FROM playback_queues WHERE id=?",
            [&queue_id],
        )?
        .and_then(|row| row["currentIndex"].as_i64())
        .unwrap_or(0)
        .max(0) as usize;
        queues.push((queue_id, items, current_index));
    }
    for work_id in work_ids {
        for sql in [
            "DELETE FROM playback_items WHERE workId=?",
            "DELETE FROM favorite_member_overrides WHERE workId=?",
            "DELETE FROM saved_members WHERE workId=?",
            "DELETE FROM saved_items WHERE workId=?",
            "DELETE FROM liked_order WHERE workId=?",
            "DELETE FROM account_items WHERE workId=?",
            "DELETE FROM cover_refresh_completed WHERE workId=?",
            "DELETE FROM local_works WHERE workId=?",
            "DELETE FROM works WHERE id=?",
        ] {
            st.conn.execute(sql, [work_id]).map_err(sql_err)?;
        }
    }
    for (queue_id, items, current_index) in queues {
        let current_work = items.get(current_index).map(|(_, work)| work.clone());
        let kept: Vec<(i64, String)> = items
            .into_iter()
            .filter(|(_, work)| !doomed.contains(work.as_str()))
            .collect();
        for (index, (rid, _)) in kept.iter().enumerate() {
            st.conn
                .execute(
                    "UPDATE playback_items SET position=? WHERE rowid=?",
                    params![-(index as i64) - 1, rid],
                )
                .map_err(sql_err)?;
        }
        for (index, (rid, _)) in kept.iter().enumerate() {
            st.conn
                .execute(
                    "UPDATE playback_items SET position=? WHERE rowid=?",
                    params![index as i64, rid],
                )
                .map_err(sql_err)?;
        }
        let next_index = match current_work {
            Some(work) => kept
                .iter()
                .position(|(_, kept_work)| *kept_work == work)
                .unwrap_or_else(|| current_index.min(kept.len().saturating_sub(1))),
            None => 0,
        };
        st.conn
            .execute(
                "UPDATE playback_queues SET currentIndex=?, total=?, updatedAt=? WHERE id=?",
                params![next_index as i64, kept.len() as i64, now_ms(), &queue_id],
            )
            .map_err(sql_err)?;
    }
    Ok(())
}

pub fn drawer_delete(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let drawer_id = s(input, "drawerId")?.to_string();
    st.tx(|st| {
        let Some(drawer) = find_drawer(st, &account_id, &drawer_id)? else {
            return Err(AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"));
        };
        if bool_of(&drawer, "localMedia") {
            delete_local_media_drawer(st, &account_id, &drawer_id)?;
            return Ok(json!({ "drawerId": drawer_id, "title": drawer["title"] }));
        }
        let container = query_opt(
            &st.conn,
            "SELECT container FROM favorite_drawers WHERE accountId=? AND folderId=?",
            params![&account_id, &drawer_id],
        )?
        .map(|row| row["container"].as_i64().unwrap_or(0))
        .unwrap_or(0);
        let owned_folder = find_folder(st, &account_id, &drawer_id, true)?
            .map(|folder| bool_of(&folder, "managedLocally") && bool_of(&folder, "localOnly"))
            .unwrap_or(false);
        if container == 1 && owned_folder {
            delete_drawer_container(st, &account_id, &drawer_id)?;
            return Ok(json!({ "drawerId": drawer_id, "title": drawer["title"] }));
        }
        st.conn
            .execute(
                "DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?",
                params![&account_id, &drawer_id],
            )
            .map_err(sql_err)?;
        if let Some(folder) = find_folder(st, &account_id, &drawer_id, true)? {
            if bool_of(&folder, "managedLocally")
                && bool_of(&folder, "localOnly")
                && folder["localCount"].as_i64().unwrap_or(0) == 0
                && folder["pendingWrites"].as_i64().unwrap_or(0) == 0
            {
                for table in [
                    "favorite_write_ops",
                    "favorite_folder_overrides",
                    "favorite_member_overrides",
                ] {
                    st.conn
                        .execute(
                            &format!("DELETE FROM {table} WHERE accountId=? AND folderId=?"),
                            params![&account_id, &drawer_id],
                        )
                        .map_err(sql_err)?;
                }
                st.conn
                    .execute(
                        "DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?",
                        params![&account_id, &drawer_id],
                    )
                    .map_err(sql_err)?;
                st.conn
                    .execute(
                        "DELETE FROM saved_folders WHERE accountId=? AND id=?",
                        params![&account_id, &drawer_id],
                    )
                    .map_err(sql_err)?;
            }
        }
        Ok(json!({ "drawerId": drawer_id, "title": drawer["title"] }))
    })
}

pub fn drawer_rename(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let drawer_id = s(input, "drawerId")?.to_string();
    let title = s(input, "title")?.trim().to_string();
    st.tx(|st| {
        if find_drawer(st, &account_id, &drawer_id)?.is_none() {
            return Err(AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"));
        }
        if title.is_empty() {
            return Err(AppError::new("INVALID_TITLE", "抽屉名称不能为空。"));
        }
        if folders(st, &account_id, true)?
            .as_array()
            .map(|arr| {
                arr.iter().any(|f| {
                    f["id"].as_str() != Some(drawer_id.as_str())
                        && f["title"].as_str() == Some(&title)
                })
            })
            .unwrap_or(false)
        {
            return Err(AppError::new(
                "FOLDER_EXISTS",
                "已有同名收藏夹或抽屉，请选择其他名称。",
            ));
        }
        st.conn
            .execute(
                "UPDATE saved_folders SET title=? WHERE accountId=? AND id=?",
                params![&title, &account_id, &drawer_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE favorite_folder_links SET localTitle=? WHERE accountId=? AND localId=?",
                params![&title, &account_id, &drawer_id],
            )
            .map_err(sql_err)?;
        Ok(find_drawer(st, &account_id, &drawer_id)?.unwrap_or(Value::Null))
    })
}

pub fn drawer_add_folders(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let drawer_id = s(input, "drawerId")?.to_string();
    st.tx(|st| {
        let Some(drawer) = find_drawer(st, &account_id, &drawer_id)? else {
            return Err(AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"));
        };
        let folder_list = folders(st, &account_id, true)?;
        let mut existing: std::collections::HashSet<String> = drawer["children"]
            .as_array()
            .map(|arr| arr.iter().filter_map(|c| c["id"].as_str().map(String::from)).collect())
            .unwrap_or_default();
        let mut position = query_int(
            &st.conn,
            "SELECT coalesce(max(position),-1)+1 AS p FROM favorite_drawer_members WHERE accountId=? AND drawerId=?",
            params![&account_id, &drawer_id],
        )?;
        let ids: Vec<String> = input
            .get("folderIds")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        for folder_id in ids {
            if folder_id == drawer_id {
                return Err(AppError::new("DRAWER_SELF", "不能把抽屉自身添加为子收藏夹。"));
            }
            let folder = folder_list
                .as_array()
                .and_then(|arr| arr.iter().find(|f| f["id"].as_str() == Some(folder_id.as_str())).cloned());
            let Some(folder) = folder else {
                return Err(AppError::new("FOLDER_CHANGED", "收藏夹已变化，请重新读取。"));
            };
            if existing.contains(&folder_id) {
                continue;
            }
            if is_drawer(st, &account_id, &folder_id)? {
                return Err(AppError::new("DRAWER_NESTED", "不能把另一个抽屉作为子收藏夹。"));
            }
            if let Some(owner) = drawer_owner(st, &account_id, &folder_id)? {
                if owner != drawer_id {
                    return Err(AppError::new(
                        "DRAWER_FOLDER_USED",
                        format!("收藏夹“{}”已在其他抽屉中，请先从原抽屉移除。", folder["title"].as_str().unwrap_or("")),
                    ));
                }
            }
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)",
                    params![&account_id, &drawer_id, &folder_id, position],
                )
                .map_err(sql_err)?;
            position += 1;
            existing.insert(folder_id);
        }
        Ok(find_drawer(st, &account_id, &drawer_id)?.unwrap_or(Value::Null))
    })
}

pub fn drawer_remove_folders(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let drawer_id = s(input, "drawerId")?.to_string();
    st.tx(|st| {
        if !is_drawer(st, &account_id, &drawer_id)? {
            return Err(AppError::new("DRAWER_CHANGED", "抽屉已变化，请重新读取。"));
        }
        let ids: Vec<String> = input
            .get("folderIds")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        for folder_id in ids {
            let media = query_opt(
                &st.conn,
                "SELECT localMedia FROM favorite_folder_links WHERE accountId=? AND localId=?",
                params![&account_id, &folder_id],
            )?;
            if media.and_then(|m| m["localMedia"].as_i64()).unwrap_or(0) != 0 {
                delete_local_media_folders(st, &account_id, &[folder_id])?;
            } else {
                st.conn
                    .execute(
                        "DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=? AND folderId=?",
                        params![&account_id, &drawer_id, &folder_id],
                    )
                    .map_err(sql_err)?;
            }
        }
        Ok(find_drawer(st, &account_id, &drawer_id)?.unwrap_or(Value::Null))
    })
}

// ---------------------------------------------------------------------------
// Write queue, staging and confirmation
// ---------------------------------------------------------------------------

pub fn queue_write(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    let kind = s(input, "kind")?.to_string();
    st.tx(|st| {
        if !remote_id.is_empty() {
            verify_identity(st, &account_id, &remote_id)?;
        }
        let folder_id = input
            .get("folderId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let work_id = input
            .get("workId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if kind != "favorite-add" && folder_id.is_empty() {
            return Err(AppError::new("INVALID_INPUT", "收藏夹写回缺少收藏夹标识。"));
        }
        if ["favorite-add", "folder-add", "folder-remove"].contains(&kind.as_str())
            && work_id.is_empty()
        {
            return Err(AppError::new("INVALID_INPUT", "作品写回缺少作品标识。"));
        }
        if kind == "folder-add" {
            let link = query_opt(
                &st.conn,
                "SELECT localOnly FROM favorite_folder_links WHERE accountId=? AND localId=?",
                params![&account_id, &folder_id],
            )?;
            if link.and_then(|l| l["localOnly"].as_i64()).unwrap_or(0) != 0 {
                let title: Option<String> = st
                    .conn
                    .query_row(
                        "SELECT title FROM saved_folders WHERE accountId=? AND id=?",
                        params![&account_id, &folder_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(sql_err)?;
                queue_op(
                    st,
                    &account_id,
                    "folder-create",
                    &folder_id,
                    "",
                    title.as_deref().unwrap_or(""),
                    false,
                )?;
            }
        }
        queue_op(st, &account_id, &kind, &folder_id, &work_id, "", false)?;
        Ok(Value::Null)
    })
}

pub fn write_ops(st: &Storage, account_id: &str) -> Result<Value, AppError> {
    Ok(Value::Array(query_rows(
        &st.conn,
        "SELECT id,kind,nullif(folderId,'') AS folderId,nullif(workId,'') AS workId,
        CASE WHEN kind='folder-create' THEN title ELSE NULL END AS title,
        CASE WHEN kind='folder-create' THEN isPrivate ELSE NULL END AS private
        FROM favorite_write_ops WHERE accountId=? ORDER BY id",
        [account_id],
    )?))
}

pub fn write_pending(st: &Storage, account_id: &str) -> Result<i64, AppError> {
    let containers: std::collections::HashSet<String> = query_rows(
        &st.conn,
        "SELECT folderId FROM favorite_drawers WHERE accountId=? AND container=1",
        [account_id],
    )?
    .into_iter()
    .filter_map(|r| r["folderId"].as_str().map(String::from))
    .collect();
    let ops = write_ops(st, account_id)?;
    let ops_arr = ops.as_array().cloned().unwrap_or_default();
    let operations: Vec<&Value> = ops_arr
        .iter()
        .filter(|op| {
            let folder = op["folderId"].as_str();
            folder.is_none() || !containers.contains(folder.unwrap())
        })
        .collect();
    let key = |kind: &str, folder: &str, work: &str| format!("{kind}\u{0}{folder}\u{0}{work}");
    let mut queued: std::collections::HashSet<String> = operations
        .iter()
        .map(|op| {
            key(
                op["kind"].as_str().unwrap_or(""),
                op["folderId"].as_str().unwrap_or(""),
                op["workId"].as_str().unwrap_or(""),
            )
        })
        .collect();
    let mut pending = operations.len() as i64;
    if let Some(folders_list) = folders(st, account_id, false)?.as_array() {
        for folder in folders_list.iter().filter(|f| bool_of(f, "localOnly")) {
            let folder_id = folder["id"].as_str().unwrap_or("");
            let create_key = key("folder-create", folder_id, "");
            if queued.insert(create_key) {
                pending += 1;
            }
            for member in query_rows(
                &st.conn,
                "SELECT workId FROM saved_members WHERE accountId=? AND folderId=?",
                params![account_id, folder_id],
            )? {
                let add_key = key(
                    "folder-add",
                    folder_id,
                    member["workId"].as_str().unwrap_or(""),
                );
                if queued.insert(add_key) {
                    pending += 1;
                }
            }
        }
    }
    for row in query_rows(
        &st.conn,
        "SELECT workId FROM favorite_default_overrides WHERE accountId=? AND synced=0",
        [account_id],
    )? {
        let k = key("favorite-add", "", row["workId"].as_str().unwrap_or(""));
        if queued.insert(k) {
            pending += 1;
        }
    }
    for row in query_rows(
        &st.conn,
        "SELECT o.folderId,o.workId FROM favorite_member_overrides o
        WHERE o.accountId=? AND o.desired=1 AND o.synced=0
          AND NOT EXISTS (SELECT 1 FROM favorite_drawers d
            WHERE d.accountId=o.accountId AND d.folderId=o.folderId AND d.container=1)",
        [account_id],
    )? {
        let k = key(
            "folder-add",
            row["folderId"].as_str().unwrap_or(""),
            row["workId"].as_str().unwrap_or(""),
        );
        if queued.insert(k) {
            pending += 1;
        }
    }
    Ok(pending)
}

fn zh_key(text: &str) -> String {
    // TS sorts with localeCompare('zh'); pinyin ordering is approximated by the locale key.
    crate::query::title_sort_key(text)
}

pub fn writeback_pending(st: &Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?;
    let mut items: Vec<Value> = Vec::new();
    let mut keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut add =
        |item: Value, keys: &mut std::collections::HashSet<String>, items: &mut Vec<Value>| {
            let k = format!(
                "{}\u{0}{}\u{0}{}",
                item["kind"].as_str().unwrap_or(""),
                item["folderId"].as_str().unwrap_or(""),
                item["workId"].as_str().unwrap_or(""),
            );
            if keys.insert(k) {
                items.push(item);
            }
        };
    let queued = query_rows(
        &st.conn,
        "SELECT w.kind,nullif(w.folderId,'') AS folderId,nullif(w.workId,'') AS workId,
        nullif(w.title,'') AS createTitle,
        sf.title AS folderTitle,k.title AS workTitle,k.author,k.coverUrl
        FROM favorite_write_ops w
        LEFT JOIN saved_folders sf ON sf.accountId=w.accountId AND sf.id=w.folderId
        LEFT JOIN works k ON k.id=w.workId
        WHERE w.accountId=? AND NOT EXISTS (SELECT 1 FROM favorite_drawers d
          WHERE d.accountId=w.accountId AND d.folderId=w.folderId AND d.container=1)
        ORDER BY w.id",
        [account_id],
    )?;
    for row in queued {
        let folder_title = if !row["createTitle"].is_null() {
            row["createTitle"].clone()
        } else {
            row["folderTitle"].clone()
        };
        add(
            json!({
                "kind": row["kind"],
                "folderId": row["folderId"],
                "folderTitle": folder_title,
                "workId": row["workId"],
                "workTitle": row["workTitle"],
                "author": row["author"],
                "coverUrl": row["coverUrl"],
                "queued": true,
            }),
            &mut keys,
            &mut items,
        );
    }
    if let Some(folders_list) = folders(st, account_id, false)?.as_array() {
        for folder in folders_list.iter().filter(|f| bool_of(f, "localOnly")) {
            let folder_id = folder["id"].as_str().unwrap_or("");
            add(
                json!({
                    "kind": "folder-create",
                    "folderId": folder_id,
                    "folderTitle": folder["title"],
                    "workId": Value::Null,
                    "workTitle": Value::Null,
                    "author": Value::Null,
                    "coverUrl": if folder["coverUrl"].is_null() { Value::Null } else { folder["coverUrl"].clone() },
                    "queued": false,
                }),
                &mut keys,
                &mut items,
            );
            let members = query_rows(
                &st.conn,
                "SELECT m.workId,k.title AS workTitle,k.author,k.coverUrl
                FROM saved_members m LEFT JOIN works k ON k.id=m.workId
                WHERE m.accountId=? AND m.folderId=? ORDER BY m.workId",
                params![account_id, folder_id],
            )?;
            for member in members {
                add(
                    json!({
                        "kind": "folder-add",
                        "folderId": folder_id,
                        "folderTitle": folder["title"],
                        "workId": member["workId"],
                        "workTitle": member["workTitle"],
                        "author": member["author"],
                        "coverUrl": member["coverUrl"],
                        "queued": false,
                    }),
                    &mut keys,
                    &mut items,
                );
            }
        }
    }
    let defaults = query_rows(
        &st.conn,
        "SELECT o.workId,k.title AS workTitle,k.author,k.coverUrl
        FROM favorite_default_overrides o LEFT JOIN works k ON k.id=o.workId
        WHERE o.accountId=? AND o.synced=0 ORDER BY o.workId",
        [account_id],
    )?;
    for row in defaults {
        add(
            json!({
                "kind": "favorite-add",
                "folderId": Value::Null,
                "folderTitle": Value::Null,
                "workId": row["workId"],
                "workTitle": row["workTitle"],
                "author": row["author"],
                "coverUrl": row["coverUrl"],
                "queued": false,
            }),
            &mut keys,
            &mut items,
        );
    }
    let memberships = query_rows(
        &st.conn,
        "SELECT o.folderId,o.workId,sf.title AS folderTitle,k.title AS workTitle,k.author,k.coverUrl
        FROM favorite_member_overrides o
        LEFT JOIN saved_folders sf ON sf.accountId=o.accountId AND sf.id=o.folderId
        LEFT JOIN works k ON k.id=o.workId
        WHERE o.accountId=? AND o.desired=1 AND o.synced=0
          AND NOT EXISTS (SELECT 1 FROM favorite_drawers d
            WHERE d.accountId=o.accountId AND d.folderId=o.folderId AND d.container=1)",
        [account_id],
    )?;
    for row in memberships {
        add(
            json!({
                "kind": "folder-add",
                "folderId": row["folderId"],
                "folderTitle": row["folderTitle"],
                "workId": row["workId"],
                "workTitle": row["workTitle"],
                "author": row["author"],
                "coverUrl": row["coverUrl"],
                "queued": false,
            }),
            &mut keys,
            &mut items,
        );
    }
    let order = |kind: &str| -> i64 {
        match kind {
            "folder-create" => 0,
            "favorite-add" => 1,
            "folder-add" => 2,
            "folder-remove" => 3,
            _ => 4,
        }
    };
    items.sort_by(|a, b| {
        let ka = a["kind"].as_str().unwrap_or("");
        let kb = b["kind"].as_str().unwrap_or("");
        order(ka)
            .cmp(&order(kb))
            .then_with(|| {
                zh_key(a["folderTitle"].as_str().unwrap_or(""))
                    .cmp(&zh_key(b["folderTitle"].as_str().unwrap_or("")))
            })
            .then_with(|| {
                let wa = a["workTitle"]
                    .as_str()
                    .or_else(|| a["workId"].as_str())
                    .unwrap_or("");
                let wb = b["workTitle"]
                    .as_str()
                    .or_else(|| b["workId"].as_str())
                    .unwrap_or("");
                zh_key(wa).cmp(&zh_key(wb))
            })
    });
    let total = items.len() as i64;
    items.truncate(200);
    Ok(json!({ "total": total, "items": Value::Array(items) }))
}

pub fn stage_local_folders(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    st.tx(|st| {
        verify_identity(st, &account_id, &remote_id)?;
        let visible = folders(st, &account_id, false)?;
        let known: std::collections::HashSet<String> = visible
            .as_array()
            .map(|arr| arr.iter().filter_map(|f| f["id"].as_str().map(String::from)).collect())
            .unwrap_or_default();
        let selected: std::collections::HashSet<String> = match input.get("folderIds").and_then(Value::as_array) {
            Some(arr) => arr
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .filter(|id| known.contains(id))
                .collect(),
            None => known.clone(),
        };
        for folder in visible.as_array().cloned().unwrap_or_default() {
            let fid = folder["id"].as_str().unwrap_or("");
            if !bool_of(&folder, "localOnly") || !selected.contains(fid) {
                continue;
            }
            queue_op(
                st,
                &account_id,
                "folder-create",
                fid,
                "",
                folder["title"].as_str().unwrap_or(""),
                bool_of(&folder, "private"),
            )?;
            for member in query_rows(
                &st.conn,
                "SELECT workId FROM saved_members WHERE accountId=? AND folderId=?",
                params![&account_id, fid],
            )? {
                queue_op(st, &account_id, "folder-add", fid, member["workId"].as_str().unwrap_or(""), "", false)?;
            }
        }
        let defaults = query_rows(
            &st.conn,
            "SELECT workId FROM favorite_default_overrides WHERE accountId=? AND synced=0",
            [&account_id],
        )?;
        let selected_member_work_ids: std::collections::HashSet<String> = query_rows(
            &st.conn,
            "SELECT DISTINCT folderId,workId FROM favorite_member_overrides WHERE accountId=? AND desired=1 AND synced=0",
            [&account_id],
        )?
        .into_iter()
        .filter(|item| selected.contains(item["folderId"].as_str().unwrap_or("")))
        .filter_map(|item| item["workId"].as_str().map(String::from))
        .collect();
        let include_default = bool_of(input, "includeDefault");
        for item in &defaults {
            let work_id = item["workId"].as_str().unwrap_or("");
            if include_default || selected_member_work_ids.contains(work_id) {
                queue_op(st, &account_id, "favorite-add", "", work_id, "", false)?;
            }
        }
        let members = query_rows(
            &st.conn,
            "SELECT folderId,workId FROM favorite_member_overrides WHERE accountId=? AND desired=1 AND synced=0",
            [&account_id],
        )?;
        for member in members {
            let fid = member["folderId"].as_str().unwrap_or("");
            if selected.contains(fid) {
                queue_op(
                    st,
                    &account_id,
                    "folder-add",
                    fid,
                    member["workId"].as_str().unwrap_or(""),
                    "",
                    false,
                )?;
            }
        }
        let ops = write_ops(st, &account_id)?;
        Ok(json!(ops.as_array().map(|a| a.len() as i64).unwrap_or(0)))
    })
}

pub fn write_complete(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let operation_id = input
        .get("operationId")
        .and_then(Value::as_i64)
        .ok_or_else(AppError::invalid_input)?;
    st.tx(|st| {
        let row = query_opt(
            &st.conn,
            "SELECT kind,folderId,workId FROM favorite_write_ops WHERE accountId=? AND id=?",
            params![&account_id, operation_id],
        )?;
        if let Some(op) = &row {
            match op["kind"].as_str() {
                Some("favorite-add") => {
                    st.conn
                        .execute(
                            "UPDATE favorite_default_overrides SET synced=1 WHERE accountId=? AND workId=?",
                            params![&account_id, op["workId"].as_str().unwrap_or("")],
                        )
                        .map_err(sql_err)?;
                }
                Some("folder-add") => {
                    st.conn
                        .execute(
                            "UPDATE favorite_member_overrides SET synced=1 WHERE accountId=? AND folderId=? AND workId=? AND desired=1",
                            params![&account_id, op["folderId"].as_str().unwrap_or(""), op["workId"].as_str().unwrap_or("")],
                        )
                        .map_err(sql_err)?;
                }
                _ => {}
            }
        }
        st.conn
            .execute(
                "DELETE FROM favorite_write_ops WHERE accountId=? AND id=?",
                params![&account_id, operation_id],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    })
}

pub fn set_remote_count(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let account_remote_id = s(input, "accountRemoteId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    let folder_remote_id = s(input, "folderRemoteId")?.to_string();
    let remote_count = input
        .get("remoteCount")
        .and_then(Value::as_f64)
        .ok_or_else(AppError::invalid_input)?;
    let read_count = input.get("remoteReadCount").and_then(Value::as_f64);
    st.tx(|st| {
        verify_identity(st, &account_id, &account_remote_id)?;
        let found = folders(st, &account_id, false)?
            .as_array()
            .and_then(|arr| {
                arr.iter()
                    .find(|f| f["id"].as_str() == Some(folder_id.as_str()) && f["remoteId"].as_str() == Some(folder_remote_id.as_str()))
                    .cloned()
            });
        if found.is_none() {
            return Err(AppError::new("FOLDER_CHANGED", "收藏夹已变化，请重新核对。"));
        }
        let count = remote_count.trunc().max(0.0) as i64;
        match read_count {
            None => {
                st.conn
                    .execute(
                        "UPDATE saved_folders SET remoteCount=? WHERE accountId=? AND id=?",
                        params![count, &account_id, &folder_id],
                    )
                    .map_err(sql_err)?;
            }
            Some(rc) => {
                st.conn
                    .execute(
                        "UPDATE saved_folders SET remoteCount=?,remoteReadCount=? WHERE accountId=? AND id=?",
                        params![count, rc.trunc().max(0.0) as i64, &account_id, &folder_id],
                    )
                    .map_err(sql_err)?;
            }
        }
        Ok(Value::Null)
    })
}

fn merge_drawer_references(
    st: &Storage,
    account_id: &str,
    previous_id: &str,
    folder_id: &str,
) -> Result<(), AppError> {
    let previous_drawer = query_opt(
        &st.conn,
        "SELECT position,createdAt,container FROM favorite_drawers WHERE accountId=? AND folderId=?",
        params![account_id, previous_id],
    )?;
    if let Some(prev) = previous_drawer {
        let children = query_rows(
            &st.conn,
            "SELECT folderId,position FROM favorite_drawer_members WHERE accountId=? AND drawerId=?",
            params![account_id, previous_id],
        )?;
        let target_drawer = query_opt(
            &st.conn,
            "SELECT 1 FROM favorite_drawers WHERE accountId=? AND folderId=?",
            params![account_id, folder_id],
        )?;
        let insert_child = |st: &Storage, child_folder: &str, pos: i64| -> Result<(), AppError> {
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)",
                    params![account_id, folder_id, child_folder, pos],
                )
                .map_err(sql_err)?;
            Ok(())
        };
        if target_drawer.is_some() {
            for child in &children {
                let cf = child["folderId"].as_str().unwrap_or("");
                if cf != folder_id {
                    insert_child(st, cf, child["position"].as_i64().unwrap_or(0))?;
                }
            }
            st.conn
                .execute(
                    "DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?",
                    params![account_id, previous_id],
                )
                .map_err(sql_err)?;
        } else {
            st.conn
                .execute(
                    "DELETE FROM favorite_drawers WHERE accountId=? AND folderId=?",
                    params![account_id, previous_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "INSERT INTO favorite_drawers(accountId,folderId,position,createdAt,container) VALUES(?,?,?,?,?)",
                    params![
                        account_id,
                        folder_id,
                        prev["position"].as_i64().unwrap_or(0),
                        prev["createdAt"].as_i64().unwrap_or(0),
                        prev["container"].as_i64().unwrap_or(0),
                    ],
                )
                .map_err(sql_err)?;
            for child in &children {
                let cf = child["folderId"].as_str().unwrap_or("");
                if cf != folder_id {
                    insert_child(st, cf, child["position"].as_i64().unwrap_or(0))?;
                }
            }
        }
    }
    let owner = query_opt(
        &st.conn,
        "SELECT drawerId FROM favorite_drawer_members WHERE accountId=? AND folderId=?",
        params![account_id, previous_id],
    )?;
    let Some(owner) = owner else { return Ok(()) };
    let owner_drawer = owner["drawerId"].as_str().unwrap_or("").to_string();
    st.conn
        .execute(
            "DELETE FROM favorite_drawer_members WHERE accountId=? AND drawerId=? AND folderId=?",
            params![account_id, &owner_drawer, previous_id],
        )
        .map_err(sql_err)?;
    let target_used = query_opt(
        &st.conn,
        "SELECT 1 FROM favorite_drawer_members WHERE accountId=? AND folderId=?",
        params![account_id, folder_id],
    )?;
    let target_is_drawer = query_opt(
        &st.conn,
        "SELECT 1 FROM favorite_drawers WHERE accountId=? AND folderId=?",
        params![account_id, folder_id],
    )?;
    if target_used.is_some() || target_is_drawer.is_some() {
        return Ok(());
    }
    let position = query_int(
        &st.conn,
        "SELECT coalesce(max(position),-1)+1 AS p FROM favorite_drawer_members WHERE accountId=? AND drawerId=?",
        params![account_id, &owner_drawer],
    )?;
    st.conn
        .execute(
            "INSERT OR IGNORE INTO favorite_drawer_members(accountId,drawerId,folderId,position) VALUES(?,?,?,?)",
            params![account_id, &owner_drawer, folder_id, position],
        )
        .map_err(sql_err)?;
    Ok(())
}

pub fn link_folder(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let folder_id = s(input, "folderId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    let title = input.get("title").and_then(Value::as_str).map(String::from);
    let remote_count = input.get("remoteCount").and_then(Value::as_i64);
    let is_private = bool_of(input, "private");
    st.tx(|st| {
        let collision = query_opt(
            &st.conn,
            "SELECT localId FROM favorite_folder_links WHERE accountId=? AND remoteId=? AND localId<>?",
            params![&account_id, &remote_id, &folder_id],
        )?;
        if let Some(collision) = collision {
            let previous_id = collision["localId"].as_str().unwrap_or("").to_string();
            st.conn
                .execute(
                    "INSERT INTO saved_members(accountId,folderId,workId,seenRun)
                    SELECT accountId,?,workId,seenRun FROM saved_members WHERE accountId=? AND folderId=?
                    ON CONFLICT(accountId,folderId,workId) DO NOTHING",
                    params![&folder_id, &account_id, &previous_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "INSERT OR IGNORE INTO favorite_member_overrides(accountId,folderId,workId,desired)
                    SELECT accountId,?,workId,desired FROM favorite_member_overrides WHERE accountId=? AND folderId=?",
                    params![&folder_id, &account_id, &previous_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "DELETE FROM favorite_member_overrides WHERE accountId=? AND folderId=?",
                    params![&account_id, &previous_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "UPDATE favorite_write_ops SET folderId=?
                    WHERE accountId=? AND folderId=? AND NOT EXISTS(
                      SELECT 1 FROM favorite_write_ops current
                      WHERE current.accountId=? AND current.folderId=? AND current.kind=favorite_write_ops.kind AND current.workId=favorite_write_ops.workId
                    )",
                    params![&folder_id, &account_id, &previous_id, &account_id, &folder_id],
                )
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=?",
                    params![&account_id, &previous_id],
                )
                .map_err(sql_err)?;
            merge_drawer_references(st, &account_id, &previous_id, &folder_id)?;
            st.conn
                .execute("DELETE FROM saved_folders WHERE accountId=? AND id=?", params![&account_id, &previous_id])
                .map_err(sql_err)?;
            st.conn
                .execute(
                    "DELETE FROM favorite_folder_links WHERE accountId=? AND localId=?",
                    params![&account_id, &previous_id],
                )
                .map_err(sql_err)?;
        }
        st.conn
            .execute(
                "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally,localTitle,hiddenLocally)
                VALUES(?,?,?,0,?,0,NULL,0)
                ON CONFLICT(accountId,localId) DO UPDATE SET
                remoteId=excluded.remoteId,localOnly=0,isPrivate=excluded.isPrivate,localTitle=NULL",
                params![&account_id, &folder_id, &remote_id, if is_private { 1 } else { 0 }],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "UPDATE saved_folders SET title=coalesce(?,title),remoteCount=coalesce(?,remoteCount)
                WHERE accountId=? AND id=?",
                params![title, remote_count, &account_id, &folder_id],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    })
}

fn remember_folder_row(st: &Storage, account_id: &str, folder: &Value) -> Result<(), AppError> {
    let run =
        crate::favorites_task::current_task_id(st, account_id)?.unwrap_or_else(|| "manual".into());
    st.conn
        .execute(
            "INSERT INTO saved_folders(accountId,id,title,remoteCount,seenRun) VALUES(?,?,?,?,?)
          ON CONFLICT(accountId,id) DO UPDATE SET title=excluded.title,remoteCount=max(saved_folders.remoteCount,excluded.remoteCount),seenRun=excluded.seenRun",
            params![
                account_id,
                s(folder, "id")?,
                s(folder, "title")?,
                folder["remoteCount"].as_i64().unwrap_or(0),
                run,
            ],
        )
        .map_err(sql_err)?;
    Ok(())
}

fn upsert_folder_link(st: &Storage, account_id: &str, folder: &Value) -> Result<(), AppError> {
    let local_id = s(folder, "id")?;
    let local_only = bool_of(folder, "localOnly");
    let remote_id: Option<String> = match folder.get("remoteId") {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            if local_only {
                None
            } else {
                Some(local_id.to_string())
            }
        }
    };
    let is_private = bool_of(folder, "private");
    let managed = bool_of(folder, "managedLocally") || local_only;
    st.conn
        .execute(
            "INSERT INTO favorite_folder_links(accountId,localId,remoteId,localOnly,isPrivate,managedLocally)
          VALUES(?,?,?,?,?,?)
          ON CONFLICT(accountId,localId) DO UPDATE SET
          remoteId=coalesce(excluded.remoteId,favorite_folder_links.remoteId),
          localOnly=min(favorite_folder_links.localOnly,excluded.localOnly),isPrivate=excluded.isPrivate,
          managedLocally=max(favorite_folder_links.managedLocally,excluded.managedLocally)",
            params![
                account_id,
                local_id,
                remote_id,
                if local_only { 1 } else { 0 },
                if is_private { 1 } else { 0 },
                if managed { 1 } else { 0 }
            ],
        )
        .map_err(sql_err)?;
    Ok(())
}

pub fn remember_folder(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = s(input, "remoteId")?.to_string();
    let folder = input
        .get("folder")
        .cloned()
        .ok_or_else(AppError::invalid_input)?;
    st.tx(|st| {
        verify_identity(st, &account_id, &remote_id)?;
        remember_folder_row(st, &account_id, &folder)?;
        upsert_folder_link(st, &account_id, &folder)?;
        let local_count = find_folder(st, &account_id, s(&folder, "id")?, false)?
            .map(|f| f["localCount"].clone())
            .unwrap_or(json!(0));
        let mut out = folder.clone();
        if let Value::Object(map) = &mut out {
            map.insert("localCount".into(), local_count);
        }
        Ok(out)
    })
}

pub fn confirm(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = input
        .get("remoteId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let work = input
        .get("work")
        .cloned()
        .ok_or_else(AppError::invalid_input)?;
    let folder = input.get("folder").filter(|v| !v.is_null()).cloned();
    let synced = bool_of(input, "synced");
    st.tx(|st| {
        if !remote_id.is_empty() {
            verify_identity(st, &account_id, &remote_id)?;
        }
        let work_id = s(&work, "id")?.to_string();
        let stored: Option<String> = st
            .conn
            .query_row("SELECT coverUrl FROM works WHERE id=?", [&work_id], |r| r.get::<_, Option<String>>(0))
            .optional()
            .map_err(sql_err)?
            .flatten();
        let cover_url: Option<String> = match stored {
            Some(s) if !s.trim().is_empty() => None,
            _ => work.get("coverUrl").and_then(Value::as_str).map(String::from),
        };
        st.conn
            .execute(
                "INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive,authorId,authorUrl,durationMs,awemeType,diggCount) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
            title=excluded.title,author=excluded.author,publishedAt=excluded.publishedAt,coverUrl=coalesce(excluded.coverUrl,works.coverUrl),mediaType=CASE WHEN works.mediaType='text' THEN 'text' ELSE excluded.mediaType END,isLive=excluded.isLive,authorId=coalesce(excluded.authorId,works.authorId),authorUrl=coalesce(excluded.authorUrl,works.authorUrl),durationMs=CASE WHEN excluded.durationMs>0 THEN excluded.durationMs ELSE works.durationMs END,awemeType=coalesce(excluded.awemeType,works.awemeType),diggCount=coalesce(excluded.diggCount,works.diggCount)",
                params![
                    &work_id,
                    s(&work, "title")?,
                    s(&work, "author")?,
                    work.get("publishedAt").and_then(Value::as_i64).ok_or_else(AppError::invalid_input)?,
                    cover_url,
                    s(&work, "mediaType")?,
                    if bool_of(&work, "isLive") { 1 } else { 0 },
                    opt_s(&work, "authorId"),
                    opt_s(&work, "authorUrl"),
                    work.get("durationMs").and_then(Value::as_i64).unwrap_or(0),
                    work.get("awemeType").and_then(Value::as_i64),
                    work.get("diggCount").and_then(Value::as_i64),
                ],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "INSERT OR IGNORE INTO saved_items(accountId,workId,firstSeen) VALUES(?,?,?)",
                params![&account_id, &work_id, now_ms()],
            )
            .map_err(sql_err)?;
        if let Some(folder) = &folder {
            remember_folder_row(st, &account_id, folder)?;
            upsert_folder_link(st, &account_id, folder)?;
            let folder_id = s(folder, "id")?.to_string();
            let task = crate::favorites_task::task(st, &account_id, "sync")?;
            let task_id = task.as_ref().and_then(|t| t["id"].as_str().map(String::from));
            st.conn
                .execute(
                    "INSERT INTO saved_members VALUES(?,?,?,?) ON CONFLICT(accountId,folderId,workId) DO UPDATE SET seenRun=excluded.seenRun",
                    params![&account_id, &folder_id, &work_id, task_id.as_deref().unwrap_or("manual")],
                )
                .map_err(sql_err)?;
            if let Some(task_id) = &task_id {
                crate::favorites_task::state_seen(st, task_id, &account_id, &folder_id, &work_id, "", true)?;
            }
            st.conn
                .execute(
                    "INSERT INTO favorite_member_overrides(accountId,folderId,workId,desired,synced,updatedAt) VALUES(?,?,?,1,?,?)
                    ON CONFLICT(accountId,folderId,workId) DO UPDATE SET desired=1,synced=excluded.synced,updatedAt=excluded.updatedAt",
                    params![&account_id, &folder_id, &work_id, if synced { 1 } else { 0 }, now_ms()],
                )
                .map_err(sql_err)?;
            if bool_of(input, "queueWrite") {
                let link = query_opt(
                    &st.conn,
                    "SELECT localOnly FROM favorite_folder_links WHERE accountId=? AND localId=?",
                    params![&account_id, &folder_id],
                )?;
                if link.and_then(|l| l["localOnly"].as_i64()).unwrap_or(0) != 0 {
                    queue_op(
                        st,
                        &account_id,
                        "folder-create",
                        &folder_id,
                        "",
                        folder["title"].as_str().unwrap_or(""),
                        bool_of(folder, "private"),
                    )?;
                }
                queue_op(st, &account_id, "folder-add", &folder_id, &work_id, "", false)?;
            }
        }
        if bool_of(input, "favoriteAddIntent") {
            st.conn
                .execute(
                    "INSERT INTO favorite_default_overrides(accountId,workId,synced) VALUES(?,?,?)
                    ON CONFLICT(accountId,workId) DO UPDATE SET synced=excluded.synced",
                    params![&account_id, &work_id, if synced { 1 } else { 0 }],
                )
                .map_err(sql_err)?;
        }
        if bool_of(input, "queueFavoriteAdd") {
            queue_op(st, &account_id, "favorite-add", "", &work_id, "", false)?;
        }
        Ok(Value::Null)
    })
}

pub fn forget_folder_work(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = s(input, "accountId")?.to_string();
    let remote_id = input
        .get("remoteId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let folder_id = s(input, "folderId")?.to_string();
    let work_id = s(input, "workId")?.to_string();
    let synced_false = input.get("synced").and_then(Value::as_bool) == Some(false);
    st.tx(|st| {
        if !remote_id.is_empty() {
            verify_identity(st, &account_id, &remote_id)?;
        }
        let changed = st
            .conn
            .execute(
                "DELETE FROM saved_members WHERE accountId=? AND folderId=? AND workId=?",
                params![&account_id, &folder_id, &work_id],
            )
            .map_err(sql_err)?;
        if changed > 0 {
            st.conn
                .execute(
                    "UPDATE saved_folders SET remoteCount=max(0,remoteCount-1) WHERE accountId=? AND id=?",
                    params![&account_id, &folder_id],
                )
                .map_err(sql_err)?;
        }
        st.conn
            .execute(
                "DELETE FROM favorite_write_ops WHERE accountId=? AND folderId=? AND workId=? AND kind='folder-add'",
                params![&account_id, &folder_id, &work_id],
            )
            .map_err(sql_err)?;
        st.conn
            .execute(
                "INSERT INTO favorite_member_overrides(accountId,folderId,workId,desired,synced,updatedAt) VALUES(?,?,?,0,?,?)
                ON CONFLICT(accountId,folderId,workId) DO UPDATE SET desired=0,synced=excluded.synced,updatedAt=excluded.updatedAt",
                params![&account_id, &folder_id, &work_id, if synced_false { 0 } else { 1 }, now_ms()],
            )
            .map_err(sql_err)?;
        Ok(Value::Null)
    })
}

pub fn call(st: &mut Storage, method: &str, input: &Value) -> Result<Value, AppError> {
    match method {
        "favoriteLocalFolderCreate" => local_folder_create(st, input),
        "favoriteLocalFolderEdit" => local_folder_edit(st, input),
        "favoriteLocalFolderDelete" => local_folder_delete(st, input),
        "favoriteCloudFolderEdit" => cloud_folder_edit(st, input),
        "favoriteCloudFolderDelete" => cloud_folder_delete(st, input),
        "favoriteFoldersReconcile" => reconcile_folders(st, input),
        "favoriteDrawerCreate" => drawer_create(st, input),
        "favoriteDrawerImport" => drawer_import(st, input),
        "favoriteDrawerDelete" => drawer_delete(st, input),
        "favoriteDrawerRename" => drawer_rename(st, input),
        "favoriteDrawerAddFolders" => drawer_add_folders(st, input),
        "favoriteDrawerRemoveFolders" => drawer_remove_folders(st, input),
        "localFolderRegister" => local_folder_register(st, input),
        "localFolderAddWorks" => local_folder_add_works(st, input),
        "localFolderSource" => local_folder_source(st, input),
        "localFolderSync" => local_folder_sync(st, input),
        "localWorkCover" => local_work_cover(st, input),
        "favoriteLocalFolderImport" => local_folder_import(st, input),
        "favoriteLocalMediaRemoveWorks" => remove_local_media_works(st, input),
        "favoriteQueueWrite" => queue_write(st, input),
        "favoriteWritePending" => Ok(json!(write_pending(st, s(input, "accountId")?)?)),
        "favoriteWritebackPending" => writeback_pending(st, input),
        "favoriteStageLocalFolders" => stage_local_folders(st, input),
        "favoriteWriteOps" => write_ops(st, s(input, "accountId")?),
        "favoriteWriteComplete" => write_complete(st, input),
        "favoriteFolderSetRemoteCount" => set_remote_count(st, input),
        "favoriteLinkFolder" => link_folder(st, input),
        "favoriteRememberFolder" => remember_folder(st, input),
        "favoriteConfirm" => confirm(st, input),
        "favoriteForgetFolderWork" => forget_folder_work(st, input),
        _ => Err(AppError::invalid_input()),
    }
}

#[allow(dead_code)]
fn _keep_imports(input: &Value) -> Value {
    Map::new().into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use mylike_core::ResourceOrigin;

    #[test]
    fn work_from_scan_truncates_title_and_author_to_500_utf16_units() {
        let dir = std::env::temp_dir().join(format!("mylike-t16-{}", uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let st = Storage::open(dir.join("db.sqlite"), ResourceOrigin::Scheme).expect("open");
        let scanned = json!({
            "kind": "video",
            "title": format!("{}x", "😀".repeat(250)), // 501 UTF-16 units
            "author": format!("{}y", "😀".repeat(250)),
        });
        let work = work_from_scan(&st, "local-1", &scanned);
        assert_eq!(work["title"], json!("😀".repeat(250)));
        assert_eq!(work["author"], json!("😀".repeat(250)));
        assert_eq!(mylike_core::utf16_len(work["title"].as_str().unwrap()), 500);
        // 249 emoji + "ab" = 500 units fits; trailing "c" is dropped.
        let scanned = json!({
            "kind": "video",
            "title": format!("{}abc", "😀".repeat(249)),
            "author": "短作者",
        });
        let work = work_from_scan(&st, "local-2", &scanned);
        assert_eq!(work["title"], json!(format!("{}ab", "😀".repeat(249))));
        assert_eq!(work["author"], json!("短作者"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
