// The forks re-check of 65b0f401: each finding, as what must hold. Every finding's test here
// failed on 65b0f401, but the residue's, which are `fails` tests.
import { describe, expect, it } from "@effect/vitest";
import { Job, Lane, RepoConfig } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const SEC = 1_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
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

/** What fork #`n` spent: each job started and each rebase, as the sandbox saw them. */
function spent(run: Run, n: number): number {
  const ids = run.rebase.started.filter((id) => id.startsWith(`main/${n}/`));
  const runs = new Set(ids.map((id) => id.split("/").slice(0, 3).join("/")));
  return runs.size + ids.length;
}

/** #1's merge pending at its pin, its entry running: a merge to resume. */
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

/** A fork behind its trunk whose every rebase the fork refuses. */
function refusingFork(): Run {
  const run = Run.new(
    new Fake((s) => {
      fork(s);
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
    }),
  ).withForksLabeled();
  run.rebase.custom = () => ({
    result: {
      kind: "error",
      reason: "publishing to the fork failed: protected branch hook declined",
      agentUnavailable: null,
    },
  });
  return run;
}

/** A fork behind its trunk that rebases and passes, and a same-repo PR behind it. */
function greenForkAndAnother(): { run: Run; rebases: () => number } {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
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
    gh.state.checksOn.set(head, new Map([["ci", "Passed"]]));
    return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
  };
  return { run, rebases: () => rebases };
}

describe("point 1: a fork's author cannot make the queue work for nothing", () => {
  // F13: closed and reopened before each bound, again and again: what it spent stays spent.
  it.effect("F13_closingAndReopeningKeepsWhatItSpent", () => {
    const run = refusingFork();
    for (let i = 1; i <= 6; i++) {
      run.at(i * 3 * MIN, (s) => {
        s.pr(1).state = "CLOSED";
        return run.webhook();
      });
      run.at(i * 3 * MIN + 70 * SEC, (s) => {
        s.pr(1).state = "OPEN";
        return run.webhook();
      });
    }
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, 24 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(spent(run, 1)).toBeLessThanOrEqual(Loop.FORK_SPEND);
      }),
    );
  });

  // A maintainer's labelling, after its author spent the bound, starts the count again: it merges.
  it.effect("aForkThatSpentItsBoundRunsAgainWhenAMaintainerLabelsIt", () => {
    const run = refusingFork();
    return against(
      run,
      Effect.gen(function* () {
        yield* until(run, 24 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(spent(run, 1)).toBe(Loop.FORK_SPEND);
        run.rebase.custom = (job) => ({ result: run.rebase.rebase(job, "leave") });
        yield* TestClock.adjust(Loop.LABEL_QUIET);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, yield* run.labelTime(1, "labeled"));
        yield* run.quiet(500);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // F13b: closed while its job runs: the spend stays, and counts on after the reopen.
  it.effect("F13b_closingWhileItRunsKeepsWhatItSpent", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    let tries = 0;
    run.rebase.custom = (_job, gh) => {
      tries += 1;
      if (tries === 1) {
        return { result: { kind: "error", reason: "push refused", agentUnavailable: null } };
      }
      const head = `pr-1-r${tries}`;
      run.rebase.publishedFrom.set(head, "pr-1-v0");
      gh.state.push(1, head);
      gh.state.checksOn.set(head, new Map([["ci", "Pending"]]));
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.alarms(() => tries === 2, 200);
        run.gh.state.pr(1).state = "CLOSED";
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.lane(), (l) => l.length === 0),
          200,
        );
        const kept = yield* (yield* QueueStore).forkSpent(1);
        expect(Option.map(kept, (k) => k.spent)).toEqual(Option.some(4));
      }),
    );
  });

  // F14a: a draft at each merge and back before the next read: each start and rebase spends, the
  // fork is ejected within its spend, and the PR behind it merges.
  it.effect("F14a_aDraftToggledAtTheMergeIsEjectedWithinItsSpend", () => {
    const { run, rebases } = greenForkAndAnother();
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "checks" && rebases() > 0) run.gh.state.pr(1).isDraft = true;
        else if (name === "snapshot" && run.gh.state.pr(1).isDraft) {
          run.gh.state.pr(1).isDraft = false;
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.alarms(() => run.merged().includes(2), 500);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(rebases()).toBeLessThanOrEqual(Loop.FORK_SPEND / 2);
        expect(run.lastComment()).toBeDefined();
      }),
    );
  });

  // F14b: edits switched off at each rebase and on before the next read: the same.
  it.effect("F14b_editsToggledAtTheRebaseAreEjectedWithinTheSpend", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addForkPr(1);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        s.addPr(2);
      }),
    ).withForksLabeled();
    let holds = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "pullRequest" && args[1] === 1) {
          if (run.gh.state.pr(1).maintainerCanModify) holds += 1;
          run.gh.state.pr(1).maintainerCanModify = false;
        } else if (name === "snapshot") {
          run.gh.state.pr(1).maintainerCanModify = true;
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.alarms(() => run.merged().includes(2), 500);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(holds).toBeLessThanOrEqual(Loop.FORK_SPEND + 1);
      }),
    );
  });

  // A healthy fork whose trunk moves once while its checks run spends 3, of `FORK_SPEND`: a
  // start and two rebases. A second move ejects any PR, as the Rust's.
  it.effect("aForkRebasedAgainForAMovedTrunkIsNowhereNearItsSpend", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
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
      gh.state.checksOn.set(head, new Map([["ci", rebases === 1 ? "Pending" : "Passed"]]));
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "checks" && rebases === 1 && run.gh.state.trunk === "trunk-0") {
          run.gh.state.trunk = "outside-1";
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        expect(yield* run.kinds(1)).toContain("base-moved");
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
        expect(spent(run, 1)).toBe(3);
      }),
    );
  });

  // An outage the fork lived through gives its spend back: it is the trunk's clock that counts it.
  it.effect("anOutageSpendsNothingOfAFork", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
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
      gh.state.checksOn.set(head, new Map([["ci", "Passed"]]));
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    return against(
      run,
      Effect.gen(function* () {
        // GitHub fails a read only the job makes, after its start and rebase have spent.
        let asked = 0;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (name === "workflowsRunning") asked += 1;
          });
        run.gh.state.failingAlways = ["workflowsRunning"];
        yield* until(run, 20 * MIN);
        run.gh.state.failingAlways = [];
        yield* run.drain();
        // A job started and rebased each poll of the outage: more than `FORK_SPEND`, none spent.
        expect(asked).toBeGreaterThan(Loop.FORK_SPEND);
        expect(spent(run, 1)).toBeGreaterThan(Loop.FORK_SPEND);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});

describe("point 2: a pin a label change cleared stays cleared", () => {
  /** The trigger renamed away and another label, on the new head, renamed to it: both told. */
  const swap = (run: Run) =>
    Effect.gen(function* () {
      run.gh.state.renameLabel(TRIGGER, "old-ml");
      yield* run.labelChanged([TRIGGER, "old-ml"]);
      run.gh.state.push(1, "pr-1-v1");
      run.gh.state.pr(1).labels = [...run.gh.state.pr(1).labels, "new-ml"];
      run.gh.state.renameLabel("new-ml", TRIGGER);
      yield* run.labelChanged(["new-ml", TRIGGER]);
    });

  // F15a: the first labelling's delivery late, after both changes: no pin, and v0 never merges.
  it.effect("F15a_aDeliveryFromBeforeARenameArrivingAfterItPinsNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* TestClock.adjust(SEC);
        yield* swap(run);
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual([]);
      }),
    );
  });

  // F15b: the same delivery again, replayed after both changes: the same.
  it.effect("F15b_aReplayedDeliveryAfterARenamePinsNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        yield* TestClock.adjust(SEC);
        yield* swap(run);
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        expect(yield* (yield* RepoStore).labelHead(1, TRIGGER)).toEqual(Option.none());
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual([]);
      }),
    );
  });

  // A labelling after the change, past `LABEL_QUIET`, pins as ever: the refusal is of the past.
  it.effect("aLabellingAfterARenamePinsAsEver", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(10 * SEC);
        yield* run.labelChanged(["old-name", TRIGGER]);
        yield* TestClock.adjust(31 * SEC);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // Residue (F15c): the swap with its `label` deliveries lost. The window is the tie's: the other
  // label went on within [at - LABEL_TIME_LATE, at + LABEL_TIME_EARLY] of the pin's delivery time,
  // and the renames may come hours later.
  it.effect.fails("F15c_aRenameSwapHoursLaterWithItsDeliveriesLostMergesTheOldHead", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 12 * SEC);
        yield* TestClock.adjust(3 * SEC);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER, "new-ml"];
        yield* TestClock.adjust(2 * HOUR);
        run.gh.state.renameLabel(TRIGGER, "old-ml");
        run.gh.state.renameLabel("new-ml", TRIGGER);
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual([]);
      }),
    );
  });
});

describe("point 3: without webhooks, no fork runs or merges", () => {
  // F16b: a merge resumed after webhooks went off is not asked.
  it.effect("F16b_aResumedForkMergeWithoutWebhooksIsNotAsked", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* seed((yield* RepoStore).setLabelHead(1, TRIGGER, "pr-1-v0", 10 * SEC));
        yield* mergingAt("pr-1-v0");
        yield* run.drain();
        expect(run.gh.state.mergeAsks).toBe(0);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // F16c: a fork's job running as webhooks went off stops at its next step.
  it.effect("F16c_aRunningForkJobWithoutWebhooksStops", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        yield* seed(store.setLabelHead(1, TRIGGER, "pr-1-v0", 10 * SEC));
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.some("pr-1-v0"),
            labeled: [],
          },
        ]);
        yield* seed(store.transaction(store.saveLane("main", Lane.activate(synced, 1))));
        yield* seed(
          q.saveRun("main", {
            kind: "job",
            id: "main/1/1",
            unit: {
              number: 1,
              base: "main",
              stacked: false,
              layers: [
                { number: 1, headRefName: "pr-1", head: "pr-1-v0", isCrossRepository: true },
              ],
            },
            settings: Schema.encodeSync(RepoConfig.RepoSettings)(run.settings),
            snap: {
              trunkSha: "trunk-0",
              defaultBranch: "main",
              mergeMethod: "merge",
              mergeMethods: ["squash", "rebase", "merge"],
            },
            job: Schema.encodeSync(Job.Job)(Job.start(1, 0)),
            heads: [],
            failing: 0,
            unreported: [],
            publishedAt: 10 * SEC,
            maySkipRebase: true,
            asIs: false,
            agent: true,
            jobs: 0,
            fixesCounted: true,
            syncedAt: 10 * SEC,
            waiting: { kind: "none" },
          }),
        );
        yield* seed(q.arm("lane:main", 10 * SEC));
        yield* run.drain();
        expect(run.gh.state.mergeAsks).toBe(0);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("unpinned");
        expect(run.lastComment()).toContain("only when GitHub sends it webhooks");
      }),
    );
  });
});

describe("point 4: the screening's last look is the last before the ask", () => {
  // F18: retargeted while the screening reads the pull ref: the read after it sees it.
  for (const to of ["dev", "release"]) {
    it.effect(`F18_aRetargetDuringTheScreeningMergesNothing_${to}`, () => {
      const run = webhooks(
        Run.new(
          new Fake((s) => {
            fork(s);
            s.addBranch(to);
            if (to === "release") s.config = Option.some("version: 1\nbranches: [release]\n");
          }),
        ),
      );
      let retargeted = false;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (!retargeted && name === "pullHead" && run.gh.state.mergeAsks === 0) {
            retargeted = true;
            run.gh.state.retarget(1, to);
          }
        });
      return against(
        run,
        Effect.gen(function* () {
          yield* TestClock.adjust(10 * SEC);
          run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
          yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
          yield* mergingAt("pr-1-v0");
          yield* run.tryTick();
          expect(retargeted).toBe(true);
          expect(run.gh.state.branches.get(to)).not.toBe("merge-1");
          expect(run.gh.state.mergeAsks).toBe(0);
        }),
      );
    });
  }
});

describe("point 5: a maintainer is told what to do", () => {
  // F17: labeled again 15s after MergeLoop took the label off: told at once to wait 30 seconds,
  // not after `PIN_WAIT`; labeled 31s after, it joins and merges.
  it.effect("F17_aRelabelWithinTheQuietIsDroppedAtOnceAndSaysToWait", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        run.gh.state.push(1, "pr-1-v1");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["pushed"]);
        expect(run.lastComment()).toContain("Wait 30 seconds after its label came off");
        yield* TestClock.adjust(15 * SEC);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1", TRIGGER, yield* run.labelTime(1, "labeled"));
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["pushed", "unpinned"]);
        expect(run.lastComment()).toContain("within 30 seconds before it went on");
        expect(run.lastComment()).toContain("Wait 30 seconds after its label came off");
        yield* TestClock.adjust(31 * SEC);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1", TRIGGER, yield* run.labelTime(1, "labeled"));
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v1"]);
      }),
    );
  });

  // F17b: a bot's 19 label changes in the 30s before the labelling: dropped at once, told why.
  it.effect("F17b_aFloodBeforeTheLabellingIsDroppedAtOnce", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(40 * SEC);
        const t0 = yield* Clock.currentTimeMillis;
        const events = Array.from({ length: 19 }, (_, i) => ({
          kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
          label: "triage-bot",
          at: t0 - 20 * SEC + i * SEC,
        }));
        events.push({ kind: "labeled", label: TRIGGER, at: t0 });
        run.gh.state.pr(1).labelEvents = events;
        yield* run.labeled(1, "pr-1-v0", TRIGGER, t0);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.lastComment()).toContain("more label changes than MergeLoop reads");
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("point 6: an ejection is not abandoned for a lagging read", () => {
  // F19: the ejection's own read lags the timeline once: it ejects, and rebases no more.
  it.effect("F19_aLaggingReadInAnEjectionEjects", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        }),
      ),
    );
    run.rebase.conflictsOn = [1];
    let lagged = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (!lagged && name === "pullRequest" && run.rebase.rebases === 1) {
          lagged = true;
          run.gh.state.laggingTimelines.set(1, [[], 1]);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        yield* run.drain();
        expect(lagged).toBe(true);
        expect(run.rebase.rebases).toBe(1);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });
});

describe("point 7: at cutover", () => {
  // F20: a queued fork from the Rust's is not carried. Its PR, labeled, with no entry and no pin,
  // is dropped by the tick `PIN_WAIT` after its first read, with a comment asking for the label
  // again; nothing merges. A pin row carried with no time stands for nothing either.
  it.effect("F20_aForkLabeledBeforeCutoverIsAskedToBeLabeledAgain", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const epoch = 1_796_900_000_000;
        yield* TestClock.adjust(epoch);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: epoch - HOUR }];
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual([]);
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.lastComment()).toContain("GitHub sent no webhook for its label");
        expect(run.lastComment()).toContain(`add \`${TRIGGER}\` again`);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  it.effect("F20_aPinCarriedWithNoTimeMergesNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const epoch = 1_796_900_000_000;
        yield* TestClock.adjust(epoch);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: epoch }];
        yield* seed((yield* RepoStore).setLabelHead(1, TRIGGER, "pr-1-v0", 0));
        yield* mergingAt("pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("residue: a delivery's time more than `LABEL_QUIET` off its labelling's", () => {
  // P1: `updated_at` 31s past `createdAt`, the unlabelling and relabelling 31s apart: the old head
  // merges. An ordinary late delivery cannot do this: its payload's time is fixed when GitHub
  // makes it (live check 7); only GitHub stamping it more than 30s late can.
  it.effect.fails("P1_aDeliveryStamped31sLateMergesTheOldHead", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        const t0 = yield* Clock.currentTimeMillis;
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: t0 }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, t0 + 31 * SEC);
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1, TRIGGER, t0);
        run.gh.state.push(1, "pr-1-v1");
        yield* TestClock.adjust(31 * SEC);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1", TRIGGER, t0 + 30 * SEC);
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual([]);
      }),
    );
  });
});
