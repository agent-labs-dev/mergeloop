// Every drain-fairness case (`test/support/drainFairness.ts`).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cases, run } from "../support/drainFairness.ts";

describe("the drain, under a slow, failing or dying port, in every case", () => {
  it.effect("tries each command due once before any again, and lets its waiters go", () =>
    Effect.gen(function* () {
      const wrong: Array<string> = [];
      for (const c of cases())
        for (const w of yield* run(c)) wrong.push(`${JSON.stringify(c)}: ${w}`);
      expect(wrong.slice(0, 10)).toEqual([]);
    }),
  );
});
