//! Replay a scenario JSON against the Rust `Storage` and print one JSON line per step.
//! Usage: `oracle_replay <db-path> <scenario.json>`
use mylike_core::ResourceOrigin;
use mylike_storage::Storage;
use serde_json::{json, Value};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("usage: oracle_replay <db-path> <scenario.json>");
        std::process::exit(2);
    }
    let db_path = std::path::PathBuf::from(&args[1]);
    if db_path.exists() {
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db_path.display()));
        }
    }
    let scenario: Value =
        serde_json::from_str(&std::fs::read_to_string(&args[2]).expect("read scenario"))
            .expect("parse scenario");
    let mut storage = Storage::open(&db_path, ResourceOrigin::Scheme).expect("open storage");
    let mut results: Vec<Value> = Vec::new();
    fn resolve(value: &Value, results: &[Value]) -> Value {
        match value {
            Value::Array(items) => {
                Value::Array(items.iter().map(|v| resolve(v, results)).collect())
            }
            Value::Object(map) => {
                if let Some(Value::String(reference)) = map.get("$ref") {
                    let mut parts = reference.split('.');
                    let index: usize = parts.next().unwrap_or("").parse().unwrap_or(usize::MAX);
                    let mut cursor: Option<&Value> = results.get(index);
                    for key in parts {
                        cursor = cursor.and_then(|c| match c {
                            Value::Array(items) => {
                                key.parse::<usize>().ok().and_then(|i| items.get(i))
                            }
                            _ => c.get(key),
                        });
                    }
                    return cursor.cloned().unwrap_or(Value::Null);
                }
                Value::Object(
                    map.iter()
                        .map(|(k, v)| (k.clone(), resolve(v, results)))
                        .collect(),
                )
            }
            other => other.clone(),
        }
    }
    for step in scenario["steps"].as_array().expect("steps array") {
        let method = step[0].as_str().expect("method");
        let input = resolve(&step[1], &results);
        let line = match storage.call(method, input) {
            Ok(data) => json!({ "method": method, "ok": true, "data": data }),
            Err(err) => json!({ "method": method, "ok": false, "error": err.payload() }),
        };
        results.push(if line["ok"].as_bool() == Some(true) {
            line["data"].clone()
        } else {
            Value::Null
        });
        println!("{}", serde_json::to_string(&line).unwrap());
    }
}
