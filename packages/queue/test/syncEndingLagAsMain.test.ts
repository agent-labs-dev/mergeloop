// Main's own fragility, kept as it is: a snapshot that lags the queue's own label writes one tick
// after an uncut fork-stack ejection shows the stack still labelled, and the stack is ejected again.
// This passes on main too: after a cut the queue acts on the next tick's read, which a lag this
// long still reaches, as main's does after any ejection.
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { play, scenarios } from "./support/crashSafety.ts";
import { TRIGGER } from "./support/FakeGitHub.ts";

it.effect("aSnapshotLaggingAnUncutEjectionEjectsItAgainAsOnMain", () =>
  Effect.gen(function* () {
    const scenario = scenarios.find((s) => s.name === "aForkStackIsEjectedWhole");
    if (scenario === undefined) throw new Error("no fork stack scenario");
    let frozen = false;
    const played = yield* play(scenario, (run) => {
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (frozen || name !== "removeLabel" || args[1] !== 1 || args[2] !== TRIGGER) return;
          frozen = true;
          run.gh.state.freeze(1, 1);
          run.gh.state.freeze(2, 1);
        });
    });
    expect(frozen).toBe(true);
    const ejected = played.outcome.events.filter(([, k]) => k === "ejected").map(([n]) => n);
    expect(ejected).toEqual([1, 2, 1, 2]);
  }).pipe(Effect.provide(TestClock.layer())),
);
