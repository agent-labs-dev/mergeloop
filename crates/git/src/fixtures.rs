//! What this crate's own functions make of the fixture repositories, for the job program's port of
//! them (`packages/job/src/git/git.ts`) to be held to. Each scenario of
//! `packages/job/test/fixtures/git/ops.json` runs its steps on a clone of its repository's bundle,
//! and what each step returns, and the state it leaves, is written to `git.rust.jsonl` beside it.
//! A commit's time is the time it is made, so new commits are compared by their trees, messages,
//! authors, committers and parents, not by their ids. Regenerate with
//! `packages/job/test/fixtures/regenerate.sh`.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::{Git, RebaseStep};

fn dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../packages/job/test/fixtures/git")
}

fn plain_git(cwd: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("git");
    assert!(out.status.success(), "git {args:?}");
    String::from_utf8(out.stdout).expect("utf-8")
}

fn step(s: RebaseStep) -> Value {
    match s {
        RebaseStep::Done => json!({ "done": true }),
        RebaseStep::Conflict { commit, files } => {
            json!({ "conflict": { "commit": commit, "files": files } })
        }
    }
}

/// The commits `base..HEAD` along the first parent, and the tree and status HEAD is at.
fn state(wt: &Path, base: &str) -> Value {
    let range = format!("{base}..HEAD");
    let log = plain_git(
        wt,
        &[
            "log",
            "--first-parent",
            "--format=%H%x00%T%x00%P%x00%an <%ae>%x00%cn <%ce>%x00%B%x01",
            &range,
        ],
    );
    let fields: Vec<Vec<&str>> = log
        .split('\u{1}')
        .map(str::trim_start)
        .filter(|c| !c.is_empty())
        .map(|c| c.splitn(6, '\0').collect())
        .collect();
    // A parent made here is named by its place in the list, as its id depends on the time it
    // was made; any other by its id.
    let ids: Vec<&str> = fields.iter().map(|f| f[0]).collect();
    let commits: Vec<Value> = fields
        .iter()
        .map(|f| {
            let parents: Vec<String> = f[2]
                .split_whitespace()
                .map(|p| match ids.iter().position(|id| *id == p) {
                    Some(i) => format!("#{i}"),
                    None => p.to_owned(),
                })
                .collect();
            json!({
                "tree": f[1],
                "parents": parents,
                "author": f[3],
                "committer": f[4],
                "message": f[5].trim_end(),
            })
        })
        .collect();
    json!({
        "tree": plain_git(wt, &["rev-parse", "HEAD^{tree}"]).trim(),
        "status": plain_git(wt, &["status", "--porcelain"]),
        "commits": commits,
    })
}

async fn run(wt: &mut PathBuf, tmp: &Path, bundle: &Path, s: &[Value]) -> anyhow::Result<Value> {
    let a = |i: usize| s[i].as_str().expect("an argument");
    let git = Git;
    Ok(match a(0) {
        "checkout" => {
            git.checkout_detached(wt, a(1)).await?;
            Value::Null
        }
        "rebase" => step(
            git.rebase(wt, a(1), s.get(2).and_then(Value::as_str))
                .await?,
        ),
        "continue" => step(git.continue_resolution(wt, a(1)).await?),
        "abort" => {
            git.rebase_abort(wt).await?;
            Value::Null
        }
        "unmerged" => json!(git.unmerged_files(wt).await?),
        "untracked" => json!(git.untracked_files(wt).await?),
        "keepFix" => {
            let named = s
                .get(1)
                .map(|_| s[1..].iter().map(|f| f.as_str().unwrap().into()).collect());
            json!(git.keep_fix(wt, named).await?)
        }
        "changedFiles" => json!(git.changed_files(wt, a(1), a(2)).await?),
        "isDirty" => json!(git.is_dirty(wt).await?),
        "hasMerges" => json!(git.has_merges(wt, a(1), a(2)).await?),
        "mergesCleanly" => json!(git.merges_cleanly(wt, a(1), a(2)).await?),
        "isAncestor" => json!(git.is_ancestor(wt, a(1), a(2)).await?),
        "mergeBase" => json!(git.merge_base(wt, a(1), a(2)).await?),
        "merge" => json!(git.merge(wt, a(1), a(2)).await?),
        "commitMerge" => {
            git.commit_merge(wt, a(1), a(2)).await?;
            Value::Null
        }
        "commitMessage" => json!(git.commit_message(wt, a(1)).await?),
        "revParse" => json!(git.rev_parse(wt, a(1)).await?),
        "write" => {
            let file = wt.join(a(1));
            std::fs::create_dir_all(file.parent().expect("a file"))?;
            std::fs::write(file, a(2))?;
            Value::Null
        }
        "remove" => {
            std::fs::remove_file(wt.join(a(1)))?;
            Value::Null
        }
        "bundle" => {
            let file = tmp.join("out.bundle");
            git.create_bundle(wt, &file, a(1), a(2)).await?;
            let head = git.rev_parse(wt, a(1)).await?;
            let file = file.to_str().expect("a path");
            let heads = plain_git(wt, &["bundle", "list-heads", file]);
            let verify = plain_git(wt, &["bundle", "verify", file]);
            // The commits it needs the receiver to have: what it leaves out.
            let needs: Vec<&str> = verify
                .lines()
                .skip_while(|l| !l.starts_with("The bundle requires"))
                .skip(1)
                .take_while(|l| !l.starts_with("The bundle"))
                .map(str::trim)
                .collect();
            json!({ "heads": heads.replace(&head, "<rev>"), "requires": needs })
        }
        "diffFile" => json!(git.diff_file(wt, a(1), a(2), a(3), 3).await?),
        "showFile" => json!(git.show_file(wt, a(1), a(2)).await?),
        "commitsWith" => {
            // The agent's trailers, as `mergepatrol_core::AGENT_TRAILERS` holds them.
            let trailers: &[&str] = match s.get(3).and_then(Value::as_str) {
                Some("agent") => &[
                    "Fixed-by: mergeloop",
                    "Resolved-by: mergeloop",
                    "Fixed-by: mergepatrol",
                    "Resolved-by: mergepatrol",
                ],
                _ => &[],
            };
            json!(git.commits_with(wt, a(1), a(2), trailers).await?)
        }
        "patchOf" => {
            let files: Vec<String> = s[2..]
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            json!(git.patch_of(wt, a(1), &files).await?)
        }
        "commit" => {
            let added: Vec<String> = s[2..]
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            git.commit(wt, &added, a(1)).await?;
            Value::Null
        }
        "resetTo" => {
            git.reset_to(wt, a(1)).await?;
            Value::Null
        }
        "apply" => {
            git.apply(wt, a(1)).await?;
            Value::Null
        }
        "state" => state(wt, a(1)),
        "fetchFresh" => {
            let fresh = tmp.join("fresh");
            git.init(&fresh, bundle.to_str().expect("a path")).await?;
            let specs: Vec<&str> = s[1..].iter().filter_map(Value::as_str).collect();
            git.fetch(&fresh, "", &specs).await?;
            *wt = fresh;
            Value::Null
        }
        other => panic!("no step {other}"),
    })
}

#[tokio::test]
async fn the_git_fixtures_are_what_this_crate_makes_of_them() {
    let scenarios: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(dir().join("ops.json")).expect("ops"))
            .expect("json");
    let mut written = String::new();
    for sc in scenarios {
        let tmp = tempfile::tempdir().expect("a temp dir");
        let tmp = tmp.path().canonicalize().expect("canonical");
        let bundle = dir()
            .join("repos")
            .join(format!("{}.bundle", sc["repo"].as_str().expect("repo")));
        let mut wt = tmp.join("repo");
        plain_git(
            &tmp,
            &["clone", "-q", bundle.to_str().expect("a path"), "repo"],
        );
        let mut results = Vec::new();
        for s in sc["steps"].as_array().expect("steps") {
            let s = s.as_array().expect("a step");
            let r = match run(&mut wt, &tmp, &bundle, s).await {
                Ok(v) => v,
                Err(e) => {
                    json!({ "error": format!("{e:#}").replace(tmp.to_str().expect("a path"), "<dir>") })
                }
            };
            results.push(json!([s[0], r]));
        }
        written.push_str(&format!(
            "{}\n",
            json!({ "name": sc["name"], "steps": results })
        ));
    }
    let path = dir().join("git.rust.jsonl");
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
