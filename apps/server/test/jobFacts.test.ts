// A job's fact and the wake-up it calls for, as a repository's object keeps them (`Hosted.ts`): in
// one transaction, over the object's real SQLite store; and a wake-up set while an alarm runs, due at
// once, is not taken for that alarm's own.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Store from "@mergeloop/store";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { alarmForFact, factWithAlarm, heldAfter, setsAlarm } from "../src/Hosted.ts";

const stores = Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

/** An alarm held in memory; its set fails while `failing`. */
const alarmOf = (at: number | null) => {
  const a = { at, failing: false, sets: [] as Array<number> };
  return {
    a,
    alarms: {
      get: Effect.sync(() => a.at),
      set: (to: number) =>
        a.failing
          ? Effect.fail(new Store.StoreError({ message: "the alarm could not be set" }))
          : Effect.sync(() => {
              a.at = to;
              a.sets.push(to);
            }),
    },
  };
};

describe("a job's fact and its wake-up", () => {
  it.effect("commit together: an alarm that cannot be set leaves no fact", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const context = yield* Layer.build(stores);
      const store = Context.get(context, Store.RepoStore);
      const { a, alarms } = alarmOf(6_000_000);
      const fact = (value: string) => ({
        fact: store.setMeta("job.fact", value),
        on: Effect.succeed(true),
        next: Effect.succeed(Option.some(1_000)),
      });
      a.failing = true;
      const failed = yield* Effect.exit(factWithAlarm(store.transaction, alarms, fact("first")));
      expect(failed._tag).toBe("Failure");
      expect(yield* store.meta("job.fact")).toEqual(Option.none());
      expect(a.at).toBe(6_000_000);
      // Asked again, both land: the fact, and its wake-up due at once, a millisecond on.
      a.failing = false;
      yield* factWithAlarm(store.transaction, alarms, fact("again"));
      expect(yield* store.meta("job.fact")).toEqual(Option.some("again"));
      expect(a.at).toBe(1_001);
    }).pipe(Effect.scoped),
  );

  it("sets the queue's next wake-up after now; a pending alarm stands only while it is later", () => {
    const NOW = 1_000;
    const pendings = [null, 500, NOW, 9_000] as const;
    const nexts = [Option.none(), Option.some(400), Option.some(NOW), Option.some(5_000)] as const;
    const table = pendings.flatMap((pending) =>
      nexts.flatMap((next) =>
        [true, false].map((on) => [on, next, pending, alarmForFact(on, next, pending, NOW)]),
      ),
    );
    expect(table).toEqual(
      pendings.flatMap((pending) =>
        nexts.flatMap((next) =>
          [true, false].map((on) => {
            // The switch off, or nothing next: the pending alarm, whatever it is.
            if (!on || Option.isNone(next)) return [on, next, pending, pending];
            // Due or past: a millisecond after now; later: when it is due.
            const wanted = next.value <= NOW ? NOW + 1 : next.value;
            // Only a pending alarm later than now stands, and only where it is sooner.
            const at = pending !== null && pending > NOW ? Math.min(pending, wanted) : wanted;
            return [on, next, pending, at];
          }),
        ),
      ),
    );
    // Spelled out where it matters: never at or before now, a past pending never kept.
    expect(alarmForFact(true, Option.some(5_000), 500, NOW)).toBe(5_000);
    expect(alarmForFact(true, Option.some(5_000), NOW, NOW)).toBe(5_000);
    expect(alarmForFact(true, Option.some(400), NOW, NOW)).toBe(NOW + 1);
    expect(alarmForFact(true, Option.some(400), 500, NOW)).toBe(NOW + 1);
    expect(alarmForFact(true, Option.some(5_000), 9_000, NOW)).toBe(5_000);
    expect(alarmForFact(true, Option.some(400), 9_000, NOW)).toBe(NOW + 1);
  });

  it("sets nothing where the alarm wanted is the pending one", () => {
    expect(setsAlarm(null, null)).toBe(false);
    expect(setsAlarm(1_001, 1_001)).toBe(false);
    expect(setsAlarm(500, 500)).toBe(false);
    expect(setsAlarm(1_001, 1_000)).toBe(true);
    expect(setsAlarm(1_001, null)).toBe(true);
  });

  it.effect("sets a fact's wake-up that the pending alarm already is, never again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const context = yield* Layer.build(stores);
      const store = Context.get(context, Store.RepoStore);
      const { a, alarms } = alarmOf(5_000);
      const fact = (at: number) => ({
        fact: store.setMeta("job.fact", String(at)),
        on: Effect.succeed(true),
        next: Effect.succeed(Option.some(at)),
      });
      yield* factWithAlarm(store.transaction, alarms, fact(5_000));
      // The switch off: the pending alarm, past, is what it calls for, and is not set again.
      const past = alarmOf(500);
      yield* factWithAlarm(store.transaction, past.alarms, {
        ...fact(400),
        on: Effect.succeed(false),
      });
      expect([a.sets, past.a.sets]).toEqual([[], []]);
    }).pipe(Effect.scoped),
  );

  it.effect("sets two due facts in one millisecond once, a millisecond on, never at now", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const context = yield* Layer.build(stores);
      const store = Context.get(context, Store.RepoStore);
      // The alarm firing at now, its time still pending.
      const { a, alarms } = alarmOf(1_000);
      const fact = (value: string) => ({
        fact: store.setMeta("job.fact", value),
        on: Effect.succeed(true),
        next: Effect.succeed(Option.some(1_000)),
      });
      yield* factWithAlarm(store.transaction, alarms, fact("first"));
      yield* factWithAlarm(store.transaction, alarms, fact("second"));
      expect(a.sets).toEqual([1_001]);
    }).pipe(Effect.scoped),
  );
});

describe("the alarm held once one ran", () => {
  const LATER = 6_000_000;
  it("keeps a wake-up set while it ran, however soon, the same millisecond included", () => {
    // The alarm fired at 900 and ends at 1 000; a fact set a wake-up while it ran.
    expect(heldAfter(LATER, 1_000, true, 1_000)).toBe(1_000);
    expect(heldAfter(LATER, 999, true, 1_000)).toBe(999);
    // Set while it ran at the very time it fired at: still the fact's, not the alarm's own.
    expect(heldAfter(LATER, 900, true, 1_000)).toBe(900);
  });

  it("drops its own, and keeps one still to come", () => {
    // Nothing set while it ran: a pending alarm at or before now is the one that fired.
    expect(heldAfter(LATER, 900, false, 1_000)).toBe(LATER);
    expect(heldAfter(LATER, 1_000, false, 1_000)).toBe(LATER);
    // A millisecond after now: still to come, it stands.
    expect(heldAfter(LATER, 1_001, false, 1_000)).toBe(1_001);
    expect(heldAfter(LATER, null, false, 1_000)).toBe(LATER);
    expect(heldAfter(LATER, 5_000, false, 1_000)).toBe(5_000);
    expect(heldAfter(null, 900, false, 1_000)).toBeNull();
    expect(heldAfter(null, 5_000, false, 1_000)).toBe(5_000);
  });
});
