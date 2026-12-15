// The shell's properties, generated (`test/support/shellModel.ts` says what each run does and
// checks), over `SHELL_MODEL_SEEDS` seeds (2,000 by default), which together must reach every
// state and happening the properties are about.
//
// For measuring how surely a planted fault is caught (`test/plant.mjs`):
// `SHELL_MODEL_WINDOWS=20` runs 20 windows of the seeds, each its own seed base, each stopped at
// its first failure, and prints, per window, the seed and the property that caught it, if any;
// `SHELL_MODEL_FIRST_WINDOW=k` starts at window k.
// `SHELL_MODEL_SEED=n` runs seed n alone; `SHELL_MODEL_REACH=skip` leaves out the reach check.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { crossed, REACH, reached, run, STEPS } from "../support/shellModel.ts";
import { CROSSINGS } from "../support/times.ts";

const SEEDS = Number(process.env.SHELL_MODEL_SEEDS ?? 2_000);
const WINDOWS = Number(process.env.SHELL_MODEL_WINDOWS ?? 0);
/** The first window run: the windows can be run a few at a time. */
const FIRST = Number(process.env.SHELL_MODEL_FIRST_WINDOW ?? 0);

describe("the shell, generated", () => {
  it.effect(
    `holds its properties for ${SEEDS} seeds of ${STEPS} steps, and ends every job it can`,
    () =>
      Effect.gen(function* () {
        if (WINDOWS > 0) {
          for (let w = FIRST; w < FIRST + WINDOWS; w++) {
            let caught: string | undefined;
            for (let seed = w * SEEDS + 1; seed <= (w + 1) * SEEDS && caught === undefined; seed++)
              caught = (yield* run(seed))[0];
            console.log(`window ${w}: ${caught ?? "not caught"}`);
          }
          return;
        }
        const failures: Array<string> = [];
        const only = process.env.SHELL_MODEL_SEED;
        for (
          let seed = only === undefined ? 1 : Number(only);
          seed <= (only === undefined ? SEEDS : Number(only)) && failures.length < 5;
          seed++
        )
          failures.push(...(yield* run(seed)).slice(0, 1));
        if (failures.length > 0) console.log(failures.join("\n"));
        expect(failures).toEqual([]);
        console.log(`reached: ${[...reached].sort().join(" | ")}`);
        if (process.env.SHELL_MODEL_REACH !== "skip" && only === undefined)
          for (const want of REACH) expect([...reached], want).toContain(want);
        // The seeds' steps of time crossed every time the package counts by.
        if (only === undefined && SEEDS >= 2_000)
          expect(CROSSINGS.filter((ms) => !crossed.has(ms))).toEqual([]);
      }),
  );
});
