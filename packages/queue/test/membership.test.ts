// Who is in the queue, each as a scenario against the queue. Those of them that tested a mechanism since gone (the parks, the re-queue intents,
// the leave state) went with it; these are the behaviours that still hold.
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
import { FAILED, Fake } from "./support/FakeGitHub.ts";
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
/** Two lanes, the first `branchSha` refused for 10 minutes, and every call with its time. */
const rateLimited = () => {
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

/** How many commits that scenario makes whole, played once as the tests are collected. */
const RATE_CHUNK = 10;
const rateCommits = await Effect.runPromise(
  Effect.provide(
    Effect.gen(function* () {
      const [whole] = rateLimited();
      yield* against(whole, Effect.andThen(whole.webhook(), whole.quiet()));
      return whole.commits;
    }),
    TestClock.layer(),
  ),
);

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

  // A retrying ejection woke the tick every second for its whole retry window.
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

  // A re-queue whose label write GitHub refused held every trunk. It holds none: the PR is
  // skipped for the tick, and tried again at the next, for as long as GitHub refuses.
  it.effect("aReQueueGitHubKeepsRefusingJoinsNoLaneAndHoldsNoTrunk", () => {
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
        // Never queued while GitHub shows no trigger on it, and no trunk is held.
        expect([...run.merged()].sort()).toEqual([2]);
        expect(adds.length).toBeGreaterThan(3);
      }),
    );
  });

  // A PR's writes went out of the order its steps decided them in. Its comments still go
  // out in order: one GitHub refuses holds back the PR's later ones.
  it.effect("aPrsCommentsGoOutInTheOrderDecidedWhateverFails", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let failed = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "stickyComment" && String(args[2]).startsWith("Rebased to") && failed < 2) {
          failed += 1;
          run.gh.state.failNext.push("stickyComment");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        const said = run.gh.log
          .filter(([n, pr]) => n === "stickyComment" && pr === 1)
          .map(([, , body]) => String(body));
        const rebased = said.findLastIndex((b) => b.startsWith("Rebased to"));
        const merged = said.findIndex((b) => b.startsWith("Merged as"));
        expect(failed).toBe(2);
        expect(merged).toBeGreaterThan(rebased);
        expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as/);
      }),
    );
  });

  // The tick committed, then wrote the limit apart: an eviction between them lost it. Each test
  // cuts `RATE_CHUNK` of the scenario's commits, one at a time.
  for (let from = 1; from <= rateCommits; from += RATE_CHUNK) {
    const to = Math.min(rateCommits, from + RATE_CHUNK - 1);
    it.effect(`aRateLimitIsCommittedWithTheTickThatMetIt: commits ${from} to ${to}`, () =>
      Effect.gen(function* () {
        for (let at = from; at <= to; at++) {
          const [run, state] = rateLimited();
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
  }

  // A `resume` run made by `resumeMerge` never noted its failure at the bound.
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

  // A 502 from `mergedAs` at the bound let go the intent of a merge that had landed.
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
