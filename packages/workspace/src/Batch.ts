// The one way the workspace database runs several statements as one: D1 has no transaction a
// Worker can hold across round trips, only `db.batch`, which runs its statements in order in one
// SQLite transaction and commits them together or not at all
// (developers.cloudflare.com/d1/worker-api/d1-database, "batch"). `@effect/sql-d1`'s
// `withTransaction` dies ("transactions are not supported in D1"), so no service calls it: every
// multi-statement write is a `Batch.run`, whose statements cannot read each other's results in
// TypeScript, only in SQL.
import { D1Client } from "@effect/sql-d1/D1Client";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

type Results<S extends ReadonlyArray<Statement.Statement<object>>> = {
  readonly [K in keyof S]: Effect.Success<S[K]>;
};

export class Batch extends Context.Service<
  Batch,
  {
    /** Runs the statements in order, atomically: each one's rows, in order. */
    readonly run: <const S extends ReadonlyArray<Statement.Statement<object>>>(
      statements: S,
    ) => Effect.Effect<Results<S>, SqlError>;
  }
>()("@mergeloop/workspace/Batch") {
  /** On D1: one `db.batch` call. */
  static readonly d1 = Layer.effect(
    Batch,
    Effect.gen(function* () {
      const client = yield* D1Client;
      return Batch.of({ run: (statements) => client.batch(statements) as never });
    }),
  );

  /** On a SQLite that has transactions, as the tests' `node:sqlite`: the statements in one. */
  static readonly sqlite = Layer.effect(
    Batch,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Batch.of({
        run: (statements) =>
          sql.withTransaction(
            Effect.forEach(statements, (s): Effect.Effect<ReadonlyArray<object>, SqlError> => s),
          ) as never,
      });
    }),
  );
}
