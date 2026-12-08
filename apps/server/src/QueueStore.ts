import type * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Store from "@mergeloop/store";
import type { ProbeCheck } from "@mergeloop/store/probe";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

/**
 * The object's SQLite as an `effect/sql` client, migrated, with the stores over it. Run it on
 * activation, where Alchemy holds the object's `blockConcurrencyWhile`, so no call is served
 * before the database is migrated.
 *
 * The driver is given the whole native storage, not only `storage.sql`: it runs a transaction on
 * `storage.transaction()` (a savepoint when nested), which commits an alarm set inside it with
 * the rows; given `sql` alone every `withTransaction` fails. Alchemy's wrapper keeps the native
 * state as `raw`. The store is built into a scope of its own, as the construction's scope closes
 * once it returns and workerd gives an object no shutdown hook.
 */
export const buildStore = (state: Cloudflare.DurableObjectState["Service"]) =>
  Layer.buildWithScope(
    Store.layer.pipe(
      Layer.provideMerge(
        SqliteClient.layer({ storage: (state.raw as unknown as cf.DurableObjectState).storage }),
      ),
    ),
    Scope.makeUnsafe(),
  );

/** Whether an alarm set in a store transaction commits and rolls back with its rows. */
export const alarmChecks = (
  store: Store.RepoStore["Service"],
  storage: Cloudflare.DurableObjectState["Service"]["storage"],
) =>
  Effect.gen(function* () {
    const at = (yield* Clock.currentTimeMillis) + 3_600_000;
    const marker = "probe.alarm";
    const checks: Array<ProbeCheck> = [];
    const outcome = (name: string, ok: boolean, detail: string) =>
      void checks.push({ name, ok, detail });

    yield* storage.deleteAlarm();
    yield* store
      .transaction(
        Effect.gen(function* () {
          yield* store.setMeta(marker, "rolled back");
          yield* storage.setAlarm(at);
          return yield* Effect.fail("roll back" as const);
        }),
      )
      .pipe(Effect.ignore);
    const afterRollback = yield* storage.getAlarm();
    const rowAfterRollback = yield* store.meta(marker);
    outcome(
      "alarm: set in a store transaction that rolls back, is not set",
      afterRollback === null && Option.isNone(rowAfterRollback),
      `alarm ${afterRollback}, row ${Option.getOrNull(rowAfterRollback)}`,
    );

    yield* store.transaction(
      Effect.gen(function* () {
        yield* store.setMeta(marker, "committed");
        yield* storage.setAlarm(at);
      }),
    );
    const afterCommit = yield* storage.getAlarm();
    const rowAfterCommit = yield* store.meta(marker);
    outcome(
      "alarm: set in a store transaction that commits, is set with its rows",
      afterCommit === at && Option.getOrNull(rowAfterCommit) === "committed",
      `alarm ${afterCommit === at ? "set" : afterCommit}, row ${Option.getOrNull(rowAfterCommit)}`,
    );
    yield* storage.deleteAlarm();
    return checks;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed<Array<ProbeCheck>>([{ name: "alarm", ok: false, detail: String(cause) }]),
    ),
  );
