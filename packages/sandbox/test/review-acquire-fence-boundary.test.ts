import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as SlotRows from "../src/SlotRows.ts";
import * as SlotsObject from "../src/SlotsObject.ts";
import * as Slots from "../src/slots.ts";

describe("a released acquire at the fence boundary", () => {
  it.effect("keeps refusing it through the last millisecond it could be accepted", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      let alarmAt: number | null = null;
      const slots = yield* SlotsObject.serve(
        rows,
        {
          confirm: () => Effect.succeed("stopped"),
          reconcile: () => Effect.succeed("stopped"),
          destroy: () => Effect.void,
        },
        {
          get: Effect.sync(() => alarmAt),
          set: (at) =>
            Effect.sync(() => {
              alarmAt = at;
            }),
          delete: Effect.sync(() => {
            alarmAt = null;
          }),
        },
      );
      // The runner is eleven minutes ahead. Its release overtakes the acquire.
      const req = {
        key: "job",
        installationId: 7,
        attempt: 1,
        acceptedAt: Slots.SEEN_FOR_MS + Slots.ACQUIRE_WITHIN_MS,
      };
      yield* TestClock.setTime(Slots.ACQUIRE_WITHIN_MS);
      yield* slots.release(req.key, req.attempt, req.acceptedAt);
      // The normal ten-minute seen marker expires before the stamped acquire does.
      yield* TestClock.setTime(Slots.ACQUIRE_WITHIN_MS + Slots.SEEN_FOR_MS);
      yield* slots.alarm;
      expect((yield* rows.seen).has(req.key)).toBe(false);
      expect((yield* rows.fences).has(req.key)).toBe(true);
      // Deliver the fence's alarm and then the delayed acquire at the inclusive cutoff.
      yield* TestClock.setTime(req.acceptedAt + Slots.ACQUIRE_WITHIN_MS);
      yield* slots.alarm;
      const got = yield* slots.acquire(req);
      expect(got._tag).not.toBe("Acquired");
      expect((yield* rows.all).has(req.key)).toBe(false);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
});
