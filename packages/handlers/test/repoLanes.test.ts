// A repository's lanes as its object reads them for the route: from its own lanes, events and
// reviews (`repoLanes`). The Rust's tests of the route, by name, where they read a lane.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, it } from "@effect/vitest";
import { Lane, PrNumber, RepoName } from "@mergeloop/core";
import { Migrations, RepoStore, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { lanesRead, repoLanes } from "../src/laneViews.ts";

const Stores = Layer.mergeAll(RepoStore.layer, ReviewStore.layer).pipe(
  Layer.provideMerge(Layer.effectDiscard(Migrations.migrate)),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const T0 = Date.UTC(2026, 11, 8, 12);
const pr = (n: number) => PrNumber.make(n);

const entry = (number: number, layers: ReadonlyArray<number>, state: Lane.EntryState) => ({
  number: pr(number),
  priority: false,
  state,
  summary: Lane.emptyPrSummary,
  layers: layers.map(pr),
  heads: [],
  recheck: Option.none(),
  gaveUp: Option.none(),
  labeled: [],
});

describe("a repository's lanes", () => {
  it.effect("theLaneSaysWhatItsActiveJobIsDoing", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const lane: Lane.Lane = {
        ...Lane.emptyLane,
        entries: [entry(10, [2, 3], { kind: "active" })],
      };
      yield* store.saveLane("main", lane);
      const step = Effect.map(repoLanes(REPO), (views) => views[0]?.entries[0]?.step);

      // Before the job's first event.
      expect(yield* step).toBeNull();
      // A stack's events are its layers'.
      for (const [kind, shown] of [
        ["rebasing", "rebasing"],
        ["published", "checks"],
        ["fixing", "fixing"],
        ["rebase-skipped", "checks"],
      ] as const) {
        for (const layer of [2, 3]) yield* store.record(pr(layer), kind, "", T0);
        expect(yield* step, `after ${kind}`).toBe(shown);
      }
      yield* store.saveLane("main", {
        ...lane,
        merging: Option.some({ number: pr(10), prs: [pr(2), pr(3)], top: pr(3), head: "h" }),
      });
      expect(yield* step).toBe("merging");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("readsTheStepOnlyFromItsOwnPrsEvents", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      yield* store.saveLane("main", {
        ...Lane.emptyLane,
        entries: [entry(4, [], { kind: "active" })],
      });
      yield* store.record(pr(4), "rebasing", "", T0);
      // Another PR's job, newer.
      yield* store.record(pr(5), "fixing", "", T0 + 1);
      const views = yield* repoLanes(REPO);
      expect(views[0]?.entries[0]?.step).toBe("rebasing");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("showsEachLaneByTrunkWithItsRepoAndTheNewestReviewOfAPr", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const reviews = yield* ReviewStore;
      yield* store.saveLane("release", {
        ...Lane.emptyLane,
        entries: [entry(7, [], { kind: "waiting" })],
      });
      yield* store.saveLane("main", {
        ...Lane.emptyLane,
        entries: [entry(8, [], { kind: "waiting" })],
      });
      yield* reviews.startReview(pr(7), "h", "main", Option.none(), Option.none(), T0);
      const views = yield* repoLanes(REPO);
      expect(views.map((v) => [v.repo, v.trunk, v.entries.map((e) => e.number)])).toEqual([
        ["o/r", "main", [8]],
        ["o/r", "release", [7]],
      ]);
      expect(views[1]?.entries[0]?.review?.status).toBe("pending");
      expect(views[0]?.entries[0]?.review).toBeNull();
    }).pipe(Effect.provide(Stores)),
  );
});

// A review is of a PR on the branch it merges into: the lanes' view never lets one made for another
// branch than the lane's answer for it. Where the gate would hold as made for another branch, the
// view shows that; a post owed by such a review makes nothing wait.
describe("a review made for another branch than its lane's, in the lanes' view", () => {
  /** PR `n`'s review of `head`, made for `trunk`, ended `status`, its post owed. */
  const ended = (n: number, trunk: string, status: "approved" | "changes" | "asks" | "failed") =>
    Effect.gen(function* () {
      const reviews = yield* ReviewStore;
      yield* reviews.startReview(pr(n), `h${n}`, trunk, Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* reviews.claimReview(0, T0 + 1));
      const done = {
        status,
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "",
        findings: [],
        asked: [],
      } as const;
      yield* reviews.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        T0 + 2,
      );
    });
  const LINE =
    "its review was for `main`, not `release`: push a new commit to have it reviewed for `release`";

  for (const status of ["changes", "asks", "failed"] as const)
    it.effect(`shows a stack's upper layer held as made for another branch: ${status}`, () =>
      Effect.gen(function* () {
        yield* ended(1, "release", "approved");
        yield* ended(2, "main", status);
        // Saved while the lower layer was still reviewing; it has approved since.
        yield* (yield* RepoStore).saveLane("release", {
          ...Lane.emptyLane,
          entries: [
            entry(10, [1, 2], {
              kind: "held",
              hold: { kind: "layer", number: pr(1), hold: { kind: "reviewing" } },
            }),
          ],
        });
        const read = yield* lanesRead(REPO);
        const hold = read.lanes[0]?.entries[0]?.hold;
        expect([hold?.reason, hold?.layer, hold?.message]).toEqual([
          "review_retargeted",
          2,
          `#2 is not ready: ${LINE}`,
        ]);
        // Its post owed makes nothing wait.
        expect(
          (yield* (yield* ReviewStore).latestReview(pr(2))).pipe(Option.map((r) => r.postDue)),
        ).toEqual(Option.some(true));
        expect(read.posting).toEqual([]);
      }).pipe(Effect.provide(Stores)),
    );

  it.effect(
    "waits on the PRs whose review asks a question of its agent: unanswered, or its reply owed",
    () =>
      Effect.gen(function* () {
        const reviews = yield* ReviewStore;
        for (const [n, status] of [
          [1, "changes"],
          [2, "asks"],
          [3, "approved"],
        ] as const)
          yield* ended(n, "main", status);
        yield* ended(4, "release", "changes");
        yield* (yield* RepoStore).saveLane("main", {
          ...Lane.emptyLane,
          entries: [1, 2, 3, 4].map((n) => entry(n, [], { kind: "waiting" })),
        });
        const idOf = (n: number) =>
          Effect.map(reviews.latestReview(pr(n)), (r) => Option.getOrThrow(r).id);
        // None asked: none waits, and the read is as before.
        expect((yield* lanesRead(REPO)).answering).toEqual([]);
        for (const n of [1, 2, 3, 4])
          yield* reviews.addQuestion(yield* idOf(n), "f1", "@ml why?", "maint", T0 + 3);
        // An approval holds nothing, nor a review made for another branch than its lane's.
        expect((yield* lanesRead(REPO)).answering).toEqual([pr(1), pr(2)]);
        // PR 1's answered, its reply owed: it still waits; once settled, no longer.
        const [taken] = Option.getOrThrow(yield* reviews.claimQuestion(0, T0 + 4));
        expect(taken.number).toBe(pr(1));
        yield* reviews.answerQuestion(
          taken.id,
          taken.claim,
          "q1",
          { error: "no key" },
          T0 + 5,
          true,
        );
        expect((yield* lanesRead(REPO)).answering).toEqual([pr(1), pr(2)]);
        yield* reviews.questionReplyDone(taken.id, "q1");
        expect((yield* lanesRead(REPO)).answering).toEqual([pr(2)]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("shows a PR held as made for another branch, and waits on no post of it", () =>
    Effect.gen(function* () {
      yield* ended(1, "main", "changes");
      yield* ended(2, "release", "changes");
      yield* (yield* RepoStore).saveLane("release", {
        ...Lane.emptyLane,
        entries: [
          entry(1, [], { kind: "held", hold: { kind: "reviewing" } }),
          entry(2, [], { kind: "held", hold: { kind: "reviewing" } }),
        ],
      });
      const read = yield* lanesRead(REPO);
      const [one, two] = read.lanes[0]?.entries ?? [];
      expect([one?.hold?.reason, one?.hold?.layer, one?.hold?.message]).toEqual([
        "review_retargeted",
        null,
        LINE,
      ]);
      // The lane's own branch answers as before.
      expect(two?.hold?.reason).toBe("review_changes");
      expect(read.posting).toEqual([pr(2)]);
    }).pipe(Effect.provide(Stores)),
  );
});
