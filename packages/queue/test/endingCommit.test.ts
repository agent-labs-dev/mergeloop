// What a step's commit holds every ending to: an exit that ends an enqueue names it, a second
// exit of it is refused, and an ending is whole or the commit fails.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Pending } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { Reads } from "../src/Labels.ts";
import { LABEL_COUNTS_LONGER } from "../src/Step.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** PR 1 queued in `main` and held there by its review: its enqueue open, its entry in the lane. */
const queued = () => {
  const run = Run.new(new Fake((s) => s.addPr(pr(1))));
  run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
  return run;
};

const exit = (p: Pending, ends: boolean) =>
  p.exit({
    trunk: "main",
    pr: pr(1),
    outcome: "dequeued",
    detail: "left the queue",
    head: Option.none(),
    summary: Lane.emptyPrSummary,
    reason: Option.none(),
    ends,
  });

const commit = (build: (p: Pending) => void) =>
  Effect.gen(function* () {
    const p = new Pending("test", 1);
    build(p);
    return yield* Effect.result(p.commit(Option.none()));
  });

const joined = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql<{ joined_seq: number | null }>`SELECT joined_seq FROM exits WHERE pr = 1 ORDER BY seq`,
    (rows) => rows.map((r) => r.joined_seq),
  ),
);

describe("a step that takes in another", () => {
  it.effect("keepsWhereEachOfItsLabelWritesWasDecided", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        const reads = new Reads();
        reads.saw(1, 1);
        const part = new Pending("part", 1, reads);
        part.label(pr(1), "remove", "mergeloop");
        const whole = new Pending("whole", 1);
        whole.absorb(part);
        yield* whole.commit(Option.none());
        const written = yield* QueueStore.use((q) => q.labelEffects);
        expect(written.map((e) => e.after)).toEqual([1]);
      }),
      run.layer,
    );
  });
});

describe("a step's commit", () => {
  it.effect("namesNoEnqueueForAnExitThatEndsNone", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const store = yield* RepoStore;
        const open = yield* store.openEnqueue(pr(1));
        expect(Option.isSome(open)).toBe(true);
        const done = yield* commit((p) => exit(p, false));
        expect(done._tag).toBe("Success");
        expect(yield* joined).toEqual([null]);
        expect(yield* store.openEnqueue(pr(1))).toEqual(open);
      }),
      run.layer,
    );
  });

  it.effect("failsAnEndingThatLeavesItsPrInALane", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const done = yield* commit((p) => exit(p, true));
        expect(Result.isFailure(done) && done.failure.message).toContain("still in a lane");
        expect(yield* joined).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("failsALaneThatWouldHoldAPrAnotherEntryHolds", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const store = yield* RepoStore;
        const main = yield* store.loadLane("main");
        const done = yield* commit((p) => p.saveLane("release", main));
        expect(Result.isFailure(done) && done.failure.message).toContain("one entry of one lane");
        expect((yield* store.lanes).map((l) => l.trunk)).toEqual(["main"]);
      }),
      run.layer,
    );
  });

  it.effect("takesInAPartsMergeYetToBeConfirmed", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const part = new Pending("part", 1);
        part.settling(pr(1));
        part.saveLane("main", Lane.emptyLane);
        const whole = new Pending("whole", 1);
        whole.absorb(part);
        expect((yield* Effect.result(whole.commit(Option.none())))._tag).toBe("Success");
        expect((yield* (yield* RepoStore).loadLane("main")).entries).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("failsAnEntryLeftWithItsEnqueueOpen", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const store = yield* RepoStore;
        const done = yield* commit((p) => p.saveLane("main", Lane.emptyLane));
        expect(Result.isFailure(done) && done.failure.message).toContain("with no exit");
        expect((yield* store.loadLane("main")).entries.map((e) => e.number)).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect("endsTheOpenEnqueueOnceAndRefusesASecondExitOfIt", () => {
    const run = queued();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const store = yield* RepoStore;
        const open = Option.getOrThrow(yield* store.openEnqueue(pr(1)));
        const first = yield* commit((p) => {
          exit(p, true);
          p.saveLane("main", Lane.emptyLane);
        });
        expect(first._tag).toBe("Success");
        expect(yield* joined).toEqual([open]);
        const second = yield* commit((p) => exit(p, true));
        expect(Result.isFailure(second) && second.failure).toMatchObject({
          _tag: "SetAside",
          prs: [1],
        });
        expect(Result.isFailure(second) && second.failure.message).toContain(
          "a second exit of the enqueue it ends",
        );
        expect(yield* joined).toEqual([open]);
      }),
      run.layer,
    );
  });
});

describe("a step's label write", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it.effect("withNoCountOfItsPrSetsThePrAside", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const done = yield* commit((p) => p.label(pr(1), "remove", "mergeloop"));
        expect(Result.isFailure(done) && done.failure).toMatchObject({
          _tag: "SetAside",
          prs: [1],
        });
        expect(yield* (yield* QueueStore).labelEffects).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("decidedWithNoReadOfItsPrIsPlacedByTheCountTheQueueStored", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* (yield* RepoStore).transaction(q.sawLabels([[1, 5]], 0));
        const done = yield* commit((p) => p.label(pr(1), "remove", "mergeloop"));
        expect(done._tag).toBe("Success");
        expect((yield* q.labelEffects).map((e) => e.after)).toEqual([5]);
      }),
      run.layer,
    );
  });

  it.effect("keepsAPrsCountLongerThanTheStepsItPrunes", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const now = 60 * DAY;
        yield* (yield* RepoStore).transaction(
          q.sawLabels([[1, 5]], now - DAY - LABEL_COUNTS_LONGER + 1),
        );
        yield* (yield* RepoStore).transaction(
          q.sawLabels([[2, 3]], now - DAY - LABEL_COUNTS_LONGER - 1),
        );
        const done = yield* commit((p) => p.prune(now - DAY));
        expect(done._tag).toBe("Success");
        expect(yield* q.labelReads([1, 2])).toEqual(new Map([[1, 5]]));
      }),
      run.layer,
    );
  });
});
