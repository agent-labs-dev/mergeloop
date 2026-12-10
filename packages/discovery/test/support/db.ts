// The workspace database the tests run on: `node:sqlite` in memory, migrated, every statement held
// to D1's limits as `@mergeloop/workspace`'s harness holds them, and watched by a probe that
// counts the calls a Worker would make to D1 (a batch is one) and can crash the run at any
// statement: from then on every statement dies, as a Worker that is gone sends nothing.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

/** What D1 refuses (developers.cloudflare.com/d1/platform/limits). */
const D1_MAX_PARAMETERS = 100;
const D1_MAX_STATEMENT_BYTES = 100_000;
const D1_MAX_VALUE_BYTES = 2_000_000;

export class Crash extends Error {
  constructor() {
    super("the Worker is gone");
  }
}

/** What the database saw, and when to crash. */
export interface Probe {
  /** Statements run, in a batch or not. */
  statements: number;
  /** Calls a Worker makes to D1: a batch, or a statement outside one. */
  calls: number;
  inBatch: boolean;
  /** The statement, counted from 1, at which the Worker dies. */
  crashAt: number;
  dead: boolean;
  /** The next batch that writes a listing or a repository is refused for its data, as D1 refuses one. */
  refuseWrite: boolean;
  /** Batches refused so. */
  refused: number;
  /** The next batch that writes a listing, a repository or a sighting fails as D1 fails, for a moment. */
  failWrite: boolean;
  /** Batches failed so. */
  failed: number;
}

export const probe: Probe = {
  statements: 0,
  calls: 0,
  inBatch: false,
  crashAt: Number.POSITIVE_INFINITY,
  dead: false,
  refuseWrite: false,
  refused: 0,
  failWrite: false,
  failed: 0,
};

export const resetProbe = () => {
  probe.statements = 0;
  probe.calls = 0;
  probe.inBatch = false;
  probe.crashAt = Number.POSITIVE_INFINITY;
  probe.dead = false;
  probe.refuseWrite = false;
  probe.refused = 0;
  probe.failWrite = false;
  probe.failed = 0;
};

const bytes = (v: unknown) =>
  typeof v === "string"
    ? new TextEncoder().encode(v).length
    : v instanceof Uint8Array
      ? v.length
      : 0;

const watched = (statement: Statement.Statement<unknown>) =>
  Effect.suspend(() => {
    // A Worker that is gone sends nothing more: no call counted.
    if (probe.dead) return Effect.die(new Crash());
    probe.statements++;
    if (!probe.inBatch) probe.calls++;
    if (probe.statements >= probe.crashAt) probe.dead = true;
    if (probe.dead) return Effect.die(new Crash());
    const [text, params] = statement.compile();
    const size = new TextEncoder().encode(text).length;
    const total = params.reduce((n: number, p) => n + bytes(p), 0);
    return params.length > D1_MAX_PARAMETERS ||
      size > D1_MAX_STATEMENT_BYTES ||
      total > D1_MAX_VALUE_BYTES
      ? Effect.die(new Error(`D1 refuses: ${text.slice(0, 200)}`))
      : Effect.succeed(statement);
  });

/** `Batch` on SQLite, a call of its own, as `db.batch` is one round trip. */
const countedBatch = Layer.effect(
  Batch,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return Batch.of({
      run: (statements) =>
        Effect.suspend(() => {
          if (probe.dead) return Effect.die(new Crash());
          probe.calls++;
          const texts = statements.map((s) => s.compile()[0]);
          const writes = texts.some((t) => /INSERT INTO (reread_listing|repos)/.test(t));
          const d1Failed = (message: string) =>
            Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UnknownError({ cause: new Error(message), message }),
              }),
            ) as never;
          if (probe.refuseWrite && writes) {
            probe.refuseWrite = false;
            probe.refused++;
            return d1Failed(
              "D1_ERROR: UNIQUE constraint failed: repos.installation_id, repos.name",
            );
          }
          if (
            probe.failWrite &&
            (writes || texts.some((t) => /INSERT INTO installation_states/.test(t)))
          ) {
            probe.failWrite = false;
            probe.failed++;
            return d1Failed("D1_ERROR: Network connection lost.");
          }
          probe.inBatch = true;
          return sql
            .withTransaction(
              Effect.forEach(
                statements,
                (s): Effect.Effect<ReadonlyArray<object>, never> => s as never,
              ),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  probe.inBatch = false;
                }),
              ),
            ) as never;
        }),
    });
  }),
);

const Sqlite = countedBatch.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(Layer.succeed(Statement.CurrentTransformer, watched)),
);

/** Every workspace service over a fresh, migrated database. */
export const Db = primaryServices.pipe(
  Layer.provideMerge(Layer.effectDiscard(migrate).pipe(Layer.provideMerge(Sqlite))),
);

export const exec = (statement: string, ...params: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<Record<string, unknown>>(statement, params as ReadonlyArray<never>);
  });

/** A fixed now: 2026-12-08T12:00:00Z. */
export const T0 = Date.UTC(2026, 11, 8, 12);
