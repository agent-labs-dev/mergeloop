// The fence's boundary (`test/support/fenceBoundary.ts`) at a sample of the skews; the sweeps run
// every one.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cases, run, SKEWS } from "./support/fenceBoundary.ts";

describe("a released attempt's acquire at its fence's boundary", () => {
  it.effect("never takes a lease; an honest one is granted exactly while acceptable", () =>
    Effect.gen(function* () {
      const wrong: Array<string> = [];
      const sample = cases(SKEWS.filter((_, i) => i % 6 === 0));
      for (const c of sample) wrong.push(...(yield* run(c)));
      expect(wrong.slice(0, 10)).toEqual([]);
      expect(sample.length).toBeGreaterThan(500);
    }),
  );
});
