// How long the store keeps what it knows of the failed jobs run again: as getting ready's marks,
// never while the PR is queued, and a day after it was written once the PR is not.
import { describe, expect } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { test } from "./support/conformance.ts";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const refused = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
  s.actions = true;
  s.fixesUsed.set(1, 3);
  s.rerunRefused = Option.some("the App needs `actions: write`");
};

const kinds = (run: Run) =>
  Effect.map(run.flakes(), (rows) => rows.map((f) => [f.pr, f.head, f.kind]));

describe("the failed jobs run again, as long as they are kept", () => {
  test(
    "aRefusalIsKeptADayAfterItsPrLeftThenForgotten",
    () => Run.onTheLane(new Fake(refused)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* kinds(run)).toEqual([[1, "pr-1-r1", "refused"]]);
        yield* TestClock.adjust(Duration.toMillis(Loop.KEEP_FOR) - 1);
        yield* run.tick();
        expect(yield* kinds(run)).toEqual([[1, "pr-1-r1", "refused"]]);
        yield* TestClock.adjust(1);
        yield* run.tick();
        expect(yield* kinds(run)).toEqual([]);
      }),
  );

  test(
    "aRefusalOfAQueuedPrIsKeptWhateverItsAge",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          refused(s);
          s.fixesUsed.set(1, 0);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // A review asked for as the fix runs: the PR is held, still queued.
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (name === "rerunFailedJobs")
              run.gh.state.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
          });
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("held");
        yield* TestClock.adjust(2 * Duration.toMillis(Loop.KEEP_FOR));
        yield* run.tick();
        expect(yield* kinds(run)).toEqual([[1, "pr-1-r1", "refused"]]);
      }),
  );
});
