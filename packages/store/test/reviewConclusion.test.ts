// The conclusion's door (`concludeReview`, said with `concludeSaying`): a review's end due, or the
// worker's own end under its claim, written in one transaction with its end due cleared, its claim
// moved on, the earlier findings it settles, the PR's activity, and its post owed. Each test of a
// conclusion ends with what `seen` reads: the review's row, its attempts, its findings, the PR's
// activity and the posts owed.

import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review, type ReviewStatus } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RepoStore } from "../src/RepoStore.ts";
import { type ConcludeEnd, type ReviewDone, ReviewStore } from "../src/ReviewStore.ts";
import { concludeSaying, finishReviewSaying } from "../src/reviewEnd.ts";
import { StoreError } from "../src/StoreError.ts";
import { exec, Stores, T0 } from "./support.ts";

const LEASE = 600_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);
/** The end due of attempt 1, the one each `due` below delivers. */
const DUE = { kind: "due", attempt: 1 } as const;
const STALE: ConcludeEnd = { kind: "stale" };
const RAN_OUT: Review.RanOut = {
  limit: "time",
  budget: {
    provider: "anthropic",
    model: "opus",
    effort: "high",
    depth: "standard",
    timeout_secs: 900,
    max_turns: 101,
  },
};

const judged = (id: string) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `finding ${id}`,
    file: "a.rs",
    line: 3,
    confidence: 90,
    lean: "change",
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
    evidence: { command: "cargo test", failed: true },
    asked: false,
    sent_back: true,
    bar: 50,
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
  summary: "it reads well",
  findings,
  asked: [],
  ...overrides,
});

const ended = (d: ReviewDone, settles: Extract<ConcludeEnd, { kind: "done" }>["settles"] = []) =>
  ({ kind: "done", done: d, settles }) as const;

const said = (review: number, kind: string, message: string, now: number) => ({
  pr: PR,
  kind,
  message,
  key: `review:${review}:${now}`,
});

/** A review of `head` on `pr`, claimed, attempt 1 delivered at `at`, its end handed on. */
const due = (head = HEAD, pr: PrNumber = PR, at = T0 + 1) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const r = yield* store.startReview(pr, head, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    expect(c.id).toBe(r.id);
    const attempt = { review: r.id, kind: "review", attempt: c.claim } as const;
    yield* store.attemptAwaited(attempt, T0);
    expect(yield* store.attemptDelivered(attempt, head, '{"n":1}', { kind: "conclude" }, at)).toBe(
      "due",
    );
    return c;
  });

/** A review of `head`, claimed, no end due. */
const claimed = (head = HEAD, pr: PrNumber = PR) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    yield* store.startReview(pr, head, "main", Option.none(), Option.none(), T0);
    return Option.getOrThrow(yield* store.claimReview(LEASE, T0));
  });

/** Everything a conclusion writes, of review `id` and its PR. */
const seen = (id: number, pr: PrNumber = PR) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const repo = yield* RepoStore;
    const [row] = yield* exec(
      `SELECT status, claim, error, summary, refused, ran_out IS NOT NULL AS ran_out, asked,
        retry_at, claimed_at, updated_at, asked_at, post_due FROM reviews WHERE id = ?`,
      id,
    );
    const attempts = yield* exec(
      "SELECT attempt, concluded_at, conclusion_due FROM review_attempts WHERE review = ? ORDER BY attempt",
      id,
    );
    const r = Option.getOrThrow(yield* store.review(id));
    const events = yield* repo.events(Option.some(pr), 10);
    return {
      row: row as Record<string, unknown> | undefined,
      attempts,
      findings: r.findings.map((f) => f.finding.id),
      activity: events.map((e) => `${e.kind}: ${e.message}`).reverse(),
      posts: yield* store.postsDue,
    };
  });

describe("the ends a delivery handed to the conclusion", () => {
  it.effect("are listed by when they were delivered, oldest first, of open reviews only", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // The lower review id was delivered later.
      const a = yield* due(HEAD, 51 as PrNumber, T0 + 9);
      const b = yield* due("b".repeat(40), 52 as PrNumber, T0 + 3);
      expect(
        (yield* store.endsDue(T0 + 1_000_000)).map((e) => [e.review, e.attempt, e.concludedAt]),
      ).toEqual([
        [b.id, 1, T0 + 3],
        [a.id, 1, T0 + 9],
      ]);
      expect(yield* store.concludeReview(b.id, DUE, STALE, T0 + 10)).toBe(true);
      expect((yield* store.endsDue(T0 + 1_000_000)).map((e) => e.review)).toEqual([a.id]);
      // A row that says an end is due on a review that ended is listed by nothing, holds nothing.
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", a.id);
      expect(yield* store.endsDue(T0 + 1_000_000)).toEqual([]);
      yield* store.startReview(
        51 as PrNumber,
        "n".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      expect(Option.isSome(yield* store.claimReview(LEASE, T0 + 11))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("are listed by review where delivered at the same time", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const a = yield* due(HEAD, 53 as PrNumber, T0 + 4);
      const b = yield* due("b".repeat(40), 54 as PrNumber, T0 + 4);
      expect((yield* store.endsDue(T0 + 1_000_000)).map((e) => e.review)).toEqual([a.id, b.id]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "hold a later review of the same PR from its claim until concluded; another PR's runs",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* due();
        const newer = yield* store.startReview(
          PR,
          "n".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const other = yield* store.startReview(
          8 as PrNumber,
          "o".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        expect(Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2)).id).toBe(other.id);
        expect(yield* store.claimReview(LEASE, T0 + 2)).toEqual(Option.none());
        expect(yield* store.concludeReview(a.id, DUE, ended(done("changes")), T0 + 3)).toBe(true);
        expect(Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 4)).id).toBe(newer.id);
      }).pipe(Effect.provide(Stores)),
  );
});

describe("a review's end due, concluded", () => {
  it.effect(
    "writes its end, findings, earlier settles, activity and post owed, and moves its claim on",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        // An earlier head's review that sent finding e1 back.
        const earlier = yield* claimed("e".repeat(40));
        yield* store.finishReview(earlier.id, earlier.claim, done("changes", [judged("e1")]), T0);
        const r = yield* due();
        const d = done("changes", [judged("f1")]);
        const line = said(
          r.id,
          "review-sent-back",
          "sent 1 of 1 things back to the author",
          T0 + 5,
        );
        expect(
          yield* concludeSaying(store, repo)(
            r.id,
            DUE,
            ended(d, [[earlier.id, [["e1", "fixed"]]]]),
            T0 + 5,
            line,
          ),
        ).toBe(true);
        expect(yield* seen(r.id)).toEqual({
          row: {
            status: "changes",
            claim: 2,
            error: null,
            summary: "it reads well",
            refused: 0,
            ran_out: 0,
            asked: "[]",
            retry_at: null,
            claimed_at: null,
            updated_at: T0 + 5,
            asked_at: null,
            post_due: 1,
          },
          attempts: [{ attempt: 1, concluded_at: T0 + 1, conclusion_due: 0 }],
          findings: ["f1"],
          activity: ["review-sent-back: sent 1 of 1 things back to the author"],
          posts: [{ review: r.id, end: 1 }],
        });
        // The earlier review's finding settled, in the same commit, at its time.
        const e = Option.getOrThrow(yield* store.review(earlier.id));
        expect(e.findings[0]?.outcome).toEqual(Option.some("fixed"));
        expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", earlier.id)).toEqual([
          { updated_at: T0 + 5 },
        ]);
        // Concluded again: nothing more written, nothing said twice.
        expect(yield* concludeSaying(store, repo)(r.id, DUE, ended(d), T0 + 6, line)).toBe(false);
        expect((yield* seen(r.id)).activity).toHaveLength(1);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("ends failed with its limit and its refusal kept, a human asked since then", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* due();
      const d = done("failed", [], {
        error: Option.some("ran out"),
        refused: true,
        ranOut: Option.some(RAN_OUT),
        summary: "",
        asked: ["mona"],
      });
      expect(yield* store.concludeReview(r.id, DUE, ended(d), T0 + 5)).toBe(true);
      expect((yield* seen(r.id)).row).toEqual({
        status: "failed",
        claim: 2,
        error: "ran out",
        summary: "",
        refused: 1,
        ran_out: 1,
        asked: '["mona"]',
        retry_at: null,
        claimed_at: null,
        updated_at: T0 + 5,
        asked_at: T0 + 5,
        post_due: 1,
      });
      expect(Option.getOrThrow(yield* store.review(r.id)).ranOut).toEqual(Option.some(RAN_OUT));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("takes it pending, its wait cleared, or pending after a restart moved its claim", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // Waiting a minute on when its run was delivered.
      const a = yield* claimed();
      const at = { review: a.id, kind: "review", attempt: a.claim } as const;
      yield* store.attemptAwaited(at, T0);
      expect(yield* store.waitReview(a.id, a.claim, 60_000, T0 + 1)).toBe(true);
      expect(yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 2)).toBe(
        "due",
      );
      expect(yield* store.concludeReview(a.id, DUE, ended(done("approved")), T0 + 3)).toBe(true);
      expect((yield* seen(a.id)).row).toMatchObject({
        status: "approved",
        retry_at: null,
        claim: 2,
      });
      // Running, its claim released and moved on by a restart: pending under claim 2.
      const b = yield* due("b".repeat(40), 9 as PrNumber);
      yield* store.releaseReviews(T0 + 4);
      expect(yield* store.concludeReview(b.id, DUE, ended(done("approved")), T0 + 5)).toBe(true);
      expect((yield* seen(b.id, 9 as PrNumber)).row).toMatchObject({
        status: "approved",
        claim: 3,
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "drops it as stale: its end due cleared, its claim moved on, nothing said, no post owed",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const r = yield* due();
        const line = said(r.id, "review-approved", "cleared 0 things alone", T0 + 2);
        expect(yield* concludeSaying(store, repo)(r.id, DUE, STALE, T0 + 2, line)).toBe(true);
        expect(yield* seen(r.id)).toEqual({
          row: {
            status: "stale",
            claim: 2,
            error: null,
            summary: "",
            refused: 0,
            ran_out: 0,
            asked: "[]",
            retry_at: null,
            claimed_at: null,
            updated_at: T0 + 2,
            asked_at: null,
            post_due: 0,
          },
          attempts: [{ attempt: 1, concluded_at: T0 + 1, conclusion_due: 0 }],
          findings: [],
          activity: [],
          posts: [],
        });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "takes nothing where no end is due, nor of a review that ended though a row says one is",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* claimed();
        expect(yield* store.concludeReview(r.id, DUE, ended(done("approved")), T0 + 1)).toBe(false);
        expect(yield* store.concludeReview(r.id, DUE, STALE, T0 + 1)).toBe(false);
        expect((yield* seen(r.id)).row).toMatchObject({ status: "running", claim: 1, post_due: 0 });
        // No door leaves an end due on a review that ended: a row set by hand stands in for one.
        const d = yield* due("d".repeat(40), 8 as PrNumber);
        yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", d.id);
        expect(yield* store.concludeReview(d.id, DUE, ended(done("changes")), T0 + 2)).toBe(false);
        expect(yield* store.concludeReview(d.id, DUE, STALE, T0 + 2)).toBe(false);
        expect((yield* seen(d.id, 8 as PrNumber)).row).toMatchObject({
          status: "approved",
          claim: 1,
        });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("writes all or nothing in its own commit: a settle that fails leaves the end due", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* due();
      // An earlier review that is not there: its settle fails, after the end was written.
      const exit = yield* Effect.exit(
        store.concludeReview(r.id, DUE, ended(done("approved"), [[999, [["x", "fixed"]]]]), T0 + 2),
      );
      expect(exit._tag).toBe("Failure");
      expect(yield* seen(r.id)).toMatchObject({
        row: { status: "running", claim: 1, post_due: 0 },
        attempts: [{ attempt: 1, conclusion_due: 1 }],
        posts: [],
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "differs from the Rust on purpose: a cut in its commit leaves the end due, nothing written",
    () =>
      Effect.gen(function* () {
        // The Rust wrote the end, then settled, said and posted, each on its own: a cut between
        // left an end with no post. Here the end, what it says and its post owed are one commit.
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const r = yield* due();
        const failing = {
          ...repo,
          record: () => Effect.fail(new StoreError({ message: "the activity is full" })),
        };
        const line = said(r.id, "review-approved", "cleared 0 things alone", T0 + 2);
        const exit = yield* Effect.exit(
          concludeSaying(store, failing)(r.id, DUE, ended(done("approved")), T0 + 2, line),
        );
        expect(exit._tag).toBe("Failure");
        expect(yield* seen(r.id)).toMatchObject({
          row: { status: "running", claim: 1, post_due: 0 },
          attempts: [{ attempt: 1, conclusion_due: 1 }],
          activity: [],
          posts: [],
        });
      }).pipe(Effect.provide(Stores)),
  );
});

describe("after a conclusion", () => {
  for (const how of ["ended", "stale", "finished"] as const)
    it.effect(`every door taking the claim the review had says it lost (${how})`, () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        // A worker took the review again past its lease (claim 2); attempt 1 then delivers, and
        // the review ends: concluded by that delivery, or by the worker under its own claim.
        const r = yield* claimed();
        const first = { review: r.id, kind: "review", attempt: r.claim } as const;
        yield* store.attemptAwaited(first, T0);
        const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        const old = again.claim;
        // The newer claim's own attempt recorded too, so its forget below has a row to find.
        expect(yield* store.attemptAwaited({ ...first, attempt: old }, T0 + LEASE)).toBe(true);
        const asks = done("asks", [], { asked: ["mona"] });
        if (how === "finished")
          expect(yield* store.finishReview(r.id, old, asks, T0 + LEASE + 1)).toBe(true);
        else {
          expect(
            yield* store.attemptDelivered(first, HEAD, "{}", { kind: "conclude" }, T0 + LEASE),
          ).toBe("due");
          const end = how === "ended" ? ended(asks) : STALE;
          expect(yield* store.concludeReview(r.id, DUE, end, T0 + LEASE + 1)).toBe(true);
        }
        // A human's question for the review that asks, which only its current claim answers.
        const q =
          how === "stale"
            ? undefined
            : yield* store.addQuestion(r.id, "f1", "why?", "mona", T0 + LEASE + 1);
        const before = yield* seen(r.id);
        const at = { review: r.id, kind: "review", attempt: old } as const;
        const failed = done("failed", [], { error: Option.some("x") });
        expect(
          yield* Effect.all([
            store.finishReview(r.id, old, failed, T0 + LEASE + 2),
            finishReviewSaying(store, repo)(r.id, old, failed, T0 + LEASE + 2, undefined),
            store.retryReview(r.id, old, "502", 60_000, T0 + LEASE + 2),
            store.waitReview(r.id, old, 60_000, T0 + LEASE + 2),
            store.staleReview(r.id, old, T0 + LEASE + 2),
            store.concludeReview(r.id, { kind: "claim", claim: old }, STALE, T0 + LEASE + 2),
            store.concludeReview(
              r.id,
              { kind: "claim", claim: old },
              ended(failed),
              T0 + LEASE + 2,
            ),
            store.attemptAwaited(at, T0 + LEASE + 2),
            store.attemptHolds(at),
            store.attemptForgotten(at, old),
            store.answerQuestion(r.id, old, q?.id ?? "q1", { answer: "yes" }, T0 + LEASE + 2),
          ]),
        ).toEqual([false, false, false, false, false, false, false, false, false, false, false]);
        expect(yield* seen(r.id)).toEqual(before);
        // Told to merge again at its head: a review that ended is not revived for a second end.
        const restarted = yield* store.startReview(
          PR,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0 + LEASE + 3,
        );
        expect(restarted.status).toBe(how === "stale" ? "pending" : "asks");
      }).pipe(Effect.provide(Stores)),
    );
});

describe("an end due, taken for its own attempt only", () => {
  it.effect(
    "is lost where the end it read was concluded and a newer attempt's is due meanwhile",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        // Attempts 1 and 2 sent, the review taken again past its lease; attempt 1 fails past its tries.
        const r = yield* claimed();
        const one = { review: r.id, kind: "review", attempt: 1 } as const;
        yield* store.attemptAwaited(one, T0);
        Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        const two = { ...one, attempt: 2 } as const;
        yield* store.attemptAwaited(two, T0 + LEASE);
        expect(
          yield* store.attemptDelivered(one, HEAD, "{}", { kind: "conclude" }, T0 + LEASE + 1),
        ).toBe("due");
        // A first pass reads attempt 1's end. Meanwhile another concludes it, the author retries,
        // and attempt 2 delivers its findings.
        const failed = done("failed", [], { error: Option.some("attempt 1 lost") });
        const line = (claim: number, message: string) => ({
          pr: PR,
          kind: "review-failed",
          message,
          key: `review:${r.id}:claim:${claim}`,
        });
        expect(
          yield* concludeSaying(store, repo)(
            r.id,
            DUE,
            ended(failed),
            T0 + LEASE + 2,
            line(2, "attempt 1 lost"),
          ),
        ).toBe(true);
        expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + LEASE + 3)).toBe(true);
        expect(
          yield* store.attemptDelivered(two, HEAD, "{}", { kind: "conclude" }, T0 + LEASE + 4),
        ).toBe("due");
        const before = yield* seen(r.id);
        // The first pass writes attempt 1's end: lost, and attempt 2's end stays due.
        expect(
          yield* concludeSaying(store, repo)(
            r.id,
            DUE,
            ended(failed),
            T0 + LEASE + 5,
            line(3, "attempt 1 lost"),
          ),
        ).toBe(false);
        expect(yield* seen(r.id)).toEqual(before);
        expect(before).toMatchObject({
          row: { status: "pending", claim: 3, post_due: 0 },
          attempts: [
            { attempt: 1, conclusion_due: 0 },
            { attempt: 2, conclusion_due: 1 },
          ],
          activity: ["review-failed: attempt 1 lost"],
        });
        // Attempt 2's end is taken for attempt 2.
        expect(
          yield* store.concludeReview(
            r.id,
            { kind: "due", attempt: 2 },
            ended(done("approved")),
            T0 + LEASE + 6,
          ),
        ).toBe(true);
        expect((yield* seen(r.id)).row).toMatchObject({ status: "approved", claim: 4 });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("takes nothing for an attempt whose end is not the one due, in either order", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      for (const [delivered, other] of [
        [2, 1],
        [1, 2],
      ] as const) {
        const pr = (90 + delivered) as PrNumber;
        const r = yield* claimed("d".repeat(39) + String(delivered), pr);
        yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: 1 }, T0);
        Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: 2 }, T0 + LEASE);
        const at = { review: r.id, kind: "review", attempt: delivered } as const;
        expect(
          yield* store.attemptDelivered(at, r.headSha, "{}", { kind: "conclude" }, T0 + LEASE + 1),
        ).toBe("due");
        // Naming the attempt that delivered nothing: nothing written.
        expect(
          yield* store.concludeReview(
            r.id,
            { kind: "due", attempt: other },
            ended(done("approved")),
            T0 + LEASE + 2,
          ),
        ).toBe(false);
        expect(yield* seen(r.id, pr)).toMatchObject({
          row: { status: "running", claim: 2, post_due: 0 },
          attempts: [
            { attempt: 1, conclusion_due: delivered === 1 ? 1 : 0 },
            { attempt: 2, conclusion_due: delivered === 2 ? 1 : 0 },
          ],
        });
        // Naming the one delivered: concluded, and the other's late delivery changes nothing.
        expect(
          yield* store.concludeReview(
            r.id,
            { kind: "due", attempt: delivered },
            ended(done("approved")),
            T0 + LEASE + 3,
          ),
        ).toBe(true);
        expect(
          yield* store.attemptDelivered(
            { ...at, attempt: other },
            r.headSha,
            "{}",
            { kind: "conclude" },
            T0 + LEASE + 4,
          ),
        ).toBe("unchanged");
        expect((yield* seen(r.id, pr)).row).toMatchObject({ status: "approved", claim: 3 });
      }
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses an attempt that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* due();
      for (const attempt of [0, 1.5])
        expect(
          (yield* Effect.exit(store.concludeReview(r.id, { kind: "due", attempt }, STALE, T0 + 2)))
            ._tag,
        ).toBe("Failure");
    }).pipe(Effect.provide(Stores)),
  );
});

describe("every end", () => {
  it.effect(
    "moves the claim on: a worker's failed end and a late delivery's end are under their own claims",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        // Attempt 1 sent; its worker's own read fails past its tries, and it ends failed.
        const r = yield* claimed();
        const one = { review: r.id, kind: "review", attempt: 1 } as const;
        yield* store.attemptAwaited(one, T0);
        const failed = done("failed", [], { error: Option.some("could not read the PR") });
        const key = (claim: number) => `review:${r.id}:claim:${claim}`;
        const before = (yield* seen(r.id)).row?.claim as number;
        expect(
          yield* finishReviewSaying(store, repo)(r.id, before, failed, T0 + 1, {
            pr: PR,
            kind: "review-failed",
            message: "could not read the PR",
            key: key(before),
          }),
        ).toBe(true);
        expect((yield* seen(r.id)).row?.claim).toBe(before + 1);
        // Its author retries it, and attempt 1's run, still awaited, delivers while it waits.
        expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 2)).toBe(true);
        expect(yield* store.attemptDelivered(one, HEAD, "{}", { kind: "conclude" }, T0 + 3)).toBe(
          "due",
        );
        const now = (yield* seen(r.id)).row?.claim as number;
        expect(now).not.toBe(before);
        expect(
          yield* concludeSaying(store, repo)(r.id, DUE, ended(done("approved")), T0 + 4, {
            pr: PR,
            kind: "review-approved",
            message: "cleared 0 things alone",
            key: key(now),
          }),
        ).toBe(true);
        // Each end said: neither line kept from the other by a shared key.
        expect((yield* seen(r.id)).activity).toEqual([
          "review-failed: could not read the PR",
          "review-approved: cleared 0 things alone",
        ]);
      }).pipe(Effect.provide(Stores)),
  );
});

describe("the worker's own end, concluded under its claim", () => {
  const failed = done("failed", [], { error: Option.some("too large"), refused: true });

  it.effect("is written while no end is due, said, its post owed", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* claimed();
      expect(
        yield* store.concludeReview(r.id, { kind: "claim", claim: r.claim + 1 }, ended(failed), T0),
      ).toBe(false);
      const line = said(r.id, "review-failed", "too large", T0 + 1);
      expect(
        yield* concludeSaying(store, repo)(
          r.id,
          { kind: "claim", claim: r.claim },
          ended(failed),
          T0 + 1,
          line,
        ),
      ).toBe(true);
      expect(yield* seen(r.id)).toMatchObject({
        row: { status: "failed", claim: 2, error: "too large", refused: 1, post_due: 1 },
        activity: ["review-failed: too large"],
        posts: [{ review: r.id, end: 1 }],
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("takes nothing of a review pending or ended, its claim matching", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // Pending: its claim given back to wait.
      const p = yield* claimed();
      yield* store.waitReview(p.id, p.claim, 60_000, T0 + 1);
      expect(
        yield* store.concludeReview(p.id, { kind: "claim", claim: p.claim }, ended(failed), T0 + 2),
      ).toBe(false);
      expect((yield* seen(p.id)).row).toMatchObject({ status: "pending", post_due: 0 });
      // Ended by its own worker: asked under the claim the review has now, which its end moved on.
      const e = yield* claimed("e".repeat(40), 8 as PrNumber);
      yield* store.finishReview(e.id, e.claim, done("approved"), T0 + 1);
      const now = Option.getOrThrow(yield* store.review(e.id)).claim;
      expect(now).toBe(e.claim + 1);
      expect(
        yield* store.concludeReview(e.id, { kind: "claim", claim: now }, ended(failed), T0 + 2),
      ).toBe(false);
      expect((yield* seen(e.id, 8 as PrNumber)).row).toMatchObject({
        status: "approved",
        post_due: 0,
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("yields to an end due: nothing written", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const d = yield* due();
      expect(
        yield* store.concludeReview(d.id, { kind: "claim", claim: d.claim }, ended(failed), T0 + 2),
      ).toBe(false);
      expect(yield* seen(d.id)).toMatchObject({
        row: { status: "running", claim: 1, post_due: 0 },
        attempts: [{ attempt: 1, conclusion_due: 1 }],
      });
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a post owed", () => {
  it.effect("is of one end: an author's retry settles it, and the retried review owes none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* due();
      const failed = done("failed", [], { error: Option.some("x") });
      yield* store.concludeReview(r.id, DUE, ended(failed), T0 + 2);
      expect(yield* store.postsDue).toEqual([{ review: r.id, end: 1 }]);
      expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 3)).toBe(true);
      expect([(yield* seen(r.id)).row?.post_due, yield* store.postsDue]).toEqual([0, []]);
      // Claimed, then dropped: still none owed.
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 3));
      expect(yield* store.postsDue).toEqual([]);
      expect(yield* store.staleReview(r.id, c.claim, T0 + 4)).toBe(true);
      expect([(yield* seen(r.id)).row?.post_due, yield* store.postsDue]).toEqual([0, []]);
      // Revived and ended by its worker's failed end: that end owes none of its own.
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0 + 5);
      const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 5));
      expect(
        yield* finishReviewSaying(store, repo)(r.id, again.claim, failed, T0 + 6, undefined),
      ).toBe(true);
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "is listed by review, of ended reviews only, and SQLite refuses one on a review not ended",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* due(HEAD, 61 as PrNumber, T0 + 1);
        const b = yield* due("b".repeat(40), 62 as PrNumber, T0 + 1);
        // Concluded in the other order: listed by review all the same.
        yield* store.concludeReview(b.id, DUE, ended(done("approved")), T0 + 2);
        yield* store.concludeReview(a.id, DUE, ended(done("approved")), T0 + 3);
        expect(yield* store.postsDue).toEqual([
          { review: a.id, end: 1 },
          { review: b.id, end: 1 },
        ]);
        const p = yield* claimed("p".repeat(40), 63 as PrNumber);
        const owed = yield* Effect.exit(exec("UPDATE reviews SET post_due = 1 WHERE id = ?", p.id));
        expect(owed._tag).toBe("Failure");
      }).pipe(Effect.provide(Stores)),
  );
});

describe("the conclusion's bounds", () => {
  it.effect("drops no review that ended as stale, its claim matching", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // Ended by its own worker: asked under the claim the review has now, which its end moved on.
      const r = yield* claimed();
      yield* store.finishReview(r.id, r.claim, done("approved"), T0 + 1);
      const now = Option.getOrThrow(yield* store.review(r.id)).claim;
      expect(now).toBe(r.claim + 1);
      expect(yield* store.staleReview(r.id, now, T0 + 2)).toBe(false);
      expect((yield* seen(r.id)).row).toMatchObject({ status: "approved", updated_at: T0 + 1 });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("ends no review with a status that is no end, by the worker either", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* claimed();
      for (const status of ["pending", "running", "stale"] as const)
        expect(
          (yield* Effect.exit(store.finishReview(r.id, r.claim, done(status), T0 + 1)))._tag,
        ).toBe("Failure");
      expect((yield* seen(r.id)).row).toMatchObject({ status: "running", claim: 1 });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses an end that is no end, a review id, a time or a claim that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* due();
      for (const call of [
        store.concludeReview(r.id, DUE, ended(done("pending")), T0 + 2),
        store.concludeReview(r.id, DUE, ended(done("stale")), T0 + 2),
        store.concludeReview(-1, DUE, STALE, T0),
        store.concludeReview(1, DUE, STALE, -1),
        store.concludeReview(1, { kind: "claim", claim: 1.5 }, STALE, T0),
      ])
        expect((yield* Effect.exit(call))._tag).toBe("Failure");
      expect((yield* seen(r.id)).row).toMatchObject({ status: "running", post_due: 0 });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "measures an end only where it would write it: past the bound, none taken says so",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* claimed();
        const huge = done("approved", [], { summary: "x".repeat(9 * 1024 * 1024) });
        expect(yield* store.concludeReview(r.id, DUE, ended(huge), T0 + 1)).toBe(false);
        const d = yield* due("d".repeat(40), 8 as PrNumber);
        expect(
          (yield* Effect.exit(store.concludeReview(d.id, DUE, ended(huge), T0 + 2)))._tag,
        ).toBe("Failure");
        expect((yield* seen(d.id, 8 as PrNumber)).attempts).toEqual([
          { attempt: 1, concluded_at: T0 + 1, conclusion_due: 1 },
        ]);
      }).pipe(Effect.provide(Stores)),
  );
});
