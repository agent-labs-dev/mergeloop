// A job that comes to a step this port has yet to bring ejects its PR once, with a comment that
// says what MergeLoop cannot yet do, and nothing of the job runs again: never retried as a failure
// of GitHub's would be.
import { describe, expect, it } from "@effect/vitest";
import { Loop, NotPorted } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

/** Ticks a minute apart, long enough for a job run again to show. */
const ticks = (run: Run, n: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
    }
  });

/**
 * The steps not yet ported here, each with how a PR comes to it and what its comment says. A
 * recheck follows only a fix its agent gave up on, so none comes before fixes do.
 */
const STEPS: ReadonlyArray<[string, (s: State) => void, string]> = [
  ["Fixes", (s) => s.checks.set("ci", "Failed"), "fix a PR's failed checks with its agent"],
  [
    "Reruns",
    (s) => {
      s.checks.set("ci", "Failed");
      s.actions = true;
    },
    "run a PR's failed jobs again",
  ],
];

describe("a step not yet ported", () => {
  for (const [step, setup, cannot] of STEPS) {
    it.effect(`ejectsOnceAt${step}`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          setup(s);
        }),
      );
      return against(
        run,
        Effect.gen(function* () {
          yield* ticks(run, 5);
          const said = `Ejected: MergeLoop cannot yet ${cannot}.`;
          const kinds = yield* run.kinds(1);
          expect(kinds.filter((k) => k === "ejected" || k === "enqueued")).toEqual([
            "enqueued",
            "ejected",
          ]);
          expect(kinds.at(-1)).toBe("ejected");
          expect(yield* run.messages(1, "ejected")).toEqual([said]);
          expect(run.commentsOn(1).at(-1)?.startsWith(said)).toBe(true);
          expect(run.labels(1)).toEqual([FAILED]);
          expect(run.rebase.rebases).toBeLessThanOrEqual(1);
          expect(run.merged()).toEqual([]);
        }),
      );
    });
  }
});

// A deployment with no sandbox: a job's start is refused as not ported, once, and the unit leaves
// saying so. A start the sandbox refuses for now (down, at capacity, a timeout) is transient: the
// job runs again, as on any failure outside the PR, until `JOB_ERRORS_FOR` ejects it.
describe("a sandbox that refuses a job", () => {
  // Behind a trunk whose rules want branches up to date: only a rebase gets it merged.
  const behind = (s: State) => {
    s.addPr(1);
    s.required = ["ci"];
    s.strict = true;
    s.behind.push("pr-1-v0");
  };
  const starts = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

  it.effect("asNotHereEjectsOnceSayingSo", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.refuse = "notPorted";
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 5);
        const said =
          "Ejected: MergeLoop cannot yet run a job here: this deployment has no sandbox for one.";
        expect(yield* run.messages(1, "ejected")).toEqual([said]);
        expect(run.commentsOn(1).at(-1)?.startsWith(said)).toBe(true);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(starts(run)).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  it.effect("asNotHereStillMergesAPrThatNeedsNoJob", () => {
    // Behind a trunk that does not want branches up to date: it merges as it is, with no job.
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.behind.push("pr-1-v0");
      }),
    );
    run.rebase.refuse = "notPorted";
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 3);
        expect(run.merged()).toEqual([1]);
        expect(starts(run)).toBe(0);
      }),
    );
  });

  it.effect("forNowRunsTheJobAgainUntilItsBoundThenEjects", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.refuse = "transient";
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 5);
        expect(starts(run)).toBeGreaterThan(1);
        expect(yield* run.kinds(1)).not.toContain("ejected");
        yield* ticks(run, Duration.toMinutes(Loop.JOB_ERRORS_FOR) + 5);
        const [said] = yield* run.messages(1, "ejected");
        expect(said).toContain("the sandbox is at capacity");
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });
});

// A gate the Rust checks before it acts, which this deployment cannot check where the repo's
// settings or the deployment's ask for it: each unit leaves once, saying so, and nothing merges.
// Never a pass.
describe("a gate this deployment cannot check", () => {
  const refuses = (feature: string) =>
    Effect.fail(new NotPorted({ feature, where: "this deployment" }));
  const ready = (s: State) => {
    s.addPr(1);
    s.required = ["ci"];
  };

  it.effect("theReviewEjectsEachUnitOnceAndMergesNothing", () => {
    const run = Run.new(new Fake(ready));
    run.review = { hold: () => refuses("review") };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 5);
        const said = "Ejected: MergeLoop cannot yet review a PR with its agent here.";
        expect(yield* run.messages(1, "ejected")).toEqual([said]);
        expect(run.commentsOn(1).filter((c) => c.startsWith(said))).toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([]);
        expect(run.gh.log.filter(([name]) => name === "sandbox.start")).toEqual([]);
      }),
    );
  });

  it.effect("theReviewEjectsEveryLayerOfAStack", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    run.review = { hold: () => refuses("review") };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 5);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.labels(2)).toEqual([FAILED]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  it.effect("theReviewIsAskedWithTheReposSettings", () => {
    const run = Run.new(new Fake(ready));
    const asked: Array<string> = [];
    run.review = {
      hold: (settings) => {
        asked.push(settings.label);
        return Effect.succeedNone;
      },
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 3);
        expect(run.merged()).toEqual([1]);
        expect(asked.length).toBeGreaterThan(0);
        expect(new Set(asked)).toEqual(new Set([TRIGGER]));
      }),
    );
  });

  // The review is asked by the sync, then in the job before the merge, then again before the ask:
  // whichever one refuses, alone, the PR leaves and never merges.
  for (const at of [1, 2, 3, 4]) {
    it.effect(`aReviewThatRefusesOnlyAtAsk${at}EjectsAndNeverMerges`, () => {
      const run = Run.new(new Fake(ready));
      let asks = 0;
      run.review = { hold: () => (++asks === at ? refuses("review") : Effect.succeedNone) };
      return against(
        run,
        Effect.gen(function* () {
          yield* ticks(run, 5);
          expect(asks).toBeGreaterThanOrEqual(at);
          expect(run.gh.state.mergeAsks).toBe(0);
          expect(run.merged()).toEqual([]);
          expect(run.labels(1)).toEqual([FAILED]);
        }),
      );
    });
  }

  // A unit waiting behind a job, refused once it is queued: by the sync while the job waits, or
  // the tick's. It leaves once, each layer told once, with no other word of leaving.
  // From any ask on, and with GitHub refusing the ejection's first label or not.
  for (const [what, layers] of [
    ["APr", [2]],
    ["AStack", [2, 3]],
  ] as const) {
    for (const [from, labelRefused] of [0, 1, 2, 3].flatMap(
      (f) =>
        [
          [f, false],
          [f, true],
        ] as const,
    ))
      it.effect(
        `${what}WaitingBehindAJobRefusedFromAsk${from}OnceQueued${labelRefused ? "ItsLabelRefusedOnce" : ""}IsToldOnceOnEachLayer`,
        () => {
          const run = Run.new(
            new Fake((s) => {
              ready(s);
              s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
              if (layers.length > 1) s.addStack(20, [...layers], [...layers]);
              else s.addPr(2);
            }),
          );
          let refusing = false;
          let asks = 0;
          run.review = {
            hold: (_, __, heads) =>
              heads.some(([n]) => n !== 1) && refusing && asks++ >= from
                ? refuses("review")
                : Effect.succeedNone,
          };
          return against(
            run,
            Effect.gen(function* () {
              yield* ticks(run, 1);
              expect(yield* run.kinds(layers[0])).toContain("enqueued");
              refusing = true;
              if (labelRefused) run.gh.state.failNext.push("addLabel");
              yield* ticks(run, 6);
              for (const n of layers) {
                // Queued once, left once: by the ejection.
                const kinds = yield* run.kinds(n);
                expect(kinds.filter((k) => k === "enqueued" || k === "ejected")).toEqual([
                  "enqueued",
                  "ejected",
                ]);
                expect(kinds.at(-1)).toBe("ejected");
                const said = run.commentsOn(n);
                const at = said.findIndex((c) => c.startsWith("Ejected"));
                expect(said.slice(at)).toHaveLength(1);
                expect(said[at]).toMatch(
                  /^Ejected: MergeLoop cannot yet review a PR with its agent here\./,
                );
                expect(run.labels(n)).toEqual([FAILED]);
              }
              expect(run.merged()).toEqual([1]);
            }),
          );
        },
      );
  }

  it.effect("theBillingEjectsEachUnitOnceAndMergesNothing", () => {
    const run = Run.new(new Fake(ready));
    const counted: Array<ReadonlyArray<string>> = [];
    run.billing = {
      gate: () => refuses("billing"),
      queued: (_, authors) =>
        Effect.sync(() => {
          counted.push(authors);
        }),
      jobStarted: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 5);
        const said = "Ejected: MergeLoop cannot yet check this workspace's plan here.";
        expect(yield* run.messages(1, "ejected")).toEqual([said]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([]);
        expect(counted).toEqual([]);
      }),
    );
  });
});
