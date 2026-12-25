// What billing keeps of Stripe: a workspace's customer, the first recorded standing; the one seat
// sync's hold and place; and the billing writes that only the subscription read, under the hold,
// may make.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Billing, type Subscription } from "../src/Billing.ts";
import { StripeLedger } from "../src/StripeLedger.ts";
import { Services } from "./support.ts";

const sub = (id: string, status = "active", quantity = 1): Subscription => ({
  customer: "cus",
  id,
  item: `si_${id}`,
  status,
  quantity,
  trialEnd: Option.none(),
});

describe("StripeLedger", () => {
  it.effect("a workspace's customer is the first recorded, and its own", () =>
    Effect.gen(function* () {
      const l = yield* StripeLedger;
      expect(yield* l.customer(1)).toEqual(Option.none());
      expect(yield* l.recordCustomer(1, "cus_a")).toBe("cus_a");
      expect(yield* l.recordCustomer(1, "cus_b")).toBe("cus_a");
      expect(yield* l.recordCustomer(2, "cus_c")).toBe("cus_c");
      expect([yield* l.customer(1), yield* l.customer(2)]).toEqual([
        Option.some("cus_a"),
        Option.some("cus_c"),
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("one seat sync holds at a time, until its hold ends or it lets go", () =>
    Effect.gen(function* () {
      const l = yield* StripeLedger;
      expect(yield* l.holdSeatSync("a", 0, 100)).toBe(true);
      expect(yield* l.holdSeatSync("b", 50, 150)).toBe(false);
      expect([yield* l.holdsSeatSync("a", 100), yield* l.holdsSeatSync("a", 101)]).toEqual([
        true,
        false,
      ]);
      expect(yield* l.holdSeatSync("b", 100, 200)).toBe(true);
      expect(yield* l.holdsSeatSync("a", 0)).toBe(false);
      yield* l.releaseSeatSync("a");
      expect(yield* l.holdSeatSync("c", 150, 250)).toBe(false);
      yield* l.releaseSeatSync("b");
      expect(yield* l.holdSeatSync("c", 150, 250)).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("the sync's place moves only while its run holds", () =>
    Effect.gen(function* () {
      const l = yield* StripeLedger;
      expect(yield* l.seatSyncAfter).toBe(0);
      yield* l.holdSeatSync("a", 0, 100);
      yield* l.advanceSeatSync({ holder: "a", now: 10 }, 7);
      expect(yield* l.seatSyncAfter).toBe(7);
      yield* l.advanceSeatSync({ holder: "b", now: 10 }, 9);
      yield* l.advanceSeatSync({ holder: "a", now: 100 }, 9);
      expect(yield* l.seatSyncAfter).toBe(7);
      // A new hold keeps the place.
      yield* l.holdSeatSync("b", 200, 300);
      expect(yield* l.seatSyncAfter).toBe(7);
    }).pipe(Effect.provide(Services)),
  );
});

describe("Billing's guarded writes", () => {
  it.effect("a subscription replaces only the one read", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      expect(yield* b.replaceSubscription(1, sub("s1"), Option.none())).toBe(true);
      // Read none, but one stands now: not written.
      expect(yield* b.replaceSubscription(1, sub("s2"), Option.none())).toBe(false);
      // Read another than the one that stands: not written.
      expect(yield* b.replaceSubscription(1, sub("s2"), Option.some("s9"))).toBe(false);
      expect(yield* b.replaceSubscription(1, sub("s2", "trialing"), Option.some("s1"))).toBe(true);
      expect(Option.map(yield* b.subscription(1), (s) => [s.id, s.status])).toEqual(
        Option.some(["s2", "trialing"]),
      );
    }).pipe(Effect.provide(Services)),
  );

  it.effect("under a seat sync's hold, only while it holds", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      const l = yield* StripeLedger;
      yield* b.setSubscription(1, sub("s1"));
      expect(
        yield* b.replaceSubscription(1, sub("s1", "canceled"), Option.some("s1"), {
          holder: "a",
          now: 0,
        }),
      ).toBe(false);
      yield* l.holdSeatSync("a", 0, 100);
      // At the hold's very end, it holds no more.
      expect(
        yield* b.replaceSubscription(1, sub("s1", "canceled"), Option.some("s1"), {
          holder: "a",
          now: 100,
        }),
      ).toBe(false);
      expect(yield* b.setQuantityOf(1, "s1", 3, { holder: "a", now: 50 })).toBe(true);
      // Another subscription than the one stored, another holder, or the hold over: nothing.
      expect(yield* b.setQuantityOf(1, "s0", 4, { holder: "a", now: 50 })).toBe(false);
      expect(yield* b.setQuantityOf(1, "s1", 4, { holder: "b", now: 50 })).toBe(false);
      expect(yield* b.setQuantityOf(1, "s1", 4, { holder: "a", now: 100 })).toBe(false);
      expect(Option.map(yield* b.subscription(1), (s) => s.quantity)).toEqual(Option.some(3));
      expect(
        yield* b.replaceSubscription(1, sub("s1", "canceled"), Option.some("s1"), {
          holder: "a",
          now: 50,
        }),
      ).toBe(true);
    }).pipe(Effect.provide(Services)),
  );
});
