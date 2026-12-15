// A run's first done, in every state the run can be in, then an eviction, then a second done
// (`firstDone` in `test/support/doneOnce.ts`): both answers equal, and equal to what is stored.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { firstDone, STATES } from "./support/doneOnce.ts";

describe("a run's first done, in every state it can be in", () => {
  it.effect("is stored, and is what a done of a fresh instance is told", () =>
    Effect.gen(function* () {
      const bad: Array<string> = [];
      const told = new Map<string, string>();
      for (const state of STATES)
        for (const alarm of [false, true]) {
          const r = yield* firstDone(state, alarm);
          bad.push(...r.bad);
          told.set(`${state}${alarm ? ", alarm" : ""}`, JSON.stringify(r.first));
        }
      expect(bad).toEqual([]);
      // What each state answers: the run's result while the machine waits on it; before the spec,
      // refused; once it no longer waits, past its time; with no record of its attempt left, not
      // this job's. The world's containers are never found running, so the alarm's liveness check
      // ends a live run.
      const DONE = '{"_tag":"Done","parts":[]}';
      const SPEC = '{"_tag":"Refused","status":409,"reason":"the spec was not fetched"}';
      const PAST = '{"_tag":"Refused","status":410,"reason":"the run is past its time"}';
      const GONE = '{"_tag":"Refused","status":404,"reason":"not this job\'s running container"}';
      expect(Object.fromEntries(told)).toEqual({
        "before its spec is fetched": SPEC,
        "before its spec is fetched, alarm": SPEC,
        live: DONE,
        "live, alarm": DONE,
        "a moment before its deadline": DONE,
        "a moment before its deadline, alarm": PAST,
        "at its deadline": PAST,
        "at its deadline, alarm": PAST,
        "a moment past its deadline": PAST,
        "a moment past its deadline, alarm": PAST,
        cancelled: PAST,
        "cancelled, alarm": PAST,
        "its attempt moved on": GONE,
        "its attempt moved on, alarm": GONE,
        "a later run of its attempt holds the box": PAST,
        "a later run of its attempt holds the box, alarm": PAST,
        "its box purged": GONE,
        "its box purged, alarm": GONE,
      });
    }),
  );
});
