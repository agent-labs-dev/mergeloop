// Ported from the tests in `crates/mergepatrol/src/redeliver.rs`.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Delivery, Redeliveries } from "../src/Redeliveries.ts";
import { exec, Services, T0 } from "./support.ts";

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
    for (const { guid, id } of taken.redeliver) if (ok(id)) yield* r.sent(guid, id, T0);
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
      for (const d of first.redeliver) yield* r.refused(d.guid, d.id, T0 + 1);
      const second = yield* r.take([], T0 + 2, 2);
      expect(second.redeliver.map((d) => d.id)).toEqual([3, 4]);
      yield* r.sent("c", 3, T0 + 3);
      yield* r.refused("d", 4, T0 + 4);
      // A refusal is no try: `a` and `b` go again as often as they come round.
      expect((yield* r.take([], T0 + 5, 4)).redeliver.map((d) => d.id)).toEqual([1, 2, 3, 4]);
    }).pipe(Effect.provide(Services)),
  );

  // A refusal keeps the delivery's age: `prune` still forgets it three days on.
  it.effect("aRefusalKeepsItsAge", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(1, "a", 500)], T0, 10);
      yield* r.refused("a", 1, T0 + 10);
      expect(yield* r.prune(T0 + 1, 10)).toEqual({ deleted: 1, remaining: 0 });
    }).pipe(Effect.provide(Services)),
  );

  // A row never moves backwards: an older delivery of its guid, in a listing taken in again or
  // out of order, changes nothing. Not in the Rust, whose memory never saw a listing twice.
  it.effect("aRowNeverMovesBackwards", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      // The newer failure of `b`, then an older success of it: `b` stays pending, at 20.
      yield* r.take([delivery(20, "b", 500)], T0, 10);
      yield* r.take([delivery(10, "b", 204)], T0, 10);
      expect(yield* r.last).toEqual(Option.some(20));
      expect((yield* r.take([], T0, 10)).redeliver).toEqual([{ guid: "b", id: 20 }]);
      // An older failure of `b`: its row stays at 20.
      yield* r.take([delivery(5, "b", 500)], T0, 10);
      expect((yield* r.take([], T0, 10)).redeliver).toEqual([{ guid: "b", id: 20 }]);
      // A newer success drops it.
      yield* r.take([delivery(30, "b", 204)], T0, 10);
      expect((yield* r.take([], T0, 10)).redeliver).toEqual([]);
      // The cursor never goes back either.
      expect(yield* r.last).toEqual(Option.some(30));
    }).pipe(Effect.provide(Services)),
  );

  // A listing taken in twice is taken in once.
  it.effect("aListingTakenInTwiceIsTakenInOnce", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      const listing = [delivery(3, "a", 204), delivery(2, "b", 500), delivery(1, "a", 500)];
      const once = yield* r.take(listing, T0, 10);
      yield* r.sent("b", 2, T0);
      const twice = yield* r.take(listing, T0, 10);
      expect(once.redeliver).toEqual([{ guid: "b", id: 2 }]);
      expect(twice.redeliver).toEqual([{ guid: "b", id: 2 }]);
      expect(yield* r.last).toEqual(Option.some(3));
    }).pipe(Effect.provide(Services)),
  );
  // A listing in parts is recorded whole before anything is decided: a success in its second
  // part saves a row the first part's failure would, alone, have given up at its third try.
  it.effect("aListingIsDecidedOnlyOnceWhole", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(1, "g-ok", 500)], T0, 10);
      for (let i = 0; i < 3; i++) yield* r.sent("g-ok", 1, T0);
      // Newest first: the success is in the newer part, the failure's repeat in the older.
      yield* r.record([delivery(1, "g-ok", 500)], T0);
      yield* r.record([delivery(9, "g-ok", 204)], T0);
      const settled = yield* r.settle(Option.some(9), T0, 10, { before: 0, limit: 10 });
      expect(settled.gaveUp).toEqual([]);
      expect(settled.redeliver).toEqual([]);
      expect(yield* r.last).toEqual(Option.some(9));
    }).pipe(Effect.provide(Services)),
  );

  // Recording moves no cursor: a run that dies between parts lists again from the old one.
  it.effect("recordingMovesNoCursor", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(5, "a", 204)], T0, 10);
      yield* r.record([delivery(9, "b", 500)], T0);
      expect(yield* r.last).toEqual(Option.some(5));
      // Recorded twice is recorded once.
      yield* r.record([delivery(9, "b", 500)], T0);
      const settled = yield* r.settle(Option.some(9), T0, 10, { before: 0, limit: 10 });
      expect(settled.redeliver).toEqual([{ guid: "b", id: 9 }]);
    }).pipe(Effect.provide(Services)),
  );

  // Settle prunes after recording: a row whose failure this very listing records is touched now,
  // so it is not forgotten, however old it was. Give up, prune, cursor, select, in that order.
  it.effect("settlePrunesWhatTheListingDidNotTouch", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(2, "old", 500), delivery(1, "kept", 500)], T0, 10);
      yield* r.record([delivery(3, "kept", 500)], T0 + 100);
      const settled = yield* r.settle(Option.some(3), T0 + 100, 10, {
        before: T0 + 50,
        limit: 10,
      });
      expect(settled.pruned).toBe(1);
      expect(settled.redeliver).toEqual([{ guid: "kept", id: 3 }]);
    }).pipe(Effect.provide(Services)),
  );

  // A slow run cannot charge a try to a row a newer run restarted, nor move a time back.
  it.effect("aTryNamesItsDeliveryAndNoTimeGoesBack", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      yield* r.take([delivery(1, "a", 500)], T0, 10);
      // A newer failure of `a`, after a success: its tries start over at delivery 3.
      yield* r.take([delivery(3, "a", 500), delivery(2, "a", 204)], T0 + 10, 10);
      // The slow run's try of delivery 1 changes nothing.
      yield* r.sent("a", 1, T0 + 5);
      yield* r.refused("a", 1, T0 + 5);
      const row = (yield* exec("SELECT tries, updated_at, attempted_at FROM redeliveries"))[0];
      expect(row).toEqual({ tries: 0, updated_at: T0 + 10, attempted_at: 0 });
      // Its own, at an earlier time than the row's, moves no time back.
      yield* r.sent("a", 3, T0 + 5);
      expect((yield* exec("SELECT tries, updated_at, attempted_at FROM redeliveries"))[0]).toEqual({
        tries: 1,
        updated_at: T0 + 10,
        attempted_at: T0 + 5,
      });
      yield* r.refused("a", 3, T0 + 1);
      expect((yield* exec("SELECT attempted_at FROM redeliveries"))[0]?.attempted_at).toBe(T0 + 5);
      // Nor a try's own attempt time, from a run slower than the last refusal.
      yield* r.refused("a", 3, T0 + 9);
      yield* r.sent("a", 3, T0 + 6);
      expect((yield* exec("SELECT tries, attempted_at FROM redeliveries"))[0]).toEqual({
        tries: 2,
        attempted_at: T0 + 9,
      });
      // A repeat of the same delivery keeps the newer time.
      yield* r.take([delivery(3, "a", 500)], T0 + 2, 10);
      expect((yield* exec("SELECT updated_at FROM redeliveries"))[0]?.updated_at).toBe(T0 + 10);
    }).pipe(Effect.provide(Services)),
  );
});

describe("the sweep's hold", () => {
  it.effect("is one sweep's at a time, until it lets go or its time ends", () =>
    Effect.gen(function* () {
      const store = yield* Redeliveries;
      expect(yield* store.hold("a", T0, T0 + 300_000)).toBe(true);
      expect(yield* store.hold("b", T0 + 1, T0 + 300_001)).toBe(false);
      // Its time ends at `held_until`: from then another may hold it.
      expect(yield* store.hold("b", T0 + 299_999, T0 + 600_000)).toBe(false);
      expect(yield* store.hold("b", T0 + 300_000, T0 + 600_000)).toBe(true);
      // A release by one who no longer holds it changes nothing.
      yield* store.release("a");
      expect(yield* store.hold("c", T0 + 300_001, T0 + 600_001)).toBe(false);
      yield* store.release("b");
      expect(yield* store.hold("c", T0 + 300_001, T0 + 600_001)).toBe(true);
    }).pipe(Effect.provide(Services)),
  );
});

describe("the sweep's guard", () => {
  it.effect("lets a holder write, and refuses one whose hold another took", () =>
    Effect.gen(function* () {
      const store = yield* Redeliveries;
      const d = (id: number): Delivery => ({ id, guid: "g", delivered: false });
      expect(yield* store.hold("a", T0, T0 + 1000)).toBe(true);
      const a = store.heldBy("a");
      yield* a.record([d(1)], T0);
      yield* a.sent("g", 1, T0);
      yield* a.refused("g", 1, T0);
      yield* a.settle(Option.none(), T0, 10, { before: 0, limit: 10 });
      expect(yield* store.hold("b", T0 + 1000, T0 + 2000)).toBe(true);
      const lost = [
        yield* Effect.flip(a.record([d(2)], T0 + 1001)),
        yield* Effect.flip(a.sent("g", 1, T0 + 1001)),
        yield* Effect.flip(a.refused("g", 1, T0 + 1001)),
        yield* Effect.flip(a.settle(Option.some(2), T0 + 1001, 10, { before: 0, limit: 10 })),
      ];
      expect(lost.map((e) => e.message)).toEqual(Array(4).fill("a no longer holds the sweep"));
      const row = (yield* exec("SELECT delivery_id, tries FROM redeliveries"))[0];
      expect(row).toEqual({ delivery_id: 1, tries: 1 });
      expect(yield* exec("SELECT count(*) AS n FROM redelivery_guard")).toEqual([{ n: 0 }]);
      yield* store.heldBy("b").sent("g", 1, T0 + 1002);
      expect((yield* exec("SELECT tries FROM redeliveries"))[0]).toEqual({ tries: 2 });
    }).pipe(Effect.provide(Services)),
  );
});
