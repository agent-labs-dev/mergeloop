// The storage-fault generator (`test/support/storageFaults.ts`) at every point: every storage and
// alarm operation of each scenario, failed, died and slow. Between them the scenarios store a
// record in every state.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as R from "../../src/runner.ts";
import { life, MODES, SCENARIOS } from "../support/storageFaults.ts";

const STATES: ReadonlyArray<R.State> = [
  "Accepting",
  "Leased",
  "Preparing:booting",
  "Preparing:working",
  "Preparing:ending",
  "Preparing:conflict",
  "Running:booting",
  "Running:working",
  "Running:ending",
  "Publishing:booting",
  "Publishing:working",
  "Publishing:ending",
  "Moving:updating",
  "Moving:waiting",
  "Moving:reading",
  "Moving:confirming",
  "Stopping",
  "Notifying",
  "Delivered",
  "Undeliverable",
];

describe("a storage operation that goes wrong, at every point", () => {
  it.effect("never loses the alarm, never swallows a failure, and leaves nobody waiting", () =>
    Effect.gen(function* () {
      const violations: Array<string> = [];
      const reached = new Set<string>();
      let points = 0;
      for (const scenario of SCENARIOS)
        for (const mode of MODES) {
          const whole = yield* life(scenario, mode, Number.POSITIVE_INFINITY);
          violations.push(...whole.violations);
          for (const s of whole.states) reached.add(s);
          for (let at = 1; at <= whole.ops; at++) {
            violations.push(...(yield* life(scenario, mode, at)).violations);
            points++;
          }
        }
      console.log(`storage faults: ${points} points`);
      expect(violations).toEqual([]);
      expect([...reached].sort()).toEqual([...STATES].sort());
    }),
  );
});
