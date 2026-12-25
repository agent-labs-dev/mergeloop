// Ported from the tests in `crates/store/src/billing.rs`.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Billing, MAX_KEY, type Subscription } from "../src/Billing.ts";
import { Services } from "./support.ts";

const sub = (status: string, quantity: number): Subscription => ({
  customer: "cus",
  id: "sub",
  item: "si",
  status,
  quantity,
  trialEnd: Option.none(),
});

describe("Billing", () => {
  it.effect("aSubscriptionRoundTrips", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      expect(yield* b.subscription(1)).toEqual(Option.none());
      const trial = { ...sub("trialing", 2), trialEnd: Option.some(100) };
      yield* b.setSubscription(1, trial);
      expect(yield* b.subscription(1)).toEqual(Option.some(trial));
      yield* b.setSubscription(1, sub("active", 2));
      yield* b.setQuantity(1, 3);
      expect(yield* b.subscription(1)).toEqual(Option.some(sub("active", 3)));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("seatCountIsTheWorkspacesOwn", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      expect(yield* b.seatCount(1)).toBe(0);
      yield* b.addSeat(1, "bob", 5);
      yield* b.addSeat(1, "Ada", 6);
      yield* b.addSeat(2, "cy", 7);
      expect([yield* b.seatCount(1), yield* b.seatCount(2), yield* b.seatCount(3)]).toEqual([
        2, 1, 0,
      ]);
      yield* b.removeSeat(1, "bob");
      expect(yield* b.seatCount(1)).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSeatIsTakenOnceAndFreed", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      expect(yield* b.addSeat(1, "bob", 5)).toBe(true);
      expect(yield* b.addSeat(1, "bob", 6)).toBe(false);
      expect(yield* b.addSeat(1, "Ada", 7)).toBe(true);
      expect(yield* b.addSeat(2, "cy", 7)).toBe(true);
      expect(yield* Effect.map(b.seats(1, 1000, Option.none()), (p) => p.rows)).toEqual([
        "Ada",
        "bob",
      ]);
      expect(yield* b.removeSeat(1, "bob")).toBe(true);
      expect(yield* b.removeSeat(1, "bob")).toBe(false);
      expect(yield* Effect.map(b.seats(1, 1000, Option.none()), (p) => p.rows)).toEqual(["Ada"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("liveSubscriptionsFollowTheirSeatsAtLeastOne", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      // No seats, one billed: in sync.
      yield* b.setSubscription(1, sub("trialing", 1));
      // Two seats, one billed.
      yield* b.setSubscription(2, sub("active", 1));
      yield* b.addSeat(2, "ada", 0);
      yield* b.addSeat(2, "bob", 0);
      // Ended: nothing to bill.
      yield* b.setSubscription(3, sub("canceled", 1));
      yield* b.addSeat(3, "ada", 0);
      yield* b.addSeat(3, "bob", 0);
      const unsynced = yield* Effect.map(b.unsynced(1000, Option.none()), (p) => p.rows);
      expect(unsynced.map((u) => [u.installationId, u.seats])).toEqual([[2, 2]]);
      expect(unsynced[0]?.subscription).toEqual(sub("active", 1));
      yield* b.setQuantity(2, 2);
      expect(yield* Effect.map(b.unsynced(1000, Option.none()), (p) => p.rows)).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aKeyedUseCountsOnceHoweverOftenItIsRecorded", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      // A start replayed after a crash, or a step retried, records the same key again.
      expect(yield* b.countOnce(1, "job", "job:7:1", 30)).toBe(true);
      expect(yield* b.countOnce(1, "job", "job:7:1", 31)).toBe(false);
      expect(yield* b.countOnce(1, "job", "job:8:1", 31)).toBe(true);
      // The same key in another workspace, or of another kind, is its own.
      expect(yield* b.countOnce(2, "job", "job:7:1", 31)).toBe(true);
      expect(yield* b.countOnce(1, "pr", "job:7:1", 31)).toBe(true);
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(2);
      // Taken back once: a second take-back finds nothing.
      expect(yield* b.uncount(1, "job", "job:7:1")).toBe(true);
      expect(yield* b.uncount(1, "job", "job:7:1")).toBe(false);
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(1);
      // Unkeyed rows (the Rust's) count beside keyed ones.
      yield* b.recordFairUse(1, "job", 40);
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(2);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aKeyIsPlainAndBounded", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      // Empty, too long, NUL, space, tab, DEL, beyond ASCII: refused to count and to take back.
      for (const key of [
        "",
        "x".repeat(MAX_KEY + 1),
        "a\u0000b",
        "a b",
        "a\tb",
        "a\u007fb",
        "a\u00e9b",
      ]) {
        const counted = yield* Effect.exit(b.countOnce(1, "job", key, 1));
        const taken = yield* Effect.exit(b.uncount(1, "job", key));
        expect([JSON.stringify(key), counted._tag, taken._tag]).toEqual([
          JSON.stringify(key),
          "Failure",
          "Failure",
        ]);
      }
      // The longest, and every visible character, are a key.
      expect(yield* b.countOnce(1, "job", "x".repeat(MAX_KEY), 1)).toBe(true);
      expect(yield* b.countOnce(1, "job", "!~", 1)).toBe(true);
      // A workspace or a time that is no natural number is refused as well.
      for (const [installationId, at] of [
        [-1, 1],
        [1, -1],
        [1, 1.5],
      ] as const) {
        const r = yield* Effect.exit(b.countOnce(installationId, "job", "k", at));
        expect([installationId, at, r._tag]).toEqual([installationId, at, "Failure"]);
      }
      expect((yield* Effect.exit(b.uncount(-1, "job", "k")))._tag).toBe("Failure");
    }).pipe(Effect.provide(Services)),
  );

  it.effect("fairUseCountsTheWindowOfOneWorkspace", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      for (const at of [10, 20, 30]) yield* b.recordFairUse(1, "pr", at);
      yield* b.recordFairUse(1, "job", 30);
      yield* b.recordFairUse(1, "job", 30);
      yield* b.unrecordFairUse(1, "job", 30);
      yield* b.recordFairUse(2, "pr", 30);
      expect(yield* b.fairUseSince(1, "pr", 20)).toBe(2);
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(1);
      expect(yield* b.pruneFairUse(20, 100)).toEqual({ deleted: 1, remaining: 0 });
      expect(yield* b.fairUseSince(1, "pr", 0)).toBe(2);
    }).pipe(Effect.provide(Services)),
  );

  // `unrecord_fair_use`'s loop over `FOR UPDATE SKIP LOCKED` made concurrent refunds take a row
  // each in Postgres; D1 runs one statement at a time, so here they run in either order.
  it.effect("eachRefundTakesBackOneUseWhateverTheirOrder", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      for (let i = 0; i < 3; i++) yield* b.recordFairUse(1, "job", 30);
      yield* Effect.all([b.unrecordFairUse(1, "job", 30), b.unrecordFairUse(1, "job", 30)], {
        concurrency: "unbounded",
      });
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(1);
      // Nothing left at that time: a refund takes nothing else.
      yield* b.unrecordFairUse(1, "job", 30);
      yield* b.unrecordFairUse(1, "job", 30);
      yield* b.recordFairUse(1, "job", 31);
      expect(yield* b.fairUseSince(1, "job", 0)).toBe(1);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("pruningFairUseIsBoundedAndKeepsTheEdge", () =>
    Effect.gen(function* () {
      const b = yield* Billing;
      for (const at of [1, 2, 3, 10]) yield* b.recordFairUse(1, "pr", at);
      expect(yield* b.pruneFairUse(10, 2)).toEqual({ deleted: 2, remaining: 1 });
      expect(yield* b.pruneFairUse(10, 2)).toEqual({ deleted: 1, remaining: 0 });
      // `at < before`: one recorded at `before` stays.
      expect(yield* b.fairUseSince(1, "pr", 0)).toBe(1);
    }).pipe(Effect.provide(Services)),
  );
});
