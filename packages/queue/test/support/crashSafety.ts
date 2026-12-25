// The crash-safety scenarios and their sweep, which `test/sweeps/crashSafety*.test.ts` share out.
//
// What the Rust never had to survive: a Durable Object evicted between any two awaits, alarms
// delivered twice, webhooks arriving mid-step, GitHub refusing writes for good, and rate limits.
//
// Each scenario runs once whole, then once per GitHub or sandbox call with an eviction just before
// it, and once just after it, and must leave GitHub, its write log, the events, the exits and the
// lanes as the whole run did, with no write left, no merge pending, and no wakeup but the next
// tick. An eviction after a call may repeat that one call once, as GitHub took it and its answer
// was lost; nothing else may repeat. The fake fails on a label created twice, a merge asked again
// while pending, and a second status comment; and on a merge of a merged PR even after an eviction,
// as the loop asks whether its merge landed before it asks for it again.
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { GettingReady, Loop, NotPorted } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./FakeGitHub.ts";
import { ENQUEUED, type Env, type Fault, onHold, Run, seed } from "./Run.ts";
import { jobOfRun } from "./Scripted.ts";
import { generated } from "./shapes.ts";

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
  /**
   * Its label writes, made by the steps, and its comments, made by the outbox after them, are
   * each compared in order, but not with each other: an eviction moves when the outbox delivers.
   */
  readonly apart?: boolean;
  /**
   * A known gap, as the Rust's: an eviction between a step's label writes and its commit leaves
   * what the Rust's crash there leaves. A cut with `write` among the calls GitHub took since the
   * last commit may end as one of `ends` makes of the whole run, which differ from it in the gap's
   * named difference alone; every other cut ends as the whole run.
   */
  readonly gap?: Gap;
}

/**
 * A known gap: a cut in its `window` may end differently from the whole run, as `ends` makes the
 * whole run end, or as the whole run once `forgive` takes the gap's named difference out of the
 * cut; and in nothing else.
 */
interface Gap {
  readonly window: (cut: Run) => boolean;
  readonly ends?: (whole: Ended) => ReadonlyArray<Ended>;
  readonly forgive?: (cut: Ended) => Ended;
}

/** The window of a gap opened by `write`, a call GitHub took since the cut's last commit. */
const took = (write: ReadonlyArray<unknown>) => (cut: Run) =>
  cut.repeatable.includes(JSON.stringify(write));

/** What a play leaves, and GitHub's write log. */
interface Ended {
  readonly outcome: Outcome;
  readonly log: ReadonlyArray<ReadonlyArray<unknown>>;
}

/**
 * Main's own: a cut at one commit of a sync letting more than `DEQUEUE_CHUNK` PRs go (shown on main
 * with the same shape), or at the outbox's disarm after the last delivery of a run already quiet,
 * leaves the outbox's wakeup armed with nothing left to deliver; its next alarm disarms it.
 */
const OUTBOX_WAKEUP: Gap = {
  window: () => true,
  forgive: (cut) => ({
    ...cut,
    outcome: { ...cut.outcome, wakeups: cut.outcome.wakeups.filter((w) => w !== "outbox") },
  }),
};

const PRIORITY = "mergeloop:priority";
const LEFT = "Left the queue: the `mergeloop` label was removed. Add it again to queue it.";

/**
 * An ejection's labels written, its commit cut: the replay reads the PRs `prs` as a person's
 * removal. They leave cancelled, with the comment that says so, and the step's own records (its
 * check listings, the exits' heads) are not written. A stack's layers still labeled lose the label
 * to the cancel, as they would have to the ejection. All else is the whole run's.
 */
export const ejectedReadAsCancelled = (prs: ReadonlyArray<number>): Gap => ({
  window: took(["removeLabel", prs[0], TRIGGER]),
  ends: ({ outcome: o, log }: Ended): ReadonlyArray<Ended> => {
    const said = (b: unknown) => typeof b === "string" && b.startsWith("Ejected");
    const of = (n: unknown) => prs.includes(n as number);
    return [
      {
        outcome: {
          ...o,
          comments: o.comments.map(([n, b]) => [n, of(n) && said(b) ? LEFT : b] as const),
          statusComments: o.statusComments.map((c) =>
            of(c.pr) && said(c.body) ? { ...c, body: LEFT } : c,
          ),
          events: o.events
            .filter(([n, k]) => !(of(n) && k === "checks-read"))
            .map(([n, k, m]) =>
              of(n) && k === "ejected"
                ? ([n, "cancelled", "the label was removed"] as const)
                : ([n, k, m] as const),
            ),
          exits: o.exits.map(([n, k, t]) => [n, of(n) ? "cancelled" : k, t] as const),
          exitHeads: o.exitHeads.map(([n, h]) => [n, of(n) ? undefined : h] as const),
        },
        log: log.map((e) =>
          e[0] === "stickyComment" && of(e[1]) && said(e[2])
            ? [e[0], e[1], LEFT, ...e.slice(3)]
            : e,
        ),
      },
    ];
  },
});

/**
 * A fork PR's drop for a push while its job ran, its trigger label off, the step's commit cut:
 * the replay reads the label off as a person's removal, as an ejection's (`ejectedReadAsCancelled`).
 * It leaves cancelled, with the comment that says so. The Rust's crash there leaves the same, and
 * the drop recorded before it.
 */
const pushedReadAsCancelled: Gap = {
  window: took(["removeLabel", 1, TRIGGER]),
  ends: ({ outcome: o, log }: Ended): ReadonlyArray<Ended> => {
    const said = (b: unknown) => typeof b === "string" && b.startsWith("Dequeued:");
    const outcome: Outcome = {
      ...o,
      comments: o.comments.map(([n, b]) => [n, n === 1 && said(b) ? LEFT : b] as const),
      statusComments: o.statusComments.map((c) =>
        c.pr === 1 && said(c.body) ? { ...c, body: LEFT } : c,
      ),
      events: o.events
        .filter(([n, k]) => !(n === 1 && k === "pushed"))
        .map(([n, k, m]) =>
          n === 1 && k === "dequeued"
            ? ([n, "cancelled", "the label was removed"] as const)
            : ([n, k, m] as const),
        ),
      exits: o.exits.map(([n, k, t]) => [n, n === 1 ? "cancelled" : k, t] as const),
    };
    const left = log.map((e) =>
      e[0] === "stickyComment" && e[1] === 1 && said(e[2]) ? [e[0], e[1], LEFT, ...e.slice(3)] : e,
    );
    return [{ outcome, log: left }];
  },
};

/**
 * A stack merge that landed its first layer and was refused the next, cut right after: the
 * replay reads the stack anew, the landed layer as left, so the open layer leaves and joins the
 * queue again, where the run not cut sees the merge through with `resume_merge` and keeps the
 * layer's place. Both are the Rust's. The named difference: #2's exit as dequeued, its events
 * dequeued and enqueued, and its comment that it joined again.
 */
const prefixReplayedAsLeft: Gap = {
  window: (cut) => cut.evictedAfter === "merge",
  forgive: ({ outcome: o, log }) => {
    // The first match of `is` at or after `from`, taken out.
    const drop = <T>(xs: ReadonlyArray<T>, is: (x: T) => boolean, from = 0): Array<T> => {
      const i = xs.findIndex((x, j) => j >= from && is(x));
      return i < 0 ? [...xs] : xs.filter((_, j) => j !== i);
    };
    const joined = (n: unknown, b: unknown) => n === 2 && b === ENQUEUED;
    const left = o.events.findIndex(([n, k]) => n === 2 && k === "dequeued");
    const events = drop(
      drop(o.events, ([n, k]) => n === 2 && k === "dequeued"),
      ([n, k]) => n === 2 && k === "enqueued",
      left,
    );
    const first = o.comments.findIndex(([n, b]) => joined(n, b));
    const comments = drop(o.comments, ([n, b]) => joined(n, b), first + 1);
    const exit = o.exits.findIndex(([n, k]) => n === 2 && k === "dequeued");
    const said = log.findIndex((e) => e[0] === "stickyComment" && joined(e[1], e[2]));
    return {
      outcome: {
        ...o,
        comments,
        events,
        exits: o.exits.filter((_, i) => i !== exit),
        exitHeads: o.exitHeads.filter((_, i) => i !== exit),
      },
      log: drop(log, (e) => e[0] === "stickyComment" && joined(e[1], e[2]), said + 1),
    };
  },
};

/**
 * A re-queue's trigger label on, the tick's commit cut: the next tick reads #1 queued, as the
 * Rust's after a crash there, with no event or comment of why, so its next comment is the first;
 * and, cut before the failed label came off, that label comes off with the merge's clean-up.
 */
const requeuedUnsaid: Gap = {
  window: took(["addLabel", 1, TRIGGER]),
  ends: ({ outcome: o, log }: Ended): ReadonlyArray<Ended> => {
    const said = (b: unknown) => typeof b === "string" && b.startsWith("CI on the new head");
    const outcome: Outcome = {
      ...o,
      comments: o.comments.filter(([n, b]) => !(n === 1 && said(b))),
      events: o.events.filter(([n, k]) => !(n === 1 && k === "requeued")),
    };
    // The status comment is then first made by the PR's next comment, with no id to edit yet.
    let posted = false;
    const unsaid = log
      .filter((e) => !(e[0] === "stickyComment" && e[1] === 1 && said(e[2])))
      .map((e) => {
        if (e[0] !== "stickyComment" || e[1] !== 1 || posted) return e;
        posted = true;
        return [e[0], e[1], e[2], Option.none()];
      });
    const first = unsaid.findIndex((e) => e[0] === "removeLabel" && e[1] === 1 && e[2] === FAILED);
    return [
      { outcome, log: unsaid },
      { outcome, log: unsaid.filter((_, i) => i !== first) },
    ];
  },
};

export const MIN = 60_000;

const PIN_WAIT = Duration.toMillis(Loop.PIN_WAIT);

/** A run whose GitHub delivers webhooks, with a required check: where a fork PR is pinned. */
const forkRun = (setUp: (s: Fake["state"]) => void, make: (gh: Fake) => Run = Run.new) => {
  const run = make(
    new Fake((s) => {
      s.required = ["ci"];
      setUp(s);
    }),
  );
  run.config = { ...run.config, webhooks: true };
  return run;
};

/** The labeled webhook recorded PR 1's head as `head` before the run, at the clock's start. */
const pinnedAt = (head: string) => () =>
  Effect.flatMap(RepoStore, (store) => store.transaction(store.setLabelHead(1, TRIGGER, head, 0)));

export const rebaseOnly = (run: Run) => (task: string) => {
  // The Rust's sandboxes of these tests are `unreachable!` but for the rebase.
  expect(task).toBe("rebase");
  return run;
};

export const scenarios: ReadonlyArray<Scenario> = [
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
    gap: ejectedReadAsCancelled([1]),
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
    gap: requeuedUnsaid,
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
    name: "anEjectionGitHubRefusesOnceIsWrittenAtTheNextPoll",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
          s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Failed");
          s.failNext = ["removeLabel"];
        }),
      ),
    check: (run) =>
      Effect.gen(function* () {
        expect(run.labels(1)).toEqual([FAILED]);
        expect((yield* run.kinds(1)).filter((k) => k === "ejected")).toEqual(["ejected"]);
      }),
    gap: ejectedReadAsCancelled([1]),
  },
  {
    name: "aMergedPrsLabelsGitHubRefusesOnceComeOffAtTheNextPoll",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.failNext = ["removeLabel"];
        }),
      ),
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1]);
        expect(run.labels(1)).toEqual([]);
        expect(run.gh.writes("merge")).toHaveLength(1);
        expect((yield* run.kinds(1)).filter((k) => k === "merged")).toEqual(["merged"]);
      }),
  },
  {
    name: "aTwoLayerStackMergesWhole",
    make: () => Run.new(new Fake((s) => s.addStack(10, [1, 2], [2]))),
    check: (run) =>
      Effect.sync(() => {
        expect(run.merged()).toEqual([1, 2]);
        expect(run.gh.state.merges).toBe(1);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([]);
      }),
  },
  {
    name: "aThreeLayerStackMergesWhole",
    make: () => Run.new(new Fake((s) => s.addStack(10, [1, 2, 3], [2]))),
    check: (run) =>
      Effect.sync(() => {
        expect(run.merged()).toEqual([1, 2, 3]);
        expect(run.gh.state.merges).toBe(1);
        for (const n of [1, 2, 3]) expect(run.labels(n)).toEqual([]);
      }),
  },
  {
    name: "aStackWhoseChecksFailIsEjectedWhole",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
          s.addStack(10, [1, 2], [2]);
          s.required = ["ci"];
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([FAILED]);
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
        // Every layer's retry mark, at the head its checks failed on.
        const store = yield* RepoStore;
        for (const n of [1, 2]) {
          const mark = yield* store.labelHead(n, `retry-checks:${FAILED}`);
          expect(mark).toEqual(Option.some(`pr-${n}-r1`));
        }
      }),
    gap: ejectedReadAsCancelled([1, 2]),
  },
  {
    name: "aStackWithAStaleFailedLabelIsLabeledAndMerged",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          for (const n of [1, 2]) s.pr(n).labels = [...s.pr(n).labels, FAILED];
        }),
      ),
    check: (run) =>
      Effect.sync(() => {
        expect(run.merged()).toEqual([1, 2]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([]);
      }),
  },
  {
    name: "aWaitingStackAPersonTakesOutLeavesWhole",
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
        }),
      );
      run.at(2 * MIN, (s) => {
        s.pr(2).labels = [];
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(yield* run.lane()).toEqual([]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([]);
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
  },
  {
    name: "aRunningStackAPersonTakesOutIsCancelledWhole",
    apart: true,
    make: () => {
      const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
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
        for (const n of [1, 2]) {
          expect((yield* run.kinds(n)).at(-1)).toBe("cancelled");
          expect(run.labels(n)).toEqual([]);
        }
      }),
  },
  {
    name: "aStackThatGainsALayerWhileItRunsRunsAgainWhole",
    apart: true,
    make: () => {
      const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
      run.rebase.custom = (job, gh) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        if (run.rebase.rebases === 1) {
          const s = gh.state;
          s.addPr(3);
          s.pr(3).labels = [];
          s.pr(3).baseRefName = "pr-2";
          s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
          s.stacks.get(10)?.push(3);
        }
        return { result };
      };
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1, 2, 3]);
        expect(yield* run.kinds(1)).toContain("restarted");
      }),
  },
  {
    name: "aForkStackIsEjectedWhole",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1]);
          s.pr(2).isCrossRepository = true;
        }),
      ),
    check: (run) =>
      Effect.gen(function* () {
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([FAILED]);
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
      }),
  },
  {
    name: "aForkPrPinnedByALateWebhookMerges",
    make: () => {
      const run = forkRun((s) => s.addForkPr(1));
      run.at(MIN, () => run.labeled(1, "pr-1-v0"));
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1]);
        expect(yield* (yield* QueueStore).forkWait(1)).toEqual(Option.none());
      }),
  },
  {
    name: "aForkPrPushedSinceItsLabelIsDropped",
    make: () => {
      const run = forkRun((s) => {
        s.addForkPr(1);
        s.push(1, "pr-1-v1");
      });
      run.at(PIN_WAIT + MIN, () => {});
      return run;
    },
    seed: pinnedAt("pr-1-v0"),
    check: (run) =>
      Effect.gen(function* () {
        expect(yield* run.kinds(1)).toEqual(["pushed"]);
        expect(run.labels(1)).toEqual([]);
      }),
  },
  {
    name: "aForkPrWhoseWebhookNeverComesLeavesWhenItsWaitRunsOut",
    make: () => {
      const run = forkRun((s) => s.addForkPr(1));
      run.at(PIN_WAIT + MIN, () => {});
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.labels(1)).toEqual([]);
      }),
  },
  {
    name: "aForkPrPushedToWhileQueuedIsDropped",
    make: () => {
      const run = forkRun((s) => {
        s.addForkPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      });
      run.at(MIN, (s) => s.push(1, "pr-1-pushed"));
      return run;
    },
    seed: pinnedAt("pr-1-v0"),
    check: (run) =>
      Effect.gen(function* () {
        expect((yield* run.kinds(1)).slice(-2)).toEqual(["pushed", "dequeued"]);
        expect(run.labels(1)).toEqual([]);
        expect(run.merged()).toEqual([]);
      }),
    gap: pushedReadAsCancelled,
  },
  {
    name: "aForkPrWhoseCheckFailsIsEjected",
    make: () =>
      forkRun((s) => {
        s.addForkPr(1);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    seed: pinnedAt("pr-1-v0"),
    check: (run) => Effect.sync(() => expect(run.labels(1)).toEqual([FAILED])),
    gap: ejectedReadAsCancelled([1]),
  },
  {
    // Ejected by the sync: behind its trunk, its fork an organization's, which MergeLoop cannot
    // push a rebase to.
    name: "aForkBehindItsTrunkThatCannotBePushedToIsEjected",
    make: () =>
      forkRun((s) => {
        s.addForkPr(1);
        s.behind.push("pr-1-v0");
        s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
        s.pr(1).headRepository = Option.some({
          nameWithOwner: "org/r",
          owner: { kind: "Organization" },
        });
      }),
    seed: pinnedAt("pr-1-v0"),
    check: (run) =>
      Effect.gen(function* () {
        expect(run.labels(1)).toEqual([FAILED]);
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([[1, "ejected"]]);
      }),
  },
  {
    // A held PR billing cannot check, GitHub refusing the ejection's first trigger removal: the
    // next tick finishes the ending, and it is recorded once.
    name: "aWaitingPrBillingCannotCheckIsEjectedWhenGithubTakesItsLabels",
    make: () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      );
      let refusing = false;
      run.billing = {
        gate: () =>
          refusing
            ? Effect.fail(new NotPorted({ feature: "billing", where: "this deployment" }))
            : Effect.succeedNone,
        queued: () => Effect.void,
        jobStarted: () => Effect.void,
        jobEnded: () => Effect.void,
        jobRefused: () => Effect.void,
      };
      run.at(MIN, (s) => {
        refusing = true;
        s.failingLabelRemovals = 1;
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.labels(1)).toEqual([FAILED]);
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([[1, "ejected"]]);
      }),
  },
  ...(["aWaitingPrAGateRefusesIsEjected", "aWaitingStackAGateRefusesIsEjectedWhole"] as const).map(
    (name): Scenario => ({
      // A gate this deployment cannot check begins to refuse a waiting unit while another PR's
      // job waits on its checks: the tick's sync ejects it, its job's own sync reads it between.
      name,
      make: () => {
        const pending = () => new Map([["ci", "Pending" as const]]);
        // On the lane: getting ready would hold PR 1, its checks pending, and the lane would take
        // and merge the unit before the gate refuses it.
        const run = Run.onTheLane(
          new Fake((s) => {
            s.required = ["ci"];
            s.addPr(1);
            s.checksOn.set("pr-1-r1", pending());
            s.checksOn.set("pr-1-v0", pending());
            if (name === "aWaitingPrAGateRefusesIsEjected") s.addPr(2);
            else s.addStack(20, [2, 3], [2, 3]);
          }),
        );
        let refusing = false;
        run.review = {
          hold: (_, __, heads) =>
            refusing && heads.some(([n]) => n === 2 || n === 3)
              ? Effect.fail(new NotPorted({ feature: "review", where: "this deployment" }))
              : Effect.succeedNone,
        };
        run.at(2 * MIN, () => {
          refusing = true;
        });
        run.at(5 * MIN, (s) => {
          s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
          s.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        });
        return run;
      },
      check: (run) =>
        Effect.gen(function* () {
          expect(run.merged()).toEqual([1]);
          expect(run.labels(2)).toEqual([FAILED]);
          expect((yield* run.exits()).filter(([n]) => n === 2).map(([, o]) => o)).toEqual([
            "ejected",
          ]);
        }),
    }),
  ),
  ...(
    [
      "aPrAskedForBesideTheLaneAGateRefusesIsEjected",
      "aPrWhoseJobBesideTheLaneRunsAGateRefusesIsEjected",
      "aPrAGateRefusesInTheTickItsJobWouldStartIsEjected",
    ] as const
  ).map(
    (name): Scenario => ({
      // Getting ready on: billing's gate, which this deployment cannot check, begins to refuse a
      // PR held beside the lane, its `ci` failed: while its fix is only asked for, the gate first
      // holding the workspace; while its fix runs; or in the tick that would start its fix, which
      // the sandbox has yet to take. The tick's sync ejects it, and its job goes with it; nothing of
      // it starts that had not.
      name,
      apart: true,
      // The outbox's disarm after the ejection's comment cut, with the run quiet: armed, empty.
      gap: OUTBOX_WAKEUP,
      make: () => {
        const run = Run.new(
          new Fake((s) => {
            s.required = ["ci"];
            s.addPr(1);
            s.checksOn.set(s.head(1), new Map([["ci", "Failed"]]));
          }),
        );
        const asked = name === "aPrAskedForBesideTheLaneAGateRefusesIsEjected";
        let gate: "open" | "held" | "refusing" = "open";
        run.billing = {
          gate: () =>
            gate === "refusing"
              ? Effect.fail(new NotPorted({ feature: "billing", where: "this deployment" }))
              : gate === "held"
                ? Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe." })
                : Effect.succeedNone,
          queued: () => Effect.void,
          // Refusing once the sandbox is first asked for the fix.
          jobStarted: () =>
            Effect.sync(() => {
              if (!asked) gate = "refusing";
            }),
          jobEnded: () => Effect.void,
          jobRefused: () => Effect.void,
        };
        if (asked) {
          // Asked for with no job run, then held: the ask waits, and starts no job.
          run.at(MIN, () => {
            gate = "held";
            run.jobsBesideTheLane(true);
          });
          run.at(2 * MIN, () => {
            gate = "refusing";
          });
          return run;
        }
        run.jobsBesideTheLane(true);
        if (name === "aPrWhoseJobBesideTheLaneRunsAGateRefusesIsEjected")
          run.rebase.delay = Duration.minutes(10);
        else run.rebase.notYet = 1;
        return run;
      },
      check: (run) =>
        Effect.gen(function* () {
          expect(run.labels(1)).toEqual([FAILED]);
          expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([[1, "ejected"]]);
          // Nothing of its job is taken after it.
          expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
          expect(run.merged()).toEqual([]);
          if (name !== "aPrWhoseJobBesideTheLaneRunsAGateRefusesIsEjected")
            expect(run.rebase.started).toEqual([]);
          expect(yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY)).toEqual([]);
        }),
    }),
  ),
  {
    // Getting ready on: a PR's required check failed on an Actions run; its failed jobs are asked
    // to run again beside the lane, and GitHub takes the ask but never starts them. At the row's
    // deadline the rerun is refused, once; the fix that follows starts, and the label is taken off
    // the PR while it runs: it leaves the queue, its fix stopped.
    name: "aRerunGitHubNeverStartsIsRefusedOnceAtItsDeadline",
    // A cut moves when the outbox delivers the getting-ready comment against the rerun's ask.
    apart: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.actions = true;
          s.rerunNeverStarts = true;
          s.addPr(1);
          s.checksOn.set(s.head(1), new Map([["ci", "Failed"]]));
        }),
      ).jobsBesideTheLane(true);
      // The fix that follows the refusal runs long; the label comes off meanwhile, and it stops.
      run.rebase.custom = (job) => ({
        result: run.rebase.rebase(job, "resolve"),
        after: Duration.minutes(10),
      });
      run.at(3 * MIN, (s) => {
        s.pr(1).labels = [];
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect((yield* run.kinds(1)).filter((k) => k === "rerunning")).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([
          "GitHub did not start the failed jobs again within 2 minutes",
        ]);
        expect((yield* run.flakes()).filter((f) => f.kind === "refused").map((f) => f.pr)).toEqual([
          1,
        ]);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.merged()).toEqual([]);
      }),
  },
  {
    // Getting ready on: a PR whose fix runs beside the lane is retargeted onto a branch with no
    // queue of its own. It stays in the trunk's lane, held, and no longer merges into the trunk:
    // its run is stopped, and nothing it delivers is taken.
    name: "aPrRetargetedOntoABranchWithNoQueueWhileItsJobRunsBesideTheLaneIsStopped",
    // A cut moves when the outbox delivers the getting-ready comment against the job's start.
    apart: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addPr(1);
          s.checksOn.set(s.head(1), new Map([["ci", "Failed"]]));
        }),
      ).jobsBesideTheLane(true);
      run.rebase.custom = () => ({
        result: { kind: "error", reason: "the stale run", agentUnavailable: null },
        after: Duration.minutes(10),
      });
      run.at(2 * MIN, (s) => {
        s.retarget(1, "feature");
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.rebase.cancelled).toEqual(run.rebase.started);
        expect(yield* run.messages(1, "prep-left")).toEqual([]);
        expect(run.merged()).toEqual([]);
        expect(yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY)).toEqual([]);
      }),
  },
  {
    // A queued fork ejected for its block by a tick's sync while another PR's job runs, whose own
    // sync reads the lane between ticks.
    name: "aQueuedForkBlockedWhileAJobRunsIsEjected",
    make: () => {
      const pending = () => new Map([["ci", "Pending" as const]]);
      // On the lane: getting ready would hold PR 1, its checks pending, and PR 2 would leave as
      // it, not as the lane's sync ejects it while PR 1's job runs.
      const run = forkRun((s) => {
        s.addPr(1);
        s.checksOn.set("pr-1-v0", pending());
        s.checksOn.set("pr-1-r1", pending());
        s.addForkPr(2);
        s.pr(2).headRepository = Option.some({
          nameWithOwner: "org/r",
          owner: { kind: "Organization" },
        });
        s.checksOn.set("pr-2-v0", pending());
      }, Run.onTheLane);
      run.withForksLabeled();
      // Behind its trunk, as a push to the trunk's webhook tells.
      run.at(35_000, (s) => {
        s.behind.push("pr-2-v0");
        return run.webhook();
      });
      run.at(5 * MIN, (s) => {
        s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.labels(2)).toEqual([FAILED]);
        expect((yield* run.exits()).filter(([n]) => n === 2).map(([, o]) => o)).toEqual([
          "ejected",
        ]);
      }),
  },
  {
    name: "aWaitingForkPushedToIsDroppedInTheSync",
    make: () => {
      const run = forkRun((s) => {
        s.addForkPr(1);
        s.pr(1).isDraft = true;
      });
      run.at(MIN, (s) => s.push(1, "pr-1-pushed"));
      return run;
    },
    seed: pinnedAt("pr-1-v0"),
    check: (run) =>
      Effect.gen(function* () {
        expect(yield* run.kinds(1)).toEqual(["enqueued", "held", "pushed", "dequeued"]);
        expect(run.labels(1)).toEqual([]);
      }),
  },
  {
    name: "aForkCarryingThePriorityLabelIsDropped",
    make: () => {
      const run = forkRun((s) => {
        s.addForkPr(1);
        s.pr(1).labels = [TRIGGER, PRIORITY];
      });
      run.at(PIN_WAIT + MIN, () => {});
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(yield* run.kinds(1)).toEqual(["unpinned"]);
        expect(run.labels(1)).toEqual([]);
      }),
  },
  {
    name: "aLayerJoinsAndLeavesAStandingStack",
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
        }),
      );
      run.at(2 * MIN, (s) => {
        s.addPr(3);
        s.pr(3).labels = [];
        s.pr(3).baseRefName = "pr-2";
        s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.get(10)?.push(3);
      });
      run.at(4 * MIN, (s) => {
        s.pr(3).state = "CLOSED";
      });
      run.at(6 * MIN, (s) => {
        s.pr(1).isDraft = false;
      });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(3)).toEqual(["enqueued", "dequeued"]);
      }),
  },
  {
    name: "aStackMergeWhoseAnswerIsLostIsSeenThrough",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          s.mergeFails = Option.some("after");
        }),
      ),
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1, 2]);
        expect(run.gh.writes("merge")).toHaveLength(1);
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([
          [1, "merged"],
          [2, "merged"],
        ]);
      }),
  },
  {
    name: "aStackMergeThatLandedOnlyItsFirstLayerIsSeenThrough",
    make: () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [2]);
          s.mergeFails = Option.some("after");
          s.landsPrefix = Option.some(1);
        }),
      ),
    check: (run) =>
      Effect.gen(function* () {
        expect(run.merged()).toEqual([1, 2]);
        // The Rust's way, listed: the first layer merged outside, its trigger kept.
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([
          [1, "merged-outside"],
          [2, "merged"],
        ]);
      }),
    gap: prefixReplayedAsLeft,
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
  // A PR is in one lane at a time: a layer taken off a stack on release, and into stack 20 on
  // main, while the stack waits on release, waits for release to let it go. Main holds stack 20 in
  // its place meanwhile: it is never dequeued, nor queued again.
  {
    name: "aLayerMovedToAnotherTrunkWaitsForItsStacksLane",
    lanes: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some("version: 1\nbranches: [release]\n");
          // PRs 5 and 6 head their lanes; the stacks wait behind them.
          s.addPr(5);
          s.addPr(6);
          s.pr(6).baseRefName = "release";
          for (const n of [5, 6]) s.pr(n).labels = [TRIGGER, PRIORITY];
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: 10, baseRefName: "release" });
          s.addStack(20, [3], [3]);
        }),
      );
      // Each merge moves a trunk under the stack still queued there: more rebases than the
      // script allows by default.
      run.rebase.maxRebases = 20;
      run.rebase.custom = (job, gh) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        let moved = false;
        // As release rebases PR 6, stack 10 waiting: once, as GitHub has it. Its job takes
        // minutes, so main reads the move while release still holds #1 in stack 10, whatever tick
        // a cut delays, and no job of either stack runs across it.
        if (job.number === 6 && gh.state.pr(1).baseRefName === "release") {
          moved = true;
          const s = gh.state;
          s.pr(1).stack = Option.some({ number: 20, baseRefName: "main" });
          s.pr(1).baseRefName = "main";
          s.stacks.set(10, [2]);
          s.pr(2).baseRefName = "release";
          s.stacks.set(20, [1, 3]);
          s.pr(3).baseRefName = s.pr(1).headRefName;
        }
        return moved ? { result, after: Duration.minutes(5) } : { result };
      };
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect([...run.merged()].sort()).toEqual([1, 2, 3, 5, 6]);
        // Each merged once, and nothing is said of it after: no lane acted on it beside another.
        for (const n of [1, 2, 3]) {
          const said = run.commentsOn(n);
          expect(said.filter((c) => c.startsWith("Merged as "))).toHaveLength(1);
          expect(said.at(-1)).toMatch(/^Merged as /);
        }
        const kinds = yield* run.kinds(3);
        expect(kinds.filter((k) => k === "dequeued")).toEqual([]);
        expect(kinds.filter((k) => k === "enqueued")).toHaveLength(1);
      }),
  },
  // A layer taken off a stack whose job release runs, and into stack 20 on main, once release's
  // rebase committed and its job waits on checks: main holds stack 20 until release's job lets the
  // PR go, as its next screen does on the stack's new shape.
  {
    name: "aLayerMovedWhileItsStacksJobWaitsOnChecksWaitsForThatJob",
    lanes: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some("version: 1\nbranches: [release]\n");
          s.required = ["ci"];
          // PR 5 heads main for minutes; stack 20 waits behind it.
          s.addPr(5);
          s.pr(5).labels = [TRIGGER, PRIORITY];
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: 10, baseRefName: "release" });
          s.addStack(20, [3], [3]);
        }),
      );
      run.rebase.maxRebases = 20;
      run.rebase.custom = (job) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        return job.number === 5 ? { result, after: Duration.minutes(10) } : { result };
      };
      // Once, as GitHub has it: when release's job first reads its rebased stack's checks, which
      // are still running. They pass on the read after.
      let running: string | undefined;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          const s = run.gh.state;
          const sha = String(args[1]);
          if (name !== "checks") return;
          if (sha === running && s.pr(1).baseRefName === "main") {
            s.checksOn.delete(sha);
            return;
          }
          if (!/^pr-2-r/.test(sha) || s.pr(1).baseRefName !== "release") return;
          running = sha;
          s.checksOn.set(sha, new Map([["ci", "Pending"]]));
          s.pr(1).stack = Option.some({ number: 20, baseRefName: "main" });
          s.pr(1).baseRefName = "main";
          s.stacks.set(10, [2]);
          s.pr(2).baseRefName = "release";
          s.stacks.set(20, [1, 3]);
          s.pr(3).baseRefName = s.pr(1).headRefName;
        });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect([...run.merged()].sort()).toEqual([1, 2, 3, 5]);
        for (const n of [1, 2, 3]) {
          const said = run.commentsOn(n);
          expect(said.filter((c) => c.startsWith("Merged as "))).toHaveLength(1);
          expect(said.filter((c) => c.startsWith("On hold"))).toEqual([]);
        }
        const kinds = yield* run.kinds(3);
        expect(kinds.filter((k) => k === "dequeued")).toEqual([]);
        expect(kinds.filter((k) => k === "enqueued")).toHaveLength(1);
        expect(yield* run.kinds(2)).not.toContain("cancelled");
        // The move came while release's job held PR 1: main held stack 20 for it.
        expect(run.gh.state.pr(1).baseRefName).toBe("main");
        expect(kinds).toContain("held");
        expect(kinds).toContain("released");
      }),
  },
  // The same move, and then the label taken off the held stack's own layer: the removal waits half
  // done while release holds PR 1, and ends the tick after release lets it go, whatever pass a cut
  // falls in. No label of PR 1 is written while release holds it, and none is put back.
  {
    name: "aHeldStacksLabelOffWhileAnotherLaneHoldsItsLayerEndsOnceLetGo",
    lanes: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some("version: 1\nbranches: [release]\n");
          s.required = ["ci"];
          s.addPr(5);
          s.pr(5).labels = [TRIGGER, PRIORITY];
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: 10, baseRefName: "release" });
          s.addStack(20, [3], [3]);
        }),
      );
      run.rebase.maxRebases = 20;
      run.rebase.custom = (job) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        return job.number === 5 ? { result, after: Duration.minutes(10) } : { result };
      };
      // The move when release's job first reads its rebased stack's checks, still running; PR 3's
      // label off on the read after, which finds them passed.
      let running: string | undefined;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          const s = run.gh.state;
          const sha = String(args[1]);
          if (name !== "checks") return;
          if (sha === running && s.pr(1).baseRefName === "main") {
            s.checksOn.delete(sha);
            s.pr(3).labels = [];
            running = "";
            return;
          }
          if (running !== undefined || !/^pr-2-r/.test(sha)) return;
          running = sha;
          s.checksOn.set(sha, new Map([["ci", "Pending"]]));
          s.pr(1).stack = Option.some({ number: 20, baseRefName: "main" });
          s.pr(1).baseRefName = "main";
          s.stacks.set(10, [2]);
          s.pr(2).baseRefName = "release";
          s.stacks.set(20, [1, 3]);
          s.pr(3).baseRefName = s.pr(1).headRefName;
        });
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect([...run.merged()].sort()).toEqual([2, 5]);
        for (const n of [1, 3]) expect(run.labels(n)).not.toContain(TRIGGER);
        expect(run.gh.log.filter(([k, n]) => k === "addLabel" && (n === 1 || n === 3))).toEqual([]);
        expect(yield* run.kinds(2)).not.toContain("cancelled");
        expect(run.commentsOn(2).filter((c) => c.startsWith("Merged as "))).toHaveLength(1);
        const kinds = yield* run.kinds(3);
        expect(kinds.filter((k) => k === "dequeued")).toHaveLength(1);
        expect(kinds).not.toContain("released");
        expect(run.commentsOn(3).filter((c) => c.includes("label was removed"))).toHaveLength(1);
      }),
  },
  // Two waiting stacks that each come to want a PR the other's lane holds: the lanes sync one
  // after another, so one is held and the other goes on, whatever pass a cut falls in.
  {
    name: "twoWaitingStacksWantingEachOthersPrOneIsHeld",
    lanes: true,
    make: () => {
      const run = Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some("version: 1\nbranches: [release]\n");
          // PRs 5 and 6 head their lanes; the stacks wait behind them.
          s.addPr(5);
          s.addPr(6);
          s.pr(6).baseRefName = "release";
          for (const n of [5, 6]) s.pr(n).labels = [TRIGGER, PRIORITY];
          s.addStack(20, [3, 4], [3, 4]);
          for (const n of [3, 4]) s.pr(n).stack = Option.some({ number: 20, baseRefName: "main" });
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).baseRefName = "release";
          for (const n of [1, 2])
            s.pr(n).stack = Option.some({ number: 10, baseRefName: "release" });
        }),
      );
      // Each merge moves a trunk under the stack still queued there: more rebases than the
      // script allows by default.
      run.rebase.maxRebases = 20;
      run.rebase.custom = (job, gh) => {
        rebaseOnly(run)(job.task);
        const result = run.rebase.rebase(job, "resolve");
        let moved = false;
        // As release rebases PR 6, the stacks both waiting: once, as GitHub has it. Its job takes
        // minutes, so main reads the swap while release still holds #2 in stack 10, whatever tick
        // a cut delays, and no job of either stack runs across it.
        if (job.number === 6 && gh.state.stacks.get(10)?.includes(2) === true) {
          moved = true;
          const s = gh.state;
          s.stacks.set(20, [3, 2]);
          s.stacks.set(10, [1, 4]);
          s.pr(2).stack = Option.some({ number: 20, baseRefName: "main" });
          s.pr(2).baseRefName = s.pr(3).headRefName;
          s.pr(4).stack = Option.some({ number: 10, baseRefName: "release" });
          s.pr(4).baseRefName = s.pr(1).headRefName;
        }
        return moved ? { result, after: Duration.minutes(5) } : { result };
      };
      return run;
    },
    check: (run) =>
      Effect.gen(function* () {
        expect([...run.merged()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
        for (const n of [1, 2, 3, 4]) {
          const said = run.commentsOn(n);
          expect(said.filter((c) => c.startsWith("Merged as "))).toHaveLength(1);
          // Nothing said of the hold.
          expect(said.filter((c) => c.startsWith("On hold"))).toEqual([]);
        }
        // Neither stack leaves its lane: its first layer never does. Each layer that moved leaves
        // the lane it was in, then joins the other's, once.
        for (const n of [1, 3])
          expect((yield* run.kinds(n)).filter((k) => k === "dequeued")).toEqual([]);
        for (const n of [2, 4]) {
          const moves = (yield* run.kinds(n)).filter((k) => k === "dequeued" || k === "enqueued");
          expect(moves).toEqual(["enqueued", "dequeued", "enqueued"]);
        }
      }),
  },
  // The generated shapes, played whole and cut as every scenario is.
  ...generated()
    .filter((g) => g.differential !== true)
    .map(
      ({ name, make, seed, gap }): Scenario =>
        gap === "outboxWakeup"
          ? { name, make, seed, gap: OUTBOX_WAKEUP }
          : // A tick that finishes a cut ending decides nothing else: the sync's other changes come
            // in the next, so the PRs' records interleave otherwise, each PR's own the same.
            { name, make, seed, lanes: true },
    ),
];

/**
 * `log` with each extra entry `repeatable` lets repeat taken out where it first parts from `whole`:
 * the calls GitHub took since the last commit before an eviction, which its replay makes again.
 */
const withoutRepeats = <T>(
  log: ReadonlyArray<T>,
  whole: ReadonlyArray<T>,
  repeatable: ReadonlyArray<string>,
): ReadonlyArray<T> => {
  const left = [...repeatable];
  const out = [...log];
  for (let i = 0; i < out.length && out.length > whole.length; i++) {
    const key = JSON.stringify(out[i]);
    if (key === JSON.stringify(whole[i])) continue;
    const k = left.indexOf(key);
    if (k < 0) break;
    left.splice(k, 1);
    out.splice(i, 1);
    i -= 1;
  }
  return out;
};

/** What GitHub and the store hold once the scenario has run. */
export const outcome = (run: Run) =>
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
      remembered: yield* q.mergedRecently(0),
      // Every retry mark: an ejection's is part of what it writes.
      marks: (yield* (yield* SqlClient.SqlClient)<{
        pr: number;
        label: string;
        head_sha: string;
      }>`SELECT pr, label, head_sha FROM label_heads ORDER BY pr, label`).map((m) => ({ ...m })),
      // Every fork PR's wait for its pin: its start is what an eviction must keep.
      forkWaits: (yield* (yield* SqlClient.SqlClient)<{
        pr: number;
        since: number;
      }>`SELECT pr, since FROM fork_waits ORDER BY pr`).map((w) => ({ ...w })),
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
    // Each lane merges in its own order; across lanes, an eviction may let either go first.
    merged: [...o.merged].sort(),
    events: prs.map((n) => o.events.filter(([m]) => m === n)),
    exits: prs.map((n) => o.exits.filter(([m]) => m === n)),
    exitHeads: prs.map((n) => o.exitHeads.filter(([m]) => m === n)),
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

/** The jobs billing was told of, by id: started, and taken back as not run. */
interface Told {
  readonly started: Set<string>;
  readonly ended: Set<string>;
}

/**
 * A billing that holds nothing and keeps each job by its id, as the plan's adapter does: a start
 * or an end told twice is told once. Unless `run` has its own.
 */
const counting = (run: Run): Told | undefined => {
  if (run.billing !== undefined) return undefined;
  const told: Told = { started: new Set(), ended: new Set() };
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) => Effect.sync(() => void told.started.add(id)),
    jobRefused: () => Effect.void,
    jobEnded: (_, id) => Effect.sync(() => void told.ended.add(id)),
  };
  return told;
};

/**
 * Billing counts a run's jobs as the Rust's `counted` does, however the run was cut and replayed:
 * each job the sandbox was asked to start, less each whose result says the model provider would
 * not run its agent. The one job more it may count is one counted just before an eviction cut its
 * sandbox call, whose replay found its PR gone: a job dropped once counted still counts.
 */
const countedAsTheRust = (run: Run, told: Told | undefined) =>
  Effect.gen(function* () {
    if (told === undefined) return;
    const asked = new Set(
      run.gh.log.filter(([name]) => name === "sandbox.start").map((e) => String(e[2])),
    );
    const notRun = new Set(
      (yield* (yield* SqlClient.SqlClient)<{ id: string; result: string | null }>`
        SELECT id, result FROM jobs`)
        .filter((j) => j.result !== null && JSON.parse(j.result).agentUnavailable != null)
        .map((j) => j.id),
    );
    // Each run's count, by the job it is of: the script runs one per job.
    const counted = [
      ...new Set([...told.started].filter((id) => !told.ended.has(id)).map(jobOfRun)),
    ].sort();
    const rust = [...asked].filter((id) => !notRun.has(id)).sort();
    const more = counted.filter((id) => !rust.includes(id));
    expect(
      counted.filter((id) => rust.includes(id)),
      "counted as the Rust's rule",
    ).toEqual(rust);
    expect(more.length, "counted beyond it only for a cut sandbox call").toBeLessThanOrEqual(
      run.evictedAfter === "sandbox.start" ? 1 : 0,
    );
  });

/**
 * The scenario run to its end as deployed, alarm after alarm, from a webhook until the repo is
 * quiet: as `setUp` cuts it, if it does.
 */
export const play = (scenario: Scenario, setUp: (run: Run) => void = () => {}, checked = false) => {
  const run = scenario.make();
  setUp(run);
  const told = counting(run);
  return Effect.provide(
    Effect.gen(function* () {
      // Each play from the same time: its scheduled changes are at times of the play's own.
      yield* TestClock.setTime(0);
      if (scenario.seed !== undefined) yield* seed(scenario.seed(run));
      yield* run.webhook();
      yield* run.quiet();
      if (checked && scenario.check !== undefined) yield* scenario.check(run);
      yield* countedAsTheRust(run, told);
      // Each trunk's lane as stored, whole: a merge intent or a bisect left behind shows here.
      const lanes = (yield* (yield* RepoStore).lanes).map((l) => [l.trunk, l.lane] as const);
      return { run, outcome: yield* outcome(run), lanes };
    }),
    run.layer,
  );
};

export type Played = Effect.Success<ReturnType<typeof play>>;

/**
 * `cut` against `whole`: the same, but for the calls its evictions let repeat; or, cut in a known
 * gap's window, the same but for the gap's named difference.
 */
export const same = (scenario: Scenario, cut: Played, whole: Played, what: string) => {
  const repeatable = cut.run.repeatable;
  // A status comment repeated is a comment posted again, as the fake keeps them.
  const comments = withoutRepeats(
    cut.outcome.comments,
    whole.outcome.comments,
    repeatable.flatMap((c) => {
      const [name, pr, body] = JSON.parse(c) as ReadonlyArray<unknown>;
      return name === "stickyComment" ? [JSON.stringify([pr, body])] : [];
    }),
  ) as Outcome["comments"];
  const repeated = withoutRepeats(cut.run.gh.log, whole.run.gh.log, repeatable);
  // The comments after the other writes, each in its order, when the two are compared apart.
  const split = (l: ReadonlyArray<ReadonlyArray<unknown>>) =>
    scenario.apart === true
      ? [...l.filter((e) => e[0] !== "stickyComment"), ...l.filter((e) => e[0] === "stickyComment")]
      : l;
  const log = split(repeated);
  const wholeLog = split(whole.run.gh.log);
  expect(cut.lanes, `${what}: each trunk's lane`).toEqual(whole.lanes);
  if (scenario.lanes === true) {
    expect(byPr({ ...cut.outcome, comments }), what).toEqual(byPr(whole.outcome));
    expect(logByPr(log), what).toEqual(logByPr(whole.run.gh.log));
  } else {
    const ended: Ended = { outcome: { ...cut.outcome, comments }, log };
    const wholly: Ended = { outcome: whole.outcome, log: wholeLog };
    const gap = scenario.gap;
    if (gap !== undefined && !isDeepStrictEqual(ended, wholly) && gap.window(cut.run)) {
      if (gap.forgive !== undefined) {
        expect(gap.forgive(ended), `${what}, in the gap`).toEqual(wholly);
        return;
      }
      const ways = gap.ends?.(wholly) ?? [];
      if (ways.some((way) => isDeepStrictEqual(ended, way))) return;
      expect(ended, `${what}, in the gap`).toEqual(ways[0]);
    }
    expect(ended.outcome, what).toEqual(wholly.outcome);
    expect(ended.log, what).toEqual(wholly.log);
  }
};

/**
 * The sweep of `part` of `parts` shares of the scenarios: each played whole once, as the tests
 * are collected, then cut by an eviction before and after each call and at each commit, and by
 * duplicate alarms. The shares weigh each scenario by the plays its cuts make, each about as long
 * as it is whole, so the files a runner runs side by side end together.
 */
const CHUNK = 6;
const chunks = (n: number) =>
  Array.from(
    { length: Math.ceil(n / CHUNK) },
    (_, k) => [k * CHUNK + 1, Math.min(n, (k + 1) * CHUNK)] as const,
  );

export const sweep = async (part: number, parts: number) => {
  const wholes = new Map<string, Played>();
  for (const scenario of scenarios) {
    wholes.set(
      scenario.name,
      await Effect.runPromise(Effect.provide(play(scenario), TestClock.layer())),
    );
  }
  const weight = (name: string) => {
    const w = wholes.get(name);
    return w === undefined ? 0 : (2 * w.run.calls + w.run.commits) * w.run.calls;
  };
  const loads = Array.from({ length: parts }, () => 0);
  const mine: Array<Scenario> = [];
  for (const scenario of [...scenarios].sort((a, b) => weight(b.name) - weight(a.name))) {
    const least = loads.indexOf(Math.min(...loads));
    loads[least] = (loads[least] ?? 0) + weight(scenario.name);
    if (least === part) mine.push(scenario);
  }
  describe(`crash safety, share ${part + 1} of ${parts}`, () => {
    for (const scenario of mine) {
      it.effect(`${scenario.name}: whole`, () =>
        Effect.gen(function* () {
          const whole = yield* play(scenario, () => {}, true);
          expect(whole.outcome.outbox).toBe(0);
          expect(whole.outcome.wakeups).toEqual([]);
          expect(whole.outcome.pendingMerges).toBe(0);
          expect(whole.run.calls).toBeGreaterThan(0);
        }),
      );
      const whole = wholes.get(scenario.name);
      if (whole === undefined) throw new Error(`no whole run of ${scenario.name}`);
      const { calls, commits } = whole.run;
      for (const when of ["before", "after"] as const) {
        for (const [from, to] of chunks(calls)) {
          it.effect(`${scenario.name}: an eviction ${when} calls ${from} to ${to}`, () =>
            Effect.gen(function* () {
              for (let at = from; at <= to; at++) {
                const fault: Fault = { at, when };
                const cut = yield* play(scenario, (run) => {
                  run.fault = fault;
                });
                const what = `${when} call ${at}`;
                expect(cut.run.evictions, what).toBe(1);
                same(scenario, cut, whole, what);
              }
            }),
          );
        }
      }
      for (const [from, to] of chunks(commits)) {
        it.effect(`${scenario.name}: an eviction at commits ${from} to ${to}`, () =>
          Effect.gen(function* () {
            for (let at = from; at <= to; at++) {
              const cut = yield* play(scenario, (run) => {
                run.commitFault = at;
              });
              const what = `commit ${at}`;
              expect(cut.run.evictions, what).toBe(1);
              same(scenario, cut, whole, what);
            }
          }),
        );
      }
      it.effect(`${scenario.name}: a duplicate alarm changes nothing`, () =>
        Effect.gen(function* () {
          const twice = yield* play(scenario, (run) => {
            run.duplicateAlarms = true;
          });
          same(scenario, twice, whole, "twice");
        }),
      );
    }
  });
};
