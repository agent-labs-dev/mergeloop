// A merge asked before a gate began to refuse is followed to its outcome, as on main: PR 1's merge
// is pending at GitHub as a stack joins it and the gate refuses the stack, here or on the other
// trunk, where the stack waits for main to let PR 1 go. The sync records the refusal first; the run sees the merge land and says so. PR 1's record
// is main's for a fork-stack ejection landing while its merge is pending (`runOfAnEndedEnqueueAtItsMerge`),
// the same shape played here with the gates open, but for the ejection's own words.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { make as endedEnqueue } from "./support/endedEnqueue.ts";
import type { Run } from "./support/Run.ts";
import { make as refused } from "./support/refusedRunning.ts";

/** PR 1's record once the repo is quiet. */
const record = (run: Run, start: () => void = () => {}) =>
  Effect.provide(
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      start();
      yield* run.webhook();
      yield* run.quiet();
      return {
        events: yield* run.kinds(1),
        exits: (yield* run.exits()).filter(([n]) => n === 1).map(([, k]) => k),
        comments: run.commentsOn(1),
        merged: run.merged(),
        labels: run.gh.state.pr(1).labels,
      };
    }),
    run.layer,
  ).pipe(Effect.provide(TestClock.layer()));

for (const [shape, ending] of [
  ["joined", "forkStackHere"],
  ["joinedThere", "forkStackThere"],
] as const)
  it.effect(`aMergeAskedBeforeTheGateRefusedLandsAsOnMain:${shape}`, () =>
    Effect.gen(function* () {
      const r = yield* record(refused("mergeStatus", shape).run);
      if (shape === "joined") {
        expect(r.events).toEqual(["enqueued", "rebasing", "published", "ejected"]);
        expect(r.exits).toEqual(["ejected"]);
        expect(r.comments.slice(-3)).toEqual([
          "Rebased to pr-1-r1. Waiting for checks.",
          expect.stringMatching(/^Ejected: MergeLoop cannot yet review/),
          "Merged as merge-1.",
        ]);
      } else {
        // The stack on the other trunk waits for main to let PR 1 go, as a PR is in one lane at a
        // time: main's merge lands, and the gate never judges the stack with PR 1 in it.
        expect(r.events).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(r.exits).toEqual(["merged"]);
        expect(r.comments.slice(-2)).toEqual([
          "Rebased to pr-1-r1. Waiting for checks.",
          "Merged as merge-1.",
        ]);
      }
      expect(r.merged).toEqual([1]);
      expect(r.labels).toEqual([]);
      // With the gates open, the same state through main's fork-stack ejection: the same record,
      // but for the ejection's words.
      const main = yield* record(endedEnqueue(ending, "mergeStatus", false).run);
      const words = (c: ReadonlyArray<string>) =>
        c.map((b) => (/^(Ejected:|Stacks with a PR from a fork)/.test(b) ? "<ejected>" : b));
      expect({ ...r, comments: words(r.comments) }).toEqual({
        ...main,
        comments: words(main.comments),
      });
    }),
  );
