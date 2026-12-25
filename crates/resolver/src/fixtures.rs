//! Test only: renders the prompt fixtures of `packages/job/test/fixtures/prompts.inputs.jsonl`
//! with this crate's own prompt functions, and holds them to `prompts.rust.jsonl`, the copy the
//! TypeScript port is tested against. A change to a prompt fails here until the copy is
//! regenerated: `MERGELOOP_WRITE_FIXTURES=1 cargo test -p mergepatrol-resolver fixtures`, which
//! `packages/job/test/fixtures/regenerate.sh` runs.

use std::path::{Path, PathBuf};

use mergepatrol_core::{Answered, CheckFailure, Depth, Finding, SentBack};
use serde_json::{Value, json};

use crate::vote::{claim, verify_prompt, vote};
use crate::{
    FixRequest, QuestionRequest, ResolveRequest, ReviewRequest, Scope, Stopped, Verify,
    VerifyRequest, answered_section, below_section, checks_section, commit_subject,
    evidence_section, fix_prompt, gave_up, last_line, new_title, panel_section, prompt,
    question_prompt, report_section, rerun_section, review_prompt, scope_section,
    sent_back_section, verify_section, withdraws,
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

/// A `Scope`'s values, which it borrows.
enum Scoped {
    Whole,
    Since(String),
    Approved(String),
    Queue(Vec<String>),
}

impl Scoped {
    fn of(v: &Value) -> Self {
        if v == "whole" {
            Scoped::Whole
        } else if let Some(at) = v.get("since") {
            Scoped::Since(at.as_str().expect("a sha").to_owned())
        } else if let Some(at) = v.get("approved") {
            Scoped::Approved(at.as_str().expect("a sha").to_owned())
        } else {
            Scoped::Queue(strings(&v["queue"]))
        }
    }

    fn scope(&self) -> Scope<'_> {
        match self {
            Scoped::Whole => Scope::Whole,
            Scoped::Since(at) => Scope::Since(at),
            Scoped::Approved(at) => Scope::Approved(at),
            Scoped::Queue(commits) => Scope::QueueCommits(commits),
        }
    }
}

fn scope_json(scope: Scope<'_>) -> Value {
    match scope {
        Scope::Whole => json!("whole"),
        Scope::Since(at) => json!({ "since": at }),
        Scope::Approved(at) => json!({ "approved": at }),
        Scope::QueueCommits(commits) => json!({ "queue": commits }),
    }
}

fn depth(e: &Value) -> Depth {
    serde_json::from_value(e["depth"].clone()).expect("a depth")
}

fn optional(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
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
        "answeredSection" => {
            let answered: Vec<Answered> =
                serde_json::from_value(e["answered"].clone()).expect("answered");
            json!(answered_section(&answered))
        }
        "sentBackSection" => {
            let sent_back: Vec<SentBack> =
                serde_json::from_value(e["sentBack"].clone()).expect("sent back");
            json!(sent_back_section(&sent_back))
        }
        "scopeSection" => json!(scope_section(Scoped::of(&e["scope"]).scope())),
        "scopeOf" => {
            let (approved, queue, reviewed) = (
                optional(&e["approved"]),
                strings(&e["queue"]),
                optional(&e["reviewed"]),
            );
            scope_json(Scope::of(approved.as_deref(), &queue, reviewed.as_deref()))
        }
        "belowSection" => json!(below_section(optional(&e["below"]).as_deref())),
        "reportSection" => json!(report_section(depth(e))),
        "evidenceSection" => json!(evidence_section(depth(e))),
        "rerunSection" => json!(rerun_section(depth(e))),
        "panelSection" => json!(panel_section(depth(e))),
        "review" => {
            let answered: Vec<Answered> =
                serde_json::from_value(e["answered"].clone()).expect("answered");
            let sent_back: Vec<SentBack> =
                serde_json::from_value(e["sentBack"].clone()).expect("sent back");
            let (base, title, body, trunk) =
                (s(e, "base"), s(e, "title"), s(e, "body"), s(e, "trunk"));
            let below = optional(&e["below"]);
            let scoped = Scoped::of(&e["scope"]);
            let verify = verify(&e["verify"]);
            json!(review_prompt(&ReviewRequest {
                workdir: here,
                base: &base,
                pr_title: &title,
                pr_body: &body,
                trunk: &trunk,
                below: below.as_deref(),
                answered: &answered,
                sent_back: &sent_back,
                verify: &verify,
                scope: scoped.scope(),
                depth: depth(e),
                transcript: here,
            }))
        }
        "question" => {
            let finding: Finding = serde_json::from_value(e["finding"].clone()).expect("finding");
            let (base, title, question) = (s(e, "base"), s(e, "title"), s(e, "question"));
            json!(question_prompt(&QuestionRequest {
                workdir: here,
                base: &base,
                pr_title: &title,
                finding: &finding,
                question: &question,
                sent_back: e["sentBack"].as_bool().expect("sentBack"),
                transcript: here,
            }))
        }
        "verify" => {
            let (base, title, claim) = (s(e, "base"), s(e, "title"), s(e, "claim"));
            json!(verify_prompt(&VerifyRequest {
                workdir: here,
                base: &base,
                pr_title: &title,
                claim: &claim,
                transcript: here,
                within: std::time::Duration::from_secs(1),
            }))
        }
        "claim" => {
            let finding: Finding = serde_json::from_value(e["finding"].clone()).expect("finding");
            json!(claim(&finding))
        }
        "lastLine" => json!(last_line(&s(e, "text"))),
        "withdraws" => json!(withdraws(&s(e, "text"))),
        "vote" => json!(vote(&s(e, "text"))),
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

/// An outcome as the TypeScript names it.
fn outcome_json(outcome: &crate::Outcome) -> Value {
    use crate::Outcome::*;
    match outcome {
        Resolved => json!({ "_tag": "Resolved" }),
        GaveUp(why) => json!({ "_tag": "GaveUp", "why": why }),
        Failed(why) => json!({ "_tag": "Failed", "why": why }),
        OverTurns(why) => json!({ "_tag": "OverTurns", "why": why }),
        TimedOut(why) => json!({ "_tag": "TimedOut", "why": why }),
        Unavailable(why) => json!({ "_tag": "Unavailable", "why": why }),
    }
}

/// What the Rust's own `claude::Run` reads of each recorded run in `agent/claude-*.jsonl`, held
/// to `agent/claude.rust.jsonl`, which the TypeScript driver is tested against.
#[test]
fn the_recorded_claude_runs_read_as_the_rust_reads_them() {
    use std::os::unix::process::ExitStatusExt;
    let agent = dir().join("agent");
    let mut names: Vec<String> = std::fs::read_dir(&agent)
        .expect("the recordings")
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with("claude-") && n.ends_with(".jsonl"))
        .collect();
    names.sort();
    let read: String = names
        .iter()
        .map(|name| {
            let text = std::fs::read_to_string(agent.join(name)).expect("a recording");
            let mut run = crate::claude::Run::default();
            for line in text.lines() {
                if let Ok(event) = serde_json::from_str::<Value>(line) {
                    run.on(&event, 10).expect("within its turns");
                }
            }
            let ended =
                crate::cli::Ended::Exited(std::process::ExitStatus::from_raw(0), String::new());
            let r = run.end(ended);
            let out = json!({
                "turns": r.turns, "cost": r.cost_usd, "text": r.text, "outcome": outcome_json(&r.outcome),
            });
            format!("{}\n", json!({ "name": name, "out": out }))
        })
        .collect();
    let path = agent.join("claude.rust.jsonl");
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

/// What the Rust's own `codex::Run` reads of each recorded run in `agent/codex-*.jsonl`, priced
/// as `gpt-6.1-sol`, held to `agent/codex.rust.jsonl`.
#[test]
fn the_recorded_codex_runs_read_as_the_rust_reads_them() {
    use std::os::unix::process::ExitStatusExt;
    let agent = dir().join("agent");
    let mut names: Vec<String> = std::fs::read_dir(&agent)
        .expect("the recordings")
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with("codex-") && n.ends_with(".jsonl"))
        .collect();
    names.sort();
    let read: String = names
        .iter()
        .map(|name| {
            let text = std::fs::read_to_string(agent.join(name)).expect("a recording");
            let mut run = crate::codex::Run::default();
            for line in text.lines() {
                if let Ok(event) = serde_json::from_str::<Value>(line) {
                    run.on(&event, 10).expect("within its turns");
                }
            }
            let ended =
                crate::cli::Ended::Exited(std::process::ExitStatus::from_raw(0), String::new());
            let r = run.end(ended, Some("gpt-6.1-sol"));
            let out = json!({
                "turns": r.turns, "cost": r.cost_usd, "text": r.text, "outcome": outcome_json(&r.outcome),
            });
            format!("{}\n", json!({ "name": name, "out": out }))
        })
        .collect();
    let path = agent.join("codex.rust.jsonl");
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
