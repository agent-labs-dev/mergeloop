// The model's cases, as a test file runs them: each kind's ending commit found once, on a clock of
// its own, so every case of the kind starts at the same time.
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { type Case, exitCommit, play } from "./leavingModel.ts";

export const runCases = (cs: ReadonlyArray<Case>) => {
  const k0 = new Map<string, number>();
  const at = (kind: string) =>
    k0.has(kind)
      ? Effect.succeed(k0.get(kind) as number)
      : Effect.tap(Effect.provide(exitCommit(kind), TestClock.layer()), (k) =>
          Effect.sync(() => k0.set(kind, k)),
        );
  it.effect.each(cs)(
    "ends one enqueue once: $kind, cut $cut, $order, then $person, checks $checks",
    (c) => Effect.flatMap(at(c.kind), (k) => play(c, k)),
  );
};
