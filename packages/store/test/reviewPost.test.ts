// The post's door (`postsDue`, `postDone`, `postDoneSaying`): a post owed listed with the claim
// its end was written under, and settled only for that end, once. Each test ends with the
// review's post owed, the posts listed, and the PR's activity.

import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RepoStore } from "../src/RepoStore.ts";
import { type ReviewAnswers, type ReviewDone, ReviewStore } from "../src/ReviewStore.ts";
import { postDoneSaying } from "../src/reviewEnd.ts";
import { exec, Stores, T0 } from "./support.ts";

const LEASE = 600_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);

const failed: ReviewDone = {
  status: "failed",
  error: Option.some("it failed"),
  refused: false,
  ranOut: Option.none(),
  summary: "",
  findings: [],
  asked: [],
};

/** A review of `head` on `pr`, claimed and concluded `done` by its worker: its post owed. */
const owed = (pr: PrNumber = PR, head = HEAD, done: ReviewDone = failed) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    yield* store.startReview(pr, head, Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    expect(
      yield* store.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        T0 + 1,
      ),
    ).toBe(true);
    return c.id;
  });

/** The review's post owed, the posts listed, and its PR's activity. */
const seen = (id: number, pr: PrNumber = PR) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const repo = yield* RepoStore;
    const [row] = yield* exec("SELECT post_due, claim, status FROM reviews WHERE id = ?", id);
    const events = yield* repo.events(Option.some(pr), 10);
    return {
      row,
      posts: yield* store.postsDue,
      activity: events.map((e) => `${e.kind}: ${e.message}`).reverse(),
    };
  });

describe("a post owed", () => {
  it.effect("is listed by review, with the claim its end was written under", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const b = yield* owed(8 as PrNumber, "b".repeat(40));
      const a = yield* owed(9 as PrNumber, "c".repeat(40));
      expect(yield* store.postsDue).toEqual([
        { review: b, claim: 2 },
        { review: a, claim: 2 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is settled once, for the end it was owed for alone", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* owed();
      // Another claim's, or none's: nothing settled.
      expect(yield* store.postDone(r, 1, T0 + 2)).toBe(false);
      expect(yield* store.postDone(r, 3, T0 + 2)).toBe(false);
      expect(yield* seen(r)).toEqual({
        row: { post_due: 1, claim: 2, status: "failed" },
        posts: [{ review: r, claim: 2 }],
        activity: [],
      });
      expect(yield* store.postDone(r, 2, T0 + 2)).toBe(true);
      // Settled again, as a replay after its confirmation: nothing more.
      expect(yield* store.postDone(r, 2, T0 + 3)).toBe(false);
      expect(yield* seen(r)).toEqual({
        row: { post_due: 0, claim: 2, status: "failed" },
        posts: [],
        activity: [],
      });
      expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", r)).toEqual([
        { updated_at: T0 + 2 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is settled for its own review alone, another's under the same claim kept", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const a = yield* owed(8 as PrNumber, "b".repeat(40));
      const b = yield* owed(9 as PrNumber, "c".repeat(40));
      expect(yield* store.postDone(a, 2, T0 + 2)).toBe(true);
      expect(yield* store.postsDue).toEqual([{ review: b, claim: 2 }]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("of an earlier end, settled late, never settles a newer end's", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* owed();
      // Its author retries it before its post went out; it ends again, under a newer claim.
      expect(yield* store.retryAuthorReview(r, HEAD, 5, T0 + 2)).toBe(true);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2));
      expect(
        yield* store.concludeReview(
          r,
          { kind: "claim", claim: c.claim },
          { kind: "done", done: failed, settles: [] },
          T0 + 3,
        ),
      ).toBe(true);
      expect(yield* store.postsDue).toEqual([{ review: r, claim: 4 }]);
      // The first end's post, finishing late, settles nothing.
      expect(yield* store.postDone(r, 2, T0 + 4)).toBe(false);
      expect(yield* store.postsDue).toEqual([{ review: r, claim: 4 }]);
      expect(yield* store.postDone(r, 4, T0 + 5)).toBe(true);
      expect(yield* store.postsDue).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "given up says why on the PR's activity in the same commit, only where it was owed",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const r = yield* owed();
        const said = {
          pr: PR,
          kind: "review-post-dropped",
          message: "the PR is gone",
          key: `post:${r}:2`,
        };
        expect(yield* postDoneSaying(store, repo)(r, 2, T0 + 2, said)).toBe(true);
        expect(
          yield* postDoneSaying(store, repo)(r, 2, T0 + 3, { ...said, key: `post:${r}:2:again` }),
        ).toBe(false);
        expect(yield* seen(r)).toEqual({
          row: { post_due: 0, claim: 2, status: "failed" },
          posts: [],
          activity: ["review-post-dropped: the PR is gone"],
        });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("is owed by no review that is not ended: SQLite refuses one on a stale review", () =>
    Effect.gen(function* () {
      const r = yield* owed();
      const exit = yield* Effect.exit(exec("UPDATE reviews SET status = 'stale' WHERE id = ?", r));
      expect(exit._tag).toBe("Failure");
      expect((yield* seen(r)).row).toEqual({ post_due: 1, claim: 2, status: "failed" });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a review id, a time or a claim that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      for (const call of [
        store.postDone(-1, 1, T0),
        store.postDone(1, 1, -1),
        store.postDone(1, 1.5, T0),
      ])
        expect((yield* Effect.exit(call))._tag).toBe("Failure");
    }).pipe(Effect.provide(Stores)),
  );
});

describe("the review's other doors, kept to what they do", () => {
  it.effect("a human's answer makes the review approved or changes, nothing else", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* owed();
      const answer = (status: string) =>
        ({ answers: new Map(), by: "mona", note: "", status }) as unknown as ReviewAnswers;
      for (const status of ["pending", "running", "stale", "asks", "failed"])
        expect(
          (yield* Effect.exit(store.answerReview(r, answer(status), T0 + 2)))._tag,
          status,
        ).toBe("Failure");
      expect((yield* seen(r)).row).toEqual({ post_due: 1, claim: 2, status: "failed" });
      expect(yield* store.answerReview(r, answer("approved"), T0 + 3)).toBe(true);
      expect((yield* seen(r)).row).toMatchObject({ status: "approved" });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("a stale drops only a review its worker runs: never one pending", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      expect(yield* store.staleReview(r.id, r.claim, T0 + 1)).toBe(false);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end due is read of an open review only", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: c.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 1);
      expect(Option.isSome(yield* store.deliveryDue(c.id))).toBe(true);
      // A row that says its end is due on a review that ended: none read.
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", c.id);
      expect(yield* store.deliveryDue(c.id)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );
});
