// `crates/mergepatrol/src/queue/loop_tests.rs`, test for test, against the step machine: the
// ones the tracer path passes, in the Rust's order. The rest are declared in
// `loopTests.todo.test.ts`, each with the feature it needs.
import { describe, expect, it } from "@effect/vitest";
import { Hold, Job, Lane, Steps } from "@mergeloop/core";
import { GettingReady, Loop, Pending, type StepFailed } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { test } from "../support/conformance.ts";
import { FAILED, Fake, type State, TRIGGER } from "../support/FakeGitHub.ts";
import { debugState, onHold, REPO, Run, seed } from "../support/Run.ts";

const ms = Duration.toMillis;
const CHECKS_POLL = ms(Loop.CHECKS_POLL);
const CHECKS_MISSING_FOR = ms(Job.CHECKS_MISSING_FOR);
const CHECKS_TIMEOUT = ms(Job.CHECKS_TIMEOUT);
const NO_CHECKS_GRACE = ms(Loop.NO_CHECKS_GRACE);
const PIN_WAIT = ms(Loop.PIN_WAIT);
const MIN = 60_000;
const RELEASE = "version: 1\nbranches: [release]\n";

const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));

const pending = (s: State, head: string) => s.checksOn.set(head, new Map([["ci", "Pending"]]));

/** One PR behind the trunk, whose checks passed. */
/** The trunk moves past the head that was checked: PR `number`'s head is behind it. */
const trunkMoves =
  (to: string, number = 1) =>
  (s: State) => {
    s.behind.push(s.head(number));
    s.trunk = to;
  };

/** A queue with up-to-date paths, on a GitHub as `setup` leaves it. */
const upToDate = (setup: (s: State) => void) =>
  Run.onTheLane(
    new Fake((s) => {
      s.config = Option.some("version: 1\nup_to_date_paths: ['alembic/versions/**']\n");
      setup(s);
    }),
  );

const behindAndGreen = (s: State) => {
  s.addPr(1);
  s.behind.push("pr-1-v0");
};

const prs = (numbers: ReadonlyArray<number>) => (s: State) => {
  s.required = ["ci"];
  for (const n of numbers) s.addPr(n);
};

const sift = (s: State) => {
  s.addPr(1);
  s.required = ["ci", "sift"];
  s.checks.set("sift", "Passed");
};

/** PR 1's published head reports every check but `sift`. With `pr2`, PR 2 is labeled then. */
const renamedSift = (run: Run, pr2: boolean) =>
  run.gh.andThen((s) => {
    s.checksOn.set(
      s.head(1),
      new Map([
        ["ci", "Passed"],
        ["sift-renamed", "Passed"],
      ]),
    );
    if (pr2) s.addPr(2);
  });

const failure = (r: Result.Result<unknown, unknown>): StepFailed => {
  if (Result.isSuccess(r)) throw new Error("the tick passed");
  return r.failure as StepFailed;
};

describe("loop_tests", () => {
  test(
    "aLabeledPrIsRebasedCheckedAndMerged",
    () => Run.new(new Fake((s) => s.addPr(1))),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("job");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(run.gh.state.trunk).toBe("merge-1");
        expect(yield* run.lane()).toEqual([]);
        expect(yield* run.tick()).toBe("idle");
        // Stricter than the Rust's: each status the PR went through is written once.
        expect(run.commentsOn(1)).toEqual([
          "Added to the queue. Waiting in its place.",
          "Rebasing onto `main`.",
          "Rebased to pr-1-r1. Waiting for checks.",
          "Merged as merge-1.",
        ]);
      }),
  );

  test(
    "aGreenPrThatMergesCleanlySkipsTheRebase",
    () => Run.onTheLane(new Fake(behindAndGreen)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(0);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebase-skipped", "merged"]);
      }),
  );

  test(
    "aPrChangingAnUpToDatePathIsRebasedThoughItMergesCleanly",
    () =>
      // #1 and #2 each add a migration. #2 and #3 are behind once #1 merges; #3 adds none.
      Run.onTheLane(
        new Fake((s) => {
          s.config = Option.some(
            "version: 1\nbatch_size: 1\nup_to_date_paths: ['alembic/versions/**']\n",
          );
          for (const n of [1, 2, 3]) s.addPr(n);
          s.addMigrations = [1, 2];
          s.behind = ["pr-2-v0", "pr-3-v0"];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2, 3]);
        expect(yield* run.kinds(2)).toContain("rebasing");
        expect(yield* run.kinds(2)).not.toContain("rebase-skipped");
        expect(yield* run.kinds(3)).toEqual(["enqueued", "rebase-skipped", "merged"]);
      }),
  );

  test(
    "aMatchingPrTheTrunkPassedAfterItsChecksIsRebased",
    () =>
      upToDate((s) => {
        s.addPr(1);
        s.addMigrations = [1];
        s.onCommitMessages = [trunkMoves("outside")];
      }),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases, String(yield* run.kinds(1))).toBe(2);
      }),
  );

  test(
    "aStackWithOneMatchingLayerTheTrunkPassedIsRebased",
    () =>
      upToDate((s) => {
        s.addStack(10, [1, 2], [2]);
        s.addMigrations = [1];
        s.onCommitMessages = [trunkMoves("outside", 2)];
      }),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2]);
        expect(run.rebase.rebases, String(yield* run.kinds(1))).toBe(2);
      }),
  );

  test(
    "aMatchingPrTheTrunkKeepsPassingIsNeverEjectedForIt",
    () =>
      upToDate((s) => {
        s.addPr(1);
        s.addMigrations = [1];
        s.onCommitMessages = ["outside-1", "outside-2", "outside-3"].map((to) => trunkMoves(to));
      }),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged(), String(yield* run.kinds(1))).toEqual([1]);
        expect(run.rebase.rebases).toBe(4);
        expect(yield* run.kinds(1)).not.toContain("ejected");
      }),
  );

  test(
    "aGuardThatKeepsFailingEjectsThePrAndFreesTheLane",
    () =>
      upToDate((s) => {
        s.addPr(1);
        s.addPr(2);
        s.onCommitMessages = [
          (s) => {
            trunkMoves("outside")(s);
            s.failingAlways = ["changesMatching"];
          },
        ];
      }),
    (run) =>
      Effect.gen(function* () {
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust(Loop.JOB_ERRORS_FOR);
          yield* run.tryTick();
        }
        yield* run.drain();
        expect(run.labels(1), String(yield* run.kinds(1))).toEqual([FAILED]);
        expect(run.merged()).toEqual([2]);
      }),
  );

  test(
    "aResumedMergeThatLandedWhileItsPrReadsOpenIsRecordedAsMerged",
    () =>
      upToDate((s) => {
        s.addPr(1);
        s.addMigrations = [1];
      }),
    (run) =>
      Effect.gen(function* () {
        yield* cutShortWhileMerging(run, "merged");
        yield* seed((yield* QueueStore).deleteRun("main"));
        // The read lags behind the merge, whose commit the head is now behind.
        run.gh.state.merged = [];
        run.gh.state.pr(1).state = "OPEN";
        run.gh.state.behind.push(run.gh.state.head(1));
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      }),
  );

  test(
    "aHeldBackMergeDoesNotCountTowardTheTwoMovesThatEject",
    () => {
      const run = upToDate((s) => {
        s.addPr(1);
        s.addMigrations = [1];
        s.onCommitMessages = [trunkMoves("outside-1")];
      });
      // Once more while the rebased head's checks run.
      for (let i = 0; i < 10; i++) {
        run.gh.andThen((s) => {
          if (s.trunk === "outside-1" && !s.behind.includes(s.head(1))) {
            pending(s, s.head(1));
            s.trunk = "outside-2";
          }
        });
      }
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged(), String(yield* run.kinds(1))).toEqual([1]);
      }),
  );

  test(
    "aResumedMergeOfAMatchingPrBehindTheTrunkRebasesFirst",
    () =>
      upToDate((s) => {
        s.addPr(1);
        s.addMigrations = [1];
      }),
    (run) =>
      Effect.gen(function* () {
        yield* cutShortWhileMerging(run, "pending");
        yield* seed((yield* QueueStore).deleteRun("main"));
        trunkMoves("outside")(run.gh.state);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases, String(yield* run.kinds(1))).toBe(2);
      }),
  );

  test(
    "thePrAfterAResumedMergeRunsOnTheSettingsItLanded",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.config = Option.some("version: 1\nbatch_size: 1\n");
          s.addPr(1);
          s.addPr(2);
          s.addMigrations = [2];
          s.behind = ["pr-2-v0"];
          // #1 turns the protection on.
          const protect = (s: State) => {
            s.config = Option.some(
              "version: 1\nbatch_size: 1\nup_to_date_paths: ['alembic/versions/**']\n",
            );
          };
          s.onMerge = Option.some(protect);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* cutShortWhileMerging(run, "pending");
        yield* seed((yield* QueueStore).deleteRun("main"));
        // The resume's tick starts no job: the one it arms at once runs #2.
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(2)).not.toContain("rebase-skipped");
      }),
  );

  test(
    "aForkPrWithMoreFilesThanGitHubListsIsNotTakenToChangeWorkflows",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.strict = true;
          s.addForkPr(1);
          s.behind = ["pr-1-v0"];
          s.cutLists = [1];
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged(), String(yield* run.kinds(1))).toEqual([1]);
      }),
  );

  test(
    "aPrOnAStrictTrunkIsRebasedThoughItMergesCleanly",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          behindAndGreen(s);
          s.strict = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(1);
      }),
  );

  test(
    "aPrWhoseChecksAreStillRunningIsRebased",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          behindAndGreen(s);
          pending(s, "pr-1-v0");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(1);
      }),
  );

  test(
    "aPrWithNoChecksYetIsRebased",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          behindAndGreen(s);
          s.checks.clear();
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.rebase.rebases).toBe(1);
      }),
  );

  test(
    "aMergeGithubRefusesWithoutARebaseRebasesAfterAll",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          behindAndGreen(s);
          s.rejectsOnce.push(1);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(1);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebase-skipped",
          "base-moved",
          "rebasing",
          "published",
          "merged",
        ]);
      }),
  );

  it.effect("anEmptyConfigFileFollowsTheWorkspace", () =>
    Effect.gen(function* () {
      const first = Run.new(
        new Fake((s) => {
          s.config = Option.some("");
          s.addPr(1);
        }),
      );
      yield* Effect.provide(
        Effect.gen(function* () {
          yield* first.drain();
          expect(first.merged(), "the instance's label queues it").toEqual([1]);
        }),
        first.layer,
      );

      const second = Run.new(
        new Fake((s) => {
          s.config = Option.some("");
          s.addPr(1);
        }),
      );
      second.settings = { ...second.settings, label: "queue" };
      yield* Effect.provide(
        Effect.gen(function* () {
          expect(yield* second.tick()).toBe("idle");
          expect(yield* second.lane(), "the PR has the instance's label").toEqual([]);
          expect(second.configError).toEqual(Option.none());
        }),
        second.layer,
      );
    }),
  );

  // The first half of the Rust test: its batching half is `aBatchMergesWithAMethodTheTrunksRulesetAllows`
  // in the todo file, until batches are ported.
  test(
    "aPrMergesWithAMethodTheTrunksRulesetAllows",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.mergeMethods = Option.some(["squash"]);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        expect(run.gh.writes("merge")).toEqual([[1, "pr-1-r1", "squash"]]);
      }),
  );

  test(
    "aPrMergesWithAMethodTheReposSettingsAllow",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.repoMergeMethods = Option.some(["squash"]);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  // productstudioinc/halo#3433: an admin turned off merge commits after the queue read the repo.
  test(
    "aPrWhoseMergeMethodWasTurnedOffMergesWithOneStillAllowed",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        s.repoMergeMethods = Option.some(["squash"]);
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  test(
    "aMergeNoMethodIsAllowedForEjectsThePr",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        s.repoMergeMethods = Option.some([]);
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "theConfigFileSetsTheLabel",
    () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nlabel: ship\n");
          s.addPr(1);
          s.addPr(2);
          s.pr(2).labels = ["ship"];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([2]);
      }),
  );

  test(
    "theQueueLabelsAreCreatedOnce",
    () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nlabel: ship\n");
          s.repoLabels = ["ship:priority"];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        expect(run.gh.state.repoLabels).toEqual(["ship:priority", "ship", "ship:failed"]);
        // Created once each, and the label the repo had never: the fake fails a label created twice.
        expect(
          run.gh.writes("createLabel").map(([spec]) => (spec as { name: string }).name),
        ).toEqual(["ship", "ship:failed"]);
      }),
  );

  test(
    "aConfigFileThatDoesNotParsePausesTheQueue",
    () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nbatchsize: 2\n");
          s.addPr(1);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.kinds(1)).toEqual([]);
        expect(Option.exists(run.configError, (e) => e.includes("batchsize"))).toBe(true);

        run.gh.state.config = Option.some("version: 1\n");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.configError).toEqual(Option.none());
      }),
  );

  test(
    "aMergedPrLosesTheQueueLabels",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).labels = [...s.pr(1).labels, `${TRIGGER}:priority`];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        expect(run.labels(1)).toEqual([]);
      }),
  );

  test(
    "ourOwnPublishIsNotAnAuthorPush",
    // GitHub's PR API shows the old head for a read after we publish.
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.lagReads = 1;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.rebases).toBe(1);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      }),
  );

  test(
    "anAuthorPushWhileChecksRunRebasesAgain",
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        pending(s, s.head(1));
        s.push(1, "author-push");
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.rebases).toBe(2);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "head-moved",
          "rebasing",
          "published",
          "merged",
        ]);
      }),
  );

  test(
    "theTrunkMovingTwiceOutsideTheQueueEjects",
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      for (const n of [1, 2]) {
        run.gh.andThen((s) => {
          pending(s, s.head(1));
          s.trunk = `outside-${n}`;
        });
      }
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "base-moved",
          "rebasing",
          "published",
          "base-moved",
          "ejected",
        ]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* run.lane()).toEqual([]);
      }),
  );

  test(
    "aPrMergedByHandWhileQueuedLeavesWithoutARebase",
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        pending(s, s.head(1));
        s.pr(1).state = "MERGED";
        s.trunk = "merged-by-hand";
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.rebases).toBe(1);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "merged-outside",
        ]);
        expect(yield* run.lane()).toEqual([]);
      }),
  );

  test(
    "aFailedRequiredCheckEjects",
    () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Failed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("required checks failed: ci");
      }),
  );

  test(
    "aRequiredCheckThatNeverFinishesEjectsWithoutAFix",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci", "e2e"];
          s.checks.set("e2e", "Pending");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        expect((yield* now) - start).toBeGreaterThanOrEqual(CHECKS_TIMEOUT);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "checks-read",
          "ejected",
        ]);
        // The exit names the head it judged, and keeps what GitHub listed of its checks.
        const head = run.gh.state.head(1);
        expect(yield* run.exitHeads()).toEqual([[1, head]]);
        const read = yield* run.messages(1, "checks-read");
        expect(read[0]?.startsWith(`${head}: check runs: `)).toBe(true);
        expect(read[0]).toContain("e2e (1, suite 1) in_progress;");
        expect(run.rebase.fixes).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("required checks did not finish within 3 hours: e2e");
      }),
  );

  test(
    "missingChecksOnAPrThatDidNotFollowThePublishSaySo",
    () => {
      const run = Run.onTheLane(new Fake(sift));
      run.gh.andThen((s) => {
        // The branch moved to the published commit, but the PR still shows its old head.
        s.stale.set(1, ["old-head", Number.MAX_SAFE_INTEGER]);
        s.checksOn.set(s.head(1), new Map([["ci", "Passed"]]));
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        const comment = run.lastComment();
        expect(comment).toContain("still shows old-head");
        expect(comment).not.toContain("Does a workflow");
      }),
  );

  test(
    "aPublishedHeadThatStartedNoPullRequestRunSaysSo",
    () => {
      const run = Run.onTheLane(new Fake(sift));
      run.gh.andThen((s) => {
        s.checksOn.set(s.head(1), new Map([["ci", "Passed"]]));
        // Only a push-event run started on the published head.
        s.noPrRuns.push(s.head(1));
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        const comment = run.lastComment();
        expect(comment).toContain("GitHub started no pull_request workflow run on");
        expect(comment).toContain("so its required checks never ran: sift");
        expect(comment).not.toContain("Does a workflow");
      }),
  );

  test(
    "aRequeuedHeadGetsItsOwnMissingChecksClock",
    () => {
      const run = Run.onTheLane(new Fake(sift));
      renamedSift(run, false);
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        // The author pushes and queues it again, and the new head is still without `sift`.
        run.gh.state.push(1, "pr-1-v9");
        run.gh.state.pr(1).labels = [TRIGGER];
        renamedSift(run, false);
        const start = yield* now;
        yield* run.drain();
        expect((yield* now) - start).toBeGreaterThanOrEqual(CHECKS_MISSING_FOR);
        expect((yield* run.exits()).length).toBe(2);
      }),
  );

  test(
    "checksThatStartAgainAsTheMergeIsAskedForAreWaitedOn",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.restartOnMerge = Option.some(["ci", 3]);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).toContain("checks-restarted");
        expect(yield* run.kinds(1)).not.toContain("ejected");
        expect(run.gh.state.mergeAsks).toBe(2);
      }),
  );

  test(
    "aRunOfAnotherWorkflowDoesNotHoldAMerge",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
        }),
      );
      // A deploy waits for an approval on the head; it reports no required check.
      run.gh.andThen((s) => {
        s.otherWorkflows.push(s.head(1));
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        expect((yield* now) - start).toBeLessThan(CHECKS_POLL);
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "aMergeWaitsForAWorkflowRunStillRunningOnTheHead",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
        }),
      );
      // Every required check passed, but a second run of the head's workflows is queued.
      run.gh.andThen((s) => {
        s.queuedWorkflows.push(s.head(1));
      });
      for (let i = 0; i < 3; i++) run.gh.andThen(() => {});
      run.gh.andThen((s) => {
        s.queuedWorkflows = [];
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        expect((yield* now) - start).toBeGreaterThanOrEqual(CHECKS_POLL * 3);
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.mergeAsks).toBe(1);
      }),
  );

  test(
    "aRequiredCheckThatNeverReportsEjectsOnceCiIsDoneNamingIt",
    () => {
      const run = Run.onTheLane(new Fake(sift));
      renamedSift(run, false);
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        const took = (yield* now) - start;
        expect(took).toBeGreaterThanOrEqual(CHECKS_MISSING_FOR);
        expect(took).toBeLessThan(CHECKS_MISSING_FOR + 60_000);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "checks-read",
          "ejected",
        ]);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain(
          "required checks never reported, 30 minutes after every other check finished: sift.",
        );
        expect((yield* run.exits()).at(-1)?.[1]).toBe("ejected");
      }),
  );

  test(
    "aRequiredCheckStillRunningIsWaitedForPastTheMissingBound",
    () => {
      const run = Run.onTheLane(new Fake(sift));
      run.gh.andThen((s) => {
        s.checksOn.set(s.head(1), new Map([["ci", "Pending"]]));
      });
      // `sift` has not reported, but `ci` runs: CI may create `sift` once `ci` is done.
      for (let i = 0; i < CHECKS_MISSING_FOR / CHECKS_POLL + 10; i++) run.gh.andThen(() => {});
      run.gh.andThen((s) => {
        s.checksOn.set(
          s.head(1),
          new Map([
            ["ci", "Passed"],
            ["sift", "Passed"],
          ]),
        );
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        expect((yield* now) - start).toBeGreaterThanOrEqual(CHECKS_MISSING_FOR);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  test(
    "aPrLabeledWhileAnotherWaitsForChecksTakesItsPlaceAtOnce",
    () => Run.onTheLane(new Fake(sift)),
    (run) =>
      Effect.gen(function* () {
        const store = yield* RepoStore;
        // PR 1 waits on `sift`, which it renamed. PR 2 is labeled meanwhile, green.
        renamedSift(run, true);
        for (let i = 0; i < 8; i++) run.gh.andThen(() => {});
        // While PR 1 still runs: PR 2 waits behind it, in the lane the status API reads.
        let seen: ReadonlyArray<readonly [number, string]> = [];
        run.gh.andThen(() =>
          Effect.map(store.lanes, (lanes) => {
            seen = lanes.flatMap((l) =>
              l.lane.entries.map((e) => [e.number, debugState(e.state)] as const),
            );
          }),
        );
        yield* run.tick();
        expect(seen).toEqual([
          [1, "Active"],
          [2, "Waiting"],
        ]);
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        // PR 2 joined while PR 1's job ran, not after it.
        const events = yield* run.events();
        const at = (n: number, kind: string) => events.findIndex(([m, k]) => m === n && k === kind);
        expect(at(2, "enqueued")).toBeGreaterThanOrEqual(0);
        expect(at(2, "enqueued")).toBeLessThan(at(1, "ejected"));
        // Then it runs, and merges.
        yield* run.drain();
        expect(yield* run.kinds(2)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      }),
  );

  test(
    "aPrUnlabeledWhileAnotherRunsLeavesTheQueueAtOnce",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const store = yield* RepoStore;
        run.gh.andThen((s) => {
          pending(s, s.head(1));
          s.pr(2).labels = [];
        });
        for (let i = 0; i < 8; i++) run.gh.andThen(() => {});
        let kinds: ReadonlyArray<string> = [];
        run.gh.andThen((s) =>
          Effect.map(store.events(Option.some(2), 100), (es) => {
            kinds = es.map((e) => e.kind).reverse();
            s.checksOn.set(s.head(1), new Map([["ci", "Passed"]]));
          }),
        );
        yield* run.tick();
        expect(kinds).toEqual(["enqueued", "dequeued"]);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        expect(yield* run.lane()).toEqual([]);
      }),
  );

  test(
    "aRulesetAddedWhileAPrWaitsHoldsItsMerge",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        s.required = ["ci"];
      });
      quickCheckFirst("Passed", 10, run);
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "withoutRequiredChecksAQuickGreenCheckWaitsForTheRest",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
          s.addPr(1);
        }),
      );
      quickCheckFirst("Failed", 3, run);
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
      }),
  );

  test(
    "aFailedRebaseEjects",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.fail = "conflict in a.txt";
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "ejected"]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  // A step here commits a PR's exit with its lane, so no tick of its own leaves an exit without
  // the lane that follows from it. A lane carried over from the Rust can: its tick cut short after
  // the exit, before the save, left the PR in the lane. Both guards of that are checked here, from
  // that state: `merged`'s, as the Rust's test reached it, and `exit_left`'s.
  test(
    "aTickCutShortAfterAMergeRecordsItOnce",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
          // Both merged: #1 by the queue's cut-short tick, #2 outside it, its exit recorded too.
          s.merged.push(1, 2);
          s.mergeCommits.set(1, "merge-1");
          s.mergeCommits.set(2, "merge-2");
          s.trunk = "merge-2";
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const summary = (n: number) => ({ ...Lane.emptyPrSummary, title: `PR ${n}` });
        const candidate = (n: number): Lane.Candidate => ({
          number: n,
          priority: false,
          hold: Option.none(),
          summary: summary(n),
          layers: [],
          pin: Option.none(),
          labeled: [],
        });
        for (const n of [1, 2]) yield* seed(store.record(n, "enqueued", "added to the queue", 0));
        yield* seed(store.record(1, "merged", "merge-1", 1));
        yield* seed(store.recordExit("main", 1, "merged", "merge-1", Option.none(), summary(1), 1));
        yield* seed(store.record(2, "merged-outside", "merge-2", 1));
        yield* seed(
          store.recordExit("main", 2, "merged-outside", "merge-2", Option.none(), summary(2), 1),
        );
        const [synced] = Lane.sync(Lane.emptyLane, [candidate(1), candidate(2)]);
        yield* seed(
          store.saveLane("main", {
            ...Lane.activate(synced, 1),
            merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
          }),
        );
        // The next tick sees the merge through and #2 leave, recording neither exit again.
        yield* run.tick();
        expect(yield* run.exits()).toEqual([
          [1, "merged", "PR 1"],
          [2, "merged-outside", "PR 2"],
        ]);
        expect(yield* run.lane()).toEqual([]);
        expect(run.gh.writes("merge")).toEqual([]);
      }),
  );

  test(
    "aGithubOutageKeepsThePrInItsPlace",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.outage = 1;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const err = failure(yield* run.tryTick());
        expect(Loop.describe(err.failure as Loop.LoopError)).toContain("502");
        expect(yield* run.lane()).toEqual([[1, "Active"]]);
        expect(run.labels(1)).toEqual([TRIGGER]);

        expect(yield* run.tick()).toBe("job");
        expect(run.merged()).toEqual([1]);
        expect((yield* run.exits()).length).toBe(1);
      }),
  );

  test(
    "aPrQueuedAgainGetsANewWindowForErrors",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.outage = 1;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        run.gh.state.pr(1).labels = [];
        yield* run.tick();
        yield* TestClock.adjust(Loop.JOB_ERRORS_FOR);
        run.gh.state.pr(1).labels = [TRIGGER];
        run.gh.state.outage = 1;
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        expect(yield* run.lane()).toEqual([[1, "Active"]]);
      }),
  );

  test(
    "aPrWhoseJobKeepsFailingIsEjected",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.outage = Number.MAX_SAFE_INTEGER;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        yield* TestClock.adjust(ms(Loop.JOB_ERRORS_FOR) - 1000);
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        yield* TestClock.adjust(1000);
        expect(yield* run.tick()).toBe("job");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "ejected"]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aProviderOutOfCreditIsNotThePrsFault",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.unavailable = "claude: Credit balance is too low";
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        const err = failure(yield* run.tryTick()).failure as Loop.LoopError;
        expect(err._tag === "JobFailed" && err.agentUnavailable !== null).toBe(true);
        expect(yield* run.lane()).toEqual([[1, "Active"]]);
        expect(run.labels(1)).toEqual([TRIGGER]);

        yield* TestClock.adjust(Loop.JOB_ERRORS_FOR);
        expect(yield* run.tick()).toBe("job");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "rebasing", "ejected"]);
        const why = yield* run.messages(1, "ejected");
        expect(why.length).toBe(1);
        expect(why[0]).toContain("Credit balance is too low");
        expect(why[0]).toContain("Nothing in the PR is at fault");
      }),
  );

  test(
    "theHistoryKeepsEachPrThatLeavesTheQueue",
    () =>
      Run.new(
        new Fake((s) => {
          for (const n of [1, 2, 3]) s.addPr(n);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        run.rebase.fail = "conflict";
        yield* run.tick();
        run.gh.state.pr(3).labels = [];
        yield* run.tick();
        expect(yield* run.exits()).toEqual([
          [1, "merged", "PR 1"],
          [2, "ejected", "PR 2"],
          [3, "dequeued", "PR 3"],
        ]);
      }),
  );

  test(
    "removingTheLabelCancelsTheJob",
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        pending(s, s.head(1));
        s.pr(1).labels = [];
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("cancelled");
        expect(run.gh.state.merges).toBe(0);
        expect(yield* run.lane()).toEqual([]);
      }),
  );

  test(
    "theCommentOfACancelledJobSaysItLeftTheQueue",
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        pending(s, s.head(1));
        s.pr(1).labels = [];
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("cancelled");
        expect(
          run.lastComment().startsWith("Left the queue: the `mergeloop` label was removed."),
        ).toBe(true);
      }),
  );

  test("aHeldPrWhoseLabelComesOffSaysItLeftTheQueue", heldForReview, (run) =>
    Effect.gen(function* () {
      yield* run.tick();
      expect(run.lastComment().startsWith("On hold: waiting for a required review")).toBe(true);
      run.gh.state.pr(1).labels = [];
      yield* run.tick();
      expect((yield* run.kinds(1)).at(-1)).toBe("dequeued");
      expect(
        run.lastComment().startsWith("Left the queue: the `mergeloop` label was removed."),
      ).toBe(true);
    }),
  );

  test("aHeldPrMergedOutsideMergeloopSaysSo", heldForReview, (run) =>
    Effect.gen(function* () {
      yield* run.tick();
      const s = run.gh.state;
      s.pr(1).state = "MERGED";
      s.merged.push(1);
      s.mergeCommits.set(1, "abc123");
      yield* run.tick();
      expect(run.lastComment()).toBe("Merged outside MergeLoop as abc123.");
      expect((yield* run.kinds(1)).at(-1)).toBe("merged-outside");
    }),
  );

  test(
    "aPrClosedWhileItsJobRunsSaysItLeftTheQueue",
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      run.gh.andThen((s) => {
        pending(s, s.head(1));
        s.pr(1).state = "CLOSED";
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("dequeued");
        expect(run.lastComment()).toBe("Left the queue: it was closed.");
      }),
  );

  test(
    "aDismissedApprovalHoldsThePrInItsPlace",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
        }),
      );
      run.gh.andThen((s) => {
        s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("held");
        // The held PR keeps its place, and the next one runs.
        expect(yield* run.tick()).toBe("job");
        expect((yield* run.kinds(2)).at(-1)).toBe("merged");
        expect(yield* run.lane()).toEqual([[1, "Held(ReviewRequired)"]]);
      }),
  );

  test(
    "aPrThatNeedsAReviewIsHeldAndSaysSoUntilApproved",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);
        expect(run.lastComment()).toContain("On hold: waiting for a required review");
        // Each tick after says nothing new.
        yield* run.tick();
        expect(run.gh.state.comments.length).toBe(1);

        run.gh.state.pr(1).reviewDecision = Option.some("APPROVED");
        expect(yield* run.tick()).toBe("job");
        expect((yield* run.kinds(1)).slice(2, 4)).toEqual(["released", "rebasing"]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "withNoChecksAtAllItWaitsTheGraceThenMerges",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.checks.clear();
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        expect((yield* now) - start).toBeGreaterThanOrEqual(NO_CHECKS_GRACE);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  test(
    "queuedPrsMergeOneAfterTheOther",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("job");
        expect(run.gh.state.trunk).toBe("merge-1");
        expect(yield* run.tick()).toBe("job");
        expect(run.gh.state.trunk).toBe("merge-2");
        expect(yield* run.tick()).toBe("idle");
      }),
  );

  test(
    "aStrictTrunkMergesOnePrAtATime",
    () => {
      const run = Run.new(
        new Fake((s) => {
          prs([1, 2])(s);
          s.strict = true;
        }),
      );
      run.settings = { ...run.settings, batch_size: 8 };
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2]);
        expect(run.rebase.rebases).toBe(2);
        expect(run.gh.state.drafts).toEqual([]);
      }),
  );

  // In the Rust a restart loses the job, and `resume_merge` sees the merge through. Here a restart
  // keeps the run, and its step is replayed: the replay finds the merge landed, and asks no more.
  // `resume_merge` is reached when the run is lost with a merge recorded: a job that failed.
  test(
    "aMergeThatLandsDuringARestartIsSeenThrough",
    () => Run.new(new Fake((s) => s.addPr(1))),
    (run) =>
      Effect.gen(function* () {
        yield* cutShortWhileMerging(run, "merged");
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(yield* run.exits()).toEqual([[1, "merged", "PR 1"]]);
        expect(run.labels(1)).toEqual([]);
        expect(run.gh.state.comments.at(-1)).toEqual([1, "Merged as merge-1."]);
        expect(yield* run.lane()).toEqual([]);
        expect(run.gh.writes("merge").length).toBe(1);

        // The run lost: the merge landed, and its answer failed, so the job failed with it.
        const lost = Run.new(new Fake((s) => s.addPr(1)));
        yield* Effect.provide(
          Effect.gen(function* () {
            lost.gh.state.mergeFails = Option.some("after");
            expect(Result.isFailure(yield* lost.tryTick())).toBe(true);
            expect(yield* lost.lane()).toEqual([[1, "Active"]]);
            yield* lost.tick();
            expect(yield* lost.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
            expect(yield* lost.exits()).toEqual([[1, "merged", "PR 1"]]);
            expect(lost.gh.writes("merge").length).toBe(1);
            expect(yield* lost.lane()).toEqual([]);
          }),
          lost.layer,
        );
      }),
  );

  test(
    "aMergeStillPendingAfterARestartIsWaitedFor",
    () => Run.new(new Fake((s) => s.addPr(1))),
    (run) =>
      Effect.gen(function* () {
        yield* cutShortWhileMerging(run, "pending");
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.merges).toBe(1);
        // Not rebased again.
        expect(run.rebase.rebases).toBe(1);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        // The replay asked for it again: the first ask never got through.
        expect(run.gh.writes("merge").length).toBe(2);

        // The run lost: GitHub refused the ask with a 502, and the job failed with it.
        const lost = Run.new(new Fake((s) => s.addPr(1)));
        yield* Effect.provide(
          Effect.gen(function* () {
            lost.gh.state.mergeFails = Option.some("before");
            expect(Result.isFailure(yield* lost.tryTick())).toBe(true);
            yield* lost.tick();
            expect(lost.merged()).toEqual([1]);
            expect(lost.gh.state.merges).toBe(1);
            expect(lost.rebase.rebases).toBe(1);
            expect(lost.gh.writes("merge").length).toBe(2);
            expect(yield* lost.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
          }),
          lost.layer,
        );
      }),
  );

  test(
    "aPrIntoAnotherBranchIsMergedIntoIt",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.retarget(1, "release");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("job");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(run.gh.state.branches.get("release")).toBe("merge-1");
        expect(run.gh.state.trunk).toBe("trunk-0");
        // Drained, the lane into `release` goes; the default branch's stays.
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.laneInto("release")).toEqual(Option.none());
        expect(yield* run.laneInto("main")).toEqual(Option.some([]));
      }),
  );

  test(
    "eachBranchHasItsOwnQueueAndTheyTakeTurns",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          for (const n of [1, 2, 3]) s.addPr(n);
          s.retarget(3, "release");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // One job in each lane a tick: `release` does not wait for all of `main`.
        expect(yield* run.tick()).toBe("job");
        expect(run.merged()).toEqual([1, 3]);
        expect(yield* run.laneInto("main")).toEqual(Option.some([2]));
        yield* run.drain();
        expect(run.merged()).toEqual([1, 3, 2]);
        expect(run.gh.state.trunk).toBe("merge-2");
        expect(run.gh.state.branches.get("release")).toBe("merge-3");
      }),
  );

  test(
    "aRetargetedPrLeavesItsQueueForItsNewBranch",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
        run.gh.state.retarget(1, "release");
        run.gh.state.pr(1).isDraft = false;
        yield* run.drain();
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "held",
          "dequeued",
          "enqueued",
          "rebasing",
          "published",
          "merged",
        ]);
        expect((yield* run.exits()).map(([, o]) => o)).toEqual(["dequeued", "merged"]);
        expect(run.gh.state.branches.get("release")).toBe("merge-1");
      }),
  );

  test(
    "aPrRetargetedWhileItsChecksRunIsNotMergedIntoItsOldBranch",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.checks.set("ci", "Pending");
        }),
      );
      run.gh.andThen((s) => s.retarget(1, "release"));
      run.gh.andThen((s) => {
        s.checks.set("ci", "Passed");
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.gh.state.trunk).toBe("trunk-0");
        expect(run.gh.state.branches.get("release")).toBe("merge-1");
        expect(yield* run.kinds(1)).toContain("restarted");
      }),
  );

  test(
    "thePrsOfADeletedBranchLeaveItsQueue",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.retarget(1, "release");
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.some([1]));
        // Deleting a branch closes the PRs into it.
        run.gh.state.branches.delete("release");
        const pr = run.gh.state.pr(1);
        pr.state = "CLOSED";
        // A closed PR is not among the open ones the snapshot reads.
        pr.labels = [];
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.exits()).toEqual([[1, "dequeued", "PR 1"]]);
        expect(yield* run.laneInto("release")).toEqual(Option.none());
      }),
  );

  test(
    "aPrIntoABranchWithoutAQueueIsHeld",
    // A PR stacked by hand on another PR's branch.
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("feat/a");
          s.addPr(1);
          s.retarget(1, "feat/a");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);
        expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
        expect(yield* run.laneInto("feat/a")).toEqual(Option.none());
        expect(run.gh.state.branches.get("feat/a")).toBe("feat/a-0");
        // Once it targets a branch with a queue, it merges there.
        run.gh.state.retarget(1, "main");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.trunk).toBe("merge-1");
      }),
  );

  test(
    "thePrsOfABranchTakenOffTheListAreHeld",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.retarget(1, "release");
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.some([1]));
        run.gh.state.config = Option.none();
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.none());
        // The default branch's lane ran first, before `release` let the PR go.
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
        expect(yield* run.kinds(1)).toEqual(["enqueued", "held", "dequeued", "enqueued", "held"]);
      }),
  );

  test(
    "aSyncThatFailsPartwayWhileAPrRunsIsDoneAgainWhole",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.checks.set("ci", "Pending");
        }),
      );
      // PR 2 is labeled as a draft: it joins, held, and its comment fails the first time.
      run.gh.andThen((s) => {
        s.addPr(2);
        s.pr(2).isDraft = true;
        s.failingComments = 1;
      });
      for (let i = 0; i < 12; i++) run.gh.andThen(() => {});
      run.gh.andThen((s) => {
        s.checks.set("ci", "Passed");
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        expect(run.commentsOn(2)).toEqual([onHold({ kind: "draft" })]);
        const lane = yield* run.savedLane("main");
        expect(
          Option.map(lane, (l) => l.entries.map((e) => [e.number, debugState(e.state)])),
        ).toEqual(Option.some([[2, "Held(Draft)"]]));
      }),
  );

  test(
    "aRequiredCheckWhoseWorkflowIsQueuedIsWaitedForPastTheMissingBound",
    () => {
      const run = Run.onTheLane(new Fake(sift));
      // `ci` passed, and the workflow that runs `sift` waits in its concurrency group.
      run.gh.andThen((s) => {
        s.checksOn.set(s.head(1), new Map([["ci", "Passed"]]));
        s.queuedWorkflows.push(s.head(1));
      });
      for (let i = 0; i < CHECKS_MISSING_FOR / CHECKS_POLL + 10; i++) run.gh.andThen(() => {});
      run.gh.andThen((s) => {
        s.queuedWorkflows = [];
        s.checksOn.set(
          s.head(1),
          new Map([
            ["ci", "Passed"],
            ["sift", "Passed"],
          ]),
        );
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        const start = yield* now;
        yield* run.tick();
        expect((yield* now) - start).toBeGreaterThanOrEqual(CHECKS_MISSING_FOR);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  it.effect("failedChecksRetryOnlyADifferentHeadCiFinishedOnWithRetainedIntent", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string | undefined, string, string, "Passed" | "Failed" | "Pending", boolean]
      > = [
        ["old", "new", FAILED, "Passed", true],
        ["same", "same", FAILED, "Passed", false],
        [undefined, "new", FAILED, "Passed", false],
        ["", "new", FAILED, "Passed", false],
        ["old", "new", FAILED, "Failed", false],
        ["old", "new", FAILED, "Pending", false],
        ["old", "new", "manual-hold", "Passed", false],
      ];
      for (const [oldHead, currentHead, label, check, retry] of cases) {
        const run = Run.new(
          new Fake((s) => {
            s.addPr(1);
            s.pr(1).labels = [label];
            s.push(1, currentHead);
            s.required = ["ci", "heavy"];
            s.checks.set("ci", check);
            s.checks.set("preview", "Pending");
          }),
        );
        const what = `${oldHead} -> ${currentHead}, ${label}, ${check}`;
        yield* Effect.provide(
          Effect.gen(function* () {
            if (oldHead !== undefined) {
              yield* seed((yield* RepoStore).setLabelHead(1, `retry-checks:${FAILED}`, oldHead));
            }
            // Queued again, it joins on this tick, as the Rust's read did.
            yield* run.tick();
            // The tick then runs its job, which waits for `heavy` until it is ejected again.
            const kinds = yield* run.kinds(1);
            expect(kinds.includes("requeued"), what).toBe(retry);
            expect(kinds.includes("enqueued"), what).toBe(retry);
            if (retry) expect(run.gh.writes("addLabel")[0], what).toEqual([1, TRIGGER]);
            else expect(run.labels(1), what).toEqual([label]);
          }),
          run.layer,
        );
      }
    }),
  );

  test(
    "anEjectedPrWaitsForItsNewHeadsWorkflowsToFinish",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).labels = [FAILED];
          // The Rust's fake set the PR's head alone; the re-queue reads the branch's, as a push
          // moves both.
          s.push(1, "new");
          s.required = ["ci", "heavy"];
          s.checks.set("ci", "Passed");
          s.queuedWorkflows.push("new");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, `retry-checks:${FAILED}`, "old"));
        yield* run.tick();
        expect(run.labels(1)).not.toContain(TRIGGER);
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
  );
  // Stacks: `loop_tests.rs`'s tests of a stack as one unit of the queue.

  test(
    "missingChecksAreNotBlamedOnAnotherLayersStaleHead",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.required = ["ci", "sift"];
          s.checks.set("sift", "Passed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.gh.andThen((s) => {
          // The lower layer followed the publish, without `sift`.
          s.checksOn.set(s.head(1), new Map([["ci", "Passed"]]));
          // The upper layer's PR lags, but every check ran on its published head.
          s.stale.set(2, ["old-upper-head", Number.MAX_SAFE_INTEGER]);
        });
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        const comment = run.lastComment();
        expect(comment).toContain("sift");
        expect(comment).not.toContain("old-upper-head");
      }),
  );

  test(
    "aPrThatLeftBeforeIsEjectedAgainBeforeItJoins",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.fail = "conflict";
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        // Labeled again, now in a stack with a PR from a fork: ejected before it joins.
        run.gh.state.addStack(10, [1, 2], [1]);
        run.gh.state.pr(2).isCrossRepository = true;
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        const of1 = (yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o);
        expect(of1).toEqual(["ejected", "ejected"]);
      }),
  );

  test(
    "aStackThatMergesDuringARestartIsSeenThrough",
    () => Run.new(new Fake((s) => s.addStack(10, [1, 2], [2]))),
    (run) =>
      Effect.gen(function* () {
        yield* cutShortWhileMerging(run, "merged");
        yield* run.tick();
        for (const n of [1, 2]) {
          expect(yield* run.kinds(n)).toEqual(["enqueued", "rebasing", "published", "merged"]);
          expect(run.labels(n)).toEqual([]);
        }
        expect(yield* run.lane()).toEqual([]);
      }),
  );

  test(
    "labelingOneLayerQueuesItsStackWhichMergesAllAtOnce",
    () => Run.new(new Fake((s) => s.addStack(10, [1, 2, 3], [2]))),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("job");
        expect(run.merged()).toEqual([1, 2, 3]);
        expect(run.gh.state.merges).toBe(1);
        expect(run.gh.state.tree(run.gh.state.trunk)).toBe("t-1-2-3");
        for (const n of [1, 2, 3]) {
          expect(yield* run.kinds(n)).toEqual(["enqueued", "rebasing", "published", "merged"]);
          expect(run.labels(n)).toEqual([]);
        }
        expect(yield* run.lane()).toEqual([]);
      }),
  );

  test(
    "aStackWaitsWhileAnyLayerIsNotReady",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 1, hold: Draft })"]]);
        expect(run.commentsOn(2).some((c) => c.startsWith("On hold: #1 is not ready"))).toBe(true);
        run.gh.state.pr(1).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
      }),
  );

  test(
    "aPushToALowerLayerWhileChecksRunRebasesTheStackAgain",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          s.required = ["ci"];
          s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // Layer 1's checks, then layer 2's, when its author pushes to layer 1.
        run.gh.andThen(() => {});
        run.gh.andThen((s) => s.push(1, "pr-1-v1"));
        yield* run.tick();
        expect(run.rebase.rebases).toBe(2);
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(1)).toContain("head-moved");
      }),
  );

  test(
    "aStackThatGainsAPrWhileItRunsRunsAgainWhole",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          s.required = ["ci"];
          s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // While the checks of layer 2 run, its author stacks 3 on top.
        run.gh.andThen(() => {});
        run.gh.andThen((s) => {
          s.addPr(3);
          const pr = s.pr(3);
          pr.labels = [];
          pr.baseRefName = "pr-2";
          pr.stack = Option.some({ number: 10, baseRefName: "main" });
          s.stacks.get(10)?.push(3);
          s.checksOn.delete("pr-2-r1");
        });
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).at(-1)).toBe("restarted");
        expect(yield* run.lane()).toEqual([[10, "Waiting"]]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2, 3]);
        expect(run.gh.state.merges).toBe(1);
      }),
  );

  test(
    "aStackWithAPrFromAForkIsEjected",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1]);
          s.pr(2).isCrossRepository = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aStackLayerGetsItsOwnMissingCheckClock",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          s.required = ["ci", "sift"];
          s.checks.set("sift", "Passed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // Layer 1 misses `sift` while layer 2's `ci` runs. At minute 29, layer 1 reports `sift`
        // just as layer 2 finishes `ci` without it: layer 2's 30 minutes start only then.
        const start = yield* now;
        const handover = 29 * MIN;
        const polls = (2 * (handover + CHECKS_MISSING_FOR)) / CHECKS_POLL + 40;
        for (let i = 0; i < polls; i++) {
          run.gh.andThen((s) =>
            Effect.map(now, (t) => {
              const before = t - start < handover;
              const lower = before
                ? new Map([["ci", "Passed" as const]])
                : new Map([
                    ["ci", "Passed" as const],
                    ["sift", "Passed" as const],
                  ]);
              const upper = new Map([["ci", before ? ("Pending" as const) : ("Passed" as const)]]);
              s.checksOn.set(s.head(1), lower);
              s.checksOn.set(s.head(2), upper);
            }),
          );
        }
        yield* run.tick();
        const elapsed = (yield* now) - start;
        expect(elapsed).toBeGreaterThanOrEqual(handover + CHECKS_MISSING_FOR);
        expect(elapsed).toBeLessThan(handover + CHECKS_MISSING_FOR + MIN);
        expect((yield* run.kinds(2)).at(-1)).toBe("ejected");
        expect(run.lastComment()).toContain("finished: sift.");
      }),
  );

  test(
    "aStackPutsTheLabelOnEveryLayerAndLeavesWhenAPersonTakesOneOff",
    // Queued again by hand after an ejection: the stale `failed` goes from every layer.
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          for (const n of [1, 2]) s.pr(n).labels = [...s.pr(n).labels, FAILED];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const read = yield* readRepoNow();
        expect(run.labels(1)).toContain(TRIGGER);
        expect(run.labels(1)).not.toContain(FAILED);
        expect(run.labels(2)).not.toContain(FAILED);
        expect(read.units[0]?.layers.every((pr) => pr.labels.includes(TRIGGER))).toBe(true);

        // A lane saved before the queue kept which layers were labeled reads as no removal.
        for (const [saved, leaves] of [
          [[], false],
          [[1, 2], true],
        ] as const) {
          const other = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
          yield* Effect.provide(
            Effect.gen(function* () {
              const [lane] = Lane.sync(Lane.emptyLane, [
                {
                  number: 10,
                  priority: false,
                  hold: Option.none(),
                  summary: Lane.emptyPrSummary,
                  layers: [1, 2],
                  pin: Option.none(),
                  labeled: saved,
                },
              ]);
              const store = yield* RepoStore;
              yield* seed(store.transaction(store.saveLane("main", lane)));
              const read = yield* readRepoNow();
              expect(read.units.length === 0, `${saved}`).toBe(leaves);
              expect(other.labels(2).includes(TRIGGER), `${saved}`).toBe(!leaves);
              expect(other.labels(1).includes(TRIGGER), `${saved}`).toBe(!leaves);
            }),
            other.layer,
          );
        }
      }),
  );

  test(
    "aLabelTakenOffARunningStacksLayerKeepsTheStackOut",
    () => Run.onTheLane(new Fake((s) => s.addStack(10, [1, 2], [1, 2]))),
    (run) =>
      Effect.gen(function* () {
        run.gh.andThen((s) => {
          s.checksOn.set(s.head(1), new Map([["ci", "Pending"]]));
          s.pr(1).labels = [];
        });
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("cancelled");
        run.gh.state.checksOn.clear();
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged(), "nobody put the label back").toEqual([]);
        expect(yield* run.lane()).toEqual([]);
        expect(run.labels(2)).not.toContain(TRIGGER);
      }),
  );

  test(
    "aStackWithAForkLayerGetsNoLabelOnIt",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          s.pr(1).isCrossRepository = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* readRepoNow();
        expect(run.labels(1)).not.toContain(TRIGGER);
      }),
  );
  // Forks: `loop_tests.rs`'s tests of a PR from a fork.

  test(
    "aGreenForkPrBehindTheTrunkNeedsNoEditsByMaintainers",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.pr(1).maintainerCanModify = false;
          s.behind.push("pr-1-v0");
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(0);
      }),
  );

  test(
    "aPrEjectedWhileTheLaneSyncsKeepsTheCommentThatSaysWhy",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(ReviewRequired)"]]);
        run.gh.state.push(1, "untrusted");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("dequeued");
        expect(run.commentsOn(1).at(-1)).toContain("Dequeued: new commits were pushed");
      }),
  );

  test(
    "aForkPrIsRebasedCheckedAndMerged",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          // The PR API lags behind the queue's own publish to the fork.
          s.lagReads = 2;
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      }),
  );

  test(
    "aPushToAForkPrAfterItWasQueuedTakesItOutOfTheQueue",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.checks.set("ci", "Pending");
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        run.gh.andThen((s) => s.push(1, "untrusted"));
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).slice(3)).toEqual(["pushed", "dequeued"]);
        expect(run.labels(1)).toEqual([]);
        expect(run.lastComment()).toContain("Dequeued: new commits were pushed");
        expect((yield* run.exits()).some(([n, o]) => n === 1 && o === "dequeued")).toBe(true);
      }),
  );

  test(
    "aForkPrPushedToSinceItsLabelWentOnIsNotQueued",
    () => withWebhooks(Run.new(new Fake(forkPr))),
    (run) =>
      Effect.gen(function* () {
        yield* pinned("what-the-maintainer-saw");
        // The pull ref may only lag behind the label: it waits a while first.
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.kinds(1)).toEqual([]);
        yield* TestClock.adjust(PIN_WAIT);
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.kinds(1)).toEqual(["pushed"]);
        expect(run.labels(1)).toEqual([]);
        expect(run.merged()).toEqual([]);
      }),
  );

  test(
    "aForkPrGoesByItsPullRefWhichThePrLagsBehind",
    () =>
      withWebhooks(
        Run.new(
          new Fake((s) => {
            forkPr(s);
            // Pushed just before the label went on: GraphQL still shows the head before.
            s.branches.set("pr-1", "pr-1-v1");
          }),
        ),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* pinned("pr-1-v1");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "withWebhooksAForkPrWaitsForTheLabeledWebhook",
    () => withWebhooks(Run.new(new Fake(forkPr))),
    (run) =>
      Effect.gen(function* () {
        // Polled before the webhook came: the author may have pushed since the label.
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([]);
        yield* pinned("pr-1-v0");
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "aForkPrLabeledAgainWaitsAfreshForItsWebhook",
    () => withWebhooks(Run.new(new Fake(forkPr))),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        run.gh.state.pr(1).labels = [TRIGGER];
        // Polled before the new label's webhook.
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual([]);
        expect(run.labels(1)).toEqual([TRIGGER]);
      }),
  );

  test(
    "withWebhooksAForkPrWhoseWebhookNeverComesLeaves",
    () => withWebhooks(Run.new(new Fake(forkPr))),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(PIN_WAIT);
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.labels(1)).toEqual([]);
        expect(run.lastComment()).toContain("no webhook for its label");
      }),
  );

  test(
    "aForkPrQueuesAtTheHeadItsLabelWentOnAt",
    () => withWebhooks(Run.new(new Fake(forkPr))),
    (run) =>
      Effect.gen(function* () {
        yield* pinned("pr-1-v0");
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "noAgentFixesAForkPrWhoseChecksFail",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.checks.set("ci", "Failed");
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.rebase.fixes).toEqual([]);
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("required checks failed: ci");
      }),
  );

  test(
    "aForkPrThatNeedsARebaseWaitsUntilItsAuthorAllowsEdits",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.pr(1).maintainerCanModify = false;
          behindAndFailing(s);
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);
        expect(run.lastComment()).toContain("only once its author allows edits by maintainers");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.state.comments.length).toBe(1);
        run.gh.state.pr(1).maintainerCanModify = true;
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect((yield* run.kinds(1)).slice(2, 4)).toEqual(["released", "rebasing"]);
      }),
  );

  test(
    "aForkPrOnTheTrunkNeedsNoEditsByMaintainers",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.pr(1).maintainerCanModify = false;
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );

  test(
    "aForkPrBehindTheTrunkFromAnOrganizationIsEjected",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          const pr = s.pr(1);
          pr.maintainerCanModify = false;
          pr.headRepository = Option.some({
            nameWithOwner: "org/r",
            owner: { kind: "Organization" },
          });
          behindAndFailing(s);
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("a fork that an organization owns");
      }),
  );

  test(
    "aForkPrBehindTheTrunkThatChangesWorkflowsIsEjected",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          behindAndFailing(s);
          s.changeWorkflows.push(1);
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("changes workflow files");
      }),
  );

  test(
    "aForkPrWhoseCiWaitsForApprovalIsHeldUntilAMaintainerApproves",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          // GitHub holds the runs on the head the queue publishes, and shows them as failed.
          s.awaitingApproval.push("pr-1-r1");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("job");
        expect(yield* run.lane()).toEqual([[1, "Held(WorkflowApproval)"]]);
        expect(run.lastComment()).toContain(Hold.display({ kind: "workflow_approval" }));
        // It stays held, without a word more.
        const comments = run.gh.state.comments.length;
        yield* TestClock.adjust(MIN);
        expect(yield* run.tick()).toBe("idle");
        expect(run.gh.state.comments.length).toBe(comments);
        run.gh.state.awaitingApproval = [];
        run.gh.state.checksOn.clear();
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
      }),
  );
});

/** PR 1 held for a required review, which its comment says. */
function heldForReview(): Run {
  return Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
    }),
  );
}

/** The commit has only a quick app's check at first. CI's `ci` turns up `after` polls later. */
function quickCheckFirst(ci: "Passed" | "Failed", after: number, run: Run): void {
  run.gh.state.checks = new Map([["socket", "Passed"]]);
  for (let i = 0; i < after; i++) run.gh.andThen(() => {});
  run.gh.andThen((s) => {
    s.checks.set("ci", ci);
  });
}

/** Ticks until the next merge, which a restart cuts short: GitHub merges it meanwhile, or not. */
/** Rust's `fork_pr`: PR 1 from a fork, `ci` required. */
function forkPr(s: State) {
  s.required = ["ci"];
  s.addForkPr(1);
}

/** Its head behind the trunk, with a failed check: only a rebase gets it merged. */
function behindAndFailing(s: State) {
  s.behind.push("pr-1-v0");
  s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
}

/** The labeled webhook recorded PR 1's head as `head`, at its labelling's time: the clock's start. */
function pinned(head: string) {
  return Effect.flatMap(RepoStore, (store) =>
    seed(store.transaction(store.setLabelHead(1, TRIGGER, head, 0))),
  );
}

/** Rust's `with_webhooks`: GitHub delivers webhooks to this MergeLoop. */
function withWebhooks(run: Run): Run {
  run.config = { ...run.config, webhooks: true };
  return run;
}

/** Rust's `read_repo` as a tick makes it, committed: what it read. */
function readRepoNow() {
  return Effect.gen(function* () {
    const p = new Pending("read", yield* now);
    const read = Option.getOrThrow(yield* Loop.readRepo(REPO, p, true));
    yield* p.commit(Option.none());
    return read;
  });
}

function cutShortWhileMerging(run: Run, hang: "merged" | "pending") {
  return Effect.gen(function* () {
    run.gh.state.mergeHangs = Option.some(hang);
    expect(yield* run.tick(), "the tick ran on").toBe("cut");
    expect(Option.isNone(run.gh.state.mergeHangs), "no merge yet").toBe(true);
  });
}

// A failed required check fixed in the lane, as the Rust's `run_job` runs `Phase::Fixing` and
// `Phase::Rechecking`: the queue's script fixes each layer, and re-checks one the agent gave up on.
describe("loop_tests: a failed check fixed in the lane", () => {
  /** `ci` fails on the PR's every commit. */
  const failingCi = (s: State) => {
    s.addPr(1);
    s.required = ["ci"];
    s.checks.set("ci", "Failed");
  };

  test(
    "aFailedRequiredCheckIsFixedThenMerged",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([["ci"]]);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "fixing",
          "published",
          "merged",
        ]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // The history splits a PR's time by the events the queue records: a renamed event would leave
  // its step at zero.
  test(
    "eachStepOfAJobHasAnEventThatBeginsIt",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        const kinds = yield* run.kinds(1);
        const times = Steps.stepTimes(kinds.map((k, i) => [i, k] as const));
        for (const step of ["waiting", "rebasing", "checks", "fixing"] as const)
          expect(times[step], `${step} in ${kinds}`).toBeGreaterThan(0);
      }),
  );

  test(
    "fixesThatDoNotMendTheChecksEjectAfterTheAttempts",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixWorks = false;
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(3);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("required checks failed: ci, after 3 fixes");
      }),
  );

  test(
    "fixesAPrUsedBeforeThisJobCountAgainstItsBudget",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          failingCi(s);
          s.fixesUsed.set(1 as never, 2);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixWorks = false;
        yield* run.tick();
        expect(run.rebase.fixes, "one left of the three").toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("after 3 fixes");
      }),
  );

  test(
    "theConfigFileSetsTheFixAttempts",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          failingCi(s);
          s.config = Option.some("version: 1\nfix_ci: { attempts: 1 }\n");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixWorks = false;
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aFixThatFailsEjectsWithItsReason",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixFails = "the agent failed: over its time";
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.lastComment()).toContain("the fix failed: the agent failed: over its time");
      }),
  );

  test(
    "aCheckTheAgentGivesUpOnRunsAgainAndAFlakyOneMerges",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixGivesUp = "the agent gave up: a flaky test";
        run.rebase.recheckPasses = true;
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  // What the lane's own job does: getting ready off, as the Rust's `config.prep = false`.
  test(
    "aTitleTheAgentChangesRunsTheChecksAgainAndMerges",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixRetitles = true;
        run.rebase.recheckPasses = true;
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
      }),
  );

  test(
    "aTitleThatStillFailsEjectsWithNoSecondFix",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixRetitles = true;
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aRecheckCiSkipsDoesNotPass",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.checks.set("ci", "Failed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixGivesUp = "the agent gave up: a flaky test";
        run.rebase.recheckSkipped = true;
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aRecheckWaitsOutTheGraceWithNoRequiredChecks",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.checks.set("ci", "Failed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixGivesUp = "the agent gave up: a flaky test";
        run.rebase.recheckPasses = true;
        const start = yield* now;
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        expect((yield* now) - start).toBeGreaterThanOrEqual(NO_CHECKS_GRACE);
      }),
  );

  test(
    "aRecheckWhoseCheckIsSkippedDoesNotPass",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixGivesUp = "the agent gave up: a flaky test";
        run.rebase.recheckPasses = true;
        run.gh.state.skipped = ["ci"];
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aRecheckHoldsAcrossARestart",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.skipped = ["ci"];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const head = run.gh.state.head(1 as never);
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1 as never,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.none(),
            labeled: [],
          },
        ]);
        const lane = Lane.setRecheck(synced, 1 as never, `${head}-c`, ["ci"]);
        const store = yield* RepoStore;
        yield* seed(store.transaction(store.saveLane("main", lane)));
        // It runs on the head the recheck pushed: a clean rebase leaves that as it is.
        run.rebase.rebasesOnce = true;
        run.gh.state.push(1 as never, `${head}-c`);
        run.rebase.rebasedAlready();
        yield* run.tick();
        expect(run.rebase.fixes, "the skip is no pass").toEqual([["ci"]]);
      }),
  );

  test(
    "aCheckThatFailsAgainAfterTheAgentGaveUpEjectsWithNoSecondFix",
    () => Run.onTheLane(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixGivesUp = "the agent gave up: the PR's title";
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aFailedCheckOnALayerIsFixedThereAndTheLayersAboveGoOntoTheFix",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.required = ["ci"];
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([["ci"]]);
        expect(run.merged()).toEqual([1, 2]);
        expect(run.gh.state.head(1 as never)).toBe("pr-1-r1-f1");
        expect(run.gh.state.head(2 as never)).toBe("pr-2-r1-s1");
        expect(
          run.commentsOn(2 as never).some((c) => c.startsWith("Required checks failed on #1: ci.")),
        ).toBe(true);
      }),
  );
});

// Getting a PR ready off the lane, as the Rust's `prep::hold` decides it on each tick: what a PR
// needs is asked for as a job off the lane, which these tests take, end or claim as the Rust's
// `prep_run` tests do, and run nowhere.
describe("loop_tests: getting a PR ready off the lane", () => {
  const failingCi = (s: State) => {
    s.addPr(1);
    s.required = ["ci"];
    s.checks.set("ci", "Failed");
  };
  /** `numbers`, whose head fails its checks once #1 is rebased in the lane. */
  const failsOnceRebased = (numbers: ReadonlyArray<number>) => (s: State) => {
    prs(numbers)(s);
    s.checks.set("ci", "Passed");
    s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
  };
  /** A stack of #1 and #2, labeled on #2, whose top layer fails `ci`. */
  const failingStack = (s: State) => {
    s.addStack(10 as never, [1, 2] as never, [2] as never);
    s.required = ["ci"];
    s.checks.set("ci", "Passed");
    s.checksOn.set(s.head(2 as never), new Map([["ci", "Failed"]]));
  };
  const fix = (layer: number) => ({ kind: "fix", layer, failed: ["ci"] }) as const;
  const REBASE = { kind: "rebase" } as const;
  /** The lane with PR 1 in it, active as a run of it would have it. */
  const activeLane = (recheck?: string) =>
    Effect.gen(function* () {
      const [synced] = Lane.sync(Lane.emptyLane, [
        {
          number: 1 as never,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.none(),
          labeled: [],
        },
      ]);
      let lane = Lane.activate(synced, 1 as never);
      if (recheck !== undefined) lane = Lane.setRecheck(lane, 1 as never, recheck, ["ci"]);
      const store = yield* RepoStore;
      yield* seed(store.transaction(store.saveLane("main", lane)));
    });

  test(
    "aPrWhoseChecksRunWaitsOffTheLaneAndHoldsUpNoOther",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.checksOn.set(s.head(1 as never), new Map([["ci", "Pending"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
        expect(run.merged(), "#2 passes #1, which holds no job").toEqual([2]);
        expect(run.rebase.rebases).toBe(1);
      }),
  );

  test(
    "aFailedCheckIsFixedOffTheLaneWhileFixesAreLeft",
    () => Run.new(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        expect(yield* run.prepAsked()).toEqual([[1, fix(0)]]);
        // A tick does not ask twice.
        yield* run.tick();
        expect(yield* run.prepAsked()).toHaveLength(1);

        const spent = Run.new(
          new Fake((s) => {
            failingCi(s);
            s.fixesUsed.set(1 as never, 3);
          }),
        );
        yield* Effect.provide(
          Effect.gen(function* () {
            yield* spent.tick();
            expect(yield* spent.prepAsked()).toEqual([]);
            expect(spent.labels(1), "no fixes left: the lane ejects it").toEqual([FAILED]);
          }),
          spent.layer,
        );
      }),
  );

  test(
    "aPrTheLaneIsRunningGetsNoJobOffIt",
    () => Run.new(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        yield* activeLane();
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.rebase.rebases, "the lane ran it again").toBe(1);
      }),
  );

  test(
    "aCheckFixWaitsForTheJobThatHoldsItsPr",
    () => Run.new(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        expect(Option.isSome(yield* run.prepClaim(1))).toBe(true);
        expect(Option.isNone(yield* run.prepClaim(1)), "one job on a PR").toBe(true);
        yield* run.prepTake();
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        expect(yield* run.prepAsked(), "the check fix waits").toEqual([]);
        // A claim ends with its job.
        yield* run.prepEnd(1);
        yield* run.tick();
        expect(yield* run.prepAsked(), "now it can").toHaveLength(1);
        expect(Option.isNone(yield* run.prepClaim(1)), "and it holds the PR").toBe(true);
      }),
  );

  test(
    "aJobAbortedBeforeItFirstRunsLetsGoOfItsPr",
    () => Run.new(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        yield* run.prepStartOver();
        // No job holds it: the next tick asks for one again.
        yield* run.tick();
        expect(yield* run.prepAsked(), "no job holds it").toEqual([[1, fix(0)]]);
      }),
  );

  // Unlike the Rust, on purpose: its queue that started over forgot the jobs it had asked for and
  // not started, which ran in its own process. Here a job is its row, which a restart of the
  // queue's object keeps: asked once, it is not asked again.
  test(
    "aQueueThatStartsOverKeepsTheJobsItAskedForDifferingFromTheRustOnPurpose",
    () => Run.new(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toHaveLength(1);
        run.prep = GettingReady.prepOn();
        yield* run.tick();
        expect(yield* run.prepAsked(), "not asked twice").toHaveLength(1);
      }),
  );

  test(
    "anEntrySaysWhatFixesItHasUsedOfItsBudget",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).fixCommits = 2;
          s.required = ["ci"];
          s.checks.set("ci", "Pending");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        const lanes = yield* (yield* RepoStore).lanes;
        const entry = lanes[0]?.lane.entries[0];
        expect([entry?.summary.fixes, entry?.summary.fixBudget]).toEqual([2, 3]);
        expect(Option.flatMap(Option.fromNullishOr(entry), (e) => Lane.stage(e.state))).toEqual(
          Option.some("checks"),
        );
      }),
  );

  test(
    "aConflictIsRebasedOffTheLane",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).conflicting = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([[1, "Held(PrepRebasing)"]]);
        expect(yield* run.prepAsked()).toEqual([[1, REBASE]]);
        expect(run.rebase.rebases).toBe(0);
      }),
  );

  test(
    "aConflictTheLaneFindsGoesBackOffItAndTheNextPrGoesOn",
    () => Run.new(new Fake(prs([1, 2]))),
    (run) =>
      Effect.gen(function* () {
        run.rebase.conflictsOn = [1];
        yield* run.tick();
        expect((yield* run.lane())[0]).toEqual([1, "Held(PrepRebasing)"]);
        expect(yield* run.kinds(1)).not.toContain("ejected");
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, REBASE]]);
        expect(run.merged()).toEqual([2]);
        expect(yield* run.lane()).toEqual([[1, "Held(PrepRebasing)"]]);
        // Its job ended with the head as it was: the lane's word on that head is used up.
        yield* run.prepTake();
        yield* run.prepEnd(1);
        run.rebase.conflictsOn = [];
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.merged()).toEqual([2, 1]);
      }),
  );

  test(
    "aConflictPrepCouldNotSettleIsTheLanesToEject",
    () => Run.new(new Fake(prs([1]))),
    (run) =>
      Effect.gen(function* () {
        run.rebase.conflictsOn = [1];
        yield* run.prepLeave(1, run.gh.state.head(1 as never));
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aFailureTheLaneFindsGoesBackOffItAndTheNextPrGoesOn",
    () => Run.new(new Fake(failsOnceRebased([1, 2]))),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.lane())[0]).toEqual([1, "Held(PrepFixing)"]);
        expect(run.rebase.fixes, "no agent in the lane").toEqual([]);
        expect(yield* run.kinds(1)).not.toContain("ejected");
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, fix(0)]]);
        expect(run.merged()).toEqual([2]);
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        // Its fix is published: it takes the lane again, in its place.
        yield* run.prepTake();
        yield* run.prepEnd(1);
        run.gh.state.push(1 as never, "pr-1-r1-f1");
        yield* run.tick();
        expect(run.merged()).toEqual([2, 1]);
      }),
  );

  test(
    "aFailureInTheLaneWithNoFixesLeftEjects",
    () =>
      Run.new(
        new Fake((s) => {
          failsOnceRebased([1])(s);
          s.fixesUsed.set(1 as never, 3);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* run.prepAsked()).toEqual([]);
      }),
  );

  test(
    "aStacksFailureGoesBackOffTheLaneOnTheLayerThatFailed",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes, "no agent in the lane").toEqual([]);
        expect((yield* run.lane())[0]?.[1]).toBe("Held(PrepFixing)");
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[10, fix(0)]]);
      }),
  );

  test(
    "whatGettingReadyCannotSettleGoesToTheLane",
    () => Run.new(new Fake(failingCi)),
    (run) =>
      Effect.gen(function* () {
        yield* run.prepLeave(1, run.gh.state.head(1 as never));
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.rebase.rebases, "the lane took it").toBe(1);
        expect(run.rebase.fixes, "and fixed it").toEqual([["ci"]]);
      }),
  );

  // Getting ready reads a skipped check as a pass, so it would send the PR straight back.
  test(
    "aRecheckCutShortStaysInTheLane",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.skipped = ["ci"];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        const head = `${run.gh.state.head(1 as never)}-c`;
        yield* activeLane(head);
        run.rebase.rebasesOnce = true;
        run.gh.state.push(1 as never, head);
        run.rebase.rebasedAlready();
        yield* run.tick();
        expect(run.rebase.fixes, "the skip is no pass").toEqual([["ci"]]);
      }),
  );

  for (const passes of [true, false])
    test(
      `aPrRetitledOffTheLaneGetsOneGuardedRecheckInTheLane:passes=${passes}`,
      () => Run.new(new Fake(failingCi)),
      (run) =>
        Effect.gen(function* () {
          // What getting ready does when the agent sets a title: it leaves the head to the lane.
          yield* run.prepLeave(1, run.gh.state.head(1 as never));
          run.rebase.fixRetitles = true;
          run.rebase.recheckPasses = passes;
          yield* run.tick();
          expect(run.rebase.fixes).toHaveLength(1);
          if (passes) expect((yield* run.kinds(1)).at(-1)).toBe("merged");
          else expect(run.labels(1)).toEqual([FAILED]);
        }),
    );

  test(
    "aRequiredCheckNoWorkflowRunsIsTheLanesToEject",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["never"];
          s.checks.set("other", "Passed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.rebases, "the lane took it").toBe(1);
      }),
  );

  test(
    "aStackWaitsOffTheLaneForEveryLayersChecks",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.addPr(3 as never);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.checksOn.set(s.head(1 as never), new Map([["ci", "Pending"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, 'Held(PrepChecks { waiting: ["ci"] })']]);
        expect(run.merged(), "#3 passes the stack, which holds no job").toEqual([3]);
      }),
  );

  test(
    "aStackIsFixedOffTheLaneOnTheLayerThatFailed",
    () => Run.new(new Fake(failingStack)),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([[10, "Held(PrepFixing)"]]);
        expect(yield* run.prepAsked()).toEqual([[10, fix(1)]]);
      }),
  );

  test(
    "theLowestFailedLayerOfAStackIsFixedFirst",
    () =>
      Run.new(
        new Fake((s) => {
          failingStack(s);
          s.checks.set("ci", "Failed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[10, fix(0)]]);
      }),
  );

  test(
    "aStacksLayersShareOneFixBudget",
    () =>
      Run.new(
        new Fake((s) => {
          failingStack(s);
          s.checks.set("ci", "Failed");
          s.fixesUsed.set(1 as never, 2);
          s.fixesUsed.set(2 as never, 1);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.labels(2), "no fixes left: the lane ejects it").toEqual([FAILED]);
      }),
  );

  test(
    "aConflictOnAnyLayerRebasesTheStackOffTheLane",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.pr(1).conflicting = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.lane()).toEqual([[10, "Held(PrepRebasing)"]]);
        expect(yield* run.prepAsked()).toEqual([[10, REBASE]]);
        expect(run.rebase.rebases).toBe(0);
      }),
  );

  test(
    "aConflictTheLaneFindsInAStackGoesBackOffIt",
    () => Run.new(new Fake((s) => s.addStack(10 as never, [1, 2] as never, [2] as never))),
    (run) =>
      Effect.gen(function* () {
        run.rebase.conflictsOn = [10];
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, "Held(PrepRebasing)"]]);
        expect(yield* run.kinds(2)).not.toContain("ejected");
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[10, REBASE]]);
      }),
  );

  test(
    "aReviewFixOnALayerHoldsTheWholeStack",
    () => Run.new(new Fake(failingStack)),
    (run) =>
      Effect.gen(function* () {
        yield* run.prepClaim(10);
        yield* run.prepTake();
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, "Held(PrepFixing)"]]);
        expect(yield* run.prepAsked(), "the check fix waits").toEqual([]);
      }),
  );

  test(
    "aGreenStackGoesOnFromGettingReadyAndMergesAtOnce",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.merged()).toEqual([1, 2]);
      }),
  );

  // The Rust's reads `still_queued` itself; here it is read as the job's start reads it.
  test(
    "aJobBesideTheLaneGoesByTheRefsNotTheLaggingPr",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
          s.addPr(3 as never);
          s.pr(1).conflicting = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[10, REBASE]]);
        // A push the PR API does not show yet: the branch moved since the tick asked.
        run.gh.state.lagReads = 5;
        run.gh.state.push(1 as never, "pr-1-fixed");
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(yield* run.kinds(1), "no job on the heads the PR still shows").not.toContain(
          "rebasing",
        );
        expect(yield* run.prepAsked()).toEqual([]);
      }),
  );

  test(
    "aForkPrSkipsGettingReady",
    () =>
      Run.new(
        new Fake((s) => {
          forkPr(s);
          s.pr(1).conflicting = true;
          s.required = ["ci"];
          s.checks.set("ci", "Failed");
        }),
      ).withForksLabeled(),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect(run.rebase.rebases, "the lane took it").toBe(1);
      }),
  );

  test(
    "gettingReadySaysSoOnceHoweverManyStepsItTakes",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Pending");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
        run.gh.state.checks.set("ci", "Failed");
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        expect(run.commentsOn(1)).toEqual([Loop.GETTING_READY]);
      }),
  );
});
