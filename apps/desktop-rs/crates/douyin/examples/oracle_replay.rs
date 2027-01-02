//! Replay the shared S3 parse/policy oracle scenario against the Rust port.
//! Usage: `cargo run -q -p mylike-douyin --example oracle_replay -- <scenario.json>`
#[path = "../tests/support/oracle_runner.rs"]
mod oracle_runner;

use mylike_douyin::json::jsonbig_parse;
use oracle_runner::run_step;

fn main() {
    let path = std::env::args().nth(1).expect("scenario path");
    let text = std::fs::read_to_string(&path).expect("read scenario");
    let scenario = jsonbig_parse(&text).expect("parse scenario");
    let steps = scenario["steps"].as_array().expect("steps array");
    for step in steps {
        let function = step[0].as_str().expect("fn name");
        let args = step[1].as_array().cloned().unwrap_or_default();
        let line = run_step(function, &args);
        println!("{}", serde_json::to_string(&line).unwrap());
    }
}
