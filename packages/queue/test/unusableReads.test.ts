// A PR's facts reach a decision only as a read that is usable, or the PR is held. Generated: at each
// place a tick reads a PR (the listing; a stack's layer read on its own; the stack's layers) and
// each way a read is unusable (does not add up; behind what the queue read; fails; empty), about a
// layer of a queued stack: the stack's entry stays exactly as stored, nothing of its PRs is
// recorded or written, and the PR behind it merges. A running unit whose own read is unusable is
// not merged on it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

type Site = "listing" | "layerOnItsOwn" | "stackLayers";
type Way = "unplaced" | "behind" | "fails" | "empty";
const CASES: ReadonlyArray<readonly [Site, Way]> = [
  ["listing", "unplaced"],
  ["listing", "behind"],
  ["layerOnItsOwn", "unplaced"],
  ["layerOnItsOwn", "behind"],
  ["layerOnItsOwn", "fails"],
  ["stackLayers", "fails"],
  ["stackLayers", "empty"],
];

const fault = (run: Run, site: Site, way: Way) => {
  const s = run.gh.state;
  // On its own: the layer is no longer listed (a person took its label off, which a usable read
  // would act on); the read of it is what is unusable.
  if (site === "layerOnItsOwn") s.pr(pr(2)).labels = [];
  if (way === "unplaced") s.miscounted.set(2, 1_000_000);
  if (way === "behind") s.laggingTimelines.set(pr(2), [[], 1_000_000]);
  if (way === "empty") s.staleStacks.set(pr(10), [[], 1_000_000]);
  if (way === "fails") {
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (site === "layerOnItsOwn" && name === "pullRequest" && args[1] === 2) {
          s.failNext.push(name);
        }
        if (site === "stackLayers" && name === "stackLayers" && args[1] === 10) {
          s.failNext.push(name);
        }
      });
  }
};

describe("a read that is not usable", () => {
  for (const [site, way] of CASES) {
    it.effect(`atThe_${site}_${way}_holdsTheStackAndTheRestGoesOn`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
          s.addPr(pr(3));
        }),
      );
      run.review = {
        hold: (_, heads) =>
          heads.some(([n]) => n === 1)
            ? Effect.succeedSome({ kind: "reviewing" } as const)
            : Effect.succeedNone,
      };
      return Effect.provide(
        Effect.gen(function* () {
          const store = yield* RepoStore;
          const q = yield* QueueStore;
          // #3 waits until the stack is queued and its reads go wrong.
          run.gh.state.pr(pr(3)).labels = [];
          yield* run.webhook();
          yield* run.alarms(
            Effect.map(store.loadLane("main"), (l) => l.entries.length === 1),
            200,
          );
          const before = yield* store.loadLane("main");
          const kinds = [...(yield* run.kinds(pr(1))), ...(yield* run.kinds(pr(2)))];
          const writes = (yield* q.outbox(100)).filter((o) => o.pr === 1 || o.pr === 2).length;
          fault(run, site, way);
          run.gh.state.pr(pr(3)).labels = [TRIGGER];
          yield* run.webhook();
          yield* run.alarms(() => run.gh.state.merged.includes(3), 300);
          const after = yield* store.loadLane("main");
          expect(after.entries.find((e) => e.number === 10)).toEqual(
            before.entries.find((e) => e.number === 10),
          );
          expect([...(yield* run.kinds(pr(1))), ...(yield* run.kinds(pr(2)))]).toEqual(kinds);
          expect((yield* q.outbox(100)).filter((o) => o.pr === 1 || o.pr === 2).length).toBe(
            writes,
          );
          expect(run.labels(pr(1))).toContain(TRIGGER);
        }),
        run.layer,
      );
    });
  }
});

describe("a running PR whose own read is not usable", () => {
  // Its job's step cannot read it and fails, on main's clock: the tick reads it as main does and
  // starts it again, until it is ejected at `JOB_ERRORS_FOR`. It is never merged on such a read,
  // and the PR behind it merges.
  it.effect("isNotMergedOnItAndHoldsNothingElse", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(3));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.rebase.rebases === 1, 200);
        run.gh.state.miscounted.set(1, 1_000_000_000);
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        yield* run.alarms(() => run.gh.state.merged.includes(3), 600);
        expect(run.merged()).toEqual([3]);
      }),
      run.layer,
    );
  });
});
