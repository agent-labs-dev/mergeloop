import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { utf8Bytes } from "@mergeloop/store/internal";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { Batch } from "../src/Batch.ts";
import { primaryServices } from "../src/index.ts";
import { MAX_VALUE_BYTES } from "../src/internal.ts";
import { migrate } from "../src/Migrations.ts";

/**
 * What D1 refuses and `node:sqlite` takes (developers.cloudflare.com/d1/platform/limits): more
 * than 100 bound parameters, a statement of more than 100,000 bytes, a bound value of more than
 * 2,000,000 bytes.
 */
export const D1_MAX_PARAMETERS = 100;
export const D1_MAX_STATEMENT_BYTES = 100_000;

/** How many statements the limit has seen, for the test that it sees them all. */
export const seen = { statements: 0 };

const valueBytes = (v: unknown): number =>
  typeof v === "string" ? utf8Bytes(v) : v instanceof Uint8Array ? v.length : 0;

/** Fails, as a defect, a statement D1 would refuse. */
const withinD1Limits = (statement: Statement.Statement<unknown>) =>
  Effect.suspend(() => {
    seen.statements++;
    const [text, params] = statement.compile();
    const bytes = new TextEncoder().encode(text).length;
    const largest = Math.max(0, ...params.map(valueBytes));
    // A statement's values all go into one row at most, or one bound list: together, the limit.
    const together = params.reduce((n: number, p) => n + valueBytes(p), 0);
    return params.length > D1_MAX_PARAMETERS ||
      bytes > D1_MAX_STATEMENT_BYTES ||
      largest > MAX_VALUE_BYTES ||
      together > MAX_VALUE_BYTES
      ? Effect.die(
          new Error(
            `D1 refuses ${params.length} parameters, ${bytes} bytes, a ${largest}-byte value: ${text.slice(0, 300)}`,
          ),
        )
      : Effect.succeed(statement);
  });

export const D1Limits = Layer.succeed(Statement.CurrentTransformer, withinD1Limits);

/** A fresh in-memory database, every statement held to D1's limits, with batches. */
export const Sqlite = Batch.sqlite.pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  Layer.provideMerge(D1Limits),
);

/** A fresh `Sqlite`, migrated. */
export const Db = Layer.effectDiscard(migrate).pipe(Layer.provideMerge(Sqlite));

/** Every service over a fresh, migrated `Sqlite`. */
export const Services = primaryServices.pipe(Layer.provideMerge(Db));

export const exec = (statement: string, ...params: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<Record<string, unknown>>(statement, params as ReadonlyArray<never>);
  });

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** A fixed now: 2026-12-08T12:00:00Z. */
export const T0 = Date.UTC(2026, 11, 8, 12);
