// The forks re-check of 65b0f401: a test for each of its surviving mutants whose code is still
// here. M30 and M34 were of the fork count's clears on a restart's ejection and a cancel, which
// are gone: a fork's spend goes only with a merge, a new labelling, or the day's sweep.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop, WAKE } from "@mergeloop/queue";
import { FORK_FAILURES, QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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

describe("the re-check's surviving mutants", () => {
  // Kills M02 (readRepo FORK_FAILURES sweep omits >= KEEP_FOR):
  // A PR with FORK_FAILURES temporarily absent from snapshot (unlabeled < 24h) must NOT be swept before KEEP_FOR.
  it.effect("M02_readRepoDoesNotSweepForkFailuresBefore24h", () => {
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
        const q = yield* QueueStore;
        yield* seed(q.noteFailing(FORK_FAILURES, 1, 0));
        yield* TestClock.adjust(23 * HOUR);
        yield* run.tick();
        expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.some(0));
      }),
    );
  });

  // Kills M03 (readRepo omits FORK_FAILURES sweep loop completely):
  // An unlabeled PR's FORK_FAILURES row older than 24h MUST be swept by readRepo.
  it.effect("M03_readRepoSweepsUnlabeledForkFailuresAfter24h", () => {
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
        const q = yield* QueueStore;
        yield* seed(q.noteFailing(FORK_FAILURES, 1, 0));
        yield* TestClock.adjust(25 * HOUR);
        yield* run.tick();
        expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.none());
      }),
    );
  });

  // Kills M09 (pinStanding lo = at - LABEL_QUIET instead of Math.min(last.at, at) - LABEL_QUIET):
  // Unlabel at 9s, relabel at 38s with +2s late skew (at=40s, within LABEL_TIME_LATE):
  // Real code: lo = min(38s, 40s) - 30s = 8s <= U(9s) -> ambiguous!
  // M09: lo = 40s - 30s = 10s > U(9s) -> stands and merges!
  it.effect("M09_lateDeliveryQuietCountsFromEarlierEventTimeNotDeliveryTime", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(40 * SEC);
        run.gh.state.pr(1).labelEvents = [
          { kind: "labeled", label: TRIGGER, at: 5 * SEC },
          { kind: "unlabeled", label: TRIGGER, at: 9 * SEC },
          { kind: "labeled", label: TRIGGER, at: 38 * SEC },
        ];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 40 * SEC); // +2s late skew
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
      }),
    );
  });

  // M11: a fork that failed, unlabeled while it waits, labeled again 6m later: the new labelling
  // starts its spend afresh, and it merges.
  it.effect("M11_aForkLabeledAgainStartsItsSpendAfresh", () => {
    const run = Run.new(
      new Fake((s) => {
        fork(s);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
      }),
    ).withForksLabeled();
    let failCount = 0;
    run.rebase.custom = (job) => {
      failCount += 1;
      if (failCount <= 2) {
        return {
          result: { kind: "error", reason: "transient fork error", agentUnavailable: null },
        };
      }
      return { result: run.rebase.rebase(job, "leave") };
    };
    return against(
      run,
      Effect.gen(function* () {
        // First failure sets FORK_FAILURES at ~0m
        yield* run.alarms(() => failCount === 1, 200);
        yield* run.alarms(Effect.map((yield* QueueStore).forkSpent(1), Option.isSome), 200);
        // Maintainer unlabels while waiting between tries: the spend stays, for this labelling.
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* run.alarms(
          Effect.map(run.lane(), (l) => l.length === 0),
          200,
        );
        expect(Option.isSome(yield* (yield* QueueStore).forkSpent(1))).toBe(true);
        // 6 minutes later, maintainer relabels: 1 more transient error must not eject.
        yield* TestClock.adjust(6 * MIN);
        run.gh.state.pr(1).labels = [TRIGGER];
        const t = yield* run.labelTime(1, "labeled");
        yield* run.labeled(1, "pr-1-v0", TRIGGER, t);
        yield* run.quiet(500);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // Kills M16 (mayMerge passes stale l.headRefOid instead of prHead to ReviewGate.hold):
  // Fork rebased to r1; pullHead shows r1 (matching merge.head), but gh.pullRequest lags and shows v0.
  // ReviewGate approves v0 (stale) but holds r1 -> must be held, NOT merged!
  it.effect("M16_mayMergePassesFreshPrHeadNotStaleGraphqlHeadToReviewGate", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.push(1, "pr-1-r1");
          // Pull request API lags behind pullHead, still reporting pr-1-v0
          s.stale.set(1, ["pr-1-v0", 5]);
        }),
      ),
    );
    run.review = {
      hold: (_stacked, heads) =>
        Effect.succeed(
          heads.some(([, sha]) => sha === "pr-1-r1")
            ? Option.some({ kind: "review_required" as const })
            : Option.none(),
        ),
    };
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
        const accepted = Lane.accept(Lane.activate(synced, 1), 1, "pr-1-r1");
        yield* seed(
          store.transaction(
            store.saveLane("main", {
              ...accepted,
              merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-r1" }),
            }),
          ),
        );
        yield* run.tryTick();
        expect(run.gh.state.mergeAsks).toBe(0);
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Kills M24 (judge omits endForkWait(now.number) after pinRefusal clears):
  // Active fork hits 1 lagging timeline read at 1m, recovers at 1m15s, then hits 1 MORE lagging read at 7m:
  // Real code cleared forkWait on recovery, so at 7m it waits and merges; M24 drops immediately at 7m!
  it.effect("M24_judgeClearsForkWaitOnRecoverySoLaterSingleLagDoesNotDrop", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.checks.set("ci", "Pending");
        }),
      ),
    );
    run.at(1 * MIN, (s) => {
      s.laggingTimelines.set(1, [[], 1]);
    });
    run.at(7 * MIN, (s) => {
      s.laggingTimelines.set(1, [[], 1]);
      s.checks.set("ci", "Passed");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* TestClock.adjust(10 * SEC);
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: 10 * SEC }];
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        yield* until(run, 10 * MIN);
        expect(yield* run.kinds(1)).not.toContain("unpinned");
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // Kills M28 (finish restarted sets forked = true -> ejects same-repo PRs after 5m of restarts):
  // A same-repo PR retargeted repeatedly over 7m must NOT be ejected!
  it.effect("M28_sameRepoPrRestartsOverSixMinutesDoNotEject", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addBranch("dev");
          s.addPr(1);
          s.checks.set("ci", "Pending");
        }),
      ),
    );
    // Retarget at 20s and again at 6m (> FORK_BOUND = 5m): only 3 rebases total; same-repo PR must NOT eject!
    run.at(20 * SEC, (s) => {
      s.retarget(1, "dev");
      return run.webhook();
    });
    run.at(60 * SEC, (s) => {
      s.retarget(1, "main");
      return run.webhook();
    });
    run.at(6 * MIN, (s) => {
      s.retarget(1, "dev");
      return run.webhook();
    });
    run.at(7 * MIN, (s) => {
      s.retarget(1, "main");
      return run.webhook();
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* until(run, 10 * MIN);
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(run.labels(1)).not.toContain(FAILED);
      }),
    );
  });

  // Kills M39 (Queue.labelChanged omits q.armBy(WAKE, now)):
  it.effect("M39_labelChangedArmsWake", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labelChanged([TRIGGER, "old-ml"]);
        expect((yield* (yield* QueueStore).wakeups).map((w) => w.key)).toContain(WAKE);
      }),
    );
  });

  // Kills M40 (Queue.labelChanged clears only names[0], ignoring names[1]):
  it.effect("M40_labelChangedClearsSecondNameToo", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.labeled(1, "pr-1-v0", TRIGGER, 10 * SEC);
        // Trigger is names[1], NOT names[0]!
        yield* run.labelChanged(["other-label", TRIGGER]);
        expect(yield* (yield* RepoStore).labelHead(1, TRIGGER)).toEqual(Option.none());
      }),
    );
  });

  // Kills M20 (resumeMerge topSha branch omits clearFailing(FORK_FAILURES)):
  it.effect("M20_resumeMergeAlreadyLandedClearsForkFailures", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          fork(s);
          s.mergeCommits.set(1, "merge-1");
          s.merged.push(1);
          s.pr(1).state = "MERGED";
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        yield* seed(q.noteFailing(FORK_FAILURES, 1, 0));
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
        yield* run.tick();
        expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.none());
      }),
    );
  });

  // Kills M21 (resumeMerge sha branch omits clearFailing(FORK_FAILURES)):
  it.effect("M21_resumeMergeDirectMergeClearsForkFailures", () => {
    const run = webhooks(Run.new(new Fake(fork)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        yield* seed(q.noteFailing(FORK_FAILURES, 1, 0));
        yield* run.labeled(1, "pr-1-v0");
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
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.none());
      }),
    );
  });

  // Kills M35 (resumeStep omits clearFailing(FORK_FAILURES)):
  it.effect("M35_resumeStepPendingMergeClearsForkFailures", () => {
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
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        yield* seed(q.noteFailing(FORK_FAILURES, 1, 0));
        yield* run.labeled(1, "pr-1-v0");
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
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.none());
      }),
    );
  });

  // Proper unit-test kill for M10 (Review 3's M30: pinRefusal omits !pinnedAt(row, entry)) using 31s gap!
  it.effect("M10_relabelAfter31sGapWithAllDeliveriesMustNotMergeV0ViaPinRefusal", () => {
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
        // Maintainer unlabels at 10s, waits 31s (OUTSIDE LABEL_QUIET = 30s!), author pushes v1,
        // maintainer relabels at 41s (ALL DELIVERED!), author force-pushes v0 back!
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* TestClock.adjust(31 * SEC);
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, "pr-1-v1");
        run.gh.state.push(1, "pr-1-v0");
        yield* run.tick();
        expect(run.merged()).toEqual([]);
      }),
    );
  });

  // Kills M31 (finish omits p.clearFailing(trunk, number)):
  // Same-repo PR hits 1 GitHub 502 outage, then goes on hold (finish(held) MUST clear trunk failure),
  // then 35m later hits 1 more GitHub 502 -> must NOT eject on try #1!
  it.effect("M31_finishHeldClearsTrunkFailureClock", () => {
    const run = webhooks(
      Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checks.set("ci", "Pending");
          s.failNext = ["checks"];
        }),
      ),
    );
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.webhook();
        // Wait for the 1st GitHub 502 to note job_errors("main", 1)
        yield* run.alarms(Effect.map(q.failingSince("main", 1), Option.isSome), 200);
        // Let checks pass and put PR on Draft hold at merging -> finish(held) MUST clear trunk failure!
        run.gh.state.pr(1).isDraft = true;
        run.gh.state.checks.set("ci", "Passed");
        yield* run.alarms(
          Effect.map(run.lane(), (l) => l[0]?.[1] === "Held(Draft)"),
          200,
        );
        expect(yield* q.failingSince("main", 1)).toEqual(Option.none());
      }),
    );
  });
});
