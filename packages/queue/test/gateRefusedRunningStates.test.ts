// A sample of the generated sweep (`sweeps/refusedRunning`): each state and shape, played whole.
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { playCase, SHAPES, WHENS } from "./support/refusedRunning.ts";

for (const when of WHENS)
  for (const shape of SHAPES)
    it.effect(`theGatesRefusalWaitsForARunningPr:${when},${shape}`, () =>
      Effect.asVoid(playCase(when, shape)),
    );
