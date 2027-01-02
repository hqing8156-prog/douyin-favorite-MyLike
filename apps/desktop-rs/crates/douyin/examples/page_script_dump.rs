//! Dump `build_page_script` output for the page-request oracle fixture.
//! Usage: `cargo run -q -p mylike-douyin --example page_script_dump -- <requests.json>`
use mylike_douyin::page_request::{build_page_script, PageRequest};
use serde_json::Value;

fn main() {
    let path = std::env::args().nth(1).expect("requests fixture path");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("read fixture")).expect("json");
    for entry in fixture["requests"].as_array().expect("requests") {
        let name = entry["name"].as_str().expect("name");
        let request: PageRequest =
            serde_json::from_value(entry["request"].clone()).expect("request");
        let script = build_page_script(&request);
        println!(
            "{}",
            serde_json::to_string(&serde_json::json!({ "name": name, "script": script })).unwrap()
        );
    }
}
