// A delivery in its object (`Delivery.deliver`): its facts, the queue's hand-over and the alarm
// they call for, in one transaction; a delivery applied before sets the alarm too, so one a crash
// cut short between the two is whole once GitHub sends it again.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import { DoorMessage } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type DoorAlarm, deliver } from "../src/Delivery.ts";

const Stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const encoded = (delivery: string, repoId = 42) =>
  Schema.encodeSync(DoorMessage)({
    delivery,
    repoId,
    repo: Option.getOrThrow(RepoName.parse("o/r")),
    installationId: 7,
    changes: [],
    pushed: Option.none(),
    labeled: Option.none(),
    forkLabeled: Option.none(),
    unlabeled: Option.none(),
    labelChanged: [],
    replied: Option.none(),
  } as DoorMessage);

const NO_ALARM: DoorAlarm<never> = { get: Effect.succeed(null), set: () => Effect.void };

/** Delivers `delivery`, recording the hand-over and the rearm; `failRearm` fails it. */
const run = (delivery: string, seen: Array<string>, failRearm = false, repoId = 42) =>
  Effect.gen(function* () {
    const store = yield* Store.RepoStore;
    return yield* Effect.result(
      deliver(
        store,
        NO_ALARM,
        encoded(delivery, repoId),
        () => Effect.sync(() => void seen.push(`hand ${delivery}`)),
        Effect.suspend(() => {
          seen.push(`rearm ${delivery}`);
          return failRearm
            ? Effect.fail(new Store.StoreError({ message: "evicted" }))
            : Effect.void;
        }),
      ),
    );
  });

describe("a delivery in its object", () => {
  it.effect("handsItsFactsOverThenSetsTheAlarm", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      yield* run("d1", seen);
      expect(seen).toEqual(["hand d1", "rearm d1"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("appliedBeforeSetsTheAlarmAgainAndHandsNothingOver", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      yield* run("d1", seen);
      seen.length = 0;
      yield* run("d1", seen);
      expect(seen).toEqual(["rearm d1"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("whoseAlarmFailsIsNotAppliedSoItsRedeliveryIsWhole", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      const failed = yield* run("d1", seen, true);
      expect(failed._tag).toBe("Failure");
      seen.length = 0;
      yield* run("d1", seen);
      expect(seen).toEqual(["hand d1", "rearm d1"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("forAnotherRepositoryDoesNeither", () =>
    Effect.gen(function* () {
      const seen: Array<string> = [];
      yield* run("d1", seen);
      seen.length = 0;
      yield* run("d2", seen, false, 43);
      expect(seen).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );
});
