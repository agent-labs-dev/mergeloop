// `done` answers once, over 2,000 generated schedules (`test/support/doneOnce.ts` says what
// each checks).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { gapOf, schedule } from "../support/doneOnce.ts";
import { CROSSINGS } from "../support/times.ts";

describe("done, however the calls interleave", () => {
  it.effect("answers once: the first recorded answer, to every caller, from one check", () =>
    Effect.gen(function* () {
      const bad: Array<string> = [];
      const gaps = new Set<number>();
      for (let seed = 1; seed <= 2_000; seed++) {
        gaps.add(gapOf(seed));
        bad.push(...(yield* schedule(seed)));
      }
      expect(CROSSINGS.filter((ms) => !gaps.has(ms))).toEqual([]);
      expect(bad.slice(0, 5)).toEqual([]);
    }),
  );
});
