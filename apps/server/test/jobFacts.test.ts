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
import { alarmFor, alarmForFact, factWithAlarm, heldAfter } from "../src/Hosted.ts";

const stores = Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

/** An alarm held in memory; its set fails while `failing`. */
const alarmOf = (at: number | null) => {
  const a = { at, failing: false };
  return {
    a,
    alarms: {
      get: Effect.sync(() => a.at),
      set: (to: number) =>
        a.failing
          ? Effect.fail(new Store.StoreError({ message: "the alarm could not be set" }))
          : Effect.sync(() => {
              a.at = to;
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
      // Asked again, both land: the fact, and its wake-up due at once.
      a.failing = false;
      yield* factWithAlarm(store.transaction, alarms, fact("again"));
      expect(yield* store.meta("job.fact")).toEqual(Option.some("again"));
      expect(a.at).toBe(1_000);
    }).pipe(Effect.scoped),
  );

  it("sets a wake-up already due at now, never at a pending time past", () => {
    // The queue's next is due; the pending alarm is past (the running alarm's own): now.
    expect(alarmForFact(true, Option.some(500), 400, 1_000)).toBe(1_000);
    expect(alarmForFact(true, Option.some(1_000), null, 1_000)).toBe(1_000);
    // The pending alarm at now, perhaps the running one: never its own time, a millisecond on.
    expect(alarmForFact(true, Option.some(500), 1_000, 1_000)).toBe(1_001);
    expect(alarmForFact(true, Option.some(1_000), 1_000, 1_000)).toBe(1_001);
    // Not yet due: the earlier of the two, as a delivery's.
    expect(alarmForFact(true, Option.some(5_000), 9_000, 1_000)).toBe(5_000);
    expect(alarmForFact(true, Option.some(5_000), 3_000, 1_000)).toBe(3_000);
    // The switch off, or nothing due: the pending alarm stands.
    for (const [on, next] of [
      [false, Option.some(500)],
      [true, Option.none()],
    ] as const)
      expect(alarmForFact(on, next, 400, 1_000)).toBe(alarmFor(on, next, 400));
  });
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
    expect(heldAfter(LATER, null, false, 1_000)).toBe(LATER);
    expect(heldAfter(LATER, 5_000, false, 1_000)).toBe(5_000);
    expect(heldAfter(null, 900, false, 1_000)).toBeNull();
    expect(heldAfter(null, 5_000, false, 1_000)).toBe(5_000);
  });
});
