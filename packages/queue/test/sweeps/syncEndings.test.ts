// Every case of `syncEndings`: each ending a sync makes, and a job's ejection as the control, cut
// at each call and commit of its run, with each thing a person may do before the next step.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { ACTS, type Cut, endingCase, MAKINGS, mainsOwn, sizes } from "../support/syncEndings.ts";

const sized = await Promise.all(
  MAKINGS.map(
    async (m) => [m, await Effect.runPromise(Effect.provide(sizes(m), TestClock.layer()))] as const,
  ),
);

describe("an ending a step began, cut", () => {
  for (const [m, { calls, commits }] of sized) {
    const cuts: Record<string, Array<Cut>> = {
      "an eviction before a call": Array.from({ length: calls }, (_, i) => ({
        kind: "evict" as const,
        at: i + 1,
        when: "before" as const,
      })),
      "an eviction after a call": Array.from({ length: calls }, (_, i) => ({
        kind: "evict" as const,
        at: i + 1,
        when: "after" as const,
      })),
      "an eviction at a commit": Array.from({ length: commits }, (_, i) => ({
        kind: "commit" as const,
        at: i + 1,
      })),
      "a call that fails": Array.from({ length: calls }, (_, i) => ({
        kind: "fail" as const,
        at: i + 1,
      })),
    };
    for (const a of ACTS) {
      for (const [what, all] of Object.entries(cuts)) {
        const test = mainsOwn(m, what, a) ? it.effect.fails : it.effect;
        test(`${m.job === true ? "a job's: " : ""}${m.scenario}, ${what}, the person: ${a}`, () =>
          Effect.forEach(all, (cut) => endingCase(m, cut, a), { discard: true }));
      }
    }
  }
});
