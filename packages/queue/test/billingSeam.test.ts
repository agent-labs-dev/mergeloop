// What the billing seam is told, and what happens when the plan cannot be read. A plan that cannot
// be read is transient on every path: the step fails and runs again later with nothing lost,
// restarted, repeated or counted twice; a running job keeps running; a merge waits; a billing hold
// stays as it was. Each job's start and end are told by an id no other job in the deployment has.
import { describe, expect, it } from "@effect/vitest";
import { BillingUnavailable, Queue, type QueuedKey } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

const ticks = (run: Run, n: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
    }
  });

type Call = "gate" | "queued" | "jobStarted" | "jobEnded";

/** A billing gate that tells what it is asked, and whose `down` calls cannot read the plan. */
const billing = (run: Run) => {
  const down = new Set<Call>();
  const told: Array<string> = [];
  const keys: Array<QueuedKey> = [];
  const privacy: Array<boolean> = [];
  let held = false;
  const answer = (call: Call, what: string) =>
    Effect.suspend(() => {
      if (down.has(call)) return Effect.fail(new BillingUnavailable({ reason: `down at ${call}` }));
      told.push(`${call} ${what}`);
      return Effect.void;
    });
  run.billing = {
    gate: (isPrivate) =>
      Effect.flatMap(answer("gate", ""), () => {
        privacy.push(isPrivate);
        return held
          ? Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe." })
          : Effect.succeedNone;
      }),
    queued: (_, __, key) =>
      Effect.tap(answer("queued", key.pr.toString()), () => Effect.sync(() => void keys.push(key))),
    jobStarted: (_, id) => answer("jobStarted", id),
    jobEnded: (_, id) => answer("jobEnded", id),
  };
  return {
    down,
    keys,
    privacy,
    hold: (on: boolean) => {
      held = on;
    },
    told: (call: Call) =>
      told.filter((t) => t.startsWith(`${call} `)).map((t) => t.slice(call.length + 1)),
  };
};

const starts = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

/** Behind a trunk that wants it up to date: its merge takes a rebase job. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

describe("a plan that cannot be read", () => {
  const MIN = 60_000;
  /** The queue as deployed, its alarms run until `minutes` of the test clock. */
  const until = (run: Run, minutes: number) =>
    run.alarms(
      Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
      5_000,
    );
  const wake = Effect.flatMap(Queue, (q) => q.wake);

  for (const at of ["jobStarted", "jobEnded"] as const) {
    it.effect(`at${at}NeitherRestartsNorRepeatsTheJobAndToldItOnceItCan`, () => {
      const run = Run.new(new Fake(behind));
      const b = billing(run);
      b.down.add(at);
      // Fifty minutes down: past a job's deadline and `JOB_ERRORS_FOR`, which a failure reaches.
      let during: ReadonlyArray<string> = [];
      run.at(50 * MIN, () => {
        during = [...run.labels(1)];
        b.down.delete(at);
      });
      return against(
        run,
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 70);
          expect(during).toEqual([TRIGGER]);
          expect(run.merged()).toEqual([1]);
          // One job: started once on the sandbox, its start and end told for it.
          expect(starts(run)).toBe(1);
          const started = [...new Set(b.told("jobStarted"))];
          expect(started).toHaveLength(1);
          expect([...new Set(b.told("jobEnded"))]).toEqual(started);
          expect(yield* run.kinds(1)).not.toContain("ejected");
        }),
      );
    });
  }

  it.effect("atTheMergesScreeningMakesTheMergeWait", () => {
    // The job rebases, then the plan cannot be read: at the tick, and at the merge's screening.
    const run = Run.new(new Fake(behind));
    const b = billing(run);
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "sandbox.start") b.down.add("gate");
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 45);
        // The job waits at its merge: its run stands, never failed, so never run again.
        expect(b.down.has("gate")).toBe(true);
        expect(Option.isSome(yield* (yield* QueueStore).run("main"))).toBe(true);
        expect(yield* (yield* QueueStore).failingSince("main", 1)).toEqual(Option.none());
        expect(run.gh.state.mergeAsks).toBe(0);
        run.onCall = undefined;
        b.down.delete("gate");
        yield* until(run, 60);
        expect(run.merged()).toEqual([1]);
        expect(starts(run)).toBe(1);
        expect(yield* run.kinds(1)).not.toContain("ejected");
      }),
    );
  });

  // The reviewer's: a waiting PR on a billing hold beside a running job is not released while
  // the plan cannot be read, by any sync: the job's while it waits on checks, or the tick's.
  it.effect("leavesABillingHoldAsItWasOnEveryPathOfTheSync", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      }),
    );
    const b = billing(run);
    const MIN = 60_000;
    // #1 runs, waiting on its checks; #2 joins, held for the plan; then the plan cannot be read.
    run.at(2 * MIN, (s) => {
      s.addPr(2);
      b.hold(true);
    });
    run.at(6 * MIN, () => {
      b.hold(false);
      b.down.add("gate");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* Effect.flatMap(Queue, (q) => q.wake);
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= 20 * MIN),
          2_000,
        );
        expect(yield* run.kinds(2)).toContain("held");
        expect(run.commentsOn(2).filter((c) => c.startsWith("No longer on hold"))).toEqual([]);
        const still = (yield* (yield* RepoStore).loadLane("main")).entries.find(
          (e) => e.number === 2,
        );
        expect(still?.state.kind).toBe("held");
      }),
    );
  });
});

describe("a job's id", () => {
  it.effect("namesItsRepoSoNoOtherRepoInTheDeploymentHasIt", () =>
    Effect.gen(function* () {
      const ids: Array<string> = [];
      for (const node of ["R_one", "R_two"]) {
        const run = Run.new(
          new Fake((s) => {
            behind(s);
            s.repoNodeId = node;
          }),
        );
        const b = billing(run);
        yield* against(run, ticks(run, 6));
        ids.push(...new Set(b.told("jobStarted")));
      }
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      expect(ids[0]?.startsWith("R_one/")).toBe(true);
    }),
  );
});

describe("an enqueue's key", () => {
  it.effect("isTheSameForAStepReplayedAndNewForEachEnqueue", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const b = billing(run);
    // Held for the plan, so it stays queued: an eviction replays the tick that queued it.
    b.hold(true);
    run.commitFault = 4;
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 3);
        const first = [...new Set(b.keys.map((k) => k.enqueue))];
        expect(first).toHaveLength(1);
        // Taken off and put back at the same head: queued again, counted again.
        const pr = run.gh.state.pr(1);
        pr.labels = [];
        yield* ticks(run, 2);
        pr.labels = [TRIGGER];
        yield* ticks(run, 2);
        const all = [...new Set(b.keys.map((k) => k.enqueue))];
        expect(all).toHaveLength(2);
        expect(new Set(b.keys.map((k) => k.head))).toEqual(new Set(["pr-1-v0"]));
      }),
    );
  });

  it.effect("namesAForksHeadFromItsPullRefNotTheLaggingListing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(1);
        // The listing lags the pull ref, which holds the head it was labelled at.
        const pr = s.pr(1);
        s.branches.set(pr.headRefName, pr.headRefOid);
        pr.headRefOid = "pr-1-old";
      }),
    );
    run.config = { ...run.config, webhooks: true };
    run.withForksLabeled();
    const b = billing(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 4);
        expect(b.keys.length).toBeGreaterThan(0);
        expect(b.keys.map((k) => k.head)).not.toContain("pr-1-old");
      }),
    );
  });
});

describe("what billing is asked whether it refuses, at a merge", () => {
  it.effect("isAskedWithTheReposPrivacy", () => {
    const run = Run.new(
      new Fake((s) => {
        behind(s);
        s.private = true;
      }),
    );
    const b = billing(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 8);
        expect(run.merged()).toEqual([1]);
        expect(new Set(b.privacy)).toEqual(new Set([true]));
      }),
    );
  });

  it.effect("aJobPastItsDeadlineIsToldEnded", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.hours(2);
    const b = billing(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 50);
        const started = [...new Set(b.told("jobStarted"))];
        expect(started.length).toBeGreaterThanOrEqual(1);
        expect(new Set(b.told("jobEnded"))).toContain(started[0]);
      }),
    );
  });
});

void FAILED;
void Option;
