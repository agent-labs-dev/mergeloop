// The model catches the drain broken each of twenty-four ways (`test/fixtures/broken.ts`), each
// within ten seeds, on two seed ranges apart.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { BREAKS } from "./fixtures/broken.ts";
import { explore } from "./model/explore.ts";

/** Where each range of seeds starts, and how many seeds a broken drain may take in each. */
const RANGES = [1, 1001];
const SEEDS = 10;
const STEPS = 400;

describe("broken drains", () => {
  for (const [name, variant] of Object.entries(BREAKS)) {
    it.effect(
      `theModelCatches_${name}`,
      () =>
        Effect.gen(function* () {
          for (const from of RANGES) {
            let caught = false;
            for (let seed = from; seed < from + SEEDS && !caught; seed++) {
              const v = yield* explore(seed, STEPS, variant());
              if (v === undefined) continue;
              caught = true;
              process.stderr.write(
                `${name}: caught at seed ${v.seed} step ${v.step} by "${v.invariant}": ${v.detail.slice(0, 120)}\n`,
              );
            }
            if (!caught)
              expect.fail(`${name} was not caught in seeds ${from} to ${from + SEEDS - 1}`);
          }
        }),
      600_000,
    );
  }
});
