//! Test only: reads the agent answers of `packages/job/test/fixtures/replies.inputs.jsonl` with
//! `parse_review`, and holds what it makes of them to `replies.rust.jsonl`, the copy the
//! TypeScript port is tested against. A change fails here until the copy is regenerated:
//! `packages/job/test/fixtures/regenerate.sh`.

use std::path::{Path, PathBuf};

use mergepatrol_resolver::Outcome;
use serde_json::{Value, json};

use super::parse_review;

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/job/test/fixtures")
}

fn outcome(v: &Value) -> Outcome {
    if v == "resolved" {
        return Outcome::Resolved;
    }
    let (tag, why) = v
        .as_object()
        .and_then(|o| o.iter().next())
        .expect("an outcome");
    let why = why.as_str().expect("why").to_owned();
    match tag.as_str() {
        "gave_up" => Outcome::GaveUp(why),
        "failed" => Outcome::Failed(why),
        "over_turns" => Outcome::OverTurns(why),
        "timed_out" => Outcome::TimedOut(why),
        "unavailable" => Outcome::Unavailable(why),
        other => panic!("no outcome {other}"),
    }
}

/// The review as JSON, or the error as it reads.
fn read(e: &Value) -> Value {
    let text = e["text"].as_str().expect("text");
    match parse_review(&outcome(&e["outcome"]), text) {
        Ok(review) => json!({ "ok": serde_json::to_string(&review).expect("json") }),
        Err(why) => json!({ "err": why.to_string() }),
    }
}

#[test]
fn the_reply_fixtures_are_what_parse_review_reads() {
    let inputs = std::fs::read_to_string(dir().join("replies.inputs.jsonl")).expect("inputs");
    let read: String = inputs
        .lines()
        .map(|line| {
            let e: Value = serde_json::from_str(line).expect("an input");
            format!("{}\n", json!({ "id": e["id"], "out": read(&e) }))
        })
        .collect();
    let path = dir().join("replies.rust.jsonl");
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

/// What `run_command` keeps of each command of `packages/job/test/fixtures/commands.json`, held to
/// `commands.rust.jsonl`, the copy the TypeScript port is tested against.
#[tokio::test]
async fn the_command_fixtures_are_what_run_command_keeps() {
    let commands: Vec<String> = serde_json::from_str(
        &std::fs::read_to_string(dir().join("commands.json")).expect("commands"),
    )
    .expect("json");
    let mut kept = String::new();
    for cmd in commands {
        let tmp = tempfile::tempdir().expect("a temp dir");
        let ran = super::run_command(tmp.path(), &cmd).await.expect("ran");
        kept.push_str(&format!(
            "{}\n",
            json!({
                "cmd": cmd,
                "passed": ran.passed,
                "timed_out": ran.timed_out,
                "not_run": ran.not_run,
                "tail": ran.tail,
            })
        ));
    }
    let path = dir().join("commands.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &kept).expect("write the fixtures");
        return;
    }
    let was = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        was == kept,
        "{} is stale: run packages/job/test/fixtures/regenerate.sh",
        path.display()
    );
}

/// The code `diff_lines`, `file_lines` and `hunks` make for each case of
/// `packages/job/test/fixtures/excerpts.inputs.json`, on the `review` fixture repository from its
/// trunk to its PR, held to `excerpts.rust.jsonl`.
#[tokio::test]
async fn the_excerpt_fixtures_are_what_the_rust_shows() {
    let read = |p: &str| -> Value {
        serde_json::from_str(&std::fs::read_to_string(dir().join(p)).expect(p)).expect("json")
    };
    let cases = read("excerpts.inputs.json");
    let repos = read("git/repos.json");
    let (base, head) = (
        repos["review"]["main"].as_str().expect("main"),
        repos["review"]["pr"].as_str().expect("pr"),
    );
    let tmp = tempfile::tempdir().expect("a temp dir");
    let bundle = dir().join("git/repos/review.bundle");
    let status = std::process::Command::new("git")
        .args(["clone", "-q", bundle.to_str().expect("a path"), "repo"])
        .current_dir(tmp.path())
        .status()
        .expect("git clone");
    assert!(status.success());
    let wt = tmp.path().join("repo");
    let git = mergepatrol_git::Git;
    let line = |c: &Value| c["line"].as_u64().map(|l| l as u32);
    let mut written = String::new();
    for c in cases.as_array().expect("cases") {
        let code = if let Some(text) = c["hunks"].as_str() {
            json!(super::hunks(text))
        } else if let Some(file) = c["diff"].as_str() {
            json!(
                super::diff_lines(&git, &wt, base, head, file, line(c))
                    .await
                    .expect("diff_lines")
            )
        } else {
            let file = c["file"].as_str().expect("file");
            let rev = repos["review"][c["rev"].as_str().expect("rev")]
                .as_str()
                .expect("a commit");
            json!(
                super::file_lines(&git, &wt, rev, file, line(c))
                    .await
                    .expect("file_lines")
            )
        };
        written.push_str(&format!(
            "{}\n",
            serde_json::to_string(&code).expect("json")
        ));
    }
    let path = dir().join("excerpts.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &written).expect("write the fixtures");
        return;
    }
    let kept = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        kept == written,
        "{} is stale: run packages/job/test/fixtures/regenerate.sh",
        path.display()
    );
}

/// The file `unsafe_file` finds in each list of `packages/job/test/fixtures/unsafe.inputs.json`, or
/// none, held to `unsafe.rust.jsonl`.
#[test]
fn the_unsafe_file_fixtures_are_what_the_rust_refuses() {
    let lists: Vec<Vec<String>> = serde_json::from_str(
        &std::fs::read_to_string(dir().join("unsafe.inputs.json")).expect("inputs"),
    )
    .expect("json");
    let written: String = lists
        .iter()
        .map(|files| format!("{}\n", json!(super::unsafe_file(files))))
        .collect();
    let path = dir().join("unsafe.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &written).expect("write the fixtures");
        return;
    }
    let kept = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        kept == written,
        "{} is stale: run packages/job/test/fixtures/regenerate.sh",
        path.display()
    );
}
