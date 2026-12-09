// A test for each mutant the fourth re-check found surviving, named for the rule it holds.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, REPO, Run, seed } from "./support/Run.ts";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const MARK = `retry-checks:${FAILED}`;
const FAILING_CI = "version: 1\nfix_ci: { enabled: false }\n";

/** #1, failed at `old`, with a new head `new-1` whose checks passed. */
const failedWithGreenHead = (s: Fake["state"]) => {
  s.addPr(1);
  s.pr(1).labels = [FAILED];
  s.push(1, "new-1");
};
const marked = (n: number, head = "old") =>
  Effect.flatMap(RepoStore, (store) => seed(store.setLabelHead(n, MARK, head)));
const timed = (run: Run, also: (at: number, name: string) => void = () => {}) => {
  const calls: Array<readonly [number, string]> = [];
  run.onCall = (_, name) =>
    Effect.map(now, (at) => {
      calls.push([at, name]);
      also(at, name);
    });
  return calls;
};

describe("the fourth re-check's survivors", () => {
  // M02.
  it.effect("aMergeIsRememberedForADay", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let at = -1;
    timed(run, (t, name) => {
      if (name === "merge") at = t;
    });
    return against(
      run,
      Effect.gen(function* () {
        expect(Duration.toMillis(Loop.MERGED_FOR)).toBe(DAY);
        yield* run.tick();
        const q = yield* QueueStore;
        expect(yield* q.mergedRecently(at + DAY - 1)).toEqual([1]);
        expect(yield* q.mergedRecently(at + DAY)).toEqual([]);
      }),
    );
  });

  // M03.
  it.effect("aRefusedLabelSaysWhatGitHubSaid", () =>
    Effect.sync(() => {
      const refused = new Loop.LabelsRefused({ reason: "DELETE: 502 Bad Gateway" });
      expect(Loop.describe(refused)).toContain("502 Bad Gateway");
    }),
  );

  // M04.
  it.effect("aReadWhileAJobRunsWritesNothing", () => {
    const run = Run.new(new Fake(failedWithGreenHead));
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1);
        yield* seed((yield* QueueStore).rememberMerged(9, 1));
        const p = new Pending("sync", 10);
        yield* Loop.readRepo(REPO, p, false);
        yield* p.commit(Option.none());
        // No re-queue, no label created, no memory forgotten: the tick's alone.
        expect(run.gh.log).toEqual([]);
        expect(yield* (yield* QueueStore).mergedRecently(0)).toEqual([9]);
      }),
    );
  });

  // M05.
  it.effect("aReQueuePassWithPrsLeftToReadGoesOnAtOnce", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let n = 1; n <= 11; n++) {
          s.addPr(n);
          s.pr(n).labels = [FAILED];
          s.push(n, `new-${n}`);
          s.checksOn.set(`new-${n}`, new Map([["ci", "Pending"]]));
        }
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        for (let n = 1; n <= 11; n++) yield* marked(n);
        yield* run.tick();
        const tick = (yield* (yield* QueueStore).wakeups).find((w) => w.key === Loop.TICK);
        expect(tick?.at).toBe(yield* now);
      }),
    );
  });

  // M12: GitHub promises no order.
  it.effect("aReQueuePassReadsEveryFailedPrWhateverOrderGitHubListsThem", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let n = 1; n <= 11; n++) {
          s.addPr(n);
          s.pr(n).labels = [FAILED];
          s.push(n, `new-${n}`);
          s.checksOn.set(`new-${n}`, new Map([["ci", "Pending"]]));
        }
        s.unsortedSnapshots = 1;
      }),
    );
    const read = new Set<unknown>();
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checks") read.add(args[1]);
      });
    return against(
      run,
      Effect.gen(function* () {
        for (let n = 1; n <= 11; n++) yield* marked(n);
        yield* run.tick();
        yield* run.tick();
        expect(read.size).toBe(11);
      }),
    );
  });

  // M15.
  it.effect("aFailedForkPrIsNotQueuedAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        failedWithGreenHead(s);
        s.pr(1).isCrossRepository = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
    );
  });

  // M16.
  it.effect("aFailedPrOnHoldIsNotQueuedAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        failedWithGreenHead(s);
        s.pr(1).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
    );
  });

  // M21.
  it.effect("aFailedPrPushedBackToItsEjectedHeadIsNotQueuedAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "h1");
        // The snapshot shows `h1`; the branch is force-pushed back to the head ejected.
        s.freeze(1, 5);
        s.push(1, "old");
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
    );
  });

  // M23.
  it.effect("aFailedLabelTakenOffAsTheReQueueWritesIsQueuedAgain", () => {
    const run = Run.new(new Fake(failedWithGreenHead));
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "removeLabel" && args[2] === FAILED) {
          run.gh.state.pr(1).labels = run.gh.state.pr(1).labels.filter((l) => l !== FAILED);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1);
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("requeued");
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // M24.
  it.effect("aRateLimitInAReQueueWaitsForItsTime", () => {
    const run = Run.new(new Fake(failedWithGreenHead));
    let limitedAt = -1;
    const calls = timed(run, (at, name) => {
      if (name === "addLabel" && limitedAt < 0) {
        limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["addLabel", at + 10 * MIN]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1);
        yield* run.webhook();
        yield* run.alarms(() => run.merged().length > 0, 500);
        const refused = calls.findIndex(([, n]) => n === "addLabel");
        const during = calls.slice(refused + 1).filter(([t]) => t < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
        expect(yield* run.kinds(1)).toContain("requeued");
      }),
    );
  });

  // M29.
  it.effect("aRateLimitInAnEjectionsLabelsWaitsForItsTime", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    let limitedAt = -1;
    const calls = timed(run, (at, name) => {
      if (name === "addLabel" && limitedAt < 0) {
        limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["addLabel", at + 10 * MIN]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.labels(1).includes(FAILED) && !run.labels(1).includes(TRIGGER));
        const refused = calls.findIndex(([, n]) => n === "addLabel");
        const during = calls.slice(refused + 1).filter(([t]) => t < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
        expect((yield* run.exits()).map(([, o]) => o)).toEqual(["ejected"]);
      }),
    );
  });

  // M32.
  it.effect("anEjectionNotForItsChecksIsNotQueuedAgainOnAGreenPush", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.rebase.fail = "conflict";
    return against(
      run,
      Effect.gen(function* () {
        yield* marked(1, "pr-1-v0");
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* (yield* RepoStore).labelHead(1, MARK)).toEqual(Option.some(""));
        run.rebase.fail = undefined;
        run.gh.state.push(1, "green");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([[1, FAILED]]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

// M08 went with the pruning of retry marks, M44 with the body in the outbox. M39, the cancel's
// write to a layer that lost its label as the cancel wrote, needs a stack: no single PR reaches it.
