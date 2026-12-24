// Ported from the tests in `crates/store/src/review.rs` and `crates/store/tests/repeated_outcomes.rs`.
import { describe, expect, it } from "@effect/vitest";
import { Review, type ReviewStatus } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MAX_ROW_BYTES } from "../src/internal.ts";
import {
  asks,
  FINDINGS_MAX,
  type ReviewAnswers,
  type ReviewDone,
  type ReviewRecord,
  ReviewStore,
} from "../src/ReviewStore.ts";
import type { StoreError } from "../src/StoreError.ts";
import { DAY, exec, HOUR, Stores, T0, yieldingBetweenStatements } from "./support.ts";

const STALE = 600_000;

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** A clock that moves on a millisecond at each reading, as Postgres's `now()` does between calls. */
const clock = () => {
  let t = T0;
  return () => {
    t += 1;
    return t;
  };
};

const decodeJudged = Schema.decodeUnknownSync(Review.Judged);

const judged = (id: string, asked: boolean, overrides: Record<string, unknown> = {}) =>
  decodeJudged({
    id,
    kind: "security",
    title: "t",
    file: "a.rs",
    line: 3,
    confidence: 60,
    lean: "fine",
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
    evidence: { command: "cargo test", failed: true },
    asked,
    bar: 90,
    ...overrides,
  });

const done = (
  status: ReviewStatus.ReviewStatus,
  findings: ReadonlyArray<Review.Judged> = [],
  overrides: Partial<ReviewDone> = {},
): ReviewDone => ({
  status,
  error: Option.none(),
  refused: false,
  ranOut: Option.none(),
  summary: "s",
  findings,
  asked: [],
  ...overrides,
});

const asksDone = (): ReviewDone => done("asks", [judged("f1", true)], { asked: ["mona"] });

const outcomes = (r: ReviewRecord) => r.findings.map((f) => f.outcome);

const get = <A>(o: Option.Option<A>): A => Option.getOrThrow(o);

const answers = (entries: ReadonlyArray<readonly [string, Review.Answer]>): Review.Answers =>
  new Map(entries);

describe("ReviewStore", () => {
  /** A finished review of `head` of #8, with `findings`. */
  const finished = (
    now: () => number,
    head: string,
    status: ReviewStatus.ReviewStatus,
    findings: ReadonlyArray<Review.Judged>,
  ) =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(8, head, "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      expect(yield* store.finishReview(r.id, claim, done(status, findings), now())).toBe(true);
      return r.id;
    });

  it.effect("anApprovalHoldsForAHeadWithTheSameChanges", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "a", "main", Option.some("d"), Option.none(), now());
      expect(r.diffId).toEqual(Option.some("d"));
      const carry = (before: string, after: string) =>
        store.carryReview(7, before, after, "main", now());
      expect(yield* carry("a", "b")).toBe(false);
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", r.id);

      expect(yield* carry("a", "b")).toBe(true);
      const b = get(yield* store.latestReview(7));
      expect([b.headSha, b.status]).toEqual(["b", "approved"]);
      expect(b.diffId).toEqual(Option.some("d"));
      expect(yield* carry("a", "b")).toBe(false);

      // A queue fix's review waits, stale, for the head: starting it saves the head's id, and
      // keeps the approved head it reads on from.
      yield* store.reviewQueueChange(7, "b", "fixed", now());
      const fixed = yield* store.startReview(
        7,
        "fixed",
        "main",
        Option.some("f"),
        Option.some("other"),
        now(),
      );
      expect(fixed.diffId).toEqual(Option.some("f"));
      expect(fixed.sinceHead).toEqual(Option.some("b"));
      expect(yield* carry("b", "fixed")).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aPushOnAnApprovedHeadReadsOnFromIt", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(
        7,
        "pushed",
        "main",
        Option.some("e"),
        Option.some("approved"),
        now(),
      );
      expect(r.status).toBe("pending");
      expect(r.sinceHead).toEqual(Option.some("approved"));
      const claimed = get(yield* store.claimReview(STALE, now()));
      expect(claimed.sinceHead).toEqual(Option.some("approved"));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aWindowTakesThePrsFirstReviewedInItWithAllTheirReviews", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      // #1 was first reviewed 40 days ago, and a rebase carried its approval today.
      const old = yield* store.startReview(1, "a", "main", Option.none(), Option.none(), now());
      const carried = yield* store.startReview(1, "b", "main", Option.none(), Option.none(), now());
      yield* exec("UPDATE reviews SET created_at = ? WHERE id = ?", T0 - 40 * DAY, old.id);
      // #2 was first reviewed 10 days ago, and again today.
      const first = yield* store.startReview(2, "c", "main", Option.none(), Option.none(), now());
      const again = yield* store.startReview(2, "d", "main", Option.none(), Option.none(), now());
      yield* exec("UPDATE reviews SET created_at = ? WHERE id = ?", T0 - 10 * DAY, first.id);

      const ids = (rs: ReadonlyArray<ReviewRecord>) => rs.map((r) => r.id);
      expect(ids(yield* store.reviewsOfPrsSince(30, now()))).toEqual([again.id, first.id]);
      expect(ids(yield* store.reviewsOfPrsSince(60, now()))).toEqual([
        again.id,
        first.id,
        carried.id,
        old.id,
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("eachChangeKeepsWhatBecameOfItAndHowLongAHumanTook", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const change = (id: string, asked: boolean) =>
        judged(id, asked, { lean: "change", sent_back: !asked });
      let id = yield* finished(now, "aaa", "asks", [change("f1", true), change("f2", true)]);
      expect(get(yield* store.review(id)).waitedSecs).toEqual(Option.none());
      const a: ReviewAnswers = {
        answers: answers([
          ["f1", { call: "fine" }],
          ["f2", { call: "change", note: "" }],
        ]),
        by: "mona",
        note: "",
        status: "changes",
      };
      expect(yield* store.answerReview(id, a, now())).toBe(true);
      let r = get(yield* store.review(id));
      expect(outcomes(r)).toEqual([Option.some("dismissed"), Option.none()]);
      expect(Option.isSome(r.waitedSecs)).toBe(true);

      // The next head's review settles the rest, once.
      yield* store.settleFindings(id, [["f2", "fixed"]], now());
      yield* store.settleFindings(id, [["f2", "wrong"]], now());
      r = get(yield* store.review(id));
      expect(outcomes(r)).toEqual([Option.some("dismissed"), Option.some("fixed")]);

      // Withdrawn on the author's reply, and the rest resolved with no push.
      id = yield* finished(now, "bbb", "changes", [change("f1", false), change("f2", false)]);
      yield* store.withdrawFinding(id, "f1", "intended", now());
      yield* store.markThreaded(id, ["f2"], now());
      expect(yield* store.approveResolved(id, now())).toBe(true);
      expect(yield* store.approveResolved(id, now())).toBe(false);
      r = get(yield* store.review(id));
      expect(r.findings.map((f) => f.threaded)).toEqual([false, true]);
      expect(outcomes(r)).toEqual([Option.some("intended"), Option.some("dismissed")]);
      expect(r.waitedSecs).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aWithdrawnFindingLetsThePrOnOnceNothingIsSentBack", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(8, "bbb", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      const back = (id: string) => judged(id, false, { sent_back: true });
      const findings = [back("f1"), back("f2"), judged("f3", false)];
      expect(yield* store.finishReview(r.id, claim, done("changes", findings), now())).toBe(true);
      // The author's reply to a finding sent back is taken like a human's question.
      yield* store.addQuestion(r.id, "f1", "the caller holds the lock", "bot", now());
      const [taken, q] = get(yield* store.claimQuestion(STALE, now()));
      expect([taken.id, q.id]).toEqual([r.id, "q1"]);
      // Not sent back: nothing to withdraw.
      expect(yield* store.withdrawFinding(r.id, "f3", "wrong", now())).toEqual(Option.none());
      expect(yield* store.withdrawFinding(r.id, "f1", "wrong", now())).toEqual(
        Option.some("changes"),
      );
      expect(yield* store.withdrawFinding(r.id, "f2", "wrong", now())).toEqual(
        Option.some("approved"),
      );
      const after = get(yield* store.review(r.id));
      expect(after.status).toBe("approved");
      expect(after.findings.slice(0, 2).every((f) => f.withdrawn && !f.sent_back)).toBe(true);
      expect(outcomes(after)).toEqual([Option.some("wrong"), Option.some("wrong"), Option.none()]);
    }).pipe(Effect.provide(Stores)),
  );

  // The Rust test raced two retries with `tokio::join!` on two connections; one at a time, the
  // second of a pair finds the review pending.
  it.effect("authorRetriesAreAtomicExactHeadAndIndependentlyBounded", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const review = yield* store.startReview(
        7,
        "head-a",
        "main",
        Option.none(),
        Option.none(),
        now(),
      );
      expect(yield* store.retryAuthorReview(review.id, "head-a", "main", 3, now())).toBe(false);
      for (let attempt = 0; attempt <= 3; attempt++) {
        const claimed = get(yield* store.claimReview(STALE, now()));
        expect(yield* store.retryAuthorReview(review.id, "head-a", "main", 3, now())).toBe(false);
        const failed = done("failed", [], {
          error: Option.some("worker timeout"),
          summary: "",
        });
        expect(yield* store.finishReview(review.id, claimed.claim, failed, now())).toBe(true);
        expect(yield* store.retryAuthorReview(review.id, "head-b", "main", 3, now())).toBe(false);
        const first = yield* store.retryAuthorReview(review.id, "head-a", "main", 3, now());
        const duplicate = yield* store.retryAuthorReview(review.id, "head-a", "main", 3, now());
        expect(Number(first) + Number(duplicate)).toBe(attempt < 3 ? 1 : 0);
      }
      const fresh = yield* store.startReview(
        8,
        "approved",
        "main",
        Option.none(),
        Option.none(),
        now(),
      );
      const claim = get(yield* store.claimReview(STALE, now()));
      expect(claim.id).toBe(fresh.id);
      expect(yield* store.finishReview(fresh.id, claim.claim, done("approved"), now())).toBe(true);
      expect(yield* store.retryAuthorReview(fresh.id, "approved", "main", 3, now())).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("exactHeadLookupFindsAnOlderHeadAfterThePrReturnsToIt", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const first = yield* store.startReview(
        7,
        "head-a",
        "main",
        Option.none(),
        Option.none(),
        now(),
      );
      yield* store.startReview(7, "head-b", "main", Option.none(), Option.none(), now());
      expect(get(yield* store.latestReview(7)).headSha).toBe("head-b");
      expect(get(yield* store.reviewAtHead(7, "head-a")).id).toBe(first.id);
      expect(yield* store.reviewAtHead(7, "missing")).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aReviewRunsOncePerHeadAndWaitsForItsAnswers", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      expect(r.status).toBe("pending");
      // The same head is the same review.
      expect(
        (yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now())).id,
      ).toBe(r.id);

      const claimed = get(yield* store.claimReview(STALE, now()));
      expect([claimed.id, claimed.status]).toEqual([r.id, "running"]);
      expect(yield* store.claimReview(STALE, now())).toEqual(Option.none());

      const d = done("asks", [judged("f1", true), judged("f2", false)], { asked: ["mona"] });
      expect(yield* store.finishReview(r.id, claimed.claim, d, now())).toBe(true);
      expect(yield* store.finishReview(r.id, claimed.claim, d, now())).toBe(false);
      let latest = get(yield* store.latestReview(7));
      expect(latest.status).toBe("asks");
      expect(asks(latest).length).toBe(1);
      expect(latest.findings).toEqual(d.findings);

      const q = yield* store.addQuestion(r.id, "f1", "why?", "mona", now());
      expect(q.id).toBe("q1");
      const [taken, tq] = get(yield* store.claimQuestion(STALE, now()));
      expect([taken.id, tq.id]).toEqual([r.id, "q1"]);
      // Asked while the worker answers q1: no second worker takes q1 again.
      yield* store.addQuestion(r.id, "f1", "and?", "mona", now());
      expect(yield* store.claimQuestion(STALE, now())).toEqual(Option.none());
      yield* store.answerQuestion(r.id, taken.claim, "q1", { answer: "because" }, now());
      const [again, next] = get(yield* store.claimQuestion(STALE, now()));
      expect(next.id).toBe("q2");
      yield* store.answerQuestion(r.id, again.claim, "q2", { error: "no key" }, now());
      expect(yield* store.claimQuestion(STALE, now())).toEqual(Option.none());

      // A PR is told once per review where its answers go.
      expect(yield* store.nudgeReview(r.id, now())).toBe(true);
      expect(yield* store.nudgeReview(r.id, now())).toBe(false);
      // A note that failed to post is tried again.
      yield* store.releaseNudge(r.id);
      expect(yield* store.nudgeReview(r.id, now())).toBe(true);

      const a: ReviewAnswers = {
        answers: answers([["f1", { call: "change", note: "fix it" }]]),
        by: "mona",
        note: "",
        status: "changes",
      };
      expect(yield* store.answerReview(r.id, a, now())).toBe(true);
      expect(yield* store.answerReview(r.id, a, now())).toBe(false);
      latest = get(yield* store.review(r.id));
      expect(latest.status).toBe("changes");
      expect(latest.answers).toEqual(a.answers);
      expect(latest.questions[0]?.answer).toEqual(Option.some("because"));
      expect(latest.questions[1]?.error).toEqual(Option.some("no key"));

      // A review gone stale, as its worker read an older head, is started again.
      const stale = yield* store.startReview(9, "x", "main", Option.none(), Option.none(), now());
      const working = get(yield* store.claimReview(STALE, now()));
      expect(working.id).toBe(stale.id);
      expect(yield* store.staleReview(stale.id, working.claim, now())).toBe(true);
      const restarted = yield* store.startReview(
        9,
        "x",
        "main",
        Option.none(),
        Option.none(),
        now(),
      );
      expect([restarted.id, restarted.status]).toEqual([stale.id, "pending"]);

      // Sent back: no approval to carry over a rebase.
      yield* store.carryReview(7, "aaa", "rebased", "main", now());
      expect((yield* store.reviewsOf(7, 10)).length).toBe(1);
      // Nor anything for the queue's agent to go on from.
      yield* store.reviewQueueChange(7, "aaa", "fixed", now());
      expect((yield* store.reviewsOf(7, 10)).length).toBe(1);

      // A push: a new head, a new review, which the latest one is.
      const pushed = yield* store.startReview(
        7,
        "bbb",
        "main",
        Option.none(),
        Option.none(),
        now(),
      );
      expect(pushed.id).not.toBe(r.id);
      expect((yield* store.latestReviews([7])).map((x) => x.id)).toEqual([pushed.id]);
      expect((yield* store.reviewsOf(7, 10)).length).toBe(2);
      expect((yield* store.reviewsSince(30, now())).length).toBe(3);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aFailedRunWaitsBeforeItIsTriedAgain", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      yield* store.retryReview(r.id, claim, "the sandbox broke", 60_000, now());
      expect(yield* store.claimReview(STALE, now())).toEqual(Option.none());
      const after = get(yield* store.review(r.id));
      expect([after.status, after.attempts]).toEqual(["pending", 1]);
      // A run a restart cut short is taken again once stale.
      const other = yield* store.startReview(8, "ccc", "main", Option.none(), Option.none(), now());
      get(yield* store.claimReview(STALE, now()));
      expect(Option.map(yield* store.claimReview(0, now()), (x) => x.id)).toEqual(
        Option.some(other.id),
      );
      // Once its wait is over, the failed run is due again.
      expect(Option.map(yield* store.claimReview(STALE, T0 + 61_000), (x) => x.id)).toEqual(
        Option.some(r.id),
      );
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theNextWorkerTakesWhatARestartCutShortAtOnce", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const cut = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      get(yield* store.claimReview(STALE, now()));
      const asked = yield* store.startReview(8, "bbb", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      yield* store.finishReview(asked.id, claim, asksDone(), now());
      yield* store.addQuestion(asked.id, "f1", "why?", "mona", now());
      get(yield* store.claimQuestion(STALE, now()));
      expect(yield* store.claimReview(STALE, now())).toEqual(Option.none());
      expect(yield* store.claimQuestion(STALE, now())).toEqual(Option.none());

      expect(yield* store.releaseReviews(now())).toBe(2);

      expect(get(yield* store.claimReview(STALE, now())).id).toBe(cut.id);
      const [r] = get(yield* store.claimQuestion(STALE, now()));
      expect([r.id, r.status]).toEqual([asked.id, "asks"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aWorkerThatLostTheQueueLockChangesNothing", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      const old = get(yield* store.claimReview(STALE, now())).claim;
      const asked = yield* store.startReview(8, "bbb", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      const d = asksDone();
      yield* store.finishReview(asked.id, claim, d, now());
      const q = yield* store.addQuestion(asked.id, "f1", "why?", "mona", now());
      const [taken] = get(yield* store.claimQuestion(STALE, now()));

      // The next instance takes the lock and both runs, while the old worker runs on.
      yield* store.releaseReviews(now());
      const fresh = get(yield* store.claimReview(STALE, now())).claim;
      const [retaken] = get(yield* store.claimQuestion(STALE, now()));

      expect(yield* store.finishReview(r.id, old, d, now())).toBe(false);
      yield* store.retryReview(r.id, old, "late", 60_000, now());
      yield* store.staleReview(r.id, old, now());
      const held = get(yield* store.review(r.id));
      expect([held.status, held.attempts]).toEqual(["running", 0]);
      expect(
        yield* store.answerQuestion(asked.id, taken.claim, q.id, { answer: "late" }, now()),
      ).toBe(false);
      const open = get(yield* store.review(asked.id));
      expect(Review.pending(open.questions[0] as Review.Question)).toBe(true);

      expect(yield* store.finishReview(r.id, fresh, d, now())).toBe(true);
      expect(
        yield* store.answerQuestion(asked.id, retaken.claim, q.id, { answer: "because" }, now()),
      ).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theQueuesAgentChangingAnApprovedPrStartsAReviewOfThatChange", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      const approved = done("approved", [judged("f1", false)]);
      yield* store.finishReview(r.id, claim, approved, now());
      yield* store.reviewQueueChange(7, "aaa", "fixed", now());
      let next = get(yield* store.latestReview(7));
      expect(next.status).toBe("stale");
      expect(next.sinceHead).toEqual(Option.some("aaa"));
      expect(yield* store.claimReview(0, now())).toEqual(Option.none());
      expect(next.findings).toEqual([]);

      // A second fix before that review ends goes on from the same approval.
      yield* store.reviewQueueChange(7, "fixed", "fixed again", now());
      const last = get(yield* store.latestReview(7));
      expect(last.headSha).toBe("fixed again");
      expect(last.sinceHead).toEqual(Option.some("aaa"));

      // Once that review approves, the next fix goes on from it.
      const started = yield* store.startReview(
        7,
        "fixed again",
        "main",
        Option.none(),
        Option.none(),
        now(),
      );
      expect(started.sinceHead).toEqual(Option.some("aaa"));
      expect(started.status).toBe("pending");
      const again = get(yield* store.claimReview(STALE, now())).claim;
      yield* store.finishReview(last.id, again, approved, now());
      yield* store.reviewQueueChange(7, "fixed again", "fixed once more", now());
      next = get(yield* store.latestReview(7));
      expect(next.sinceHead).toEqual(Option.some("fixed again"));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("anApprovalHoldsForTheHeadsTheQueueMakes", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      const approved = done("approved", [judged("f1", false)]);
      yield* store.finishReview(r.id, claim, approved, now());
      yield* store.carryReview(7, "aaa", "rebased", "main", now());
      const carried = get(yield* store.latestReview(7));
      expect(carried.headSha).toBe("rebased");
      expect(carried.status).toBe("approved");
      expect(carried.findings).toEqual(approved.findings);
      // Nothing waits for the agent.
      expect(yield* store.claimReview(0, now())).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  // From `crates/store/tests/repeated_outcomes.rs`: settling a recurring finding settles each
  // request counted by review stats.
  describe("repeatedOutcomes", () => {
    const recurring = (now: () => number, head: string, asked: boolean) =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* store.startReview(8, head, "main", Option.none(), Option.none(), now());
        const claim = get(yield* store.claimReview(STALE, now()));
        expect(claim.id).toBe(r.id);
        const finding = decodeJudged({
          id: "f1",
          kind: "other",
          title: "Retry never stops",
          confidence: 100,
          lean: "change",
          finding: "The retry loop has no bound.",
          sent_back: !asked,
          asked,
          threaded: true,
          bar: 80,
        });
        const d = done(asked ? "asks" : "changes", [finding], { summary: "" });
        expect(yield* store.finishReview(r.id, claim.claim, d, now())).toBe(true);
        return r.id;
      });

    const bothSettled = (first: number, second: number, outcome: Review.Outcome) =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const reviews = yield* store.reviewsOf(8, 10);
        expect(reviews.length).toBe(2);
        for (const id of [second, first]) {
          const r = reviews.find((x) => x.id === id) as ReviewRecord;
          expect(r.findings[0]?.outcome).toEqual(Option.some(outcome));
        }
      });

    it.effect("withdrawingARecurringFindingSettlesEveryRequest", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const now = clock();
        const first = yield* recurring(now, "first", false);
        const second = yield* recurring(now, "second", false);
        yield* store.withdrawFinding(second, "f1", "wrong", now());
        yield* bothSettled(first, second, "wrong");
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("anIntendedRecurringFindingSettlesEveryRequest", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const now = clock();
        const first = yield* recurring(now, "first", false);
        const second = yield* recurring(now, "second", false);
        yield* store.withdrawFinding(second, "f1", "intended", now());
        yield* bothSettled(first, second, "intended");
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("resolvingARecurringThreadSettlesEveryRequest", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const now = clock();
        const first = yield* recurring(now, "first", false);
        const second = yield* recurring(now, "second", false);
        expect(yield* store.approveResolved(second, now())).toBe(true);
        yield* bothSettled(first, second, "dismissed");
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("aHumanDismissingARecurringFindingSettlesEveryRequest", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const now = clock();
        const first = yield* recurring(now, "first", false);
        const second = yield* recurring(now, "second", true);
        const a: ReviewAnswers = {
          answers: answers([["f1", { call: "fine" }]]),
          by: "mona",
          note: "",
          status: "approved",
        };
        expect(yield* store.answerReview(second, a, now())).toBe(true);
        yield* bothSettled(first, second, "dismissed");
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("reclaimingAStaleReviewLeaseCountsAgainstAttempts", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const now = clock();
        const review = yield* store.startReview(
          9,
          "head",
          "main",
          Option.none(),
          Option.none(),
          now(),
        );
        const first = get(yield* store.claimReview(STALE, now()));
        expect(first.attempts).toBe(0);
        yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0 - 2 * HOUR, review.id);
        const reclaimed = get(yield* store.claimReview(STALE, now()));
        expect(reclaimed.id).toBe(review.id);
        expect(reclaimed.attempts).toBe(1);
      }).pipe(Effect.provide(Stores)),
    );
  });

  // New in the per-repo store.

  it.effect("aCarriedReviewKeepsItsQuestions", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      yield* store.finishReview(r.id, claim, done("approved", [judged("f1", false)]), now());
      yield* store.addQuestion(r.id, "f1", "why?", "mona", now());
      expect(yield* store.carryReview(7, "aaa", "rebased", "main", now())).toBe(true);
      const carried = get(yield* store.latestReview(7));
      expect(carried.questions.map((q) => [q.id, q.question])).toEqual([["q1", "why?"]]);
      // Its own: a question on one is not on the other.
      yield* store.addQuestion(carried.id, "f1", "and?", "mona", now());
      expect(get(yield* store.review(r.id)).questions.length).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("answersKeepCodePointOrderAsABTreeMap", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), now());
      const { claim } = get(yield* store.claimReview(STALE, now()));
      yield* store.finishReview(r.id, claim, asksDone(), now());
      // `JSON.stringify` would put the integer-like key first, and UTF-16 order puts U+FFFD
      // before an astral character; serde writes code point order.
      const a: ReviewAnswers = {
        answers: answers([
          ["\u{1F600}", { call: "fine" }],
          ["b", { call: "fine" }],
          ["10", { call: "fine" }],
          ["�", { call: "fine" }],
          ["2", { call: "change", note: "n" }],
        ]),
        by: "mona",
        note: "",
        status: "approved",
      };
      yield* store.answerReview(r.id, a, now());
      const [row] = (yield* exec(
        "SELECT answers FROM reviews WHERE id = ?",
        r.id,
      )) as ReadonlyArray<{
        answers: string;
      }>;
      expect(row?.answers).toBe(
        '{"10":{"call":"fine"},"2":{"call":"change","note":"n"},"b":{"call":"fine"},"�":{"call":"fine"},"\u{1F600}":{"call":"fine"}}',
      );
      expect([...get(yield* store.review(r.id)).answers.keys()]).toEqual([
        "10",
        "2",
        "b",
        "�",
        "\u{1F600}",
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aHumansWaitRoundsHalfAwayFromZero", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      const { claim } = get(yield* store.claimReview(STALE, T0));
      yield* store.finishReview(r.id, claim, asksDone(), T0);
      const a: ReviewAnswers = { answers: new Map(), by: "mona", note: "", status: "approved" };
      yield* store.answerReview(r.id, a, T0 + 2_500);
      expect(get(yield* store.review(r.id)).waitedSecs).toEqual(Option.some(3));
      // An answer before the ask, as a clock set back would make, waited no time.
      yield* exec("UPDATE reviews SET answered_at = ? WHERE id = ?", T0 - 5_000, r.id);
      expect(get(yield* store.review(r.id)).waitedSecs).toEqual(Option.some(0));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theNextQuestionUsesThePartialIndex", () =>
    Effect.gen(function* () {
      const plan = (yield* exec(
        `EXPLAIN QUERY PLAN SELECT 1 FROM review_questions q
         WHERE q.review = 1 AND q.answer IS NULL AND q.error IS NULL`,
      )) as ReadonlyArray<{ detail: string }>;
      expect(plan.map((p) => p.detail).join("\n")).toContain("review_questions_open");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("latestReviewsTakesManyPrs", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const now = clock();
      for (const [pr, head] of [
        [3, "a"],
        [1, "b"],
        [3, "c"],
      ] as const) {
        yield* store.startReview(pr, head, "main", Option.none(), Option.none(), now());
      }
      const prs = Array.from({ length: 200 }, (_, i) => i + 1);
      expect((yield* store.latestReviews(prs)).map((r) => [r.number, r.headSha])).toEqual([
        [1, "b"],
        [3, "c"],
      ]);
      expect(yield* store.latestReviews([])).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  // A claim is one statement: whatever runs between a caller's statements, it returns the row
  // it wrote. The reviewer's interleaving: a release and a second worker's claim between a
  // claim's `UPDATE` and its read-back gave both workers the same fence.
  it.effect("aClaimReturnsTheRowItWroteWhateverRunsBetweenStatements", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      const [first, second] = yield* yieldingBetweenStatements(
        Effect.all(
          [
            store.claimReview(STALE, T0),
            Effect.andThen(store.releaseReviews(T0), store.claimReview(STALE, T0)),
          ],
          { concurrency: "unbounded" },
        ),
      );
      const [a, b] = [get(first), get(second)];
      expect([a.status, b.status]).toEqual(["running", "running"]);
      expect(a.claim).not.toBe(b.claim);
      // Only the latest fence writes.
      const [stale, fresh] = a.claim < b.claim ? [a, b] : [b, a];
      expect(yield* store.finishReview(r.id, stale.claim, done("approved"), T0)).toBe(false);
      expect(yield* store.finishReview(r.id, fresh.claim, done("approved"), T0)).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aQuestionClaimReturnsTheRowItWroteWhateverRunsBetweenStatements", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(8, "bbb", "main", Option.none(), Option.none(), T0);
      const { claim } = get(yield* store.claimReview(STALE, T0));
      yield* store.finishReview(r.id, claim, asksDone(), T0);
      yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
      const [first, second] = yield* yieldingBetweenStatements(
        Effect.all(
          [
            store.claimQuestion(STALE, T0),
            Effect.andThen(store.releaseReviews(T0), store.claimQuestion(STALE, T0)),
          ],
          { concurrency: "unbounded" },
        ),
      );
      const [[a], [b]] = [get(first), get(second)];
      expect(a.claim).not.toBe(b.claim);
      const [stale, fresh] = a.claim < b.claim ? [a, b] : [b, a];
      expect(yield* store.answerQuestion(r.id, stale.claim, "q1", { answer: "x" }, T0)).toBe(false);
      expect(yield* store.answerQuestion(r.id, fresh.claim, "q1", { answer: "y" }, T0)).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aReadIsNeverTornBetweenAReviewAndItsQuestions", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(8, "bbb", "main", Option.none(), Option.none(), T0);
      const { claim } = get(yield* store.claimReview(STALE, T0));
      yield* store.finishReview(r.id, claim, asksDone(), T0);
      const [read] = yield* yieldingBetweenStatements(
        Effect.all([store.review(r.id), store.addQuestion(r.id, "f1", "why?", "mona", T0 + 5)], {
          concurrency: "unbounded",
        }),
      );
      // Its questions are those of the row as read: none and the old `updated_at`, or both new.
      const seen = get(read);
      expect(seen.questions.length === 0).toBe(seen.updatedAt === "2026-12-08T12:00:00.000Z");
    }).pipe(Effect.provide(Stores)),
  );

  // A Worker's clock stands still within a step: "as old as" the cutoff is old enough.

  it.effect("aStaleOfZeroReclaimsAtTheSameInstant", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      const first = get(yield* store.claimReview(STALE, T0));
      expect(yield* store.claimReview(STALE, T0)).toEqual(Option.none());
      const again = get(yield* store.claimReview(0, T0));
      expect([again.id, again.attempts, again.claim]).toEqual([r.id, 1, first.claim + 1]);

      yield* store.finishReview(r.id, again.claim, asksDone(), T0);
      yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
      get(yield* store.claimQuestion(STALE, T0));
      expect(yield* store.claimQuestion(STALE, T0)).toEqual(Option.none());
      expect(Option.isSome(yield* store.claimQuestion(0, T0))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("questionsAskedInTheSameMillisecondAreTakenInTheOrderAsked", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const ids: Array<number> = [];
      for (const [pr, head] of [
        [7, "aaa"],
        [8, "bbb"],
      ] as const) {
        const r = yield* store.startReview(pr, head, "main", Option.none(), Option.none(), T0);
        const { claim } = get(yield* store.claimReview(STALE, T0));
        yield* store.finishReview(r.id, claim, asksDone(), T0);
        ids.push(r.id);
      }
      const [older, newer] = ids as [number, number];
      // The newer review is asked first: `updated_at` ties, and the review id would win.
      yield* store.addQuestion(newer, "f1", "first", "mona", T0);
      yield* store.addQuestion(older, "f1", "second", "mona", T0);
      const [taken, q] = get(yield* store.claimQuestion(STALE, T0));
      expect([taken.id, q.question]).toEqual([newer, "first"]);
      const [next] = get(yield* store.claimQuestion(STALE, T0));
      expect(next.id).toBe(older);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aRetryAfterZeroIsDueAtOnce", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      let { claim } = get(yield* store.claimReview(STALE, T0));
      yield* store.retryReview(r.id, claim, "broke", 0, T0);
      ({ claim } = get(yield* store.claimReview(STALE, T0)));
      yield* store.retryReview(r.id, claim, "broke", 1, T0);
      expect(yield* store.claimReview(STALE, T0)).toEqual(Option.none());
      expect(Option.isSome(yield* store.claimReview(STALE, T0 + 1))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aNudgeAtTheSameInstantIsStillOnce", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      const { claim } = get(yield* store.claimReview(STALE, T0));
      yield* store.finishReview(r.id, claim, asksDone(), T0);
      expect(yield* store.nudgeReview(r.id, T0)).toBe(true);
      expect(yield* store.nudgeReview(r.id, T0)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aQuestionForAMissingReviewIsRefused", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      expect((yield* Effect.flip(store.addQuestion(999, "f1", "why?", "mona", T0))).message).toBe(
        "no review 999",
      );
      // The foreign key holds as well, for a write that goes round the store.
      const refused = yield* Effect.flip(
        exec(
          "INSERT INTO review_questions (review, position, id, finding, question, asked_by) VALUES (999, 1, 'q1', 'f', 'q', 'b')",
        ),
      );
      expect(refused.reason._tag).toBe("ConstraintError");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "twentyFiveFindingsWithOversizedEvidenceAreStoredCappedAndFlagged",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
        const { claim } = get(yield* store.claimReview(STALE, T0));
        const big = (id: string) =>
          judged(id, false, {
            evidence: {
              command: "t",
              output: `head${"o".repeat(1_000_000)}tail`,
              patch: `+line\n`.repeat(400_000),
            },
          });
        const findings = Array.from({ length: FINDINGS_MAX }, (_, i) => big(`f${i + 1}`));
        expect(yield* store.finishReview(r.id, claim, done("changes", findings), T0)).toBe(true);
        const back = get(yield* store.review(r.id));
        expect(back.findings.map((f) => f.finding.id)).toEqual(findings.map((f) => f.finding.id));
        for (const f of back.findings) {
          const e = get(f.finding.evidence);
          expect(bytes(e.output)).toBe(Review.EVIDENCE_OUTPUT_MAX_BYTES);
          expect(e.output.endsWith("tail")).toBe(true);
          expect(bytes(e.patch)).toBeLessThanOrEqual(Review.EVIDENCE_PATCH_MAX_BYTES);
          expect(e.patch.endsWith("\n")).toBe(true);
          expect(e.truncated).toEqual(Option.some(["output", "patch"]));
        }
        const [rows] = (yield* exec(
          `SELECT count(*) AS n, max(length(CAST(finding AS BLOB))) AS widest,
           sum(length(CAST(finding AS BLOB))) AS total
         FROM review_findings WHERE review = ?`,
          r.id,
        )) as ReadonlyArray<{ n: number; widest: number; total: number }>;
        expect(rows?.n).toBe(FINDINGS_MAX);
        expect(rows?.widest).toBeLessThan(MAX_ROW_BYTES);
        // Every write caps: a later edit stores the same, flags kept.
        yield* store.markThreaded(r.id, ["f1"], T0);
        expect(get(yield* store.review(r.id)).findings[0]?.finding.evidence).toEqual(
          back.findings[0]?.finding.evidence,
        );
      }).pipe(Effect.provide(Stores)),
    // Some 50 MB through SQLite and back, twice.
    30_000,
  );

  it.effect("evidenceWithinTheLimitsIsStoredAsBefore", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      const { claim } = get(yield* store.claimReview(STALE, T0));
      const f = judged("f1", false);
      yield* store.finishReview(r.id, claim, done("changes", [f]), T0);
      const [row] = (yield* exec("SELECT finding FROM review_findings")) as ReadonlyArray<{
        finding: string;
      }>;
      expect(row?.finding).toBe(JSON.stringify(Schema.encodeSync(Review.Judged)(f)));
      expect(row?.finding).not.toContain("truncated");
      expect(get(yield* store.review(r.id)).findings).toEqual([f]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aFindingPastTheSizeLimitOrTooManyAreRefusedBeforeTheyAreWritten", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "aaa", "main", Option.none(), Option.none(), T0);
      const { claim } = get(yield* store.claimReview(STALE, T0));
      // The caps leave the rest of a finding: the size check is the last line of defence.
      const huge = judged("f1", false, { finding: "w".repeat(MAX_ROW_BYTES + 1) });
      const e = yield* Effect.flip(store.finishReview(r.id, claim, done("changes", [huge]), T0));
      expect([e._tag, e.table]).toEqual(["StoreError", "review_findings"]);
      const many = Array.from({ length: FINDINGS_MAX + 1 }, (_, i) => judged(`f${i}`, false));
      const tooMany = yield* Effect.flip(
        store.finishReview(r.id, claim, done("changes", many), T0),
      );
      expect(tooMany.message).toContain(`at most ${FINDINGS_MAX}`);
      // Nothing was written: the claim still holds.
      expect(get(yield* store.review(r.id)).status).toBe("running");
      expect(
        yield* store.finishReview(r.id, claim, done("changes", [judged("f1", false)]), T0),
      ).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("findingsAreReadByTheirReview", () =>
    Effect.gen(function* () {
      const plan = (yield* exec(
        `EXPLAIN QUERY PLAN SELECT r.id, f.finding FROM (SELECT * FROM reviews WHERE number = 7)
         r LEFT JOIN review_findings f ON f.review = r.id ORDER BY r.id DESC, f.position`,
      )) as ReadonlyArray<{ detail: string }>;
      const details = plan.map((p) => p.detail).join("\n");
      expect(details).toContain("sqlite_autoindex_review_findings_1");
      expect(details).toContain("reviews_by_pr");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aNegativeOrFractionalArgumentIsRefused", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const all: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        store.reviewsOf(7, -1),
        store.claimReview(1.5, T0),
        store.claimQuestion(STALE, -T0),
        store.retryReview(1, 0, "e", -5, T0),
        store.waitReview(1, 0, -5, T0),
        store.reviewsSince(0.5, T0),
      ];
      for (const refused of all) {
        const e = yield* Effect.flip(refused);
        expect([e._tag, e.message]).toEqual(["StoreError", expect.stringContaining("integer")]);
      }
    }).pipe(Effect.provide(Stores)),
  );
});

describe("ReviewStore's record of the attempts sent", () => {
  /** A review claimed once, and the attempt of that claim. */
  const claimed = Effect.gen(function* () {
    const store = yield* ReviewStore;
    const r = yield* store.startReview(7, "h", "main", Option.none(), Option.none(), T0);
    const held = Option.getOrThrow(yield* store.claimReview(STALE, T0));
    return {
      store,
      r,
      claim: held.claim,
      at: { review: r.id, kind: "review", attempt: held.claim } as const,
    };
  });

  it.effect("recordsAnAttemptOnceUnderItsClaimKeepingItsFirstTime", () =>
    Effect.gen(function* () {
      const { store, r, at } = yield* claimed;
      expect(yield* store.isAttemptAwaited(at)).toBe(false);
      expect(yield* store.attemptAwaited(at, T0 + 1)).toBe(true);
      // Replayed: nothing new, its first time kept.
      expect(yield* store.attemptAwaited(at, T0 + 9)).toBe(true);
      expect(yield* store.attemptsAwaiting(r.id)).toEqual([{ attempt: at, awaitedAt: T0 + 1 }]);
      expect(yield* store.isAttemptAwaited(at)).toBe(true);
      // Another claim's attempt, or none while the review does not run: not recorded.
      expect(yield* store.attemptAwaited({ ...at, attempt: at.attempt + 1 }, T0 + 2)).toBe(false);
      // Its review stale: a replay is told it is not recorded, though its row stands.
      yield* store.staleReview(r.id, at.attempt, T0 + 3);
      expect(yield* store.attemptAwaited({ ...at, attempt: at.attempt }, T0 + 4)).toBe(false);
      expect(yield* store.attemptHolds(at)).toBe(false);
      const after = yield* store.startReview(8, "h", "main", Option.none(), Option.none(), T0);
      expect(
        yield* store.attemptAwaited({ review: after.id, kind: "review", attempt: 1 }, T0 + 4),
      ).toBe(false);
      expect(yield* store.attemptsAwaiting(after.id)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("forgetsAnAttemptOnlyUnderTheClaimThatSettlesItAndNeverOneConcluded", () =>
    Effect.gen(function* () {
      const { store, r, at, claim } = yield* claimed;
      yield* store.attemptAwaited(at, T0 + 1);
      expect(yield* store.attemptForgotten(at, claim + 1)).toBe(false);
      expect(yield* store.attemptForgotten(at, claim)).toBe(true);
      expect(yield* store.attemptForgotten(at, claim)).toBe(false);
      expect(yield* store.attemptsAwaiting(r.id)).toEqual([]);
      // One a delivery concluded is never forgotten.
      yield* store.attemptAwaited(at, T0 + 2);
      expect(yield* store.attemptConcluded(at, T0 + 3)).toBe(true);
      expect(yield* store.attemptForgotten(at, claim)).toBe(false);
      expect(yield* exec("SELECT concluded_at FROM review_attempts")).toEqual([
        { concluded_at: T0 + 3 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("concludesAnAttemptOnceWhateverBecameOfItsClaim", () =>
    Effect.gen(function* () {
      const { store, r, at } = yield* claimed;
      yield* store.attemptAwaited(at, T0 + 1);
      // Its review no longer running: its delivery still concludes it, once.
      yield* store.staleReview(r.id, at.attempt, T0 + 2);
      expect(yield* store.attemptConcluded(at, T0 + 3)).toBe(true);
      expect(yield* store.attemptConcluded(at, T0 + 4)).toBe(false);
      expect([yield* store.isAttemptAwaited(at), yield* store.attemptsAwaiting(r.id)]).toEqual([
        false,
        [],
      ]);
      expect(yield* store.attemptConcluded({ ...at, attempt: 9 }, T0 + 5)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("listsTheAttemptsAwaitingOldestFirst", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "h", "main", Option.none(), Option.none(), T0);
      const first = Option.getOrThrow(yield* store.claimReview(STALE, T0));
      const one = { review: r.id, kind: "review", attempt: first.claim } as const;
      yield* store.attemptAwaited(one, T0 + 1);
      // Its claim lost: taken again past the lease, and attempted again.
      const second = Option.getOrThrow(yield* store.claimReview(STALE, T0 + STALE));
      const two = { review: r.id, kind: "review", attempt: second.claim } as const;
      yield* store.attemptAwaited(two, T0 + STALE + 1);
      expect(yield* store.attemptsAwaiting(r.id)).toEqual([
        { attempt: one, awaitedAt: T0 + 1 },
        { attempt: two, awaitedAt: T0 + STALE + 1 },
      ]);
      // An answer's attempt of a review that does not ask is not recorded.
      const q = yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
      const answer = {
        review: r.id,
        kind: "answer",
        question: q.id,
        attempt: second.claim,
      } as const;
      expect(yield* store.attemptAwaited(answer, T0 + STALE + 2)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refusesAnAttemptThatIsNone", () =>
    Effect.gen(function* () {
      const { store, at } = yield* claimed;
      for (const bad of [
        store.attemptAwaited({ ...at, attempt: 0 }, T0),
        store.attemptAwaited({ ...at, review: -1 }, T0),
        store.attemptAwaited({ ...at, attempt: 1.5 }, T0),
        store.attemptAwaited(at, -1),
        store.attemptAwaited({ review: at.review, kind: "answer", question: "", attempt: 1 }, T0),
        store.attemptForgotten(at, 0),
      ])
        expect((yield* Effect.flip(bad))._tag).toBe("StoreError");
    }).pipe(Effect.provide(Stores)),
  );

  /** A review that asks, its question claimed: the claim the answer's attempt runs under. */
  const askingClaimed = (pr: number) =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(pr, "h", "main", Option.none(), Option.none(), T0);
      const held = get(yield* store.claimReview(STALE, T0));
      yield* store.finishReview(r.id, held.claim, asksDone(), T0);
      const q = yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
      const [taken] = get(yield* store.claimQuestion(STALE, T0 + 1));
      const at = { review: r.id, kind: "answer", question: q.id, attempt: taken.claim } as const;
      return { store, r, q, at };
    });

  it.effect("tellsAReplayPastItsFenceOrItsConclusionThatItIsNotRecorded", () =>
    Effect.gen(function* () {
      const { store, r, at } = yield* claimed;
      expect(yield* store.attemptAwaited(at, T0 + 1)).toBe(true);
      yield* store.attemptConcluded(at, T0 + 2);
      // Concluded: a replay is not recorded, whatever its claim.
      expect(yield* store.attemptAwaited(at, T0 + 3)).toBe(false);
      // Its claim superseded by a later one: a replay of the first is not recorded.
      yield* store.staleReview(r.id, at.attempt, T0 + 4);
      const r2 = yield* store.startReview(7, "h", "main", Option.none(), Option.none(), T0 + 5);
      const again = get(yield* store.claimReview(STALE, T0 + 5));
      expect(again.claim).toBeGreaterThan(at.attempt);
      expect(yield* store.attemptAwaited({ ...at, review: r2.id }, T0 + 6)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("fencesAnAnswersAttemptByItsReviewsClaimAndItsOpenQuestion", () =>
    Effect.gen(function* () {
      const { store, r, q, at } = yield* askingClaimed(7);
      expect(yield* store.attemptHolds(at)).toBe(true);
      expect(yield* store.attemptAwaited(at, T0 + 2)).toBe(true);
      // An older claim's worker records nothing beside it, and forgets nothing of it.
      const stale = { ...at, attempt: at.attempt - 1 };
      expect(yield* store.attemptAwaited(stale, T0 + 3)).toBe(false);
      expect(yield* store.attemptForgotten(at, at.attempt - 1)).toBe(false);
      expect(yield* store.isAttemptAwaited(at)).toBe(true);
      // Answered: the question no longer open, nothing more recorded under it.
      yield* exec(
        "UPDATE review_questions SET answer = 'it holds' WHERE review = ? AND id = ?",
        r.id,
        q.id,
      );
      expect(yield* store.attemptAwaited({ ...at, attempt: at.attempt }, T0 + 4)).toBe(false);
      expect(yield* store.attemptHolds(at)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("recordsNoAnswersAttemptOnAReviewNoLongerAsking", () =>
    Effect.gen(function* () {
      const { store, r, at } = yield* askingClaimed(7);
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", r.id);
      expect(yield* store.attemptAwaited(at, T0 + 2)).toBe(false);
      // The same question id on another review is not this one's.
      const other = yield* askingClaimed(8);
      expect(yield* store.attemptAwaited({ ...other.at, review: r.id }, T0 + 3)).toBe(false);
      expect(yield* store.attemptAwaited(other.at, T0 + 3)).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("recordsNoFreshAttemptOnAReviewNotRunningThoughItsClaimMatches", () =>
    Effect.gen(function* () {
      const { store, r, at } = yield* claimed;
      yield* store.staleReview(r.id, at.attempt, T0 + 1);
      expect(yield* store.attemptAwaited(at, T0 + 2)).toBe(false);
      expect(yield* store.attemptsAwaiting(r.id)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("forgetsAndConcludesOnlyTheAttemptItNames", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // Two reviews, each with attempt 1 awaited, and the first's second attempt.
      const a = yield* store.startReview(7, "h", "main", Option.none(), Option.none(), T0);
      const b = yield* store.startReview(8, "h", "main", Option.none(), Option.none(), T0);
      const ca = get(yield* store.claimReview(STALE, T0));
      const cb = get(yield* store.claimReview(STALE, T0));
      const at = (review: number, attempt: number) =>
        ({ review, kind: "review", attempt }) as const;
      yield* store.attemptAwaited(at(a.id, ca.claim), T0 + 1);
      yield* store.attemptAwaited(at(b.id, cb.claim), T0 + 1);
      const ca2 = get(yield* store.claimReview(STALE, T0 + STALE));
      const cb2 = get(yield* store.claimReview(STALE, T0 + STALE));
      expect([ca2.id, cb2.id]).toEqual([a.id, b.id]);
      yield* store.attemptAwaited(at(a.id, ca2.claim), T0 + STALE + 1);
      // Forgetting the first's attempt 1 under its current claim takes neither its attempt 2 nor
      // the second review's attempt 1.
      expect(yield* store.attemptForgotten(at(a.id, ca.claim), ca2.claim)).toBe(true);
      expect((yield* store.attemptsAwaiting(a.id)).map((x) => x.attempt.attempt)).toEqual([
        ca2.claim,
      ]);
      expect((yield* store.attemptsAwaiting(b.id)).map((x) => x.attempt.attempt)).toEqual([
        cb.claim,
      ]);
      // Concluding the second's attempt concludes nothing of the first's.
      expect(yield* store.attemptConcluded(at(b.id, cb.claim), T0 + STALE + 2)).toBe(true);
      expect((yield* store.attemptsAwaiting(a.id)).map((x) => x.attempt.attempt)).toEqual([
        ca2.claim,
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("concludesNoEarlierThanItWasAwaitedAndRefusesATimeThatIsNone", () =>
    Effect.gen(function* () {
      const { store, at } = yield* claimed;
      yield* store.attemptAwaited(at, T0 + 50);
      // A clock read behind the record's: concluded at the record's own time.
      expect(yield* store.attemptConcluded(at, T0 + 10)).toBe(true);
      expect(yield* exec("SELECT awaited_at, concluded_at FROM review_attempts")).toEqual([
        { awaited_at: T0 + 50, concluded_at: T0 + 50 },
      ]);
      expect((yield* Effect.flip(store.attemptConcluded(at, -1)))._tag).toBe("StoreError");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("listsAttemptsAwaitedInTheSameMillisecondByTheirAttempt", () =>
    Effect.gen(function* () {
      const { store, r, at } = yield* askingClaimed(7);
      // The review's own run at the answer's claim, beside the answer's attempt, both at once.
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'review', '', ?, ?)",
        r.id,
        at.attempt + 1,
        T0 + 9,
      );
      yield* store.attemptAwaited(at, T0 + 9);
      expect(
        (yield* store.attemptsAwaiting(r.id)).map((x) => [x.attempt.kind, x.attempt.attempt]),
      ).toEqual([
        ["answer", at.attempt],
        ["review", at.attempt + 1],
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("concludesOnlyItsOwnReviewsAttempt", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const a = yield* store.startReview(7, "h", "main", Option.none(), Option.none(), T0);
      const b = yield* store.startReview(8, "h", "main", Option.none(), Option.none(), T0);
      const ca = get(yield* store.claimReview(STALE, T0));
      const cb = get(yield* store.claimReview(STALE, T0));
      const at = (review: number, attempt: number) =>
        ({ review, kind: "review", attempt }) as const;
      yield* store.attemptAwaited(at(a.id, ca.claim), T0 + 1);
      yield* store.attemptAwaited(at(b.id, cb.claim), T0 + 1);
      expect(ca.claim).toBe(cb.claim);
      expect(yield* store.attemptConcluded(at(b.id, cb.claim), T0 + 2)).toBe(true);
      expect(yield* store.isAttemptAwaited(at(a.id, ca.claim))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("answersAQuestionOnlyOnAReviewThatTakesThem", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(7, "a", "main", Option.none(), Option.none(), T0);
      const q = yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
      // Its claim held, the one asked under: no question of a review in any other status is
      // answered.
      for (const status of ["pending", "running", "approved", "failed", "stale"]) {
        yield* exec("UPDATE reviews SET status = ?, claimed_at = ? WHERE id = ?", status, T0, r.id);
        expect(yield* store.answerQuestion(r.id, 0, q.id, { answer: "x" }, T0), status).toBe(false);
      }
      // One that asks or asks for changes: each its own open question answered.
      for (const status of ["asks", "changes"]) {
        const open = yield* store.addQuestion(r.id, "f1", `and ${status}?`, "mona", T0);
        yield* exec("UPDATE reviews SET status = ?, claimed_at = ? WHERE id = ?", status, T0, r.id);
        expect(yield* store.answerQuestion(r.id, 0, open.id, { answer: "y" }, T0), status).toBe(
          true,
        );
      }
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("recordsNoAnswersAttemptOnceItsReviewsClaimEnded", () =>
    Effect.gen(function* () {
      const { store, r, q, at } = yield* askingClaimed(7);
      // Another question waits; the first is answered, which ends the review's claim, its number
      // kept: an attempt under that number, for the other question, is not recorded.
      const q2 = yield* store.addQuestion(r.id, "f1", "and this?", "mona", T0);
      expect(
        yield* store.answerQuestion(r.id, at.attempt, q.id, { answer: "it holds" }, T0 + 2),
      ).toBe(true);
      expect(yield* store.attemptAwaited({ ...at, question: q2.id }, T0 + 3)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("letsARunningReviewWaitUnderItsClaimNoAttemptSpent", () =>
    Effect.gen(function* () {
      const { store, r, claim } = yield* claimed;
      // A worker whose claim is over lets nothing wait, and says so; a retry likewise.
      expect(yield* store.waitReview(r.id, claim + 1, 60_000, T0 + 1)).toBe(false);
      expect(yield* store.retryReview(r.id, claim + 1, "e", 60_000, T0 + 1)).toBe(false);
      expect(yield* store.waitReview(r.id, claim, 60_000, T0 + 1)).toBe(true);
      const waiting = get(yield* store.review(r.id));
      expect([waiting.status, waiting.attempts, waiting.error]).toEqual([
        "pending",
        0,
        Option.none(),
      ]);
      // Not taken again before its wait is over; then taken, no attempt counted.
      expect(yield* store.claimReview(STALE, T0 + 60_000)).toEqual(Option.none());
      const again = get(yield* store.claimReview(STALE, T0 + 60_001));
      expect([again.claim, again.attempts]).toEqual([claim + 1, 0]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("recordsNoAnswersAttemptForAQuestionOfAnotherReviewThoughItsOwnIsClaimedAndAsks", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // This review asks, and is claimed, but has no question; another review's question is open.
      const r = yield* store.startReview(7, "h", "main", Option.none(), Option.none(), T0);
      const held = get(yield* store.claimReview(STALE, T0));
      yield* store.finishReview(r.id, held.claim, asksDone(), T0);
      yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0 + 1, r.id);
      const other = yield* askingClaimed(8);
      const at = {
        review: r.id,
        kind: "answer",
        question: other.q.id,
        attempt: held.claim,
      } as const;
      expect(yield* store.attemptHolds(at)).toBe(false);
      expect(yield* store.attemptAwaited(at, T0 + 2)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );
});
