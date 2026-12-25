// How long the store keeps what it knows of the failed jobs run again: as getting ready's marks,
// never while the PR is queued, and a day after it was written once the PR is not.
import { describe, expect } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { test } from "./support/conformance.ts";
import { FAILED, Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const refused = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
  s.actions = true;
  s.fixesUsed.set(1, 3);
  s.rerunRefused = Option.some("the App needs `actions: write`");
};

/** A refusal of PR `n`, written at the clock's start. */
const old = (n: number) => ({
  pr: n,
  head: `pr-${n}-old`,
  kind: "refused" as const,
  at: 0,
  body: "",
});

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

  // Kept by a layer's PR: a refusal of a stack's layer that carries no label of its own is kept
  // while the stack is read queued, before any lane holds it.
  test(
    "aRefusalOfAnUnlabelledLayerOfAQueuedStackIsKept",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [2] as never);
          s.pr(2).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* seed(Effect.flatMap(QueueStore, (q) => q.setFlake(old(1))));
        yield* TestClock.adjust(2 * Duration.toMillis(Loop.KEEP_FOR));
        yield* run.tick();
        expect(yield* kinds(run)).toEqual([[1, "pr-1-old", "refused"]]);
      }),
  );

  // And by a lane's entry: a stack the read does not list as labelled this time, still in its lane
  // as the read is taken, keeps its layers' refusals.
  test(
    "aRefusalOfALayerInALanesEntryIsKeptAsTheReadMissesIt",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
          s.pr(2).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(2)).at(-1)).toBe("held");
        yield* seed(Effect.flatMap(QueueStore, (q) => q.setFlake(old(1))));
        yield* TestClock.adjust(2 * Duration.toMillis(Loop.KEEP_FOR));
        // The next read lags, showing neither layer labelled.
        for (const n of [1, 2] as const) {
          const labels = run.gh.state.pr(n).labels;
          run.gh.state.pr(n).labels = [];
          run.gh.state.freeze(n, 1, "labeled");
          run.gh.state.pr(n).labels = labels;
        }
        yield* run.tick();
        expect(yield* kinds(run)).toEqual([[1, "pr-1-old", "refused"]]);
      }),
  );
});
