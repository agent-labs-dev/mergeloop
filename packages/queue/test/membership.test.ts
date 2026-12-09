// The second re-check's nine bugs, each as a scenario against the queue: every one failed on
// 73ce92c3. Most came from the outbox's rules meeting each other; the membership labels now live
// in the step that owns the PR, and these hold the shape to it.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, WriteOutsideTransaction } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
/** A webhook, as GitHub sends one. */
const wake = Effect.flatMap(Queue, (q) => q.wake);
/** Alarms until the test clock reaches `at`. */
const until = (run: Run, at: () => number) =>
  run.alarms(
    Effect.map(now, (t) => at() >= 0 && t >= at()),
    5_000,
  );
const FAILING_CI = "version: 1\nfix_ci: { enabled: false }\n";
const RELEASE = "version: 1\nbranches: [release]\nfix_ci: { enabled: false }\n";

/** A failed PR, ejected at `old`, whose new head `new-<n>` passed its checks. */
const failedWithNewHead = (s: Fake["state"], n: number) => {
  s.addPr(n);
  s.pr(n).labels = [FAILED];
  s.push(n, `new-${n}`);
};
const retryMarker = (n: number) =>
  Effect.flatMap(RepoStore, (store) =>
    store.transaction(store.setLabelHead(n, `retry-checks:${FAILED}`, "old")),
  );

describe("membership", () => {
  it.effect("aWriteToTheStoreOutsideATransactionFailsTheTest", () => {
    const run = Run.new(new Fake());
    return against(
      run,
      Effect.gen(function* () {
        const exit = yield* Effect.exit((yield* QueueStore).arm("x", 0));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const defect = Option.getOrUndefined(Result.getSuccess(Cause.findDefect(exit.cause)));
          expect(defect).toBeInstanceOf(WriteOutsideTransaction);
        }
      }),
    );
  });

  // Bug 1: a retrying ejection woke the tick every second for its whole retry window.
  it.effect("anEjectionWhoseLabelWriteKeepsFailingReadsTheRepoOnlyAtItsPolls", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    let start = -1;
    const snapshots: Array<number> = [];
    run.onCall = (_, name) =>
      Effect.map(now, (at) => {
        if (name === "removeLabel" && start < 0) {
          start = at;
          run.gh.state.failingAlways = ["removeLabel"];
          run.at(at + 225_000, (s) => {
            s.failingAlways = [];
          });
        }
        if (name === "snapshot") snapshots.push(at);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, () => (start < 0 ? -1 : start + 225_000));
        const during = snapshots.filter((at) => at >= start && at < start + 225_000);
        // A poll a minute: four, and one for good measure.
        expect(during.length).toBeLessThanOrEqual(5);
      }),
    );
  });

  // Bug 2: a re-queue whose label write was given up came back every tick, and held every trunk.
  it.effect("aReQueueGitHubKeepsRefusingHoldsNoTrunkAndIsTriedBoundedTimes", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some(RELEASE);
        failedWithNewHead(s, 1);
        s.addPr(2);
        s.retarget(2, "release");
        s.failingAlways = ["addLabel"];
      }),
    );
    const adds: Array<number> = [];
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "addLabel" && args[1] === 1) adds.push(1);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* retryMarker(1);
        yield* wake;
        yield* until(run, () => 60 * MIN);
        expect(run.merged()).toEqual([2]);
        expect(adds.length).toBeGreaterThan(0);
        expect(adds.length).toBeLessThanOrEqual(3);
      }),
    );
  });

  // Bug 3: a PR retargeted between its ejection and its label write was queued on the new trunk.
  it.effect("aPrRetargetedBeforeItsEjectionIsWrittenIsNotQueuedOnTheOtherTrunk", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some(RELEASE);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    let start = -1;
    run.onCall = (_, name) =>
      Effect.map(now, (at) => {
        if (name === "removeLabel" && start < 0) {
          start = at;
          run.gh.state.failNext.push("removeLabel", "removeLabel");
          run.gh.state.retarget(1, "release");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, () => (start < 0 ? -1 : start + 15 * MIN));
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // Bug 4: a lane syncing while its job ran let in a PR whose re-queue was half written.
  it.effect("aHalfWrittenReQueueIsNotTakenInByARunningLane", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(2);
        s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        s.addPr(1);
        s.pr(1).labels = [FAILED];
      }),
    );
    // #2 runs; then #1, ejected at its head, gets a new one that passes.
    run.at(2 * MIN, (s) => {
      s.push(1, "new-1");
    });
    run.at(12 * MIN, (s) => {
      s.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
    });
    let removals = 0;
    let takenWithFailed = false;
    // Each time the `failed` label is to come off, the PR must not be queued yet. The hook runs
    // in the queue's own fiber, with the store.
    run.onCall = (_, name, args) =>
      (name === "removeLabel" && args[1] === 1 && args[2] === FAILED
        ? Effect.gen(function* () {
            if (removals++ < 5) run.gh.state.failNext.push("removeLabel");
            const events = yield* (yield* RepoStore).events(Option.some(1), 100);
            takenWithFailed ||= events.some((e) => e.kind === "enqueued");
          })
        : Effect.void) as Effect.Effect<void>;
    return against(
      run,
      Effect.gen(function* () {
        yield* Effect.flatMap(RepoStore, (store) =>
          store.transaction(store.setLabelHead(1, `retry-checks:${FAILED}`, "pr-1-v0")),
        );
        yield* wake;
        yield* until(run, () => 30 * MIN);
        expect(removals).toBeGreaterThan(0);
        expect(takenWithFailed).toBe(false);
        expect([...run.merged()].sort()).toEqual([1, 2]);
      }),
    );
  });

  // Bug 5: a PR's writes went out of the order its steps decided them in.
  it.effect("aPrsWritesGoOutInTheOrderDecidedWhateverFails", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let failed = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "stickyComment" && String(args[2]).startsWith("Merged as") && failed < 2) {
          failed += 1;
          run.gh.state.failNext.push("stickyComment");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        const log = run.gh.log.filter(([, pr]) => pr === 1);
        const said = log.map(([n, , a]) => `${n}:${String(a)}`);
        const comment = said.findLastIndex((l) => l.startsWith("stickyComment:Merged as"));
        const removed = said.indexOf(`removeLabel:${TRIGGER}`);
        expect(failed).toBe(2);
        expect(removed).toBeGreaterThan(comment);
      }),
    );
  });

  // Bug 6: a given-up ejection was ignored for ever, without a word, when its label came off and
  // went back between two ticks.
  it.effect("anEjectionGitHubKeepsRefusingIsParkedSaysSoAndALabeledEventLiftsIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failingAlways = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, () => 50 * MIN);
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(run.commentsOn(1).at(-1)).toMatch(/could not/);
        // Parked at its head: not queued again.
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        // A person takes the label off and puts it back between two ticks.
        run.gh.state.failingAlways = [];
        run.gh.state.checks.set("ci", "Passed");
        yield* (yield* Queue).labeled(1, TRIGGER);
        yield* run.alarms(() => run.merged().length > 0, 500);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // Bug 7: the tick committed, then wrote the limit apart: an eviction between them lost it.
  it.effect("aRateLimitIsCommittedWithTheTickThatMetIt", () =>
    Effect.gen(function* () {
      const make = () => {
        const run = Run.new(
          new Fake((s) => {
            s.addBranch("release");
            s.config = Option.some(RELEASE);
            s.addPr(1);
            s.addPr(2);
            s.retarget(2, "release");
          }),
        );
        const state = { limitedAt: -1, calls: [] as Array<readonly [number, number, string]> };
        run.onCall = (_, name) =>
          Effect.map(now, (at) => {
            state.calls.push([at, run.committed, name]);
            if (name === "branchSha" && state.limitedAt < 0) {
              state.limitedAt = at;
              run.gh.state.rateLimitNext = Option.some(["branchSha", at + 10 * MIN]);
            }
          });
        return [run, state] as const;
      };
      const [whole] = make();
      yield* against(whole, Effect.andThen(whole.webhook(), whole.quiet()));
      for (let at = 1; at <= whole.commits; at++) {
        const [run, state] = make();
        run.commitFault = at;
        yield* against(run, Effect.andThen(run.webhook(), run.quiet()));
        // Once a transaction committed after GitHub refused a call, none is made until it lifts.
        const refused = state.calls.findIndex(([, , name]) => name === "branchSha");
        if (refused < 0) continue;
        const committed = state.calls[refused]?.[1] ?? 0;
        const after = state.calls
          .slice(refused + 1)
          .filter(([t, c]) => c > committed && t < state.limitedAt + 10 * MIN);
        expect(after, `commit ${at}`).toEqual([]);
      }
    }),
  );

  // Bug 8: a `resume` run made by `resumeMerge` never noted its failure at the bound.
  it.effect("aResumeRunFromALostRunNotesItsFailureAtItsBound", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 1_000_000;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        // A lane carried over with its merge asked for, and no run: the Rust's after a restart.
        const store = yield* RepoStore;
        const candidate: Lane.Candidate = {
          number: 1,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.none(),
          labeled: [],
        };
        const [synced] = Lane.sync(Lane.emptyLane, [candidate]);
        const lane: Lane.Lane = {
          ...Lane.activate(synced, 1),
          merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
        };
        yield* store.transaction(store.saveLane("main", lane));
        yield* wake;
        const merging = Effect.map(run.savedLane("main"), (l) =>
          Option.exists(l, (lane) => Option.isNone(lane.merging)),
        );
        yield* run.alarms(merging, 3_000);
        expect(yield* now).toBeGreaterThanOrEqual(30 * MIN);
        expect(Option.isSome(yield* (yield* QueueStore).failingSince("main", 1))).toBe(true);
      }),
    );
  });

  // Bug 9: a 502 from `mergedAs` at the bound let go the intent of a merge that had landed.
  it.effect("aTransientFailureAtTheBoundKeepsTheIntentOfAMergeThatLanded", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge") run.gh.state.mergePending = 1_000_000;
      });
    let asked = false;
    let at = 0;
    const clock = () => at;
    const tracked = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        Effect.map(now, (t) => {
          at = t;
        }),
        tracked(n, name, args),
      );
    run.at(20 * MIN, (s) => {
      s.mergeCommits.set(1, "merge-1");
      s.merged.push(1);
      s.trunk = "merge-1";
    });
    const first = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.andThen(
        first(n, name, args),
        Effect.sync(() => {
          // The first `mergedAs` at the bound fails.
          if (name === "mergedAs" && !asked && clock() >= 30 * MIN) {
            asked = true;
            run.gh.state.failNext.push("mergedAs");
          }
        }),
      );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, () => 45 * MIN);
        expect(asked).toBe(true);
        const kinds = yield* run.kinds(1);
        expect(kinds).toContain("merged");
        expect(kinds).not.toContain("merged-outside");
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });
});
