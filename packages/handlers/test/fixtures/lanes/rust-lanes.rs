// The Rust's lane views (crates/web/src/api.rs `lanes`, `EntryView::new`, `in_merge_order`,
// `review_layer`, `active_step`, `checks_view`; v1.rs `HoldView`; review.rs `ReviewBriefView`),
// copied, over the inputs on stdin. Each case's answer on stdout, one JSON per line.
use mergepatrol_core::{
    Entry, EntryState, Hold, Lane, LayerSummary, Person, PrSummary, ReviewStatus, Stage, Step,
    current_step,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::BufRead;

#[derive(Deserialize)]
struct Case { lanes: Vec<In>, steps: HashMap<String, Vec<String>>, reviews: Vec<Rev> }
#[derive(Deserialize)]
struct In { repo: String, trunk: String, lane: Lane }
#[derive(Deserialize, Clone)]
struct Rev { repo: String, pr: u64, status: ReviewStatus, findings: Vec<F>, asked: Vec<String>, answered_by: Option<String> }
#[derive(Deserialize, Clone)]
struct F { asked: bool, sent_back: bool }

#[derive(Serialize)] struct LaneView { repo: String, trunk: String, entries: Vec<EntryView>, batch: Option<u32> }
#[derive(Serialize, Clone, Copy)] #[serde(rename_all = "lowercase")] enum StageView { Rebase, Checks, Review, Lane }
#[derive(Serialize, Clone, Copy)] #[serde(rename_all = "lowercase")] enum ActiveStepView { Rebasing, Checks, Fixing, Merging }
#[derive(Serialize)] #[serde(rename_all = "lowercase")] enum EntryStateView { Waiting, Held, Active }
#[derive(Serialize)]
struct EntryView {
    number: u32, stack_id: Option<u32>, priority: bool, state: EntryStateView, stage: Option<StageView>,
    step: Option<ActiveStepView>, fixes: u32, fix_budget: u32, detail: Option<String>, hold: Option<HoldView>,
    #[serde(flatten)] pull: PullView, layers: Vec<u32>, stack: Vec<LayerView>, review: Option<ReviewBriefView>,
}
#[derive(Serialize)]
struct PullView {
    title: String, url: String, author: Option<PersonView>, created_at: String, head_ref: String, fork: bool,
    additions: u32, deletions: u32, changed_files: u32, review_decision: Option<ReviewDecisionView>,
    reviews: Vec<ReviewView>, requested: Vec<PersonView>, checks: Option<ChecksView>,
}
#[derive(Serialize)]
struct LayerView { number: u32, title: String, url: String, head_ref: String, author: Option<PersonView>, additions: u32, deletions: u32, checks: Option<ChecksView> }
#[derive(Serialize)] struct PersonView { login: String, avatar_url: String }
#[derive(Serialize)] struct ReviewView { reviewer: PersonView, approved: bool }
#[derive(Serialize)] #[serde(rename_all = "snake_case")] enum ReviewDecisionView { Approved, ReviewRequired, ChangesRequested }
#[derive(Serialize)] #[serde(rename_all = "lowercase")] enum ChecksView { Passed, Failed, Pending }
#[derive(Serialize)] struct HoldView { reason: HoldReasonView, layer: Option<u32>, message: String }
#[derive(Serialize)] #[serde(rename_all = "snake_case")]
enum HoldReasonView { Draft, ReviewRequired, ChangesRequested, WorkflowApproval, ForkEditsOff, NoQueue, NoSubscription, FairUseLimit, PrepRebasing, PrepChecks, PrepFixing, AgentUnavailable, Reviewing, ReviewAsks, ReviewFailed, ReviewChanges, UnresolvedThreads }
#[derive(Serialize)] #[serde(rename_all = "snake_case")] enum AgentReviewStatusView { Pending, Running, Asks, Failed, Approved, Changes, Stale }
#[derive(Serialize)]
struct ReviewBriefView { status: AgentReviewStatusView, asks: u32, sent_back: u32, cleared: u32, asked: Vec<String>, answered_by: Option<String>, failed: bool }

fn stage_view(s: Stage) -> StageView { match s { Stage::Rebase => StageView::Rebase, Stage::Checks => StageView::Checks, Stage::Review => StageView::Review, Stage::Lane => StageView::Lane } }
fn status_view(s: ReviewStatus) -> AgentReviewStatusView { match s { ReviewStatus::Pending => AgentReviewStatusView::Pending, ReviewStatus::Running => AgentReviewStatusView::Running, ReviewStatus::Asks => AgentReviewStatusView::Asks, ReviewStatus::Failed => AgentReviewStatusView::Failed, ReviewStatus::Approved => AgentReviewStatusView::Approved, ReviewStatus::Changes => AgentReviewStatusView::Changes, ReviewStatus::Stale => AgentReviewStatusView::Stale } }
fn brief(r: &Rev) -> ReviewBriefView {
    let asks = r.findings.iter().filter(|f| f.asked).count() as u32;
    let sent_back = r.findings.iter().filter(|f| f.sent_back).count() as u32;
    ReviewBriefView { status: status_view(r.status), asks, sent_back, cleared: r.findings.len() as u32 - asks - sent_back, asked: r.asked.clone(), answered_by: r.answered_by.clone(), failed: r.status == ReviewStatus::Failed }
}
fn person(p: Person) -> PersonView { PersonView { login: p.login, avatar_url: p.avatar_url } }
fn checks_view(state: Option<&str>) -> Option<ChecksView> {
    match state { Some("SUCCESS") => Some(ChecksView::Passed), Some("FAILURE" | "ERROR") => Some(ChecksView::Failed), Some(_) => Some(ChecksView::Pending), None => None }
}
fn layer_view(l: LayerSummary) -> LayerView {
    LayerView { number: l.number as u32, title: l.title, url: l.url, head_ref: l.head_ref, author: l.author.map(person), additions: l.additions as u32, deletions: l.deletions as u32, checks: checks_view(l.checks.as_deref()) }
}
fn pull_view(pr: PrSummary) -> PullView {
    PullView {
        title: pr.title, url: pr.url, author: pr.author.map(person), created_at: pr.created_at, head_ref: pr.head_ref, fork: pr.fork,
        additions: pr.additions as u32, deletions: pr.deletions as u32, changed_files: pr.changed_files as u32,
        review_decision: match pr.review_decision.as_deref() { Some("APPROVED") => Some(ReviewDecisionView::Approved), Some("REVIEW_REQUIRED") => Some(ReviewDecisionView::ReviewRequired), Some("CHANGES_REQUESTED") => Some(ReviewDecisionView::ChangesRequested), _ => None },
        reviews: pr.reviews.into_iter().map(|r| ReviewView { approved: r.state == "APPROVED", reviewer: person(r.reviewer) }).collect(),
        requested: pr.requested.into_iter().map(person).collect(),
        checks: checks_view(pr.checks.as_deref()),
    }
}
fn hold_view(hold: &Hold) -> HoldView {
    let reason = match hold.innermost() {
        Hold::Draft => HoldReasonView::Draft, Hold::ReviewRequired => HoldReasonView::ReviewRequired, Hold::ChangesRequested => HoldReasonView::ChangesRequested,
        Hold::WorkflowApproval => HoldReasonView::WorkflowApproval, Hold::ForkEditsOff { .. } => HoldReasonView::ForkEditsOff, Hold::NoQueue { .. } => HoldReasonView::NoQueue,
        Hold::NoSubscription => HoldReasonView::NoSubscription, Hold::FairUseLimit => HoldReasonView::FairUseLimit, Hold::PrepRebasing => HoldReasonView::PrepRebasing,
        Hold::PrepChecks { .. } => HoldReasonView::PrepChecks, Hold::PrepFixing => HoldReasonView::PrepFixing, Hold::AgentUnavailable { .. } => HoldReasonView::AgentUnavailable,
        Hold::Reviewing => HoldReasonView::Reviewing, Hold::ReviewAsks => HoldReasonView::ReviewAsks, Hold::ReviewFailed => HoldReasonView::ReviewFailed,
        Hold::ReviewChanges => HoldReasonView::ReviewChanges, Hold::UnresolvedThreads { .. } => HoldReasonView::UnresolvedThreads,
        Hold::Layer { .. } => unreachable!("innermost is no layer"),
    };
    HoldView { reason, layer: hold.layer().map(|n| n as u32), message: hold.to_string() }
}
fn entry_view(e: Entry, step: Option<ActiveStepView>, review: Option<ReviewBriefView>) -> EntryView {
    let Entry { number, priority, state, summary: mut pr, layers, .. } = e;
    let stack = std::mem::take(&mut pr.stack);
    let stage = state.stage().map(stage_view);
    let (fixes, fix_budget) = (pr.fixes, pr.fix_budget);
    let (state, detail, hold) = match state {
        EntryState::Waiting => (EntryStateView::Waiting, None, None),
        EntryState::Held(reason) => (EntryStateView::Held, Some(reason.to_string()), Some(hold_view(&reason))),
        EntryState::Active => (EntryStateView::Active, None, None),
    };
    EntryView {
        number: layers.last().copied().unwrap_or(number) as u32, stack_id: (!layers.is_empty()).then_some(number as u32),
        priority, state, stage, step, fixes, fix_budget, detail, hold, pull: pull_view(pr),
        layers: layers.into_iter().map(|n| n as u32).collect(), stack: stack.into_iter().map(layer_view).collect(), review,
    }
}
fn review_layer(e: &Entry) -> u64 {
    match &e.state { EntryState::Held(hold) => hold.layer(), _ => None }.or(e.layers.last().copied()).unwrap_or(e.number)
}
fn in_merge_order(mut entries: Vec<Entry>) -> Vec<Entry> {
    entries.sort_by_key(|e| match e.state { EntryState::Active => 0, EntryState::Waiting if e.priority => 1, EntryState::Waiting => 2, EntryState::Held(_) => 3 });
    entries
}
fn active_step(steps: &HashMap<String, Vec<String>>, repo: &str, number: u64) -> Option<ActiveStepView> {
    let kinds = steps.get(&format!("{repo}#{number}")).cloned().unwrap_or_default();
    match current_step(kinds.iter().map(|k| k.as_str())) {
        Some(Step::Rebasing) => Some(ActiveStepView::Rebasing), Some(Step::Checks) => Some(ActiveStepView::Checks),
        Some(Step::Fixing) => Some(ActiveStepView::Fixing), _ => None,
    }
}
fn main() {
    for line in std::io::stdin().lock().lines() {
        let case: Case = serde_json::from_str(&line.unwrap()).unwrap();
        let reviews: HashMap<(String, u64), Rev> = case.reviews.iter().map(|r| ((r.repo.clone(), r.pr), r.clone())).collect();
        let mut views = Vec::new();
        for In { repo, trunk, mut lane } in case.lanes {
            lane.entries = lane.entries.into_iter().map(|e| e.with_review(|n| reviews.get(&(repo.clone(), n)).map(|r| r.status))).collect();
            let merging = lane.merging.as_ref().map(|m| m.number);
            let mut entries = Vec::new();
            for e in in_merge_order(lane.entries) {
                let step = match (e.state == EntryState::Active, merging == Some(e.number)) {
                    (true, true) => Some(ActiveStepView::Merging),
                    (true, false) => { let top = e.layers.last().copied().unwrap_or(e.number); active_step(&case.steps, &repo, top) }
                    (false, _) => None,
                };
                let shown = review_layer(&e);
                let review = reviews.get(&(repo.clone(), shown)).map(brief);
                entries.push(entry_view(e, step, review));
            }
            views.push(LaneView { repo, trunk, batch: lane.batch_pr.map(|n| n as u32), entries });
        }
        println!("{}", serde_json::to_string(&views).unwrap());
    }
}
