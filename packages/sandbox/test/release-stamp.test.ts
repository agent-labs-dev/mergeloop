// A release carries its attempt's own stamp, the one its acquires carry, from the machine to the
// slots: the fence the slots raise for it stands until no acquire of the attempt can be granted.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { commitOf } from "./support/custody.ts";
import { memoryWorld } from "./support/doneOnce.ts";
import { requestOf } from "./support/request.ts";

const ACCEPTED = 1_234;
const started = R.step(
  undefined,
  { _tag: "Start", request: requestOf(), digest: "d", attempt: 1 },
  ACCEPTED,
);

describe("a release", () => {
  it("is stamped as its attempt's acquire is, whichever way the attempt ends", () => {
    const acquire = started.effects.find((c) => c._tag === "AcquireLease");
    expect(acquire).toEqual({ _tag: "AcquireLease", attempt: 1, acceptedAt: ACCEPTED });
    const job = started.job as R.Job;
    const ends = [
      // Refused a slot.
      R.step(job, { _tag: "AtCapacity", attempt: 1 }, ACCEPTED + 1),
      // Never leased before the acceptance went stale.
      R.step(job, { _tag: "Alarm" }, ACCEPTED + R.STALE_MS),
    ];
    for (const end of ends)
      expect(end.effects.filter((c) => c._tag === "ReleaseLease")).toEqual([
        { _tag: "ReleaseLease", attempt: 1, acceptedAt: ACCEPTED },
      ]);
  });

  it.effect("reaches the slots with that stamp", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const asked: Array<[number, number]> = [];
      const world = JR.world(
        {
          ...w.ports,
          slots: {
            ...w.ports.slots,
            release: (attempt, acceptedAt) =>
              Effect.sync(() => {
                asked.push([attempt, acceptedAt]);
                return { _tag: "Did", value: undefined } as const;
              }),
          },
        },
        w.storage,
      );
      yield* world.run(
        { _tag: "ReleaseLease", attempt: 3, acceptedAt: ACCEPTED },
        undefined,
        commitOf(w.storage),
      );
      expect(asked).toEqual([[3, ACCEPTED]]);
    }),
  );
});
