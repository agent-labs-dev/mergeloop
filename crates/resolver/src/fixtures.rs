//! Test only: renders the prompt fixtures of `packages/job/test/fixtures/prompts.inputs.jsonl`
//! with this crate's own prompt functions, and holds them to `prompts.rust.jsonl`, the copy the
//! TypeScript port is tested against. A change to a prompt fails here until the copy is
//! regenerated: `MERGELOOP_WRITE_FIXTURES=1 cargo test -p mergepatrol-resolver fixtures`, which
//! `packages/job/test/fixtures/regenerate.sh` runs.

use std::path::{Path, PathBuf};

use mergepatrol_core::CheckFailure;
use serde_json::{Value, json};

use crate::{
    FixRequest, ResolveRequest, Stopped, Verify, checks_section, commit_subject, fix_prompt,
    gave_up, new_title, prompt, verify_section,
};

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/job/test/fixtures")
}

fn s(v: &Value, key: &str) -> String {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key}: {v}"))
        .to_owned()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap_or_else(|| panic!("a list: {v}"))
        .iter()
        .map(|s| s.as_str().expect("a string").to_owned())
        .collect()
}

fn verify(v: &Value) -> Verify {
    if v == "none" {
        return Verify::None;
    }
    if let Some(c) = v.get("configured") {
        return Verify::Configured(strings(c));
    }
    Verify::Ci(strings(&v["ci"]))
}

/// What one entry renders as: a prompt, or what a parser reads, `null` for nothing.
fn render(e: &Value) -> Value {
    let here = Path::new(".");
    match e["fn"].as_str().expect("fn") {
        "verifySection" => json!(verify_section(&verify(&e["verify"]), &s(e, "after"))),
        "checksSection" => json!(checks_section(&verify(&e["verify"]))),
        "resolve" => {
            let message;
            let stopped = match &e["stopped"] {
                Value::String(m) if m == "merge" => Stopped::Merge,
                other => {
                    message = s(other, "replay");
                    Stopped::Replay {
                        commit_message: &message,
                    }
                }
            };
            let (files, title, body, trunk) = (
                strings(&e["conflicted"]),
                s(e, "title"),
                s(e, "body"),
                s(e, "trunk"),
            );
            let verify = verify(&e["verify"]);
            json!(prompt(&ResolveRequest {
                workdir: here,
                conflicted_files: &files,
                pr_title: &title,
                pr_body: &body,
                stopped,
                trunk: &trunk,
                verify: &verify,
                transcript: here,
            }))
        }
        "fix" => {
            let failures: Vec<CheckFailure> =
                serde_json::from_value(e["failures"].clone()).expect("failures");
            let (title, body, trunk) = (s(e, "title"), s(e, "body"), s(e, "trunk"));
            let verify = verify(&e["verify"]);
            json!(fix_prompt(&FixRequest {
                workdir: here,
                failures: &failures,
                pr_title: &title,
                pr_body: &body,
                trunk: &trunk,
                verify: &verify,
                transcript: here,
            }))
        }
        "gaveUp" => json!(gave_up(&s(e, "text"))),
        "newTitle" => json!(new_title(&s(e, "text"))),
        "commitSubject" => json!(commit_subject(&s(e, "text"))),
        other => panic!("no renderer for {other}"),
    }
}

#[test]
fn the_prompt_fixtures_are_what_the_prompts_render() {
    let inputs = std::fs::read_to_string(dir().join("prompts.inputs.jsonl")).expect("inputs");
    let rendered: String = inputs
        .lines()
        .map(|line| {
            let e: Value = serde_json::from_str(line).expect("an input");
            format!("{}\n", json!({ "id": e["id"], "out": render(&e) }))
        })
        .collect();
    let path = dir().join("prompts.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &rendered).expect("write the fixtures");
        return;
    }
    let kept = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        kept == rendered,
        "{} is stale: run packages/job/test/fixtures/regenerate.sh",
        path.display()
    );
}
