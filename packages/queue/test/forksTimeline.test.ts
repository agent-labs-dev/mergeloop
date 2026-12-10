// A fork's pin and GitHub's timeline: a pin stands only while the PR's timeline says the
// labelling that made it is the last thing that happened to the trigger label; and the rules
// around it: a refused label write sets a unit aside, an ask again is screened again, a merge's
// checks are the merging commit's, and a running PR that becomes a stack's layer restarts.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop, Queue, WAKE } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const SEC = 1_000;
const MIN = 60_000;
const PIN_WAIT = Duration.toMillis(Loop.PIN_WAIT);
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
}

function webhooks(run: Run): Run {
  run.config = { ...run.config, webhooks: true };
  return run;
}

/** The heads a maintainer queued that PR `n`'s merges came from, through the queue's publishes. */
function mergedFrom(run: Run, n: number): Array<string> {
  return run.gh.state.mergedHeads
    .filter(([m]) => m === n)
    .map(([, head]) => {
      let h = head;
      for (;;) {
        const from = run.rebase.publishedFrom.get(h);
        if (from === undefined) return h;
        h = from;
      }
    });
}

/** A lane entry for fork #1, queued at `pin` and running, its merge's intent recorded. */
const mergingAt = (pin: string) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const [synced] = Lane.sync(Lane.emptyLane, [
      {
        number: 1,
        priority: false,
        hold: Option.none(),
        summary: Lane.emptyPrSummary,
        layers: [],
        pin: Option.some(pin),
        labeled: [],
      },
    ]);
    yield* seed(
      store.transaction(
        store.saveLane("main", {
          ...Lane.activate(synced, 1),
          merging: Option.some({ number: 1, prs: [1], top: 1, head: pin }),
        }),
      ),
    );
  });

describe("a pin stands only while its labelling is the last on the timeline", () => {
  // a late `labeled(v0)` after `unlabeled` and `labeled(v1)`, no delivery lost.
  it.effect("aLateEarlierLabelledDeliveryNeverReplacesTheNewerPin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        // Labelled at v0; its delivery held back.
        const first = yield* run.labelTime(1, "labeled");
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* TestClock.adjust(PIN_WAIT + MIN);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1");
        yield* run.labeled(1, "pr-1-v0", TRIGGER, first);
        expect(yield* (yield* RepoStore).labelHead(1, TRIGGER)).toEqual(Option.some("pr-1-v1"));
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // the queue read the label off and dequeued the fork; the pin it leaves counts for nothing.
  it.effect("aPinOfALabelTheQueueSawComeOffMergesNothing", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pr(1).isDraft = true;
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Draft)"]]);
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).isDraft = false;
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // evicted between a drop's label write and its commit, then queued again at v1 with the
  // delivery lost, v0 put back: the timeline shows the label off and on since the pin.
  it.effect("anEvictionInADropLeavesAPinThatMergesNothing", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pr(1).isDraft = true;
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(30 * SEC);
        run.gh.state.push(1, "pr-1-pushed");
        let armed = false;
        run.onCall = (n, name, args) =>
          Effect.sync(() => {
            if (!armed && name === "removeLabel" && args[2] === TRIGGER) {
              armed = true;
              run.fault = { at: n, when: "after" };
            }
          });
        yield* run.tick();
        expect(run.evictions).toBe(1);
        expect(run.labels(1)).toEqual([]);
        run.onCall = undefined;
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).isDraft = false;
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A known limit: reads that still show the label after it came off, its delivery lost, at the
  // merge: the snapshot and the PR's own read both lag. The timeline is read with the PR, so it
  // lags as the read does.
  it.effect.fails("aReadLaggingTheLabelsRemovalAtTheMergeIsSeen", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt("pr-1-v0");
        run.gh.state.freeze(1, 1, "labeled");
        run.gh.state.freezePull(1, 2);
        run.gh.state.pr(1).labels = [];
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("a refused label write sets the unit aside; a fork stack is a fork", () => {
  // a waiting stack gains an unpinned fork layer and its ejection is refused once.
  it.effect("aForkStackWhoseEjectionIsRefusedIsSetAsideNotRun", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
          s.addStack(10, [2], [2]);
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* queue.wake;
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        yield* run.alarms(() => run.merged().includes(1), 500);
        const s = run.gh.state;
        s.addForkPr(3);
        s.pr(3).baseRefName = "pr-2";
        s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.set(10, [2, 3]);
        s.push(3, "pr-3-unpinned-unpinned");
        s.failNext = ["addLabel"];
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.labels(3)).toEqual([FAILED]);
      }),
    );
  });

  // a waiting fork whose drop GitHub refuses is set aside, and the PR behind it merges.
  it.effect("aWaitingForkWhoseDropIsRefusedIsSetAsideAndTheTrunkGoesOn", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
          s.addForkPr(2);
          s.addPr(3);
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(2, "pr-2-v0");
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        expect(yield* run.lane()).toEqual([
          [1, "Active"],
          [2, "Waiting"],
          [3, "Waiting"],
        ]);
        run.gh.state.push(2, "pr-2-pushed");
        run.gh.state.refusingLabelsOn = [2];
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        yield* run.alarms(() => run.merged().includes(3), 2_000);
        expect(run.merged()).toEqual([1, 3]);
        expect(run.labels(2)).toEqual([TRIGGER]);
        run.gh.state.refusingLabelsOn = [];
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(yield* run.kinds(2)).toContain("pushed");
        expect(run.labels(2)).toEqual([]);
        expect(run.merged()).toEqual([1, 3]);
      }),
    );
  });
});

describe("an ask again passes what the first ask did", () => {
  // the retry after a merge method is refused screens the PR again: its label is off.
  it.effect("aMergeAskedAgainAfterAMethodRefusalIsScreenedAgain", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.mergePending = 2;
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.alarms(() => run.gh.state.mergeAsks === 1, 200);
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
        yield* TestClock.adjust(SEC);
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* run.quiet(500);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // The same for a resumed merge's ask again, the PR's label off with its delivery lost.
  it.effect("aResumedMergeAskedAgainAfterAMethodRefusalIsScreenedAgain", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.mergePending = 2;
        }),
      ),
    );
    // While GitHub has the merge pending, the repo stops allowing its method, and the label comes
    // off, its delivery lost.
    let switched = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (switched || name !== "mergeStatus") return;
        switched = true;
        const asked = String(run.gh.writes("merge")[0]?.[2]);
        run.gh.state.repoMergeMethods = Option.some([asked === "squash" ? "rebase" : "squash"]);
        run.gh.state.pr(1).labels = [];
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt("pr-1-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(switched).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("the checks that gate a merge are the merging commit's", () => {
  // the pull ref lags the queue's push: the checks waited on are the published head's.
  it.effect("aLaggingPullRefNeverGatesTheMergeOnTheOldHeadsChecks", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.strict = true;
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        }),
      ),
    );
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "leave");
      if (run.rebase.rebases === 1) gh.state.stalePullRefs.set(1, ["pr-1-v0", 7]);
      return { result };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 20 * MIN);
        // Never r1, whose required check never passed; a later head of its own passes.
        expect(run.gh.writes("merge").some(([, head]) => head === "pr-1-r1")).toBe(false);
      }),
    );
  });
});

describe("nothing the fork's author controls holds a lane past a bound", () => {
  const refusingFork = () => {
    const run = webhooks(
      Run.new(
        new Fake((s: State) => {
          s.required = ["ci"];
          s.addForkPr(1);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
          s.addPr(2);
        }),
      ),
    );
    return run;
  };

  it.effect("aForkThatRefusesThePushIsEjectedWithinItsBound", () => {
    const run = refusingFork();
    run.rebase.custom = (job) =>
      job.number === 1
        ? {
            result: {
              kind: "error",
              reason: "publishing to the fork failed: protected branch hook declined",
              agentUnavailable: null,
            },
          }
        : { result: run.rebase.rebase(job, "leave") };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 12 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([2]);
        // Each try a start and a rebase: `FORK_SPEND` of them, no more.
        const tries = run.rebase.started.filter((id) => id.startsWith("main/1/")).length;
        expect(tries).toBe(Loop.FORK_SPEND / 2);
      }),
    );
  });

  it.effect("turningEditsOffAndOnStartsNoNewCount", () => {
    const run = refusingFork();
    run.rebase.custom = (job, gh) => {
      if (job.number === 1) {
        gh.state.pr(1).maintainerCanModify = false;
        return {
          result: {
            kind: "error",
            reason: "publishing to the fork failed: permission denied",
            agentUnavailable: null,
          },
        };
      }
      return { result: run.rebase.rebase(job, "leave") };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        for (let m = 0; m < 20; m++) {
          yield* run.tryTick();
          const lane = yield* run.lane();
          if (lane.some(([n, st]) => n === 1 && st.startsWith("Held"))) {
            run.gh.state.pr(1).maintainerCanModify = true;
          }
          yield* TestClock.adjust(MIN);
        }
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });
});

describe("a running PR that becomes a stack's layer is seen as one", () => {
  // the running PR restarts, and the tick ejects the stack with its fork layer.
  it.effect("aRunningPrStackedOverAForkRestartsAndMergesNothingOfIt", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(2);
          s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        const s = run.gh.state;
        s.addForkPr(1);
        s.pr(1).labels = [];
        s.pr(1).stack = Option.some({ number: 10, baseRefName: "main" });
        s.push(1, "pr-1-pushed-unpinned");
        s.pr(2).baseRefName = "pr-1";
        s.pr(2).stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.set(10, [1, 2]);
        s.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        yield* run.quiet(500);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(2)).toContain("restarted");
      }),
    );
  });
});

describe("the pin's table holds only what is read", () => {
  it.effect("aDeliveryForAnotherLabelWritesNothingOnceTheTriggerIsKnown", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* run.tick();
        yield* run.labeled(1, "pr-1-v0", "bug");
        const rows = yield* sql<{ label: string }>`SELECT label FROM label_heads`;
        expect(rows.map((r) => r.label)).toEqual([]);
      }),
    );
  });

  it.effect("anotherLabelsRowFromBeforeTheFirstReadIsSweptByIt", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* run.labeled(1, "pr-1-v0", "bug");
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        const rows = yield* sql<{ label: string }>`SELECT label FROM label_heads`;
        expect(rows.map((r) => r.label)).toEqual([]);
      }),
    );
  });

  it.effect("aTriggerLabelNamedAsARetryMarkIsAConfigError", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.config = Option.some("version: 1\nlabel: retry-checks:go\n");
        s.addForkPr(1);
        s.pr(1).labels = ["retry-checks:go"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tryTick();
        expect(yield* run.kinds(1)).toEqual([]);
        expect(run.merged()).toEqual([]);
        expect(Option.getOrElse(run.configError, () => "")).toContain("retry-checks:");
      }),
    );
  });
});

describe("a fork's pin, case by case", () => {
  // the bounds are what the header says.
  it("theBoundsAreTheRustsOrSaySo", () => {
    expect(Duration.toMillis(Loop.PIN_WAIT)).toBe(5 * MIN);
    expect(Duration.toMillis(Loop.PULL_REF_WAIT)).toBe(30 * SEC);
    expect(Loop.FORK_SPEND).toBe(16);
  });

  // queued at v0 and published as r1, then labelled again while running: the labelling the
  // entry joined by no longer stands, whichever of its heads the new one is at.
  it.effect("aLabellingAgainAtAPublishedHeadStopsTheRun", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        }),
      ),
    );
    // Off and on again while no read of the PR goes through, on again at r1, which the queue
    // published.
    run.at(2 * MIN - SEC, (s) => {
      s.failingAlways = ["pullRequest", "snapshot"];
    });
    run.at(2 * MIN, (s) => {
      s.pr(1).labels = [];
      return Effect.asVoid(run.labelTime(1, "unlabeled"));
    });
    run.at(2 * MIN + 40 * SEC, (s) => {
      s.failingAlways = [];
    });
    // Past `LABEL_QUIET`, so the new labelling stands: it is the pin's head that differs.
    run.at(2 * MIN + 31 * SEC, (s) => {
      s.pr(1).labels = [TRIGGER];
      return run.labeled(1, "pr-1-r1");
    });
    run.at(5 * MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10 * MIN);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("unpinned");
      }),
    );
  });

  // a fork behind its trunk whose fork is gone is ejected: nothing can push a rebase.
  it.effect("aForkBehindItsTrunkWhoseForkIsGoneIsEjected", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.pr(1).headRepository = Option.none();
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("its fork is gone");
      }),
    );
  });

  const forkFromAnOrgBehindAnother = () =>
    Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        s.addForkPr(3);
        s.pr(3).headRepository = Option.some({
          nameWithOwner: "org/r",
          owner: { kind: "Organization" },
        });
      }),
    ).withForksLabeled();

  // the read a job makes while it waits ejects no fork: its labels are the tick's.
  it.effect("theReadAJobMakesWhileItWaitsEjectsNoFork", () => {
    const run = forkFromAnOrgBehindAnother();
    return against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* run.webhook();
        for (let i = 0; i < 5; i++) {
          yield* TestClock.adjust(10 * SEC);
          yield* queue.step();
        }
        expect(yield* run.lane()).toEqual([
          [1, "Active"],
          [3, "Waiting"],
        ]);
        // The fork falls behind its trunk with a failed check: only a push could mend it.
        run.gh.state.behind.push("pr-3-v0");
        run.gh.state.checksOn.set("pr-3-v0", new Map([["ci", "Failed"]]));
        for (let i = 0; i < 20; i++) {
          for (const c of run.rebase.completions.splice(0))
            yield* queue.jobFinished(c.id, c.result);
          yield* TestClock.adjust(MIN);
          yield* queue.step([Loop.TICK, WAKE]);
        }
        expect(run.gh.log.some(([name, n]) => name === "addLabel" && n === 3)).toBe(false);
        expect(run.labels(3)).toEqual([TRIGGER]);
      }),
    );
  });

  // a queued fork ejected in the sync says why, not that it left the queue.
  it.effect("aQueuedForkEjectedInTheSyncKeepsItsEjectionsComment", () => {
    const run = forkFromAnOrgBehindAnother();
    run.at(MIN, (s) => {
      s.behind.push("pr-3-v0");
      s.checksOn.set("pr-3-v0", new Map([["ci", "Failed"]]));
    });
    run.at(10 * MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* until(run, 15 * MIN);
        expect(run.labels(3)).toEqual([FAILED]);
        const said = run.gh.state.comments.filter(([n]) => n === 3).at(-1)?.[1] ?? "";
        expect(said).toContain("a fork that an organization owns");
      }),
    );
  });

  // the `unlabeled` delivery wakes the queue.
  it.effect("theUnlabeledDeliveryWakesTheQueue", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        const wakeups = (yield* (yield* QueueStore).wakeups).map((w) => w.key);
        expect(wakeups).toContain(WAKE);
      }),
    );
  });

  // the read a job makes while it waits starts a fork's wait for its pin, stored with the
  // job's step.
  it.effect("theReadAJobMakesStartsAForksWaitForItsPin", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* queue.wake;
        for (let i = 0; i < 5; i++) {
          yield* TestClock.adjust(10 * SEC);
          yield* queue.step();
        }
        run.gh.state.addForkPr(3);
        for (let i = 0; i < 5; i++) {
          for (const c of run.rebase.completions.splice(0))
            yield* queue.jobFinished(c.id, c.result);
          yield* TestClock.adjust(MIN);
          yield* queue.step([Loop.TICK, WAKE]);
        }
        expect(Option.isSome(yield* (yield* QueueStore).forkWait(3))).toBe(true);
      }),
    );
  });
});

describe("a fork's pin, more cases", () => {
  // Two events of the trigger in one second: the timeline cannot tell which labelling a pin of that
  // second is of. Labelled at v0, taken off, pushed and labelled again at v1 in the same second, the
  // second delivery lost; the author puts v0 back.
  it.effect("aLabellingTheTimelineCannotTellApartIsNoPin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0");
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labelTime(1, "labeled");
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A read whose timeline is behind the pin's labelling: no merge is asked on it.
  it.effect("aResumedMergeOnAReadBehindThePinsLabellingIsNotAsked", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const before = run.gh.state.pr(1);
        const old = { ...before, labels: [...before.labels], labelEvents: [...before.labelEvents] };
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt("pr-1-v0");
        // The next reads show the PR as it was before both.
        run.gh.state.frozen.set(1, [old, 1, "labeled"]);
        run.gh.state.frozenPulls.set(1, [old, 2]);
        yield* run.tick();
        // Not at the intent's head on that read; a job asks for its own later, on reads of its own.
        expect(run.gh.writes("merge").some(([, head]) => head === "pr-1-v0")).toBe(false);
      }),
    );
  });

  // A queued fork on a read whose timeline is behind its pin keeps its place: the job asks again.
  it.effect("aQueuedForkOnAReadBehindItsPinKeepsItsPlace", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pr(1).isDraft = true;
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const before = run.gh.state.pr(1);
        const old = { ...before, labels: [...before.labels], labelEvents: [...before.labelEvents] };
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Draft)"]]);
        run.gh.state.frozen.set(1, [old, 1, "labeled"]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Draft)"]]);
        expect(yield* run.kinds(1)).not.toContain("unpinned");
      }),
    );
  });

  // A late `unlabeled` of an earlier labelling leaves the newer pin: it keeps working.
  it.effect("aLateUnlabeledOfAnEarlierLabellingLeavesTheNewerPin", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        const off = yield* run.labelTime(1, "unlabeled");
        yield* TestClock.adjust(MIN);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1");
        yield* run.unlabeled(1, TRIGGER, off);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v1"]);
      }),
    );
  });

  // Housekeeping: a pin of a PR not labeled goes a day after its labelling.
  it.effect("aPinOfAPrNotLabeledGoesADayAfterItsLabelling", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* run.labeled(1, "pr-1-v0");
        run.gh.state.pr(1).labels = [];
        yield* run.tick();
        expect(yield* store.labelHead(1, TRIGGER)).toEqual(Option.some("pr-1-v0"));
        yield* TestClock.adjust(Loop.KEEP_FOR);
        yield* run.tick();
        expect(yield* store.labelHead(1, TRIGGER)).toEqual(Option.none());
      }),
    );
  });

  const behindFork = () =>
    webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        }),
      ),
    );

  // The pull ref a moment behind the queue's push: the job waits for it, and rebases once.
  it.effect("aPullRefAMomentBehindThePushIsWaitedFor", () => {
    const run = behindFork();
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "leave");
      if (run.rebase.rebases === 1) gh.state.stalePullRefs.set(1, ["pr-1-v0", 2]);
      return { result };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(run.rebase.rebases).toBe(1);
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
        expect(run.gh.writes("merge")).toEqual([[1, "pr-1-r1", "merge"]]);
      }),
    );
  });

  // A pull ref still behind after `PULL_REF_WAIT` fails the job, as the Rust's `publish_to_fork`
  // does: no rebase on the author's account, and the try counts toward the fork's bound.
  it.effect("aPullRefStillBehindAfterItsWaitFailsTheJob", () => {
    const run = behindFork();
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "leave");
      if (run.rebase.rebases === 1) gh.state.stalePullRefs.set(1, ["pr-1-v0", 8]);
      return { result };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 5 * MIN);
        expect(yield* run.kinds(1)).not.toContain("head-moved");
        // The failed tries ran again from their start until the pull ref caught up, and merged.
        expect(run.rebase.rebases).toBeLessThanOrEqual(3);
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });
});
