// The cases of an enqueue ending while the queue's write of the trigger on a stack's top layer is
// on its way. A stack a person labeled on its bottom layer gets the trigger on its other layers from
// the queue; the top layer's write is not sent yet, sent and not seen yet, or seen, when the
// enqueue ends. Main wrote that label before its step committed, so on main it was on: after the
// outbox drains, the labels on GitHub, the lane, the exits and each PR's events are main's on the
// same input (`MAIN`, recorded from main with `RECORD=<file>`).
import { appendFileSync } from "node:fs";
import { expect } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./FakeGitHub.ts";
import { Run } from "./Run.ts";

const pr = (n: number) => n as PrNumber;
const SEC = 1000;
const MIN = 60 * SEC;

/** Where the queue's write of the trigger on the top layer is when the enqueue ends. */
export type Add = "unsent" | "unseen" | "seen";

/**
 * How the enqueue ends. A job starts, and so ejects, merges or is cancelled, only once GitHub shows
 * every layer labeled (the one gate): a running job's endings come with the write seen only.
 */
export type Ending = "removed" | "closed" | "unstacked" | "ejected" | "merged" | "cancelled";

const JOBLESS = ["removed", "closed", "unstacked"] as const;
const WITH_JOB = ["ejected", "merged", "cancelled"] as const;

export const CASES: Array<readonly [number, Add, Ending]> = [];
for (const size of [2, 3]) {
  for (const add of ["unsent", "unseen", "seen"] as const) {
    for (const ending of JOBLESS) CASES.push([size, add, ending]);
  }
  for (const ending of WITH_JOB) CASES.push([size, "seen", ending]);
}

/** What a run ends with: each PR's labels and events, the lane's entries, the exits. */
export interface Outcome {
  readonly labels: ReadonlyArray<string>;
  readonly entries: ReadonlyArray<string>;
  readonly exits: ReadonlyArray<string>;
  readonly events: ReadonlyArray<string>;
}

/**
 * A stack of `size` whose enqueue ends `ending`, the queue's write on its top layer at `add`, or
 * `undefined` for none held back: main's input.
 */
export const endingRun = (size: number, add: Add | undefined, ending: Ending) =>
  Effect.flatMap(Clock.currentTimeMillis, (t0) => runFrom(t0, size, add, ending));

/** `endingRun` from `t0` of the test's clock: two in one test each run from their own start. */
const runFrom = (t0: number, size: number, add: Add | undefined, ending: Ending) => {
  const layers = Array.from({ length: size }, (_, i) => pr(i + 1));
  const top = pr(size);
  const jobless = (JOBLESS as ReadonlyArray<Ending>).includes(ending);
  const at = t0 + (jobless ? 20 * SEC : 3 * MIN);
  const run = Run.new(
    new Fake((s) => {
      s.addStack(pr(10), layers, [pr(1)]);
      s.checks = new Map([["ci", "Pending"]]);
    }),
  );
  // Its review holds it until after a jobless ending and the write GitHub takes after it, and a
  // minute for one with a job: no job runs at a jobless ending on main either, and a PR that joins
  // on its own is held on both.
  const until = jobless ? at + 5 * MIN : t0 + MIN;
  run.review = {
    hold: () =>
      Effect.map(Clock.currentTimeMillis, (now) =>
        now < until ? Option.some({ kind: "reviewing" } as const) : Option.none(),
      ),
  };
  let held = true;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (name !== "addLabel" || args[1] !== top || args[2] !== TRIGGER) return;
      if (add === "unsent" && held) run.gh.state.failNext.push("addLabel");
      if (add === "unseen" && held) run.gh.state.freeze(top, 1_000, "labeled");
    });
  run.at(at, (s) => {
    switch (ending) {
      case "removed":
      case "cancelled":
        s.pr(pr(1)).labels = [];
        break;
      case "closed":
        s.pr(top).state = "CLOSED";
        break;
      case "unstacked": {
        const p = s.pr(top);
        p.stack = Option.none();
        p.baseRefName = "main";
        s.stacks.set(pr(10), layers.slice(0, -1));
        break;
      }
      case "ejected":
        s.checks = new Map([["ci", "Failed"]]);
        break;
      case "merged":
        s.checks = new Map([["ci", "Passed"]]);
        break;
    }
  });
  // After the ending, GitHub takes the write, and a lagging read catches up with it.
  run.at(at + 3 * MIN, (s) => {
    held = false;
    s.frozen.delete(top);
    if (ending === "unstacked") s.checks = new Map([["ci", "Passed"]]);
  });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (now) => now >= at + 40 * MIN),
        3_000,
      );
      const lane = yield* (yield* RepoStore).loadLane("main");
      const events = yield* run.events();
      const exits = yield* run.exits();
      const of = (rows: ReadonlyArray<readonly [number, string, ...Array<unknown>]>, n: number) =>
        rows
          .filter(([m]) => m === n)
          .map(([, k]) => k)
          .join(" ");
      return {
        // A closed PR's labels are nobody's: nothing is put on one (`Outbox.ts`), nor read.
        labels: layers.map((n) =>
          run.gh.state.pr(n).state === "CLOSED"
            ? `${n}: closed`
            : `${n}: ${[...run.labels(n)].sort().join(" ")}`,
        ),
        entries: lane.entries.map((e) => `${e.number} ${e.state.kind}`),
        exits: layers.map((n) => `${n}: ${of(exits, n)}`),
        events: layers.map((n) => `${n}: ${of(events, n)}`),
      } satisfies Outcome;
    }),
    run.layer,
  );
};

/** Main's outcome of each case's input, by `${size} ${ending}`. */
export const MAIN: Record<string, Outcome> = {
  "2 cancelled": {
    labels: ["1: ", "2: "],
    entries: [],
    exits: ["1: cancelled", "2: cancelled"],
    events: [
      "1: enqueued held released rebasing published cancelled",
      "2: enqueued held released rebasing published cancelled",
    ],
  },
  "2 closed": {
    labels: ["1: mergeloop", "2: closed"],
    entries: ["10 active"],
    exits: ["1: ", "2: dequeued"],
    events: ["1: enqueued held released rebasing published", "2: enqueued held dequeued"],
  },
  "2 ejected": {
    labels: ["1: mergeloop:failed", "2: mergeloop:failed"],
    entries: [],
    exits: ["1: ejected", "2: ejected"],
    events: [
      "1: enqueued held released rebasing published ejected",
      "2: enqueued held released rebasing published ejected",
    ],
  },
  "2 merged": {
    labels: ["1: ", "2: "],
    entries: [],
    exits: ["1: merged", "2: merged"],
    events: [
      "1: enqueued held released rebasing published merged",
      "2: enqueued held released rebasing published merged",
    ],
  },
  "2 removed": {
    labels: ["1: ", "2: "],
    entries: [],
    exits: ["1: dequeued", "2: dequeued"],
    events: ["1: enqueued held dequeued", "2: enqueued held dequeued"],
  },
  "2 unstacked": {
    labels: ["1: ", "2: "],
    entries: [],
    exits: ["1: merged", "2: dequeued"],
    events: [
      "1: enqueued held released rebasing published merged",
      "2: enqueued held enqueued held dequeued released rebasing published",
    ],
  },
  "3 cancelled": {
    labels: ["1: ", "2: ", "3: "],
    entries: [],
    exits: ["1: cancelled", "2: cancelled", "3: cancelled"],
    events: [
      "1: enqueued held released rebasing published cancelled",
      "2: enqueued held released rebasing published cancelled",
      "3: enqueued held released rebasing published cancelled",
    ],
  },
  "3 closed": {
    labels: ["1: mergeloop", "2: mergeloop", "3: closed"],
    entries: ["10 active"],
    exits: ["1: ", "2: ", "3: dequeued"],
    events: [
      "1: enqueued held released rebasing published",
      "2: enqueued held released rebasing published",
      "3: enqueued held dequeued",
    ],
  },
  "3 ejected": {
    labels: ["1: mergeloop:failed", "2: mergeloop:failed", "3: mergeloop:failed"],
    entries: [],
    exits: ["1: ejected", "2: ejected", "3: ejected"],
    events: [
      "1: enqueued held released rebasing published ejected",
      "2: enqueued held released rebasing published ejected",
      "3: enqueued held released rebasing published ejected",
    ],
  },
  "3 merged": {
    labels: ["1: ", "2: ", "3: "],
    entries: [],
    exits: ["1: merged", "2: merged", "3: merged"],
    events: [
      "1: enqueued held released rebasing published merged",
      "2: enqueued held released rebasing published merged",
      "3: enqueued held released rebasing published merged",
    ],
  },
  "3 removed": {
    labels: ["1: ", "2: ", "3: "],
    entries: [],
    exits: ["1: dequeued", "2: dequeued", "3: dequeued"],
    events: ["1: enqueued held dequeued", "2: enqueued held dequeued", "3: enqueued held dequeued"],
  },
  "3 unstacked": {
    labels: ["1: ", "2: ", "3: "],
    entries: [],
    exits: ["1: merged", "2: merged", "3: dequeued"],
    events: [
      "1: enqueued held released rebasing published merged",
      "2: enqueued held released rebasing published merged",
      "3: enqueued held enqueued held dequeued released rebasing published",
    ],
  },
};

/** One case: this code with the write at `add`, against this code and main with the label on. */
export const endingCase = (size: number, add: Add, ending: Ending) =>
  Effect.gen(function* () {
    if (process.env.RECORD !== undefined) {
      const main = yield* endingRun(size, undefined, ending);
      appendFileSync(process.env.RECORD, `${JSON.stringify([`${size} ${ending}`, main])}\n`);
      return;
    }
    const here = yield* endingRun(size, add, ending);
    const on = yield* endingRun(size, undefined, ending);
    if (process.env.DIFF !== undefined) {
      appendFileSync(process.env.DIFF, `${JSON.stringify([`${size} ${ending}`, on])}\n`);
    }
    expect(here, "as with the label on").toEqual(on);
    // A layer gone from a stack that stays ends the stack's enqueue of it before it joins on its
    // own (the one-commit ending): main records its exit against the new enqueue, which then never
    // merges.
    if (ending !== "unstacked") expect(on, "as main").toEqual(MAIN[`${size} ${ending}`]);
  });
