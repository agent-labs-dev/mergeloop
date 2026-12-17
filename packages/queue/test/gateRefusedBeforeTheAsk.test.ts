// No merge is ever asked after a gate answered with a refusal: the gate turned before each GitHub
// call of PR 1's run before its merge ask, the PR alone or joined in a stack here or on the other
// trunk as it turns. Where the refusal came before the ask, nothing merges; played whole and
// unrefused, the same run merges. A sample here: every fifth turn (`sweeps/refusedRunning` takes
// every one).
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TURNED, turnedBeforeTheAsk } from "./support/refusedRunning.ts";

for (const turned of TURNED)
  it.effect(`noMergeIsAskedAfterAGateRefused:${turned}`, () =>
    Effect.asVoid(turnedBeforeTheAsk(turned, 5)),
  );
