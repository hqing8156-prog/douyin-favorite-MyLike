//! Open an existing database read/write check: `open_check <db-path>`
use mylike_core::ResourceOrigin;
use mylike_storage::Storage;
use serde_json::json;

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: open_check <db-path>");
    let mut st = Storage::open(&path, ResourceOrigin::Scheme).expect("open existing database");
    let version: i64 = st
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    let accounts = st.call("accounts", json!({})).expect("accounts");
    let id = accounts[0]["id"].as_str().unwrap().to_string();
    let page = st.call("query", json!({ "accountId": id })).expect("query");
    let check = st.call("checkDatabase", json!({})).expect("checkDatabase");
    let sqlite = st.call("sqliteVersion", json!({})).expect("sqliteVersion");
    println!(
        "version={version} sqlite={sqlite} accounts={} queryTotal={} check={}",
        accounts.as_array().unwrap().len(),
        page["total"],
        check["ok"]
    );
}
