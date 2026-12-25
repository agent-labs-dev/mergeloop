import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { Heard } from "../src/Heard.ts";
import { migrate } from "../src/Migrations.ts";
import { QueueStore } from "../src/QueueStore.ts";
import { ReadCache } from "../src/ReadCache.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { ReviewStore } from "../src/ReviewStore.ts";

/**
 * What a Durable Object's SQLite refuses and `node:sqlite` takes: a statement with more than 100
 * bound parameters, or of more than 100,000 bytes (measured by `@mergeloop/store/probe`).
 */
export const DO_MAX_PARAMETERS = 100;
export const DO_MAX_STATEMENT_BYTES = 100_000;

/** How many statements the limit has seen, for the test that it sees them all. */
export const seen = { statements: 0 };

/** Fails, as a defect, a statement a Durable Object would refuse. */
const withinDurableObjectLimits = (statement: Statement.Statement<unknown>) =>
  Effect.suspend(() => {
    seen.statements++;
    const [text, params] = statement.compile();
    const bytes = new TextEncoder().encode(text).length;
    return params.length > DO_MAX_PARAMETERS || bytes > DO_MAX_STATEMENT_BYTES
      ? Effect.die(
          new Error(
            `a Durable Object refuses ${params.length} parameters, ${bytes} bytes: ${text}`,
          ),
        )
      : Effect.succeed(statement);
  });

/** Holds every statement to a Durable Object's limits. */
export const DurableObjectLimits = Layer.succeed(
  Statement.CurrentTransformer,
  withinDurableObjectLimits,
);

/**
 * A fresh in-memory database, whose every statement, from the first pragma and migration on, is
 * held to a Durable Object's limits.
 */
export const Sqlite = SqliteClient.layer({ filename: ":memory:" }).pipe(
  Layer.provideMerge(DurableObjectLimits),
);

/** A fresh, migrated in-memory database for each test that provides it. */
export const Db = Layer.effectDiscard(migrate).pipe(Layer.provideMerge(Sqlite));

/** The stores over `Db`. */
export const Stores = Layer.mergeAll(
  RepoStore.layer,
  ReadCache.layer,
  ReviewStore.layer,
  Heard.layer,
  QueueStore.layer,
).pipe(Layer.provideMerge(Db));

/** Runs raw SQL, as the Rust tests do to age rows. */
export const exec = (statement: string, ...params: ReadonlyArray<string | number | null>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe(statement, params);
  });

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** A fixed now, so tests control time: 2026-12-08T12:00:00Z. */
export const T0 = Date.UTC(2026, 11, 8, 12);

/**
 * Runs `self` with a yield before each statement, so other fibers' statements run between any
 * two of its own: what a Durable Object's interleaved requests could do between awaits.
 */
export const yieldingBetweenStatements = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.provideService(self, Statement.CurrentTransformer, (statement) =>
    Effect.andThen(Effect.yieldNow, withinDurableObjectLimits(statement)),
  );
