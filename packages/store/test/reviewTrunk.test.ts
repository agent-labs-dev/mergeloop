// A review is of a PR on the branch it merges into: the store keeps that branch on each review, and
// what goes on from one review to another keeps to it. A review from before it was kept has none,
// and answers for any branch.
import { describe, expect, it } from "@effect/vitest";
import { Review, type ReviewStatus } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { MAX_ROW_BYTES } from "../src/internal.ts";
import { ReviewStore } from "../src/ReviewStore.ts";
import { exec, Stores, T0 } from "./support.ts";

const PR = 7;
const get = <A>(o: Option.Option<A>): A => Option.getOrThrow(o);

const finding = (sentBack: boolean) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id: "f1",
    kind: "other",
    title: "Retry never stops",
    confidence: 100,
    lean: "change",
    finding: "The retry loop has no bound.",
    sent_back: sentBack,
    asked: false,
    threaded: true,
    bar: 80,
  });

/** PR 7's review of `head` for `trunk`, run and ended `status`: its id. */
const ended = (
  head: string,
  trunk: string,
  status: ReviewStatus.ReviewStatus,
  at: number,
  findings = status === "approved" ? [] : [finding(true)],
) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const r = yield* store.startReview(
      PR,
      head,
      trunk,
      Option.some(`d-${head}`),
      Option.none(),
      at,
    );
    const { claim } = get(yield* store.claimReview(0, at + 1));
    const done = {
      status,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "s",
      findings,
      asked: [],
    };
    expect(yield* store.finishReview(r.id, claim, done, at + 2)).toBe(true);
    return r.id;
  });

/** Review `id` made before the branch was kept. */
const fromBefore = (id: number) => exec("UPDATE reviews SET trunk = NULL WHERE id = ?", id);

describe("a review's branch", () => {
  it.effect("keepsTheBranchItWasMadeForAndRefusesAnEmptyOne", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, "h1", "main", Option.none(), Option.none(), T0);
      expect(r.trunk).toEqual(Option.some("main"));
      expect(get(yield* store.latestReview(PR)).trunk).toEqual(Option.some("main"));
      const refused = yield* Effect.exit(
        store.startReview(8, "h1", "", Option.none(), Option.none(), T0),
      );
      expect(Exit.isFailure(refused)).toBe(true);
      expect(yield* store.latestReview(8)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  // A row a Durable Object would refuse is refused before it is written, its branch counted.
  it.effect("countsTheBranchInTheRowsItWrites", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const long = "t".repeat(MAX_ROW_BYTES);
      const refused = (e: Effect.Effect<unknown, unknown>) =>
        Effect.map(Effect.flip(e), (error) => expect(error).toMatchObject({ table: "reviews" }));
      yield* refused(store.startReview(PR, "h1", long, Option.none(), Option.none(), T0));
      expect(yield* store.latestReview(PR)).toEqual(Option.none());
      // Carried from a review for any branch, to one past the limit.
      const id = yield* ended("h1", "main", "approved", T0);
      yield* fromBefore(id);
      yield* refused(store.carryReview(PR, "h1", "h2", long, T0 + 10));
      expect(yield* store.reviewAtHead(PR, "h2")).toEqual(Option.none());
      // A queue change of a review whose branch is near the limit.
      yield* exec("UPDATE reviews SET trunk = ? WHERE id = ?", long.slice(100), id);
      yield* refused(store.reviewQueueChange(PR, "h1", "h3", T0 + 20));
      expect(yield* store.reviewAtHead(PR, "h3")).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("readsAReviewFromBeforeAsForAnyBranch", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, "h1", "main", Option.none(), Option.none(), T0);
      yield* fromBefore(r.id);
      expect(get(yield* store.review(r.id)).trunk).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  describe("a stale review started again", () => {
    /** A stale review of `h2` that goes on from `h1`, as a queue change leaves one, spent once. */
    const staleFrom = (trunk: string, before = false) =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const approved = yield* ended("h1", trunk, "approved", T0);
        if (before) yield* fromBefore(approved);
        yield* store.reviewQueueChange(PR, "h1", "h2", T0 + 10);
        const stale = get(yield* store.latestReview(PR));
        yield* exec("UPDATE reviews SET diff_id = 'd-old', attempts = 2 WHERE id = ?", stale.id);
        return stale.id;
      });

    it.effect("forTheSameBranchKeepsWhatItGoesOnFrom", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* staleFrom("main");
        const r = yield* store.startReview(PR, "h2", "main", Option.none(), Option.none(), T0 + 20);
        expect(r.id).toBe(id);
        expect([r.status, r.trunk, r.sinceHead, r.diffId, r.attempts]).toEqual([
          "pending",
          Option.some("main"),
          Option.some("h1"),
          Option.some("d-old"),
          2,
        ]);
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("fromBeforeTheBranchWasKeptKeepsWhatItGoesOnFromAsToday", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* staleFrom("main", true);
        expect(get(yield* store.review(id)).trunk).toEqual(Option.none());
        const r = yield* store.startReview(
          PR,
          "h2",
          "release",
          Option.none(),
          Option.none(),
          T0 + 20,
        );
        expect([r.trunk, r.sinceHead, r.diffId, r.attempts]).toEqual([
          Option.some("release"),
          Option.some("h1"),
          Option.some("d-old"),
          2,
        ]);
      }).pipe(Effect.provide(Stores)),
    );

    for (const diffId of [Option.none<string>(), Option.some("d-new")]) {
      it.effect(
        `forAnotherBranchKeepsNothingOfIt (${Option.getOrElse(diffId, () => "no id")})`,
        () =>
          Effect.gen(function* () {
            const store = yield* ReviewStore;
            const id = yield* staleFrom("main");
            const r = yield* store.startReview(PR, "h2", "release", diffId, Option.none(), T0 + 20);
            expect(r.id).toBe(id);
            expect([r.status, r.trunk, r.sinceHead, r.diffId, r.attempts]).toEqual([
              "pending",
              Option.some("release"),
              Option.none(),
              diffId,
              0,
            ]);
          }).pipe(Effect.provide(Stores)),
      );
    }

    it.effect("forAnotherBranchGoesOnFromWhatItIsGiven", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        yield* staleFrom("main");
        const r = yield* store.startReview(
          PR,
          "h2",
          "release",
          Option.some("d-new"),
          Option.some("r1"),
          T0 + 20,
        );
        expect([r.sinceHead, r.diffId]).toEqual([Option.some("r1"), Option.some("d-new")]);
      }).pipe(Effect.provide(Stores)),
    );
  });

  describe("an approval carried to a head with the same changes", () => {
    it.effect("holdsForItsOwnBranchAndSaysSo", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        yield* ended("h1", "main", "approved", T0);
        expect(yield* store.carryReview(PR, "h1", "h2", "main", T0 + 10)).toBe(true);
        const carried = get(yield* store.latestReview(PR));
        expect([carried.headSha, carried.status, carried.trunk]).toEqual([
          "h2",
          "approved",
          Option.some("main"),
        ]);
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("fromBeforeTheBranchWasKeptHoldsForAnyAndSaysWhich", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        yield* fromBefore(yield* ended("h1", "main", "approved", T0));
        expect(yield* store.carryReview(PR, "h1", "h2", "release", T0 + 10)).toBe(true);
        expect(get(yield* store.latestReview(PR)).trunk).toEqual(Option.some("release"));
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("doesNotHoldForAnotherBranch", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        yield* ended("h1", "main", "approved", T0);
        expect(yield* store.carryReview(PR, "h1", "h2", "release", T0 + 10)).toBe(false);
        expect(get(yield* store.latestReview(PR)).headSha).toBe("h1");
        expect(yield* store.reviewAtHead(PR, "h2")).toEqual(Option.none());
      }).pipe(Effect.provide(Stores)),
    );
  });

  it.effect("aQueueChangeWaitsForTheBranchOfTheReviewItGoesOnFrom", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      yield* ended("h1", "release", "approved", T0);
      yield* store.reviewQueueChange(PR, "h1", "h2", T0 + 10);
      expect(get(yield* store.latestReview(PR)).trunk).toEqual(Option.some("release"));
      yield* store.reviewQueueChange(PR, "h2", "h3", T0 + 20);
      const last = get(yield* store.latestReview(PR));
      expect([last.headSha, last.trunk]).toEqual(["h3", Option.some("release")]);
      // One from before the branch was kept passes none on.
      yield* fromBefore(last.id);
      yield* store.reviewQueueChange(PR, "h3", "h4", T0 + 30);
      expect(get(yield* store.latestReview(PR)).trunk).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  describe("its author's retry", () => {
    it.effect("runs again only for its own branch, or for any from before", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* ended("h1", "main", "failed", T0, []);
        const old = yield* ended("h2", "main", "failed", T0 + 5, []);
        yield* fromBefore(old);
        expect(yield* store.retryAuthorReview(id, "h1", "release", 3, T0 + 10)).toBe(false);
        expect(yield* exec("SELECT status, author_attempts FROM reviews WHERE id = ?", id)).toEqual(
          [{ status: "failed", author_attempts: 0 }],
        );
        expect(yield* store.retryAuthorReview(id, "h1", "main", 3, T0 + 10)).toBe(true);
        expect(yield* store.retryAuthorReview(old, "h2", "release", 3, T0 + 10)).toBe(true);
      }).pipe(Effect.provide(Stores)),
    );

    it.effect("owes a post given up again only for its own branch, or for any from before", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* ended("h1", "main", "changes", T0);
        const old = yield* ended("h2", "main", "changes", T0 + 5);
        yield* fromBefore(old);
        yield* exec("UPDATE reviews SET post_due = 0, post_ended = 'given_up'");
        expect(yield* store.reowePostForAuthor(id, "h1", "release", 3, T0 + 10)).toEqual({
          kind: "changed",
        });
        expect(
          yield* exec("SELECT post_ended, author_attempts FROM reviews WHERE id = ?", id),
        ).toEqual([{ post_ended: "given_up", author_attempts: 0 }]);
        expect((yield* store.reowePostForAuthor(id, "h1", "main", 3, T0 + 10)).kind).toBe("done");
        expect((yield* store.reowePostForAuthor(old, "h2", "release", 3, T0 + 10)).kind).toBe(
          "done",
        );
      }).pipe(Effect.provide(Stores)),
    );
  });

  describe("what a review settles of earlier ones", () => {
    const settledFirst = (first: string, firstBefore: boolean, second: string) =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* ended("h1", first, "changes", T0);
        if (firstBefore) yield* fromBefore(a);
        const b = yield* ended("h2", second, "changes", T0 + 10);
        yield* store.withdrawFinding(b, "f1", "wrong", T0 + 20);
        return get(yield* store.review(a)).findings[0]?.outcome;
      });

    it.effect("settlesThoseOfItsOwnBranch", () =>
      Effect.map(settledFirst("main", false, "main"), (o) =>
        expect(o).toEqual(Option.some("wrong")),
      ).pipe(Effect.provide(Stores)),
    );

    it.effect("settlesThoseFromBeforeTheBranchWasKept", () =>
      Effect.map(settledFirst("main", true, "release"), (o) =>
        expect(o).toEqual(Option.some("wrong")),
      ).pipe(Effect.provide(Stores)),
    );

    it.effect("settlesNoneOfAnotherBranch", () =>
      Effect.map(settledFirst("main", false, "release"), (o) =>
        expect(o).toEqual(Option.none()),
      ).pipe(Effect.provide(Stores)),
    );

    it.effect("settlesThoseOfAnyBranchFromAReviewFromBefore", () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* ended("h1", "main", "changes", T0);
        const b = yield* ended("h2", "release", "changes", T0 + 10);
        yield* fromBefore(b);
        yield* store.withdrawFinding(b, "f1", "wrong", T0 + 20);
        expect(get(yield* store.review(a)).findings[0]?.outcome).toEqual(Option.some("wrong"));
      }).pipe(Effect.provide(Stores)),
    );
  });
});
