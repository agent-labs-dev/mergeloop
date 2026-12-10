// The forks re-check of 39f57bf3: each new sequence it found, as what must hold, the wrong loops
// no test caught, and a test for each mutant it left alive. Every finding's test failed on
// 39f57bf3. A pin stands only when the trigger's last event on the PR's timeline is a labelling
// inside the pin's window, with no other event of the trigger in it, on a read that has not cut
// the window off; and every ask of a merge passes `mayMerge`.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop, Queue, WAKE } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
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

/** A lane entry for `number`, running, its merge's intent recorded at `pin`. */
const mergingAt = (number: number, prs: ReadonlyArray<number>, top: number, pin: string) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const [synced] = Lane.sync(Lane.emptyLane, [
      {
        number,
        priority: false,
        hold: Option.none(),
        summary: Lane.emptyPrSummary,
        layers: prs.length > 1 ? [...prs] : [],
        pin: Option.some(pin),
        labeled: [],
      },
    ]);
    yield* seed(
      store.transaction(
        store.saveLane("main", {
          ...Lane.activate(synced, number),
          merging: Option.some({ number, prs: [...prs], top, head: pin }),
        }),
      ),
    );
  });

const AMBIGUOUS = "GitHub's record of its label shows another labelling within seconds of it";

describe("point 1: every ask of a merge passes the one screening", () => {
  // N1: a resumed merge whose method GitHub refuses at once asks again only through `mayMerge`.
  it.effect("N1_aResumedMergeAskedAgainAtOnceIsScreened", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    let tripped = false;
    // Inside the step, as a webhook delivered while it runs: the hook runs where Queue is.
    run.onCall = (_, name) =>
      Effect.gen(function* () {
        if (tripped || name !== "merge") return;
        tripped = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
        yield* TestClock.adjust(SEC);
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
      }) as unknown as Effect.Effect<void>;
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt(1, [1], 1, "pr-1-v0");
        yield* run.tick();
        expect(tripped).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // N2: a resumed merge asked again sees the PR become a stack's layer over an unpinned fork.
  it.effect("N2_aResumedMergeAskedAgainSeesThePrBecomeAStacksLayer", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(2);
          s.mergePending = 2;
        }),
      ),
    );
    let stacked = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (stacked || name !== "mergeStatus") return;
        stacked = true;
        const s = run.gh.state;
        s.addForkPr(1);
        s.pr(1).labels = [];
        s.pr(1).stack = Option.some({ number: 10, baseRefName: "main" });
        s.push(1, "pr-1-evil-unpinned");
        s.pr(2).baseRefName = "pr-1";
        s.pr(2).stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.set(10, [1, 2]);
        s.repoMergeMethods = Option.some(["squash"]);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(2, [2], 2, "pr-2-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(stacked).toBe(true);
        expect(run.merged()).not.toContain(1);
        expect(run.gh.state.mergeAsks).toBe(1);
      }),
    );
  });

  // The same for a hold: a resumed merge asked again sees the PR turned into a draft.
  it.effect("aResumedMergeAskedAgainSeesThePrOnHold", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(2);
          s.mergePending = 2;
        }),
      ),
    );
    let held = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (held || name !== "mergeStatus") return;
        held = true;
        run.gh.state.pr(2).isDraft = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(2, [2], 2, "pr-2-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(held).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // The review's M53: the author pushes while the resumed merge is pending: no ask again.
  it.effect("aResumedMergeAskedAgainSeesItsHeadMoved", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(2);
          s.mergePending = 2;
        }),
      ),
    );
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (pushed || name !== "mergeStatus") return;
        pushed = true;
        run.gh.state.push(2, "pr-2-v1");
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(2, [2], 2, "pr-2-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(pushed).toBe(true);
        expect(run.gh.writes("merge").filter(([, head]) => head === "pr-2-v0").length).toBe(1);
      }),
    );
  });

  // The review's M54: unlabelled and labelled again at another head while the resumed merge is
  // pending: the label is on, the pin is not the head merged.
  it.effect("aResumedForkMergeAskedAgainAfterARelabelIsRefused", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.mergePending = 2;
        }),
      ),
    );
    let relabelled = false;
    run.onCall = (_, name) =>
      Effect.gen(function* () {
        if (relabelled || name !== "mergeStatus") return;
        relabelled = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labelTime(1, "labeled");
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* mergingAt(1, [1], 1, "pr-1-v0");
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(relabelled).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // The review's M55: a merge asked again for a PR whose label came off is withheld, and the PR
  // leaves cancelled, never ejected with `failed`.
  it.effect("aMergeWithheldForALabelOffLeavesThePrCancelledNotEjected", () => {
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
        expect(run.labels(1)).not.toContain(FAILED);
        expect(yield* run.kinds(1)).toContain("cancelled");
      }),
    );
  });
});

describe("point 2: the tie tolerates seconds of skew, both ways, and fails closed", () => {
  // N4: the delivery a second late matches a later labelling's time: an unlabelling in the window
  // makes it ambiguous, and nothing merges.
  it.effect("N4_aDeliveryASecondLateNeverMatchesALaterLabelling", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 11 * SEC);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        yield* TestClock.adjust(SEC);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labelTime(1, "labeled");
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(run.lastComment()).toContain(AMBIGUOUS);
      }),
    );
  });

  // A benign skew either way, nothing else on the timeline: the fork is rightly queued and merges.
  for (const skew of [-SEC, SEC, 2 * SEC]) {
    it.effect(`aDeliverySkewedBy${skew / SEC}sIsStillItsLabellings`, () => {
      const run = webhooks(Run.new(new Fake(fork)));
      return against(
        run,
        Effect.gen(function* () {
          yield* TestClock.adjust(10 * SEC);
          run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
          yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC + skew);
          yield* run.drain();
          expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
        }),
      );
    });
  }

  // Skew past the bounds is no match: the fork waits and leaves, told its record was not shown.
  it.effect("aDeliverySkewedPastItsBoundsIsNoMatch", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 13 * SEC);
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // WL3: two deliveries of one time at two heads: neither is taken, and the fork is told why.
  it.effect("WL3_twoDeliveriesOfOneTimeAtTwoHeadsAreNeitherTaken", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const at = yield* run.labelTime(1, "labeled");
        yield* run.labeled(1, "pr-1-v0", TRIGGER, at);
        yield* run.labeled(1, "pr-1-v1", TRIGGER, at);
        expect(yield* (yield* RepoStore).labelHead(1, TRIGGER)).toEqual(Option.some(""));
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.lastComment()).toContain(AMBIGUOUS);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // WL4: the trigger's last event is the decision's, not the timeline's last of any label.
  it.effect("WL4_anotherLabelAddedAfterTheTriggerLeavesThePinStanding", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER, "bug"];
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });
});

describe("point 3: a truncated timeline is never read as a whole one", () => {
  // N3: a same-second unlabel and relabel, then 19 other label events push the trigger's history
  // out of the last 20: the read knows it was cut off, and nothing merges.
  it.effect("N3_aTimelineCutOffInsideThePinsWindowIsAmbiguous", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1", TRIGGER, 10 * SEC);
        for (let i = 0; i < 19; i++) {
          const pr = run.gh.state.pr(1);
          pr.labelEvents = [
            ...pr.labelEvents,
            {
              kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
              label: "size/S",
              at: 11 * SEC + i * SEC,
            },
          ].slice(-20);
        }
        run.gh.state.push(1, "pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // What a fork's author can cause by flooding the timeline (a labeler bot reacting to its title
  // or files): a fork rightly queued waits and leaves. Never a merge.
  it.effect("aFloodOfOtherLabelsMakesAForkWaitNeverMerge", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        const pr = run.gh.state.pr(1);
        for (let i = 0; i < 20; i++) {
          pr.labelEvents = [
            ...pr.labelEvents,
            {
              kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
              label: "bot",
              at: 10 * SEC + i * 100,
            },
          ].slice(-20);
        }
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.lastComment()).toContain(AMBIGUOUS);
      }),
    );
  });
});

describe("point 4: no fork PR loops past a bound without counting as failing", () => {
  // N5: a fork whose GitHub Actions check fails is no prep's to hold: `agent` keeps its meaning.
  it.effect("N5_aForksFailingActionsCheckIsNeverHeldForThePrep", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.actions = true;
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.tryTick();
        const lane = yield* run.lane();
        expect(lane.some(([, st]) => st.startsWith("Held(PrepChecks"))).toBe(false);
      }),
    );
  });

  const behindForkAndAnother = () =>
    webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addForkPr(1);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
          s.addPr(2);
        }),
      ),
    );

  // N6: the author puts back a head the queue rebased, again and again: each counts as a failed
  // try, and the fork is ejected within its bound; the PR behind it merges.
  it.effect("N6_puttingBackARebasedHeadCountsAndEndsInAnEjection", () => {
    const run = behindForkAndAnother();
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
    for (let i = 1; i <= 15; i++) {
      run.at(i * 45 * SEC, (s) => {
        s.push(1, "pr-1-v0");
      });
    }
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 12 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([2]);
      }),
    );
  });

  // N9: a pull ref that never shows the queue's push fails the job at `PULL_REF_WAIT`, as the
  // Rust's does; the fork is ejected within its bound.
  it.effect("N9_aPullRefThatNeverShowsThePushEndsInAnEjection", () => {
    const run = behindForkAndAnother();
    let rebases = 0;
    run.rebase.custom = (job, gh) => {
      if (job.number !== 1) return { result: run.rebase.rebase(job, "leave") };
      rebases += 1;
      const head = `pr-1-r${rebases}`;
      run.rebase.publishedFrom.set(head, "pr-1-v0");
      gh.state.push(1, head);
      gh.state.stalePullRefs.set(1, ["pr-1-v0", 1_000]);
      return { result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } } };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 10 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.merged()).toEqual([2]);
        expect(rebases).toBeLessThanOrEqual(8);
      }),
    );
  });
});

describe("point 5: a GitHub outage does not eject a healthy fork", () => {
  // N11: GitHub's 502s for six minutes: the fork waits as anyone's would, and merges after.
  it.effect("N11_aSixMinuteOutageEjectsNoHealthyFork", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        run.gh.state.checks.set("ci", "Pending");
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        run.gh.state.failingAlways = ["pullRequest"];
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(now, (t) => t >= t0 + 6 * MIN),
          500,
        );
        run.gh.state.failingAlways = [];
        run.gh.state.checks.set("ci", "Passed");
        yield* run.drain();
        expect(run.labels(1)).not.toContain(FAILED);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});

describe("point 6: a defence that cannot be reached fails the step if it is", () => {
  // A fork stack reaching a job's start is a defect: seeded active, its ejection refused, the
  // sync sets it aside, so it never starts; were set-aside broken, the start fails loudly.
  it.effect("aForkStackWhoseEjectionIsRefusedNeverStartsAJob", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addStack(10, [2, 3], [2, 3]);
          s.pr(3).isCrossRepository = true;
          s.refusingLabelsOn = [2, 3];
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const result = yield* run.tryTick();
        expect(result._tag).toBe("Success");
        expect(run.rebase.started).toEqual([]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("point 7: one retry-mark rule, and honest fail-closed cases", () => {
  // N7: a label named as a retry mark, in any case, is no pin, and leaves no row.
  it.effect("N7_aRetryMarkNameInAnyCaseLeavesNoRow", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* run.labeled(1, "pr-1-v0", "RETRY-CHECKS:foo");
        yield* run.labeled(1, "pr-1-v0", TRIGGER);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        const rows = yield* sql<{ label: string }>`SELECT label FROM label_heads`;
        expect(rows.map((r) => r.label)).toEqual([]);
      }),
    );
  });

  it.effect("aTriggerNamedAsARetryMarkInAnyCaseIsAConfigError", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nlabel: Retry-Checks:go\n");
        s.addForkPr(1);
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tryTick();
        expect(Option.getOrElse(run.configError, () => "")).toContain("retry-checks:");
      }),
    );
  });

  // N8, listed: a trigger renamed before the next read: the delivery of the new name is not taken,
  // and the fork is dropped as unpinned; nothing merges.
  it.effect("N8_aTriggerRenamedBeforeTheNextReadDropsTheForkAndMergesNothing", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        run.gh.state.pr(1).labels = [];
        yield* run.tick();
        run.gh.state.config = Option.some("version: 1\nlabel: queue\n");
        yield* TestClock.adjust(SEC);
        run.gh.state.pr(1).labels = ["queue"];
        yield* run.labeled(1, "pr-1-v0", "queue");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // N10, listed: a fork labelled over a day ago, closed while a read ran, reopened: its pin was
  // swept, and it is dropped as unpinned; nothing merges.
  it.effect("N10_aDayOldForkClosedAndReopenedIsDroppedAndMergesNothing", () => {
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
        yield* TestClock.adjust(25 * 60 * MIN);
        run.gh.state.pr(1).state = "CLOSED";
        yield* run.tick();
        run.gh.state.pr(1).state = "OPEN";
        run.gh.state.pr(1).isDraft = false;
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("unpinned");
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});

describe("the review's surviving mutants", () => {
  // M23: a fork held over a day while labeled keeps its pin, and merges once released.
  it.effect("M23_aForkHeldOverADayKeepsItsPin", () => {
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
        yield* TestClock.adjust(25 * 60 * MIN);
        yield* run.tick();
        run.gh.state.pr(1).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });

  // M28: a queued fork taken out and labelled again, both deliveries lost, leaves at the next sync
  // while another runs: not kept until its own job.
  it.effect("M28_aQueuedForkRelabelledUnseenLeavesAtTheNextSync", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
          s.addForkPr(3);
        }),
      ),
    );
    // Off and on again between two reads, both deliveries lost.
    run.at(MIN, (s) => {
      s.pr(3).labels = [];
      return Effect.asVoid(run.labelTime(3, "unlabeled"));
    });
    run.at(MIN + 5 * SEC, (s) => {
      s.pr(3).labels = [TRIGGER];
      return Effect.asVoid(run.labelTime(3, "labeled"));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(3, "pr-3-v0");
        yield* until(run, 5 * MIN);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(3)).toContain("unpinned");
      }),
    );
  });

  // M29: a fresh delivery on a read whose timeline lags: the fork waits, then joins.
  it.effect("M29_aForkOnAReadBehindItsDeliveryWaitsThenJoins", () => {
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
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        const at = yield* run.labelTime(1, "labeled");
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        run.gh.state.lagTimeline(1, 1);
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        const again = yield* run.labelTime(1, "labeled");
        yield* run.labeled(1, "pr-1-v0", TRIGGER, again);
        void at;
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(mergedFrom(run, 1)).toEqual(["pr-1-v0"]);
      }),
    );
  });

  // M31: without webhooks, a timeline whose last event of the trigger is its removal is no
  // labelling, though a lagging read still shows the label.
  it.effect("M31_anUnlabellingIsNoLabellingWithoutWebhooks", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(MIN);
        run.gh.state.freeze(1, 3, "labeled");
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        const pr = run.gh.state.frozen.get(1);
        if (pr !== undefined) pr[0].labelEvents = run.gh.state.pr(1).labelEvents;
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual([]);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // M43: a waiting fork whose sync ejection GitHub refuses is set aside: the PR behind it runs.
  it.effect("M43_aWaitingForkWhoseEjectionIsRefusedIsSetAside", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
          s.addForkPr(2);
          s.pr(2).headRepository = Option.some({
            nameWithOwner: "org/r",
            owner: { kind: "Organization" },
          });
          s.addPr(3);
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(2, "pr-2-v0");
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        run.gh.state.behind.push("pr-2-v0");
        run.gh.state.checksOn.set("pr-2-v0", new Map([["ci", "Failed"]]));
        run.gh.state.refusingLabelsOn = [2];
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        yield* run.alarms(() => run.merged().includes(3), 2_000);
        expect(run.merged()).toEqual([1, 3]);
      }),
    );
  });

  // M52: a fork whose job failed, retargeted and back (a restart), starts no new count.
  it.effect("M52_aRestartStartsNoNewCountForAFork", () => {
    const run = behindRefusingFork();
    run.at(2 * MIN, (s) => s.retarget(1, "release"));
    run.at(3 * MIN, (s) => s.retarget(1, "main"));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, Duration.toMillis(Loop.FORK_JOB_ERRORS_FOR) + 4 * MIN);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // M05: a pin's labelling time is a time.
  it.effect("M05_aPinsLabellingTimeIsANaturalNumber", () =>
    Effect.gen(function* () {
      const run = Run.new(new Fake(fork));
      return yield* against(
        run,
        Effect.gen(function* () {
          const store = yield* RepoStore;
          const good = yield* Effect.exit(
            store.transaction(store.setLabelHead(1, TRIGGER, "x", 1)),
          );
          expect(good._tag).toBe("Success");
          const bad = yield* Effect.exit(
            store.transaction(store.setLabelHead(1, TRIGGER, "x", -1)),
          );
          expect(bad._tag).toBe("Failure");
        }),
      );
    }),
  );

  // M25: an entry from before forks were pinned, its labelling not told apart, leaves.
  it.effect("M25_aLegacyEntryWithNoClearLabellingLeaves", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labelTime(1, "labeled");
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
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("unpinned");
        expect(run.lastComment()).toContain(AMBIGUOUS);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // The unlabeled delivery wakes the queue (kept from the last round's M47).
  it.effect("theUnlabeledDeliveryWakesTheQueue", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.unlabeled(1);
        expect((yield* (yield* QueueStore).wakeups).map((w) => w.key)).toContain(WAKE);
        void Queue;
      }),
    );
  });
});

/** A fork behind its trunk whose fork refuses the queue's push, with a PR behind it. */
function behindRefusingFork(): Run {
  const run = webhooks(
    Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addForkPr(1);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ),
  );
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

describe("this round's own surviving mutants", () => {
  // A timeline whose only event of the trigger is a labelling after the pin's window, or an
  // unlabelling inside it, is no standing: GitHub's record says another thing happened last.
  for (const [name, events] of [
    ["aLabellingAfterThePinsWindowAloneIsNoStanding", [{ kind: "labeled", at: 100 * SEC }]],
    ["anUnlabellingInThePinsWindowAloneIsNoStanding", [{ kind: "unlabeled", at: 10 * SEC }]],
  ] as const) {
    it.effect(name, () => {
      const run = webhooks(Run.new(new Fake(fork)));
      return against(
        run,
        Effect.gen(function* () {
          yield* TestClock.adjust(10 * SEC);
          yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
          run.gh.state.pr(1).labelEvents = events.map((e) => ({ ...e, label: TRIGGER }));
          yield* run.tick();
          yield* TestClock.adjust(PIN_WAIT);
          yield* run.tick();
          expect(run.merged()).toEqual([]);
          expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        }),
      );
    });
  }

  // Without webhooks, a timeline cut off at the trigger's labelling is no labelling to pin.
  it.effect("withoutWebhooksATimelineCutOffAtTheLabellingPinsNothing", () => {
    const run = Run.new(new Fake(fork));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        const pr = run.gh.state.pr(1);
        pr.labelEvents = [
          { kind: "labeled", label: TRIGGER, at: 10 * SEC },
          ...Array.from({ length: 19 }, (_, i) => ({
            kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
            label: "bot",
            at: 10 * SEC + i,
          })),
        ];
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });

  /**
   * A resumed merge of `prs` whose method GitHub refuses while it is pending, `change` made to
   * GitHub then: the ask again goes through `mayMerge`, which refuses it.
   */
  const resumedThen = (
    setup: (s: State) => void,
    prs: ReadonlyArray<number>,
    number: number,
    change: (s: State) => void,
    at: "mergeStatus" | "snapshot" = "mergeStatus",
  ) => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          setup(s);
          s.mergePending = 2;
        }),
      ),
    );
    let switched = false;
    let changed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (!switched && name === "mergeStatus") {
          switched = true;
          run.gh.state.repoMergeMethods = Option.some(["squash"]);
          if (at === "mergeStatus") {
            changed = true;
            change(run.gh.state);
          }
        } else if (switched && !changed && name === at) {
          changed = true;
          change(run.gh.state);
        }
      });
    const top = prs[prs.length - 1] ?? number;
    return against(
      run,
      Effect.gen(function* () {
        yield* mergingAt(number, prs, top, `pr-${top}-v0`);
        yield* run.tryTick();
        yield* run.quiet(500);
        expect(changed).toBe(true);
        // Never asked again at the intent's head; a later job asks for its own, screened anew.
        const head = `pr-${top}-v0`;
        expect(run.gh.writes("merge").filter(([, h]) => h === head).length).toBe(1);
      }),
    );
  };

  it.effect("aResumedMergeAskedAgainSeesThePrClosed", () =>
    resumedThen(
      (s) => s.addPr(2),
      [2],
      2,
      (s) => {
        s.pr(2).state = "CLOSED";
      },
    ),
  );

  it.effect("aResumedMergeAskedAgainSeesItsLabelOff", () =>
    resumedThen(
      (s) => s.addPr(2),
      [2],
      2,
      (s) => {
        s.pr(2).labels = [];
      },
    ),
  );

  it.effect("aResumedMergeAskedAgainSeesItsHeadMovedAfterTheRefusal", () =>
    resumedThen(
      (s) => s.addPr(2),
      [2],
      2,
      (s) => s.push(2, "pr-2-v1"),
      "snapshot",
    ),
  );

  it.effect("aResumedStackMergeAskedAgainSeesALayerJoinTheStack", () =>
    resumedThen(
      (s) => s.addStack(10, [1, 2], [1, 2]),
      [1, 2],
      10,
      (s) => {
        s.addPr(3);
        s.pr(3).baseRefName = "pr-2";
        s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.set(10, [1, 2, 3]);
      },
    ),
  );

  // The job's ask again for a PR put on hold meanwhile: withheld, and the PR is held, not ejected.
  it.effect("aMergeAskedAgainForAPrPutOnHoldIsWithheldAndThePrHeld", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(2);
          s.mergePending = 2;
        }),
      ),
    );
    let held = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (held || name !== "mergeStatus") return;
        held = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
        run.gh.state.pr(2).isDraft = true;
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet(500);
        expect(held).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(1);
        expect(run.labels(2)).not.toContain(FAILED);
        expect(yield* run.lane()).toEqual([[2, "Held(Draft)"]]);
      }),
    );
  });

  // A push to a fork between the job's two reads in one step, to a head its entry never had: a
  // head moved, at once, as any push; only a head the entry had waits for the pull ref.
  it.effect("aPushOfANewHeadInsideTheStepIsAHeadMovedAtOnce", () => {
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
    let reads = -1;
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "leave");
      if (run.rebase.rebases === 1) reads = 0;
      void gh;
      return { result };
    };
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (reads < 0 || name !== "pullHead") return;
        reads += 1;
        // The step's second read of the pull ref: the author pushed between the two.
        if (reads === 2) run.gh.state.push(1, "pr-1-evil");
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* until(run, 5 * MIN);
        expect(yield* run.kinds(1)).toContain("head-moved");
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});
