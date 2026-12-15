// Every case of the fence's boundary (`test/support/fenceBoundary.ts`), at every skew.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { cases, run, SKEWS } from "../support/fenceBoundary.ts";

describe("a released attempt's acquire at its fence's boundary, in every case", () => {
  it.effect("never takes a lease; an honest one is granted exactly while acceptable", () =>
    Effect.gen(function* () {
      const wrong: Array<string> = [];
      for (const c of cases(SKEWS)) wrong.push(...(yield* run(c)));
      expect(wrong.slice(0, 10)).toEqual([]);
    }),
  );
});
