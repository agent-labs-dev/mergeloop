// The sandbox seam's two ends of a job besides its result. A job its run ends without is asked to
// stop, once the ending has committed (`cancel`): a job that reports first is not asked, and a
// cancel asked in vain changes nothing. A job the sandbox answers at its start goes on as one
// that reported: its result read by the next step.
import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;

/** Behind a trunk that wants it up to date: its merge takes a rebase job. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

const started = (run: Run) =>
  run.gh.log.filter(([name]) => name === "sandbox.start").map((e) => String(e[2]));

const until = (run: Run, minutes: number) =>
  Effect.gen(function* () {
    yield* Effect.flatMap(Queue, (q) => q.wake);
    yield* run.alarms(
      Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
      5_000,
    );
  });

describe("a job its run ends without", () => {
  it.effect(
    "whose label comes off as it runs runs to its end, as the Rust's: the run ends after it",
    () => {
      const run = Run.new(new Fake(behind));
      run.rebase.delay = Duration.minutes(30);
      run.at(5 * MIN, (s) => {
        s.pr(1).labels = [];
        return run.unlabeled(1);
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* until(run, 40);
          expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "cancelled"]);
          expect(run.rebase.cancelled).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  for (const [how, state, left] of [
    ["closed", "CLOSED", "dequeued"],
    ["merged outside the queue", "MERGED", "merged-outside"],
  ] as const) {
    it.effect(
      `whose PR is ${how} as it runs runs to its end, as the Rust's: the run ends after it`,
      () => {
        const run = Run.new(new Fake(behind));
        run.rebase.delay = Duration.minutes(30);
        run.at(5 * MIN, (s) => {
          s.pr(1).state = state;
          return run.webhook();
        });
        return Effect.provide(
          Effect.gen(function* () {
            yield* until(run, 40);
            expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", left]);
            expect(run.rebase.cancelled).toEqual([]);
          }),
          run.layer,
        );
      },
    );
  }

  it.effect("is asked to stop when the PR is ejected at the job's deadline", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.hours(3);
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 200);
        const asked = started(run);
        expect(asked.length).toBeGreaterThan(0);
        expect(run.rebase.cancelled.every((id) => asked.includes(id))).toBe(true);
        expect(run.rebase.cancelled.length).toBeGreaterThan(0);
      }),
      run.layer,
    );
  });

  it.effect("is not asked to stop when it reports first", () => {
    const run = Run.new(new Fake(behind));
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.cancelled).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a job's deadline", () => {
  it.effect("is never before the sandbox's own allowance for it", () => {
    const run = Run.new(new Fake(behind));
    // A sandbox whose jobs may take an hour and a half: one of 45 minutes is waited for.
    run.rebase.waitsMs = 90 * MIN;
    run.rebase.delay = Duration.minutes(45);
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 60);
        expect(run.rebase.cancelled).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });
});

describe("a job whose run ends before it starts", () => {
  it.effect(
    "is asked to stop all the same: a start sent before a crash may have reached the sandbox",
    () => {
      const run = Run.new(new Fake(behind));
      let left = false;
      // The label comes off as the step that would start the job reads the PR.
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (left || name !== "behind") return;
          left = true;
          run.gh.state.pr(1).labels = [];
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* until(run, 20);
          expect(started(run)).toEqual([]);
          expect(run.rebase.cancelled).toHaveLength(1);
          expect(yield* run.kinds(1)).toContain("cancelled");
        }),
        run.layer,
      );
    },
  );
});

describe("a job answered at its start", () => {
  it.effect("goes on as one that reported, and is never asked to stop", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.atOnce = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 20);
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).toContain("published");
        expect(run.rebase.completions).toEqual([]);
        expect(run.rebase.cancelled).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("that failed ejects the PR as one that reported its failure", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.atOnce = true;
    run.rebase.fail = "it would not apply";
    return Effect.provide(
      Effect.gen(function* () {
        yield* until(run, 20);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("ejected");
        expect(run.rebase.cancelled).toEqual([]);
      }),
      run.layer,
    );
  });
});
