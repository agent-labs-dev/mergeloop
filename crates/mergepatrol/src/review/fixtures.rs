//! Test only: renders the texts of `packages/review/test/fixtures/texts.inputs.jsonl` with the
//! review's own functions, and holds what they make to `texts.rust.jsonl`, the copy the
//! TypeScript port is held to, byte for byte. A change fails here until the copy is regenerated:
//! `packages/review/test/fixtures/regenerate.sh`.

use std::path::{Path, PathBuf};

use mergepatrol_core::{Budget, Judged, RanOut, RepoName, ReviewStatus};
use mergepatrol_github::PullRequest;
use mergepatrol_store::{ReviewDone, ReviewRecord};
use serde_json::{Value, json};

use super::{Spent, answer_body, carried, ended, refused, review_body, still_holds, thread_body};

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/review/test/fixtures")
}

fn str_of<'a>(e: &'a Value, key: &str) -> &'a str {
    e[key].as_str().unwrap_or_else(|| panic!("{key}"))
}

fn of<T: serde::de::DeserializeOwned>(v: &Value) -> T {
    serde_json::from_value(v.clone()).expect("an input of the Rust's own shape")
}

fn done(v: &Value, status: ReviewStatus) -> ReviewDone {
    ReviewDone {
        status,
        error: v["error"].as_str().map(str::to_owned),
        refused: v["refused"].as_bool().expect("refused"),
        ran_out: of::<Option<RanOut>>(&v["ran_out"]),
        summary: str_of(v, "summary").to_owned(),
        findings: of::<Vec<Judged>>(&v["findings"]),
        asked: of::<Vec<String>>(&v["asked"]),
    }
}

/// An earlier review, as `carried` reads one: its head and the limit it reached.
fn earlier(v: &Value) -> ReviewRecord {
    ReviewRecord {
        id: 1,
        installation_id: 1,
        repo: RepoName::parse("o/r").expect("a repo"),
        number: 7,
        head_sha: str_of(v, "head_sha").to_owned(),
        since_head: None,
        diff_id: None,
        status: ReviewStatus::Failed,
        claim: 0,
        error: None,
        refused: false,
        ran_out: of::<Option<RanOut>>(&v["ran_out"]),
        attempts: 0,
        summary: String::new(),
        findings: Vec::new(),
        asked: Vec::new(),
        answers: Default::default(),
        answered_by: None,
        note: String::new(),
        questions: Vec::new(),
        waited_secs: None,
        created_at: String::new(),
        updated_at: String::new(),
    }
}

fn pr(fork: bool, changed: u64) -> PullRequest {
    of(&json!({
        "number": 1, "state": "OPEN", "title": "t", "body": "", "isDraft": false,
        "isCrossRepository": fork, "reviewDecision": null, "baseRefName": "main",
        "headRefName": "b", "headRefOid": "h", "stack": null,
        "labels": { "nodes": [] }, "files": { "nodes": [] },
        "url": "u", "createdAt": "c", "additions": 0, "deletions": 0,
        "changedFiles": changed, "author": null, "latestOpinionatedReviews": { "nodes": [] },
        "reviewRequests": { "nodes": [] }, "commits": { "nodes": [] },
    }))
}

/// What the Rust renders of one input.
fn render(e: &Value) -> Value {
    match str_of(e, "fn") {
        "thread_body" => json!(thread_body(&of(&e["finding"]), str_of(e, "head"))),
        "still_holds" => json!(still_holds(&of(&e["finding"]), str_of(e, "head"))),
        "review_body" => {
            let repo = RepoName::parse(str_of(e, "repo")).expect("a repo");
            let number = e["number"].as_u64().expect("a number");
            let d = done(&e["done"], ReviewStatus::Approved);
            json!(review_body(str_of(e, "mention"), &repo, number, &d))
        }
        "answer_body" => {
            let answer = match e["answer"].get("ok") {
                Some(ok) => Ok(ok.as_str().expect("ok").to_owned()),
                None => Err(str_of(&e["answer"], "err").to_owned()),
            };
            json!(answer_body(
                &answer,
                e["withdrew"].as_bool().expect("withdrew")
            ))
        }
        "ended" => {
            let status: ReviewStatus = of(&e["status"]);
            let (kind, message) = ended(&done(&e["done"], status));
            json!({ "kind": kind, "message": message })
        }
        "ran_out" => json!(of::<RanOut>(&e["ran_out"]).to_string()),
        // As a run that reached a limit says why (`Reviewing::run`).
        "reached" => {
            let ran_out: RanOut = of(&e["ran_out"]);
            let spent = Spent {
                why: format!("{ran_out}: {}", str_of(e, "why")),
                ran_out,
            };
            json!(spent.to_string())
        }
        "carried" => {
            let earlier: Vec<ReviewRecord> = e["earlier"]
                .as_array()
                .expect("earlier")
                .iter()
                .map(earlier)
                .collect();
            let budget: Budget = of(&e["budget"]);
            json!(carried(&earlier, &budget).map(|s| s.to_string()))
        }
        "refused" => {
            let changed = e["changed"].as_u64().expect("changed");
            json!(refused(
                &pr(e["fork"].as_bool().expect("fork"), changed),
                changed
            ))
        }
        other => panic!("no text {other}"),
    }
}

#[test]
fn the_text_fixtures_are_what_the_review_writes() {
    let inputs = std::fs::read_to_string(dir().join("texts.inputs.jsonl")).expect("inputs");
    let rendered: String = inputs
        .lines()
        .map(|line| {
            let e: Value = serde_json::from_str(line).expect("an input");
            format!("{}\n", json!({ "id": e["id"], "out": render(&e) }))
        })
        .collect();
    let path = dir().join("texts.rust.jsonl");
    if std::env::var_os("MERGELOOP_WRITE_FIXTURES").is_some() {
        std::fs::write(&path, &rendered).expect("write the fixtures");
        return;
    }
    let kept = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        kept == rendered,
        "{} is stale: run packages/review/test/fixtures/regenerate.sh",
        path.display()
    );
}
