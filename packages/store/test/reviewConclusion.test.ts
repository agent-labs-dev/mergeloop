// The conclusion's door (`concludeReview`, said with `concludeSaying`): a review's end due, or the
// worker's own end under its claim, written in one transaction with its end due cleared, the
// earlier findings it settles, the PR's activity, and its post owed. Each test ends with the
// review's row, its attempts, its findings, the PR's activity and the posts owed.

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
const DUE = { kind: "due" } as const;
const STALE: ConcludeEnd = { kind: "stale" };

const judged = (id: string, overrides: Record<string, unknown> = {}) =>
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
  summary: "it reads well",
  findings,
  asked: [],
  ...overrides,
});

const ended = (d: ReviewDone, settles: Extract<ConcludeEnd, { kind: "done" }>["settles"] = []) =>
  ({ kind: "done", done: d, settles }) as const;

const said = (review: number, kind = "review-sent-back") => ({
  pr: PR,
  kind,
  message: "sent 1 of 1 things back to the author",
  key: `review:${review}`,
});

/** A review of `head`, claimed, attempt 1 delivered and its end handed to the conclusion. */
const due = (head: string, pr: PrNumber = PR) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const r = yield* store.startReview(pr, head, Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    expect(c.id).toBe(r.id);
    const at = { review: r.id, kind: "review", attempt: c.claim } as const;
    yield* store.attemptAwaited(at, T0);
    expect(yield* store.attemptDelivered(at, head, '{"n":1}', { kind: "conclude" }, T0 + 1)).toBe(
      "due",
    );
    return c;
  });

const row = (id: number) =>
  Effect.map(
    exec(
      "SELECT status, claim, error, summary, claimed_at, post_due FROM reviews WHERE id = ?",
      id,
    ),
    (rows) => rows[0] as Record<string, unknown> | undefined,
  );
const dueRows = (id: number) =>
  Effect.map(
    exec("SELECT attempt, conclusion_due FROM review_attempts WHERE review = ?", id),
    (rows) => rows as ReadonlyArray<Record<string, unknown>>,
  );
const activity = Effect.flatMap(RepoStore, (repo) =>
  Effect.map(repo.events(Option.some(PR), 10), (events) =>
    events.map((e) => `${e.kind}: ${e.message}`).reverse(),
  ),
);

describe("the ends a delivery handed to the conclusion", () => {
  it.effect(
    "are listed oldest first, each with its attempt and delivery, and go once concluded",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* due("a".repeat(40));
        const b = yield* due("b".repeat(40), 8 as PrNumber);
        expect((yield* store.endsDue).map((e) => [e.review, e.attempt, e.delivery])).toEqual([
          [a.id, 1, '{"n":1}'],
          [b.id, 1, '{"n":1}'],
        ]);
        expect(yield* store.concludeReview(a.id, DUE, STALE, T0 + 2)).toBe(true);
        expect((yield* store.endsDue).map((e) => e.review)).toEqual([b.id]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("are drained before a later review of the same PR is claimed; another PR's runs", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const a = yield* due("a".repeat(40));
      // A newer head of PR 7, and PR 8's review, both pending.
      const newer = yield* store.startReview(PR, "n".repeat(40), Option.none(), Option.none(), T0);
      const other = yield* store.startReview(
        8 as PrNumber,
        "o".repeat(40),
        Option.none(),
        Option.none(),
        T0,
      );
      expect(Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2)).id).toBe(other.id);
      expect(yield* store.claimReview(LEASE, T0 + 2)).toEqual(Option.none());
      // Concluded, its PR's newer review is taken next, and reads the earlier one ended.
      expect(yield* store.concludeReview(a.id, DUE, ended(done("changes")), T0 + 3)).toBe(true);
      expect(Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 4)).id).toBe(newer.id);
      expect((yield* row(a.id))?.status).toBe("changes");
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a review's end due, concluded", () => {
  it.effect(
    "writes its end, its findings, the earlier ones it settles, its activity and its post owed, in one commit",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        // An earlier head's review that sent finding e1 back.
        const earlier = yield* store.startReview(
          PR,
          "e".repeat(40),
          Option.none(),
          Option.none(),
          T0 - 10,
        );
        const ec = Option.getOrThrow(yield* store.claimReview(LEASE, T0 - 10));
        yield* store.finishReview(earlier.id, ec.claim, done("changes", [judged("e1")]), T0 - 10);
        const r = yield* due("a".repeat(40));
        const d = done("changes", [judged("f1")], { asked: ["mona"] });
        expect(
          yield* concludeSaying(store, repo)(
            r.id,
            DUE,
            ended(d, [[earlier.id, [["e1", "fixed"]]]]),
            T0 + 5,
            said(r.id),
          ),
        ).toBe(true);
        expect(yield* row(r.id)).toEqual({
          status: "changes",
          claim: 1,
          error: null,
          summary: "it reads well",
          claimed_at: null,
          post_due: 1,
        });
        const after = Option.getOrThrow(yield* store.review(r.id));
        expect([after.findings.map((f) => f.finding.id), after.asked]).toEqual([["f1"], ["mona"]]);
        expect(yield* dueRows(r.id)).toEqual([{ attempt: 1, conclusion_due: 0 }]);
        expect(Option.getOrThrow(yield* store.review(earlier.id)).findings[0]?.outcome).toEqual(
          Option.some("fixed"),
        );
        expect(yield* activity).toEqual([
          "review-sent-back: sent 1 of 1 things back to the author",
        ]);
        expect(yield* store.postsDue).toEqual([r.id]);
        // Concluded again: nothing more written, nothing said twice.
        expect(yield* concludeSaying(store, repo)(r.id, DUE, ended(d), T0 + 6, said(r.id))).toBe(
          false,
        );
        expect(yield* activity).toHaveLength(1);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("takes it pending or running, under whatever claim it has now", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // Running, its claim released and moved on by a restart: pending under claim 2.
      const a = yield* due("a".repeat(40));
      yield* store.releaseReviews(T0 + 2);
      expect((yield* row(a.id))?.claim).toBe(2);
      expect(yield* store.concludeReview(a.id, DUE, ended(done("approved")), T0 + 3)).toBe(true);
      expect((yield* row(a.id))?.status).toBe("approved");
      // Running, under the claim the delivery found.
      const b = yield* due("b".repeat(40), 8 as PrNumber);
      expect((yield* row(b.id))?.status).toBe("running");
      expect(yield* store.concludeReview(b.id, DUE, ended(done("approved")), T0 + 3)).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "takes nothing of a review neither pending nor running, though a row says its end is due",
    () =>
      Effect.gen(function* () {
        // No door leaves an end due on a review that ended: a row set by hand stands in for one.
        const store = yield* ReviewStore;
        const r = yield* due("a".repeat(40));
        yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", r.id);
        expect(yield* store.concludeReview(r.id, DUE, ended(done("changes")), T0 + 2)).toBe(false);
        expect(yield* store.concludeReview(r.id, DUE, STALE, T0 + 2)).toBe(false);
        expect(yield* row(r.id)).toMatchObject({ status: "approved", post_due: 0 });
        expect(yield* dueRows(r.id)).toEqual([{ attempt: 1, conclusion_due: 1 }]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("drops it as stale, its end due cleared, nothing said and no post owed", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* due("a".repeat(40));
      expect(yield* concludeSaying(store, repo)(r.id, DUE, STALE, T0 + 2, said(r.id))).toBe(true);
      expect(yield* row(r.id)).toMatchObject({ status: "stale", claimed_at: null, post_due: 0 });
      expect(yield* dueRows(r.id)).toEqual([{ attempt: 1, conclusion_due: 0 }]);
      expect([yield* activity, yield* store.postsDue]).toEqual([[], []]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("takes nothing where no end is due, and writes nothing", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, "a".repeat(40), Option.none(), Option.none(), T0);
      Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* store.concludeReview(r.id, DUE, ended(done("approved")), T0 + 1)).toBe(false);
      expect(yield* store.concludeReview(r.id, DUE, STALE, T0 + 1)).toBe(false);
      expect(yield* row(r.id)).toMatchObject({ status: "running", post_due: 0 });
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
        const r = yield* due("a".repeat(40));
        const failing = {
          ...repo,
          record: () => Effect.fail(new StoreError({ message: "the activity is full" })),
        };
        const exit = yield* Effect.exit(
          concludeSaying(store, failing)(r.id, DUE, ended(done("approved")), T0 + 2, said(r.id)),
        );
        expect(exit._tag).toBe("Failure");
        expect(yield* row(r.id)).toMatchObject({ status: "running", post_due: 0 });
        expect(yield* dueRows(r.id)).toEqual([{ attempt: 1, conclusion_due: 1 }]);
        expect([yield* activity, yield* store.postsDue]).toEqual([[], []]);
      }).pipe(Effect.provide(Stores)),
  );
});

describe("the worker's own end, concluded under its claim", () => {
  it.effect("is written while no end is due, and yields to one that is", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const failed = done("failed", [], { error: Option.some("too large"), refused: true });
      const r = yield* store.startReview(PR, "a".repeat(40), Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      // Another claim's end, or none: nothing taken.
      expect(
        yield* store.concludeReview(r.id, { kind: "claim", claim: c.claim + 1 }, ended(failed), T0),
      ).toBe(false);
      expect(
        yield* concludeSaying(store, repo)(
          r.id,
          { kind: "claim", claim: c.claim },
          ended(failed),
          T0 + 1,
          said(r.id, "review-failed"),
        ),
      ).toBe(true);
      expect(yield* row(r.id)).toMatchObject({ status: "failed", error: "too large", post_due: 1 });
      expect(yield* activity).toEqual(["review-failed: sent 1 of 1 things back to the author"]);
      // A review whose end is due: the worker's end yields, nothing written.
      const d = yield* due("b".repeat(40), 8 as PrNumber);
      expect(
        yield* store.concludeReview(d.id, { kind: "claim", claim: d.claim }, ended(failed), T0 + 2),
      ).toBe(false);
      expect(yield* row(d.id)).toMatchObject({ status: "running", post_due: 0 });
      expect(yield* dueRows(d.id)).toEqual([{ attempt: 1, conclusion_due: 1 }]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps a post still owed when a later end of the review is written without one", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* due("a".repeat(40));
      yield* store.concludeReview(
        r.id,
        DUE,
        ended(done("failed", [], { error: Option.some("x") })),
        T0 + 2,
      );
      // Its author retries it; the worker's failed end then owes no post of its own.
      expect(yield* store.retryAuthorReview(r.id, "a".repeat(40), 5, T0 + 3)).toBe(true);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 3));
      const failed = done("failed", [], { error: Option.some("502") });
      expect(yield* finishReviewSaying(store, repo)(r.id, c.claim, failed, T0 + 4, undefined)).toBe(
        true,
      );
      expect((yield* row(r.id))?.post_due).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a review id, a time or a claim that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      for (const call of [
        store.concludeReview(-1, DUE, STALE, T0),
        store.concludeReview(1, DUE, STALE, -1),
        store.concludeReview(1, { kind: "claim", claim: 1.5 }, STALE, T0),
      ])
        expect((yield* Effect.exit(call))._tag).toBe("Failure");
    }).pipe(Effect.provide(Stores)),
  );
});
