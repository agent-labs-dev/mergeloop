import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { GettingReady, type StepFailed } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

/** The reason a tick failed with, if it failed. */
const reasonOf = (failed: Result.Result<unknown, unknown>) => {
  const error = Result.isFailure(failed) ? (failed.failure as StepFailed).failure : undefined;
  return error !== undefined && "reason" in error ? String(error.reason) : "";
};

// The queue assumes GitHub numbers a stack among the repo's PRs and issues, and the fake refuses a
// stack numbered as a PR. These tests let it, for the queue's own check: such a read fails, and
// writes nothing.
it.effect("a stack numbered as a PR of the read fails the read, and the next goes on", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
    }),
  );
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
      const s = run.gh.state;
      s.stackNumbersOfPrs = true;
      s.addPr(20);
      s.addStack(20, [15], [15]);
      const lanes = yield* run.lane();
      const events = yield* run.events();
      const writes = run.gh.log.length;
      const stored = run.statements.length;
      yield* TestClock.adjust(Duration.minutes(1));
      const failed = yield* run.tryTick();
      const error = Result.isFailure(failed) ? (failed.failure as StepFailed).failure : undefined;
      expect(error?._tag).toBe("QueueFailed");
      expect(error && "reason" in error ? error.reason : "").toContain("stack #20 ");
      // The tick's own count and time, and its wakeup again: nothing else is stored.
      const tables = run.statements
        .slice(stored)
        .filter((q) => /^\s*(insert|update|delete)/i.test(q))
        .map((q) => /(?:into|update|from)\s+"?(\w+)/i.exec(q)?.[1]);
      expect(new Set(tables)).toEqual(new Set(["meta", "wakeups"]));
      expect(run.gh.log.length).toBe(writes);
      expect(yield* run.lane()).toEqual(lanes);
      expect(yield* run.events()).toEqual(events);
      // GitHub numbered the stack apart after all.
      s.stacks.set(30, s.stacks.get(20) ?? []);
      s.stacks.delete(20);
      s.pr(15).stack = Option.some({ number: 30, baseRefName: "main" });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.drain();
      expect(run.merged().toSorted()).toEqual([15, 20]);
      expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
    }),
    run.layer,
  );
});

it.effect("a stack numbered as a PR fails the read however the read has the PR", () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<readonly [string, (s: State) => void]> = [
      ["labelled and alone, read before the stack", (s) => s.addPr(20)],
      [
        "an unlabelled layer of another stack",
        (s) => {
          s.addStack(30, [20, 31], [31]);
        },
      ],
      [
        "labelled and behind its own stack's listing",
        (s) => {
          s.addPr(20);
          s.pr(20).stack = Option.some({ number: 40, baseRefName: "main" });
          s.stacks.set(40, []);
        },
      ],
    ];
    for (const [name, has20] of cases) {
      const run = Run.new(
        new Fake((s) => {
          s.stackNumbersOfPrs = true;
          has20(s);
          s.addStack(20, [25], [25]);
        }),
      );
      const failed = yield* Effect.provide(run.tryTick(), run.layer);
      const error = Result.isFailure(failed) ? (failed.failure as StepFailed).failure : undefined;
      expect(error && "reason" in error ? error.reason : "", name).toContain("stack #20 ");
      // Nothing written on GitHub: not even the repo's missing labels.
      expect(run.gh.log, name).toEqual([]);
    }
  }),
);

/** Billing told of each queueing, as the PR and its count. */
const told = (run: Run) => {
  const queued: Array<readonly [number, string]> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) => Effect.sync(() => void queued.push([key.pr, key.enqueue])),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return queued;
};

/** The next tick fails naming stack #20; the lanes and the rows beside them stay as they were. */
const failsOn20 = (run: Run, queued: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const rows = Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
    const [lanes, before, told] = [yield* store.lanes, yield* rows, queued.length];
    yield* TestClock.adjust(Duration.minutes(1));
    expect(reasonOf(yield* run.tryTick())).toContain("stack #20 ");
    expect(yield* store.lanes).toEqual(lanes);
    expect(yield* rows).toEqual(before);
    expect(queued).toHaveLength(told);
  });

describe("a number the queue holds as a PR's, from this tick or an earlier one, read as a stack's", () => {
  it.effect("a lone PR's entry, unlabelled as a stack of its number is labelled", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(20);
        s.pr(20).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.addPr(21);
        s.pr(21).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([20, 21]));
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.pr(20).labels = [];
        s.addStack(20, [15, 16], [15, 16]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });

  it.effect("a lone PR's entry on another trunk, unlabelled as a stack of its number is", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addPr(20);
        s.pr(20).baseRefName = "release";
        s.pr(20).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.some([20]));
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.pr(20).labels = [];
        s.addStack(20, [15], [15]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });

  it.effect("a PR merged, which a lagging snapshot still shows labelled", () => {
    const run = Run.new(new Fake((s) => s.addPr(20)));
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([20]);
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.pr(20).state = "OPEN";
        s.addStack(20, [15], [15]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });

  it.effect("a PR merged, which the snapshot no longer shows", () => {
    const run = Run.new(new Fake((s) => s.addPr(20)));
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([20]);
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.addStack(20, [15], [15]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });

  it.effect("a PR in the read's failed list", () => {
    const run = Run.new(
      new Fake((s) => {
        s.stackNumbersOfPrs = true;
        s.addPr(20);
        s.pr(20).labels = ["mergeloop:failed"];
        s.addStack(20, [15], [15]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    const queued = told(run);
    return Effect.provide(failsOn20(run, queued), run.layer);
  });

  it.effect(
    "a lone PR's row beside the lane, unlabelled as a stack of its number is labelled",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(20);
          s.checksOn.set(s.head(20), new Map([["ci", "Failed"]]));
        }),
      ).jobsBesideTheLane(true);
      // Its run never ends, nor takes its stop: its row stays.
      run.rebase.lost = true;
      run.rebase.stopsRefused = 100;
      const queued = told(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const s = run.gh.state;
          s.pr(20).labels = [];
          // Its entry leaves; its row stays while its run is asked to stop.
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(yield* run.laneInto("main")).toEqual(Option.some([]));
          expect(
            yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
          ).toHaveLength(1);
          s.stackNumbersOfPrs = true;
          s.addStack(20, [15], [15]);
          s.checksOn.set(s.head(15), new Map([["ci", "Passed"]]));
          yield* failsOn20(run, queued);
        }),
        run.layer,
      );
    },
  );
  it.effect(
    "a layer of a stack's row beside the lane, unlabelled as a stack of its number is",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addStack(30, [20], [20]);
          s.checksOn.set(s.head(20), new Map([["ci", "Failed"]]));
        }),
      ).jobsBesideTheLane(true);
      // Its run never ends, nor takes its stop: its row stays.
      run.rebase.lost = true;
      run.rebase.stopsRefused = 100;
      const queued = told(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const s = run.gh.state;
          s.pr(20).labels = [];
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(yield* run.laneInto("main")).toEqual(Option.some([]));
          expect(
            yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
          ).toHaveLength(1);
          s.stackNumbersOfPrs = true;
          s.addStack(20, [15], [15]);
          s.checksOn.set(s.head(15), new Map([["ci", "Passed"]]));
          yield* failsOn20(run, queued);
        }),
        run.layer,
      );
    },
  );
  it.effect("a layer of a stack's entry, unlabelled as a stack of its number is labelled", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(30, [20], [20]);
        s.pr(20).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([30]));
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.pr(20).labels = [];
        s.addStack(20, [15], [15]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });
});

describe("a number the queue holds as a stack's, from an earlier tick, read as a PR's", () => {
  it.effect("a one-layer stack's entry, its layer unlabelled as a lone PR of its number is", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(20, [15], [15]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([20]));
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.pr(15).labels = [];
        s.addPr(20);
        s.pr(20).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });

  it.effect("a stack's entry, its layers unlabelled as a lone PR of its number is labelled", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(20, [15, 16], [15, 16]);
        s.pr(15).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    );
    const queued = told(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([20]));
        const s = run.gh.state;
        s.stackNumbersOfPrs = true;
        s.pr(15).labels = [];
        s.pr(16).labels = [];
        s.addPr(20);
        s.pr(20).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* failsOn20(run, queued);
      }),
      run.layer,
    );
  });

  it.effect(
    "a stack's row beside the lane, its layers unlabelled as a lone PR of its number is",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addStack(20, [15], [15]);
          s.checksOn.set(s.head(15), new Map([["ci", "Failed"]]));
        }),
      ).jobsBesideTheLane(true);
      // Its run never ends, nor takes its stop: its row stays.
      run.rebase.lost = true;
      run.rebase.stopsRefused = 100;
      const queued = told(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const s = run.gh.state;
          s.pr(15).labels = [];
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(yield* run.laneInto("main")).toEqual(Option.some([]));
          expect(
            yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
          ).toHaveLength(1);
          s.stackNumbersOfPrs = true;
          s.addPr(20);
          yield* failsOn20(run, queued);
        }),
        run.layer,
      );
    },
  );
});

describe("the fake", () => {
  it.effect("refuses a stack numbered as a PR, however a test makes one", () =>
    Effect.gen(function* () {
      expect(() => new Fake((s) => s.addStack(20, [15, 20], [15, 20]))).toThrow("stack #20 ");
      const thenAPr = (s: State) => {
        s.addStack(20, [15], [15]);
        s.addPr(20);
      };
      expect(() => new Fake(thenAPr)).toThrow("stack #20 ");
      // Written straight into the map: refused at the next snapshot.
      const run = Run.new(new Fake((s) => s.addPr(20)));
      run.gh.state.stacks.set(20, [15]);
      const exit = yield* Effect.exit(Effect.provide(run.tick(), run.layer));
      expect(String(exit)).toContain("stack #20 has a PR's number");
    }),
  );
});

describe("a read refused for a stack numbered as a PR", () => {
  it.effect("writes nothing on GitHub: no label put back, none created", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(10);
        s.checksOn.set(s.head(10), new Map([["ci", "Failed"]]));
        s.pr(10).labels = ["mergeloop:failed"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        // Its retry mark at the head that failed; its new head passed: one to queue again.
        const store = yield* RepoStore;
        yield* seed(
          store.setLabelHead(10 as never, "retry-checks:mergeloop:failed", run.gh.state.head(10)),
        );
        const s = run.gh.state;
        s.push(10, "pr-10-fixed");
        s.checksOn.set("pr-10-fixed", new Map([["ci", "Passed"]]));
        s.stackNumbersOfPrs = true;
        s.addPr(20);
        s.addStack(20, [15], [15]);
        const failed = yield* run.tryTick();
        expect(reasonOf(failed)).toContain("stack #20 ");
        const written = run.gh.log.map(([name]) => name);
        expect(written.filter((n) => /Label$/.test(n))).toEqual([]);
        expect(run.labels(10)).toEqual(["mergeloop:failed"]);
        // GitHub numbered the stack apart: queued again, and the labels made, once read.
        s.stacks.set(30, s.stacks.get(20) ?? []);
        s.stacks.delete(20);
        s.pr(15).stack = Option.some({ number: 30, baseRefName: "main" });
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.kinds(10)).toContain("requeued");
        expect(s.repoLabels.length).toBeGreaterThan(0);
      }),
      run.layer,
    );
  });

  it.effect("writes nothing when the clash is through a failed PR's stack", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.stackNumbersOfPrs = true;
        s.addPr(20);
        s.addStack(30, [10], []);
        s.pr(10).labels = ["mergeloop:failed"];
        s.checksOn.set(s.head(10), new Map([["ci", "Failed"]]));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        // The failed PR's stack is numbered as the queued PR: GitHub says so in its snapshot.
        const s = run.gh.state;
        s.stacks.set(20, s.stacks.get(30) ?? []);
        s.stacks.delete(30);
        s.pr(10).stack = Option.some({ number: 20, baseRefName: "main" });
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(10 as never, "retry-checks:mergeloop:failed", s.head(10)));
        s.push(10, "pr-10-fixed");
        s.checksOn.set("pr-10-fixed", new Map([["ci", "Passed"]]));
        const failed = yield* run.tryTick();
        expect(reasonOf(failed)).toContain("stack #20 ");
        expect(run.gh.log.map(([name]) => name).filter((n) => /Label$/.test(n))).toEqual([]);
        expect(run.labels(10)).toEqual(["mergeloop:failed"]);
      }),
      run.layer,
    );
  });

  it.effect("is refused for a clash GitHub shows only as the re-queue reads it again", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(10);
        s.checksOn.set(s.head(10), new Map([["ci", "Failed"]]));
        s.pr(10).labels = ["mergeloop:failed"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const s = run.gh.state;
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(10 as never, "retry-checks:mergeloop:failed", s.head(10)));
        s.push(10, "pr-10-fixed");
        s.checksOn.set("pr-10-fixed", new Map([["ci", "Passed"]]));
        // A stack numbered as a labelled PR, made between the read and its read again.
        let snapshots = 0;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (name !== "snapshot" || ++snapshots !== 2) return;
            s.stackNumbersOfPrs = true;
            s.addPr(20);
            s.addStack(20, [15], [15]);
          });
        const failed = yield* run.tryTick();
        expect(snapshots).toBe(2);
        expect(reasonOf(failed)).toContain("stack #20 ");
      }),
      run.layer,
    );
  });

  for (const [what, merging, more] of [
    [
      "a stack's pending merge, as a lone PR of its number is labelled",
      { number: 20, prs: [15, 16], top: 16, head: "pr-16-v0" },
      (s: State) => s.addPr(20),
    ],
    [
      "a stack's pending merge with a layer of the number, not its top, as a stack of it is labelled",
      { number: 30, prs: [20, 16], top: 16, head: "pr-16-v0" },
      (s: State) => s.addStack(20, [15], [15]),
    ],
    [
      "a one-layer stack's pending merge, as a lone PR of its number is labelled",
      { number: 20, prs: [15], top: 15, head: "pr-15-v0" },
      (s: State) => s.addPr(20),
    ],
    [
      "a lone PR's pending merge, as a stack of its number is labelled",
      { number: 20, prs: [20], top: 20, head: "pr-20-v0" },
      (s: State) => s.addStack(20, [15], [15]),
    ],
  ] as const)
    it.effect(`is refused for ${what}, the intent its only witness`, () => {
      const run = Run.new(new Fake(() => {}));
      return Effect.provide(
        Effect.gen(function* () {
          const store = yield* RepoStore;
          yield* seed(
            store.saveLane("main", {
              ...Lane.emptyLane,
              merging: Option.some(merging as unknown as Lane.PendingMerge),
            }),
          );
          run.gh.state.stackNumbersOfPrs = true;
          more(run.gh.state);
          const failed = yield* run.tryTick();
          expect(reasonOf(failed)).toContain("stack #20 ");
        }),
        run.layer,
      );
    });
});
