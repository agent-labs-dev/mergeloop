// The slots under any clock difference with a runner (`test/support/skew.ts`), at a fixed sample
// of the skews; the sweeps run every one, each with many seeds.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ORDERS, run, SKEWS } from "./support/skew.ts";

describe("an acquire, under any clock difference and delay", () => {
  it.effect("is never granted to a released attempt, and always to an honest one", () =>
    Effect.gen(function* () {
      const wrong: Array<string> = [];
      for (const [i, skew] of SKEWS.entries())
        if (i % 4 === 0)
          for (let seed = 1; seed <= 6; seed++)
            wrong.push(...(yield* run(skew, seed, ORDERS[seed % ORDERS.length])));
      expect(wrong.slice(0, 10)).toEqual([]);
    }),
  );
});
