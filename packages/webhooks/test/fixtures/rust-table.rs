// The Rust's answers for `packages/webhooks/test/fixtures/table-cases.json`: what
// `crates/web/src/webhook.rs` does with each delivery, its functions copied verbatim below.
// Run: cargo run --offline -- table-cases.json > rust-table.json
use serde_json::{Value, json};

pub const BRANCH_RULES: &str = "rules:";
#[derive(Debug, Clone, PartialEq, Eq)]
enum Change { Repo, Pr(u64), Value(String), ValuesUnder(String) }
type PrNumber = u64;
#[derive(Clone, Copy)]
enum ConfigPath { Current, Legacy }
impl ConfigPath {
    const ALL: [Self; 2] = [Self::Current, Self::Legacy];
    fn path(self) -> &'static str {
        match self { Self::Current => ".mergeloop/mergeloop.yml", Self::Legacy => ".mergepatrol/mergepatrol.yml" }
    }
}
fn repo_parse(s: &str) -> Option<String> {
    let (owner, name) = s.split_once('/')?;
    if owner.is_empty() || name.is_empty() || name.contains('/') { return None; }
    Some(s.to_owned())
}

// ---- verbatim from crates/web/src/webhook.rs ----
fn labeled(payload: &Value) -> Option<(PrNumber, &str)> {
    let pr = &payload["pull_request"];
    if payload["action"] != "labeled" || pr["state"] != "open" {
        return None;
    }
    Some((pr["number"].as_u64()?, payload["label"]["name"].as_str()?))
}

fn pushed(payload: &Value) -> Option<(PrNumber, &str)> {
    if payload["action"] != "synchronize" {
        return None;
    }
    let pr = &payload["pull_request"];
    Some((pr["number"].as_u64()?, pr["head"]["sha"].as_str()?))
}

fn changed(event: Option<&str>, payload: &Value) -> Vec<Change> {
    let value = |kind: &str, of: &Value| of.as_str().map(|v| Change::Value(format!("{kind}:{v}")));
    let pr = &payload["pull_request"];
    let changes = match event {
        Some("push") => {
            let branch = payload["ref"]
                .as_str()
                .and_then(|r| r.strip_prefix("refs/heads/"));
            let default = payload["repository"]["default_branch"].as_str();
            let trunk = branch.is_some() && branch == default;
            vec![
                branch.map(|b| Change::Value(format!("ref:{b}"))),
                trunk.then_some(Change::Repo),
            ]
        }
        Some("pull_request") => {
            let number = pr["number"].as_u64();
            vec![
                number.map(Change::Pr),
                number.map(|n| Change::Value(format!("pull:{n}"))),
                Some(Change::ValuesUnder("stack:".into())),
            ]
        }
        Some("pull_request_review" | "pull_request_review_thread") => {
            vec![pr["number"].as_u64().map(Change::Pr)]
        }
        Some("check_run") => vec![value("checks", &payload["check_run"]["head_sha"])],
        Some("status") => vec![value("checks", &payload["sha"])],
        Some("check_suite") => {
            let suite = &payload["check_suite"];
            let mut changes = vec![
                value("checks", &suite["head_sha"]),
                value("approval", &suite["head_sha"]),
            ];
            if payload["action"] == "completed" {
                let prs = suite["pull_requests"].as_array().into_iter().flatten();
                changes.extend(prs.map(|p| p["number"].as_u64().map(Change::Pr)));
            }
            changes
        }
        Some("workflow_run") => vec![value("approval", &payload["workflow_run"]["head_sha"])],
        Some("repository") => vec![
            matches!(
                payload["action"].as_str(),
                Some("edited" | "privatized" | "publicized")
            )
            .then_some(Change::Repo),
        ],
        Some("branch_protection_rule" | "repository_ruleset") => vec![
            Some(Change::ValuesUnder(BRANCH_RULES.into())),
            Some(Change::Repo),
        ],
        _ => vec![],
    };
    changes.into_iter().flatten().collect()
}

fn config_after_push(payload: &Value) -> Option<bool> {
    let default = payload["repository"]["default_branch"].as_str()?;
    if payload["ref"].as_str()? != format!("refs/heads/{default}") {
        return None;
    }
    let commits = payload["commits"].as_array()?;
    let has = |commit: &Value, list: &str, path: &str| {
        commit[list]
            .as_array()
            .is_some_and(|files| files.iter().any(|f| f == path))
    };
    let after: Vec<Option<bool>> = ConfigPath::ALL
        .iter()
        .map(|at| {
            commits.iter().rev().find_map(|c| {
                if has(c, "added", at.path()) || has(c, "modified", at.path()) {
                    Some(true)
                } else if has(c, "removed", at.path()) {
                    Some(false)
                } else {
                    None
                }
            })
        })
        .collect();
    if after.contains(&Some(true)) {
        Some(true)
    } else if after.iter().all(|a| *a == Some(false)) {
        Some(false)
    } else {
        None
    }
}

fn fork_labeled(payload: &Value) -> Option<(u64, &str, &str)> {
    if payload["action"].as_str()? != "labeled" {
        return None;
    }
    let pr = &payload["pull_request"];
    if pr["head"]["repo"]["full_name"] == payload["repository"]["full_name"] {
        return None;
    }
    Some((
        pr["number"].as_u64()?,
        payload["label"]["name"].as_str()?,
        pr["head"]["sha"].as_str()?,
    ))
}
// ---- end verbatim ----

fn change_json(c: &Change) -> Value {
    match c {
        Change::Repo => json!({"kind": "repo"}),
        Change::Pr(n) => json!({"kind": "pr", "number": n}),
        Change::Value(k) => json!({"kind": "value", "key": k}),
        Change::ValuesUnder(p) => json!({"kind": "values_under", "prefix": p}),
    }
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn main() {
    let path = std::env::args().nth(1).unwrap();
    let cases: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut out = Vec::new();
    for case in cases {
        let body: Vec<u8> = match case["bodyHex"].as_str() {
            Some(h) => hex(h),
            None => case["body"].as_str().unwrap().as_bytes().to_vec(),
        };
        let event = case["event"].as_str();
        let name = case["name"].clone();
        let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
            out.push(json!({"name": name, "json": false}));
            continue;
        };
        // As `receive`: the rest only for a delivery naming an installation and a repository.
        let installation = payload["installation"]["id"].as_u64();
        let repo = payload["repository"]["full_name"].as_str().and_then(repo_parse);
        let names = installation.is_some() && repo.is_some();
        let queue = names && event != Some("issues");
        let pr_event = queue && event == Some("pull_request");
        out.push(json!({
            "name": name,
            "json": true,
            "installation": installation,
            "repo": repo,
            "queue": queue,
            "changes": if queue { changed(event, &payload).iter().map(change_json).collect::<Vec<_>>() } else { vec![] },
            "hasConfig": if queue && event == Some("push") { config_after_push(&payload) } else { None },
            "pushed": if pr_event { pushed(&payload).map(|(n, h)| json!({"number": n, "head": h})) } else { None },
            "labeled": if pr_event { labeled(&payload).map(|(n, l)| json!({"number": n, "label": l})) } else { None },
            "forkLabeled": if pr_event { fork_labeled(&payload).map(|(n, l, h)| json!({"number": n, "label": l, "head": h})) } else { None },
        }));
    }
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
