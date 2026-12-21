// The Rust's loop tests of the agent's review as the queue's first gate
// (`crates/mergepatrol/src/queue/loop_tests.rs`), ported: each its scenario and its assertions,
// over the queue's own run (`Run`, as the queue's conformance tests run it) with the real gate
// (`reviewGate`) on the run's own reviews. What the Rust's store fake did to a review row, a test
// here does to the row in the store: the agent finishing it (`finishReview`), a finding on it
// (`withFinding`). Where the TypeScript does otherwise on purpose, the test says which rule, and
// keeps the Rust's expectation in one line.
import { type Hold, type PrNumber, Review, ReviewSettings } from "@mergeloop/core";
import type { PullRequest } from "@mergeloop/github";
import { Pending, ReviewGate } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect } from "vitest";
import { test } from "../../queue/test/support/conformance.ts";
import { Fake, type State } from "../../queue/test/support/FakeGitHub.ts";
import { ENQUEUED, onHold, REPO, Run } from "../../queue/test/support/Run.ts";
import { reviewGate } from "../src/index.ts";

/** The workspace's saved review settings, as the Rust's `store.review_settings`: none at first. */
const saved = new WeakMap<Run, { value: Option.Option<ReviewSettings.ReviewSettings> }>();

/**
 * `run` with the real gate on its store. Its settings resolve as the deployment's do: the saved
 * ones over the repo's; where none is saved and the repo says nothing, the review needs the
 * workspace's model key, which no test has, as the Rust's fake has no credential. GitHub's diff
 * ids and commits are those of the run's own pushes (`derivesChanges`), as the queue's rebase
 * keeps an approval only by them; a test that asks the gate directly (`direct`) sets its own.
 */
const gated = (run: Run, direct = false): Run => {
  run.gh.state.derivesChanges = !direct;
  const own = { value: Option.none<ReviewSettings.ReviewSettings>() };
  saved.set(run, own);
  run.reviewGate = Layer.effect(
    ReviewGate,
    reviewGate({
      repo: REPO,
      sandbox: true,
      settingsOf: (repo) =>
        Effect.sync(() => {
          const review = ReviewSettings.withOverrides(
            Option.getOrElse(own.value, () => ReviewSettings.DEFAULT_SETTINGS),
            repo.review,
          );
          return !review.enabled || Option.isSome(own.value) || Option.isSome(repo.review.enabled)
            ? review
            : { ...review, enabled: false };
        }),
      now: Clock.currentTimeMillis,
    }),
  );
  return run;
};

/** `run` with the real gate, for a test that asks it directly, as the Rust's calls `review_hold`. */
const direct = (run: Run): Run => gated(run, true);

/** Saves the workspace's review settings: the Rust's `*run.store.review_settings = Some(..)`. */
const save = (
  run: Run,
  settings: ReviewSettings.ReviewSettings = ReviewSettings.DEFAULT_SETTINGS,
) => {
  const own = saved.get(run);
  if (own !== undefined) own.value = Option.some(settings);
};

const on = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true };

const pr = (n: number) => n as PrNumber;

/** The agent finished PR `n`'s newest review: the Rust's `store.finish_review`. */
const finishReview = (n: number, status: string) =>
  Effect.flatMap(RepoStore, (store) =>
    store.transaction(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`UPDATE reviews SET status = ${status}
          WHERE id = (SELECT max(id) FROM reviews WHERE number = ${n})`,
      ),
    ),
  );

/** PR `n`'s newest review: its head and the head it reads on from, the Rust's `newest_review`. */
const newestReview = (n: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ head_sha: string; since_head: string | null; status: string }>`SELECT head_sha,
        since_head, status FROM reviews WHERE number = ${n} ORDER BY id DESC LIMIT 1`,
      (rows) => {
        const r = rows[0];
        if (r === undefined) throw new Error(`no review of #${n}`);
        return { head: r.head_sha, since: Option.fromNullishOr(r.since_head), status: r.status };
      },
    ),
  );

const reviewRows = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(sql<{ n: number }>`SELECT count(*) AS n FROM reviews`, (r) => r[0]?.n ?? 0),
);

/**
 * PR `n`'s newest review with one finding sent back to its author, in a thread: the Rust's
 * `with_finding(n, |f| { f.sent_back = true; f.threaded = true })`.
 */
const withSentBackFinding = (n: number) =>
  Effect.flatMap(RepoStore, (store) =>
    store.transaction(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const finding = Schema.decodeUnknownSync(Review.Judged)({
          id: "f1",
          kind: "other",
          title: "t",
          file: "a.rs",
          line: 1,
          confidence: 90,
          lean: "change",
          finding: "",
          unsure: "",
          checked: [],
          would_clear: "",
          suggestion: "",
          asked: false,
          sent_back: true,
          threaded: true,
          bar: 90,
        });
        const json = JSON.stringify(Schema.encodeSync(Review.Judged)(finding));
        yield* sql`INSERT INTO review_findings (review, position, finding)
          SELECT max(id), 1, ${json} FROM reviews WHERE number = ${n}`;
      }),
    ),
  );

/** How many steps `ask` made: each its own key, as each of the queue's steps has one. */
let asks = 0;

/**
 * The gate asked of `heads` in one step of its own, committed: the Rust's `review_hold` called
 * as it is, which writes as it goes.
 */
const ask = (run: Run, heads: ReadonlyArray<readonly [number, string, number]>, stacked = false) =>
  Effect.gen(function* () {
    const gate = yield* ReviewGate;
    const p = new Pending(`ask:${++asks}`, yield* Clock.currentTimeMillis);
    const hold = yield* gate.hold(
      run.settings,
      stacked,
      heads.map(([n, h, u]) => [pr(n), h, u] as const),
      "main",
      p.gate,
      heads.map(([n]) => run.gh.state.pr(pr(n)) as unknown as PullRequest.PullRequest),
    );
    yield* p.commit(Option.none());
    return hold;
  });

const reviewing: Option.Option<Hold.Hold> = Option.some({ kind: "reviewing" });
const layerReviewing = (number: number): Option.Option<Hold.Hold> =>
  Option.some({ kind: "layer", number: pr(number), hold: { kind: "reviewing" } });

describe("loop_tests: the agent's review as the queue's first gate", () => {
  test(
    "theReviewWaitsForGreenChecks",
    () =>
      gated(
        Run.new(
          new Fake((s) => {
            s.addPr(pr(1));
            s.required = ["ci"];
            s.checks.set("ci", "Pending");
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
        expect(yield* reviewRows).toBe(0);
        run.gh.state.checks.set("ci", "Passed");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Reviewing)"]]);
      }),
  );

  // The TypeScript has no step that carries an approval across the queue's own rebase: an
  // approval moves only by an equal diff id, a head the queue made compared as any other, and a
  // resolved conflict is reviewed whole (`Gate.ts`; the gate's own test of it,
  // `only_the_layer_whose_conflict_the_agent_resolved_loses_its_approval`).
  test(
    "aConflictTheAgentResolvedNeedsAReviewAndACleanRebaseKeepsItsApproval",
    () =>
      direct(
        Run.new(
          new Fake((s) => {
            s.addPr(pr(1));
            s.addPr(pr(2));
            for (const [head, id] of [
              ["pr-1-v0", "one"],
              ["pr-2-v0", "two"],
              ["clean", "one"],
              ["resolved", "two, resolved"],
            ] as const)
              s.diffIds.set(`main\n${head}`, id);
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        yield* run.tick();
        yield* finishReview(1, "approved");
        yield* finishReview(2, "approved");
        expect(yield* ask(run, [[1, "clean", 0]]), "a clean rebase keeps its approval").toEqual(
          Option.none(),
        );
        expect(yield* ask(run, [[2, "resolved", 0]])).toEqual(reviewing);
        // The carry written: PR 1's approval stands on its clean head.
        expect(yield* newestReview(1)).toEqual({
          head: "clean",
          since: Option.none(),
          status: "approved",
        });
        // The Rust's reads only the resolution, from the head before the rebase (`pr-2-v0`).
        expect(yield* newestReview(2)).toEqual({
          head: "resolved",
          since: Option.none(),
          status: "pending",
        });
      }),
  );

  test(
    "aLayerRestackedOntoAFixBelowKeepsItsApproval",
    () =>
      direct(
        Run.new(
          new Fake((s) => {
            s.addStack(pr(10), [pr(1), pr(2)], [pr(2)]);
            for (const [base, head, id] of [
              ["main", "pr-1-v0", "one"],
              ["pr-1-v0", "pr-2-v0", "two"],
              ["main", "pr-1-v1", "one, fixed"],
              ["pr-1-v1", "pr-2-v1", "two"],
              ["pr-1-v1", "pr-2-v2", "two, changed"],
            ] as const)
              s.diffIds.set(`${base}\n${head}`, id);
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        const hold = (one: string, two: string) =>
          ask(
            run,
            [
              [1, one, 0],
              [2, two, 0],
            ],
            true,
          );
        expect(yield* hold("pr-1-v0", "pr-2-v0")).toEqual(layerReviewing(1));
        yield* finishReview(1, "approved");
        expect(yield* hold("pr-1-v0", "pr-2-v0")).toEqual(layerReviewing(2));
        yield* finishReview(2, "approved");
        expect(yield* hold("pr-1-v0", "pr-2-v0")).toEqual(Option.none());
        // A fix on the layer below, and the restack it brings: only the fix is reviewed.
        expect(yield* hold("pr-1-v1", "pr-2-v1")).toEqual(layerReviewing(1));
        yield* finishReview(1, "approved");
        expect(yield* hold("pr-1-v1", "pr-2-v1")).toEqual(Option.none());
        expect((yield* newestReview(2)).head, "the approval holds for it").toBe("pr-2-v1");
        // A push that changes the layer's own changes is reviewed again.
        expect(yield* hold("pr-1-v1", "pr-2-v2")).toEqual(layerReviewing(2));
      }),
  );

  /** PR 1 alone; `heads` are (head, diff id, commits since `main`). */
  const pushes = (heads: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]>) => () =>
    direct(
      Run.new(
        new Fake((s) => {
          s.addPr(pr(1));
          for (const [head, id, commits] of heads) {
            s.diffIds.set(`main\n${head}`, id);
            s.commits.set(`main\n${head}`, [...commits]);
          }
        }),
      ),
    );
  /** The gate of PR 1 at `head`: what holds it, and the head its newest review reads on from. */
  const push = (run: Run, head: string) =>
    Effect.gen(function* () {
      const hold = yield* ask(run, [[1, head, 0]]);
      const newest = yield* newestReview(1);
      expect(newest.head).toBe(head);
      return [hold, newest.since] as const;
    });
  const none = Option.none<string>();

  test(
    "anAuthorsRebaseKeepsTheApprovalAndWhatTheyPushOnItIsReviewedAlone",
    pushes([
      ["v0", "one", ["a", "v0"]],
      // A rebase: the same changes on a new base.
      ["r1", "one", ["a1", "r1"]],
      // A rebase, and a commit on top.
      ["r2", "one, two", ["a2", "b2", "r2"]],
      // A commit on top, without a rebase.
      ["v1", "one, three", ["a", "v0", "v1"]],
    ]),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        run.gh.state.diffIds.set("main\nb2", "one");
        expect(yield* push(run, "v0")).toEqual([reviewing, none]);
        yield* finishReview(1, "approved");
        expect(yield* push(run, "r1"), "the approval carries").toEqual([Option.none(), none]);
        expect((yield* run.kinds(pr(1))).at(-1)).toBe("review-carried");
        expect(yield* push(run, "r2"), "only what came after the rebased approval").toEqual([
          reviewing,
          Option.some("b2"),
        ]);
        expect((yield* run.kinds(pr(1))).at(-1)).toBe("review-since");
        yield* finishReview(1, "approved");
        // On the head the agent approved, with nothing to read its id from.
        run.gh.state.commits.set("main\nv1", ["a2", "b2", "r2", "v1"]);
        expect(yield* push(run, "v1")).toEqual([reviewing, Option.some("r2")]);
      }),
  );

  test(
    "aPushOnAnApprovedHeadTooLargeForADiffIdIsReviewedAlone",
    pushes([
      ["v0", "-", ["a", "v0"]],
      ["v1", "-", ["a", "v0", "v1"]],
    ]),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        // GitHub's compare lists too many of its files for an id.
        run.gh.state.diffIds.clear();
        expect(yield* push(run, "v0")).toEqual([reviewing, none]);
        yield* finishReview(1, "approved");
        expect(yield* push(run, "v1"), "only what came after the approved head").toEqual([
          reviewing,
          Option.some("v0"),
        ]);
      }),
  );

  test(
    "anAuthorsPushThatRewritesApprovedCommitsIsReviewedWhole",
    pushes([
      ["v0", "one", ["a", "v0"]],
      // An amend: as many commits, other changes.
      ["amended", "one, amended", ["a1", "amended"]],
      // A conflict resolved on the rebase, then a commit on top.
      ["resolved", "one, resolved, two", ["a2", "b2", "resolved"]],
      // A squash.
      ["squashed", "one, two", ["squashed"]],
      // A merge of the trunk: GitHub lists no line of commits.
      ["merged", "one, two", []],
    ]),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        run.gh.state.diffIds.set("main\nb2", "one, resolved");
        run.gh.state.commits.delete("main\nmerged");
        expect(yield* push(run, "v0")).toEqual([reviewing, none]);
        yield* finishReview(1, "approved");
        // Each push leaves the one before unreviewed, so each is compared to the approval.
        for (const head of ["amended", "resolved", "squashed", "merged"])
          expect(yield* push(run, head), head).toEqual([reviewing, none]);
      }),
  );

  test(
    "aPushIsComparedToTheNewestFinishedReviewOnlyOnceItApproved",
    pushes([
      ["v0", "one", ["a", "v0"]],
      ["v1", "one, two", ["a", "v0", "v1"]],
      ["r1", "one", ["a1", "r1"]],
      ["v2", "one, three", ["a", "v0", "v2"]],
      ["v3", "one, four", ["a", "v0", "v3"]],
    ]),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        yield* push(run, "v0");
        yield* finishReview(1, "approved");
        // A push whose review has yet to finish when the author rebases the approved head.
        expect(yield* push(run, "v1")).toEqual([reviewing, Option.some("v0")]);
        expect(yield* push(run, "r1"), "the approval still carries").toEqual([Option.none(), none]);
        // A review that holds the PR since: the next push is reviewed whole.
        expect(yield* push(run, "v2")).toEqual([reviewing, Option.some("v0")]);
        yield* finishReview(1, "changes");
        expect(yield* push(run, "v3")).toEqual([reviewing, none]);
      }),
  );

  /** `ci` fails on the PR's every commit. */
  const failingCi = (s: State) => {
    s.addPr(pr(1));
    s.required = ["ci"];
    s.checks.set("ci", "Failed");
  };

  test(
    "theAgentsFixNeedsAReviewOfItselfBeforeThePrMerges",
    () => {
      const run = gated(Run.onTheLane(new Fake(failingCi)));
      run.rebase.rebasesOnce = true;
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        yield* run.tick();
        yield* finishReview(1, "approved");
        yield* run.tick();
        expect(run.merged(), "the fix has no review yet").toEqual([]);
        expect(yield* run.lane()).toEqual([[1, "Held(Reviewing)"]]);
        const newest = yield* newestReview(1);
        expect(newest.head).toContain("-f");
        expect(newest.since, "only the fix needs reading").toEqual(Option.some("pr-1-r1"));
        yield* finishReview(1, "approved");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "withTheReviewOnAPrKeepsItsPlaceUntilTheAgentOrAHumanApproves",
    () =>
      gated(
        Run.new(
          new Fake((s) => {
            s.addPr(pr(1));
            s.addPr(pr(2));
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([
          [1, "Held(Reviewing)"],
          [2, "Held(Reviewing)"],
        ]);
        expect(yield* run.kinds(pr(1))).toEqual(["enqueued", "held"]);
        // A review starting says only that it joined: the agent's own review says what it found.
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED]);
        yield* finishReview(2, "asks");
        yield* finishReview(1, "asks");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([
          [1, "Held(ReviewAsks)"],
          [2, "Held(ReviewAsks)"],
        ]);
        // A human answers #2 first: it goes, and #1 keeps its place ahead of it once answered.
        yield* finishReview(2, "approved");
        yield* run.drain();
        expect(run.merged()).toEqual([2]);
        yield* finishReview(1, "changes");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(ReviewChanges)"]]);
        // The worker read GitHub before it caught up with the head: the review runs again.
        yield* finishReview(1, "stale");
        yield* run.tick();
        expect((yield* newestReview(1)).status).toBe("pending");
        yield* finishReview(1, "changes");
        // The author pushes: a new head, a new review.
        run.gh.state.push(pr(1), "pushed");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Reviewing)"]]);
        yield* finishReview(1, "approved");
        yield* run.drain();
        expect(run.merged()).toEqual([2, 1]);
      }),
  );

  // A review that failed asks no human anything: the PR is held as failed, and its status
  // comment says so and how to go on.
  test(
    "aFailedReviewHoldsThePrAsFailedAndSaysSo",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run);
        yield* run.tick();
        yield* finishReview(1, "failed");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(ReviewFailed)"]]);
        expect(run.commentsOn(pr(1)).at(-1)).toBe(onHold({ kind: "review_failed" }));
      }),
  );

  test(
    "aPrGoesOnOnceItsAuthorResolvesEveryCommentWithNoHuman",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run);
        const threads = (n: number) => {
          run.gh.state.pr(pr(1)).unresolvedThreads = n;
        };
        yield* run.tick();
        // The agent sent a finding back, in a thread the author has not resolved.
        yield* finishReview(1, "changes");
        yield* withSentBackFinding(1);
        threads(1);
        // Its review requested changes, as GitHub shows it: MergeLoop's own.
        const p = run.gh.state.pr(pr(1));
        p.reviewDecision = Option.some("CHANGES_REQUESTED");
        p.details = {
          ...p.details,
          latestOpinionatedReviews: [
            { state: "CHANGES_REQUESTED", viewerDidAuthor: true, author: Option.none() },
          ],
        };
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(ReviewChanges)"]]);
        expect(run.gh.state.dismissed).toEqual([]);
        // The author answers it and resolves the thread: no human approves, MergeLoop withdraws
        // its request for changes, and it merges.
        threads(0);
        yield* run.drain();
        expect(run.gh.state.dismissed).toEqual([1]);
        expect(run.gh.state.approved).toEqual([[1, "pr-1-v0"]]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "aReadFromBeforeTheReviewsThreadsNeverLetsThePrOn",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run);
        yield* run.tick();
        // The review posted its thread, but the lane's read of the PR is from before it.
        yield* finishReview(1, "changes");
        yield* withSentBackFinding(1);
        run.gh.state.liveThreads.set(pr(1), 1);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(ReviewChanges)"]]);
        expect(run.gh.state.approved).toEqual([]);
        expect((yield* newestReview(1)).status).toBe("changes");
        // The author resolves it: it goes on.
        run.gh.state.liveThreads.set(pr(1), 0);
        yield* run.drain();
        expect(run.gh.state.approved).toEqual([[1, "pr-1-v0"]]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "mergeloopApprovesTheHeadItsReviewApprovedOnce",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run);
        // Branch rules wait for an approval, which MergeLoop's own gives.
        run.gh.state.pr(pr(1)).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* run.tick();
        expect(run.gh.state.approved, "not reviewed yet").toEqual([]);
        yield* finishReview(1, "approved");
        // The tick that approves read the PR before: the next sees the approval.
        yield* run.tick();
        yield* run.drain();
        expect(run.gh.state.approved).toEqual([[1, "pr-1-v0"]]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "mergeloopApprovesAgainOnceGithubDismissesItsApprovalOnAPush",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run);
        const requireReview = (s: State) => {
          s.pr(pr(1)).reviewDecision = Option.some("REVIEW_REQUIRED");
        };
        requireReview(run.gh.state);
        yield* run.tick();
        yield* finishReview(1, "approved");
        yield* run.tick();
        expect(run.gh.state.approved).toEqual([[1, "pr-1-v0"]]);
        // The author pushes, and the branch's rules dismiss stale approvals.
        const s = run.gh.state;
        s.push(pr(1), "pushed");
        s.pr(pr(1)).details = { ...s.pr(pr(1)).details, latestOpinionatedReviews: [] };
        requireReview(s);
        yield* run.tick();
        yield* run.tick();
        expect(run.gh.state.approved.length, "not reviewed yet").toBe(1);
        yield* finishReview(1, "approved");
        yield* run.tick();
        expect(run.gh.state.approved).toEqual([
          [1, "pr-1-v0"],
          [1, "pushed"],
        ]);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.approved.length, "approved once a head").toBe(2);
      }),
  );

  test(
    "mergeloopNeverApprovesAPrItOpenedOrDidNotReview",
    // A PR the App opened: GitHub won't let it approve its own.
    () =>
      gated(
        Run.new(
          new Fake((s) => {
            s.addPr(pr(1));
            s.pr(pr(1)).viewerDidAuthor = true;
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run);
        yield* run.tick();
        yield* finishReview(1, "approved");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.approved).toEqual([]);
      }),
  );

  // Its second half, a workspace with the review off, on a run of its own.
  test(
    "mergeloopNeverApprovesAPrItOpenedOrDidNotReview: with the review off",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.approved).toEqual([]);
      }),
  );

  test(
    "anUnresolvedThreadHoldsAnApprovedPrUntilItIsResolved",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run);
        run.gh.state.pr(pr(1)).unresolvedThreads = 2;
        yield* run.tick();
        yield* finishReview(1, "approved");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(UnresolvedThreads { count: 2 })"]]);
        expect(run.lastComment()).toContain("2 review comments are unresolved");
        // One is resolved: the PR's comment says how many are left.
        run.gh.state.pr(pr(1)).unresolvedThreads = 1;
        yield* run.tick();
        expect(run.lastComment()).toContain("1 review comment is unresolved");
        // A workspace that does not require them lets it on.
        save(run, { ...ReviewSettings.DEFAULT_SETTINGS, require_resolved: false });
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "anAuthorPushDuringItsChecksWaitsForAReviewBeforeTheMerge",
    () => gated(Run.onTheLane(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        yield* run.tick();
        yield* finishReview(1, "approved");
        // The author pushes while the rebased head's checks run.
        run.gh.andThen((s) => {
          s.checksOn.set(s.head(pr(1)), new Map([["ci", "Pending"]]));
          s.push(pr(1), "author-push");
        });
        yield* run.tick();
        expect(run.merged(), "the push was never reviewed").toEqual([]);
        expect(yield* run.lane()).toEqual([[1, "Held(Reviewing)"]]);
        // Reviewed and approved: it merges.
        yield* finishReview(1, "approved");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "withTheReviewOffNothingWaitsForIt",
    () => gated(Run.new(new Fake((s) => s.addPr(pr(1))))),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(yield* reviewRows).toBe(0);
      }),
  );

  test(
    "aPrSaysItJoinedTheQueueWhileItsReviewRuns",
    () =>
      gated(
        Run.new(
          new Fake((s) => {
            s.addPr(pr(1));
            s.required = ["ci"];
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Reviewing)"]]);
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED]);
      }),
  );

  test(
    "aStackStartsEveryLayerReviewBeforeReportingTheFirstHold",
    () =>
      direct(
        Run.new(
          new Fake((s) => {
            s.addStack(pr(10), [pr(1), pr(2), pr(3)], [pr(2), pr(3)]);
            for (const [base, head, id] of [
              ["main", "one", "one"],
              ["one", "two", "two"],
              ["two", "three", "three"],
            ] as const)
              s.diffIds.set(`${base}\n${head}`, id);
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        save(run, on);
        const hold = yield* ask(
          run,
          [
            [1, "one", 0],
            [2, "two", 0],
            [3, "three", 0],
          ],
          true,
        );
        expect(Option.getOrUndefined(hold)).toMatchObject({ kind: "layer", number: 1 });
        expect((yield* newestReview(1)).head).toBe("one");
        expect((yield* newestReview(2)).head).toBe("two");
        expect((yield* newestReview(3)).head).toBe("three");
      }),
  );
});
