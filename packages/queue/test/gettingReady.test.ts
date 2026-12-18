// Getting a PR ready off the lane, past what the Rust's own tests hold: how long it waits on a PR's
// checks, and on which; what it left to the lane is left at one head only; an agent the provider
// would not run waits before it tries again; and a failed job that may run again is not yet its.
import { describe, expect, it } from "@effect/vitest";
import { Job, type PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

/** PR 1, `ci` required, its checks as `ci` is. */
const one = (ci: "Pending" | "Failed") => (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", ci);
};

describe("getting a PR ready off the lane", () => {
  it.effect(
    "waits on a PR's checks off the lane only as long as a job would: then the lane takes it",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Pending");
        }),
      );
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
          expect(run.rebase.rebases).toBe(0);
          yield* TestClock.adjust(Duration.sum(Job.CHECKS_TIMEOUT, Duration.minutes(1)));
          yield* run.tick();
          expect(run.rebase.rebases, "the lane took it").toBe(1);
        }),
        run.layer,
      );
    },
  );

  it.effect("what it left to the lane at one head it takes up again at another", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.prepLeave(1, "an-earlier-head");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        expect(yield* run.prepAsked()).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("waits on a pending check right up to the checks' timeout, and not at it", () => {
    const run = Run.new(new Fake(one("Pending")));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(Duration.subtract(Job.CHECKS_TIMEOUT, Duration.millis(1)));
        yield* run.tick();
        expect(run.rebase.rebases, "still off the lane").toBe(0);
        yield* TestClock.adjust(Duration.millis(1));
        yield* run.tick();
        expect(run.rebase.rebases, "the lane took it").toBe(1);
      }),
      run.layer,
    );
  });

  // A required check with no run yet waits only while a workflow on the head is still to report.
  for (const running of [true, false])
    it.effect(`waits on a check that never reported only while a workflow runs: ${running}`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks = new Map([["other", "Passed"]]);
          if (running) s.otherWorkflows.push(s.head(1 as PrNumber));
        }),
      );
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          if (running)
            expect(yield* run.lane(), `${yield* run.kinds(1)}`).toEqual([
              [1, 'Held(PrepChecks { waiting: ["ci"] })'],
            ]);
          else expect(run.rebase.rebases, "the lane's to eject").toBe(1);
        }),
        run.layer,
      );
    });

  it.effect("names each check a stack's layers wait on once, in order", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10 as PrNumber, [1, 2] as Array<PrNumber>, [2] as Array<PrNumber>);
        s.required = ["b", "a"];
        s.checks.set("b", "Pending");
        s.checks.set("a", "Pending");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, 'Held(PrepChecks { waiting: ["a", "b"] })']]);
      }),
      run.layer,
    );
  });

  it.effect("waits for an agent the provider would not run, at that head, then asks again", () => {
    const run = Run.new(new Fake(one("Failed")));
    return Effect.provide(
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* seed(
          Effect.flatMap(QueueStore, (q) =>
            q.setPrepMark({
              pr: 1,
              kind: "unavailable",
              head: run.gh.state.head(1 as PrNumber),
              at,
              why: Option.some("no model key"),
            }),
          ),
        );
        yield* run.tick();
        expect(yield* run.lane()).toEqual([
          [1, 'Held(AgentUnavailable { reason: "no model key" })'],
        ]);
        expect(yield* run.prepAsked()).toEqual([]);
        yield* TestClock.adjust(GettingReady.AGENT_RETRY);
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, { kind: "fix", layer: 0, failed: ["ci"] }]]);
        // Its wait over, the mark is gone.
        const marks = yield* Effect.flatMap(QueueStore, (q) => q.prepMarks);
        expect(marks.filter((m) => m.kind === "unavailable")).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("waits for an agent the provider would not run at no other head", () => {
    const run = Run.new(new Fake(one("Failed")));
    return Effect.provide(
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        yield* seed(
          Effect.flatMap(QueueStore, (q) =>
            q.setPrepMark({
              pr: 1,
              kind: "unavailable",
              head: run.gh.state.head(1 as PrNumber),
              at,
              why: Option.some("no model key"),
            }),
          ),
        );
        // A new head, failing too, while the mark is live: the agent tries it.
        run.gh.state.push(1 as PrNumber, "pr-1-v1");
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, { kind: "fix", layer: 0, failed: ["ci"] }]]);
      }),
      run.layer,
    );
  });

  it.effect("starts the checks' clock again on a new head", () => {
    const run = Run.new(new Fake(one("Pending")));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(Duration.subtract(Job.CHECKS_TIMEOUT, Duration.minutes(1)));
        run.gh.state.push(1 as PrNumber, "pr-1-v1");
        yield* run.tick();
        // Past the first head's timeout: the new head's checks are waited on from their own start.
        yield* TestClock.adjust(Duration.minutes(2));
        yield* run.tick();
        expect(run.rebase.rebases, "still off the lane").toBe(0);
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
      }),
      run.layer,
    );
  });

  // Running a failed job again is not yet ported off the lane: the PR leaves, saying so.
  it.effect("refuses a failed job that may run again, as not yet ported", () => {
    const run = Run.new(
      new Fake((s) => {
        one("Failed")(s);
        s.actions = true;
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* run.messages(1, "ejected")).toEqual([
          "Ejected: MergeLoop cannot yet run a PR's failed jobs again.",
        ]);
        expect(yield* run.prepAsked()).toEqual([]);
      }),
      run.layer,
    );
  });
});
