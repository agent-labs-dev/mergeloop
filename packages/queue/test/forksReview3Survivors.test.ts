// The forks re-check of 58fc6e06: a scenario for each mutant its pass left alive (`/tmp/loop-forks3-g4n/survivor-kills.test.ts`), as it wrote them.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const SEC = 1_000;
const MIN = 60_000;
const PIN_WAIT = Duration.toMillis(Loop.PIN_WAIT);
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

function fork(s: State) {
  s.required = ["ci"];
  s.addForkPr(1);
}

function webhooks(run: Run): Run {
  run.config = { ...run.config, webhooks: true };
  return run;
}

describe("distinguishing tests for surviving mutants", () => {
  // Kills M12 (LABEL_TIME_EARLY = 5s): delivery 2s early must NOT match its labelling
  it.effect("M12_delivery2sEarlyDoesNotStand", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 8 * SEC); // -2s early (past LABEL_TIME_EARLY = 1s)
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });

  // Kills M25 (lo = last.at - LABEL_TIME_LATE): L0 at 8s (at=10s, +2s skew), U at 8s (lost), L1 at 11s (lost)
  // Real code: lo = min(11s, 10s) - 2s = 8s <= U(8s) -> ambiguous!
  // M25: lo = 11s - 2s = 9s > U(8s) -> STANDS and MERGES v0!
  it.effect("M25_plus2sSkewWith3sLaterRelabelRejectedByMinLo", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(8 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 8 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC); // +2s late skew (inside LABEL_TIME_LATE)
        run.gh.state.pr(1).labels = [];
        yield* run.labelTime(1, "unlabeled"); // U at 8s (lost)
        yield* TestClock.adjust(3 * SEC); // t = 11s
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labelTime(1, "labeled"); // L1 at 11s (lost, inside until = 11s!)
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });

  // Kills M29 (forkPin queued entry omits standing === "ambiguous"):
  // Held fork whose timeline is flooded with 19 non-trigger events must be dropped by syncLane!
  it.effect("M29_heldForkWithAmbiguousTimelineDroppedInSyncLane", () => {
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
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(Draft)"]]);
        const pr = run.gh.state.pr(1);
        for (let i = 0; i < 19; i++) {
          pr.labelEvents = [
            ...pr.labelEvents,
            {
              kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
              label: "bot",
              at: 11 * SEC + i * SEC,
            },
          ].slice(-20);
        }
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("unpinned");
      }),
    );
  });

  // Kills M30 (pinRefusal omits !pinnedAt(row, entry)):
  // Active fork (or resumed_merge) gets U_now -> wait 3s -> P1 -> L_now(v1) -> P0 (zero loss, zero lag!).
  // label_heads now has (v1, t+3s) which STANDS on the timeline, while entry.heads has [v0]!
  // Without pinnedAt in pinRefusal, v0 MERGES!
  it.effect("M30_relabelAfter3sGapWithAllDeliveriesMustNotMergeV0ViaPinRefusal", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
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
        yield* seed(
          store.transaction(
            store.saveLane("main", {
              ...Lane.activate(synced, 1),
              merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
            }),
          ),
        );
        // Maintainer unlabels at 10s, waits 3s (outside 2s ambiguity window!), author pushes v1,
        // maintainer relabels at 13s (ALL DELIVERED!), author force-pushes v0 back!
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* TestClock.adjust(3 * SEC);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1");
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Kills M41 (mergeAsk first ask skips mayMerge): PR unlabeled during mergeAsk's `branchRules` call
  // (after preMerge already passed!) must be withheld by mayMerge!
  it.effect("M41_unlabelDuringMergeAskBranchRulesWithheldByMayMerge", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    let tripped = false;
    run.onCall = (_, name) =>
      Effect.gen(function* () {
        // Trigger on the branchRules call right before mergeAsk's askMerge (after checks passed)
        if (!tripped && name === "branchRules" && run.gh.state.checksReads > 0) {
          tripped = true;
          run.gh.state.pr(1).labels = [];
          yield* run.unlabeled(1);
        }
      }) as unknown as Effect.Effect<void>;
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.drain();
        expect(tripped).toBe(true);
        expect(run.gh.state.mergeAsks).toBe(0);
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toContain("merge-withheld");
      }),
    );
  });

  // Kills M42 (mergeOutcome case screened omits clearing lane.merging):
  // After merge-withheld, lane.merging MUST be cleared immediately (checked on savedLane).
  it.effect("M42_mergeWithheldClearsLaneMergingImmediately", () => {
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
        // Run until merge-withheld is recorded, BEFORE the next poll cancels the PR!
        yield* run.alarms(
          Effect.map(run.kinds(1), (ks) => ks.includes("merge-withheld")),
          200,
        );
        const lane = Option.getOrThrow(yield* run.savedLane("main"));
        expect(lane.merging).toEqual(Option.none());
      }),
    );
  });

  // Kills M46 (preMerge omits forkBehind): author puts v0 back specifically at mergeAsk (after
  // awaitingChecks passed, > PULL_REF_WAIT after publish) -> preMerge must raise JobFailed (NOT HeadMoved)!
  it.effect("M46_authorPushesV0BackAtMergeAskFailsJobViaPreMergeForkBehind", () => {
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
    let pushedBack = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // Trigger right when `preMerge` runs (after `merging` called `commitMessages` / saved intent)
        if (!pushedBack && name === "commitMessages") {
          pushedBack = true;
          run.gh.state.push(1, "pr-1-v0");
        }
      });
    run.at(MIN, (s) => {
      s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
      return run.webhook();
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.alarms(() => pushedBack, 200);
        yield* run.alarms(() => run.rebase.rebases === 1 && run.merged().length === 0, 20);
        // Step through mergeAsk -> preMerge -> forkBehind must fail with JobFailed (no "head-moved"!)
        yield* run.alarms(
          Effect.map(
            run.kinds(1),
            (ks) => ks.includes("head-moved") || ks.filter((k) => k === "rebasing").length >= 2,
          ),
          200,
        );
        expect(yield* run.kinds(1)).not.toContain("head-moved");
      }),
    );
  });

  // Kills M49 (syncLane dequeued clears failing unconditionally): retargeting to `release` at 2m
  // and back to `main` at 3m must keep `main`'s original `since = 0m` and eject by 6m (not 8m)!
  it.effect("M49_retargetToReleaseAndBackEjectsAtOriginal5mNot8m", () => {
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
    run.rebase.custom = () => ({
      result: { kind: "error", reason: "protected branch hook declined", agentUnavailable: null },
    });
    run.at(2 * MIN, (s) => s.retarget(1, "release"));
    run.at(3 * MIN, (s) => s.retarget(1, "main"));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0");
        yield* run.alarms(
          TestClock.testClockWith((c) =>
            Effect.succeed(c.currentTimeMillisUnsafe() >= 6 * MIN + 30 * SEC),
          ),
          5_000,
        );
        // Must ALREADY be ejected by 6m30s (whereas M49 resets main's clock at 2m/3m -> ejects at 8m+)!
        expect(run.labels(1)).toEqual(["mergeloop:failed"]);
      }),
    );
  });

  // Kills M48 (laneFailed omits isCrossRepository check): a same-repo PR must survive 6 minutes
  // of `JobFailed` (30m JOB_ERRORS_FOR bound, NOT 5m FORK_JOB_ERRORS_FOR)!
  it.effect("M48_sameRepoPrSurvivesSixMinutesOfJobFailed", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
        }),
      ),
    );
    let fail = true;
    run.rebase.custom = (job) =>
      fail
        ? { result: { kind: "error", reason: "sandbox transient error", agentUnavailable: null } }
        : { result: run.rebase.rebase(job, "resolve") };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe() >= 6 * MIN)),
          5_000,
        );
        // Same-repo PR must STILL be queued after 6m of JobFailed (30m bound, not 5m)!
        expect(run.labels(1)).toEqual([TRIGGER]);
        fail = false;
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
    );
  });
});
