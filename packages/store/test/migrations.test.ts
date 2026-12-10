import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { TABLE_COLUMNS } from "../src/internal.ts";
import { migrate, migrateWith, REPO_STORE_DDL } from "../src/Migrations.ts";
import { DO_MAX_STATEMENT_BYTES, exec, Sqlite, seen } from "./support.ts";

/** A migration of one statement. */
const ddl = (statement: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(statement);
  });

/** `n` migrations of one small table each. */
const many = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `${i + 1}_t${i + 1}`,
      ddl(`CREATE TABLE t${i + 1} (x INTEGER)`),
    ]),
  );

describe("Migrations", () => {
  it.effect("applyOnceAndAgainSafely", () =>
    Effect.gen(function* () {
      expect(yield* migrate).toEqual([
        [1, "repo_store"],
        [2, "queue_steps"],
      ]);
      expect(yield* migrate).toEqual([]);
      const tables = (yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )) as ReadonlyArray<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual([
        "events",
        "exits",
        "fork_waits",
        "gh_prs",
        "gh_repo",
        "gh_repo_reads",
        "gh_value_prefixes",
        "gh_values",
        "job_errors",
        "jobs",
        "label_heads",
        "lane_runs",
        "lanes",
        "merged_recently",
        "meta",
        "migrations",
        "outbox",
        "review_findings",
        "review_questions",
        "reviews",
        "sticky_comments",
        "wakeups",
      ]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("stayWithinADurableObjectsColumnLimit", () =>
    Effect.gen(function* () {
      yield* migrate;
      const columns = (yield* exec(
        `SELECT m.name AS name, count(*) AS n FROM sqlite_schema m, pragma_table_info(m.name)
         WHERE m.type = 'table' GROUP BY m.name`,
      )) as ReadonlyArray<{ name: string; n: number }>;
      expect(columns.every((c) => c.n <= 100)).toBe(true);
      expect(REPO_STORE_DDL.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("turnForeignKeysOnWhereTheyWereOff", () =>
    Effect.gen(function* () {
      yield* exec("PRAGMA foreign_keys = OFF");
      yield* migrate;
      const [row] = (yield* exec("PRAGMA foreign_keys")) as ReadonlyArray<{ foreign_keys: number }>;
      expect(row?.foreign_keys).toBe(1);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("leaveTheRepoRowInPlace", () =>
    Effect.gen(function* () {
      yield* migrate;
      yield* migrate;
      const rows = (yield* exec("SELECT id, changes, pruned_below FROM gh_repo")) as ReadonlyArray<
        Record<string, number>
      >;
      expect(rows.map((r) => ({ ...r }))).toEqual([{ id: 1, changes: 0, pruned_below: 0 }]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("areHeldToADurableObjectsLimitsFromTheFirstStatement", () =>
    Effect.gen(function* () {
      const before = seen.statements;
      yield* migrate;
      // The pragma, the table, the DDL and the row: every one passed the limit.
      expect(seen.statements - before).toBeGreaterThan(REPO_STORE_DDL.length);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("applyAHundredAndTwentyPendingWithinTheLimits", () =>
    Effect.gen(function* () {
      const applied = yield* migrateWith(many(120));
      expect(applied.length).toBe(120);
      const [row] = (yield* exec("SELECT count(*) AS n FROM migrations")) as ReadonlyArray<{
        n: number;
      }>;
      expect(row?.n).toBe(120);
      expect(yield* migrateWith(many(121))).toEqual([[121, "t121"]]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("whereEffectsMigratorBindsTooManyParameters", () =>
    Effect.gen(function* () {
      // What `migrateWith` replaces: one insert of every pending row passes 100 parameters.
      const run = Migrator.make({})({ loader: Migrator.fromRecord(many(51)), table: "migrations" });
      const exit = yield* Effect.exit(run);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(Exit.isFailure(exit) ? Cause.squash(exit.cause) : "")).toContain(
        "a Durable Object refuses 102 parameters",
      );
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepAFailedMigrationsPredecessors", () =>
    Effect.gen(function* () {
      const records = {
        ...many(2),
        "3_bad": ddl("CREATE TABLE t1 (x INTEGER)"),
      };
      const failed = yield* Effect.flip(migrateWith(records));
      expect(failed.message).toContain('"3_bad"');
      const ids = (yield* exec("SELECT migration_id FROM migrations ORDER BY 1")) as ReadonlyArray<{
        migration_id: number;
      }>;
      expect(ids.map((r) => r.migration_id)).toEqual([1, 2]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it("haveNoStatementNearTheStatementLimit", () => {
    const widest = Math.max(...REPO_STORE_DDL.map((d) => new TextEncoder().encode(d).length));
    expect(widest).toBeLessThan(DO_MAX_STATEMENT_BYTES / 10);
  });

  it.effect("nameEveryColumnTheSizeCheckCounts", () =>
    Effect.gen(function* () {
      yield* migrate;
      for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
        const rows = (yield* exec(
          "SELECT name FROM pragma_table_info(?) ORDER BY cid",
          table,
        )) as ReadonlyArray<{ name: string }>;
        expect(
          rows.map((r) => r.name),
          table,
        ).toEqual(columns);
      }
      const tables = (yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations'",
      )) as ReadonlyArray<{ name: string }>;
      expect(tables.map((t) => t.name).sort()).toEqual(Object.keys(TABLE_COLUMNS).sort());
    }).pipe(Effect.provide(Sqlite)),
  );
});
