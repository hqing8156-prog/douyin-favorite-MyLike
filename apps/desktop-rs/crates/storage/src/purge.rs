//! Account removal and backup redaction (`storage/account-purge.ts`, `removeAccount`).

use crate::{sql_err, Storage};
use mylike_core::AppError;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::path::{Path, PathBuf};

fn table_names(conn: &Connection) -> Result<std::collections::HashSet<String>, rusqlite::Error> {
    let mut stmt = conn.prepare("SELECT name FROM sqlite_master WHERE type='table'")?;
    let mut rows = stmt.query([])?;
    let mut set = std::collections::HashSet::new();
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        set.insert(name);
    }
    Ok(set)
}

/// Deletes ownership first; shared works remain while another account or queue references them.
pub fn purge_account_rows(conn: &Connection, account_id: &str) -> Result<(), rusqlite::Error> {
    let tables = table_names(conn)?;
    for table in [
        "unlike_tasks",
        "saved_tasks",
        "saved_updates",
        "collection_tasks",
        "author_id_refresh_tasks",
        "unavailable_refresh_tasks",
        "liked_order_tail_tasks",
        "liked_order_tail_confirmed",
        "liked_order_tail_extra",
        "duration_refresh_tasks",
        "cover_refresh_tasks",
        "cover_refresh_completed",
        "liked_order_unfillable",
        "liked_fallback_keys",
        "checkpoints",
        "playback_queues",
        "favorite_drawer_sources",
        "favorite_drawer_members",
        "favorite_drawers",
        "saved_members",
        "saved_items",
        "saved_folders",
        "account_items",
    ] {
        if tables.contains(table) {
            conn.execute(
                &format!("DELETE FROM {table} WHERE accountId=?"),
                [account_id],
            )?;
        }
    }
    conn.execute("DELETE FROM accounts WHERE id=?", [account_id])?;
    for key in [
        format!("runtime:{account_id}"),
        format!("collectionTail:{account_id}"),
        format!("collectionOrigin:{account_id}"),
        format!("collectionFullPages:{account_id}"),
        format!("likedOrderGeneration:{account_id}"),
    ] {
        conn.execute("DELETE FROM settings WHERE key=?", [key])?;
    }
    let mut references: Vec<String> = Vec::new();
    for table in ["account_items", "saved_items", "saved_members"] {
        if tables.contains(table) {
            references.push(format!(
                "NOT EXISTS(SELECT 1 FROM {table} a WHERE a.workId=works.id)"
            ));
        }
    }
    if tables.contains("playback_items") {
        references
            .push("NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id)".into());
    }
    if !references.is_empty() {
        conn.execute_batch(&format!(
            "DELETE FROM works WHERE {}",
            references.join(" AND ")
        ))?;
    }
    let active: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key='activeAccount'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if active.as_deref() == Some(account_id) {
        let next: Option<String> = conn
            .query_row(
                "SELECT id FROM accounts ORDER BY createdAt,id LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        match next {
            Some(id) => {
                conn.execute(
                    "UPDATE settings SET value=? WHERE key='activeAccount'",
                    [id],
                )?;
            }
            None => {
                conn.execute("DELETE FROM settings WHERE key='activeAccount'", [])?;
            }
        }
    }
    Ok(())
}

fn sql_escape(text: &str) -> String {
    text.replace('\'', "''")
}

/// Stage all redactions before replacing any backup; never create a pre-deletion backup.
pub fn purge_account_backups(folder: &Path, account_id: &str) -> Result<(), String> {
    if !folder.exists() {
        return Ok(());
    }
    let mut staged: Vec<(PathBuf, PathBuf)> = Vec::new();
    let result = (|| -> Result<(), String> {
        let entries = std::fs::read_dir(folder).map_err(|e| e.to_string())?;
        let mut names: Vec<String> = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".sqlite") {
                names.push(name);
            }
        }
        for name in names {
            let original = folder.join(&name);
            let meta = std::fs::symlink_metadata(&original).map_err(|e| e.to_string())?;
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err("Backup is not a regular file".into());
            }
            let wal = PathBuf::from(format!("{}-wal", original.display()));
            let shm = PathBuf::from(format!("{}-shm", original.display()));
            if wal.exists() || shm.exists() {
                return Err("Backup is in use".into());
            }
            let source =
                Connection::open_with_flags(&original, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|e| e.to_string())?;
            let temporary = folder.join(format!(".account-purge-{}.tmp", mylike_core::uuid_v4()));
            let stage_result = (|| -> Result<bool, String> {
                let check: String = source
                    .query_row("PRAGMA quick_check", [], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                if check != "ok" {
                    return Err("Invalid backup".into());
                }
                let version: i64 = source
                    .query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                if !(1..=30).contains(&version) {
                    return Err("Unsupported backup version".into());
                }
                let has_account = source
                    .query_row("SELECT 1 FROM accounts WHERE id=?", [account_id], |r| {
                        r.get::<_, i64>(0)
                    })
                    .optional()
                    .map_err(|e| e.to_string())?
                    .is_some();
                if !has_account {
                    return Ok(false);
                }
                source
                    .execute(
                        &format!("VACUUM INTO '{}'", sql_escape(&temporary.to_string_lossy())),
                        [],
                    )
                    .map_err(|e| e.to_string())?;
                Ok(true)
            })();
            let keep = match stage_result {
                Ok(v) => v,
                Err(e) => {
                    drop(source);
                    return Err(e);
                }
            };
            drop(source);
            if !keep {
                continue;
            }
            staged.push((original, temporary.clone()));
            let redacted = Connection::open(&temporary).map_err(|e| e.to_string())?;
            let purge_result = (|| -> Result<(), String> {
                redacted
                    .execute_batch(
                        "PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; BEGIN IMMEDIATE;",
                    )
                    .map_err(|e| e.to_string())?;
                purge_account_rows(&redacted, account_id).map_err(|e| e.to_string())?;
                let mut stmt = redacted
                    .prepare("PRAGMA foreign_key_check")
                    .map_err(|e| e.to_string())?;
                let any = stmt
                    .query([])
                    .map_err(|e| e.to_string())?
                    .next()
                    .map_err(|e| e.to_string())?
                    .is_some();
                if any {
                    return Err("Invalid backup references".into());
                }
                redacted
                    .execute_batch("COMMIT; VACUUM;")
                    .map_err(|e| e.to_string())?;
                Ok(())
            })();
            drop(redacted);
            purge_result?;
        }
        for (original, temporary) in &staged {
            std::fs::rename(temporary, original).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(_e) = result {
        for (_, temporary) in &staged {
            let _ = std::fs::remove_file(temporary);
        }
        return Err(
            "账号删除未完成：无法清理历史备份，请关闭备份文件或检查数据目录权限后重试。当前账号记录仍保留。".into(),
        );
    }
    Ok(())
}

pub fn remove_account(st: &mut Storage, input: &Value) -> Result<Value, AppError> {
    let account_id = crate::s(input, "accountId")?.to_string();
    st.account_row(&account_id)?;
    let backups = PathBuf::from(st.backup_directory_public());
    let failed = || {
        AppError::new(
            "ACCOUNT_PURGE_FAILED",
            "账号删除未完成：无法清理历史备份，请关闭备份文件或检查数据目录权限后重试。当前账号记录仍保留。",
        )
    };
    purge_account_backups(&backups, &account_id).map_err(|_| failed())?;
    st.conn()
        .execute_batch("PRAGMA secure_delete=ON")
        .map_err(sql_err)?;
    st.tx(|s| purge_account_rows(s.conn(), &account_id).map_err(sql_err))?;
    st.conn()
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .map_err(sql_err)?;
    Ok(Value::Null)
}
