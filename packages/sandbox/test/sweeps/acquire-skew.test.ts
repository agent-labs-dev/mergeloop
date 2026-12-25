// Every skew of `test/support/skew.ts`, each with 20 seeds, each in every order at one instant.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ORDERS, run, SKEWS } from "../support/skew.ts";

describe("an acquire, under any clock difference and delay, in every case", () => {
  it.effect("is never granted to a released attempt, and always to an honest one", () =>
    Effect.gen(function* () {
      const wrong: Array<string> = [];
      for (const skew of SKEWS)
        for (let seed = 1; seed <= 20; seed++)
          for (const order of ORDERS) wrong.push(...(yield* run(skew, seed, order)));
      expect(wrong.slice(0, 10)).toEqual([]);
    }),
  );
});
