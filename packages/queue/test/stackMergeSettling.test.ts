import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// After a stack's merge, its lower layer ends in one of two states, whatever the other reads show:
// confirmed merged and finalized, or confirmed not merged and left as it is, labelled. Only REST's
// pull says which; a read of it that fails confirms neither, and the layer waits, out of the queue,
// for the next step to ask again. No clock decides it.
const LAG = 3;
const REST = ["merged", "notMerged", "unavailableThenMerged", "unavailableThenNotMerged"] as const;

const cases = REST.flatMap((rest) =>
  (["OPEN", "MERGED"] as const).flatMap((state) =>
    (["old", "new"] as const).flatMap((head) =>
      (["old", "new"] as const).flatMap((pullRef) =>
        [false, true].map((pending) => ({ rest, state, head, pullRef, pending })),
      ),
    ),
  ),
);

describe("a merged stack's lower layer", () => {
  it.effect.each(cases)(
    "ends merged and finalized or not merged and labelled (REST $rest, PR read $state at the $head head, pull ref $pullRef, pending $pending)",
    ({ rest, state, head, pullRef, pending }) => {
      const merges = rest === "merged" || rest === "unavailableThenMerged";
      const unavailable = rest.startsWith("unavailable");
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          if (pending) s.mergePending = 1;
        }),
      );
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name !== (pending ? "mergeStatus" : "merge")) return;
          run.onCall = undefined;
          const s = run.gh.state;
          if (!merges) {
            // The author takes the lower layer out of the stack: GitHub merges the top alone.
            s.stacks.set(10, [2]);
            s.pr(1).stack = Option.none();
            s.pr(2).baseRefName = "main";
          }
          // The PR read: OPEN as it is now, frozen before the merge, or MERGED whatever REST says.
          if (state === "OPEN") s.freezePull(1, LAG);
          else {
            s.frozenPulls.set(1, [
              { ...s.pr(1), state: "MERGED", labels: [...s.pr(1).labels] },
              LAG,
            ]);
          }
          if (head === "old") s.stale.set(1, ["pr-1-old", LAG]);
          if (pullRef === "old") s.stalePullRefs.set(1, ["pr-1-old", LAG]);
          if (unavailable) for (let i = 0; i < LAG; i++) s.failNext.push("mergeState");
        });
      return Effect.provide(
        Effect.gen(function* () {
          const mergedExits = () =>
            Effect.map(
              run.exits(),
              (exits) => exits.filter(([n, outcome]) => n === 1 && outcome === "merged").length,
            );
          const queued = () =>
            Effect.map(run.laneInto("main"), (lane) =>
              Option.getOrElse(lane, (): ReadonlyArray<number> => []).includes(1),
            );
          yield* run.tick();
          expect(run.merged()).toEqual(merges ? [1, 2] : [2]);
          if (unavailable) {
            // Not confirmed: neither finalized nor let go, nor queued again, while the read fails.
            for (let i = 0; i < LAG - 1; i++) {
              if (i > 0) yield* run.tick();
              expect(yield* mergedExits()).toBe(0);
              expect(run.labels(1)).toContain(TRIGGER);
              expect(yield* queued()).toBe(false);
              expect(run.merged()).toEqual(merges ? [1, 2] : [2]);
            }
          }
          if (rest === "notMerged") {
            // Confirmed not merged at once: left as it is, labelled.
            expect(yield* mergedExits()).toBe(0);
            expect(run.labels(1)).toContain(TRIGGER);
          }
          for (let i = 0; i < LAG + 3; i++) yield* run.tick();
          // Each merged exit of the layer is one of GitHub's merges of it, and the layer carries the
          // trigger exactly while it has none.
          const timesMerged = run.merged().filter((n) => n === 1).length;
          expect(yield* mergedExits()).toBe(timesMerged);
          if (merges) {
            expect(timesMerged).toBe(1);
            expect(run.labels(1)).not.toContain(TRIGGER);
            expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as /);
            // The merged exit, a later step's too, ends the layer's enqueue.
            const sql = yield* SqlClient.SqlClient;
            const named = yield* sql<{ n: number }>`SELECT count(*) AS n FROM exits x
              JOIN events e ON e.seq = x.joined_seq AND e.pr = 1 AND e.kind = 'enqueued'
              WHERE x.pr = 1 AND x.outcome = 'merged'`;
            expect(named[0]?.n).toBe(1);
            const recorded = (yield* run.exitHeads()).filter(([n]) => n === 1);
            expect(recorded).toEqual([[1, run.gh.state.head(1)]]);
          } else if (timesMerged === 0) {
            expect(run.labels(1)).toContain(TRIGGER);
          }
          if (!merges) {
            // Not merged with its stack: the stack's enqueue of the layer ends, dequeued, named.
            const sql = yield* SqlClient.SqlClient;
            const ended = yield* sql<{ outcome: string }>`SELECT x.outcome FROM exits x
              WHERE x.pr = 1 AND x.joined_seq = (SELECT min(seq) FROM events
                WHERE pr = 1 AND kind = 'enqueued')`;
            expect(ended.map((e) => e.outcome)).toEqual(["dequeued"]);
          }
        }),
        run.layer,
      );
    },
  );
});
