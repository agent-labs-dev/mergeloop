// The generated model of how an enqueue ends: every way a PR leaves the queue (or is queued again),
// alone or in a stack of two or three, on one of two configured trunks; cut at each commit near
// the one that ends it, at its label writes, or twice; then the tick and the lane's step in either
// order, three deep, a person acting between them, and the checks passing or failing after.
//
// After every step, and once the repo is quiet, of every PR:
//
// 1. A PR MergeLoop merged ends its enqueue `merged`, and nothing else.
// 2. Every exit names an enqueue of its PR, or, an ejection only, none for a PR that never joined;
//    an enqueue has at most one, and once quiet, exactly one unless it is still in a lane.
// 3. The comment that says why a PR left is its enqueue's last. A comment written twice counts
//    twice, unless the first write's delivery was cut and so made again.
// 4. Nothing is recorded after a merge in its enqueue.
// 5. Billing is told of each enqueue that committed, once (a count whose delivery was cut and so
//    made again aside), and of none that did not.
// 6. A write of ours never changes a label a person changed after the write was decided.
// 7. Once quiet, an open PR carrying the trigger is in a lane, by any PR of its entry, or GitHub
//    refused for good to take the trigger off it.
// 8. An enqueue ends `cancelled` only once someone other than MergeLoop took the trigger off it,
//    or off a layer of its stack.
// 9. An enqueue ends `dequeued` only once something about its PR changed on GitHub: closed or
//    merged, retargeted, restacked, pushed to, or its trigger taken off by someone else.
//
// Every case runs on a clock that is not on a whole second, GitHub's clock 2.5 s behind it.
import { expect } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Loop, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, type State, TRIGGER } from "./FakeGitHub.ts";
import { Evicted, REPO, Run } from "./Run.ts";

const MIN = 60_000;
const pr = (n: number) => n as PrNumber;
const RELEASE = "version: 1\nbranches: [release]\n";

/** One way an enqueue ends. */
interface Kind {
  readonly setup: (s: State) => void;
  /** The PRs whose enqueues it ends, bottom layer first. */
  readonly prs: ReadonlyArray<number>;
  /** Whether GitHub's webhooks run: a fork is pinned by them. */
  readonly webhooks?: boolean;
  /** The review gate holds every PR until the cut is over: they wait in the lane. */
  readonly holds?: boolean;
  /** A second PR, #20, whose job runs while the first leaves: its steps sync the lane. */
  readonly beside?: boolean;
  /** What a person or GitHub does, a minute in (or at `provokeAt`), that ends the enqueue. */
  readonly provoke?: (s: State) => void;
  readonly provokeAt?: number;
  /** Whether GitHub's webhook of it wakes the tick at once, before the job's next poll. */
  readonly wakes?: boolean;
  /** Whether the queue writes labels of `prs` as the enqueue ends: where a label write is cut. */
  readonly labels: boolean;
  /** Seeds the store before the first step. */
  readonly seed?: Effect.Effect<void, unknown, RepoStore>;
  /** What a person or GitHub does as the queue asks for the first merge, before GitHub's answer. */
  readonly beforeMerge?: (s: State) => void;
  /** What a person or GitHub does later, at `at`: a second round after the first ending. */
  readonly again?: { readonly at: number; readonly act: (s: State) => void };
}

const failing = (s: State) => {
  s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
};

const pending = (s: State, ...prs: ReadonlyArray<number>) => {
  for (const n of prs) s.checksOn.set(`pr-${n}-r1`, new Map([["ci", "Pending"]]));
};

/** Layer 2 leaves stack 10 for the trunk, as its author rebases it there. */
const unstack = (s: State) => {
  s.stacks.set(pr(10), [pr(1)]);
  s.pr(pr(2)).stack = Option.none();
  s.pr(pr(2)).baseRefName = "main";
};

export const KINDS: Record<string, Kind> = {
  // The job ejects PR 1 for its failed required check.
  jobChecksFail: {
    setup: (s) => {
      failing(s);
      s.addPr(pr(1));
    },
    prs: [1],
    labels: true,
  },
  // The job ejects a stack of two, whole, for its failed required check.
  jobChecksFailStack2: {
    setup: (s) => {
      failing(s);
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
    },
    prs: [1, 2],
    labels: true,
  },
  // The fork's author pushes while its job waits on checks: the job drops it.
  jobForkPushed: {
    setup: (s) => {
      s.addForkPr(pr(1));
      pending(s, 1);
    },
    prs: [1],
    webhooks: true,
    provoke: (s) => s.push(pr(1), "pr-1-pushed"),
    labels: true,
  },
  // A person takes the label off while the job waits on checks.
  jobUnlabelled: {
    setup: (s) => {
      s.addPr(pr(1));
      pending(s, 1);
    },
    prs: [1],
    provoke: (s) => {
      s.pr(pr(1)).labels = [];
    },
    labels: false,
  },
  // A person closes PR 1 while the job waits on checks.
  jobClosed: {
    setup: (s) => {
      s.addPr(pr(1));
      pending(s, 1);
    },
    prs: [1],
    provoke: (s) => {
      s.pr(pr(1)).state = "CLOSED";
    },
    labels: false,
  },
  // The job merges PR 1, and takes its label off.
  merged: {
    setup: (s) => s.addPr(pr(1)),
    prs: [1],
    labels: true,
  },
  // The job merges a stack of three, and takes their labels off.
  mergedStack3: {
    setup: (s) => s.addStack(pr(10), [pr(1), pr(2), pr(3)], [pr(1), pr(2), pr(3)]),
    prs: [1, 2, 3],
    labels: true,
  },
  // The fork's author pushes while it waits for its pull ref, before it joins: it is dropped,
  // ending no enqueue.
  forkPushedBeforeJoin: {
    setup: (s) => s.addForkPr(pr(1)),
    prs: [1],
    webhooks: true,
    provoke: (s) => s.push(pr(1), "pr-1-pushed"),
    labels: true,
  },
  // The sync drops a queued fork its author pushed to.
  syncForkPushed: {
    setup: (s) => s.addForkPr(pr(1)),
    prs: [1],
    webhooks: true,
    holds: true,
    beside: true,
    provoke: (s) => s.push(pr(1), "pr-1-pushed"),
    labels: true,
  },
  // The sync ejects a fork behind a strict trunk whose fork is gone: nothing can rebase it.
  syncForkBlocked: {
    setup: (s) => {
      s.addForkPr(pr(1));
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
      s.pr(pr(1)).headRepository = Option.none();
    },
    prs: [1],
    webhooks: true,
    beside: true,
    labels: true,
  },
  // The sync ejects a stack with a PR from a fork, whole: its lower layer without the label.
  syncForkStackLower: {
    setup: (s) => {
      s.addStack(pr(10), [pr(1), pr(3)], [pr(3)]);
      s.pr(pr(3)).isCrossRepository = true;
    },
    prs: [1, 3],
    labels: true,
  },
  // The sync ejects a stack with a PR from a fork, whole.
  syncForkStack: {
    setup: (s) => {
      s.addStack(pr(10), [pr(1), pr(3)], [pr(1), pr(3)]);
      s.pr(pr(3)).isCrossRepository = true;
    },
    prs: [1, 3],
    labels: true,
  },
  // A fork PR is stacked on a queued stack, unlabeled: the stack is ejected whole, the fork layer,
  // never queued, too, with an exit of no enqueue.
  syncForkLayerJoins: {
    setup: (s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]),
    prs: [1, 2, 3],
    holds: true,
    provoke: (s) => {
      s.addPr(pr(3));
      const p = s.pr(pr(3));
      p.labels = [];
      p.baseRefName = "pr-2";
      p.stack = Option.some({ number: 10, baseRefName: "main" });
      p.isCrossRepository = true;
      s.stacks.get(pr(10))?.push(pr(3));
    },
    labels: true,
  },
  // A person takes the label off PR 1 while it waits in the lane.
  syncUnlabelled: {
    setup: (s) => s.addPr(pr(1)),
    prs: [1],
    holds: true,
    provoke: (s) => {
      s.pr(pr(1)).labels = [];
    },
    labels: false,
  },
  // PR 1 is retargeted from `main` to `release`, both configured, while it waits in the lane: its
  // enqueue on `main` ends, and one on `release` begins.
  retargeted: {
    setup: (s) => {
      s.addBranch("release");
      s.config = Option.some(RELEASE);
      s.addPr(pr(1));
    },
    prs: [1],
    holds: true,
    provoke: (s) => s.retarget(pr(1), "release"),
    labels: false,
  },
  // Layer 2 leaves its stack for the trunk, keeping its label: its stack's enqueue ends, and one
  // of its own begins.
  unstackKeep: {
    setup: (s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]),
    prs: [1, 2],
    holds: true,
    provoke: unstack,
    labels: false,
  },
  // Layer 2 leaves its stack for the trunk, keeping its label, while the stack's job waits on its
  // checks: the stack's enqueue of it ends, and it joins on its own only once that job is over.
  unstackRunning: {
    setup: (s) => {
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      pending(s, 1, 2);
    },
    prs: [1, 2],
    provoke: unstack,
    wakes: true,
    labels: false,
  },
  // Layer 2 leaves its stack for the trunk, its label taken off: its enqueue ends.
  unstackLose: {
    setup: (s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]),
    prs: [1, 2],
    holds: true,
    provoke: (s) => {
      unstack(s);
      s.pr(pr(2)).labels = [];
    },
    labels: false,
  },
  // A stack into `release`, whose layer 2 leaves it for `main` keeping its label: its enqueue on
  // `release` ends, and one on `main` begins once `release` let it go.
  unstackAcross: {
    setup: (s) => {
      s.addBranch("release");
      s.config = Option.some(RELEASE);
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      s.pr(pr(1)).baseRefName = "release";
      for (const n of [1, 2])
        s.pr(pr(n)).stack = Option.some({ number: pr(10), baseRefName: "release" });
    },
    prs: [1, 2],
    holds: true,
    provoke: unstack,
    labels: false,
  },
  // PR 1 is merged outside MergeLoop while it waits in the lane.
  mergedOutside: {
    setup: (s) => s.addPr(pr(1)),
    prs: [1],
    holds: true,
    provoke: (s) => {
      s.pr(pr(1)).state = "MERGED";
    },
    labels: false,
  },
  // The job ejects PR 1; a person queues it again five minutes on, and it is ejected again, the
  // second ending's trigger removal refused by GitHub once.
  ejectedTwice: {
    setup: (s) => {
      failing(s);
      s.addPr(pr(1));
    },
    prs: [1],
    labels: true,
    again: {
      at: 6 * MIN,
      act: (s) => {
        s.pr(pr(1)).labels = [TRIGGER];
        s.failingLabelRemovals = 1;
      },
    },
  },
  // Ten queued PRs lose their label and a queued fork is pushed to, all in one sync: more leave
  // than one sync takes.
  manyLeave: {
    setup: (s) => {
      for (let n = 1; n <= 10; n++) s.addPr(pr(n));
      s.addForkPr(pr(11));
    },
    prs: [11, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    webhooks: true,
    holds: true,
    // Once the fork has joined, its pull ref read.
    provokeAt: 5 * MIN,
    provoke: (s) => {
      for (let n = 1; n <= 10; n++) s.pr(pr(n)).labels = [];
      s.push(pr(11), "pr-11-pushed");
    },
    labels: true,
  },
  // Ten queued PRs and a stack's upper layer lose their label in one sync, while the stack's lower
  // layer leaves it keeping its label: more leave than one sync takes, the stack among them, and
  // its layer joins on its own.
  manyLeaveUnstack: {
    setup: (s) => {
      for (let n = 1; n <= 10; n++) s.addPr(pr(n));
      s.addStack(pr(30), [pr(11), pr(12)], [pr(11), pr(12)]);
    },
    prs: [11, 12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    holds: true,
    provoke: (s) => {
      for (let n = 1; n <= 10; n++) s.pr(pr(n)).labels = [];
      s.pr(pr(12)).labels = [];
      s.stacks.set(pr(30), [pr(12)]);
      s.pr(pr(11)).stack = Option.none();
      s.pr(pr(11)).baseRefName = "main";
      s.pr(pr(12)).baseRefName = "main";
    },
    labels: false,
  },
  // A stack of three waits while another PR's job runs; its lower layer leaves it keeping its
  // label, and its top loses its label: the job's own sync sees the stack reshaped.
  runningUnstack: {
    setup: (s) => s.addStack(pr(30), [pr(11), pr(12), pr(13)], [pr(11), pr(12), pr(13)]),
    prs: [11, 12, 13],
    beside: true,
    provoke: (s) => {
      s.stacks.set(pr(30), [pr(12), pr(13)]);
      s.pr(pr(11)).stack = Option.none();
      s.pr(pr(11)).baseRefName = "main";
      s.pr(pr(12)).baseRefName = "main";
      s.pr(pr(13)).labels = [];
    },
    labels: false,
  },
  // A stack of two whose lower layer is unstacked and closed as GitHub merges the top: the layer
  // not merged with it ends its stack enqueue too.
  mergedLayerNotMerged: {
    setup: (s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]),
    beforeMerge: (s) => {
      s.stacks.set(pr(10), [pr(2)]);
      s.pr(pr(1)).stack = Option.none();
      s.pr(pr(1)).state = "CLOSED";
    },
    prs: [1, 2],
    labels: true,
  },
  // A failed PR whose new head passed its checks is queued again: its labels, then what says why.
  requeued: {
    setup: (s) => {
      s.addPr(pr(1));
      s.pr(pr(1)).labels = [FAILED];
      s.push(pr(1), "new");
    },
    prs: [1],
    beside: true,
    seed: Effect.flatMap(RepoStore, (store) =>
      store.transaction(store.setLabelHead(pr(1), `retry-checks:${FAILED}`, "old")),
    ),
    labels: true,
  },
};

/** Where the run is cut, about the commit `k0` that ends the enqueue (or queues it again). */
export const CUTS = [
  // That commit or one of the two before it: evicted (the object restarts) or failed (the step
  // fails and runs again).
  "evict-2",
  "evict-1",
  "evict-0",
  "fail-1",
  "fail-0",
  // Two faults: that commit fails, and so does the one two after it.
  "fail-0-twice",
  // The first label write of the ending: evicted before GitHub took it, or after.
  "labelEvictBefore",
  "labelEvictAfter",
  // GitHub refuses it once; or every label write of that PR, for good.
  "labelRefusedOnce",
  "labelRefusedForGood",
  // GitHub refuses every label write of the top layer only, for good.
  "labelRefusedOneLayer",
  // Two faults: the ending commit is evicted, and its first label write refused once.
  "evictThenRefused",
  // GitHub refuses the PR's label writes for five minutes from the first: an outage.
  "labelRefusedAWhile",
  // The trigger's removal refused once, the PR's author pushing a head meanwhile that the tick
  // queues again; the removal tried again is evicted after GitHub took it, and the object
  // restarts minutes later, with the re-queue's writes behind it.
  "evictedThenRequeued",
] as const;
export type Cut = (typeof CUTS)[number];

/** Who acts next, three deep: the tick, or the lanes' steps. */
export const ORDERS = ["tick-lane-tick", "lane-tick-lane"] as const;
/**
 * What a person does: nothing; puts the trigger on again, keeping the failed label, after the
 * first actor; puts the trigger on with no other label before it (`First`); takes the trigger off
 * after the first actor; or nothing, while the next read of GitHub after a label write of ours is
 * stale: it shows the labels, and their history, as they were before that write
 * (`staleRead`); or, as in the same second as the write, shows the labels as they were while its
 * history shows the write (`staleSameSecond`); takes the failed label off before the first actor
 * (`removesFailedFirst`); or takes the trigger off and puts it back 300 ms after the ending's
 * exit committed, before its label writes go (`labelAgainSameSecond`); or nothing, while the
 * next two reads of the ended PR show its history one event, or three, short of GitHub's
 * (`lagsOne`, `lagsThree`).
 */
export const PERSONS = [
  "nothing",
  "labelAgain",
  "labelAgainCleanFirst",
  "removes",
  "staleRead",
  "staleSameSecond",
  "removesFailedFirst",
  "labelAgainSameSecond",
  "lagsOne",
  "lagsThree",
] as const;
/** What the checks say from then on. */
export const CHECKS = ["pass", "fail"] as const;

export interface Case {
  readonly kind: string;
  readonly cut: Cut;
  readonly order: (typeof ORDERS)[number];
  readonly person: (typeof PERSONS)[number];
  readonly checks: (typeof CHECKS)[number];
}

const LABEL_CUTS: ReadonlyArray<Cut> = [
  "labelEvictBefore",
  "labelEvictAfter",
  "labelRefusedOnce",
  "labelRefusedForGood",
  "labelRefusedOneLayer",
  "evictThenRefused",
  "labelRefusedAWhile",
  "evictedThenRequeued",
];

/** The kinds whose ending puts the failed label on: what a re-queue takes off. */
const FAILS = ["jobChecksFail", "jobChecksFailStack2", "ejectedTwice"];

/** Why a combination cannot occur, or none. */
export const excluded = (
  c: Pick<Case, "kind" | "cut"> & Partial<Pick<Case, "person">>,
): string | undefined => {
  const kind = KINDS[c.kind] as Kind;
  if (LABEL_CUTS.includes(c.cut) && !kind.labels) {
    return "the queue writes no label of these PRs as this enqueue ends";
  }
  if (c.cut === "labelRefusedOneLayer" && kind.prs.length < 2) return "one PR: no other layer";
  if (c.cut === "evictedThenRequeued" && !FAILS.includes(c.kind)) {
    return "no ejection for its checks to queue again";
  }
  if (c.person === "removesFailedFirst" && ![...FAILS, "requeued"].includes(c.kind)) {
    return "no failed label to take off";
  }
  if (c.person === "labelAgainSameSecond" && !kind.labels) return "no label write to race";
  if (c.kind.startsWith("manyLeave") && c.person?.startsWith("labelAgain") === true) {
    return "eleven PRs queued again are eleven jobs, past the scripted rebaser's five";
  }
  return undefined;
};

export const cases = (kinds: ReadonlyArray<string>): ReadonlyArray<Case> =>
  kinds.flatMap((kind) =>
    CUTS.flatMap((cut) =>
      excluded({ kind, cut }) !== undefined
        ? []
        : ORDERS.flatMap((order) =>
            PERSONS.flatMap((person) =>
              excluded({ kind, cut, person }) !== undefined
                ? []
                : CHECKS.map((checks) => ({ kind, cut, order, person, checks })),
            ),
          ),
    ),
  );

/** The `i`-th person, or the next one after it, that `kind` and `cut` can take. */
const allowed = (kind: string, cut: Cut, i: number): Case["person"] => {
  for (let d = 0; d < PERSONS.length; d++) {
    const person = PERSONS[(i + d) % PERSONS.length] as Case["person"];
    if (excluded({ kind, cut, person }) === undefined) return person;
  }
  return "nothing";
};

/**
 * A fixed sample for the normal run: per kind, one of its cuts, turning with the kind, the other
 * dimensions turning with the kind and the cut.
 */
export const sample = (kinds: ReadonlyArray<string>): ReadonlyArray<Case> =>
  kinds.flatMap((kind, k) => {
    const cuts = CUTS.filter((cut) => excluded({ kind, cut }) === undefined);
    return [0].map((j) => {
      const i = k + j;
      return {
        kind,
        cut: cuts[(k + j * Math.ceil(cuts.length / 2)) % cuts.length] as Cut,
        order: ORDERS[i % ORDERS.length] as Case["order"],
        person: allowed(kind, cuts[(k + j * Math.ceil(cuts.length / 2)) % cuts.length] as Cut, i),
        checks: CHECKS[(k + j) % CHECKS.length] as Case["checks"],
      };
    });
  });

/** The cases that caught each defect planted back (the planting table): in the normal run too. */
export const PLANTED: ReadonlyArray<Case> = [
  {
    kind: "ejectedTwice",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "fail",
  },
  { kind: "manyLeave", cut: "evict-2", order: "tick-lane-tick", person: "nothing", checks: "pass" },
  {
    kind: "requeued",
    cut: "labelRefusedForGood",
    order: "tick-lane-tick",
    person: "removesFailedFirst",
    checks: "pass",
  },
  {
    kind: "mergedLayerNotMerged",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "jobChecksFail",
    cut: "labelEvictBefore",
    order: "tick-lane-tick",
    person: "labelAgainSameSecond",
    checks: "pass",
  },
  {
    kind: "jobChecksFail",
    cut: "evictedThenRequeued",
    order: "tick-lane-tick",
    person: "staleRead",
    checks: "pass",
  },
  {
    kind: "unstackAcross",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "syncForkBlocked",
    cut: "labelEvictAfter",
    order: "tick-lane-tick",
    person: "labelAgainCleanFirst",
    checks: "pass",
  },
  {
    kind: "forkPushedBeforeJoin",
    cut: "labelRefusedForGood",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "unstackKeep",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "jobChecksFail",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "forkPushedBeforeJoin",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "requeued",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "staleRead",
    checks: "fail",
  },
  {
    kind: "syncForkLayerJoins",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
  {
    kind: "mergedStack3",
    cut: "evict-2",
    order: "tick-lane-tick",
    person: "nothing",
    checks: "pass",
  },
];

/** A billing count, at the transaction it was told before: its record is the next. */
interface Count {
  readonly before: number;
}

/** A run of `kind`, with its review gate and billing recorded. */
const make = (kind: Kind, billed: Array<Count>) => {
  const run = Run.new(
    new Fake((s) => {
      kind.setup(s);
      // PR 20's job waits on its checks until the cut is over.
      if (kind.beside === true) {
        s.addPr(pr(20));
        pending(s, 20);
      }
    }),
  );
  if (kind.webhooks === true) run.config = { ...run.config, webhooks: true };
  const held = { value: kind.holds === true };
  run.review = {
    hold: (_, heads) =>
      held.value && !heads.some(([n]) => n === 20)
        ? Effect.succeedSome({ kind: "reviewing" } as const)
        : Effect.succeedNone,
  };
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.sync(() => void billed.push({ before: run.commits })),
  };
  return { run, held };
};

/** The first part, as every case plays it: up to the step that ends the enqueue. */
const start = (run: Run, kind: Kind) =>
  Effect.gen(function* () {
    // Not on a whole second, GitHub's clock behind the queue's.
    yield* TestClock.setTime(437);
    run.gh.state.githubSkew = -2_500;
    if (kind.again !== undefined) run.at(kind.again.at, kind.again.act);
    if (kind.seed !== undefined) yield* kind.seed;
    const first = pr(kind.prs[0] ?? 1);
    if (kind.webhooks === true) yield* run.labeled(first, run.gh.state.head(first));
    yield* run.entry((yield* Queue).wake);
    if (kind.provoke !== undefined) {
      const provoke = kind.provoke;
      run.at(kind.provokeAt ?? MIN, (s) =>
        kind.wakes === true
          ? Effect.andThen(
              Effect.sync(() => provoke(s)),
              Effect.flatMap(Queue, (q) => run.entry(q.wake)),
            )
          : provoke(s),
      );
    }
  });

const isLabelWrite = (name: string) => name === "addLabel" || name === "removeLabel";

/** `kind.beforeMerge`, run on the first merge call only. */
const beforeMerge = (kind: Kind) => {
  let done = false;
  return (s: State, name: string) => {
    if (done || name !== "merge" || kind.beforeMerge === undefined) return;
    done = true;
    kind.beforeMerge(s);
  };
};

/**
 * The commit, from 1, that ends the enqueue in the whole run, where the cuts go: the first exit of
 * any of its PRs; for a re-queue, the commit before its first label write.
 */
export const exitCommit = (kindName: string) =>
  Effect.gen(function* () {
    const kind = KINDS[kindName] as Kind;
    const { run } = make(kind, []);
    return yield* Effect.provide(
      Effect.gen(function* () {
        let requeuedAt: number | undefined;
        const merging = beforeMerge(kind);
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            merging(run.gh.state, name);
            if (isLabelWrite(name) && kind.prs.includes(args[1] as number)) {
              requeuedAt ??= run.commits;
            }
          });
        const ended = () =>
          kindName === "requeued"
            ? requeuedAt
            : Math.min(...kind.prs.map((n) => run.exitCommit.get(n) ?? Number.POSITIVE_INFINITY));
        yield* start(run, kind);
        yield* until(run, () => Number.isFinite(ended() ?? Number.POSITIVE_INFINITY));
        return ended() as number;
      }),
      run.layer,
    );
  });

const segments = (n: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* sql<{ seq: number; kind: string; at: number }>`
      SELECT seq, kind, at FROM events WHERE pr = ${n} ORDER BY seq`;
    const exits = yield* sql<{ outcome: string; joined: number | null }>`
      SELECT outcome, joined_seq AS joined FROM exits WHERE pr = ${n} ORDER BY seq`;
    return { events, exits };
  });

/** A comment that says a PR left the queue, or merged. */
const says = (c: string) =>
  /again to (retry|queue)/.test(c) || c.startsWith("Merged") || c.startsWith("Left the queue");
/** A comment that begins an enqueue. */
const begins = (c: string) =>
  c.startsWith("Added to the queue") || c.startsWith("CI on the new head");

/** A label write of ours, as GitHub took it: when, and when its commit decided it. */
interface Written {
  readonly pr: number;
  readonly label: string;
  readonly change: "add" | "remove";
  readonly at: number;
  readonly decided: number;
}

/** A person's change of a label, and when. */
interface Changed {
  readonly pr: number;
  readonly label: string;
  readonly change: "add" | "remove";
  readonly at: number;
}

/** What a case records as it plays, which the statements are checked against. */
interface Seen {
  readonly billed: Array<Count>;
  /** The write calls whose record did not commit after them, by PR and what they wrote. */
  readonly cutWrites: Array<readonly [number, string]>;
  readonly written: Array<Written>;
  readonly changed: Array<Changed>;
  /** When a person queued each PR again: comments decided after begin anew. */
  readonly relabelled: Map<number, number>;
  /** Each comment write tried, by PR: the PR's comment count before it, and when it was decided. */
  readonly commentCalls: Array<readonly [number, number, number]>;
  /** The stack each PR was set up in: its layers that join at one time are one enqueue. */
  readonly stackOf: Map<number, number>;
  /** Each PR as it was set up: its state, base, stack and head. */
  readonly first: Map<number, ReadonlyArray<string>>;
  /** The label events GitHub had before the case began. */
  readonly before: Set<object>;
  /** When the kind's provoke may have moved PRs between stacks. */
  restackedAt: number;
}

/** The statements, of PRs `prs`; billing of every PR. `quiet` once the repo is. */
const holds = (run: Run, seen: Seen, prs: ReadonlyArray<number>, what: string, quiet = false) =>
  Effect.gen(function* () {
    const lanes = yield* (yield* RepoStore).lanes;
    const units = new Set<string>();
    for (const n of [...new Set([...prs, 20])]) {
      const { events, exits } = yield* segments(n);
      const starts = events.filter((e) => e.kind === "enqueued");
      // One enqueue is billed once: layers that joined together, at one time, are one unit.
      // By the stack it joined in: as set up before the provoke, as GitHub shows it after.
      const now = run.gh.state.prs.get(pr(n));
      const stackNow =
        now === undefined
          ? seen.stackOf.get(n)
          : Option.getOrUndefined(Option.map(now.stack, (st) => st.number as number));
      for (const e of starts) {
        const stack = e.at < seen.restackedAt ? seen.stackOf.get(n) : stackNow;
        units.add(`${e.at}:${stack ?? n}`);
      }
      const seqs = starts.map((e) => e.seq);
      // 2: every exit names an enqueue of its PR, or none for a PR that left before it joined;
      // an enqueue has at most one, and once quiet, exactly one unless it is still in a lane.
      for (const x of exits) {
        expect([...seqs, null], `${what}: #${n}'s exit ${x.outcome} names its enqueue`).toContain(
          x.joined,
        );
        // Only an ejection ends what never joined: nothing else leaves a lane it was not in.
        if (x.joined === null)
          expect(x.outcome, `${what}: #${n} left before it joined`).toBe("ejected");
      }
      const entries = lanes.flatMap(({ lane }) =>
        lane.entries.filter((e) => Lane.prs(e).includes(pr(n))),
      );
      // 8: an enqueue ends cancelled only once someone other than MergeLoop took the trigger off
      // it, or off a layer of the stack it was set up in: a stack is cancelled whole.
      if (exits.some((x) => x.outcome === "cancelled")) {
        const stack = seen.stackOf.get(n);
        const of = [...run.gh.state.prs.keys()].filter(
          (m) => m === n || (stack !== undefined && seen.stackOf.get(m) === stack),
        );
        const byOther = of.some((m) =>
          run.gh.state
            .pr(pr(m))
            .labelEvents.some(
              (e) => e.kind === "unlabeled" && e.label === TRIGGER && e.byApp !== true,
            ),
        );
        expect(byOther, `${what}: #${n} cancelled with no one taking its label off`).toBe(true);
      }
      // 9: an enqueue ends dequeued only once something about its PR changed on GitHub.
      if (quiet && exits.some((x) => x.outcome === "dequeued")) {
        const p = run.gh.state.pr(pr(n));
        const unlabelled = p.labelEvents.some(
          (e) =>
            !seen.before.has(e) &&
            e.kind === "unlabeled" &&
            e.label === TRIGGER &&
            e.byApp !== true,
        );
        const was = seen.first.get(n);
        const changed = was === undefined || reshaped(was, shape(p));
        expect(unlabelled || changed, `${what}: #${n} dequeued with nothing changed`).toBe(true);
      }
      // A PR is in one entry of one lane at most.
      expect(entries.length, `${what}: #${n} in ${entries.length} entries`).toBeLessThanOrEqual(1);
      const inLane = entries.length > 0;
      for (const [i, s] of seqs.entries()) {
        const of = exits.filter((x) => x.joined === s).length;
        expect(of, `${what}: #${n} exits of one enqueue`).toBeLessThanOrEqual(1);
        // A PR in a lane is in its last enqueue, which has not ended.
        if (inLane && i === seqs.length - 1) {
          expect(of, `${what}: #${n} in a lane after its enqueue ${s} ended`).toBe(0);
        }
        if (quiet) {
          const open = i === seqs.length - 1 && inLane;
          expect(of, `${what}: #${n}'s enqueue ${s} ended once`).toBe(open ? 0 : 1);
        }
      }
      // 4: nothing recorded after a merge in its enqueue. A write GitHub refused for good is noted
      // where it happens: that is GitHub's, not the enqueue's.
      for (const [i, s] of seqs.entries()) {
        const next = seqs[i + 1] ?? Number.POSITIVE_INFINITY;
        const of = events
          .filter((e) => e.seq >= s && e.seq < next && e.kind !== "write-dropped")
          .map((e) => e.kind);
        const at = of.indexOf("merged");
        if (at >= 0) expect(of.slice(at + 1), `${what}: #${n} after its merge`).toEqual([]);
      }
      // 1: a PR MergeLoop merged ends its enqueue merged, nothing else; once quiet, it has.
      if (run.gh.writes("merge").some(([m]) => m === n) && seqs.length > 0) {
        const last = seqs.at(-1) as number;
        const of = exits.filter((x) => x.joined === last).map((x) => x.outcome);
        expect(of, `${what}: #${n} merged by MergeLoop`).toEqual(
          quiet ? ["merged"] : of.length === 0 ? [] : ["merged"],
        );
      }
      // 3: the comment that says why is its enqueue's last, and the only one. A write made again
      // because its record was cut is the same comment; any other repeat counts.
      const again = seen.cutWrites.filter(([m]) => m === n).map(([, c]) => c);
      let said = 0;
      let before: string | undefined;
      const relabelled = seen.relabelled.get(n);
      let anew = relabelled !== undefined;
      for (const [i, c] of run.commentsOn(pr(n)).entries()) {
        // The comment at `i` is the last write tried while the PR had `i`: the one that was made.
        const decided = seen.commentCalls.findLast(([m, k]) => m === n && k === i)?.[2];
        if (anew && decided !== undefined && decided > (relabelled as number)) {
          anew = false;
          said = 0;
        }
        const redo = c === before ? again.indexOf(c) : -1;
        before = c;
        if (redo >= 0) {
          again.splice(redo, 1);
          continue;
        }
        if (begins(c)) said = 0;
        else if (says(c)) {
          said += 1;
          expect(said, `${what}: #${n} said twice why it left: ${c}`).toBe(1);
        } else {
          expect(said, `${what}: #${n} said more after it left: ${c}`).toBe(0);
        }
      }
    }
    // 5: billing told of each committed enqueue once, a count made again after its record was cut
    // aside, and of none that did not commit.
    const made = seen.billed.filter((b) => !run.uncommitted.has(b.before + 1)).length;
    if (quiet) expect(made, `${what}: billed per enqueue`).toBe(units.size);
    else expect(made, `${what}: billed per enqueue`).toBeLessThanOrEqual(units.size);
    // 6: no write of ours changed a label a person changed after the write was decided.
    for (const w of seen.written) {
      const over = seen.changed.find(
        (p) =>
          p.pr === w.pr &&
          p.label === w.label &&
          p.change !== w.change &&
          p.at > w.decided &&
          p.at < w.at,
      );
      expect(over, `${what}: #${w.pr} ${w.label} written over a person's change`).toBeUndefined();
    }
  });

/** 7: once quiet, an open PR with the trigger label is in a lane, or its removal was refused. */
const noneSkipped = (run: Run, prs: ReadonlyArray<number>, what: string) =>
  Effect.gen(function* () {
    const lanes = yield* (yield* RepoStore).lanes;
    const effects = yield* (yield* QueueStore).labelEffects;
    for (const n of prs) {
      const p = run.gh.state.pr(pr(n));
      if (p.state !== "OPEN" || !p.labels.includes(TRIGGER)) continue;
      const queued = lanes.some(({ lane }) =>
        lane.entries.some((e) => Lane.prs(e).includes(pr(n))),
      );
      const refused = effects.some(
        (e) =>
          e.pr === n &&
          e.refused &&
          (e.op as { change: string; label: string }).change === "remove" &&
          (e.op as { label: string }).label === TRIGGER,
      );
      expect(
        queued || refused,
        `${what}: #${n} carries ${p.labels.join(", ")} outside the queue`,
      ).toBe(true);
    }
  });

/** One step of the queue but `except`'s, as an alarm makes it, an eviction replayed after. */
/**
 * One step of the queue but `except`'s, as an alarm makes it: the server builds the queue afresh
 * for each alarm, so nothing of a step's memory outlives it but what it stored.
 */
const step = (run: Run, except: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      Effect.provide(
        Effect.gen(function* () {
          const q = yield* Queue;
          yield* run.results(q);
          return yield* q.step(except);
        }),
        Layer.fresh(Queue.layer(REPO)),
      ),
    );
    if (Exit.isFailure(exit)) {
      const defect = Result.getOrUndefined(Cause.findDefect(exit.cause));
      if (defect instanceof Evicted) run.evictions += 1;
      else if (defect !== undefined) return yield* Effect.failCause(exit.cause);
      // A commit the store refused for an ending in part is the step's defect, not a fault.
      const failed = Result.getOrUndefined(Cause.findError(exit.cause));
      const why = (failed as { error?: { message?: string } } | undefined)?.error?.message ?? "";
      if (
        /ending left its entry|without its end|has its exit already|one entry of one lane/.test(why)
      ) {
        return yield* Effect.die(new Error(`a step ended an enqueue in part: ${why}`));
      }
    }
  });

/** Steps, as the alarms make them, until `done`: the reference run and each case alike. */
const until = (run: Run, done: () => boolean) =>
  Effect.gen(function* () {
    const q = yield* Queue;
    for (let i = 0; i < 400 && !done(); i++) {
      yield* step(run, []);
      const next = yield* q.nextAlarm;
      if (Option.isSome(next)) yield* TestClock.setTime(Math.max(next.value, yield* now));
      else yield* TestClock.adjust(Duration.seconds(10));
    }
    expect(done(), "the run reaches the step that ends the enqueue").toBe(true);
  });

const TRUNKS = ["main", "release"];

/** What of a PR a leaving answers to, but its labels: its state, base, stack and head. */
const shape = (p: State["prs"] extends Map<number, infer P> ? P : never) => [
  p.state,
  p.baseRefName,
  JSON.stringify(Option.getOrNull(p.stack)),
  p.headRefOid,
];

/** Whether a PR's shape changed: a head the queue rebased to (`-r<n>`) is its own, no change. */
const reshaped = (was: ReadonlyArray<string>, now: ReadonlyArray<string>) =>
  was.some((v, i) => v !== now[i] && !(i === 3 && /-r\d+$/.test(now[i] ?? "")));

export const play = (c: Case, k0: number) => {
  const kind = KINDS[c.kind] as Kind;
  const seen: Seen = {
    billed: [],
    cutWrites: [],
    written: [],
    changed: [],
    relabelled: new Map(),
    commentCalls: [],
    stackOf: new Map(),
    first: new Map(),
    before: new Set(),
    restackedAt: kind.provoke === undefined ? Number.POSITIVE_INFINITY : (kind.provokeAt ?? MIN),
  };
  const { run, held } = make(kind, seen.billed);
  for (const [stack, layers] of run.gh.state.stacks) {
    for (const n of layers) seen.stackOf.set(n, stack);
  }
  for (const [n, p] of run.gh.state.prs) {
    seen.first.set(n, shape(p));
    for (const e of p.labelEvents) seen.before.add(e);
  }
  const prs = kind.prs;
  const what = `${c.kind}, ${c.cut}, ${c.order}, ${c.person}, ${c.checks}`;
  const top = prs.at(-1) as number;
  // The cut.
  let cut = false;
  let refuseFor: number | undefined;
  if (c.cut.startsWith("evict-")) run.commitFault = k0 - Number(c.cut.slice(6));
  else if (c.cut === "fail-0-twice") run.commitFails = [k0, k0 + 2];
  else if (c.cut.startsWith("fail-")) run.commitFails = [k0 - Number(c.cut.slice(5))];
  else if (c.cut === "evictThenRefused") run.commitFault = k0;
  return Effect.provide(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pendingComments: Array<readonly [number, number, string]> = [];
      let staleDone = false;
      // `staleSameSecond`: the labels before our first write, shown to the next read after it,
      // with the history as it is then.
      let lagged = false;
      // `labelRefusedAWhile`: until when GitHub refuses the PR's label writes.
      let refuseUntil = Number.POSITIVE_INFINITY;
      // `evictedThenRequeued`: the removal refused once, then evicted after GitHub took it.
      let requeuedStage = 0;
      // `labelAgainSameSecond`: done once.
      let raced = false;
      // `lagsOne`, `lagsThree`: done once.
      let lagging = false;
      const queue = yield* Queue;
      const merging = beforeMerge(kind);
      // Every call: what the cut does, what the person's stale read shows, and each write's record.
      run.onCall = (n, name, args) =>
        Effect.gen(function* () {
          const s = run.gh.state;
          const target = args[1] as number;
          merging(s, name);
          if (name === "stickyComment") {
            pendingComments.push([run.commits + 1, target, args[2] as string]);
            const [row] = yield* sql<{ at: number }>`SELECT at FROM outbox
              WHERE pr = ${target} AND delivered IS NULL AND refused = 0 AND settled IS NULL
              ORDER BY seq LIMIT 1`;
            seen.commentCalls.push([target, run.commentsOn(pr(target)).length, row?.at ?? 0]);
          }
          // A person takes the trigger off and puts it back, 300 ms after the ending's commit,
          // before its label writes: on the delivery's read of the PR.
          if (
            c.person === "labelAgainSameSecond" &&
            !raced &&
            name === "pullRequest" &&
            prs.includes(target) &&
            run.exitCommit.has(target) &&
            s.pr(pr(target)).state === "OPEN" &&
            !s.pr(pr(target)).isCrossRepository &&
            s.pr(pr(target)).labels.includes(TRIGGER)
          ) {
            raced = true;
            yield* TestClock.adjust(300);
            const at = yield* now;
            const p = s.pr(pr(target));
            const was = [...p.labels];
            p.labels = was.filter((l) => l !== TRIGGER);
            p.labels = was;
            // A layer labeled again is its stack labeled again: each layer's round begins anew.
            const stackOf = (n: number) =>
              Option.getOrUndefined(Option.map(s.pr(pr(n)).stack, (st) => st.number));
            const stack = stackOf(target);
            for (const n of prs) {
              if (n === target || (stack !== undefined && stackOf(n) === stack)) {
                seen.relabelled.set(n, at);
              }
            }
            seen.changed.push({ pr: target, label: TRIGGER, change: "remove", at });
            seen.changed.push({ pr: target, label: TRIGGER, change: "add", at });
          }
          // The next two reads of the ended PR, from its ending on, lag its history.
          if (
            c.person.startsWith("lags") &&
            !lagging &&
            (name === "pullRequest" || name === "snapshot") &&
            prs.some((n) => run.exitCommit.has(n))
          ) {
            lagging = true;
            const n = prs.find((m) => run.exitCommit.has(m)) as number;
            const short = c.person === "lagsOne" ? 1 : 3;
            const window = s.pr(pr(n)).labelEvents;
            s.laggingTimelines.set(pr(n), [window.slice(0, Math.max(0, window.length - short)), 2]);
          }
          if (!isLabelWrite(name)) return;
          // The write's own decision: the first write left of its PR is the one the outbox makes.
          const [row] = yield* sql<{ decided: number | null }>`SELECT decided FROM outbox
            WHERE pr = ${target} AND delivered IS NULL AND refused = 0 AND settled IS NULL
            ORDER BY seq LIMIT 1`;
          const label = args[2] as string;
          if (row?.decided !== undefined && row.decided !== null) {
            seen.written.push({
              pr: target,
              label,
              change: name === "addLabel" ? "add" : "remove",
              at: yield* now,
              decided: row.decided,
            });
          }
          // The next snapshot after our first label write is stale: it shows the PR, labels and
          // their history, as they were before the write.
          if (c.person === "staleSameSecond" && !lagged && s.pr(pr(target)).state === "OPEN") {
            lagged = true;
            s.lagLabels(pr(target), 1);
          }
          if (c.person === "staleRead" && !staleDone && s.pr(pr(target)).state === "OPEN") {
            staleDone = true;
            s.freeze(pr(target), 1);
          }
          if (refuseFor === target && (yield* now) < refuseUntil) s.failNext.push(name);
          // The removal tried again, evicted after GitHub took it.
          if (requeuedStage === 1 && name === "removeLabel" && args[2] === TRIGGER) {
            requeuedStage = 2;
            run.fault = { at: n, when: "after" };
          }
          if (cut || !prs.includes(target)) return;
          switch (c.cut) {
            case "labelEvictBefore":
              cut = true;
              run.fault = { at: n, when: "before" };
              break;
            case "labelEvictAfter":
              cut = true;
              run.fault = { at: n, when: "after" };
              break;
            case "labelRefusedOnce":
            case "evictThenRefused":
              if (c.cut === "evictThenRefused" && run.evictions === 0) return;
              cut = true;
              s.failNext.push(name);
              break;
            case "labelRefusedForGood":
              cut = true;
              refuseFor = target;
              s.failNext.push(name);
              break;
            case "labelRefusedOneLayer":
              cut = true;
              refuseFor = top;
              if (target === top) s.failNext.push(name);
              break;
            case "labelRefusedAWhile":
              cut = true;
              refuseFor = target;
              refuseUntil = (yield* now) + 5 * MIN;
              s.failNext.push(name);
              break;
            case "evictedThenRequeued":
              // The ejection's trigger removal, refused once; the author pushes a head that
              // passes, and the tick, woken, queues it again before the removal is tried again.
              if (name !== "removeLabel" || args[2] !== TRIGGER) return;
              cut = true;
              requeuedStage = 1;
              s.failNext.push(name);
              s.push(pr(target), `pr-${target}-again`);
              s.checksOn.set(`pr-${target}-again`, new Map([["ci", "Passed"]]));
              yield* queue.wake;
              break;
          }
        }).pipe(Effect.orDie);
      // A comment write whose record did not commit after it is made again: the same comment.
      const settleComments = () => {
        for (let i = pendingComments.length - 1; i >= 0; i--) {
          const [next, n, body] = pendingComments[i] as readonly [number, number, string];
          if (run.commits < next) continue;
          if (run.uncommitted.has(next)) seen.cutWrites.push([n, body]);
          pendingComments.splice(i, 1);
        }
      };
      const cutDone = () =>
        c.cut === "evictedThenRequeued"
          ? requeuedStage === 2
          : LABEL_CUTS.includes(c.cut)
            ? cut
            : run.evictions > 0 ||
              (run.commitFails.length > 0 && run.commits >= (run.commitFails[0] as number));
      yield* start(run, kind);
      // Up to the cut, as the reference run went.
      yield* until(run, () => {
        settleComments();
        return cutDone();
      });
      run.fault = undefined;
      run.commitFault = undefined;
      // A second failure, if the cut has one, is a later commit's.
      run.commitFails = run.commitFails.slice(1);
      // The checks from now on; the gate holds nothing more, so what is queued can merge. PR 20's
      // job keeps waiting on its checks through the actors: its steps sync the lane as they wait.
      for (const sha of [...run.gh.state.checksOn.keys()]) {
        if (!sha.startsWith("pr-20-")) run.gh.state.checksOn.delete(sha);
      }
      run.gh.state.checks = new Map([["ci", c.checks === "pass" ? "Passed" : "Failed"]]);
      held.value = false;
      // Both the tick and the lanes' steps are due.
      yield* TestClock.adjust(Duration.minutes(2));
      const lanes = TRUNKS.map(Loop.laneKey);
      const actors =
        c.order === "tick-lane-tick" ? ["tick", "lane", "tick"] : ["lane", "tick", "lane"];
      const person = Effect.gen(function* () {
        const s = run.gh.state;
        const at = yield* now;
        for (const n of prs) {
          const p = s.pr(pr(n));
          if (p.state !== "OPEN") continue;
          const was = [...p.labels];
          if (c.person === "removes") {
            p.labels = p.labels.filter((l) => l !== TRIGGER);
          } else if (c.person === "removesFailedFirst") {
            p.labels = p.labels.filter((l) => l !== FAILED);
          } else {
            seen.relabelled.set(n, at);
            p.labels = c.person.startsWith("labelAgainClean")
              ? [TRIGGER]
              : [...p.labels.filter((l) => l !== TRIGGER), TRIGGER];
          }
          for (const label of new Set([...was, ...p.labels])) {
            if (was.includes(label) !== p.labels.includes(label)) {
              seen.changed.push({
                pr: n,
                label,
                change: was.includes(label) ? "remove" : "add",
                at,
              });
            }
          }
          // GitHub delivers a webhook again when its delivery fails.
          if (p.isCrossRepository && c.person !== "removes" && c.person !== "removesFailedFirst") {
            yield* Effect.retry(run.labeled(pr(n), p.headRefOid), { times: 1 });
          }
        }
        yield* TestClock.adjust(Duration.minutes(1));
      });
      const acts =
        c.person !== "nothing" &&
        !c.person.startsWith("stale") &&
        !c.person.startsWith("lags") &&
        !c.person.endsWith("SameSecond");
      const first = c.person.endsWith("First");
      if (first) yield* person;
      for (const [i, actor] of actors.entries()) {
        yield* step(run, actor === "tick" ? lanes : [Loop.TICK]);
        settleComments();
        yield* holds(run, seen, prs, `${what}, after ${actor} ${i + 1}`);
        if (i === 0 && !first && acts) yield* person;
      }
      run.gh.state.checksOn.clear();
      // A run that never quiets says first which statement its steps broke, if one.
      const quiet = yield* Effect.exit(run.quiet(3_000));
      settleComments();
      if (Exit.isFailure(quiet)) {
        yield* holds(run, seen, prs, `${what}, not quiet`);
        return yield* Effect.failCause(quiet.cause);
      }
      yield* holds(run, seen, prs, `${what}, once quiet`, true);
      yield* noneSkipped(run, prs, `${what}, once quiet`);
    }),
    run.layer,
  );
};

const now = Effect.clockWith((c) => c.currentTimeMillis);
