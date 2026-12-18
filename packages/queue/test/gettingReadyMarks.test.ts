// What getting ready knows of a PR, and where it keeps it: the head a conflict in the lane was
// found on, kept with the step that found it; one job for a PR in the whole repo, whatever trunk it
// targets; a fork with a failed job that may run again left to the lane; and the agent's give-up on
// a head, which earns no second fix off the lane.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const REBASE = { kind: "rebase" } as const;

/** PR `n`'s rows under getting ready's key, whatever trunk they were asked on. */
const rowsOf = (n: number) =>
  Effect.map(
    Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
    (rows) => rows.filter((r) => r.pr === n),
  );

const marks = Effect.flatMap(QueueStore, (q) => q.prepMarks);

describe("a conflict the lane finds", () => {
  // The author pushed while the lane waited for checks: the rebase that conflicts is of the new
  // head, and getting ready takes it up at that head.
  it.effect("is kept against the head its rebase judged, not the head the lane took", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      }),
    );
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (!pushed && name === "checks" && run.rebase.rebases === 1) {
          pushed = true;
          run.gh.state.push(1 as PrNumber, "pr-1-pushed");
          run.rebase.conflictsOn = [1];
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(pushed).toBe(true);
        expect((yield* run.lane())[0]).toEqual([1, "Held(PrepRebasing)"]);
        const [conflict] = (yield* marks).filter((m) => m.kind === "conflict");
        expect(conflict?.head).toBe("pr-1-pushed");
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, REBASE]]);
      }),
      run.layer,
    );
  });

  // The step that takes the conflict up fails on another PR: nothing of it is kept, the conflict
  // either, and the next tick asks for the rebase.
  it.effect("is forgotten only once the step that asks for its rebase has committed", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
        s.required = ["ci"];
      }),
    );
    run.rebase.conflictsOn = [1];
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.lane())[0]).toEqual([1, "Held(PrepRebasing)"]);
        // The sync reads PR 1, then fails reading PR 2's checks.
        let failed = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failed && name === "checks" && args[1] === run.gh.state.head(2 as PrNumber)) {
              failed = true;
              run.gh.state.failNext.push("checks");
            }
          });
        run.rebase.conflictsOn = [];
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        expect(failed).toBe(true);
        expect(yield* run.prepAsked()).toEqual([]);
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, REBASE]]);
      }),
      run.layer,
    );
  });
});

describe("a PR's job off the lane", () => {
  const RELEASE = "version: 1\nbranches: [release]\n";

  // The Rust's claim is by PR, whatever its trunk: a PR retargeted while its job is asked or runs is
  // held where it goes, and gets no second job there.
  it.effect("is one in the repo, whatever trunk the PR targets", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(RELEASE);
        s.addBranch("release");
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, { kind: "fix", layer: 0, failed: ["ci"] }]]);
        yield* run.prepTake();
        // Later: an ask made now would be a row of its own.
        yield* TestClock.adjust(Duration.minutes(1));
        run.gh.state.retarget(1 as PrNumber, "release");
        yield* run.tick();
        expect(yield* rowsOf(1), "no second job").toHaveLength(1);
        expect(yield* run.prepAsked("release")).toEqual([]);
        expect(yield* run.laneInto("release")).toEqual(Option.some([1]));
        expect(run.rebase.rebases, "nor the lane's job").toBe(0);
      }),
      run.layer,
    );
  });
});

describe("a fork PR", () => {
  // No agent works on a fork, so getting ready never takes it: its failed job that may run again is
  // the lane's, not a hold for getting ready's checks it would let go at once.
  it.effect("whose failed job may run again is the lane's, never held to get ready", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addForkPr(1 as PrNumber);
        s.checks.set("ci", "Failed");
        s.actions = true;
      }),
    ).withForksLabeled();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const kinds = yield* run.kinds(1);
        expect(kinds).not.toContain("held");
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.rebase.rebases).toBeLessThanOrEqual(1);
      }),
      run.layer,
    );
  });
});

describe("the agent's give-up on a head", () => {
  /** PR 1, whose `ci` fails, with the lane's give-up on its head kept on its entry. */
  const gaveUpOn = (s: State) => {
    s.addPr(1);
    s.required = ["ci"];
    s.checks.set("ci", "Failed");
  };

  // The lane gave up on these very heads, and its entry left the lane: getting ready asks no fix
  // of them, and the lane re-checks them.
  it.effect("in the lane earns no fix off the lane on that head", () => {
    const run = Run.new(new Fake(gaveUpOn));
    // Its head sits on the trunk: the lane's rebase leaves it as it is.
    run.rebase.rebasesOnce = true;
    run.rebase.rebasedAlready();
    return Effect.provide(
      Effect.gen(function* () {
        const head = run.gh.state.head(1 as PrNumber);
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1 as PrNumber,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [1 as PrNumber],
            pin: Option.none(),
            labeled: [1 as PrNumber],
          },
        ]);
        const lane = Lane.setGaveUp(synced, 1 as PrNumber, [head], 0, ["ci"]);
        const store = yield* RepoStore;
        yield* seed(store.transaction(store.saveLane("main", lane)));
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
        expect(yield* run.kinds(1)).toContain("rechecking");
      }),
      run.layer,
    );
  });
});

describe("getting ready's rows", () => {
  /** How many times one tick reads getting ready's rows, with `prs` PRs queued. */
  const reads = (prs: number) => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.checks.set("ci", "Pending");
        for (let n = 1; n <= prs; n++) s.addPr(n as PrNumber);
      }),
    );
    let read = 0;
    run.queueStore = (q) => ({
      jobsUnder: (key) => {
        if (key === GettingReady.PREP_KEY) read += 1;
        return q.jobsUnder(key);
      },
    });
    return Effect.provide(
      Effect.map(run.tick(), () => read),
      run.layer,
    );
  };

  it.effect("are read once for a lane's sync, however many PRs it holds", () =>
    Effect.gen(function* () {
      const one = yield* reads(1);
      expect(one).toBeGreaterThan(0);
      expect(yield* reads(4)).toBe(one);
    }),
  );
});
