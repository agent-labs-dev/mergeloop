//! Reads `histories.json` and writes, a line each, what the Rust answers each query of each
//! history with: `{"history", "query", "route", "rust"}`, `route` one of `stats`
//! (`/history/stats`) and `review` (`/history/review`), `rust` the body serde writes. Each is
//! assembled as its handler assembles it (`history_stats` of `api.rs`, `review_stats_view` of
//! `review_stats.rs`), over the store's statistics (`pg.rs`) and the web crate's own code
//! (`web.rs`).
mod pg;
mod web;

use std::collections::HashSet;
use std::io::Write;

use mergepatrol_core::RepoName;

use crate::pg::{History, Slice};
use crate::web::{HistoryStatsView, StatsView, StepStatsView, llm_stats, review_stats};

/// The history statistics as they would be had every sum been exact, rounded once: each step's
/// mean and each run group's cost. The yardstick for the one difference the comparison finds.
fn exact(h: &History, q: &pg::Query, mut view: HistoryStatsView) -> HistoryStatsView {
    let slice = Slice {
        repo: q.repo.as_deref(),
        author: q.author.as_deref(),
        within: Some(&h.readable),
    };
    let values = pg::step_values(h, slice, q.days);
    for (s, (_, v)) in view.steps.iter_mut().zip(values.iter()) {
        s.mean_secs = pg::exact_avg(v);
    }
    let spends = pg::spends(h, slice, q.days);
    for l in view.llms.iter_mut() {
        for (task, runs) in [
            (mergepatrol_core::SpendTask::Rebase, &mut l.rebase),
            (mergepatrol_core::SpendTask::Fix, &mut l.fix),
            (mergepatrol_core::SpendTask::Review, &mut l.review),
        ] {
            let costs: Vec<f64> = spends
                .iter()
                .filter(|s| s.task == task && s.model == l.model && s.effort == l.effort)
                .filter_map(|s| s.cost_usd)
                .collect();
            runs.cost_usd = pg::exact_sum(&costs);
        }
    }
    view
}

/// `history_stats`, as `api.rs` has it, past the caller's checks.
fn history_stats(h: &History, q: &pg::Query) -> HistoryStatsView {
    let days = q.days;
    let slice = Slice {
        repo: q.repo.as_deref(),
        author: q.author.as_deref(),
        within: Some(&h.readable),
    };
    let by_repo = Slice {
        repo: None,
        ..slice
    };
    let by_author = Slice {
        author: None,
        ..slice
    };
    HistoryStatsView {
        current: pg::exit_stats(h, by_repo, days, 0)
            .into_iter()
            .map(StatsView::from)
            .collect(),
        previous: pg::exit_stats(h, by_repo, 2 * days, days)
            .into_iter()
            .map(StatsView::from)
            .collect(),
        developers: pg::developer_stats(h, by_author, days)
            .into_iter()
            .map(Into::into)
            .collect(),
        merged_by_day: pg::merged_by_day(h, slice, days)
            .into_iter()
            .map(|n| n as u32)
            .collect(),
        steps: pg::step_stats(h, slice, days)
            .into_iter()
            .map(|s| StepStatsView {
                step: s.step.into(),
                mean_secs: s.mean_secs,
                p50_secs: s.p50_secs,
                p95_secs: s.p95_secs,
            })
            .collect(),
        llms: llm_stats(pg::spends(h, slice, days)),
    }
}

/// `review_stats_view`, as `review_stats.rs` has it, past the caller's checks: `Readable`
/// compares names ignoring case, the query's repo exactly.
fn review(h: &History, q: &pg::Query) -> web::ReviewStatsView {
    let readable: HashSet<String> = h.readable.iter().map(|n| n.to_lowercase()).collect();
    let repo = q.repo.as_deref().map(|r| RepoName::parse(r).unwrap());
    let mut reviews = pg::reviews_of_prs_since(h, q.days);
    reviews.retain(|r| {
        readable.contains(&r.repo.to_string().to_lowercase())
            && repo.as_ref().is_none_or(|p| *p == r.repo)
    });
    review_stats(&reviews, q.days)
}

fn main() {
    let histories: Vec<History> = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let mut out = std::io::stdout().lock();
    for h in &histories {
        for (i, q) in h.queries.iter().enumerate() {
            let stats = serde_json::to_string(&history_stats(h, q)).unwrap();
            let exact = serde_json::to_string(&exact(h, q, history_stats(h, q))).unwrap();
            let line = serde_json::json!({
                "history": h.name, "query": i, "route": "stats", "rust": stats, "exact": exact,
            });
            writeln!(out, "{line}").unwrap();
            let review = serde_json::to_string(&review(h, q)).unwrap();
            let line = serde_json::json!({
                "history": h.name, "query": i, "route": "review", "rust": review, "exact": review,
            });
            writeln!(out, "{line}").unwrap();
        }
    }
}
