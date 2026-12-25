// A Durable Object built as the job runner's and the job slots' objects are: Alchemy's
// Effect-native object, `@effect/sql-sqlite-do` over the object's native storage, and the alarm set
// through the object's storage. Its calls ask the local Workers runtime what those objects rely
// on: an alarm set inside a transaction, an alarm at the millisecond it runs, a transaction that
// awaits, and the object's life under Alchemy. Test only: the runtime harness deploys it.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

/** What the alarm handler saw each time it ran. */
export interface Fired {
  readonly at: number;
  readonly retryCount: number;
  /** What `getAlarm` answered inside the handler, before it set any. */
  readonly alarmInside: number | null;
}

export interface ProbeShape {
  /** This activation, and how many activations the object's storage has counted. */
  readonly activation: () => Effect.Effect<{ readonly id: string; readonly count: number }>;
  /** Drops the object's memory, as an eviction does: its storage stays. */
  readonly evict: () => Effect.Effect<void>;
  /** No alarm, no rows but the activations'. */
  readonly reset: () => Effect.Effect<void>;
  /** Writes a row and sets the alarm to `at` in one transaction, which then fails or commits. */
  readonly alarmInTransaction: (
    at: number,
    fail: boolean,
  ) => Effect.Effect<{ readonly alarm: number | null; readonly row: string | null }>;
  /** Sets the alarm to `at`, a time the handler sets again `again` times, each at its own now. */
  readonly arm: (at: number, again: number) => Effect.Effect<{ readonly now: number }>;
  readonly fired: () => Effect.Effect<ReadonlyArray<Fired>>;
  /** A transaction that writes, waits `ms` on a timer, and writes again. */
  readonly slowTransaction: (
    ms: number,
    fail: boolean,
  ) => Effect.Effect<{ readonly began: number; readonly ended: number }>;
  /** Sets the alarm to `at`, then deletes it in a transaction that fails: what is set after. */
  readonly deleteInFailedTransaction: (
    at: number,
  ) => Effect.Effect<{ readonly alarm: number | null }>;
  /** Inserts a row into an AUTOINCREMENT table and deletes every row: the id it took. */
  readonly autoincrement: () => Effect.Effect<{ readonly id: number }>;
  /** Writes `value` under `key`, and answers only once it has. */
  readonly write: (key: string, value: string) => Effect.Effect<void>;
  /** A row, and when it was read. */
  readonly read: (
    key: string,
  ) => Effect.Effect<{ readonly value: string | null; readonly at: number }>;
  readonly alarm: (info?: {
    readonly retryCount: number;
  }) => Effect.Effect<void, never, RuntimeContext>;
}

export default class RuntimeProbe extends Cloudflare.DurableObject<RuntimeProbe>()(
  "RuntimeProbe",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    // Activation, inside the object's `blockConcurrencyWhile`.
    return Effect.gen(function* () {
      const runtime = yield* RuntimeContext;
      const native = state.raw as unknown as cf.DurableObjectState;
      const context = yield* Layer.buildWithScope(
        SqliteClient.layer({ storage: native.storage }),
        Scope.makeUnsafe(),
      );
      const db = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.provide(e, context).pipe(Effect.orDie);
      const inRuntime = <A>(e: Effect.Effect<A, never, RuntimeContext>) =>
        Effect.provideService(e, RuntimeContext, runtime);
      const getAlarm = inRuntime(state.storage.getAlarm());
      const setAlarm = (at: number) => inRuntime(state.storage.setAlarm(at));
      const deleteAlarm = inRuntime(state.storage.deleteAlarm());

      const put = (key: string, value: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`INSERT INTO probe (key, value) VALUES (${key}, ${value})
            ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
        });
      const get = (key: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ value: string }>`SELECT value FROM probe WHERE key = ${key}`;
          return rows[0]?.value ?? null;
        });
      const transaction = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(e));

      const count = yield* db(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE IF NOT EXISTS probe (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
          yield* sql`CREATE TABLE IF NOT EXISTS probe_seq (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)`;
          const n = Number((yield* get("activations")) ?? "0") + 1;
          yield* put("activations", String(n));
          return n;
        }),
      );
      const id = crypto.randomUUID();

      return {
        activation: () => Effect.succeed({ id, count }),
        evict: () =>
          Effect.sync(() => (native as unknown as { abort: (r: string) => void }).abort("evicted")),
        reset: () =>
          Effect.andThen(
            deleteAlarm,
            db(
              Effect.flatMap(
                SqlClient.SqlClient,
                (sql) => sql`DELETE FROM probe WHERE key != 'activations'`,
              ),
            ),
          ),
        alarmInTransaction: (at, fail) =>
          Effect.gen(function* () {
            yield* db(
              transaction(
                Effect.gen(function* () {
                  yield* put("row", fail ? "rolled back" : "committed");
                  yield* setAlarm(at);
                  if (fail) return yield* Effect.fail("roll back");
                }),
              ).pipe(Effect.ignore),
            );
            return { alarm: yield* getAlarm, row: yield* db(get("row")) };
          }),
        arm: (at, again) =>
          Effect.gen(function* () {
            yield* db(put("again", String(again)));
            yield* setAlarm(at);
            return { now: Date.now() };
          }),
        fired: () => Effect.map(db(get("fired")), (v) => JSON.parse(v ?? "[]") as Array<Fired>),
        slowTransaction: (ms, fail) =>
          Effect.gen(function* () {
            const began = Date.now();
            yield* db(
              transaction(
                Effect.gen(function* () {
                  yield* put("slow", "begun");
                  yield* Effect.sleep(ms);
                  yield* put("slow", "done");
                  if (fail) return yield* Effect.fail("roll back");
                }),
              ).pipe(Effect.ignore),
            );
            return { began, ended: Date.now() };
          }),
        deleteInFailedTransaction: (at) =>
          Effect.gen(function* () {
            yield* setAlarm(at);
            yield* db(
              transaction(Effect.andThen(deleteAlarm, Effect.fail("roll back"))).pipe(
                Effect.ignore,
              ),
            );
            return { alarm: yield* getAlarm };
          }),
        autoincrement: () =>
          db(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`INSERT INTO probe_seq (v) VALUES ('x')`;
              const rows = yield* sql<{ id: number }>`SELECT max(id) AS id FROM probe_seq`;
              yield* sql`DELETE FROM probe_seq`;
              return { id: Number(rows[0]?.id) };
            }),
          ),
        write: (key, value) => db(put(key, value)),
        read: (key) => Effect.map(db(get(key)), (value) => ({ value, at: Date.now() })),
        alarm: (info) =>
          db(
            Effect.gen(function* () {
              const fired = JSON.parse((yield* get("fired")) ?? "[]") as Array<Fired>;
              const at = Date.now();
              const alarmInside = yield* getAlarm;
              yield* put(
                "fired",
                JSON.stringify([
                  ...fired,
                  { at, retryCount: info?.retryCount ?? 0, alarmInside: alarmInside ?? null },
                ]),
              );
              const again = Number((yield* get("again")) ?? "0");
              if (again > 0) {
                yield* put("again", String(again - 1));
                yield* setAlarm(at);
              }
            }),
          ),
      } satisfies ProbeShape;
    }).pipe(Effect.orDie);
  }),
) {}
