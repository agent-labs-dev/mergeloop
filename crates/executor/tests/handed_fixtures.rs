//! What the Rust's own readers make of the files a job could hand back, for the TypeScript check
//! of them (`packages/job/src/handed.ts`) to be held to: `result.json` and `review.json` as
//! `serde_json::from_slice` reads them into their types, `answer.md` as `read_to_string` reads it,
//! and whether it is empty as the job tests the answer it writes (`text.trim().is_empty()`).
//! The inputs are `packages/job/test/fixtures/handed.inputs.jsonl`; this writes, or checks,
//! `handed.rust.jsonl` beside them. Regenerate with `packages/job/test/fixtures/regenerate.sh`.
use mergepatrol_executor::protocol::{JobResult, ReviewOutput};
use serde_json::{Value, json};
use std::path::PathBuf;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/job/test/fixtures")
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect()
}

#[test]
fn the_handed_back_files_read_as_the_rust_reads_them() {
    let inputs = std::fs::read_to_string(dir().join("handed.inputs.jsonl")).expect("inputs");
    let read: String = inputs
        .lines()
        .map(|line| {
            let e: Value = serde_json::from_str(line).expect("an input");
            let bytes = match (e["text"].as_str(), e["hex"].as_str()) {
                (Some(t), _) => t.as_bytes().to_vec(),
                (_, Some(h)) => hex(h),
                _ => panic!("no bytes"),
            };
            let read = match e["file"].as_str() {
                Some("result.json") => {
                    json!({ "id": e["id"], "ok": serde_json::from_slice::<JobResult>(&bytes).is_ok() })
                }
                Some("review.json") => json!({
                    "id": e["id"],
                    "ok": serde_json::from_slice::<ReviewOutput>(&bytes).is_ok(),
                }),
                // As the job tests the answer it writes: none when nothing is left once trimmed.
                Some("answer.md") => match String::from_utf8(bytes) {
                    Ok(text) => json!({ "id": e["id"], "ok": true, "empty": text.trim().is_empty() }),
                    Err(_) => json!({ "id": e["id"], "ok": false }),
                },
                other => panic!("no reader for {other:?}"),
            };
            format!("{read}\n")
        })
        .collect();
    let path = dir().join("handed.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &read).expect("write the fixtures");
        return;
    }
    let kept = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        kept == read,
        "{} is stale: run packages/job/test/fixtures/regenerate.sh",
        path.display()
    );
}
