// The tick reads a lane's active entry as main does, and ejects a waiting PR held out tick after
// tick at `JOB_ERRORS_FOR`, on main's clock; a lane step its commit's checks refuse fails.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { redoing } from "../src/Loop.ts";
import { SetAside } from "../src/Step.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a waiting PR held out tick after tick", () => {
  it.effect("isEjectedAtJobErrorsForExactly", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(2)), (k) => k.includes("enqueued")),
          50,
        );
        run.gh.state.miscounted.set(pr(2), 1_000_000);
        yield* run.alarms(
          Effect.map(
            Effect.flatMap(QueueStore, (qs) => qs.failingSince("main", pr(2))),
            Option.isSome,
          ),
          50,
        );
        const since = Option.getOrThrow(yield* (yield* QueueStore).failingSince("main", pr(2)));
        yield* TestClock.setTime(since + 30 * MIN);
        yield* run.tryTick();
        expect((yield* run.exits()).some(([n]) => n === 2)).toBe(true);
      }),
      run.layer,
    );
  });
});

describe("a running PR a stale listing of another stack claims", () => {
  it.effect("keepsNoErrorTimeOfItsOwn", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addStack(pr(10), [pr(2)], [pr(2)]);
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    run.review = {
      hold: (_stacked, heads) =>
        Effect.succeed(
          heads.some(([n]) => n === 2)
            ? Option.some({ kind: "reviewing" } as const)
            : Option.none(),
        ),
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("published")),
          100,
        );
        run.gh.state.staleStacks.set(pr(10), [[pr(2), pr(1)], 1_000_000]);
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now >= 5 * MIN),
          100,
        );
        expect(Option.isNone(yield* (yield* QueueStore).failingSince("main", pr(1)))).toBe(true);
      }),
      run.layer,
    );
  });
});

describe("a held waiting PR past its bound while a job runs", () => {
  it.effect("isEjectedByATickNotByTheJobsSync", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        const qs = yield* QueueStore;
        const store = yield* RepoStore;
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("published")),
          100,
        );
        yield* TestClock.adjust(Duration.minutes(35));
        const now = yield* Clock.currentTimeMillis;
        yield* store.transaction(qs.noteFailing("main", pr(2), now - 31 * MIN));
        run.gh.state.miscounted.set(pr(2), 1_000_000);
        const step = yield* Effect.result(q.step(["tick"]));
        expect(step._tag).toBe("Success");
        expect((yield* run.exits()).some(([n]) => n === 2)).toBe(false);
      }),
      run.layer,
    );
  });
});

describe("a merge asked that a stale listing of another stack claims", () => {
  it.effect("isSeenThrough", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addStack(pr(10), [pr(2)], [pr(2)]);
      }),
    );
    run.review = {
      hold: (_stacked, heads) =>
        Effect.succeed(
          heads.some(([n]) => n === 2)
            ? Option.some({ kind: "reviewing" } as const)
            : Option.none(),
        ),
    };
    let mergeAsked = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!mergeAsked && name === "merge" && args[1] === 1) {
          mergeAsked = true;
          run.gh.state.failNext.push("merge");
          run.gh.state.staleStacks.set(pr(10), [[pr(2), pr(1)], 1_000_000]);
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().includes(pr(1)), 300);
        expect(run.merged()).toContain(1);
      }),
      run.layer,
    );
  });
});

describe("a stack's merge asked, its layer claimed by a stale stack and carrying a stale failed label", () => {
  it.effect("merges", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addStack(pr(20), [pr(3)], [pr(3)]);
      }),
    );
    run.review = {
      hold: (_stacked, heads) =>
        Effect.succeed(
          heads.some(([n]) => n === 3)
            ? Option.some({ kind: "reviewing" } as const)
            : Option.none(),
        ),
    };
    let mergeAsked = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!mergeAsked && name === "merge" && args[1] === 2) {
          mergeAsked = true;
          run.gh.state.failNext.push("merge");
          run.gh.state.staleStacks.set(pr(20), [[pr(3), pr(1)], 1_000_000]);
          run.gh.state.pr(pr(1)).labels = ["mergeloop", "mergeloop:failed"];
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().includes(pr(2)), 300);
        expect(run.merged()).toContain(1);
        expect(run.merged()).toContain(2);
      }),
      run.layer,
    );
  });
});

describe("a resumed merge whose ending a check refuses", () => {
  it.effect("failsItsLaneStep", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.mergePending = 3;
      }),
    );
    let failedStatusOnce = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!failedStatusOnce && name === "mergeStatus" && args[1] === 1) {
          failedStatusOnce = true;
          run.gh.state.failNext.push("mergeStatus");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(
            Effect.flatMap(QueueStore, (qs) => qs.run("main")),
            (r) => Option.isSome(r) && (r.value as { kind?: string }).kind === "resume",
          ),
          200,
        );
        run.defect.exits = (n) => (n === 1 ? 0 : 1);
        // The resumed merge's ending is refused: its lane step fails, said as a failure.
        let failed = false;
        for (let i = 0; i < 30 && !failed; i++) {
          const step = yield* Effect.result(q.step([]));
          failed =
            step._tag === "Failure" &&
            (step.failure as { readonly key?: string }).key === "lane:main";
          if (!failed) yield* TestClock.adjust(Duration.seconds(15));
        }
        expect(failed).toBe(true);
        expect(yield* run.kinds(pr(1))).not.toContain("set-aside");
        run.defect.exits = undefined;
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.length > 0),
          200,
        );
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([[1, "merged"]]);
      }),
      run.layer,
    );
  });
});

describe("a running stack whose layers' read fails as its job syncs the lane", () => {
  // Main's read fails, and so its sync: the lane is as it was, a PR whose label a person took off
  // meanwhile still in it, until a read works. The job's own reads go on.
  it.effect("syncsNothingUntilItsReadWorks", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addPr(pr(3));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(
            Effect.all([run.kinds(pr(2)), run.kinds(pr(3))]),
            ([a, b]) => a.includes("published") && b.includes("enqueued"),
          ),
          200,
        );
        // Only a read of the repo's view fails: the stack read that follows its snapshot.
        let failing = true;
        let viewRead = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (name === "snapshot") viewRead = true;
            else if (name === "stackLayers" && viewRead && failing) {
              run.gh.state.failNext.push("stackLayers");
              viewRead = false;
            }
          });
        run.gh.state.pr(pr(3)).labels = [];
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now - t0 >= 5 * MIN),
          300,
        );
        expect((yield* run.exits()).some(([n]) => n === 3)).toBe(false);
        failing = false;
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n, o]) => n === 3 && o === "dequeued")),
          300,
        );
      }),
      run.layer,
    );
  });
});

describe("a step its commit's checks refuse for its lane's active entry", () => {
  // It is not done again without that entry: the refusal is its failure, as main's would be. One
  // refused for another PR is done again without it.
  it.effect("failsAndIsNotDoneAgainWithoutIt", () =>
    Effect.gen(function* () {
      const tries: Array<ReadonlyArray<number>> = [];
      const step = (refused?: SetAside) =>
        Effect.suspend(() => {
          tries.push(refused?.prs ?? []);
          return refused === undefined
            ? Effect.fail(new SetAside({ prs: [1], check: "a test's" }))
            : Effect.succeed("done");
        });
      const active = yield* Effect.result(redoing(step, undefined, new Set([1])));
      expect(active._tag).toBe("Failure");
      expect(tries).toEqual([[]]);
      tries.length = 0;
      const other = yield* redoing(step, undefined, new Set([2]));
      expect(other).toBe("done");
      expect(tries).toEqual([[], [1]]);
    }),
  );
});
