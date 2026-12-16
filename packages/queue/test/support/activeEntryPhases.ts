// The cases of a lane's active entry read wrongly for a tick. A lane's active entry is never held
// out of a tick (`readRepo`): a read of it that fails fails the lane's part of the tick, as main's
// tick fails on it, and one that disagrees is read as main reads it. Stack #10 (#1, #2) is the
// lane's active entry at each phase, #3 waits behind it; one tick reads #10 wrongly. That tick
// leaves the lane and its run as they were when the read failed, starts nothing and dequeues
// nothing; and the tick and the whole run do as main's do on the same input.
import { appendFileSync } from "node:fs";
import { expect } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./FakeGitHub.ts";
import { Run, seed } from "./Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

/** Where the active entry is when the wrong read comes. */
type Phase =
  | "job"
  | "checks"
  | "merge pending"
  | "merge asked"
  | "resume"
  | "waiting none"
  | "waiting mergeAsk"
  | "waiting eject";

/** How the read of #10 is wrong, for one tick. */
type Fault = "fails" | "lists one layer" | "miscounts";

interface Run_ {
  readonly kind?: string;
  readonly waiting?: { readonly kind: string };
}

/** Each phase: how it is reached, when it holds, and the stored run's `waiting` it is seeded to. */
const PHASES: ReadonlyArray<
  readonly [Phase, (run: Run) => void, (run: Option.Option<Run_>, merging: boolean) => boolean]
> = [
  [
    "job",
    (run) => {
      run.rebase.custom = (job) => ({
        result: run.rebase.rebase(job, "resolve"),
        after: Duration.minutes(job.number === 10 ? 10 : 0),
      });
    },
    (r) => Option.isSome(r) && r.value.waiting?.kind === "sandbox",
  ],
  [
    "checks",
    (run) => {
      run.gh.state.checks = new Map([["ci", "Pending"]]);
      run.at(20 * MIN, (s) => {
        s.checks = new Map([["ci", "Passed"]]);
      });
    },
    (r) => Option.isSome(r) && r.value.waiting?.kind === "poll",
  ],
  [
    "merge pending",
    (run) => {
      run.gh.state.mergePending = 3;
    },
    (r) => Option.isSome(r) && r.value.waiting?.kind === "mergeStatus",
  ],
  [
    "resume",
    (run) => {
      run.gh.state.mergePending = 3;
      let failed = false;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (!failed && name === "mergeStatus" && args[1] === 2) {
            failed = true;
            run.gh.state.failNext.push("mergeStatus");
          }
        });
    },
    (r) => Option.isSome(r) && r.value.kind === "resume",
  ],
];

/**
 * The phases no input holds still for a tick, from one that does: its run's `waiting` set, or a
 * merge intent saved whose run went before GitHub was asked, as a restart loses it.
 */
const SEEDED: ReadonlyArray<readonly [Phase, Phase, Seed]> = [
  ["merge asked", "checks", { kind: "asked" }],
  ["waiting none", "checks", { kind: "waiting", waiting: { kind: "none" } }],
  ["waiting mergeAsk", "checks", { kind: "waiting", waiting: { kind: "mergeAsk" } }],
  [
    "waiting eject",
    "checks",
    {
      kind: "waiting",
      waiting: { kind: "eject", reason: { RebaseFailed: "a test's" } },
    },
  ],
];

type Seed = { readonly kind: "asked" } | { readonly kind: "waiting"; readonly waiting: unknown };

const FAULTS: ReadonlyArray<Fault> = ["fails", "lists one layer", "miscounts"];

/**
 * What main's tick did on each case, and how main's whole run ended: recorded from main on the
 * same input (`RECORD=<file>`).
 */
const MAIN: Record<string, unknown> = {
  "job: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "job: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "job: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "checks: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "checks: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "checks: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "merge pending: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "merge pending: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "merge pending: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "resume: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "resume: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "resume: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "merge asked: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "merge asked: the read lists one layer": {
    tick: {
      failed: false,
      unchanged: false,
      exits: ["2 dequeued"],
      entries: ["10 active", "3 waiting"],
    },
    outcome: { exits: ["2 dequeued", "1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "merge asked: the read miscounts": {
    tick: {
      failed: false,
      unchanged: false,
      exits: ["1 merged", "2 merged"],
      entries: ["3 active"],
    },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting none: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting none: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting none: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting mergeAsk: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting mergeAsk: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting mergeAsk: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 merged", "2 merged", "3 merged"], merged: [1, 2, 3] },
  },
  "waiting eject: the read fails": {
    tick: { failed: true, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 ejected", "2 ejected", "3 merged"], merged: [3] },
  },
  "waiting eject: the read lists one layer": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 ejected", "2 ejected", "3 merged"], merged: [3] },
  },
  "waiting eject: the read miscounts": {
    tick: { failed: false, unchanged: true, exits: [], entries: ["10 active", "3 waiting"] },
    outcome: { exits: ["1 ejected", "2 ejected", "3 merged"], merged: [3] },
  },
};

export const scenario = (
  setup: (run: Run) => void,
  holds: (run: Option.Option<Run_>, merging: boolean) => boolean,
  key: string,
  fault: Fault,
  seeded?: Seed,
) => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      s.addPr(pr(3));
    }),
  );
  setup(run);
  return Effect.provide(
    Effect.gen(function* () {
      const q = yield* Queue;
      const qs = yield* QueueStore;
      const store = yield* RepoStore;
      const state = Effect.gen(function* () {
        const lane = yield* store.loadLane("main");
        return [lane, yield* qs.run("main")] as const;
      });
      yield* run.webhook();
      yield* run.alarms(
        Effect.map(state, ([lane, r]) =>
          holds(r as Option.Option<Run_>, Option.isSome(lane.merging)),
        ),
        300,
      );
      if (seeded?.kind === "waiting") {
        const r = Option.getOrThrow(yield* qs.run("main")) as object;
        yield* seed(store.transaction(qs.saveRun("main", { ...r, waiting: seeded.waiting })));
      }
      if (seeded?.kind === "asked") {
        const lane = yield* store.loadLane("main");
        const merging = {
          number: pr(10),
          prs: [pr(1), pr(2)],
          top: pr(2),
          head: run.gh.state.head(pr(2)),
        };
        yield* seed(
          store.transaction(
            Effect.andThen(
              store.saveLane("main", { ...lane, merging: Option.some(merging) }),
              qs.deleteRun("main"),
            ),
          ),
        );
      }
      const before = yield* state;
      const exitsBefore = (yield* run.exits()).length;
      const kinds3 = yield* run.kinds(pr(3));
      switch (fault) {
        case "fails":
          run.gh.state.failNext.push("stackLayers");
          break;
        case "lists one layer":
          run.gh.state.staleStacks.set(pr(10), [[pr(1)], 1]);
          break;
        case "miscounts":
          run.gh.state.miscounted.set(pr(2), 1);
          break;
      }
      // One tick, and nothing else.
      const now = yield* Clock.currentTimeMillis;
      yield* seed(store.transaction(qs.armBy("tick", now)));
      const step = yield* Effect.result(q.step(["lane:main", "outbox", "results", "wake"]));
      const after = yield* state;
      const tick = {
        failed: step._tag === "Failure",
        unchanged: JSON.stringify(after) === JSON.stringify(before),
        exits: (yield* run.exits()).slice(exitsBefore).map(([n, o]) => `${n} ${o}`),
        entries: after[0].entries.map((e) => `${e.number} ${e.state.kind}`),
      };
      const started = yield* run.kinds(pr(3));
      yield* run.quiet();
      const outcome = {
        exits: (yield* run.exits()).map(([n, o]) => `${n} ${o}`),
        merged: run.merged(),
      };
      if (process.env.RECORD !== undefined) {
        appendFileSync(process.env.RECORD, `${JSON.stringify([key, { tick, outcome }])}\n`);
        return;
      }
      expect(started, "#3 started nothing in the tick").toEqual(kinds3);
      if (fault === "fails") {
        expect(tick.failed, "the lane's part fails").toBe(true);
        expect(tick.unchanged, "the lane and its run as they were").toBe(true);
      }
      expect({ tick, outcome }, "as main does").toEqual(MAIN[key]);
    }),
    run.layer,
  );
};

/** Every case: each phase with each fault, by its name. */
export const CASES: ReadonlyArray<readonly [string, () => ReturnType<typeof scenario>]> = [
  ...PHASES.flatMap(([phase, setup, holds]) =>
    FAULTS.map((fault) => {
      const key = `${phase}: the read ${fault}`;
      return [key, () => scenario(setup, holds, key, fault)] as const;
    }),
  ),
  ...SEEDED.flatMap(([phase, from, seeded]) => {
    const base = PHASES.find(([p]) => p === from);
    if (base === undefined) throw new Error(`no phase ${from}`);
    return FAULTS.map((fault) => {
      const key = `${phase}: the read ${fault}`;
      return [key, () => scenario(base[1], base[2], key, fault, seeded)] as const;
    });
  }),
];
