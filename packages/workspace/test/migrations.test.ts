import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { migrate, migrateWith, WORKSPACE_DDL } from "../src/Migrations.ts";
import { D1_MAX_STATEMENT_BYTES, exec, Sqlite, seen } from "./support.ts";

const many = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `${i + 1}_t${i + 1}`,
      [`CREATE TABLE t${i + 1} (x INTEGER)`],
    ]),
  );

describe("Migrations", () => {
  it.effect("applyOnceAndAgainSafely", () =>
    Effect.gen(function* () {
      expect(yield* migrate).toEqual([[1, "workspace"]]);
      expect(yield* migrate).toEqual([]);
      const tables = yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
      expect(tables.map((t) => t.name)).toEqual([
        "billing",
        "consents",
        "events",
        "exit_steps",
        "exits",
        "fair_use",
        "lane_views",
        "login_codes",
        "migrations",
        "redeliveries",
        "redelivery_cursor",
        "repos",
        "review_facts",
        "seats",
        "secrets",
        "sessions",
        "workspace_settings",
        "workspaces",
      ]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("stayWithinD1sColumnAndStatementLimits", () =>
    Effect.gen(function* () {
      const before = seen.statements;
      yield* migrate;
      expect(seen.statements - before).toBeGreaterThan(WORKSPACE_DDL.length);
      const columns = yield* exec(
        `SELECT m.name AS name, count(*) AS n FROM sqlite_schema m, pragma_table_info(m.name)
         WHERE m.type = 'table' GROUP BY m.name`,
      );
      expect(columns.every((c) => (c.n as number) <= 100)).toBe(true);
      const widest = Math.max(...WORKSPACE_DDL.map((d) => new TextEncoder().encode(d).length));
      expect(widest).toBeLessThan(D1_MAX_STATEMENT_BYTES / 10);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("applyAHundredAndTwentyPendingWithinTheLimits", () =>
    Effect.gen(function* () {
      expect((yield* migrateWith(many(120))).length).toBe(120);
      expect(yield* migrateWith(many(121))).toEqual([[121, "t121"]]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("keepAFailedMigrationsPredecessorsAndNoneOfItself", () =>
    Effect.gen(function* () {
      const records = {
        ...many(2),
        "3_bad": ["CREATE TABLE t3 (x INTEGER)", "CREATE TABLE t1 (x INTEGER)"],
      };
      const failed = yield* Effect.flip(migrateWith(records));
      expect(failed.message).toContain('"3_bad"');
      const ids = yield* exec("SELECT migration_id FROM migrations ORDER BY 1");
      expect(ids.map((r) => r.migration_id)).toEqual([1, 2]);
      // Its first statement went with the batch.
      expect(yield* exec("SELECT name FROM sqlite_schema WHERE name = 't3'")).toEqual([]);
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("tablesAreStrict", () =>
    Effect.gen(function* () {
      yield* migrate;
      const refused = yield* exec(
        "INSERT INTO fair_use (installation_id, kind, at) VALUES ('one', 'pr', 0)",
      ).pipe(Effect.flip);
      expect(refused._tag).toBe("SqlError");
    }).pipe(Effect.provide(Sqlite)),
  );
});

// D1 has no transaction a Worker holds: only `Batch` may open one, on the SQLite that has them.
it("noServiceOpensATransaction", () => {
  const dir = new URL("../src/", import.meta.url);
  const offenders = readdirSync(dir).filter(
    (f) =>
      f !== "Batch.ts" &&
      /withTransaction|BEGIN|COMMIT/.test(readFileSync(new URL(f, dir), "utf8")),
  );
  expect(offenders).toEqual([]);
});
