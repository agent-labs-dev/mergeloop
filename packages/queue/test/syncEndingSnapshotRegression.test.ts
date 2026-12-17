import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { play, scenarios } from "./support/crashSafety.ts";
import { TRIGGER } from "./support/FakeGitHub.ts";

describe("a sync ending recovered beside a lagging snapshot", () => {
  it.effect("records the fork stack ejection once when the snapshot still shows its trigger", () =>
    Effect.gen(function* () {
      const scenario = scenarios.find((s) => s.name === "aForkStackIsEjectedWhole");
      if (scenario === undefined) throw new Error("missing fork stack scenario");
      let cut = false;
      const result = yield* play(scenario, (run) => {
        run.onCall = (n, name, args) =>
          Effect.sync(() => {
            if (cut || name !== "removeLabel" || args[1] !== 1 || args[2] !== TRIGGER) return;
            cut = true;
            // The recovery snapshot lags the REST label removal, while the
            // individual PR reads used by finishEndings already see it.
            run.gh.state.freeze(1, 1);
            run.gh.state.freeze(2, 1);
            run.fault = { at: n, when: "after" };
          });
      });
      expect(cut).toBe(true);
      for (const n of [1, 2]) {
        expect(
          result.outcome.events.filter(([pr, kind]) => pr === n && kind === "ejected"),
        ).toHaveLength(1);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
