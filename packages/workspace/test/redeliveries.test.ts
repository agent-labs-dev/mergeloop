// Ported from the tests in `crates/mergepatrol/src/redeliver.rs`.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Delivery, Redeliveries } from "../src/Redeliveries.ts";
import { Services, T0 } from "./support.ts";

const delivery = (id: number, guid: string, status: number): Delivery => ({
  id,
  guid,
  delivered: status >= 200 && status < 300,
});

/** The ids to send again, each sent: `ok` says which GitHub took. */
const redeliver = (deliveries: ReadonlyArray<Delivery>, ok: (id: number) => boolean = () => true) =>
  Effect.gen(function* () {
    const r = yield* Redeliveries;
    const taken = yield* r.take(deliveries, T0, 1000);
    for (const { guid, id } of taken.redeliver) if (ok(id)) yield* r.sent(guid, T0);
    return taken.redeliver.map((d) => d.id);
  });

describe("Redeliveries", () => {
  it.effect("aFailedDeliveryGoesAgainUntilItSucceeds", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      // Newest first: `b` failed, then succeeded on its own redelivery.
      const first = [
        delivery(4, "b", 204),
        delivery(3, "c", 0),
        delivery(2, "b", 502),
        delivery(1, "a", 500),
      ];
      expect(yield* redeliver(first)).toEqual([1, 3]);
      expect(yield* r.last).toEqual(Option.some(4));
      // `a`'s redelivery succeeds, `c`'s fails again.
      expect(yield* redeliver([delivery(6, "a", 204), delivery(5, "c", 503)])).toEqual([5]);
      expect(yield* redeliver([])).toEqual([5]);
      // Three tries at most.
      expect(yield* redeliver([])).toEqual([]);
      // The last try's failure shows late.
      expect(yield* redeliver([delivery(7, "c", 502)])).toEqual([]);
      expect(yield* r.last).toEqual(Option.some(7));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRedeliveryGithubDidNotTakeIsNoTry", () =>
    Effect.gen(function* () {
      const first = [delivery(2, "b", 500), delivery(1, "a", 500)];
      // GitHub refuses `a`'s, and takes `b`'s.
      for (let i = 0; i < 3; i++) {
        expect(yield* redeliver(first, (id) => id !== 1)).toEqual([1, 2]);
      }
      expect(yield* redeliver([], (id) => id !== 1)).toEqual([1]);
    }).pipe(Effect.provide(Services)),
  );

  // New: what memory lost on a restart is kept, and a failure after a success starts over.

  it.effect("aFailureAfterASuccessStartsItsTriesOver", () =>
    Effect.gen(function* () {
      expect(yield* redeliver([delivery(1, "a", 500)])).toEqual([1]);
      expect(yield* redeliver([delivery(2, "a", 500)])).toEqual([2]);
      // Succeeded, then failed again, in one listing: as Rust took them in, oldest first.
      expect(yield* redeliver([delivery(4, "a", 500), delivery(3, "a", 204)])).toEqual([4]);
      expect(yield* redeliver([])).toEqual([4]);
      expect(yield* redeliver([])).toEqual([4]);
      expect(yield* redeliver([])).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("givenUpDeliveriesArePrunedWithAge", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* redeliver([delivery(1, "a", 500)]);
      expect(yield* r.prune(T0, 10)).toEqual({ deleted: 0, remaining: 0 });
      expect(yield* r.prune(T0 + 1, 10)).toEqual({ deleted: 1, remaining: 0 });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("twoFailuresAfterASuccessKeepTheRestart", () =>
    Effect.gen(function* () {
      expect(yield* redeliver([delivery(1, "a", 500)])).toEqual([1]);
      expect(yield* redeliver([delivery(2, "a", 500)])).toEqual([2]);
      // Oldest first: succeeded, failed, failed. Three fresh tries, as Rust's loop gives.
      const listing = [delivery(5, "a", 500), delivery(4, "a", 500), delivery(3, "a", 204)];
      expect(yield* redeliver(listing)).toEqual([5]);
      expect(yield* redeliver([])).toEqual([5]);
      expect(yield* redeliver([])).toEqual([5]);
      expect(yield* redeliver([])).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("pruningIsBounded", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take(
        [delivery(3, "c", 500), delivery(2, "b", 500), delivery(1, "a", 500)],
        T0,
        1000,
      );
      expect(yield* r.prune(T0 + 1, 2)).toEqual({ deleted: 2, remaining: 1 });
      expect(yield* r.prune(T0 + 1, 2)).toEqual({ deleted: 1, remaining: 0 });
    }).pipe(Effect.provide(Services)),
  );
});
