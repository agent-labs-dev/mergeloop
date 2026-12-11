// `crates/mergepatrol/src/queue/loop_tests.rs`, test for test, against the step machine: the
// ones the tracer path passes, in the Rust's order. The rest are declared in
// `loopTests.todo.test.ts`, each with the feature it needs.
import { describe, expect, it } from "@effect/vitest";
import { Job } from "@mergeloop/core";
import { Loop, type StepFailed } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { test } from "../support/conformance.ts";
import { FAILED, Fake, type State, TRIGGER } from "../support/FakeGitHub.ts";
import { Run, seed } from "../support/Run.ts";

const ms = Duration.toMillis;
const CHECKS_MISSING_FOR = ms(Job.CHECKS_MISSING_FOR);
const CHECKS_TIMEOUT = ms(Job.CHECKS_TIMEOUT);
const RELEASE = "version: 1\nbranches: [release]\n";

const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));

const pending = (s: State, head: string) => s.checksOn.set(head, new Map([["ci", "Pending"]]));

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
