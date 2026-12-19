// A rerun GitHub was asked for outlives a read that fails while the lane waits on it: the read
// decides nothing, so the wait polls again in place, from the ask's time. It never deletes the
// run, rebases again, or asks again as a first ask. Past the wait, a read that fails ends it as a
// rerun that never started. Only what a read decides (a push, the PR gone) ends the job.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const one = 1 as PrNumber;

/** PR 1 on the lane, its `ci` failed, its failed jobs run again. */
const failing = (more: (s: State) => void) =>
  Run.onTheLane(
    new Fake((s) => {
      s.addPr(one);
      s.required = ["ci"];
      s.checks.set("ci", "Failed");
      s.actions = true;
      more(s);
    }),
  );

/** Rebases the lane's job ran: each a sandbox run, the first the one that starts the job. */
const rebases = (run: Run) => {
  let n = 0;
  run.rebase.custom = (job) => {
    if (job.task === "fix") return { result: run.rebase.fix(job, job.layer, job.head) };
    n += 1;
    return { result: run.rebase.rebase(job, "resolve") };
  };
  return () => n;
};

/** Fails every PR read after GitHub is asked to run the jobs again, through the first at `ms`. */
const failPrReadsThrough = (run: Run, ms: number) => {
  let asked: number | undefined;
  let done = false;
  const wait = { checksRead: 0, fixing: false };
  run.onCall = (_, name) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      if (name === "rerunFailedJobs") asked ??= now;
      if (asked === undefined) return;
      if (name === "sandbox.start") wait.fixing = true;
      if (name === "checks" && !wait.fixing) wait.checksRead += 1;
      if (done || name !== "pullRequest") return;
      run.gh.state.failNext.push("pullRequest");
      done = now - asked >= ms;
    });
  return wait;
};

/** Fails the PR read the `nth` time it is made after GitHub is asked to run the jobs again. */
const failPrReadAfterTheAsk = (run: Run, nth: (n: number) => boolean) => {
  let asked = false;
  let reads = 0;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (name === "rerunFailedJobs") asked = true;
      if (asked && name === "pullRequest") {
        reads += 1;
        if (nth(reads)) run.gh.state.failNext.push("pullRequest");
      }
    });
};

const NEVER_STARTED = "GitHub did not start the failed jobs again within 2 minutes";

const calls = (run: Run, name: string) => run.gh.log.filter(([n]) => n === name).length;

describe("a rerun asked for outlives a read that fails", () => {
  it.effect(
    "a PR read failing while GitHub lags the rerun polls again, and the rerun merges",
    () => {
      const run = failing((s) => {
        s.flaky = true;
        s.rerunLag = 5;
      });
      const rebased = rebases(run);
      failPrReadAfterTheAsk(run, (n) => n === 1);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tryTick();
          yield* run.tick();
          expect(rebased()).toBe(1);
          expect(calls(run, "rerunFailedJobs")).toBe(1);
          expect((yield* run.kinds(one)).filter((k) => k === "rerunning")).toHaveLength(1);
          expect(yield* run.messages(one, "rerun-failed")).toEqual([]);
          expect(run.rebase.fixes).toEqual([]);
          expect(run.merged()).toEqual([one]);
        }),
        run.layer,
      );
    },
  );

  it.effect("an ask with no answer outlives a failed PR read, and is asked again, not anew", () => {
    const run = failing((s) => {
      s.flaky = true;
    });
    const rebased = rebases(run);
    // GitHub's answer to the ask is lost, and the next step's PR read fails.
    let asks = 0;
    let reads = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "rerunFailedJobs" && ++asks === 1)
          run.gh.state.failNext.push("rerunFailedJobs");
        if (asks > 0 && name === "pullRequest" && ++reads === 1)
          run.gh.state.failNext.push("pullRequest");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(rebased()).toBe(1);
        expect(asks).toBe(2);
        expect((yield* run.kinds(one)).filter((k) => k === "rerunning")).toHaveLength(1);
        expect(yield* run.messages(one, "rerun-failed")).toEqual([]);
        expect(run.merged()).toEqual([one]);
      }),
      run.layer,
    );
  });

  it.effect("with no fix to spend, a PR read failing in the wait ejects nothing", () => {
    const run = failing((s) => {
      s.flaky = true;
      s.rerunLag = 5;
      s.fixesUsed.set(1, 3);
    });
    const rebased = rebases(run);
    failPrReadAfterTheAsk(run, (n) => n === 1);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        yield* run.tick();
        expect(rebased()).toBe(1);
        expect(yield* run.kinds(one)).not.toContain("ejected");
        expect(calls(run, "rerunFailedJobs")).toBe(1);
        expect(run.merged()).toEqual([one]);
      }),
      run.layer,
    );
  });

  it.effect("a PR read failing in a rerun that never starts keeps the wait's clock", () => {
    const run = failing((s) => {
      s.rerunNeverStarts = true;
    });
    const rebased = rebases(run);
    failPrReadAfterTheAsk(run, (n) => n === 20);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        yield* run.tick();
        expect(rebased()).toBe(1);
        expect(calls(run, "rerunFailedJobs")).toBe(1);
        expect((yield* run.kinds(one)).filter((k) => k === "rerunning")).toHaveLength(1);
        expect(yield* run.messages(one, "rerun-failed")).toEqual([NEVER_STARTED]);
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
      run.layer,
    );
  });

  it.effect("a PR read failing past the wait ends the rerun as one that never started", () => {
    const run = failing((s) => {
      s.rerunNeverStarts = true;
    });
    const rebased = rebases(run);
    // Every poll's read fails, the one at the end of the wait's 2 minutes included.
    const wait = failPrReadsThrough(run, 120_000);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        // Ended by the failed read at the wait's end, from the ask's time: no poll read the checks.
        expect(wait.checksRead).toBe(0);
        expect(rebased()).toBe(1);
        expect(calls(run, "rerunFailedJobs")).toBe(1);
        expect(yield* run.messages(one, "rerun-failed")).toEqual([NEVER_STARTED]);
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
      run.layer,
    );
  });

  it.effect("a read failing after the screen decides is the ending's, and fails the step", () => {
    const run = failing((s) => {
      s.rerunNeverStarts = true;
    });
    rebases(run);
    // PR 1 is closed while the lane waits; the ending's own read of it fails once.
    let asked = false;
    let reads = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "rerunFailedJobs") asked = true;
        if (!asked || name !== "pullRequest") return;
        reads += 1;
        if (reads === 3) run.gh.state.pr(1).state = "CLOSED";
        if (reads === 4) run.gh.state.failNext.push("pullRequest");
      });
    return Effect.provide(
      Effect.gen(function* () {
        const first = yield* run.tryTick();
        expect(first._tag).toBe("Failure");
        yield* run.settle();
        expect(yield* run.kinds(one)).not.toContain("rerun-failed");
        expect(run.merged()).toEqual([]);
        expect(yield* run.lane()).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "the alarm's budget spent on a PR read in the wait polls again, as a failed read",
    () => {
      const run = failing((s) => {
        s.flaky = true;
        s.rerunLag = 5;
      });
      const rebased = rebases(run);
      let asked = false;
      let reads = 0;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name === "rerunFailedJobs") asked = true;
          if (asked && name === "pullRequest" && ++reads === 1)
            run.gh.state.budgetNext.push("pullRequest");
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(rebased()).toBe(1);
          expect(calls(run, "rerunFailedJobs")).toBe(1);
          expect(run.merged()).toEqual([one]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a PR read answered not found in the wait is no failed read, and fails the step",
    () => {
      const run = failing((s) => {
        s.rerunNeverStarts = true;
      });
      rebases(run);
      let asked = false;
      let reads = 0;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name === "rerunFailedJobs") asked = true;
          if (asked && name === "pullRequest" && ++reads === 1)
            run.gh.state.notFoundNext.push("pullRequest");
        });
      return Effect.provide(
        Effect.gen(function* () {
          const ticked = yield* run.tryTick();
          expect(ticked._tag).toBe("Failure");
          expect(yield* run.messages(one, "rerun-failed")).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a stack's reads failing past the wait end it on each layer, the refusal its lower one's",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as PrNumber, [1, 2] as Array<PrNumber>, [1, 2] as Array<PrNumber>);
          s.required = ["ci"];
          s.actions = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
          s.rerunNeverStarts = true;
        }),
      );
      rebases(run);
      failPrReadsThrough(run, 120_000);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(yield* run.messages(one, "rerun-failed")).toEqual([NEVER_STARTED]);
          expect(yield* run.messages(2 as PrNumber, "rerun-failed")).toEqual([NEVER_STARTED]);
          const refused = (yield* run.flakes()).filter((f) => f.kind === "refused");
          expect(refused.map((f) => [f.pr, f.head])).toEqual([[1, "pr-1-r1"]]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "the alarm's budget spent as the wait ends defers the fix to another alarm, and spends no rebase",
    () => {
      const run = failing((s) => {
        s.rerunNeverStarts = true;
      });
      const rebased = rebases(run);
      // The alarm at the wait's end finds its budget spent at its read, and again at the next step's.
      let asked: number | undefined;
      let spent = 0;
      run.onCall = (_, name) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (name === "rerunFailedJobs") asked ??= now;
          if (
            asked !== undefined &&
            name === "pullRequest" &&
            now - asked === 120_000 &&
            spent < 2
          ) {
            spent += 1;
            run.gh.state.budgetNext.push("pullRequest");
          }
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tryTick();
          yield* run.tick();
          expect(spent).toBe(2);
          expect(calls(run, "rerunFailedJobs")).toBe(1);
          expect(yield* run.messages(one, "rerun-failed")).toEqual([NEVER_STARTED]);
          expect(rebased()).toBe(1);
          expect(run.rebase.fixes).toEqual([["ci"]]);
        }),
        run.layer,
      );
    },
  );
});
