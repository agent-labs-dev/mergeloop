// The gate's refusal against a running PR's every state and shape, whole and cut at each commit
// from the refusal on (`refusedRunning.ts`).
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { sweepRefusedRunning, TURNED, turnedBeforeTheAsk } from "../support/refusedRunning.ts";

await sweepRefusedRunning(describe, it.effect);

describe("no merge asked after a gate refused, turned before each call up to the ask", () => {
  for (const turned of TURNED)
    it.effect(`${turned}: every turn`, () =>
      Effect.map(turnedBeforeTheAsk(turned, 1), (played) =>
        process.stderr.write(`TURNS ${turned} ${played}\n`),
      ),
    );
});
