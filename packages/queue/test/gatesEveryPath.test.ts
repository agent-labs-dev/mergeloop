// A gate this deployment cannot check stops the unit on every path that acts on it, not only at
// the tick's sync: a job already running, the screening before each merge ask, and a merge a job
// left pending, resumed by the tick or by its own run. The refused unit leaves once, said why; it
// never merges, and never holds its trunk. A billing gate that cannot read the plan fails the
// trunk's tick for now: nothing held under a false reason, nothing merged, asked again at the poll.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { BillingUnavailable, NotPorted, Queue, ReviewUnavailable } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

const ticks = (run: Run, n: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
    }
  });

const refuses = (feature: string) =>
  Effect.fail(new NotPorted({ feature, where: "this deployment" }));
const BILLING = "Ejected: MergeLoop cannot yet check this workspace's plan here.";
const REVIEW =
  "Ejected: MergeLoop cannot yet review this PR with its agent: this deployment runs no agent review now. Queue it again once it does, or have a maintainer turn the review off for this repo.";

/** The gate `which` refusing from when `refusing()` says, passing before. */
const gate = (run: Run, which: "billing" | "review", refusing: () => boolean) => {
  if (which === "billing") {
    run.billing = {
      gate: () => (refusing() ? refuses("billing") : Effect.succeedNone),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
  } else {
    run.review = { hold: () => (refusing() ? refuses("review") : Effect.succeedNone) };
  }
};
const said = (which: "billing" | "review") => (which === "billing" ? BILLING : REVIEW);

/** Told once, its labels the failed one, never merged. */
const leftOnce = (run: Run, n: number, which: "billing" | "review") =>
  Effect.gen(function* () {
    expect(run.commentsOn(n).filter((c) => c.startsWith(said(which)))).toHaveLength(1);
    expect(run.commentsOn(n).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
    expect(run.labels(n)).toEqual([FAILED]);
    expect(run.merged()).not.toContain(n);
  });

/** A lane on `main` for #`number`, active, its merge's intent at `head`. */
const mergingAt = (number: number, head: string) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const [synced] = Lane.sync(Lane.emptyLane, [
      {
        number,
        priority: false,
        hold: Option.none(),
        summary: Lane.emptyPrSummary,
        layers: [],
        pin: Option.none(),
        labeled: [],
      },
    ]);
    const active = Lane.activate(synced, number);
    // Queued before, as a PR whose job left its merge's intent was.
    yield* seed(
      store.transaction(
        Effect.gen(function* () {
          yield* store.record(number, "enqueued", "added to the queue", 0);
          yield* store.saveLane("main", {
            ...active,
            merging: Option.some({ number, prs: [number], top: number, head }),
          });
        }),
      ),
    );
  });

describe("a gate that begins to refuse", () => {
  for (const which of ["billing", "review"] as const) {
    it.effect(`${which}StopsAJobAlreadyRunning`, () => {
      // Behind a trunk that wants it up to date: the gate begins to refuse once its rebase job
      // has started, the sync behind it.
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.strict = true;
          s.behind.push("pr-1-v0");
        }),
      );
      let refusing = false;
      gate(run, which, () => refusing);
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name === "sandbox.start") refusing = true;
        });
      return against(
        run,
        Effect.gen(function* () {
          yield* ticks(run, 10);
          expect(refusing).toBe(true);
          expect(run.gh.log.filter(([n]) => n === "sandbox.start")).toHaveLength(1);
          yield* leftOnce(run, 1, which);
          expect(run.gh.state.mergeAsks).toBe(0);
        }),
      );
    });

    it.effect(`${which}StopsAMergeTheTickResumes`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
        }),
      );
      gate(run, which, () => true);
      return against(
        run,
        Effect.gen(function* () {
          yield* mergingAt(1, "pr-1-v0");
          yield* ticks(run, 5);
          yield* leftOnce(run, 1, which);
          expect(run.gh.state.mergeAsks).toBe(0);
          // No intent is left to hold the trunk.
          const lane = yield* (yield* RepoStore).loadLane("main");
          expect(Option.isNone(lane.merging)).toBe(true);
        }),
      );
    });
  }

  it.effect("reviewRefusingAResumedMergeNeverStallsTheTrunkBehindIt", () => {
    // Only #1's review is refused: #2, behind it, merges.
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    run.review = {
      hold: (_, __, heads) =>
        heads.some(([n]) => n === 1) ? refuses("review") : Effect.succeedNone,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(1, "pr-1-v0");
        yield* ticks(run, 8);
        yield* leftOnce(run, 1, "review");
        expect(run.merged()).toEqual([2]);
      }),
    );
  });

  for (const which of ["billing", "review"] as const) {
    it.effect(`${which}StopsAMergeAskedAgainByItsOwnRun`, () => {
      // The merge is pending at GitHub; the gate refuses when it is asked again.
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.mergePending = 2;
        }),
      );
      run.config = { ...run.config, webhooks: true };
      let refusing = false;
      gate(run, which, () => refusing);
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name !== "mergeStatus" || refusing) return;
          refusing = true;
          run.gh.state.repoMergeMethods = Option.some(["squash"]);
        });
      return against(
        run,
        Effect.gen(function* () {
          yield* mergingAt(1, "pr-1-v0");
          // Refused at the ask again: out within two polls, not at the merge's pending bound.
          yield* ticks(run, 2);
          expect(refusing).toBe(true);
          expect(run.gh.state.mergeAsks).toBe(1);
          // Its intent dropped at the refusal: not polled on to its bound.
          expect(run.gh.log.filter(([n]) => n === "mergeStatus").length).toBeLessThanOrEqual(2);
          yield* leftOnce(run, 1, which);
        }),
      );
    });
  }
});

describe("a billing gate that cannot read the plan", () => {
  it.effect("failsTheTrunksTickForNowHoldingNothingAndMergingNothing", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let down = true;
    run.billing = {
      gate: () =>
        down ? Effect.fail(new BillingUnavailable({ reason: "D1 is down" })) : Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 4);
        expect(run.merged()).toEqual([]);
        expect(run.commentsOn(1)).toEqual([]);
        expect(run.labels(1)).toEqual(["mergeloop"]);
        // The plan reads again: it goes on, as if nothing happened.
        down = false;
        yield* ticks(run, 4);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});

describe("what billing is told", () => {
  it.effect("eachEnqueueByTheRepoAndThePr", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    const keys: Array<string> = [];
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: (_, __, key) =>
        Effect.sync(() => {
          keys.push(`${key.repo} #${key.pr}`);
        }),
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 6);
        expect([...new Set(keys)].sort()).toEqual(["o/r #1", "o/r #2"]);
      }),
    );
  });

  // As the Rust's `counted`: a job is counted by its id as the sandbox is asked to run it, and
  // taken back only if its agent was not run.
  it.effect("eachJobsStartByItsIdAndNoEndOfAJobThatRan", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.strict = true;
        s.behind.push("pr-1-v0");
      }),
    );
    const told: Array<string> = [];
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: (_, id) => Effect.sync(() => void told.push(`started ${id}`)),
      jobRefused: () => Effect.void,
      jobEnded: (_, id) => Effect.sync(() => void told.push(`ended ${id}`)),
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 8);
        expect(run.merged()).toEqual([1]);
        const started = told.filter((t) => t.startsWith("started"));
        expect(started).toHaveLength(1);
        expect(told.filter((t) => t.startsWith("ended"))).toEqual([]);
      }),
    );
  });
});

// Not ported: batches. A lane takes one PR at a time whatever `batch_size` says, as the Rust does
// at 1: nothing skips a check, and nothing waits on a batch branch.
describe("batches, until they are ported", () => {
  for (const n of [2, 5]) {
    it.effect(`${n}ReadyPrsOnATrunkThatWantsNoUpdateMergeOneAtATimeAtTheDefaultSize`, () => {
      const run = Run.new(
        new Fake((s: State) => {
          for (let i = 1; i <= n; i++) s.addPr(i);
          s.required = ["ci"];
        }),
      );
      run.settings = { ...run.settings, batch_size: 8 };
      return against(
        run,
        Effect.gen(function* () {
          yield* ticks(run, 6 * n);
          expect(run.merged()).toEqual(Array.from({ length: n }, (_, i) => i + 1));
          expect(run.gh.state.mergeAsks).toBe(n);
          expect([...run.gh.state.branches.keys()].filter((b) => b.includes("batch"))).toEqual([]);
        }),
      );
    });
  }
});

// The harness gives a test the build lane's developers, as it gives the billing gate.
describe("the harness", () => {
  it.effect("takesATestsBuilders", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const asked: Array<number> = [];
    run.builders = {
      summary: (n, summary) =>
        Effect.sync(() => {
          asked.push(n);
          return summary;
        }),
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 2);
        expect(asked).toContain(1);
      }),
    );
  });
});

describe("a refusal, further", () => {
  // A merge the tick resumes, its method refused and asked again, where the gate begins to refuse
  // at that second ask: the intent goes in the same tick, not a poll later.
  it.effect("atAResumedMergesMethodRetryDropsItsIntentAtOnce", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    // The repo allows only squash once the first ask is on its way: that ask is refused for its
    // method, and asked again.
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge") run.gh.state.repoMergeMethods = Option.some(["squash"]);
      });
    let asks = 0;
    run.review = { hold: () => (++asks >= 2 ? refuses("review") : Effect.succeedNone) };
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(1, "pr-1-v0");
        yield* run.tryTick();
        expect(asks).toBeGreaterThanOrEqual(2);
        const lane = yield* (yield* RepoStore).loadLane("main");
        expect(Option.isNone(lane.merging)).toBe(true);
        // The tick that refused the merge chooses nothing from its older read: the next, at
        // once, reads the PR again and ejects it.
        yield* run.tryTick();
        expect(run.merged()).toEqual([]);
        expect(run.commentsOn(1).filter((c) => c.startsWith(REVIEW))).toHaveLength(1);
      }),
    );
  });

  // A merge the tick resumes, its method refused and asked again, the PR made a draft before that
  // second ask: its screening refuses it, the tick leaves the unit as it is and ends there. Until
  // the next tick reads the repo again, nothing acts on the tick's older read: the gate is not
  // asked again, and no job starts.
  it.effect("aResumedMergesMethodRetryFindingADraftEndsItsTick", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let asks = 0;
    run.review = {
      hold: () =>
        Effect.sync(() => {
          asks += 1;
          return Option.none();
        }),
    };
    // From the draft to the next tick's read: the gate's asks, and the jobs started.
    let window: { asks: number; starts: number } | undefined;
    let closed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (window !== undefined && !closed) {
          if (name === "configFile") {
            closed = true;
            window = { ...window, asks: asks - window.asks };
          } else if (name === "sandbox.start") window = { ...window, starts: window.starts + 1 };
        }
        // The first ask is refused for its method, and the PR made a draft before the second.
        if (name === "merge" && window === undefined) {
          run.gh.state.repoMergeMethods = Option.some(["squash"]);
          run.gh.state.pr(1).isDraft = true;
          window = { asks, starts: 0 };
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(1, "pr-1-v0");
        yield* run.tryTick();
        yield* run.tryTick();
        expect(closed, "a tick read the repo after the draft").toBe(true);
        expect(window).toEqual({ asks: 0, starts: 0 });
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A review that cannot read its settings fails the step for now: never taken for a refusal.
  it.effect("aReviewThatCannotReadItsSettingsEjectsNothing", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let down = true;
    run.review = {
      hold: () =>
        down ? Effect.fail(new ReviewUnavailable({ reason: "D1 is down" })) : Effect.succeedNone,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 5);
        expect(run.labels(1)).toEqual(["mergeloop"]);
        expect(yield* run.kinds(1)).not.toContain("ejected");
        down = false;
        yield* ticks(run, 5);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});

// Driven as deployed: the job's own sync, read-only, runs at its checks' poll, before the tick's.
// A unit it finds refused is left for the tick to eject, once, with no other word of leaving.
describe("a waiting unit refused while a job waits on its checks", () => {
  const MIN = 60_000;
  for (const labelRefused of [false, true]) {
    it.effect(`isEjectedOnceByTheTick${labelRefused ? "AfterItsLabelWasRefusedOnce" : ""}`, () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
          s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
          s.addPr(2);
        }),
      );
      let refusing = false;
      run.review = {
        hold: (_, __, heads) =>
          refusing && heads.some(([n]) => n === 2) ? refuses("review") : Effect.succeedNone,
      };
      run.at(2 * MIN, (s) => {
        refusing = true;
        if (labelRefused) s.failNext.push("addLabel");
      });
      run.at(20 * MIN, (s) => {
        s.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
      });
      return against(
        run,
        Effect.gen(function* () {
          yield* Effect.flatMap(Queue, (q) => q.wake);
          yield* run.alarms(() => run.merged().includes(1), 3_000);
          const kinds = yield* run.kinds(2);
          expect(kinds.filter((k) => k === "enqueued" || k === "ejected")).toEqual([
            "enqueued",
            "ejected",
          ]);
          expect(kinds).not.toContain("dequeued");
          expect(run.commentsOn(2).filter((c) => c.startsWith(REVIEW))).toHaveLength(1);
          expect(run.commentsOn(2).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
          expect(run.labels(2)).toEqual([FAILED]);
        }),
      );
    });
  }
});

// Billing is asked at each merge whether it refuses, of the repo as private as it is: through a
// merge the tick resumes, and the run that polls it, asking again.
describe("a resumed merge's billing ask", () => {
  it.effect("isOfARepoAsPrivateAsItIs", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.private = true;
        s.mergePending = 2;
      }),
    );
    const privacy: Array<boolean> = [];
    run.billing = {
      gate: (isPrivate) =>
        Effect.sync(() => {
          privacy.push(isPrivate);
          return Option.none();
        }),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    let flipped = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "mergeStatus" || flipped) return;
        flipped = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(1, "pr-1-v0");
        yield* ticks(run, 6);
        expect(flipped).toBe(true);
        expect(privacy.length).toBeGreaterThan(2);
        expect(new Set(privacy)).toEqual(new Set([true]));
      }),
    );
  });
});

describe("a job's merge left pending by a failed step", () => {
  // Its status read fails: the job's run becomes a resumed merge's, which asks billing again, of
  // the repo as private as it is, when its method is refused and it asks again.
  it.effect("isAskedAgainOfTheRepoAsPrivateAsItIs", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.private = true;
        s.mergePending = 3;
      }),
    );
    const privacy: Array<boolean> = [];
    run.billing = {
      gate: (isPrivate) =>
        Effect.sync(() => {
          privacy.push(isPrivate);
          return Option.none();
        }),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    let statuses = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "mergeStatus") return;
        statuses += 1;
        if (statuses === 1) run.gh.state.failNext.push("mergeStatus");
        if (statuses === 2) run.gh.state.repoMergeMethods = Option.some(["squash"]);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* ticks(run, 8);
        expect(statuses).toBeGreaterThanOrEqual(2);
        expect(new Set(privacy)).toEqual(new Set([true]));
      }),
    );
  });
});
