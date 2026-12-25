// What a queue's route shows of a repo's lanes: the Rust's `lanes` handler, from its lanes on,
// with the views it builds (`EntryView::new`, `in_merge_order`, `review_layer`, `active_step`,
// `checks_view`, `HoldView`, `ReviewBriefView`). Held to the Rust's own answers over saved lanes
// by `laneViews.test.ts`.
import type { V1 } from "@mergeloop/api";
import type { Views as ApiViews } from "@mergeloop/api/routes";
import {
  Hold,
  Lane,
  type PrNumber,
  type RepoName,
  Review,
  ReviewStatus,
  Steps,
} from "@mergeloop/core";
import { RepoStore, ReviewStore, type StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/** What a lane shows of a review: the newest of a PR, of whatever head. */
export interface Brief {
  readonly status: ReviewStatus.ReviewStatus;
  /** The branch it was made for: `None` before the branch was kept, which is for any. */
  readonly trunk: Option.Option<string>;
  readonly findings: ReadonlyArray<{ readonly asked: boolean; readonly sent_back: boolean }>;
  readonly asked: ReadonlyArray<string>;
  readonly answeredBy: Option.Option<string>;
}

/** What a lane's view reads besides the lane: a PR's events' kinds, newest first, and its review. */
export interface LaneReads<E> {
  readonly kinds: (pr: PrNumber) => Effect.Effect<Iterable<string>, E>;
  readonly review: (pr: PrNumber) => Option.Option<Brief>;
}

/** `ReviewBriefView::from`. */
export const reviewBrief = (r: Brief): ApiViews.ReviewBriefView => {
  const asks = r.findings.filter((f) => f.asked).length;
  const sentBack = r.findings.filter((f) => f.sent_back).length;
  return {
    status: r.status,
    asks,
    sent_back: sentBack,
    cleared: r.findings.length - asks - sentBack,
    asked: [...r.asked],
    answered_by: Option.getOrNull(r.answeredBy),
    failed: r.status === "failed",
  };
};

/** `checks_view`: GitHub's combined state of a commit's checks. */
export const checksView = (state: Option.Option<string>): ApiViews.ChecksView | null =>
  Option.match(state, {
    onNone: () => null,
    onSome: (s) =>
      s === "SUCCESS" ? "passed" : s === "FAILURE" || s === "ERROR" ? "failed" : "pending",
  });

const personView = (p: Lane.Person): ApiViews.PersonView => ({
  login: p.login,
  avatar_url: p.avatarUrl,
});

const reviewDecision = (d: Option.Option<string>): ApiViews.ReviewDecisionView | null => {
  switch (Option.getOrNull(d)) {
    case "APPROVED":
      return "approved";
    case "REVIEW_REQUIRED":
      return "review_required";
    case "CHANGES_REQUESTED":
      return "changes_requested";
    default:
      return null;
  }
};

export const pullView = (pr: Lane.PrSummary): ApiViews.PullView => ({
  title: pr.title,
  url: pr.url,
  author: Option.getOrNull(Option.map(pr.author, personView)),
  created_at: pr.createdAt,
  head_ref: pr.headRef,
  fork: pr.fork,
  additions: pr.additions,
  deletions: pr.deletions,
  changed_files: pr.changedFiles,
  review_decision: reviewDecision(pr.reviewDecision),
  reviews: pr.reviews.map((r) => ({
    approved: r.state === "APPROVED",
    reviewer: personView(r.reviewer),
  })),
  requested: pr.requested.map(personView),
  checks: checksView(pr.checks),
});

const layerView = (l: Lane.LayerSummary): ApiViews.LayerView => ({
  number: l.number,
  title: l.title,
  url: l.url,
  head_ref: l.headRef,
  author: Option.getOrNull(Option.map(l.author, personView)),
  additions: l.additions,
  deletions: l.deletions,
  checks: checksView(l.checks),
});

/** `HoldView::from`: the reason of the innermost hold, the stack's layer, and the comment's text. */
export const holdView = (hold: Hold.Hold): V1.HoldView => {
  const inner = Hold.innermost(hold);
  if (inner.kind === "layer") throw new Error("innermost is no layer");
  return {
    reason: inner.kind,
    layer: Option.getOrNull(Hold.layer(hold)),
    message: Hold.display(hold),
  };
};

const entryView = (
  e: Lane.Entry,
  step: ApiViews.ActiveStepView | null,
  review: ApiViews.ReviewBriefView | null,
): ApiViews.EntryView => {
  const held = e.state.kind === "held" ? e.state.hold : undefined;
  return {
    number: e.layers.at(-1) ?? e.number,
    stack_id: e.layers.length > 0 ? e.number : null,
    priority: e.priority,
    state: e.state.kind,
    stage: Option.getOrNull(Lane.stage(e.state)),
    step,
    fixes: e.summary.fixes,
    fix_budget: e.summary.fixBudget,
    detail: held === undefined ? null : Hold.display(held),
    hold: held === undefined ? null : holdView(held),
    ...pullView(e.summary),
    layers: [...e.layers],
    stack: e.summary.stack.map(layerView),
    review,
  };
};

/** `review_layer`: the PR whose review an entry shows, the stack's layer its hold is on, else its top. */
export const reviewLayer = (e: Lane.Entry): PrNumber =>
  Option.getOrElse(
    e.state.kind === "held" ? Hold.layer(e.state.hold) : Option.none<PrNumber>(),
    () => e.layers.at(-1) ?? e.number,
  );

const rank = (e: Lane.Entry): number => {
  switch (e.state.kind) {
    case "active":
      return 0;
    case "waiting":
      return e.priority ? 1 : 2;
    case "held":
      return 3;
  }
};

/** `in_merge_order`: the job, then waiting priority PRs, then waiting PRs, each by place; held last. */
export const inMergeOrder = (entries: ReadonlyArray<Lane.Entry>): Array<Lane.Entry> =>
  // A stable sort, as Rust's `sort_by_key`.
  [...entries].sort((a, b) => rank(a) - rank(b));

/** `active_step`: what the job of an active PR is at, from its newest events. */
const activeStep = (kinds: Iterable<string>): ApiViews.ActiveStepView | null => {
  const step = Option.getOrNull(Steps.currentStep(kinds));
  return step === "rebasing" || step === "checks" || step === "fixing" ? step : null;
};

/**
 * One lane as the route shows it. Each held PR's review hold is as its newest review has it now,
 * which a lane saves only at its next tick (`withReview`).
 */
export const laneView = <E>(
  repo: string,
  trunk: string,
  lane: Lane.Lane,
  reads: LaneReads<E>,
): Effect.Effect<ApiViews.LaneView, E> => {
  const merging = Option.map(lane.merging, (m) => m.number);
  return Effect.map(
    Effect.forEach(
      inMergeOrder(lane.entries.map((e) => Lane.withReview(e, trunk, reads.review))),
      (e) => {
        const review = Option.getOrNull(Option.map(reads.review(reviewLayer(e)), reviewBrief));
        if (e.state.kind !== "active") return Effect.succeed(entryView(e, null, review));
        if (Option.contains(merging, e.number))
          return Effect.succeed(entryView(e, "merging", review));
        // A job records its events on each of a stack's layers, not the stack.
        return Effect.map(reads.kinds(e.layers.at(-1) ?? e.number), (kinds) =>
          entryView(e, activeStep(kinds), review),
        );
      },
    ),
    (entries) => ({ repo, trunk, entries, batch: Option.getOrNull(lane.batchPr) }),
  );
};

/** `active_step` reads a PR's newest events, these many. */
export const STEP_EVENTS = 20;

/**
 * A repository's lanes as the route shows them, read where they live: the repository's own
 * lanes, by trunk as the Rust's store orders them, with the newest review of each PR in them.
 */
export const repoLanes = (
  repo: RepoName,
): Effect.Effect<Array<ApiViews.LaneView>, StoreError, RepoStore | ReviewStore> =>
  Effect.map(lanesRead(repo), (r) => r.lanes);

/**
 * `repoLanes`, with the PRs in them whose newest review's post is owed, from the same read: one
 * that approves holds nothing, nor does one made for another branch than its lane's, so its post
 * makes nothing wait. And those whose newest review, asking or asking for changes for their lane's
 * branch, has a question its agent has not answered or a reply its answer owes.
 */
export const lanesRead = (
  repo: RepoName,
): Effect.Effect<
  {
    readonly lanes: Array<ApiViews.LaneView>;
    readonly posting: Array<PrNumber>;
    readonly answering: Array<PrNumber>;
  },
  StoreError,
  RepoStore | ReviewStore
> =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const saved = yield* store.lanes;
    const trunkOf = new Map(
      saved.flatMap((s) => s.lane.entries.flatMap(Lane.prs).map((n) => [n, s.trunk] as const)),
    );
    const prs = [...trunkOf.keys()];
    const newest = yield* (yield* ReviewStore).latestReviews(prs);
    const reviews = new Map<PrNumber, Brief>(newest.map((r) => [r.number, r]));
    const reads: LaneReads<StoreError> = {
      kinds: (pr) =>
        Effect.map(store.events(Option.some(pr), STEP_EVENTS), (events) =>
          events.map((e) => e.kind),
        ),
      review: (pr) => Option.fromNullishOr(reviews.get(pr)),
    };
    const lanes = yield* Effect.forEach(saved, (s) =>
      laneView(repo.toString(), s.trunk, s.lane, reads),
    );
    return {
      lanes,
      posting: newest
        .filter(
          (r) =>
            r.postDue === true &&
            r.status !== "approved" &&
            ReviewStatus.answersFor(r, trunkOf.get(r.number) ?? ""),
        )
        .map((r) => r.number),
      answering: newest
        .filter(
          (r) =>
            (r.status === "asks" || r.status === "changes") &&
            ReviewStatus.answersFor(r, trunkOf.get(r.number) ?? "") &&
            (r.questions.some(Review.pending) || r.replyOwed === true),
        )
        .map((r) => r.number),
    };
  });
