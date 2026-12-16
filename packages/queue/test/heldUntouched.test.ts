// A PR held out of a step is untouched, and the commit enforces it. Generated: each kind of
// decision a tick or a lane step can make about a PR (re-queue, admit, dequeue, label a layer, eject,
// drop a fork, cancel, exit as left, start, merge, settle), made in a step that holds the PR out (its read
// unusable: `Pending.hold`) or set it aside (a check refused it: `Pending.aside`): the commit sets
// it aside again, and nothing of the step is stored.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { Loop, Pending } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { asDecided, Reads } from "../src/Labels.ts";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const exit = (p: Pending, outcome: string) =>
  p.exit({
    trunk: "main",
    pr: pr(1),
    outcome,
    detail: outcome,
    head: Option.none(),
    summary: Lane.emptyPrSummary,
    reason: Option.none(),
    ends: true,
  });

/** What each kind of decision writes about PR 1, as the loop writes it. */
const DECISIONS: ReadonlyArray<readonly [string, (p: Pending, lane: Lane.Lane) => void]> = [
  [
    "requeue",
    (p) => {
      p.record(pr(1), "requeued", "queued again");
      p.label(pr(1), "add", TRIGGER);
      p.label(pr(1), "remove", FAILED);
    },
  ],
  ["admit", (p) => p.record(pr(1), "enqueued", "added to the queue")],
  ["dequeue", (p, lane) => p.saveLane("main", Lane.remove(lane, pr(1)))],
  ["labelALayer", (p) => p.label(pr(1), "add", TRIGGER)],
  ["changeItsEntry", (p, lane) => p.saveLane("main", Lane.activate(lane, pr(1)))],
  [
    "changeItsMerge",
    (p, lane) =>
      p.saveLane("main", {
        ...lane,
        merging: Option.some({ number: pr(1), prs: [pr(1)], top: pr(1), head: "pr-1-v0" }),
      }),
  ],
  [
    "changeItsRun",
    (p) => p.saveRun("main", { kind: "job", unit: { number: 1, layers: [{ number: 1 }] } }),
  ],
  [
    "eject",
    (p, lane) => {
      p.label(pr(1), "add", FAILED);
      exit(p, "ejected");
      p.saveLane("main", Lane.eject(lane, pr(1)));
    },
  ],
  [
    "dropAFork",
    (p) => {
      p.write({ op: "comment", pr: pr(1), body: "dropped" });
      p.setLabelHead(pr(1), TRIGGER, "h");
    },
  ],
  ["cancel", (p) => exit(p, "cancelled")],
  ["exitAsLeft", (p) => exit(p, "dequeued")],
  [
    "start",
    (p, lane) => {
      p.saveLane("main", Lane.activate(lane, pr(1)));
      p.addJob({ id: "j", trunk: "main", pr: 1, spec: {}, startedAt: 0, deadline: 1 });
    },
  ],
  [
    "merge",
    (p) => {
      p.rememberMerged(pr(1), 1_000_000);
      exit(p, "merged");
    },
  ],
  [
    "settle",
    (p) => {
      exit(p, "merged");
      p.label(pr(1), "remove", TRIGGER);
    },
  ],
];

describe("a decision about a PR the step holds out", () => {
  for (const [kind, decide] of DECISIONS) {
    for (const how of ["held", "setAside"] as const) {
      it.effect(`commitsNothingOf_${kind}_whenThePrIs_${how}`, () => {
        const run = Run.new(new Fake((s) => s.addPr(pr(1))));
        run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
        return Effect.provide(
          Effect.gen(function* () {
            yield* run.tick();
            const store = yield* RepoStore;
            const q = yield* QueueStore;
            const lane = yield* store.loadLane("main");
            const events = (yield* run.kinds(pr(1))).length;
            const p = new Pending(
              "held",
              1,
              undefined,
              how === "setAside" ? new Set([1]) : new Set(),
            );
            if (how === "held") p.hold([1]);
            decide(p, lane);
            const done = yield* Effect.result(p.commit(Option.none()));
            expect(Result.isFailure(done) && done.failure).toMatchObject({
              _tag: "SetAside",
              prs: [1],
            });
            expect(yield* store.loadLane("main")).toEqual(lane);
            expect((yield* run.kinds(pr(1))).length).toBe(events);
            expect((yield* q.outbox(10)).filter((o) => o.pr === 1)).toEqual([]);
          }),
          run.layer,
        );
      });
    }
  }

  // A stack held by its own number: its entry is the stack's, whatever its layers.
  it.effect("refusesAChangeToTheEntryOfAStackHeldByItsNumber", () => {
    const run = Run.new(new Fake((s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)])));
    run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        const store = yield* RepoStore;
        const lane = yield* store.loadLane("main");
        expect(lane.entries.map((e) => e.number)).toEqual([10]);
        const p = new Pending("held", 1);
        p.hold([10]);
        p.saveLane("main", Lane.activate(lane, pr(10)));
        const done = yield* Effect.result(p.commit(Option.none()));
        expect(Result.isFailure(done) && done.failure).toMatchObject({
          _tag: "SetAside",
          prs: [10],
        });
      }),
      run.layer,
    );
  });

  // The one thing a step names a PR it set aside by: its `set-aside` event.
  it.effect("commitsTheSetAsideEventAlone", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const p = new Pending("aside", 1, undefined, new Set([1]));
        p.record(pr(1), "set-aside", "left as it was");
        expect((yield* Effect.result(p.commit(Option.none())))._tag).toBe("Success");
        expect(yield* run.kinds(pr(1))).toEqual(["set-aside"]);
      }),
      run.layer,
    );
  });
});

describe("what a read held out", () => {
  // The listing's read of #1 does not add up: the step that read it holds it out, and so does
  // the read handed on to a trunk's step (`withheld`).
  it.effect("isHeldByTheStepThatReadIt", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        run.gh.state.miscounted.set(1, 1_000);
        const p = new Pending("read", 1, new Reads());
        const gh = yield* asDecided(run.gh.service(), p.reads);
        const read = Option.getOrThrow(
          yield* Loop.readRepo(REPO, p, false).pipe(Effect.provideService(GitHub, gh)),
        );
        expect(p.off(1)).toBe(true);
        expect(Loop.withheld(read, new Set([7])).held.has(1)).toBe(true);
        expect(Loop.withheld(read, new Set([7])).held.has(7)).toBe(true);
      }),
      run.layer,
    );
  });

  // A held PR's pin under a label no longer the trigger is kept: its housekeeping waits too.
  it.effect("keepsItsPinsAsTheyAre", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.transaction(store.setLabelHead(pr(1), "old-trigger", "h", 0)));
        run.gh.state.miscounted.set(1, 1_000);
        expect((yield* run.tryTick())._tag).toBe("Success");
        expect(Option.isSome(yield* store.labelHead(pr(1), "old-trigger"))).toBe(true);
      }),
      run.layer,
    );
  });
});
