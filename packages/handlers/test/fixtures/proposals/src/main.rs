//! Reads cases, one JSON object a line, and writes each back with `rust`: what the Rust's own code
//! makes of it. A `config` case is a `propose_repo_config`: the request's settings over the
//! workspace's defaults, the file on the default branch, the open PR's. A `rewrite` case is
//! `update_repo`'s settings half: the file on the default branch and the open PR's. A `skill` case
//! is a skill's copies and its old ones. Each proposal is whatever the code handed `propose_file`.
mod web;

use std::cell::RefCell;
use std::future::Future;
use std::io::{BufRead, Write};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use mergepatrol_core::{ConfigPath, RepoName, RepoSettings};
use serde_json::{Value, json};

use crate::web::{
    ConfigUpdate, RepoSettingsView, SKILL_DIRS, SkillStateView, SkillView, config_pr,
    config_update, dequeues_first, propose_rewrite, propose_skill, settings_list, skill_lookups,
    skill_plan,
};

/// The `anyhow` the copied code names: only its `Result`.
pub(crate) mod anyhow {
    pub type Result<T> = std::result::Result<T, String>;
}

/// What the copied code reaches GitHub through: an installation that keeps the proposal.
pub(crate) mod mock {
    use std::cell::RefCell;

    use mergepatrol_core::RepoName;

    #[allow(dead_code)]
    pub struct BranchFile {
        pub branch: String,
        pub sha: String,
        pub text: Option<String>,
    }

    pub struct PullRef {
        pub number: u64,
        pub url: String,
    }

    pub struct Proposal<'a> {
        pub base: &'a BranchFile,
        pub files: &'a [(&'a str, &'a str)],
        pub removed: &'a [&'a str],
        pub branch: &'a str,
        pub title: &'a str,
        pub body: &'a str,
    }

    #[derive(Default)]
    pub struct Installation {
        pub proposed: RefCell<Option<serde_json::Value>>,
    }

    impl Installation {
        pub async fn propose_file(
            &self,
            _repo: &RepoName,
            p: Proposal<'_>,
        ) -> crate::anyhow::Result<PullRef> {
            *self.proposed.borrow_mut() = Some(serde_json::json!({
                "base": p.base.branch,
                "files": p.files,
                "removed": p.removed,
                "branch": p.branch,
                "title": p.title,
                "body": p.body,
            }));
            Ok(PullRef {
                number: 1,
                url: "u".into(),
            })
        }
    }
}

/// The copied code's futures wait on nothing: one poll ends them.
fn now<F: Future>(f: F) -> F::Output {
    let mut f = pin!(f);
    match f.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(out) => out,
        Poll::Pending => panic!("a fixture's future waited"),
    }
}

fn at_of(v: &Value) -> ConfigPath {
    match v.as_str() {
        Some("legacy") => ConfigPath::Legacy,
        _ => ConfigPath::Current,
    }
}

fn text_of(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn update_name(u: ConfigUpdate) -> &'static str {
    match u {
        ConfigUpdate::Current => "current",
        ConfigUpdate::Propose => "propose",
        ConfigUpdate::Queue => "queue",
        ConfigUpdate::Leave => "leave",
        ConfigUpdate::KeepComments => "keepComments",
    }
}

fn config(case: &Value) -> Value {
    let view: RepoSettingsView = match serde_json::from_str(case["form"].as_str().unwrap()) {
        Ok(v) => v,
        Err(e) => return json!({ "form_error": e.to_string() }),
    };
    let settings = RepoSettings::from(view);
    let at = at_of(&case["at"]);
    let defaults: RepoSettings = serde_json::from_value(case["defaults"].clone()).unwrap();
    let defaults = at.inherit(&defaults);
    let base = text_of(&case["base"]);
    let on_branch = text_of(&case["on_branch"]);
    let branch = case["branch"].as_str().unwrap();
    let skills: Vec<String> = serde_json::from_value(case["skills"].clone()).unwrap();
    let content = settings.to_yaml(&defaults);
    let loses_comments = [base.as_deref(), on_branch.as_deref()]
        .into_iter()
        .flatten()
        .any(|t| settings.loses_comments_of(t, &defaults));
    let (title, body) = config_pr(&settings, at, base.is_some(), branch, &skills);
    json!({
        "check": settings.check().err(),
        "settings": settings,
        "content": content,
        "same": base.as_deref() == Some(content.as_str()),
        "loses_comments": loses_comments,
        "dequeues_first": dequeues_first(loses_comments, base.as_deref(), &defaults),
        "title": title,
        "body": body,
        "list": settings_list(&settings),
    })
}

fn rewrite(case: &Value) -> Value {
    let at = at_of(&case["at"]);
    let defaults: RepoSettings = serde_json::from_value(case["defaults"].clone()).unwrap();
    let defaults = at.inherit(&defaults);
    let text = case["text"].as_str().unwrap();
    let settings = match RepoSettings::from_file_at(at, Some(text), &defaults) {
        Ok(s) => s,
        Err(e) => return json!({ "error": e }),
    };
    let open: Option<Option<String>> = match &case["open"] {
        Value::Null => None,
        v => Some(v["text"].as_str().map(str::to_owned)),
    };
    let update = config_update(&settings, text, open.as_ref().map(Option::as_deref), &defaults);
    let gh = mock::Installation::default();
    let base = mock::BranchFile {
        branch: "main".into(),
        sha: "s".into(),
        text: Some(text.into()),
    };
    let repo = RepoName::parse("o/r").unwrap();
    now(propose_rewrite(&gh, &repo, &settings, &defaults, at, &base, text)).unwrap();
    json!({
        "update": update_name(update),
        "loses_comments": settings.loses_comments_of(text, &defaults),
        "proposal": gh.proposed.borrow().clone(),
    })
}

fn skill(case: &Value) -> Value {
    let copies: Vec<(String, Option<String>)> =
        serde_json::from_value(case["copies"].clone()).unwrap();
    let legacy: Vec<String> = serde_json::from_value(case["legacy"].clone()).unwrap();
    let (state, paths) = skill_plan(&copies, &legacy);
    let view = SkillView {
        state,
        paths,
        legacy,
        default_branch: case["branch"].as_str().unwrap().into(),
        pull_request: None,
        pull_request_current: false,
    };
    let base = mock::BranchFile {
        branch: view.default_branch.clone(),
        sha: "s".into(),
        text: None,
    };
    let gh = mock::Installation::default();
    let repo = RepoName::parse("o/r").unwrap();
    let proposed = match view.state {
        SkillStateView::Current => Value::Null,
        _ => {
            now(propose_skill(&gh, &repo, &view, &base)).unwrap();
            gh.proposed.borrow().clone().unwrap()
        }
    };
    json!({
        "state": view.state,
        "paths": view.paths,
        "proposal": proposed,
    })
}

fn main() {
    let lookups: Vec<_> = SKILL_DIRS.iter().map(|d| skill_lookups(d).to_vec()).collect();
    let out = RefCell::new(std::io::stdout());
    writeln!(out.borrow_mut(), "{}", json!({ "kind": "lookups", "rust": lookups })).unwrap();
    for line in std::io::stdin().lock().lines() {
        let line = line.unwrap();
        if line.trim().is_empty() {
            continue;
        }
        let mut case: serde_json::Map<String, Value> = serde_json::from_str(&line).unwrap();
        let value = Value::Object(case.clone());
        let rust = match case["kind"].as_str().unwrap() {
            "config" => config(&value),
            "rewrite" => rewrite(&value),
            "skill" => skill(&value),
            k => panic!("no kind {k}"),
        };
        case.insert("rust".into(), rust);
        writeln!(out.borrow_mut(), "{}", Value::Object(case)).unwrap();
    }
}
