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
  // Differs from the Rust on purpose: a refused redelivery goes to the back, so a run's limit is
  // not spent on the same refusals for ever, and the newer pending are reached.
  it.effect("aRefusedRedeliveryGoesToTheBack", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      const listed = [
        delivery(4, "d", 500),
        delivery(3, "c", 500),
        delivery(2, "b", 500),
        delivery(1, "a", 500),
      ];
      const first = yield* r.take(listed, T0, 2);
      expect(first.redeliver.map((d) => d.id)).toEqual([1, 2]);
      for (const d of first.redeliver) yield* r.refused(d.guid, T0 + 1);
      const second = yield* r.take([], T0 + 2, 2);
      expect(second.redeliver.map((d) => d.id)).toEqual([3, 4]);
      yield* r.sent("c", T0 + 3);
      yield* r.refused("d", T0 + 4);
      // A refusal is no try: `a` and `b` go again as often as they come round.
      expect((yield* r.take([], T0 + 5, 4)).redeliver.map((d) => d.id)).toEqual([1, 2, 3, 4]);
    }).pipe(Effect.provide(Services)),
  );

  // A refusal keeps the delivery's age: `prune` still forgets it three days on.
  it.effect("aRefusalKeepsItsAge", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(1, "a", 500)], T0, 10);
      yield* r.refused("a", T0 + 10);
      expect(yield* r.prune(T0 + 1, 10)).toEqual({ deleted: 1, remaining: 0 });
    }).pipe(Effect.provide(Services)),
  );

  // Differs from the Rust on purpose: a delivery GitHub no longer has is given up at once.
  it.effect("aGoneDeliveryIsGivenUpAtOnce", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(2, "b", 500), delivery(1, "a", 500)], T0, 10);
      yield* r.gone("a", T0);
      expect((yield* r.take([], T0, 10)).redeliver.map((d) => d.id)).toEqual([2]);
      // A later failure of it does not bring it back.
      expect((yield* r.take([delivery(3, "a", 500)], T0, 10)).redeliver.map((d) => d.id)).toEqual([
        2,
      ]);
    }).pipe(Effect.provide(Services)),
  );

  // The place is written with what was taken in, in one batch; without one, `last` as before.
  it.effect("thePlaceIsKeptWithWhatWasTakenIn", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      expect(yield* r.place).toEqual({ last: Option.none(), catchUp: Option.none() });
      yield* r.take([delivery(10, "a", 500)], T0, 10);
      expect(yield* r.place).toEqual({ last: Option.some(10), catchUp: Option.none() });
      const catchUp = Option.some({
        top: 900,
        next: "/app/hook/deliveries?per_page=100&cursor=v1_800",
      });
      yield* r.take([delivery(900, "b", 500)], T0, 10, { last: Option.some(10), catchUp });
      expect(yield* r.place).toEqual({ last: Option.some(10), catchUp });
      expect(yield* r.last).toEqual(Option.some(10));
      yield* r.take([], T0, 10, { last: Option.some(900), catchUp: Option.none() });
      expect(yield* r.place).toEqual({ last: Option.some(900), catchUp: Option.none() });
      // A place without a last delivery writes nothing; a catch-up without one is refused.
      yield* r.take([], T0, 10, { last: Option.none(), catchUp: Option.none() });
      expect(yield* r.last).toEqual(Option.some(900));
      const refused = yield* Effect.flip(r.take([], T0, 10, { last: Option.none(), catchUp }));
      expect(refused.message).toContain("catch-up");
      // A page's name past its cap is refused, and nothing of the batch is written.
      const long = yield* Effect.flip(
        r.take([delivery(901, "c", 500)], T0, 10, {
          last: Option.some(901),
          catchUp: Option.some({ top: 902, next: "x".repeat(513) }),
        }),
      );
      expect(long.message).toContain("catch_up_next");
      expect(yield* r.last).toEqual(Option.some(900));
    }).pipe(Effect.provide(Services)),
  );
});
