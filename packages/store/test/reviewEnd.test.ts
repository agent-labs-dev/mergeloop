// A review ended and its end said in one commit: what `finishReviewSaying` answers, and what it
// writes, where its claim is lost and where it has nothing to say.

import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RepoStore } from "../src/RepoStore.ts";
import { type ReviewDone, ReviewStore } from "../src/ReviewStore.ts";
import { finishReviewSaying } from "../src/reviewEnd.ts";
import { StoreError } from "../src/StoreError.ts";
import { exec, Stores, T0 } from "./support.ts";

const LEASE = 600_000;
const PR = 7 as PrNumber;

const failed: ReviewDone = {
  status: "failed",
  error: Option.some("502 Bad Gateway"),
  refused: false,
  ranOut: Option.none(),
  summary: "",
  findings: [],
  asked: [],
};

/** A review of PR 7, claimed: its record and the claim's number. */
const claimed = Effect.gen(function* () {
  const store = yield* ReviewStore;
  yield* store.startReview(PR, "h".repeat(40), "main", Option.none(), Option.none(), T0);
  return Option.getOrThrow(yield* store.claimReview(LEASE, T0));
});

describe("a review's end said in the same commit", () => {
  it.effect("ends nothing and says nothing under a claim that was lost, and says so", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const first = yield* claimed;
      // Its lease out: another worker takes it again.
      const second = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE + 1));
      expect(second.claim).toBeGreaterThan(first.claim);
      const said = {
        pr: PR,
        kind: "review-failed",
        message: "it failed",
        key: `review:${first.id}`,
      };
      expect(
        yield* finishReviewSaying(store, repo)(first.id, first.claim, failed, T0 + LEASE + 2, said),
      ).toBe(false);
      const now = Option.getOrThrow(yield* store.review(first.id));
      expect([now.status, now.claim]).toEqual(["running", second.claim]);
      expect(yield* repo.events(Option.some(PR), 10)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "ends nothing where its line's write fails: the review still runs, nothing written",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const r = yield* claimed;
        const failing = {
          ...repo,
          record: () => Effect.fail(new StoreError({ message: "the activity is full" })),
        };
        const said = {
          pr: PR,
          kind: "review-failed",
          message: "it failed",
          key: `review:${r.id}:end:1`,
        };
        const exit = yield* Effect.exit(
          finishReviewSaying(store, failing)(r.id, r.claim, failed, T0 + 1, said),
        );
        expect(exit._tag).toBe("Failure");
        expect(
          yield* exec("SELECT status, claim, error, updated_at FROM reviews WHERE id = ?", r.id),
        ).toEqual([{ status: "running", claim: r.claim, error: null, updated_at: T0 }]);
        expect(yield* repo.events(Option.some(PR), 10)).toEqual([]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("ends the review with nothing to say: it ended, and the activity is as it was", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* claimed;
      expect(yield* finishReviewSaying(store, repo)(r.id, r.claim, failed, T0 + 1, undefined)).toBe(
        true,
      );
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("failed");
      expect(yield* repo.events(Option.some(PR), 10)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("ends the review and says it once, however often the commit is replayed", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* claimed;
      const said = { pr: PR, kind: "review-failed", message: "it failed", key: `review:${r.id}` };
      const end = finishReviewSaying(store, repo);
      expect(yield* end(r.id, r.claim, failed, T0 + 1, said)).toBe(true);
      expect(yield* end(r.id, r.claim, failed, T0 + 2, said)).toBe(false);
      const events = yield* repo.events(Option.some(PR), 10);
      expect(events.map((e) => [e.kind, e.message])).toEqual([["review-failed", "it failed"]]);
    }).pipe(Effect.provide(Stores)),
  );
});
