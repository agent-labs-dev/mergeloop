import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { migrate, REPO_STORE_DDL } from "../src/Migrations.ts";
import { exec } from "./support.ts";

const Sqlite = SqliteClient.layer({ filename: ":memory:" });

describe("Migrations", () => {
  it.effect("applyOnceAndAgainSafely", () =>
    Effect.gen(function* () {
      expect(yield* migrate).toEqual([[1, "repo_store"]]);
      expect(yield* migrate).toEqual([]);
      const tables = (yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )) as ReadonlyArray<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual([
        "events",
        "exits",
        "gh_prs",
        "gh_repo",
        "gh_repo_reads",
        "gh_value_prefixes",
        "gh_values",
        "label_heads",
        "lanes",
        "meta",
        "migrations",
        "review_findings",
        "review_questions",
        "reviews",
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
});
