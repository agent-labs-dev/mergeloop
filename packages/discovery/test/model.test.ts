// The model test: seeded random interleavings of GitHub's changes, deliveries, drains, scans and
// faults, the invariants checked after every step (`test/model/explore.ts`).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { explore, newStats } from "./model/explore.ts";

/**
 * Seeds and steps: 12 × 400 by default, each seed opening with every probe, and with a quiescence
 * (by the asks alone, and by a scan, each with a day of re-reads walked run by run, then the
 * probes) every 80 steps. The full sweep: `MODEL_SEEDS=80` or more, and `MODEL_STEPS`; from a seed
 * with `MODEL_FROM`; `MODEL_TRACE=1` names each seed, `steps` and `requests` more.
 */
const SEEDS = Number(process.env.MODEL_SEEDS ?? 12);
const STEPS = Number(process.env.MODEL_STEPS ?? 400);

describe("model", () => {
  it.effect(
    "everyInterleavingKeepsTheInvariantsAndConverges",
    () =>
      Effect.gen(function* () {
        const stats = newStats();
        const from = Number(process.env.MODEL_FROM ?? 1);
        for (let seed = from; seed <= SEEDS; seed++) {
          if (process.env.MODEL_TRACE !== undefined) process.stderr.write(`seed ${seed}\n`);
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
          expect(n, corner).toBeGreaterThan((SEEDS - from + 1) / 4);
      }),
    600_000,
  );
});
