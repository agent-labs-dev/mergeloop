import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F9-545-7: a person's label event in the same second after a ms decision opposes our write", () => {
  it.effect("doesNotStripPersonLabelAddedLaterInTheSameSecondAsDecision", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(pr(2)).isCrossRepository = true;
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* TestClock.setTime(100_500);
        let personActed = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!personActed && name === "pullRequest" && args[1] === 1) {
              personActed = true;
              // Person added TRIGGER at 100_800ms; GitHub dates it to 100_000ms (second precision).
              // Changed: appended to the history, where GitHub puts a new event, not in its place.
              run.gh.state.pr(pr(1)).labelEvents = [
                ...run.gh.state.pr(pr(1)).labelEvents,
                { kind: "labeled", label: TRIGGER, at: 100_000 },
              ];
            }
          });
        yield* q.wake;
        yield* run.quiet(200);
        // Changed from `expect(run.labels(pr(1))).toContain(TRIGGER)`: the removal decided before
        // the person's change is not made. The next sync reads the label they put back and ejects
        // the fork stack again, a decision of its own after their change, which takes it off then:
        // one removal, after a second ejection's comment.
        const fork = run
          .commentsOn(pr(1))
          .filter((c) => c.startsWith("Stacks with a PR from a fork"));
        expect(fork).toHaveLength(2);
        const removals = run.gh
          .writes("removeLabel")
          .filter(([n, label]) => n === 1 && label === TRIGGER);
        expect(removals).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
