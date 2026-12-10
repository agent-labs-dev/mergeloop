import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { SqlError } from "effect/sql/SqlError";

/**
 * A store call failed: the database refused a statement, a row did not decode, an argument was
 * out of range, or a row would pass the database's size limit. A row too large names its table
 * and its size.
 */
export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string;
  readonly cause?: unknown;
  readonly table?: string;
  readonly bytes?: number;
}> {}

/** Every failure of `self` as a `StoreError` saying what was being done. */
export const wrap =
  (message: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, StoreError, R> =>
    Effect.mapError(self, (cause) =>
      cause instanceof StoreError ? cause : new StoreError({ message, cause }),
    );

/** `sql.withTransaction`, with the database's own failures as `StoreError`s. */
export const transaction =
  (sql: SqlClient.SqlClient) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | StoreError, R> =>
    Effect.mapError(sql.withTransaction(self), (cause) =>
      cause instanceof SqlError ? new StoreError({ message: "transaction", cause }) : cause,
    );
