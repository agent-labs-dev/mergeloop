// The model catches the drain broken each of eight ways (`test/fixtures/broken.ts`), and finds
// nothing wrong with the real one through the same fixture.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { BREAKS, unbroken } from "./fixtures/broken.ts";
import { explore } from "./model/explore.ts";

/** The most seeds a broken drain may take to be caught. */
const SEEDS = 200;
const STEPS = 400;

describe("broken drains", () => {
  for (const [name, variant] of Object.entries(BREAKS)) {
    it.effect(
      `theModelCatches_${name}`,
      () =>
        Effect.gen(function* () {
          for (let seed = 1; seed <= SEEDS; seed++) {
            const v = yield* explore(seed, STEPS, variant());
            if (v !== undefined) {
              process.stderr.write(
                `${name}: caught at seed ${v.seed} step ${v.step} by "${v.invariant}": ${v.detail}\n`,
              );
              return;
            }
          }
          expect.fail(`${name} was not caught in ${SEEDS} seeds`);
        }),
      300_000,
    );
  }

  it.effect(
    "theFixturesUnbrokenCopyIsClean",
    () =>
      Effect.gen(function* () {
        for (let seed = 1; seed <= 30; seed++) {
          const v = yield* explore(seed, STEPS, unbroken());
          if (v !== undefined) expect.fail(`${v.invariant}: ${v.detail}\n${v.trace.join("\n")}`);
        }
      }),
    300_000,
  );
});
