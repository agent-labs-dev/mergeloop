import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { play, scenarios } from "./support/crashSafety.ts";
import { FAILED, TRIGGER } from "./support/FakeGitHub.ts";

describe("a sync ending recovered from a lagging PR read", () => {
  it.effect("keeps the ending until the read catches up with the completed label removal", () =>
    Effect.gen(function* () {
      const scenario = scenarios.find((s) => s.name === "aForkStackIsEjectedWhole");
      if (scenario === undefined) throw new Error("missing fork stack scenario");
      let cut = false;
      const result = yield* play(scenario, (run) => {
        run.onCall = (n, name, args) =>
          Effect.sync(() => {
            if (cut || name !== "removeLabel" || args[1] !== 1 || args[2] !== TRIGGER) return;
            cut = true;
            // Only the first individual read during recovery still sees the
            // trigger. All subsequent reads show the successful ejection.
            run.gh.state.freezePull(1, 1);
            run.fault = { at: n, when: "after" };
          });
      });
      expect(cut).toBe(true);
      for (const n of [1, 2]) {
        expect(result.run.labels(n)).toEqual([FAILED]);
        expect(
          result.outcome.events.filter(([pr, kind]) => pr === n && kind === "ejected"),
        ).toHaveLength(1);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
