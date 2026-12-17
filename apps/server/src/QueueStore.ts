import type * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Store from "@mergeloop/store";
import { PROBE_PREFIX, type ProbeCheck } from "@mergeloop/store/probe";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * The object's alarm, read and written only inside the store's transaction. The driver opens
 * `storage.transaction()` on the native storage without Alchemy knowing, and Alchemy's storage
 * calls do not take the driver's lock, so an alarm call made outside the store's transaction while
 * another call is inside one would join that transaction and roll back with it. Through these it
 * waits for its turn instead.
 */
export interface Alarms {
  readonly get: Effect.Effect<number | null, Store.StoreError, RuntimeContext>;
  readonly set: (at: number) => Effect.Effect<void, Store.StoreError, RuntimeContext>;
  readonly delete: Effect.Effect<void, Store.StoreError, RuntimeContext>;
}

/** What an object with a store works through: the stores, and its alarm. */
export interface QueueStore {
  readonly context: Context.Context<
    | Store.RepoStore
    | Store.ReadCache
    | Store.ReviewStore
    | Store.Heard
    | Store.QueueStore
    | SqlClient.SqlClient
  >;
  readonly store: Store.RepoStore["Service"];
  readonly alarms: Alarms;
}

/**
 * The object's SQLite as an `effect/sql` client, migrated, with the stores over it, and the only
 * way to its alarm. Run it on activation, where Alchemy holds the object's
 * `blockConcurrencyWhile`, so no call is served before the database is migrated. It needs the
 * runtime: at plan time `state.raw` is a placeholder, not storage.
 *
 * The driver is given the whole native storage, not only `storage.sql`: it runs a transaction on
 * `storage.transaction()` (a savepoint when nested), which commits an alarm set inside it with
 * the rows; given `sql` alone every `withTransaction` fails. Alchemy's wrapper keeps the native
 * state as `raw`. The store is built into a scope of its own, as the construction's scope closes
 * once it returns and workerd gives an object no shutdown hook.
 */
export const buildStore = (
  state: Cloudflare.DurableObjectState["Service"],
): Effect.Effect<QueueStore, unknown, RuntimeContext> =>
  Effect.gen(function* () {
    yield* RuntimeContext;
    const native = state.raw as unknown as cf.DurableObjectState;
    const context = yield* Layer.buildWithScope(
      Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
        Layer.provideMerge(SqliteClient.layer({ storage: native.storage })),
      ),
      Scope.makeUnsafe(),
    );
    const store = Context.get(context, Store.RepoStore);
    const storage = state.storage;
    return {
      context,
      store,
      alarms: {
        get: store.transaction(storage.getAlarm()),
        set: (at) => store.transaction(storage.setAlarm(at)),
        delete: store.transaction(storage.deleteAlarm()),
      },
    };
  });

/** The `meta` row that marks an object as the probe's own. */
const PROBE_OBJECT_MARK = `${PROBE_PREFIX}:object`;

/** The `meta` row the queue keeps its repo's key in: an object that has one holds a repo. */
export const QUEUE_KEY = "queue.key";

/** The `meta` rows the queue keeps besides its repo's key: its last wake, its ticks. */
export const WOKE_AT = "queue.woke_at";
export const TICKS = "queue.ticks";
/** A dev stack's test's overrides of one object (`RepoQueue`'s dev RPCs): never set elsewhere. */
export const DEV_QUEUE = "dev.queue";
export const DEV_SANDBOX = "dev.sandbox";
export const DEV_SKEW = "dev.skew";

/** How long after a wake the alarm fires. */
export const TICK_AFTER_MS = 1_000;

/** The next alarm after a wake that wants one at `wanted`: an earlier pending alarm stands. */
export const nextAlarm = (pending: number | null, wanted: number): number =>
  pending === null ? wanted : Math.min(pending, wanted);

/**
 * Whether the probe may run here: it writes, prunes the GitHub read cache and deletes the alarm,
 * so only on a dev deploy and on an object that never held a repo. Such an object is marked the
 * probe's on its first run, while it still holds nothing.
 */
export const mayProbe = (store: Store.RepoStore["Service"], devRoutes: boolean) =>
  Effect.gen(function* () {
    if (!devRoutes) return "the dev routes are off";
    if (Option.isSome(yield* store.meta(QUEUE_KEY))) return "this object holds a repo's queue";
    if (Option.isSome(yield* store.meta(PROBE_OBJECT_MARK))) return undefined;
    const sql = yield* SqlClient.SqlClient;
    const [held] = yield* sql<{ n: number }>`SELECT
        (SELECT count(*) FROM meta) + (SELECT count(*) FROM lanes)
      + (SELECT count(*) FROM events) + (SELECT count(*) FROM exits)
      + (SELECT count(*) FROM label_heads) + (SELECT count(*) FROM reviews)
      + (SELECT count(*) FROM gh_repo_reads) + (SELECT count(*) FROM gh_prs)
      + (SELECT count(*) FROM gh_values) + (SELECT count(*) FROM gh_value_prefixes)
      + (SELECT count(*) FROM heard_facts) + (SELECT count(*) FROM heard_deliveries) AS n`;
    if ((held?.n ?? 0) > 0) return "this object holds data that is not the probe's";
    yield* store.setMeta(PROBE_OBJECT_MARK, "1");
    return undefined;
  }).pipe(Effect.mapError((cause) => new Store.StoreError({ message: "probe guard", cause })));

/**
 * Whether an alarm set in a store transaction commits and rolls back with its rows, and whether
 * one set by another call while a transaction is open waits for it rather than joining it. Leaves
 * no alarm and no row, whatever the outcome.
 */
export const alarmChecks = ({ context, store, alarms }: QueueStore) =>
  Effect.gen(function* () {
    const at = (yield* Clock.currentTimeMillis) + 3_600_000;
    const marker = `${PROBE_PREFIX}:alarm`;
    const checks: Array<ProbeCheck> = [];
    const outcome = (name: string, ok: boolean, detail: string) =>
      void checks.push({ name, ok, detail });
    // The store has no call that drops a `meta` row: the queue never drops one.
    const reset = Effect.gen(function* () {
      yield* alarms.delete;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM meta WHERE key = ${marker}`;
    }).pipe(Effect.provide(context));

    return yield* Effect.gen(function* () {
      yield* reset;
      yield* store
        .transaction(
          Effect.gen(function* () {
            yield* store.setMeta(marker, "rolled back");
            yield* alarms.set(at);
            return yield* Effect.fail("roll back" as const);
          }),
        )
        .pipe(Effect.ignore);
      const afterRollback = yield* alarms.get;
      const rowAfterRollback = yield* store.meta(marker);
      outcome(
        "alarm: set in a store transaction that rolls back, is not set",
        afterRollback === null && Option.isNone(rowAfterRollback),
        `alarm ${afterRollback}, row ${Option.getOrNull(rowAfterRollback)}`,
      );

      yield* reset;
      yield* store.transaction(
        Effect.gen(function* () {
          yield* store.setMeta(marker, "committed");
          yield* alarms.set(at);
        }),
      );
      const afterCommit = yield* alarms.get;
      const rowAfterCommit = yield* store.meta(marker);
      outcome(
        "alarm: set in a store transaction that commits, is set with its rows",
        afterCommit === at && Option.getOrNull(rowAfterCommit) === "committed",
        `alarm ${afterCommit === at ? "set" : afterCommit}, row ${Option.getOrNull(rowAfterCommit)}`,
      );

      // Another call's transaction is open, and suspended, when this one sets the alarm.
      yield* reset;
      const entered = yield* Deferred.make<void>();
      const other = yield* store
        .transaction(
          Effect.gen(function* () {
            yield* store.setMeta(marker, "other");
            yield* Deferred.succeed(entered, undefined);
            yield* Effect.sleep("50 millis");
            return yield* Effect.fail("roll back" as const);
          }),
        )
        .pipe(Effect.ignore, Effect.forkChild);
      yield* Deferred.await(entered);
      yield* alarms.set(at);
      yield* Fiber.join(other);
      const afterOther = yield* alarms.get;
      const rowAfterOther = yield* store.meta(marker);
      outcome(
        "alarm: set while another call's transaction is open, survives its rollback",
        afterOther === at && Option.isNone(rowAfterOther),
        `alarm ${afterOther === at ? "set" : afterOther}, row ${Option.getOrNull(rowAfterOther)}`,
      );
      return checks;
    }).pipe(Effect.ensuring(Effect.ignore(reset)));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed<Array<ProbeCheck>>([{ name: "alarm", ok: false, detail: String(cause) }]),
    ),
  );
