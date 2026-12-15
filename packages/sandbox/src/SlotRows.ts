// The job slots' rows in their object's own SQLite, over an `effect/sql` client: the leases, the
// attempts seen, the keys' fences, and when the last reconcile round began.
// Times are unix milliseconds; `released` is 0 or 1; a fence's `until` is null for ever. Tables are
// STRICT.
import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import type * as SlotsObject from "./SlotsObject.ts";
import type * as Slots from "./slots.ts";

const tables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE slot_leases (
    key TEXT PRIMARY KEY,
    installation_id INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    ceiling INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    failures INTEGER NOT NULL
  ) STRICT`;
  yield* sql`CREATE TABLE slot_meta (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  ) STRICT`;
  yield* sql`CREATE TABLE slot_seen (
    key TEXT PRIMARY KEY,
    attempt INTEGER NOT NULL,
    released INTEGER NOT NULL,
    at INTEGER NOT NULL
  ) STRICT`;
});

const fences = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE slot_fences (
    key TEXT PRIMARY KEY,
    attempt INTEGER NOT NULL,
    until INTEGER
  ) STRICT`;
});

/** Brings the slots' tables up to date. Run it on activation, before any call. */
export const migrate = Migrator.make({})({
  loader: Migrator.fromRecord({ "1_slots": tables, "2_fences": fences }),
  table: "slot_migrations",
});

interface LeaseRow {
  readonly key: string;
  readonly installation_id: number;
  readonly attempt: number;
  readonly ceiling: number;
  readonly expires_at: number;
  readonly failures: number;
}

interface SeenRow {
  readonly key: string;
  readonly attempt: number;
  readonly released: number;
  readonly at: number;
}

/**
 * The rows as the slots' storage. The database refusing a statement is a defect: the object's
 * call fails, and its transaction, if any, rolls back.
 */
export const storage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const run = <A>(statement: Effect.Effect<A, SqlError>) => Effect.orDie(statement);
  const rows: SlotsObject.Storage = {
    all: run(sql<LeaseRow>`SELECT * FROM slot_leases`).pipe(
      Effect.map(
        (rs): Slots.Leases =>
          new Map(
            rs.map((r) => [
              r.key,
              {
                key: r.key,
                installationId: r.installation_id,
                attempt: r.attempt,
                ceiling: r.ceiling,
                expiresAt: r.expires_at,
                failures: r.failures,
              },
            ]),
          ),
      ),
    ),
    put: (l) =>
      Effect.asVoid(
        run(sql`INSERT INTO slot_leases
            (key, installation_id, attempt, ceiling, expires_at, failures)
          VALUES (${l.key}, ${l.installationId}, ${l.attempt}, ${l.ceiling}, ${l.expiresAt}, ${l.failures})
          ON CONFLICT (key) DO UPDATE SET installation_id = excluded.installation_id,
            attempt = excluded.attempt, ceiling = excluded.ceiling,
            expires_at = excluded.expires_at, failures = excluded.failures`),
      ),
    remove: (key) => Effect.asVoid(run(sql`DELETE FROM slot_leases WHERE key = ${key}`)),
    seen: run(sql<SeenRow>`SELECT * FROM slot_seen`).pipe(
      Effect.map(
        (rs): Slots.Seens =>
          new Map(
            rs.map((r) => [r.key, { attempt: r.attempt, released: r.released === 1, at: r.at }]),
          ),
      ),
    ),
    see: (key, s) =>
      Effect.asVoid(
        run(sql`INSERT INTO slot_seen (key, attempt, released, at)
          VALUES (${key}, ${s.attempt}, ${s.released ? 1 : 0}, ${s.at})
          ON CONFLICT (key) DO UPDATE SET attempt = excluded.attempt,
            released = excluded.released, at = excluded.at`),
      ),
    forget: (key) => Effect.asVoid(run(sql`DELETE FROM slot_seen WHERE key = ${key}`)),
    fences: run(
      sql<{ key: string; attempt: number; until: number | null }>`SELECT * FROM slot_fences`,
    ).pipe(
      Effect.map(
        (rs): Slots.Fences =>
          new Map(rs.map((r) => [r.key, { attempt: r.attempt, until: r.until }])),
      ),
    ),
    fence: (key, f) =>
      Effect.asVoid(
        run(sql`INSERT INTO slot_fences (key, attempt, until) VALUES (${key}, ${f.attempt}, ${f.until})
          ON CONFLICT (key) DO UPDATE SET attempt = excluded.attempt, until = excluded.until`),
      ),
    lift: (key) => Effect.asVoid(run(sql`DELETE FROM slot_fences WHERE key = ${key}`)),
    lastRound: run(
      sql<{ value: number }>`SELECT value FROM slot_meta WHERE key = 'last_round'`,
    ).pipe(Effect.map((rs) => rs[0]?.value ?? null)),
    roundBegan: (at) =>
      Effect.asVoid(
        run(sql`INSERT INTO slot_meta (key, value) VALUES ('last_round', ${at})
          ON CONFLICT (key) DO UPDATE SET value = max(value, excluded.value)`),
      ),
    transaction: (effect) =>
      sql.withTransaction(effect).pipe(Effect.catchIf(isSqlError, Effect.die)),
  };
  return rows;
});
