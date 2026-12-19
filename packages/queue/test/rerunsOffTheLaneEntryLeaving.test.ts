// A rerun's row whose unit's entry the sync is putting out of its lane, though the lane keeps it a
// tick longer, set aside: let go of past the share a sync lets go of, or ejected with its label
// writes refused. Out of its lane: nothing asked, nothing refused, dropped silently at its
// deadline. A refusal's note, and a run's "ran again" note, go on the layers the lane's entry has:
// a stack held for another lane has only some. And the step after every pass, meeting GitHub's
// limit itself, keeps the tick's next wakeup at the limit's end.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const NEVER_STARTED = "GitHub did not start the failed jobs again within 2 minutes";

const asks = (run: Run) => run.gh.log.filter(([n]) => n === "rerunFailedJobs");

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) =>
    rows.filter((r) => r.id.includes("/rerun/")).map((r) => r.id.replace(/^.*\/rerun\/\d+/, "")),
);

const later = (run: Run, d: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(d);
    yield* run.tick();
  });

const layersOf = (trunk: string, n: number) =>
  Effect.map(
    Effect.flatMap(RepoStore, (s) => s.loadLane(trunk)),
    (lane) => lane.entries.find((e) => e.number === n)?.layers,
  );

const refusals = (run: Run) =>
  Effect.map(run.flakes(), (rows) => rows.filter((f) => f.kind === "refused").map((f) => f.pr));

/** Stack 20 of PR 30 in main's lane, its `ci` failed, its rerun's ask failing once. */
const stack20Failing = (s: State) => {
  s.required = ["ci"];
  s.actions = true;
  s.rerunNeverStarts = true;
  s.addStack(pr(20), [pr(30)], [pr(30)]);
  s.checksOn.set(s.head(pr(30)), new Map([["ci", "Failed"]]));
  s.failNext.push("rerunFailedJobs");
};

/** PR 31, from a fork, stacked onto PR 30: the sync ejects stack 20. */
const forkJoins20 = (s: State) => {
  s.addPr(pr(31));
  s.pr(pr(31)).isCrossRepository = true;
  s.pr(pr(31)).baseRefName = s.pr(pr(30)).headRefName;
  s.pr(pr(31)).stack = Option.some({ number: pr(20), baseRefName: "main" });
  s.stacks.set(pr(20), [pr(30), pr(31)]);
};

describe("a rerun's row, its unit's entry on its way out of its lane", () => {
  it.effect("let go of past the sync's share, kept a tick longer: asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        // Ten PRs ahead in main's lane, held by their reviews.
        s.required = ["ci"];
        for (let n = 2; n <= 11; n++) {
          s.addPr(pr(n));
          s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
        }
        stack20Failing(s);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        const s = run.gh.state;
        // The ten unlabelled, and stack 20 ejected: the sync lets go of ten, and keeps stack 20's
        // entry a tick longer.
        for (let n = 2; n <= 11; n++) s.pr(pr(n)).labels = [];
        forkJoins20(s);
        yield* later(run, "10 seconds");
        expect(yield* layersOf("main", 20)).toEqual([30]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        yield* later(run, "2 minutes");
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual([]);
        expect(yield* run.messages(30, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("ejected, its label writes refused, kept a tick longer: asks nothing", () => {
    const run = Run.new(new Fake(stack20Failing)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        const s = run.gh.state;
        forkJoins20(s);
        s.refusingLabelsOn.push(pr(30));
        yield* later(run, "10 seconds");
        expect(yield* layersOf("main", 20)).toEqual([30]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        expect(yield* refusals(run)).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a rerun's refusal, its stack held for another lane", () => {
  it.effect("noted on the layers the lane's entry has, not the other lane's", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.required = ["ci"];
        s.actions = true;
        s.rerunNeverStarts = true;
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.checksOn.set(s.head(pr(3)), new Map([["ci", "Failed"]]));
        s.addPr(pr(5));
        s.pr(pr(5)).baseRefName = "release";
        s.pr(pr(5)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(5)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        // Stack 20's listing shows PR 5, which release holds: main keeps the entry, PR 3 alone.
        run.gh.state.stacks.set(pr(20), [pr(3), pr(5)]);
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([3]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual([3]);
        expect(yield* run.messages(3, "rerun-failed")).toEqual([NEVER_STARTED]);
        expect(yield* run.messages(5, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("the step after every pass, meeting GitHub's limit itself", () => {
  it.effect("keeps the row, and the next wakeup at the limit's end", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.actions = true;
        s.rerunNeverStarts = true;
        s.addPr(pr(1));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toEqual(["/answered"]);
        const s = run.gh.state;
        // PR 1 read behind its stack's listing: no lane holds it, and the step reads its branch.
        s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.stacks.set(pr(20), []);
        yield* TestClock.adjust("10 seconds");
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        s.rateLimitNext = Option.some(["branchSha", at + 120_000]);
        yield* run.tryTick();
        expect(s.rateLimitNext).toEqual(Option.none());
        expect(yield* rerunRows).toEqual(["/answered"]);
        expect(Option.getOrThrow(yield* (yield* QueueStore).nextWakeup)).toBeGreaterThanOrEqual(
          at + 120_000,
        );
      }),
      run.layer,
    );
  });
});
