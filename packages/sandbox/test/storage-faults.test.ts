// The storage-fault generator (`test/support/storageFaults.ts`) at a fixed sample of its points:
// every operation while a start races a drain in the first scenario, the race being the same in
// each, and every 25th operation of each scenario, in each way
// it goes wrong. `pnpm test:sweeps` runs every
// operation (`test/sweeps/storage-faults.test.ts`).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { life, MODES, SCENARIOS } from "./support/storageFaults.ts";

describe("a storage operation that goes wrong, at a sample of points", () => {
  it.effect("never loses the alarm, never swallows a failure, and leaves nobody waiting", () =>
    Effect.gen(function* () {
      const violations: Array<string> = [];
      for (const scenario of SCENARIOS)
        for (const mode of MODES) {
          const whole = yield* life(scenario, mode, Number.POSITIVE_INFINITY);
          violations.push(...whole.violations);
          const race = scenario === SCENARIOS[0] ? whole.raced : 0;
          for (let at = 1; at <= whole.ops; at = at <= race ? at + 1 : at + 25)
            violations.push(...(yield* life(scenario, mode, at)).violations);
        }
      expect(violations).toEqual([]);
    }),
  );
});
