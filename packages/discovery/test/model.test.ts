// The model test: seeded random interleavings of GitHub's changes, deliveries, drains, scans and
// faults, the invariants checked after every step (`test/model/explore.ts`).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { explore, newStats } from "./model/explore.ts";

/**
 * Seeds and steps: 200 × 600, 120,000 steps, each seed with a quiescence every 60. Run longer
 * with `MODEL_SEEDS` and `MODEL_STEPS`.
 */
const SEEDS = Number(process.env.MODEL_SEEDS ?? 200);
const STEPS = Number(process.env.MODEL_STEPS ?? 600);

describe("model", () => {
  it.effect(
    "everyInterleavingKeepsTheInvariantsAndConverges",
    () =>
      Effect.gen(function* () {
        const stats = newStats();
        for (let seed = 1; seed <= SEEDS; seed++) {
          const v = yield* explore(seed, STEPS, {}, stats);
          if (v !== undefined) {
            expect.fail(
              `seed ${v.seed} step ${v.step}: ${v.invariant}: ${v.detail}\n${v.trace.join("\n")}`,
            );
          }
        }
        process.stderr.write(`${JSON.stringify(stats)}\n`);
        // It reached each corner, often.
        for (const [corner, n] of Object.entries(stats))
          expect(n, corner).toBeGreaterThan(SEEDS / 4);
      }),
    600_000,
  );
});
