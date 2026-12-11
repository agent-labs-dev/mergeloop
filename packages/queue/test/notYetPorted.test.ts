// What this layer of the port refuses: a stack, and a unit with a PR from a fork, each come with a
// layer further up. Until then the loop acts on neither on any path: each test puts one where that
// path finds it, as a later version's state would, and the step fails loudly (`NotPorted`) with
// nothing written to GitHub, no sandbox job, and nothing merged. The layer that ports a kind takes
// it out of `KINDS`.
import { describe, expect, it } from "@effect/vitest";
import { Job, Lane, type PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { laneKey } from "../src/Loop.ts";
import {
  encodeJob,
  encodeMerge,
  encodeReason,
  encodeSettings,
  type JobRun,
  type ResumeRun,
  type Waiting,
} from "../src/Run.ts";
import { defaultSettings } from "../src/Seams.ts";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

/** The feature a failed tick's step named as not ported, if that is how it failed. */
const notPorted = (ran: Result.Result<unknown, unknown>): string | undefined => {
  if (Result.isSuccess(ran)) return undefined;
  const error = (ran.failure as { readonly error?: { readonly _tag?: string; feature?: string } })
    .error;
  return error?._tag === "NotPorted" ? error.feature : undefined;
};

type Kind = "forks" | "stacks";

/** The kinds this layer refuses: rewrite/ts-queue-13-stacks and -15-forks take theirs out. */
const KINDS: ReadonlyArray<Kind> = ["forks", "stacks"];

/** A unit of `kind` on GitHub, `labeled` or not: PR 1 from a fork, or stack 10 of PRs 1 and 2. */
const unitOf = (kind: Kind, s: State, labeled: boolean): void => {
  if (kind === "forks") {
    s.addForkPr(1);
    if (!labeled) s.pr(1).labels = [];
  } else s.addStack(10, [1, 2], labeled ? [2] : []);
};

/** The unit's number, and its lane entry as a version that queues it saves it. */
const entryOf = (kind: Kind): [PrNumber, Lane.Candidate] => {
  const number = (kind === "forks" ? 1 : 10) as PrNumber;
  return [
    number,
    {
      number,
      priority: false,
      hold: Option.none(),
      summary: Lane.emptyPrSummary,
      layers: kind === "stacks" ? [1 as PrNumber, 2 as PrNumber] : [],
      pin: kind === "forks" ? Option.some("pr-1-v0") : Option.none(),
      labeled: kind === "stacks" ? [2 as PrNumber] : [],
    },
  ];
};

/** `main`'s lane with the unit's entry active. */
const laneWith = (kind: Kind): Lane.Lane => {
  const [number, candidate] = entryOf(kind);
  const [synced] = Lane.sync(Lane.emptyLane, [candidate]);
  return Lane.activate(synced, number);
};

/** The unit's job, as a version that runs it saves it, `waiting` for what comes next. */
const runOf = (kind: Kind, waiting: Waiting): JobRun => {
  const [number] = entryOf(kind);
  const prs = kind === "stacks" ? [1, 2] : [1];
  return {
    kind: "job",
    id: `main/${number}/1`,
    unit: {
      number,
      base: "main",
      stacked: kind === "stacks",
      layers: prs.map((n) => ({
        number: n as PrNumber,
        head: `pr-${n}-v0`,
        headRefName: `pr-${n}`,
        isCrossRepository: kind === "forks",
      })),
    },
    settings: encodeSettings(defaultSettings()),
    snap: {
      trunkSha: "main",
      defaultBranch: "main",
      mergeMethod: "merge",
      mergeMethods: ["merge"],
    },
    job: encodeJob(Job.start(number, 0)),
    heads: [],
    failing: 0,
    unreported: [],
    publishedAt: 0,
    maySkipRebase: true,
    asIs: false,
    agent: true,
    jobs: 0,
    fixesCounted: false,
    syncedAt: 0,
    waiting,
  };
};

/** The merge of the unit a version that merges it asked for. */
const mergeOf = (kind: Kind): Lane.PendingMerge => {
  const [number] = entryOf(kind);
  const prs = (kind === "stacks" ? [1, 2] : [1]) as Array<PrNumber>;
  const top = prs[prs.length - 1] ?? number;
  return { number, prs, top, head: `pr-${top}-v0` };
};

/** That merge, still pending on GitHub, as the run that polls it. */
const pollOf = (kind: Kind): ResumeRun => ({
  kind: "resume",
  merge: encodeMerge(mergeOf(kind)),
  uuid: "u",
  method: "merge",
  retried: false,
  since: 0,
  settings: encodeSettings(defaultSettings()),
});

/** The unit queued and its job in `main`'s lane, due now. */
const running = (kind: Kind, waiting: Waiting) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const q = yield* QueueStore;
    yield* seed(store.transaction(store.saveLane("main", laneWith(kind))));
    yield* seed(q.saveRun("main", runOf(kind, waiting)));
    yield* seed(q.armBy(laneKey("main"), 0));
  });

/** What reached GitHub or a sandbox for a unit: every write but the repo's labels made once. */
const acted = (run: Run) => run.gh.log.filter(([name]) => name !== "createLabel");

/** Three ticks in a row each refuse `kind`, and nothing reached GitHub or a sandbox. */
const refusedThrice = (run: Run, kind: Kind) =>
  Effect.gen(function* () {
    for (let i = 0; i < 3; i++) expect(notPorted(yield* run.tryTick())).toBe(kind);
    expect(acted(run)).toEqual([]);
    expect(run.merged()).toEqual([]);
  });

describe("not yet ported", () => {
  for (const kind of KINDS) {
    describe(kind, () => {
      it.effect("isRefusedAtItsJoinNeverQueued", () => {
        const run = Run.new(new Fake((s) => unitOf(kind, s, true)));
        run.config = { ...run.config, webhooks: true };
        return against(
          run,
          Effect.gen(function* () {
            yield* refusedThrice(run, kind);
            expect(yield* run.lane()).toEqual([]);
          }),
        );
      });

      // A draft would join on hold, with a comment, and start no job.
      it.effect("isRefusedAtItsJoinOnHoldNeverWritten", () => {
        const run = Run.new(
          new Fake((s) => {
            unitOf(kind, s, true);
            s.pr(1).isDraft = true;
          }),
        );
        return against(
          run,
          Effect.gen(function* () {
            yield* refusedThrice(run, kind);
            expect(yield* run.lane()).toEqual([]);
          }),
        );
      });

      // Unlabeled, it would leave the queue with a comment: the entry is refused first.
      it.effect("isRefusedAsALanesEntryNeverWritten", () => {
        const run = Run.new(new Fake((s) => unitOf(kind, s, false)));
        return against(
          run,
          Effect.gen(function* () {
            yield* seed(
              (yield* RepoStore).transaction((yield* RepoStore).saveLane("main", laneWith(kind))),
            );
            yield* refusedThrice(run, kind);
            expect((yield* run.lane()).length).toBe(1);
          }),
        );
      });

      // Ejected with its retry mark, pushed to a head whose checks pass: a re-queue would put the
      // trigger label back. A fork's is never re-queued, as the Rust's; a stack's is refused.
      it.effect("isNeverQueuedAgainNorWritten", () => {
        const run = Run.new(
          new Fake((s) => {
            unitOf(kind, s, false);
            s.pr(1).labels = [FAILED];
            s.push(1, "pr-1-v1");
            s.required = ["ci"];
            s.checks.set("ci", "Passed");
          }),
        );
        return against(
          run,
          Effect.gen(function* () {
            yield* seed((yield* RepoStore).setLabelHead(1, `retry-checks:${FAILED}`, "pr-1-v0"));
            yield* run.tryTick();
            yield* run.tryTick();
            expect(acted(run)).toEqual([]);
            expect(run.labels(1)).toEqual([FAILED]);
            expect(run.merged()).toEqual([]);
          }),
        );
      });

      // A job running when its kind is reached, and one about to eject it: neither step acts.
      const steps: ReadonlyArray<[string, Waiting]> = [
        ["Running", { kind: "none" }],
        [
          "Ejecting",
          { kind: "eject", reason: encodeReason({ kind: "RebaseFailed", reason: "x" }) },
        ],
      ];
      for (const [what, waiting] of steps) {
        it.effect(`isRefusedAsAJob${what}NeverActedOn`, () => {
          const run = Run.new(new Fake((s) => unitOf(kind, s, true)));
          return against(
            run,
            Effect.gen(function* () {
              yield* running(kind, waiting);
              yield* refusedThrice(run, kind);
              expect(run.rebase.started).toEqual([]);
            }),
          );
        });
      }

      // Unlabeled and merged on GitHub: resumed, its merge would be seen through, its labels
      // and comments written. Merging, it would be polled.
      it.effect("isRefusedAsAMergeToResumeNeverActedOn", () => {
        const run = Run.new(
          new Fake((s) => {
            unitOf(kind, s, false);
            for (const n of mergeOf(kind).prs) s.mergeCommits.set(n, `merge-${n}`);
          }),
        );
        return against(
          run,
          Effect.gen(function* () {
            const store = yield* RepoStore;
            const lane = { ...laneWith(kind), merging: Option.some(mergeOf(kind)) };
            yield* seed(store.transaction(store.saveLane("main", lane)));
            yield* refusedThrice(run, kind);
          }),
        );
      });

      // A fork's entry the Rust saved has no heads: only GitHub says it is a fork, by the tick's
      // read when the PR is labeled, else by a read of the PR itself.
      for (const labeled of kind === "forks" ? [true, false] : []) {
        it.effect(
          `isRefusedAsAMergeToResumeOfAnEntryWithNoHeads_${labeled ? "labeled" : "unlabeled"}`,
          () => {
            const run = Run.new(
              new Fake((s) => {
                unitOf(kind, s, labeled);
                s.mergeCommits.set(1, "merge-1");
              }),
            );
            return against(
              run,
              Effect.gen(function* () {
                const store = yield* RepoStore;
                const [number, candidate] = entryOf(kind);
                const [synced] = Lane.sync(Lane.emptyLane, [{ ...candidate, pin: Option.none() }]);
                const lane = {
                  ...Lane.activate(synced, number),
                  merging: Option.some(mergeOf(kind)),
                };
                yield* seed(store.transaction(store.saveLane("main", lane)));
                yield* refusedThrice(run, kind);
              }),
            );
          },
        );
      }

      it.effect("isRefusedAsAMergeToPollNeverActedOn", () => {
        const run = Run.new(new Fake((s) => unitOf(kind, s, true)));
        return against(
          run,
          Effect.gen(function* () {
            const store = yield* RepoStore;
            const q = yield* QueueStore;
            const lane = { ...laneWith(kind), merging: Option.some(mergeOf(kind)) };
            yield* seed(store.transaction(store.saveLane("main", lane)));
            yield* seed(q.saveRun("main", pollOf(kind)));
            yield* seed(q.armBy(laneKey("main"), 0));
            yield* refusedThrice(run, kind);
          }),
        );
      });
    });
  }
});

// Each kind held where the store can hold one, as a later version would leave it: three ticks, and
// every step they let run, write nothing to GitHub and start no sandbox job. Where a step would act
// on it, the step is refused (`NotPorted`); a fork is never queued again, as the Rust's, so its
// re-queue acts on nothing.
type Held = "forks" | "stacks" | "forkStacks";

/** The kinds this layer refuses: rewrite/ts-queue-13-stacks and -15-forks take theirs out. */
const HELD: ReadonlyArray<Held> = ["forks", "stacks", "forkStacks"];

/** What a refusal of `kind` may name: a stack with a fork layer is either, until stacks come. */
const named = (kind: Held): ReadonlyArray<string> =>
  kind === "forks" ? ["forks"] : kind === "stacks" ? ["stacks"] : ["forks", "stacks"];

/** On GitHub: PR 1 from a fork, or stack 10 of PRs 1 and 2, its PR 2 from a fork for `forkStacks`. */
const heldOn = (kind: Held, s: State, labeled: boolean): void => {
  if (kind === "forks") {
    s.addForkPr(1);
    if (!labeled) s.pr(1).labels = [];
    return;
  }
  s.addStack(10, [1, 2], labeled ? [2] : []);
  if (kind === "forkStacks") {
    const pr = s.pr(2);
    pr.isCrossRepository = true;
    pr.maintainerCanModify = true;
    pr.headRepository = Option.some({ nameWithOwner: "someone/r", owner: { kind: "User" } });
  }
};

/** Its lane entry as a version saves it; `carried`, as one carried over from before forks had heads. */
const heldEntry = (kind: Held, carried: boolean): Lane.Lane => {
  const stacked = kind !== "forks";
  const number = (stacked ? 10 : 1) as PrNumber;
  const [synced] = Lane.sync(Lane.emptyLane, [
    {
      number,
      priority: false,
      hold: Option.none(),
      summary: Lane.emptyPrSummary,
      layers: stacked ? [1 as PrNumber, 2 as PrNumber] : [],
      pin: !stacked && !carried ? Option.some("pr-1-v0") : Option.none(),
      labeled: stacked ? [2 as PrNumber] : [],
    },
  ]);
  return Lane.activate(synced, number);
};

interface Place {
  /** How GitHub shows the unit there, labeled or not, and anything more. */
  readonly github: (kind: Held, s: State) => void;
  /** What the store holds. */
  readonly store: (kind: Held) => Effect.Effect<void, unknown, Env>;
  /** Whether a step would act on it, so is refused. */
  readonly acts: (kind: Held) => boolean;
}

/** Its job as a version that runs it saves it, a stack's PR 2 from a fork for `forkStacks`. */
const heldRun = (kind: Held): JobRun => {
  const run = runOf(kind === "forks" ? "forks" : "stacks", { kind: "none" });
  return kind !== "forkStacks"
    ? run
    : {
        ...run,
        unit: {
          ...run.unit,
          layers: run.unit.layers.map((l) => ({ ...l, isCrossRepository: l.number === 2 })),
        },
      };
};

/** Its merge as a version that merges it asked for. */
const heldMerge = (kind: Held): Lane.PendingMerge => mergeOf(kind === "forks" ? "forks" : "stacks");

const saveLane = (lane: Lane.Lane) =>
  Effect.flatMap(RepoStore, (store) => seed(store.transaction(store.saveLane("main", lane))));

const PLACES: ReadonlyArray<readonly [string, Place]> = [
  [
    "aLanesEntry",
    {
      github: (kind, s) => heldOn(kind, s, true),
      store: (kind) => saveLane(heldEntry(kind, false)),
      acts: () => true,
    },
  ],
  [
    "anEntryThatLeft",
    {
      github: (kind, s) => heldOn(kind, s, false),
      store: (kind) => saveLane(heldEntry(kind, true)),
      acts: () => true,
    },
  ],
  [
    "anEjectedPrWithAGreenPush",
    {
      github: (kind, s) => {
        heldOn(kind, s, false);
        s.pr(1).labels = [FAILED];
        s.push(1, "pr-1-v1");
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
      },
      store: () =>
        Effect.flatMap(RepoStore, (store) =>
          seed(store.setLabelHead(1, `retry-checks:${FAILED}`, "pr-1-v0")),
        ),
      acts: (kind) => kind !== "forks",
    },
  ],
  [
    "aRunningJob",
    {
      github: (kind, s) => heldOn(kind, s, true),
      store: (kind) =>
        Effect.gen(function* () {
          const q = yield* QueueStore;
          yield* saveLane(heldEntry(kind, false));
          yield* seed(q.saveRun("main", heldRun(kind)));
          yield* seed(q.armBy(laneKey("main"), 0));
        }),
      acts: () => true,
    },
  ],
  [
    "aPendingMerge",
    {
      github: (kind, s) => heldOn(kind, s, true),
      store: (kind) =>
        saveLane({ ...heldEntry(kind, false), merging: Option.some(heldMerge(kind)) }),
      acts: () => true,
    },
  ],
  // Unlabeled and merged on GitHub, with no entry: its kind is only GitHub's to say.
  [
    "aPendingMergeWithNoEntry",
    {
      github: (kind, s) => {
        heldOn(kind, s, false);
        for (const n of heldMerge(kind).prs) s.mergeCommits.set(n, `merge-${n}`);
      },
      store: (kind) => saveLane({ ...Lane.emptyLane, merging: Option.some(heldMerge(kind)) }),
      acts: () => true,
    },
  ],
  // A stack of one PR: its merge names one PR, as a PR's would.
  [
    "aOneLayerStacksPendingMergeWithNoEntry",
    {
      github: (kind, s) => {
        if (kind === "forks") s.addForkPr(1);
        else s.addStack(10, [1], []);
        if (kind === "forkStacks") s.pr(1).isCrossRepository = true;
        s.pr(1).labels = [];
        s.mergeCommits.set(1, "merge-1");
      },
      store: (kind) =>
        saveLane({
          ...Lane.emptyLane,
          merging: Option.some({
            number: (kind === "forks" ? 1 : 10) as PrNumber,
            prs: [1 as PrNumber],
            top: 1 as PrNumber,
            head: "pr-1-v0",
          }),
        }),
      acts: () => true,
    },
  ],
  // A PR's merge, the PR since made a stack's layer.
  [
    "aPrsPendingMergeNowAStacksLayer",
    {
      github: (kind, s) => {
        if (kind === "forks") s.addForkPr(1);
        else s.addStack(10, [1], []);
        if (kind === "forkStacks") s.pr(1).isCrossRepository = true;
        s.pr(1).labels = [];
        s.mergeCommits.set(1, "merge-1");
      },
      store: () =>
        saveLane({
          ...Lane.emptyLane,
          merging: Option.some({
            number: 1 as PrNumber,
            prs: [1 as PrNumber],
            top: 1 as PrNumber,
            head: "pr-1-v0",
          }),
        }),
      acts: () => true,
    },
  ],
];

describe("not yet ported, held in the store", () => {
  for (const kind of HELD) {
    for (const [place, { github, store, acts }] of PLACES) {
      it.effect(`${kind}: ${place} has nothing written nor started`, () => {
        const run = Run.new(new Fake((s) => github(kind, s)));
        return against(
          run,
          Effect.gen(function* () {
            yield* store(kind);
            for (let i = 0; i < 3; i++) {
              const ran = yield* run.tryTick();
              if (acts(kind)) expect(named(kind)).toContain(notPorted(ran));
              else expect(Result.isSuccess(ran)).toBe(true);
              yield* TestClock.adjust(Duration.minutes(1));
            }
            expect(acted(run)).toEqual([]);
            expect(run.rebase.started).toEqual([]);
            expect(run.merged()).toEqual([]);
          }),
        );
      });
    }
  }
});
