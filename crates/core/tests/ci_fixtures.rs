//! What the Rust's CI reader makes of the workflows `packages/core/test/fixtures/ci.ts` writes, for
//! the TypeScript reader (`packages/core/src/ci.ts`) to be held to. Writes, or checks,
//! `ci.rust.jsonl` beside the inputs: `node ci.ts > ci.inputs.jsonl` there, then this test with
//! `MERGELOOP_WRITE_FIXTURES=1`.
use serde_json::{Value, json};
use std::path::PathBuf;

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/core/test/fixtures")
}

#[test]
fn the_workflows_read_as_the_rust_reads_them() {
    let inputs = std::fs::read_to_string(dir().join("ci.inputs.jsonl")).expect("inputs");
    let read: String = inputs
        .lines()
        .map(|line| {
            let e: Value = serde_json::from_str(line).expect("an input");
            let yaml = e["yaml"].as_str().expect("yaml").to_owned();
            let commands = mergepatrol_core::verify_from_ci(&[("a.yml".to_owned(), yaml)]);
            format!("{}\n", json!({ "id": e["id"], "commands": commands }))
        })
        .collect();
    let path = dir().join("ci.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &read).expect("write the fixtures");
        return;
    }
    let kept = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(kept == read, "{} is stale: regenerate it", path.display());
}
