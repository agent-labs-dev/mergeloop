// The gate's refusal in the sync (`refuse`) against every state a PR of the refused unit can be
// in when the sync reaches it: its lane's active entry running a job, at each thing the run waits
// on (its sandbox job, a poll of its checks, its merge to ask, GitHub's pending merge), or the
// merge it asked resumed by a tick with no run; against each way the unit came to hold that PR
// (a PR joining the running one in a stack on its trunk or on the other, a layer leaving the
// running stack, the running PR
// and a queued one made one stack); for a fork running alone too, where the refusal comes at its
// merge; and the merge landed, its labels and comments still to go out (settling). Each played whole, and cut by an eviction at each commit from the refusal on. Whatever
// the state, shape and cut:
// - each PR has at most one exit per enqueue, and nothing of it after that exit but a new enqueue,
//   but for main's own rule of a PR that left one trunk's lane ejected on the other, never queued
//   there;
// - a PR the refusal ended leaves for the refusal's reason;
// - no PR is told its label was removed: every removal is the queue's;
// - nothing merges once the gate refuses, and no run is left.
import { expect } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { NotPorted } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./FakeGitHub.ts";
import { Run, seed } from "./Run.ts";

/** Where the running PR's lane is when the unit holding it is reshaped and the gate refuses. */
export type When = "sandbox" | "poll" | "mergeAsk" | "mergeStatus" | "settling" | "resumed";
export const WHENS: ReadonlyArray<When> = [
  "sandbox",
  "poll",
  "mergeAsk",
  "mergeStatus",
  "settling",
  "resumed",
];

/** How the refused unit came to hold the running PR. */
export type Shape = "joined" | "joinedThere" | "leftTheStack" | "twoQueued" | "forkAlone";
export const SHAPES: ReadonlyArray<Shape> = [
  "joined",
  "joinedThere",
  "leftTheStack",
  "twoQueued",
  "forkAlone",
];

const MIN = 60_000;
const ENDS = ["ejected", "dequeued", "merged", "merged-outside", "cancelled", "pushed", "unpinned"];

const stack = (s: State, layers: ReadonlyArray<number>, base = "main") => {
  s.stacks.set(10 as never, layers as never);
  layers.forEach((n, i) => {
    const pr = s.pr(n as PrNumber);
    pr.stack = Option.some({ number: 10 as never, baseRefName: base });
    pr.baseRefName = i === 0 ? base : `pr-${layers[i - 1]}`;
    if (!pr.labels.includes(TRIGGER)) pr.labels = [...pr.labels, TRIGGER];
  });
};

/** The unit reshaped as `shape` says, at the moment `when` names. */
const reshape = (s: State, shape: Shape) => {
  if (shape === "joined" || shape === "joinedThere") {
    s.addPr(2);
    stack(s, [1, 2], shape === "joined" ? "main" : "release");
  }
  if (shape === "leftTheStack") {
    s.stacks.set(10 as never, [1] as never);
    s.pr(2).stack = Option.none();
    s.pr(2).baseRefName = "main";
  }
  if (shape === "twoQueued") stack(s, [1, 3]);
};

/** A merge left by a job for the tick to resume: the running entry's intent, no run. */
const intent = (shape: Shape) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const unit = (shape === "leftTheStack" ? 10 : 1) as PrNumber;
    const prs = (shape === "leftTheStack" ? [1, 2] : [1]) as Array<PrNumber>;
    const top = prs.at(-1) ?? unit;
    const candidates: Array<Lane.Candidate> = [
      {
        number: unit,
        priority: false,
        hold: Option.none(),
        summary: Lane.emptyPrSummary,
        layers: prs.length > 1 ? prs : [],
        pin: shape === "forkAlone" ? Option.some("pr-1-v0") : Option.none(),
        labeled: prs.length > 1 ? prs : [],
      },
    ];
    if (shape === "twoQueued")
      candidates.push({ ...candidates[0], number: 3 as PrNumber, pin: Option.none() } as never);
    const [synced] = Lane.sync(Lane.emptyLane, candidates);
    yield* store.transaction(
      Effect.gen(function* () {
        for (const n of [...prs, ...(shape === "twoQueued" ? [3] : [])])
          yield* store.record(n as PrNumber, "enqueued", "added to the queue", 0);
        if (shape === "forkAlone") yield* store.setLabelHead(1 as PrNumber, TRIGGER, "pr-1-v0", 0);
        yield* store.saveLane("main", {
          ...Lane.activate(synced, unit),
          merging: Option.some({ number: unit, prs, top, head: `pr-${top}-v0` }),
        });
      }),
    );
  });

/** The case's run: the repo as `shape` begins, the gate refusing from `when` on. */
export const make = (when: When, shape: Shape) => {
  const run = Run.new(
    new Fake((s) => {
      if (shape === "forkAlone") s.addForkPr(1);
      else if (shape === "leftTheStack") s.addStack(10, [1, 2], [1, 2]);
      else s.addPr(1);
      if (shape === "joinedThere") {
        s.branches.set("release", "rel-0");
        s.config = Option.some("version: 1\nbranches: [release]\n");
      }
      if (shape === "twoQueued") s.addPr(3);
      if (when === "poll") {
        s.required = ["ci"];
        s.checks = new Map([["ci", "Pending"]]);
      }
      // Pending past the sync that refuses: the refusal is recorded before the merge lands.
      if (when === "mergeStatus") s.mergePending = 60;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  if (shape === "forkAlone") run.withForksLabeled();
  let refusing = false;
  run.review = {
    hold: () =>
      refusing
        ? Effect.fail(new NotPorted({ feature: "review", where: "a generated refusal" }))
        : Effect.succeedNone,
  };
  const go = (s: State) => {
    if (refusing) return;
    refusing = true;
    reshape(s, shape);
  };
  if (when === "sandbox") {
    run.rebase.delay = Duration.minutes(3);
    run.at(30_000, go);
  }
  if (when === "poll") {
    run.at(3 * MIN, go);
    run.at(6 * MIN, (s) => {
      s.checks = new Map([["ci", "Passed"]]);
    });
  }
  const at: Partial<Record<When, string>> = { mergeAsk: "merge", mergeStatus: "mergeStatus" };
  const callName = at[when];
  const before = run.onCall;
  run.onCall = (n, name, args) =>
    Effect.gen(function* () {
      if (before !== undefined) yield* before(n, name, args);
      if (callName !== undefined && name === callName) go(run.gh.state);
      // The first call after GitHub merged the running PR: the step settling its merge.
      if (when === "settling" && run.merged().length > 0) go(run.gh.state);
    });
  return {
    run,
    refusing: () => refusing,
    seed: when === "resumed" ? intent(shape) : undefined,
    start: when === "resumed" ? () => go(run.gh.state) : () => {},
  };
};

/** One case played: cut at commit `cut` if given; its outcome checked. */
export const playCase = (when: When, shape: Shape, cut?: number, checked = true) =>
  Effect.gen(function* () {
    const c = make(when, shape);
    const { run } = c;
    let mergesAfter = 0;
    let commits = 0;
    let refusedAt = -1;
    const before = run.onCall;
    run.onCall = (n, name, args) =>
      Effect.gen(function* () {
        // A call made as the gate turns is the one it turned at, made before it refused.
        const refused = c.refusing();
        if (before !== undefined) yield* before(n, name, args);
        if (c.refusing() && refusedAt < 0) refusedAt = run.commits;
        if (refused && name === "merge") mergesAfter += 1;
      });
    if (cut !== undefined) run.commitFault = cut;
    const outcome = yield* Effect.provide(
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        if (c.seed !== undefined) yield* seed(c.seed);
        c.start();
        yield* run.webhook();
        yield* run.quiet();
        commits = run.commits;
        return {
          events: yield* run.events(),
          runs: (yield* (yield* QueueStore).runs).length,
          comments: run.gh.state.comments,
          merged: run.merged(),
        };
      }),
      run.layer,
    );
    const what = `${when}, ${shape}${cut === undefined ? "" : `, cut at commit ${cut}`}`;
    if (checked) check(outcome, mergesAfter, what);
    return { commits, refusedAt: Math.max(0, refusedAt) };
  }).pipe(Effect.provide(TestClock.layer()));

const check = (
  o: {
    events: ReadonlyArray<readonly [PrNumber, string, string]>;
    runs: number;
    comments: ReadonlyArray<readonly [PrNumber, string]>;
    merged: ReadonlyArray<number>;
  },
  mergesAfter: number,
  what: string,
) => {
  const prs = [...new Set(o.events.map(([n]) => n))];
  for (const n of prs) {
    const events = o.events.filter(([m]) => m === n);
    let ended: string | undefined;
    for (const [, kind, message] of events) {
      if (kind === "enqueued") {
        ended = undefined;
        continue;
      }
      // Main's own rule: a PR that left one trunk's lane and is ejected as a layer of a unit on the
      // other, never queued there, leaves twice, as a fork stack's ejection has it on main.
      if (!(ended === "dequeued" && kind === "ejected"))
        expect(ended, `${what}: #${n} ${kind} after its exit, in one enqueue`).toBeUndefined();
      if (ENDS.includes(kind)) {
        ended = kind;
        if (kind === "ejected")
          expect(message, `${what}: #${n} ejected for the refusal`).toMatch(/cannot yet/);
      }
    }
    expect(
      o.comments.filter(
        ([m, b]) => m === n && b.startsWith("Left the queue: the `mergeloop` label was removed"),
      ),
      `${what}: #${n} told of a removal the queue made`,
    ).toEqual([]);
  }
  expect(mergesAfter, `${what}: a merge asked after the gate refused`).toBe(0);
  expect(o.runs, `${what}: a run left`).toBe(0);
  // The refusal came and ended what it reached, but where every PR merged on a screening before.
  const merged = prs.every((n) => o.merged.includes(n));
  expect(
    merged || o.events.some(([, k, m]) => k === "ejected" && /cannot yet/.test(m)),
    `${what}: the refusal ejected`,
  ).toBe(true);
};

/** Every case: each state, each shape, whole and cut at each commit from the refusal on. */
export const sweepRefusedRunning = async (
  describe: (name: string, body: () => void) => void,
  it: (name: string, body: () => Effect.Effect<void, unknown>) => void,
) => {
  const cases = WHENS.flatMap((when) => SHAPES.map((shape) => [when, shape] as const));
  const sized = await Promise.all(
    cases.map(
      async ([when, shape]) =>
        [
          when,
          shape,
          await Effect.runPromise(
            playCase(when, shape, undefined, false) as Effect.Effect<{
              commits: number;
              refusedAt: number;
            }>,
          ),
        ] as const,
    ),
  );
  describe("the gate's refusal against a running PR's every state", () => {
    for (const [when, shape, { commits, refusedAt }] of sized) {
      it(`${when}, ${shape}: whole, and cut at commits ${refusedAt} to ${commits}`, () =>
        Effect.forEach(
          Array.from({ length: commits - refusedAt + 1 }, (_, i) => refusedAt + i),
          (cut) => Effect.asVoid(playCase(when, shape, cut)),
          { discard: true },
        ));
    }
  });
};

/** Who the unit is when the gate turns: the running PR alone, or joined in a stack here or there. */
export type Turned = "alone" | "joined" | "joinedThere";
export const TURNED: ReadonlyArray<Turned> = ["alone", "joined", "joinedThere"];

/**
 * PR 1 queued and run to its merge, the gate refusing from the run's `turn`-th GitHub call on (and
 * the unit reshaped then, unless alone): GitHub's merge asks after the gate first answered with a
 * refusal, the call of the first ask, whether a refusal was answered before it, and what merged.
 */
export const turnAt = (turned: Turned, turn: number) =>
  Effect.gen(function* () {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        if (turned === "joinedThere") {
          s.branches.set("release", "rel-0");
          s.config = Option.some("version: 1\nbranches: [release]\n");
        }
      }),
    );
    run.config = { ...run.config, webhooks: true };
    let refusing = false;
    let refused = false;
    // The calls made when the gate was last asked before the first merge ask.
    let gateAt = 0;
    let firstAsk = 0;
    run.review = {
      hold: () =>
        Effect.suspend(() => {
          if (firstAsk === 0) gateAt = run.calls;
          if (!refusing) return Effect.succeedNone;
          refused = true;
          return Effect.fail(new NotPorted({ feature: "review", where: "a generated refusal" }));
        }),
    };
    let asksAfter = 0;
    let refusedBeforeAsk = false;
    run.onCall = (n, name) =>
      Effect.sync(() => {
        if (n === turn && !refusing) {
          refusing = true;
          if (turned !== "alone") reshape(run.gh.state, turned);
        }
        if (name === "merge") {
          if (firstAsk === 0) {
            firstAsk = n;
            refusedBeforeAsk = refused;
          }
          if (refused) asksAfter += 1;
        }
      });
    return yield* Effect.provide(
      Effect.gen(function* () {
        yield* TestClock.setTime(0);
        yield* run.webhook();
        yield* run.quiet();
        return {
          asksAfter,
          firstAsk,
          gateAt,
          refusedBeforeAsk: firstAsk === 0 ? refused : refusedBeforeAsk,
          merged: run.merged(),
        };
      }),
      run.layer,
    );
  }).pipe(Effect.provide(TestClock.layer()));

/**
 * No merge is asked after a gate refused: `turned`, the gate turned before each call of the run up
 * to the ask's own screening, every `every`-th: nothing merges, and no merge is asked. The ask's
 * screening asks the gate itself, a few reads before it; a turn between that screening and the
 * ask lets the ask go, as any check before a call does. Unrefused, the run merges. Returns how
 * many turns it played.
 */
export const turnedBeforeTheAsk = (turned: Turned, every: number) =>
  Effect.gen(function* () {
    const whole = yield* turnAt(turned, Number.POSITIVE_INFINITY);
    expect(whole.merged, `${turned}: unrefused, it merges`).toEqual([1]);
    expect(
      whole.firstAsk - whole.gateAt,
      `${turned}: the ask screened by the gate`,
    ).toBeLessThanOrEqual(3);
    let played = 0;
    for (let turn = 1; turn <= whole.gateAt; turn += every) {
      const p = yield* turnAt(turned, turn);
      expect(p.asksAfter, `${turned}, turned at call ${turn}: a merge asked after a refusal`).toBe(
        0,
      );
      expect(p.merged, `${turned}, turned at call ${turn}: merged past the refusal`).toEqual([]);
      played += 1;
    }
    return played;
  });
