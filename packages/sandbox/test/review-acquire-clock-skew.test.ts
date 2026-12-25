import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../src/JobSlots.ts";
import * as Slots from "../src/slots.ts";

describe("an acquire delayed beyond its release fence", () => {
  it.effect(
    "cannot take a lease after the release marker is forgotten, with a runner clock ahead",
    () =>
      Effect.gen(function* () {
        const rows = JobSlots.memoryStorage();
        const slots = yield* JobSlots.make(rows, {
          confirm: () => Effect.succeed("stopped"),
          reconcile: () => Effect.succeed("stopped"),
          destroy: () => Effect.void,
        });
        // At slots time zero the runner accepts, on a clock eleven minutes ahead,
        // and sends this acquire. Its first delivery remains in flight.
        const req: Slots.AcquireRequest = {
          key: "job",
          installationId: 7,
          attempt: 1,
          acceptedAt: Slots.SEEN_FOR_MS + Slots.ACQUIRE_WITHIN_MS,
        };
        // One minute later the runner gives up and its release reaches the slots.
        yield* TestClock.setTime(Slots.ACQUIRE_WITHIN_MS);
        yield* slots.release(req.key, req.attempt);
        expect(rows.seenSnapshot().get(req.key)?.released).toBe(true);
        // The slots' alarm forgets the fence ten minutes after the release.
        yield* TestClock.adjust(Slots.SEEN_FOR_MS);
        yield* slots.reconcile;
        expect(rows.seenSnapshot().has(req.key)).toBe(false);
        // The original acquire finally arrives. Its timestamp now matches the slots'
        // clock, although the runner has already released and dropped the attempt.
        const got = yield* slots.acquire(req);
        expect(got._tag).not.toBe("Acquired");
        expect(rows.snapshot().has(req.key)).toBe(false);
      }),
  );
});
