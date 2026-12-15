// `done` answers once, over 60 generated schedules (`test/support/doneOnce.ts` says what each
// checks). `pnpm test:sweeps` runs 2,000.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { schedule } from "./support/doneOnce.ts";

describe("done, however the calls interleave", () => {
  it.effect("answers once: the first recorded answer, to every caller, from one check", () =>
    Effect.gen(function* () {
      const bad: Array<string> = [];
      for (let seed = 1; seed <= 60; seed++) bad.push(...(yield* schedule(seed)));
      expect(bad.slice(0, 5)).toEqual([]);
    }),
  );
});
