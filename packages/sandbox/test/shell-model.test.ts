// The shell's properties, generated (`test/support/shellModel.ts` says what each run does and
// checks): a fixed sample of 24 seeds. `pnpm test:sweeps` runs the full count, and checks that the
// seeds together reach every state and happening the properties are about.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { run, STEPS } from "./support/shellModel.ts";

const SEEDS = 24;

describe("the shell, generated", () => {
  it.effect(`holds its properties for ${SEEDS} seeds of ${STEPS} steps`, () =>
    Effect.gen(function* () {
      const failures: Array<string> = [];
      for (let seed = 1; seed <= SEEDS && failures.length < 5; seed++)
        failures.push(...(yield* run(seed)).slice(0, 1));
      expect(failures).toEqual([]);
    }),
  );
});
