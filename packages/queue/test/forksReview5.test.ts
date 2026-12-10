// The forks closure check of 9ce5053f: a fork's spend is the bound, and a refund returns only what
// its run spent, once. Each test here failed on 9ce5053f.
import { describe, expect, it } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const until = (run: Run, at: number) =>
  run.alarms(
    Effect.map(now, (t) => t >= at),
    10_000,
  );

function fork(s: State) {
  s.required = ["ci"];
  s.addForkPr(1);
  s.behind.push("pr-1-v0");
  s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
}

const stored = Effect.gen(function* () {
  return Option.map(yield* (yield* QueueStore).forkSpent(1), (k) => k.spent);
});

/** A fork whose rebases publish, with checks `checks(n)` on the `n`th. */
function rebasingFork(checks: (n: number) => "Pending" | "Passed"): {
  run: Run;
  rebases: () => number;
} {
  const run = Run.new(new Fake(fork)).withForksLabeled();
  let rebases = 0;
  run.rebase.custom = (_job, gh) => {
    rebases += 1;
    const head = `pr-1-r${rebases}`;
    run.rebase.publishedFrom.set(head, "pr-1-v0");
    gh.state.push(1, head);
    gh.state.checksOn.set(head, new Map([["ci", checks(rebases)]]));
    return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
  };
  return { run, rebases: () => rebases };
}

/** Its author turns edits off as each of its first `n` jobs reads it: each job ends, and spent 1. */
function heldBy(run: Run, n: number): () => number {
  let holds = 0;
  const prior = run.onCall;
  run.onCall = (at, name, args) =>
    Effect.gen(function* () {
      if (name === "snapshot") {
        run.gh.state.pr(1).maintainerCanModify = true;
        run.gh.state.pr(1).isDraft = false;
      } else if (holds < n && name === "pullRequest" && args[1] === 1) {
        if (run.gh.state.pr(1).maintainerCanModify) holds += 1;
        run.gh.state.pr(1).maintainerCanModify = false;
      }
      if (prior !== undefined) yield* prior(at, name, args);
    });
  return () => holds;
}

describe("a fork's spend never passes its bound", () => {
  // Fifteen jobs spent, the sixteenth starts: the rebase it would make is past the bound, so it
  // ends as the start past the bound does.
  it.effect("aJobAtTheBoundIsEjectedRatherThanRebased", () => {
    const { run, rebases } = rebasingFork(() => "Passed");
    const holds = heldBy(run, Loop.FORK_SPEND - 1);
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(holds()).toBe(Loop.FORK_SPEND - 1);
        expect(rebases()).toBe(0);
        expect(yield* stored).toEqual(Option.some(Loop.FORK_SPEND));
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Fourteen jobs spent, the fifteenth starts and rebases: 16. The trunk moves; the second rebase
  // would be past the bound, so the job ends there.
  it.effect("aTrunkMoveAtTheBoundEjectsRatherThanRebasingAgain", () => {
    const { run, rebases } = rebasingFork((n) => (n === 1 ? "Pending" : "Passed"));
    heldBy(run, Loop.FORK_SPEND - 2);
    let moved = false;
    run.onCall = (
      (held) => (at, name, args) =>
        Effect.gen(function* () {
          if (held !== undefined) yield* held(at, name, args);
          if (!moved && name === "checks" && rebases() === 1) {
            moved = true;
            run.gh.state.trunk = "trunk-moved";
          }
        })
    )(run.onCall);
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(moved).toBe(true);
        expect(rebases()).toBe(1);
        expect(yield* stored).toEqual(Option.some(Loop.FORK_SPEND));
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("a refund returns only what its run spent, once", () => {
  // At the bound its start ejects it and spends nothing; GitHub failing that ejection once gives
  // nothing back, and the ejection is tried again: no further job.
  it.effect("anEjectionAtTheBoundThatGitHubFailsIsTriedAgainAndRefundsNothing", () => {
    const run = Run.new(new Fake(fork)).withForksLabeled();
    let rebases = 0;
    run.rebase.custom = () => {
      rebases += 1;
      return { result: { kind: "error", reason: "push refused", agentUnavailable: null } };
    };
    let failed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (rebases === Loop.FORK_SPEND / 2 && !failed && name === "pullRequest") {
          failed = true;
          run.gh.state.failNext = ["pullHead"];
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, 20 * MIN);
        expect(failed).toBe(true);
        expect(rebases).toBe(Loop.FORK_SPEND / 2);
        expect(yield* stored).toEqual(Option.some(Loop.FORK_SPEND));
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // Three refused pushes spent 6. An outage past the trunk's bound gives back what the job in it
  // spent, and ejects; GitHub failing that ejection once gives nothing back a second time.
  it.effect("anEjectionAfterAnOutageThatGitHubFailsRefundsNothingAgain", () => {
    const run = Run.new(new Fake(fork)).withForksLabeled();
    let rebases = 0;
    run.rebase.custom = (_job, gh) => {
      rebases += 1;
      if (rebases <= 3) {
        return { result: { kind: "error", reason: "push refused", agentUnavailable: null } };
      }
      const head = `pr-1-r${rebases}`;
      run.rebase.publishedFrom.set(head, "pr-1-v0");
      gh.state.push(1, head);
      gh.state.checksOn.set(head, new Map([["ci", "Passed"]]));
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.alarms(
          Effect.map(stored, (k) => Option.contains(k, 6)),
          200,
        );
        let failed = false;
        const q = yield* QueueStore;
        run.gh.state.failingAlways = ["workflowsRunning"];
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            const r = Option.getOrUndefined(yield* q.run("main")) as
              | { kind?: string; waiting?: { kind?: string } }
              | undefined;
            if (!failed && r?.waiting?.kind === "eject" && name === "pullRequest") {
              failed = true;
              run.gh.state.failNext = ["pullHead"];
            }
          }).pipe(Effect.orDie);
        yield* until(run, (yield* now) + 40 * MIN);
        expect(failed).toBe(true);
        expect(yield* stored).toEqual(Option.some(6));
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });
});
