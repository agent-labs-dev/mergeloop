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
import { Loop, Queue, WAKE } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { ENQUEUED, type Env, type Fault, onHold, Run, seed } from "./support/Run.ts";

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

const PRIORITY = "mergeloop:priority";
const LEFT = "Left the queue: the `mergeloop` label was removed. Add it again to queue it.";

/**
 * An ejection's labels written, its commit cut: the replay reads the PRs `prs` as a person's
 * removal. They leave cancelled, with the comment that says so, and the step's own records (its
 * check listings, the exits' heads) are not written. A stack's layers still labeled lose the label
 * to the cancel, as they would have to the ejection. All else is the whole run's.
 */
const ejectedReadAsCancelled = (prs: ReadonlyArray<number>): Gap => ({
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
 * A fork stack's labels written, the tick's commit cut: its layers carry `failed`, neither the
 * trigger, and no exit, event or comment says why; nothing reads them again. The Rust's crash
 * between its labels and its exits leaves the same. All else is the whole run's.
 */
const forkStackUnsaid: Gap = {
  window: took(["removeLabel", 1, TRIGGER]),
  ends: ({ outcome: o, log }: Ended): ReadonlyArray<Ended> => {
    const said = (b: unknown) =>
      typeof b === "string" && b.startsWith("Stacks with a PR from a fork");
    const of = (n: unknown) => n === 1 || n === 2;
    return [
      {
        outcome: {
          ...o,
          comments: o.comments.filter(([n, b]) => !(of(n) && said(b))),
          statusComments: o.statusComments.filter((c) => !(of(c.pr) && said(c.body))),
          events: o.events.filter(([n, k]) => !(of(n) && k === "ejected")),
          exits: o.exits.filter(([n]) => !of(n)),
          exitHeads: o.exitHeads.filter(([n]) => !of(n)),
        },
        log: log.filter((e) => !(e[0] === "stickyComment" && of(e[1]) && said(e[2]))),
      },
    ];
  },
};

/**
 * A fork PR's drop in a sync, its trigger label off, the tick's commit cut: the replay reads it
 * no longer labeled, so it is out with no event or comment of why; its priority label came off
 * first. The Rust's crash there leaves the drop recorded, and
 * nothing said either. All else is the whole run's.
 */
const forkDropUnsaid = (kind: string, pin?: string): Gap => ({
  window: took(["removeLabel", 1, TRIGGER]),
  ends: ({ outcome: o, log }: Ended): ReadonlyArray<Ended> => {
    const said = (b: unknown) => typeof b === "string" && b.startsWith("Dequeued:");
    const outcome: Outcome = {
      ...o,
      comments: o.comments.filter(([n, b]) => !(n === 1 && said(b))),
      statusComments: o.statusComments.filter((c) => !(c.pr === 1 && said(c.body))),
      events: o.events.filter(([n, k]) => !(n === 1 && k === kind)),
      // The drop's clearing of its pin is lost with its commit: the row stays, and counts for
      // nothing, the timeline showing the label off.
      marks:
        pin === undefined
          ? o.marks
          : [...o.marks, { pr: 1, label: TRIGGER, head_sha: pin }].sort((a, b) =>
              a.pr !== b.pr ? a.pr - b.pr : a.label < b.label ? -1 : 1,
            ),
    };
    const unsaid = log.filter((e) => !(e[0] === "stickyComment" && e[1] === 1 && said(e[2])));
    return [{ outcome, log: unsaid }];
  },
});

/**
 * A queued fork's drop in a sync, its trigger label off, the tick's commit cut: the replay reads
 * the label off as a person's removal, as an ejection's (`ejectedReadAsCancelled`): it leaves the
 * queue with the comment that says so, the drop's own record lost, and its pin's row kept, which
 * counts for nothing, the timeline showing the label off. The Rust's crash there leaves the drop
 * recorded, and the same comment.
 */
const syncDropReadAsLeft = (kind: string, pin: string): Gap => ({
  window: took(["removeLabel", 1, TRIGGER]),
  ends: ({ outcome: o, log }: Ended): ReadonlyArray<Ended> => {
    const said = (b: unknown) => typeof b === "string" && b.startsWith("Dequeued:");
    const outcome: Outcome = {
      ...o,
      comments: o.comments.map(([n, b]) => [n, n === 1 && said(b) ? LEFT : b] as const),
      statusComments: o.statusComments.map((c) =>
        c.pr === 1 && said(c.body) ? { ...c, body: LEFT } : c,
      ),
      events: o.events.filter(([n, k]) => !(n === 1 && k === kind)),
      marks: [...o.marks, { pr: 1, label: TRIGGER, head_sha: pin }].sort((a, b) =>
        a.pr !== b.pr ? a.pr - b.pr : a.label < b.label ? -1 : 1,
      ),
    };
    const left = log.map((e) =>
      e[0] === "stickyComment" && e[1] === 1 && said(e[2]) ? [e[0], e[1], LEFT, ...e.slice(3)] : e,
    );
    return [{ outcome, log: left }];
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

const MIN = 60_000;

const PIN_WAIT = Duration.toMillis(Loop.PIN_WAIT);

/** A run whose GitHub delivers webhooks, with a required check: where a fork PR is pinned. */
const forkRun = (setUp: (s: Fake["state"]) => void) => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      setUp(s);
    }),
  );
  run.config = { ...run.config, webhooks: true };
  return run;
};

/** The labeled webhook recorded PR 1's head as `head` before the run. */
const pinnedAt = (head: string) => () =>
  Effect.flatMap(RepoStore, (store) => store.transaction(store.setLabelHead(1, TRIGGER, head)));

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
    gap: forkStackUnsaid,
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
    gap: forkDropUnsaid("pushed", "pr-1-v0"),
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
    gap: forkDropUnsaid("unpinned"),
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
    gap: syncDropReadAsLeft("pushed", "pr-1-v0"),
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
    gap: forkDropUnsaid("unpinned"),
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

/**
 * The scenario run to its end as deployed, alarm after alarm, from a webhook until the repo is
 * quiet: as `setUp` cuts it, if it does.
 */
const play = (scenario: Scenario, setUp: (run: Run) => void = () => {}, checked = false) => {
  const run = scenario.make();
  setUp(run);
  return Effect.provide(
    Effect.gen(function* () {
      // Each play from the same time: its scheduled changes are at times of the play's own.
      yield* TestClock.setTime(0);
      if (scenario.seed !== undefined) yield* seed(scenario.seed(run));
      yield* run.webhook();
      yield* run.quiet();
      if (checked && scenario.check !== undefined) yield* scenario.check(run);
      return { run, outcome: yield* outcome(run) };
    }),
    run.layer,
  );
};

type Played = Effect.Success<ReturnType<typeof play>>;

/**
 * `cut` against `whole`: the same, but for the calls its evictions let repeat; or, cut in a known
 * gap's window, the same but for the gap's named difference.
 */
const same = (scenario: Scenario, cut: Played, whole: Played, what: string) => {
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
 * Each scenario played whole once, as the tests are collected: how many calls and commits it
 * makes decides how many sweep cases it has, each of `CHUNK` plays at most, so no case's time
 * grows with the scenario.
 */
const CHUNK = 6;
const wholes = new Map<string, { calls: number; commits: number }>();
for (const scenario of scenarios) {
  const whole = await Effect.runPromise(
    Effect.provide(
      Effect.map(play(scenario), (w) => ({ calls: w.run.calls, commits: w.run.commits })),
      TestClock.layer(),
    ),
  );
  wholes.set(scenario.name, whole);
}
const chunks = (n: number) =>
  Array.from(
    { length: Math.ceil(n / CHUNK) },
    (_, k) => [k * CHUNK + 1, Math.min(n, (k + 1) * CHUNK)] as const,
  );

describe("crash safety", () => {
  for (const scenario of scenarios) {
    it.effect(`${scenario.name}: whole`, () =>
      Effect.gen(function* () {
        const whole = yield* play(scenario, () => {}, true);
        expect(whole.outcome.outbox).toBe(0);
        expect(whole.outcome.wakeups).toEqual([]);
        expect(whole.outcome.pendingMerges).toBe(0);
        expect(whole.run.calls).toBeGreaterThan(0);
      }),
    );
    const { calls, commits } = wholes.get(scenario.name) ?? { calls: 0, commits: 0 };
    for (const when of ["before", "after"] as const) {
      for (const [from, to] of chunks(calls)) {
        it.effect(`${scenario.name}: an eviction ${when} calls ${from} to ${to}`, () =>
          Effect.gen(function* () {
            const whole = yield* play(scenario);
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
          const whole = yield* play(scenario);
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
        const whole = yield* play(scenario);
        const twice = yield* play(scenario, (run) => {
          run.duplicateAlarms = true;
        });
        same(scenario, twice, whole, "twice");
      }),
    );
  }

  it.effect("twoEvictionsInOneRunChangeNothing", () =>
    Effect.gen(function* () {
      const [scenario] = scenarios;
      if (scenario === undefined) throw new Error("no scenario");
      const whole = yield* play(scenario);
      for (let at = 1; at + 7 <= Math.min(whole.run.calls, 30); at += 3) {
        const cut = yield* play(scenario, (run) => {
          run.fault = [
            { at, when: "before" },
            { at: at + 7, when: "before" },
          ];
        });
        expect(cut.run.evictions, `calls ${at}, ${at + 7}`).toBe(2);
        same(scenario, cut, whole, `calls ${at}, ${at + 7}`);
      }
    }),
  );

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
