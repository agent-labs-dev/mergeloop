import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { migrate } from "../src/Migrations.ts";
import { ReadCache } from "../src/ReadCache.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { ReviewStore } from "../src/ReviewStore.ts";

/** A fresh, migrated in-memory database for each test that provides it. */
export const Db = Layer.effectDiscard(migrate).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

export const Stores = Layer.mergeAll(RepoStore.layer, ReadCache.layer, ReviewStore.layer).pipe(
  Layer.provideMerge(Db),
);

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
