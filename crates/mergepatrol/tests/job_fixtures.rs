//! What the Rust job leaves for each scenario of `packages/job/test/fixtures/job/scenarios.json`:
//! the real `mergepatrol job` binary, given the scenario's spec on stdin and run on its fixture
//! repository with the commit time fixed, so that its commits have the same ids each time. It
//! writes the result file whole, a review's or an answer's file whole where there is one, and what
//! the bundle holds to `job.rust.jsonl` beside them, for the job program's port to be held to.
//! Regenerate with `packages/job/test/fixtures/regenerate.sh`.

#![cfg(test)]

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

/// The time of every commit a job makes here.
const COMMIT_TIME: &str = "1700500000 +0000";

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/job/test/fixtures")
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).expect("utf-8")
}

/// The spec of a scenario: the base spec with its fields, a branch named by the fixture's commit.
fn spec(repos: &Value, sc: &Value, origin: &Path) -> Value {
    let commits = &repos[sc["repo"].as_str().expect("repo")];
    let at = |v: &Value| match v.as_str() {
        Some(name) if commits.get(name).is_some() => commits[name].clone(),
        _ => v.clone(),
    };
    let mut spec = json!({
        "repo": "o/r",
        "clone_url": origin.to_str().expect("a path"),
        "token": "",
        "head_ref": "refs/heads/pr",
        "head_sha": commits["pr"],
        "trunk": "main",
        "trunk_sha": commits["main"],
        "base_ref": null,
        "upstream": null,
        "pr_title": "t",
        "pr_body": "",
        "verify": [],
        "leave_conflicts": false,
        "resolver": {
            "provider": "anthropic",
            "model": "claude-opus-5-5",
            "effort": "medium",
            "timeout_secs": 60,
            "max_turns": 5,
            "api": null,
            "settings_url": "https://mergeloop.test/acme/settings",
        },
        "task": { "type": "rebase" },
        "update": "rebase",
    });
    for (k, v) in sc["spec"].as_object().expect("spec") {
        match k.as_str() {
            "provider" | "settings_url" | "api" | "model" | "timeout_secs" | "max_turns" => {
                spec["resolver"][k] = v.clone();
            }
            "trunk_sha" | "upstream" | "head_sha" => spec[k] = at(v),
            _ => spec[k] = v.clone(),
        }
    }
    spec
}

/// What a bundle holds: its heads, the commits it needs, and its commits on top of them.
fn bundle(tmp: &Path, fixture: &Path, file: &Path) -> Value {
    let file = file.to_str().expect("a path");
    let check = tmp.join("check");
    git(
        tmp,
        &["clone", "-q", fixture.to_str().expect("a path"), "check"],
    );
    git(
        &check,
        &["fetch", "-q", file, "+refs/heads/result:refs/result"],
    );
    let verify = git(&check, &["bundle", "verify", file]);
    let requires: Vec<&str> = verify
        .lines()
        .skip_while(|l| !l.starts_with("The bundle requires"))
        .skip(1)
        .take_while(|l| !l.starts_with("The bundle"))
        .map(str::trim)
        .collect();
    let log = git(
        &check,
        &[
            "log",
            "--format=%H %T %P%x00%an <%ae> %ad%x00%cn <%ce> %cd%x00%B%x01",
            "--date=raw",
            "refs/result",
            &format!("^{}", requires.first().copied().unwrap_or("HEAD")),
        ],
    );
    json!({
        "heads": git(&check, &["bundle", "list-heads", file]),
        "requires": requires,
        "commits": log.split('\u{1}').map(str::trim_start).filter(|c| !c.is_empty()).collect::<Vec<_>>(),
    })
}

#[test]
#[ignore = "flaky on CI: fails about one run in three on an unchanged tree; quarantined; regenerate.sh still runs it"]
fn the_job_fixtures_are_what_the_rust_job_leaves() {
    let read = |p: &str| -> Value {
        serde_json::from_str(&std::fs::read_to_string(fixtures().join(p)).expect(p)).expect("json")
    };
    let repos = read("git/repos.json");
    let scenarios = read("job/scenarios.json");
    let mut written = String::new();
    let git_path = String::from_utf8(
        Command::new("sh")
            .args(["-c", "command -v git"])
            .output()
            .expect("which git")
            .stdout,
    )
    .expect("a path");
    let git_path = git_path.trim();
    for sc in scenarios.as_array().expect("scenarios") {
        let tmp = tempfile::tempdir().expect("a temp dir");
        let tmp = tmp.path().canonicalize().expect("canonical");
        let fixture = fixtures()
            .join("git/repos")
            .join(format!("{}.bundle", sc["repo"].as_str().expect("repo")));
        // Served as GitHub serves it: a fetch gets what its refspecs reach, not every object.
        git(
            &tmp,
            &[
                "clone",
                "-q",
                "--mirror",
                fixture.to_str().expect("a path"),
                "origin.git",
            ],
        );
        let origin = tmp.join("origin.git");
        let out = tmp.join("out");
        // The scenario's agent, a fake CLI, and git, on a PATH with no real agent on it.
        let bin = tmp.join("bin");
        std::fs::create_dir(&bin).expect("bin");
        std::os::unix::fs::symlink(git_path, bin.join("git")).expect("git on PATH");
        if let Some(script) = sc["agent"].as_str() {
            let cli = bin.join(sc["cli"].as_str().unwrap_or("claude"));
            let body = script.replace("$BIN", bin.to_str().expect("a path"));
            std::fs::write(&cli, format!("#!/bin/sh\n{body}")).expect("the fake agent");
            std::process::Command::new("chmod")
                .args(["+x"])
                .arg(&cli)
                .status()
                .expect("chmod");
        }
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let mut job = Command::new(env!("CARGO_BIN_EXE_mergepatrol"))
            .env("PATH", path)
            .args(["job", "--out", out.to_str().expect("a path")])
            .env("GIT_AUTHOR_DATE", COMMIT_TIME)
            .env("GIT_COMMITTER_DATE", COMMIT_TIME)
            .env("HOME", &tmp)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("the job");
        let spec = spec(&repos, sc, &origin);
        job.stdin
            .take()
            .expect("stdin")
            .write_all(spec.to_string().as_bytes())
            .expect("the spec");
        assert!(job.wait().expect("the job").success());
        let result = std::fs::read_to_string(out.join("result.json")).expect("a result");
        let bundled = out.join("result.bundle");
        let bundle = bundled.exists().then(|| bundle(&tmp, &fixture, &bundled));
        let mut entry = json!({ "name": sc["name"], "result": result, "bundle": bundle });
        // A review's file, whole: only where the job wrote one. An answer's the same.
        if let Ok(review) = std::fs::read_to_string(out.join("review.json")) {
            entry["review"] = json!(review);
        }
        if let Ok(answer) = std::fs::read_to_string(out.join("answer.md")) {
            entry["answer"] = json!(answer);
        }
        written.push_str(&format!("{entry}\n"));
    }
    let path = fixtures().join("job/job.rust.jsonl");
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
