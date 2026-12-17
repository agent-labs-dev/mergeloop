// A sample of the generated sweep (`sweeps/endedEnqueues`): each way and point, queued again or
// not, played whole.
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { AGAIN, ENDINGS, playCase, WHENS } from "./support/endedEnqueue.ts";

for (const ending of ENDINGS)
  for (const when of WHENS)
    for (const queuedAgain of AGAIN)
      it.effect(
        `aRunActsOnlyForItsEnqueue:${ending},${when},${queuedAgain ? "again" : "once"}`,
        () => Effect.asVoid(playCase(ending, when, queuedAgain)),
      );
