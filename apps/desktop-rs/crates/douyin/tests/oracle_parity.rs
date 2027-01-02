//! Replays the shared S3 scenario and compares each step with the committed TS
//! oracle output (`s3-ts-output.jsonl`, produced by vitest douyin-oracle).
#[path = "support/oracle_runner.rs"]
mod oracle_runner;

use mylike_douyin::json::jsonbig_parse;
use oracle_runner::run_step;
use serde_json::Value;

#[test]
fn scenario_matches_ts_oracle_output() {
    let scenario_text = include_str!("fixtures/s3-scenario.json");
    let scenario = jsonbig_parse(scenario_text).expect("scenario json");
    let steps = scenario["steps"].as_array().expect("steps");
    let expected_text = include_str!("fixtures/s3-ts-output.jsonl");
    let expected_lines: Vec<&str> = expected_text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    assert_eq!(steps.len(), expected_lines.len(), "scenario step count");
    let mut diffs = 0;
    for (index, step) in steps.iter().enumerate() {
        let function = step[0].as_str().expect("fn");
        let args = step[1].as_array().cloned().unwrap_or_default();
        let actual = run_step(function, &args);
        let expected: Value = serde_json::from_str(expected_lines[index]).expect("expected json");
        if actual != expected {
            diffs += 1;
            assert!(
                false,
                "step {index} ({function}) mismatch\nTS: {expected}\nRS: {actual}"
            );
        }
    }
    assert_eq!(diffs, 0);
}
