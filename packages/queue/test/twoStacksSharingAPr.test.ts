// Two stacks on one trunk whose listings share a PR, the label taken off the other layer of one:
// what the queue does today, as the Rust does. A tick's read takes the label off every labelled
// layer of a stack that lost a layer's label, a layer another stack on the trunk has too, whether
// or not a job runs; only the sync inside a running job writes no label. So it depends on whether
// the read still builds the stack that lost the label:
// - its other layers all unlabelled, it is no unit of the read: it leaves, its labels as they are,
//   and the stack that keeps the shared PR, running, merges;
// - a layer of it still labelled, the read takes the label off the shared PR too, and the running
//   stack that keeps it is cancelled, its other layer's label off;
// - with the other stack running, its job is cancelled and takes the label off every layer it had,
//   the shared PR's too, and the first stack, its PR unlabelled, leaves with its other layer's
//   label off.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { ENQUEUED, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const LEFT = "Left the queue: the `mergeloop` label was removed. Add it again to queue it.";
const REBASING = "Rebasing onto `release`.";
const HELD_ON_2 =
  "On hold: #2 is not ready: waiting for a required review. It keeps its place in the queue, and goes on once GitHub would merge it.";
const rebased = (sha: string) => `Rebased to ${sha}. Waiting for checks.`;

/** Stack 10 of PRs 1 and 2 into release; its first rebase 15 minutes. */
const stack10 = (s: State) => {
  s.config = Option.some("version: 1\nbranches: [release]\n");
  s.addBranch("release");
  s.required = ["ci"];
  s.checks.set("ci", "Passed");
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.pr(1).baseRefName = "release";
  for (const n of [1, 2]) s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
};

/** Stack 20's listing shows PR 1 too, PR 3 above it; PR 1's own read still says stack 10. */
const stack20Shares1 = (s: State) => {
  s.addPr(pr(3));
  s.pr(pr(3)).baseRefName = s.pr(pr(1)).headRefName;
  s.pr(pr(3)).stack = Option.some({ number: pr(20), baseRefName: "release" });
  s.stacks.set(pr(20), [pr(1), pr(3)]);
};

const slowFirst = (run: Run) => {
  const seen = new Set<string>();
  run.rebase.maxRebases = 30;
  run.rebase.custom = (job) => {
    const after = seen.has(job.trunk) ? 0 : 15;
    seen.add(job.trunk);
    return { after: Duration.minutes(after), result: run.rebase.rebase(job, "resolve") };
  };
  return seen;
};

describe("two stacks on one trunk sharing a PR, the label off the other's layer", () => {
  it.effect(
    "the stack that keeps the PR running, the other no unit now: it leaves, the running one merges",
    () => {
      const run = Run.onTheLane(new Fake(stack10));
      const seen = slowFirst(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => seen.size === 1));
          const s = run.gh.state;
          stack20Shares1(s);
          yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("enqueued")));
          expect(yield* run.lane()).toEqual([
            [10, "Active"],
            [20, "Waiting"],
          ]);
          s.pr(pr(3)).labels = [];
          yield* run.quiet();
          expect(run.merged()).toEqual([1, 2]);
          for (const n of [1, 2, 3]) expect(run.labels(pr(n))).toEqual([]);
          expect(yield* run.kinds(pr(1))).toEqual([
            "enqueued",
            "rebasing",
            "enqueued",
            "dequeued",
            "published",
          ]);
          expect(yield* run.kinds(pr(2))).toEqual(["enqueued", "rebasing", "published", "merged"]);
          expect(yield* run.kinds(pr(3))).toEqual(["enqueued", "dequeued"]);
          const ran = [rebased("pr-2-r1"), "Merged as merge-2."];
          expect(run.commentsOn(pr(1))).toEqual([ENQUEUED, REBASING, ENQUEUED, ...ran]);
          expect(run.commentsOn(pr(2))).toEqual([ENQUEUED, REBASING, ...ran]);
          expect(run.commentsOn(pr(3))).toEqual([ENQUEUED, LEFT]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "the other stack running: cancelled, the shared PR's label off, the first leaves",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          stack10(s);
          s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      );
      slowFirst(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.map(run.kinds(pr(2)), (ks) => ks.includes("held")));
          const s = run.gh.state;
          stack20Shares1(s);
          yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("enqueued")));
          expect(yield* run.lane()).toEqual([
            [10, "Held(Layer { number: 2, hold: ReviewRequired })"],
            [20, "Active"],
          ]);
          s.pr(pr(3)).labels = [];
          yield* run.quiet();
          expect(run.merged()).toEqual([]);
          for (const n of [1, 2, 3]) expect(run.labels(pr(n))).toEqual([]);
          expect(yield* run.kinds(pr(1))).toEqual([
            "enqueued",
            "held",
            "enqueued",
            "rebasing",
            "published",
            "cancelled",
          ]);
          expect(yield* run.kinds(pr(2))).toEqual(["enqueued", "held", "dequeued"]);
          expect(yield* run.kinds(pr(3))).toEqual([
            "enqueued",
            "rebasing",
            "published",
            "cancelled",
          ]);
          const ran = [ENQUEUED, REBASING, rebased("pr-3-r1"), LEFT];
          expect(run.commentsOn(pr(1))).toEqual([HELD_ON_2, ...ran]);
          expect(run.commentsOn(pr(2))).toEqual([HELD_ON_2, LEFT]);
          expect(run.commentsOn(pr(3))).toEqual(ran);
        }),
        run.layer,
      );
    },
  );

  it.effect("the stack that keeps the PR running, the other a unit still: both leave", () => {
    const run = Run.onTheLane(new Fake(stack10));
    const seen = slowFirst(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 1));
        const s = run.gh.state;
        stack20Shares1(s);
        // A third layer, PR 4, labelled: stack 20 is still a unit once PR 3's label is off.
        s.addPr(pr(4));
        s.pr(pr(4)).baseRefName = s.pr(pr(3)).headRefName;
        s.pr(pr(4)).stack = Option.some({ number: pr(20), baseRefName: "release" });
        s.stacks.set(pr(20), [pr(1), pr(3), pr(4)]);
        yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("enqueued")));
        expect(yield* run.lane()).toEqual([
          [10, "Active"],
          [20, "Waiting"],
        ]);
        s.pr(pr(3)).labels = [];
        yield* run.quiet();
        expect(run.merged()).toEqual([]);
        for (const n of [1, 2, 3, 4]) expect(run.labels(pr(n))).toEqual([]);
        expect(yield* run.kinds(pr(1))).toEqual([
          "enqueued",
          "rebasing",
          "enqueued",
          "dequeued",
          "published",
          "cancelled",
        ]);
        expect(yield* run.kinds(pr(2))).toEqual(["enqueued", "rebasing", "published", "cancelled"]);
        for (const n of [3, 4]) expect(yield* run.kinds(pr(n))).toEqual(["enqueued", "dequeued"]);
        const ran = [rebased("pr-2-r1"), LEFT];
        expect(run.commentsOn(pr(1))).toEqual([ENQUEUED, REBASING, ENQUEUED, ...ran]);
        expect(run.commentsOn(pr(2))).toEqual([ENQUEUED, REBASING, ...ran]);
        for (const n of [3, 4]) expect(run.commentsOn(pr(n))).toEqual([ENQUEUED, LEFT]);
      }),
      run.layer,
    );
  });
});
