// A fork merges only into the trunk it was queued for, needs webhooks, has its jobs counted, and
// leaves no pin standing after its label is renamed or deleted; a delivery's skew past the tie's
// bounds fails closed.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const SEC = 1_000;
const MIN = 60_000;
const PIN_WAIT = Duration.toMillis(Loop.PIN_WAIT);
/** Long enough for a fork failing every try to spend `FORK_SPEND`, a poll apart. */
const SPENT_BY = 12 * MIN;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const until = (run: Run, at: number) =>
  run.alarms(
    Effect.map(now, (t) => t >= at),
    10_000,
  );
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

function fork(s: State) {
  s.required = ["ci"];
  s.addForkPr(1);
}

function webhooks(run: Run): Run {
  run.config = { ...run.config, webhooks: true };
  return run;
}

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

/** A lane entry for `number` pinned at `pin`, or none, running, its merge's intent at `head`. */
const mergingAt = (number: number, pin: string, entry = true, head = pin) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const [synced] = Lane.sync(Lane.emptyLane, [
      {
        number,
        priority: false,
        hold: Option.none(),
        summary: Lane.emptyPrSummary,
        layers: [],
        pin: Option.some(pin),
        labeled: [],
      },
    ]);
    const active = Lane.activate(synced, number);
    yield* seed(
      store.transaction(
        store.saveLane("main", {
          ...active,
          entries: entry ? active.entries : [],
          merging: Option.some({ number, prs: [number], top: number, head }),
        }),
      ),
    );
  });

/**
 * A resumed merge of #`number` pending at GitHub, whose method the repo refuses once `change` is
 * made to GitHub at the first poll of it: the ask again goes through `mayMerge`.
 */
const pendingThen = (run: Run, change: (s: State) => void) => {
  let changed = false;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (changed || name !== "mergeStatus") return;
      changed = true;
      run.gh.state.repoMergeMethods = Option.some(["squash"]);
      change(run.gh.state);
    });
  return () => changed;
};

describe("a merge goes into the trunk it was queued for, past the Rust's checks", () => {
  // retargeted while its merge is pending, the method switched: never merged into the other
  // branch, nothing lost and nothing lagging. Not only a fork's.
  for (const forked of [true, false]) {
    it.effect(
      `aRetargetedPrIsNeverMergedIntoTheBranchItWasNotQueuedFor_${forked ? "fork" : "same"}`,
      () => {
        const run = webhooks(
          Run.new(
            new Fake((s) => {
              s.required = ["ci"];
              s.addBranch("dev");
              if (forked) s.addForkPr(1);
              else s.addPr(1);
              s.mergePending = 2;
            }),
          ),
        );
        const changed = pendingThen(run, (s) => s.retarget(1, "dev"));
        return against(
          run,
          Effect.gen(function* () {
            if (forked) yield* run.labeled(1, "pr-1-v0");
            yield* mergingAt(1, "pr-1-v0");
            yield* run.tryTick();
            yield* run.quiet(500);
            expect(changed()).toBe(true);
            expect(run.gh.state.mergeAsks).toBe(1);
            expect(run.gh.state.branches.get("dev")).not.toBe("merge-1");
          }),
        );
      },
    );
  }

  // The review gate holds a merge asked again, as the Rust's asks it before every merge.
  it.effect("aMergeAskedAgainIsHeldByTheReviewGate", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.mergePending = 2;
        }),
      ),
    );
    let held = false;
    run.review = {
      hold: () =>
        Effect.succeed(held ? Option.some({ kind: "review_required" as const }) : Option.none()),
    };
    const changed = pendingThen(run, () => {
      held = true;
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(1, "pr-1-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(changed()).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A fork reaching a merge with no entry in its lane is a defect: the step fails, nothing asked.
  it.effect("aForkMergeWithNoEntryIsADefect", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt(1, "pr-1-v0", false);
        const result = yield* run.tryTick();
        expect(Result.isFailure(result)).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(0);
      }),
    );
  });

  // A fork's merge asked again of a head the entry never held, its pin standing and the PR at
  // that head: refused.
  it.effect("aForkMergeOfAHeadItsEntryNeverHeldIsRefused", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        run.gh.state.push(1, "pr-1-v1");
        yield* mergingAt(1, "pr-1-v0", true, "pr-1-v1");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(run.gh.state.mergeAsks).toBe(0);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("no fork is queued without webhooks", () => {
  // Without webhooks, a push before the first read merges nothing.
  it.effect("anAuthorPushingBeforeTheFirstReadMergesNothingWithoutWebhooks", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(2 * SEC);
        run.gh.state.push(1, "pr-1-pushed");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(mergedFrom(run, 1)).toEqual([]);
        expect(run.labels(1)).not.toContain(TRIGGER);
      }),
    );
  });

  // an entry with no recorded head, from before forks were pinned, never merges.
  it.effect("anEntryWithNoRecordedHeadNeverMerges", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const [lane] = Lane.sync(Lane.emptyLane, [
          {
            number: 1,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.none(),
            labeled: [],
          },
        ]);
        yield* store.transaction(store.saveLane("main", lane));
        run.gh.state.push(1, "pr-1-pushed");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

/** A fork behind its trunk whose every rebase the fork refuses, and a same-repo PR behind it. */
function refusingFork(setup: (s: State) => void = () => {}): Run {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addForkPr(1);
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      setup(s);
    }),
  ).withForksLabeled();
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
  return run;
}

describe("a fork's count holds across trunks and retargets", () => {
  // retargeted to a second trunk, the fork's count goes on: one count a PR, not a trunk.
  it.effect("aRetargetToAnotherTrunkStartsNoFreshCount", () => {
    const run = refusingFork((s) => {
      s.addBranch("release");
      s.config = Option.some("version: 1\nbranches: [release]\n");
    });
    run.at(4 * MIN, (s) => s.retarget(1, "release"));
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, SPENT_BY);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // a day on hold, still labeled, prunes nothing of its count: ejected at its next failure.
  it.effect("aDayOnHoldKeepsTheCount", () => {
    const run = refusingFork();
    run.at(3 * MIN, (s) => {
      s.pr(1).maintainerCanModify = false;
      return run.webhook();
    });
    run.at(3 * MIN + 25 * 60 * MIN, (s) => {
      s.pr(1).maintainerCanModify = true;
      return run.webhook();
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, 3 * MIN + 25 * 60 * MIN + SPENT_BY);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // retargeted away and back while it runs, again and again: each restart counts, and the
  // fork is ejected within its bound.
  it.effect("retargetingAwayAndBackCountsAndEnds", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addBranch("dev");
        s.addForkPr(1);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    let rebases = 0;
    run.rebase.custom = (_job, gh) => {
      rebases += 1;
      const head = `pr-1-r${rebases}`;
      run.rebase.publishedFrom.set(head, "pr-1-v0");
      gh.state.push(1, head);
      gh.state.checksOn.set(head, new Map([["ci", "Pending"]]));
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    for (let i = 0; i < 12; i++) {
      run.at(i * 2 * MIN + 20 * SEC, (s) => {
        s.retarget(1, "dev");
        return run.webhook();
      });
      run.at(i * 2 * MIN + 90 * SEC, (s) => {
        s.retarget(1, "main");
        return run.webhook();
      });
    }
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, 24 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(rebases).toBeLessThanOrEqual(Loop.FORK_SPEND / 2);
      }),
    );
  });

  // retargeted and back between two reads of the tick, the PR behind it still merges.
  it.effect("aRapidRetargetStarvesNoPrBehind", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addBranch("dev");
        s.addForkPr(1);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        s.addPr(2);
      }),
    ).withForksLabeled();
    let rebases = 0;
    run.rebase.custom = (job, gh) => {
      if (job.number !== 1) return { result: run.rebase.rebase(job, "leave") };
      rebases += 1;
      const head = `pr-1-r${rebases}`;
      run.rebase.publishedFrom.set(head, "pr-1-v0");
      gh.state.push(1, head);
      gh.state.checksOn.set(head, new Map([["ci", "Pending"]]));
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "snapshot" && run.gh.state.pr(1).baseRefName === "dev") {
          run.gh.state.retarget(1, "main");
        }
      });
    for (let i = 1; i <= 15; i++) {
      run.at(i * 45 * SEC, (s) => {
        s.retarget(1, "dev");
        return run.webhook();
      });
    }
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, 12 * MIN);
        expect(run.merged()).toEqual([2]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });
});

describe("a healthy fork is not ejected by what nobody did", () => {
  // a GitHub outage it survived starts no fork's own clock: one sandbox failure after it
  // ejects nothing.
  it.effect("anOutageItSurvivedPrimesNoForksClock", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    let rebases = 0;
    let failOnce = false;
    run.rebase.custom = (job) => {
      rebases += 1;
      if (failOnce) {
        failOnce = false;
        return { result: { kind: "error", reason: "a sandbox hiccup", agentUnavailable: null } };
      }
      return { result: run.rebase.rebase(job, "leave") };
    };
    return against(
      run,
      Effect.gen(function* () {
        run.gh.state.checks.set("ci", "Pending");
        yield* run.alarms(() => rebases === 1, 200);
        run.gh.state.failingAlways = ["pullRequest"];
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(now, (t) => t >= t0 + 6 * MIN),
          500,
        );
        run.gh.state.failingAlways = [];
        failOnce = true;
        run.gh.state.checks.set("ci", "Passed");
        yield* until(run, t0 + 12 * MIN);
        expect(run.labels(1)).not.toContain(FAILED);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // one read whose timeline lags during the job: the fork waits for the next, keeps its
  // place, and merges.
  it.effect("aLaggingReadDuringTheJobWaitsAndDropsNothing", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.checks.set("ci", "Pending");
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 0);
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        run.gh.state.laggingTimelines.set(1, [[], 1]);
        run.gh.state.checks.set("ci", "Passed");
        yield* run.quiet(500);
        expect(yield* run.kinds(1)).not.toContain("unpinned");
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // A timeline that keeps lagging is waited for `PIN_WAIT`, then the fork leaves, told why.
  it.effect("aTimelineLaggingPastItsWaitDropsTheFork", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.checks.set("ci", "Pending");
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 0);
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        run.gh.state.laggingTimelines.set(1, [[], 10_000]);
        yield* until(run, 10 * SEC + PIN_WAIT + 2 * MIN);
        expect(yield* run.kinds(1)).toContain("unpinned");
        // Its label write, and the comment behind it, wait for a read that does not lag behind
        // one the queue made: they go once the timeline catches up.
        run.gh.state.laggingTimelines.delete(1);
        yield* until(run, 10 * SEC + PIN_WAIT + 30 * MIN);
        expect(run.lastComment()).toContain("GitHub has not yet shown the labelling");
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("a label renamed or deleted leaves no pin standing", () => {
  // A `label` event naming a retry mark's key clears no retry mark: only pins go.
  it.effect("aLabelEventNamingARetryMarkKeepsTheMark", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    const mark = `retry-checks:${FAILED}`;
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, mark, "pr-1-v0"));
        yield* run.labelChanged([mark]);
        expect(yield* (yield* RepoStore).labelHead(1, mark)).toEqual(Option.some("pr-1-v0"));
      }),
    );
  });

  // the trigger renamed away, another label put on at v1 and renamed to the trigger: the
  // `label` deliveries clear the pins, and v0 never merges.
  it.effect("aRenameSwapWithItsDeliveriesMergesNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 0);
        yield* TestClock.adjust(SEC);
        run.gh.state.renameLabel(TRIGGER, "old-ml");
        yield* run.labelChanged([TRIGGER, "old-ml"]);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [...run.gh.state.pr(1).labels, "new-ml"];
        run.gh.state.renameLabel("new-ml", TRIGGER);
        yield* run.labelChanged(["new-ml", TRIGGER]);
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // the trigger deleted and made again, put on at v1 with that delivery lost: no pin stands.
  it.effect("aDeleteAndRecreateMergesNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 0);
        run.gh.state.deleteLabel(TRIGGER);
        yield* run.labelChanged([TRIGGER]);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // A known limit: the rename swap with its `label` deliveries lost. The pin's labelling was renamed
  // away, so the trigger's history shows only the renamed labelling: nothing tells.
  it.effect.fails("aRenameWithItsDeliveriesLostLeavesNoPinStanding", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.pr(1).labels = [];
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0");
        // Within the second, no delivery of it: the trigger renamed away, another label put on at
        // v1 and renamed to the trigger.
        run.gh.state.renameLabel(TRIGGER, "old-ml");
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [...run.gh.state.pr(1).labels, "new-ml"];
        run.gh.state.renameLabel("new-ml", TRIGGER);
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("skew past the bounds fails closed", () => {
  // The quiet before a labelling counts from the earlier of its delivery and its event: a delivery
  // a second early, the label taken off 31s before the event, is ambiguous.
  it.effect("theQuietCountsFromAnEarlyDelivery", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(40 * SEC);
        run.gh.state.pr(1).labelEvents = [
          { kind: "labeled", label: TRIGGER, at: 5 * SEC },
          { kind: "unlabeled", label: TRIGGER, at: 9 * SEC },
          { kind: "labeled", label: TRIGGER, at: 40 * SEC },
        ];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 39 * SEC);
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });

  // the delivery 3s late, a second past `LABEL_TIME_LATE`, the later labelling 1s early:
  // every delivery arrives, and the old head never merges.
  it.effect("aDeliveryThreeSecondsLateNeverMatchesALaterLabelling", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 13 * SEC);
        run.gh.state.pr(1).labels = [];
        const tu = yield* run.labelTime(1, "unlabeled");
        yield* run.unlabeled(1, TRIGGER, tu);
        yield* TestClock.adjust(3 * SEC);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        const tl1 = yield* run.labelTime(1, "labeled");
        yield* run.labeled(1, "pr-1-v1", TRIGGER, tl1 - SEC);
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(mergedFrom(run, 1)).not.toContain("pr-1-v0");
      }),
    );
  });

  // Up to `LABEL_QUIET` late, the same: the relabel's unlabelling falls inside the quiet before.
  for (const late of [4, 10, 29]) {
    it.effect(`aDelivery${late}sLateNeverMatchesALaterLabelling`, () => {
      const run = webhooks(Run.new(new Fake(fork)));
      return against(
        run,
        Effect.gen(function* () {
          yield* TestClock.adjust(10 * SEC);
          run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
          yield* run.labeled(1, "pr-1-v0", TRIGGER, (10 + late) * SEC);
          run.gh.state.pr(1).labels = [];
          yield* TestClock.adjust(late * SEC);
          run.gh.state.push(1, "pr-1-v1");
          run.gh.state.pr(1).labels = [TRIGGER];
          run.gh.state.push(1, "pr-1-v0");
          yield* run.tick();
          yield* TestClock.adjust(PIN_WAIT);
          yield* run.drain();
          expect(run.merged()).toEqual([]);
        }),
      );
    });
  }

  // A delivery just past `LABEL_TIME_EARLY`: no match, and the fork leaves after its wait.
  it.effect("aDeliveryTwoSecondsEarlyIsNoMatch", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 8 * SEC);
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});
