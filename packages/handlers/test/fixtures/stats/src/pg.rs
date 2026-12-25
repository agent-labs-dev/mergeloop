//! What Postgres answers `crates/store`'s statistics with (`store.sql.txt`), over a history's
//! rows, for installation 1. Each function is its SQL, step by step:
//!
//! - `now()` is the history's `now`; `at > now() - make_interval(days => d)` is
//!   `at > now - d days`, in milliseconds, as the rows' times are.
//! - `extract(epoch FROM at - enqueued_at)::FLOAT8` is the exact decimal of the milliseconds
//!   over 1000, rounded once: `(at - enqueued_at) as f64 / 1000.0`, a correctly rounded quotient
//!   of two exact integers. An aggregate skips a NULL.
//! - `percentile_cont(p)` is `percentile_cont_final_common`: the values sorted, rows
//!   `floor(p (n - 1))` and `ceil(p (n - 1))`, and `float8_lerp`, `lo + (pos - floor) (hi - lo)`.
//! - `avg(float8)` is `float8_accum`'s `Sx / N`, `Sx` summed one value at a time in the order the
//!   rows reach it. Postgres promises no order; here, the order the rows were written (id).
//! - `ORDER BY repo` and `ORDER BY login` are by ASCII case set aside, then bytes: as
//!   production's `en_US` collation sets case aside. It sets punctuation aside at first too,
//!   which this does not, as the port does not: `a-c` sorts before `ab` here, after there.
//! - Repos are named as each row names them; `repo = ANY($within)` compares exactly.
use std::collections::BTreeMap;

use mergepatrol_core::{Bar, Finding, Judged, Kind, Person, RepoName, ReviewStatus, Spend, Step};
use serde::Deserialize;

const DAY: i64 = 24 * 60 * 60 * 1000;

#[derive(Deserialize)]
pub struct Exit {
    pub installation: u64,
    pub repo: String,
    pub pr: u64,
    pub outcome: String,
    pub author: Option<Person>,
    pub enqueued_at: Option<i64>,
    pub at: i64,
    pub steps: Option<BTreeMap<String, f64>>,
}

#[derive(Deserialize)]
pub struct Event {
    pub installation: u64,
    pub repo: String,
    pub pr: u64,
    pub kind: String,
    pub message: String,
    pub at: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingFact {
    pub id: String,
    pub confidence: u8,
    pub lean: String,
    pub asked: bool,
    pub sent_back: bool,
    pub withdrawn: bool,
    pub outcome: Option<String>,
}

#[derive(Deserialize)]
pub struct Review {
    pub installation: u64,
    pub repo: String,
    pub id: i64,
    pub number: u64,
    pub status: String,
    pub answered: bool,
    pub waited_secs: Option<u32>,
    pub findings: Vec<FindingFact>,
    pub created_at: i64,
}

#[derive(Deserialize)]
pub struct History {
    pub name: String,
    pub now: i64,
    pub readable: Vec<String>,
    pub exits: Vec<Exit>,
    pub events: Vec<Event>,
    pub reviews: Vec<Review>,
    pub queries: Vec<Query>,
}

#[derive(Deserialize)]
pub struct Query {
    pub days: u32,
    pub repo: Option<String>,
    pub author: Option<String>,
}

/// `crates/store`'s `ExitStats`.
pub struct ExitStats {
    pub repo: Option<String>,
    pub merged: u64,
    pub ejected: u64,
    pub removed: u64,
    pub p50_secs: Option<f64>,
    pub p95_secs: Option<f64>,
}

/// `crates/store`'s `DeveloperStats`.
pub struct DeveloperStats {
    pub author: Person,
    pub merged: u64,
    pub ejected: u64,
    pub removed: u64,
    pub p50_secs: Option<f64>,
    pub p95_secs: Option<f64>,
}

/// `crates/store`'s `StepStats`.
pub struct StepStats {
    pub step: Step,
    pub mean_secs: f64,
    pub p50_secs: f64,
    pub p95_secs: f64,
}

/// What `review_stats` reads of `crates/store`'s `ReviewRecord`.
pub struct ReviewRecord {
    pub id: i64,
    pub repo: RepoName,
    pub number: u64,
    pub status: ReviewStatus,
    pub findings: Vec<Judged>,
    pub answered_by: Option<String>,
    pub waited_secs: Option<u32>,
}

/// `crates/store`'s `Slice`, with the repo as its name.
#[derive(Clone, Copy)]
pub struct Slice<'a> {
    pub repo: Option<&'a str>,
    pub within: Option<&'a [String]>,
    pub author: Option<&'a str>,
}

fn login(e: &Exit) -> Option<&str> {
    e.author.as_ref().map(|p| p.login.as_str())
}

/// `installation_id = $1 AND (repo) AND (author) AND (within)`, for an exit.
fn sliced(e: &Exit, s: Slice) -> bool {
    e.installation == 1
        && s.repo.is_none_or(|r| e.repo == r)
        && s.author.is_none_or(|a| login(e) == Some(a))
        && s.within.is_none_or(|w| w.iter().any(|n| *n == e.repo))
}

fn duration(e: &Exit) -> Option<f64> {
    e.enqueued_at.map(|q| (e.at - q) as f64 / 1000.0)
}

/// `percentile_cont(p) WITHIN GROUP (ORDER BY v)`, NULLs skipped: `None` of no value.
pub fn percentile_cont(values: &[f64], p: f64) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    let pos = p * (v.len() - 1) as f64;
    let first = pos.floor();
    let second = pos.ceil();
    let lo = v[first as usize];
    if second > first {
        let hi = v[second as usize];
        Some(lo + (pos - first) * (hi - lo))
    } else {
        Some(lo)
    }
}

/// The sum of `values` exactly, rounded once: what no float sum in either database promises, the
/// yardstick the two are measured against. Each value is a whole number of 2^-80ths (a cost of
/// cents, a time of milliseconds, each as its nearest double), summed as integers.
pub fn exact_sum(values: &[f64]) -> f64 {
    const SCALE: f64 = (1u128 << 80) as f64;
    let mut sum: i128 = 0;
    for v in values {
        let scaled = v * SCALE;
        assert!(scaled.fract() == 0.0 && scaled.abs() < 2f64.powi(110), "{v} is not exact");
        sum += scaled as i128;
    }
    sum as f64 / SCALE
}

/// `avg` from the exact sum: the mean if Postgres summed exactly.
pub fn exact_avg(values: &[f64]) -> f64 {
    exact_sum(values) / values.len() as f64
}

/// Each step's values, as `step_stats` groups them: for the exact means.
pub fn step_values(h: &History, s: Slice, days: u32) -> BTreeMap<Step, Vec<f64>> {
    let mut by: BTreeMap<Step, Vec<f64>> = BTreeMap::new();
    for e in h.exits.iter().filter(|e| sliced(e, s)) {
        if e.outcome != "merged" || e.at <= h.now - days as i64 * DAY {
            continue;
        }
        for (k, v) in e.steps.iter().flatten() {
            if let Some(step) = Step::parse(k) {
                by.entry(step).or_default().push(*v);
            }
        }
    }
    by
}

/// `avg(v::FLOAT8)`: `Sx / N`, summed in the order given.
fn avg(values: &[f64]) -> f64 {
    let mut sx = 0.0;
    for v in values {
        sx += v;
    }
    sx / values.len() as f64
}

/// The counts and percentiles of a group of exits, as each statistic's SELECT has them.
fn counts(of: &[&Exit]) -> (u64, u64, u64, Option<f64>, Option<f64>) {
    let n = |f: &dyn Fn(&str) -> bool| of.iter().filter(|e| f(&e.outcome)).count() as u64;
    let durations: Vec<f64> = of
        .iter()
        .filter(|e| e.outcome == "merged")
        .filter_map(|e| duration(e))
        .collect();
    (
        n(&|o| o == "merged"),
        n(&|o| o == "ejected"),
        n(&|o| ["dequeued", "cancelled", "merged-outside"].contains(&o)),
        percentile_cont(&durations, 0.5),
        percentile_cont(&durations, 0.95),
    )
}

/// `ORDER BY name` as production's collation has it, case aside, then bytes.
fn by_name(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_ascii_lowercase()
        .cmp(&b.to_ascii_lowercase())
        .then_with(|| a.cmp(b))
}

/// `exit_stats`: `GROUP BY GROUPING SETS ((repo), ()) ORDER BY repo NULLS LAST`.
pub fn exit_stats(h: &History, s: Slice, from_days: u32, to_days: u32) -> Vec<ExitStats> {
    let rows: Vec<&Exit> = h
        .exits
        .iter()
        .filter(|e| sliced(e, s))
        .filter(|e| e.at > h.now - from_days as i64 * DAY && e.at <= h.now - to_days as i64 * DAY)
        .collect();
    let mut by: BTreeMap<&str, Vec<&Exit>> = BTreeMap::new();
    for e in &rows {
        by.entry(e.repo.as_str()).or_default().push(e);
    }
    let stats = |repo: Option<String>, of: &[&Exit]| {
        let (merged, ejected, removed, p50, p95) = counts(of);
        ExitStats {
            repo,
            merged,
            ejected,
            removed,
            p50_secs: p50,
            p95_secs: p95,
        }
    };
    let mut out: Vec<ExitStats> = by
        .iter()
        .map(|(repo, of)| stats(Some((*repo).to_owned()), of))
        .collect();
    out.sort_by(|a, b| by_name(a.repo.as_deref().unwrap(), b.repo.as_deref().unwrap()));
    out.push(stats(None, &rows));
    out
}

/// `developer_stats`: by login, its author the latest exit's (`ORDER BY id DESC`).
pub fn developer_stats(h: &History, s: Slice, days: u32) -> Vec<DeveloperStats> {
    let mut by: BTreeMap<&str, Vec<&Exit>> = BTreeMap::new();
    for e in h.exits.iter().filter(|e| sliced(e, s)) {
        let Some(l) = login(e) else { continue };
        if e.at > h.now - days as i64 * DAY {
            by.entry(l).or_default().push(e);
        }
    }
    let mut by: Vec<(&str, Vec<&Exit>)> = by.into_iter().collect();
    by.sort_by(|a, b| by_name(a.0, b.0));
    by.into_iter()
        .map(|(_, of)| {
            let (merged, ejected, removed, p50, p95) = counts(&of);
            DeveloperStats {
                author: of.last().and_then(|e| e.author.clone()).unwrap(),
                merged,
                ejected,
                removed,
                p50_secs: p50,
                p95_secs: p95,
            }
        })
        .collect()
}

/// `step_stats`: `FROM exits, jsonb_each_text(steps)`, merged in the window, by step.
pub fn step_stats(h: &History, s: Slice, days: u32) -> Vec<StepStats> {
    let mut by: BTreeMap<&str, Vec<f64>> = BTreeMap::new();
    for e in h.exits.iter().filter(|e| sliced(e, s)) {
        if e.outcome != "merged" || e.at <= h.now - days as i64 * DAY {
            continue;
        }
        for (k, v) in e.steps.iter().flatten() {
            by.entry(k.as_str()).or_default().push(*v);
        }
    }
    let mut stats: Vec<StepStats> = by
        .into_iter()
        .filter_map(|(k, v)| {
            Some(StepStats {
                step: Step::parse(k)?,
                mean_secs: avg(&v),
                p50_secs: percentile_cont(&v, 0.5)?,
                p95_secs: percentile_cont(&v, 0.95)?,
            })
        })
        .collect();
    stats.sort_by_key(|s| s.step);
    stats
}

/// `spends`: the window's agent runs, `ORDER BY id`, the author's by an exit of the same PR.
pub fn spends(h: &History, s: Slice, days: u32) -> Vec<Spend> {
    h.events
        .iter()
        .filter(|e| e.installation == 1)
        .filter(|e| s.repo.is_none_or(|r| e.repo == r))
        .filter(|e| s.within.is_none_or(|w| w.iter().any(|n| *n == e.repo)))
        .filter(|e| e.at > h.now - days as i64 * DAY)
        .filter(|e| {
            s.author.is_none_or(|a| {
                h.exits.iter().any(|x| {
                    x.installation == 1 && x.repo == e.repo && x.pr == e.pr && login(x) == Some(a)
                })
            })
        })
        .filter_map(|e| Spend::parse(&e.kind, &e.message))
        .collect()
}

/// `merged_by_day`: each UTC day of the window, the oldest first.
pub fn merged_by_day(h: &History, s: Slice, days: u32) -> Vec<u64> {
    let today = h.now.div_euclid(DAY) * DAY;
    (0..days as i64)
        .rev()
        .map(|ago| {
            let (from, to) = (today - ago * DAY, today - (ago - 1) * DAY);
            h.exits
                .iter()
                .filter(|e| sliced(e, s) && e.outcome == "merged" && e.at >= from && e.at < to)
                .count() as u64
        })
        .collect()
}

/// `reviews_of_prs_since`: every review of the PRs first reviewed in the window, newest first.
pub fn reviews_of_prs_since(h: &History, days: u32) -> Vec<ReviewRecord> {
    let mine: Vec<&Review> = h.reviews.iter().filter(|r| r.installation == 1).collect();
    let mut first: BTreeMap<(&str, u64), i64> = BTreeMap::new();
    for r in &mine {
        let at = first.entry((r.repo.as_str(), r.number)).or_insert(r.created_at);
        *at = (*at).min(r.created_at);
    }
    let mut out: Vec<&Review> = mine
        .into_iter()
        .filter(|r| first[&(r.repo.as_str(), r.number)] > h.now - days as i64 * DAY)
        .collect();
    out.sort_by_key(|r| std::cmp::Reverse(r.id));
    out.into_iter().map(record).collect()
}

/// A review as the store reads it, its findings as the review judged them.
fn record(r: &Review) -> ReviewRecord {
    let value = |s: &str| serde_json::Value::String(s.to_owned());
    ReviewRecord {
        id: r.id,
        repo: RepoName::parse(&r.repo).unwrap(),
        number: r.number,
        status: ReviewStatus::parse(&r.status).unwrap(),
        findings: r
            .findings
            .iter()
            .map(|f| Judged {
                finding: Finding {
                    id: f.id.clone(),
                    kind: Kind::Other,
                    title: f.id.clone(),
                    file: None,
                    line: None,
                    confidence: f.confidence,
                    lean: serde_json::from_value(value(&f.lean)).unwrap(),
                    finding: String::new(),
                    unsure: String::new(),
                    checked: Vec::new(),
                    would_clear: String::new(),
                    suggestion: String::new(),
                    evidence: None,
                    needs_human: false,
                    verified: None,
                    settled: None,
                    also_at: Vec::new(),
                    code: Vec::new(),
                    related: Vec::new(),
                },
                asked: f.asked,
                sent_back: f.sent_back,
                withdrawn: f.withdrawn,
                threaded: false,
                bar: Bar::From(80),
                outcome: f
                    .outcome
                    .as_deref()
                    .map(|o| serde_json::from_value(value(o)).unwrap()),
            })
            .collect(),
        answered_by: r.answered.then(|| "someone".to_owned()),
        waited_secs: r.waited_secs,
    }
}
