// Where two parts of the package decide one boundary in time, they decide it alike at the instant
// itself: each reads one time, through `reached`. Here, the pairs that cross objects.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import * as Slots from "../src/slots.ts";
import { memoryWorld } from "./support/doneOnce.ts";

describe("a boundary decided in two places", () => {
  it("a lease's ceiling, as the slots set it, is the machine's own", () => {
    expect(Slots.JOB_CEILING_MS).toBe(R.JOB_CEILING_MS);
  });

  it.effect("the runner destroys an attempt from the lease's ceiling, not a moment before", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const destroyed: Array<number> = [];
      const runner = yield* JR.make(w.storage, w.alarm, {
        ...w.ports,
        containers: {
          ...w.ports.containers,
          destroyAttempt: (attempt) =>
            Effect.sync(() => {
              destroyed.push(attempt);
              return JR.Did();
            }),
        },
      });
      const lease = { key: "k", attempt: 1, ceiling: 5 * 60_000 };
      yield* TestClock.setTime(lease.ceiling - 1);
      yield* runner.reconcile(lease);
      expect(destroyed).toEqual([]);
      yield* TestClock.setTime(lease.ceiling);
      yield* runner.reconcile(lease);
      expect(destroyed).toEqual([1]);
    }),
  );

  it("an acquire is acceptable through its last instant, and a fence is lifted only after it", () => {
    // A stamp a caller sends may be no whole millisecond: the window is exact all the same.
    for (const stamp of [0, 1, 0.5, 1.25, Slots.ACQUIRE_WITHIN_MS, 11 * 60_000, 3_600_000]) {
      const fences = new Map([["k", { attempt: 1, until: Slots.fenceOf(stamp) }]]);
      for (const now of [
        Slots.opensAt(stamp) - 1,
        Slots.opensAt(stamp),
        stamp,
        Slots.closesAt(stamp) - 1,
        Slots.closesAt(stamp),
        Slots.closesAt(stamp) + 1,
      ]) {
        // Never both acceptable and lifted; once lifted, never acceptable again.
        const lifted = Slots.lifted(fences, now).length > 0;
        expect(lifted && Slots.acceptable(stamp, now), `${stamp} at ${now}`).toBe(false);
        if (lifted)
          for (const later of [now, now + 1, now + Slots.ACQUIRE_WITHIN_MS])
            expect(Slots.acceptable(stamp, later), `${stamp} at ${later}`).toBe(false);
      }
      // Exactly the instants within ACQUIRE_WITHIN of the stamp, both ends included: every whole
      // millisecond either side of each end.
      const W = Slots.ACQUIRE_WITHIN_MS;
      for (const end of [stamp - W, stamp + W])
        for (let now = Math.floor(end) - 2; now <= Math.ceil(end) + 2; now++)
          expect(Slots.acceptable(stamp, now), `${stamp} at ${now}`).toBe(
            Math.abs(now - stamp) <= W,
          );
      expect(Slots.acceptable(stamp, Slots.closesAt(stamp) - 1)).toBe(true);
      expect(Slots.lifted(fences, Slots.closesAt(stamp))).toEqual(["k"]);
    }
  });
});
