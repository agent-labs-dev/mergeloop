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
  it("keeps a wake-up set at now while it ran", () => {
    // The alarm fired at 900; a fact set 1 000 while it ran; it ends at 1 000.
    expect(heldAfter(LATER, 1_000, 900, 1_000)).toBe(1_000);
    // One set past now while it ran, too.
    expect(heldAfter(LATER, 999, 900, 1_000)).toBe(999);
    // Where the platform shows no alarm while one runs, any pending one was set since.
    expect(heldAfter(LATER, 1_000, null, 1_000)).toBe(1_000);
  });

  it("drops the running alarm's own, and keeps one still to come", () => {
    expect(heldAfter(LATER, 900, 900, 1_000)).toBe(LATER);
    expect(heldAfter(LATER, null, 900, 1_000)).toBe(LATER);
    expect(heldAfter(LATER, 5_000, 900, 1_000)).toBe(5_000);
    expect(heldAfter(null, 900, 900, 1_000)).toBeNull();
    expect(heldAfter(null, 5_000, 900, 1_000)).toBe(5_000);
  });
});
