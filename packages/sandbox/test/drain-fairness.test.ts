// A fixed sample of the drain-fairness cases (`test/support/drainFairness.ts`); the sweeps run all.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cases, DURATIONS, run } from "./support/drainFairness.ts";

describe("the drain, under a slow, failing or dying port", () => {
  it.effect("tries each command due once before any again, and lets its waiters go", () =>
    Effect.gen(function* () {
      const all = cases();
      // Every duration once, each with another of its 24 tries and outcomes.
      const sample = all.filter((_, i) => i % 24 === Math.floor(i / 24) % 24);
      expect(new Set(sample.map((c) => c.durationMs)).size).toBe(DURATIONS.length);
      const wrong: Array<string> = [];
      for (const c of sample)
        for (const w of yield* run(c)) wrong.push(`${JSON.stringify(c)}: ${w}`);
      expect(wrong).toEqual([]);
    }),
  );
});
