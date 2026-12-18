// What a requester asking for an attempt's result is told: the delivery once the machine tells it,
// `Gone` once no result of a begun attempt is kept, and `None` otherwise, the same as for an attempt
// never begun. The object is the asker's own, addressed by its key: another asker's object has
// begun nothing, and tells it `None` for every attempt.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const caller = { attempt: 1, run: 1 };
const NONE = { _tag: "None" };
const GONE = { _tag: "Gone" };

/** A review's runner, its JobBox running. */
const started = Effect.gen(function* () {
  const h = harness();
  const runner = yield* JR.make(h.storage, h.alarm, h.ports);
  yield* runner.start(requestOf("review"));
  yield* runner.spec(caller);
  return { h, runner };
});

describe("the result a requester asks for", () => {
  it.effect("is none until told, the delivery once told and acked, and gone once purged", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      // Running: not yet told, the same as an attempt never begun, or not a number of one.
      for (const attempt of [1, 2, 0, -1, 1.5, Number.NaN])
        expect(yield* runner.result(attempt), String(attempt)).toEqual(NONE);
      yield* runner.done(caller);
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      const told = yield* runner.result(1);
      expect(told).toEqual({ _tag: "Delivered", delivered: yield* runner.delivery(1) });
      expect(told).toMatchObject({ delivered: { attempt: 1, ending: { _tag: "Output" } } });
      yield* runner.ack(1);
      expect(yield* runner.result(1)).toEqual(told);
      expect(yield* runner.result(2)).toEqual(NONE);
      // Purged: gone, told apart from never begun by the last attempt's number alone.
      yield* TestClock.adjust(R.PURGE_AFTER_MS);
      yield* runner.alarm;
      yield* runner.settled;
      expect([h.s.job, h.s.box, h.s.spec, h.s.last]).toEqual([undefined, undefined, undefined, 1]);
      expect(yield* runner.result(1)).toEqual(GONE);
      for (const attempt of [2, 0, 1.5]) expect(yield* runner.result(attempt)).toEqual(NONE);
    }),
  );

  it.effect("is gone for an attempt rolled back before it ran, as for any other", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        slots: { ...h.ports.slots, acquire: () => Effect.succeed(JR.DidNot()) },
      });
      expect(yield* runner.start(requestOf("review"))).toMatchObject({
        _tag: "Refused",
        reason: "AtCapacity",
      });
      expect([h.s.job, h.s.last]).toEqual([undefined, 1]);
      expect(yield* runner.result(1)).toEqual(GONE);
      expect(yield* runner.result(2)).toEqual(NONE);
    }),
  );

  it.effect("is gone for an attempt the record has moved past", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      // A later attempt's record: the earlier one's result is no longer kept.
      h.s.job = { ...(h.s.job as R.Job), attempt: 2 };
      h.s.last = 2;
      expect(yield* runner.result(1)).toEqual(GONE);
      expect(yield* runner.result(2)).toEqual(NONE);
      // Only a whole number names an attempt.
      expect(yield* runner.result(1.5)).toEqual(NONE);
    }),
  );

  it.effect("is a failure, never an answer, when a part the done names is not stored", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      yield* runner.upload(caller, "result.json", 2, { cancel: Effect.void });
      yield* runner.done(caller);
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      // The harness's store keeps no bytes: the part is not there to read.
      const exit = yield* Effect.exit(runner.result(1));
      expect(exit).toEqual(Exit.fail(new JR.DeliveryUnreadable({ part: "1/1/result.json/0" })));
    }),
  );

  it.effect("is none for every attempt on another asker's object", () =>
    Effect.gen(function* () {
      const { runner } = yield* started;
      yield* runner.done(caller);
      yield* runner.settled;
      expect((yield* runner.result(1))._tag).toBe("Delivered");
      const other = harness();
      const theirs = yield* JR.make(other.storage, other.alarm, other.ports);
      for (const attempt of [1, 2]) expect(yield* theirs.result(attempt)).toEqual(NONE);
    }),
  );
});
