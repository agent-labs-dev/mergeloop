// What the Rust never had to survive: a Durable Object evicted between any two awaits, alarms
// delivered twice, webhooks arriving mid-step, GitHub refusing writes for good, and rate limits.
//
// Each scenario runs once whole, then once per GitHub or sandbox call with an eviction just before
// it, and once just after it, and must leave GitHub, its write log, the events, the exits and the
// lanes as the whole run did, with no write left, no merge pending, and no wakeup but the next
// tick. An eviction after a call may repeat that one call once, as GitHub took it and its answer
// was lost; nothing else may repeat. The fake fails on a label created or added twice, a merge of
// a merged PR, a merge asked again while pending, and a second status comment.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue, WAKE } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, type Fault, onHold, Run } from "./support/Run.ts";

interface Scenario {
  readonly name: string;
  readonly make: () => Run;
  /** What the store holds before the run, as a webhook left it. */
  readonly seed?: (run: Run) => Effect.Effect<void, unknown, Env>;
  /** What the whole run must show besides. */
  readonly check?: (run: Run) => Effect.Effect<void, unknown, Env>;
  /**
   * Its lanes are independent: an eviction may let one lane's step run before another's, so
   * only each PR's own history, and its own writes, are compared in order.
   */
  readonly lanes?: boolean;
}

const MIN = 60_000;

const rebaseOnly = (run: Run) => (task: string) => {
  // The Rust's sandboxes of these tests are `unreachable!` but for the rebase.
  expect(task).toBe("rebase");
  return run;
};

const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "twoPrsMergeOneAfterTheOther",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
          s.commitMessages.set(1, ["feat: x\n\nFixes #9"]);
        }),
      ),
    check: (run) =>
      Effect.sync(() => {
        expect(run.merged()).toEqual([1, 2]);
        expect(run.gh.state.pr(1).body).toBe("Closes #9");
      }),
  },
  {
    name: "aTrunkThatMovesOnceIsRebasedOntoAgain",
    make: () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.custom = (job, gh) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        if (run.rebase.rebases === 1) gh.state.trunk = "outside-1";
        return { result };
      };
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(yield* run.kinds(1)).toContain("base-moved");
        expect(run.merged()).toEqual([1]);
      }),
  },
  {
    name: "aFailedRequiredCheckEjects",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Failed");
        }),
      ),
    check: (run) => Effect.sync(() => expect(run.labels(1)).toEqual([FAILED])),
  },
  {
    name: "aLabelRemovedWhileTheRebaseRunsCancelsTheJob",
    make: () => {
      const run = Run.new(new Fake((s) => s.addPr(1)));
      run.rebase.custom = (job, gh) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        gh.state.pr(1).labels = [];
        return { result };
      };
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect((yield* run.kinds(1)).at(-1)).toBe("cancelled");
      }),
  },
  {
    name: "aMergeGitHubFinishesLater",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.mergePending = 3;
        }),
      ),
    check: (run) =>
      Effect.sync(() => {
        expect(run.gh.writes("merge").length).toBe(1);
        // Asked once a poll: pending twice, then merged.
        expect(run.gh.writes("mergeStatus").length).toBe(3);
        expect(run.merged()).toEqual([1]);
      }),
  },
  {
    name: "noChecksWaitTheGrace",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.checks.clear();
        }),
      ),
  },
  {
    name: "aFailedPrIsQueuedAgain",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).labels = [FAILED];
          s.push(1, "new");
        }),
      ),
    seed: () =>
      Effect.flatMap(RepoStore, (store) => store.setLabelHead(1, `retry-checks:${FAILED}`, "old")),
    check: (run) =>
      Effect.sync(() => {
        expect(run.merged()).toEqual([1]);
        expect(run.gh.writes("addLabel")).toEqual([[1, TRIGGER]]);
      }),
  },
  {
    name: "aRunLostWhileItsMergeIsPendingSeesItThrough",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.mergePending = 3;
          s.failNext = ["mergeStatus"];
        }),
      ),
    check: (run) =>
      Effect.sync(() => {
        expect(run.gh.writes("merge").length).toBe(1);
        expect(run.merged()).toEqual([1]);
      }),
  },
  {
    name: "aHeldPrSyncsWhileAnotherRunsWithAFailingComment",
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.checks.set("ci", "Pending");
        }),
      );
      run.at(MIN, (s) => {
        s.addPr(2);
        s.pr(2).isDraft = true;
        s.failingCommentsOn = [2];
      });
      run.at(5 * MIN, (s) => {
        s.checks.set("ci", "Passed");
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1]);
        expect(run.commentsOn(2)).toEqual([onHold({ kind: "draft" })]);
        expect(yield* run.lane()).toEqual([[2, "Held(Draft)"]]);
      }),
  },
  {
    name: "twoTrunksAtOnce",
    lanes: true,
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some("version: 1\nbranches: [release]\n");
          s.addPr(1);
          s.addPr(2);
          s.retarget(2, "release");
        }),
      ),
    check: (run) =>
      Effect.sync(() => {
        expect(run.merged().sort()).toEqual([1, 2]);
        expect(run.gh.state.branches.get("release")).toBe("merge-2");
      }),
  },
];

/** The log with one repeat of `call` taken out, if it has one more entry than `whole`. */
const withoutRepeat = (
  log: ReadonlyArray<ReadonlyArray<unknown>>,
  whole: ReadonlyArray<ReadonlyArray<unknown>>,
  call: ReadonlyArray<unknown> | undefined,
) => {
  if (log.length !== whole.length + 1 || call === undefined) return log;
  const key = JSON.stringify(call);
  const at = log.findIndex((entry, i) => JSON.stringify(entry) !== JSON.stringify(whole[i]));
  return at >= 0 && JSON.stringify(log[at]) === key ? log.filter((_, i) => i !== at) : log;
};

/** What GitHub and the store hold once the scenario has run. */
const outcome = (run: Run) =>
  Effect.gen(function* () {
    const s = run.gh.state;
    const q = yield* QueueStore;
    return {
      trunk: s.trunk,
      branches: [...s.branches].sort(),
      merged: s.merged,
      merges: s.merges,
      prs: s.sortedPrs().map((pr) => [pr.number, pr.state, pr.labels, pr.body, pr.headRefOid]),
      comments: s.comments,
      statusComments: s.issueComments,
      repoLabels: s.repoLabels,
      rebases: run.rebase.rebases,
      events: yield* run.events(),
      exits: yield* run.exits(),
      exitHeads: yield* run.exitHeads(),
      lane: yield* run.lane(),
      runs: yield* q.runs,
      outbox: (yield* q.outbox(100)).length,
      // Every job row, started or not: one written outside its commit shows as one more.
      jobs: (yield* (yield* SqlClient.SqlClient)<{
        id: string;
        started: number;
        result: string | null;
        finished: number;
      }>`SELECT id, started, result, finished_at IS NOT NULL AS finished FROM jobs ORDER BY id`).map(
        (j) => ({ ...j }),
      ),
      wakeups: (yield* q.wakeups).map((w) => w.key).filter((k) => k !== Loop.TICK),
      pendingMerges: run.gh.pendingLeft,
    };
  });

/** The outcome with its events and comments per PR, in their order: no order across PRs. */
type Outcome = Effect.Success<ReturnType<typeof outcome>>;
const byPr = (o: Outcome) => {
  const prs = [...new Set(o.events.map(([n]) => n))].sort();
  return {
    ...o,
    events: prs.map((n) => o.events.filter(([m]) => m === n)),
    comments: prs.map((n) => o.comments.filter(([m]) => m === n)),
    // Ids follow the order comments were posted in across PRs.
    statusComments: [...o.statusComments]
      .sort((a, b) => a.pr - b.pr)
      .map(({ pr, body }) => [pr, body]),
  };
};

/** The write log per PR, each in its order. */
const logByPr = (log: ReadonlyArray<ReadonlyArray<unknown>>) => {
  const per = new Map<string, Array<ReadonlyArray<unknown>>>();
  for (const entry of log) {
    const key = typeof entry[1] === "number" ? String(entry[1]) : String(entry[0]);
    per.set(key, [...(per.get(key) ?? []), entry]);
  }
  return [...per].sort(([a], [b]) => (a < b ? -1 : 1));
};

/** The scenario run to its end, as `setUp` cuts it, if it does. */
const play = (scenario: Scenario, setUp: (run: Run) => void = () => {}) => {
  const run = scenario.make();
  setUp(run);
  return Effect.provide(
    Effect.gen(function* () {
      // Each play from the same time: its scheduled changes are at times of the play's own.
      yield* TestClock.setTime(0);
      if (scenario.seed !== undefined) yield* scenario.seed(run);
      yield* run.settle();
      return { run, outcome: yield* outcome(run) };
    }),
    run.layer,
  );
};

describe("crash safety", () => {
  for (const scenario of scenarios) {
    it.effect(`${scenario.name}: whole, and with an eviction at each await`, () =>
      Effect.gen(function* () {
        const whole = yield* play(scenario);
        expect(whole.outcome.outbox).toBe(0);
        expect(whole.outcome.wakeups).toEqual([]);
        expect(whole.outcome.pendingMerges).toBe(0);
        if (scenario.check !== undefined) {
          const run = scenario.make();
          yield* Effect.provide(
            Effect.gen(function* () {
              yield* TestClock.setTime(0);
              if (scenario.seed !== undefined) yield* scenario.seed(run);
              yield* run.settle();
              yield* (scenario.check ?? (() => Effect.void))(run);
            }),
            run.layer,
          );
        }
        const calls = whole.run.calls;
        expect(calls).toBeGreaterThan(0);
        for (const when of ["before", "after"] as const) {
          for (let at = 1; at <= calls; at++) {
            const fault: Fault = { at, when };
            const cut = yield* play(scenario, (run) => {
              run.fault = fault;
            });
            const what = `${when} call ${at}`;
            expect(cut.run.evictions, what).toBe(1);
            // The comment GitHub took before the eviction may be written once more, nothing else.
            const evicted = cut.run.evictedCall;
            const comments = (
              evicted?.[0] === "stickyComment"
                ? withoutRepeat(cut.outcome.comments, whole.outcome.comments, evicted.slice(1, 3))
                : cut.outcome.comments
            ) as Outcome["comments"];
            const log = withoutRepeat(cut.run.gh.log, whole.run.gh.log, cut.run.evictedCall);
            if (scenario.lanes === true) {
              expect(byPr({ ...cut.outcome, comments }), what).toEqual(byPr(whole.outcome));
              expect(logByPr(log), what).toEqual(logByPr(whole.run.gh.log));
            } else {
              expect({ ...cut.outcome, comments }, what).toEqual(whole.outcome);
              expect(log, what).toEqual(whole.run.gh.log);
            }
          }
        }
      }),
    );
  }

  for (const scenario of scenarios) {
    it.effect(`${scenario.name}: an eviction at each commit changes nothing`, () =>
      Effect.gen(function* () {
        const whole = yield* play(scenario);
        expect(whole.run.commits).toBeGreaterThan(0);
        for (let at = 1; at <= whole.run.commits; at++) {
          const cut = yield* play(scenario, (run) => {
            run.commitFault = at;
          });
          const what = `commit ${at}`;
          expect(cut.run.evictions, what).toBe(1);
          const evicted = cut.run.evictedCall;
          const comments = (
            evicted?.[0] === "stickyComment"
              ? withoutRepeat(cut.outcome.comments, whole.outcome.comments, evicted.slice(1, 3))
              : cut.outcome.comments
          ) as Outcome["comments"];
          const log = withoutRepeat(cut.run.gh.log, whole.run.gh.log, evicted);
          if (scenario.lanes === true) {
            expect(byPr({ ...cut.outcome, comments }), what).toEqual(byPr(whole.outcome));
            expect(logByPr(log), what).toEqual(logByPr(whole.run.gh.log));
          } else {
            expect({ ...cut.outcome, comments }, what).toEqual(whole.outcome);
            expect(log, what).toEqual(whole.run.gh.log);
          }
        }
      }),
    );
  }

  it.effect("twoEvictionsInOneRunChangeNothing", () =>
    Effect.gen(function* () {
      const [scenario] = scenarios;
      if (scenario === undefined) throw new Error("no scenario");
      const whole = yield* play(scenario);
      for (let at = 1; at + 7 <= whole.run.calls; at += 3) {
        const cut = yield* play(scenario, (run) => {
          run.fault = [
            { at, when: "before" },
            { at: at + 7, when: "before" },
          ];
        });
        expect(cut.run.evictions, `calls ${at}, ${at + 7}`).toBe(2);
        expect(cut.outcome, `calls ${at}, ${at + 7}`).toEqual(whole.outcome);
        expect(cut.run.gh.log, `calls ${at}, ${at + 7}`).toEqual(whole.run.gh.log);
      }
    }),
  );

  for (const scenario of scenarios) {
    it.effect(`${scenario.name}: a duplicate alarm changes nothing`, () =>
      Effect.gen(function* () {
        const whole = yield* play(scenario);
        const twice = yield* play(scenario, (run) => {
          run.duplicateAlarms = true;
        });
        if (scenario.lanes === true) {
          // A duplicate may run a later step of another lane sooner: each PR's own history, and
          // each PR's writes, are what must not change.
          expect(byPr(twice.outcome)).toEqual(byPr(whole.outcome));
          expect(logByPr(twice.run.gh.log)).toEqual(logByPr(whole.run.gh.log));
        } else {
          expect(twice.outcome).toEqual(whole.outcome);
          expect(twice.run.gh.log).toEqual(whole.run.gh.log);
        }
      }),
    );
  }

  it.effect("aWebhookWhileAStepWaitsOnGitHubIsNotLost", () =>
    Effect.gen(function* () {
      const [scenario] = scenarios;
      if (scenario === undefined) throw new Error("no scenario");
      const whole = yield* play(scenario);
      let exercised = 0;
      for (let at = 1; at <= whole.run.calls; at++) {
        const run = scenario.make();
        let woke = false;
        const played = yield* Effect.provide(
          Effect.gen(function* () {
            const queue = yield* Queue;
            const q = yield* QueueStore;
            let pending = false;
            run.onCall = (n) =>
              n === at
                ? Effect.gen(function* () {
                    yield* queue.wake;
                    pending = (yield* q.wakeups).some((w) => w.key === WAKE);
                    woke = true;
                  })
                : Effect.void;
            yield* run.drain();
            // The wakeup it set while the step waited outlived the step's commit, and ran.
            if (woke) expect(pending, `call ${at}`).toBe(true);
            expect(
              (yield* q.wakeups).some((w) => w.key === WAKE),
              `call ${at}`,
            ).toBe(false);
            return yield* outcome(run);
          }),
          run.layer,
        );
        // A webhook can end a wait sooner, so the run makes fewer calls: a late one never comes.
        if (woke) exercised += 1;
        expect(played, `call ${at}`).toEqual(whole.outcome);
      }
      expect(exercised).toBeGreaterThan(whole.run.calls / 2);
    }),
  );

  it.effect("aRateLimitBetweenTheMergeIntentAndTheAskMergesNothingUnlabeled", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        // The step that records the merge's intent reads the PR's commits last: then GitHub's
        // rate limit is used up for ten minutes, and the label comes off in the fifth.
        const clock = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
        let limitedAt = 0;
        const callsAt: Array<number> = [];
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            const now = yield* clock;
            callsAt.push(now);
            if (name !== "commitMessages" || limitedAt !== 0) return;
            limitedAt = now;
            run.gh.state.rateLimitNext = Option.some(["pullRequest", limitedAt + 10 * MIN]);
            run.at(limitedAt + 5 * MIN, (s) => {
              s.pr(1).labels = [];
            });
            // A webhook meanwhile pulls nothing back before the limit lifts.
            run.at(limitedAt + MIN, () => Effect.flatMap(Queue, (queue) => queue.wake));
          });
        yield* run.tryTick();
        yield* run.drain();
        expect(limitedAt).toBeGreaterThan(0);
        expect(run.gh.writes("merge")).toEqual([]);
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).at(-1)).toBe("cancelled");
        // Nothing asked GitHub while its limit was used up, the webhook's wakeup included.
        const during = callsAt.filter((at) => at > limitedAt && at < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("aBestEffortWriteGitHubKeepsRefusingWedgesNothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
        s.failingAlways = ["stickyComment"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(1)).toContain("write-dropped");
        expect((yield* (yield* QueueStore).outbox(10)).length).toBe(0);
      }),
      run.layer,
    );
  });

  it.effect("aCriticalWriteGitHubKeepsRefusingWedgesNothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
        s.failingAlways = ["removeLabel"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.drain();
        // Each merge's label removals are given up, as failures of the PR's job: the next PR
        // still merges, and nothing is left to make.
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(1)).toContain("write-failed");
        expect((yield* (yield* QueueStore).outbox(10)).length).toBe(0);
      }),
      run.layer,
    );
  });

  it.effect("aLateResultOfATimedOutJobIsRefused", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.rebase.custom = (job) => {
      rebaseOnly(run)(job.task);
      const result = run.rebase.rebase(job, "resolve");
      // The first job's container reports long after its deadline.
      return run.rebase.rebases === 1 ? { result, after: Duration.minutes(50) } : { result };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(2);
        // The late report was handed to the queue, after the timeout ended its job.
        expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(50 * 60_000);
        expect(run.rebase.completions).toEqual([]);
        const [first] = run.rebase.started;
        const job = Option.getOrThrow(yield* (yield* QueueStore).job(first ?? ""));
        expect(job.result).toEqual(
          Option.some({ kind: "error", reason: "the job timed out", agentUnavailable: null }),
        );
        // The late report of the first job came after its timeout failed it: nothing read it.
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "rebasing",
          "published",
          "merged",
        ]);
        expect(run.gh.state.head(1)).toBe("pr-1-r2");
      }),
      run.layer,
    );
  });
});
