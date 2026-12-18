import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "../src/Batch.ts";
import { primaryServices } from "../src/index.ts";
import { migrate, migrateWith, WORKSPACE_DDL } from "../src/Migrations.ts";
import { Redeliveries } from "../src/Redeliveries.ts";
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
      expect(yield* migrate).toEqual([
        [1, "workspace"],
        [2, "redelivery_rotation"],
        [3, "rereads"],
        [4, "reread_state"],
        [5, "redelivery_runs"],
        [6, "pushed_commits"],
        [7, "stripe"],
        [8, "session_user"],
        [9, "sign_ins"],
        [10, "fair_use_keys"],
        [11, "runs"],
        [12, "events_without_spend"],
        [13, "events_by_pr"],
      ]);
      expect(yield* migrate).toEqual([]);
      const tables = yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name <> 'sqlite_schema' ORDER BY name",
      );
      expect(tables.map((t) => t.name)).toEqual([
        "billing",
        "consents",
        "events",
        "exit_steps",
        "exits",
        "fair_use",
        "installation_states",
        "lane_entries",
        "lane_views",
        "login_codes",
        "migrations",
        "pushed_commits",
        "redeliveries",
        "redelivery_cursor",
        "redelivery_guard",
        "redelivery_runs",
        "repo_moves",
        "repos",
        "reread_app",
        "reread_asks",
        "reread_guard",
        "reread_listing",
        "reread_runs",
        "reread_scan",
        "review_facts",
        "runs",
        "seat_sync_runs",
        "seats",
        "secrets",
        "sessions",
        "sign_ins",
        "sqlite_sequence",
        "stripe_customers",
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
// A trigger's body (`BEGIN UPDATE ...; END`) opens none.
it("noServiceOpensATransaction", () => {
  const dir = new URL("../src/", import.meta.url);
  const offenders = readdirSync(dir).filter(
    (f) =>
      f !== "Batch.ts" &&
      /withTransaction|BEGIN(?! UPDATE)|COMMIT/.test(readFileSync(new URL(f, dir), "utf8")),
  );
  expect(offenders).toEqual([]);
});

describe("migrate, concurrently", () => {
  it.effect("aMigrationAnotherMigratorAppliedFirstCountsAsApplied", () =>
    Effect.gen(function* () {
      // Another Worker read the same state and committed the same migration first: here, its
      // batch runs just before ours, which then finds every table there and rolls back whole.
      const real = yield* Batch;
      let raced = false;
      const racing = Layer.succeed(
        Batch,
        Batch.of({
          run: (statements) =>
            raced
              ? real.run(statements)
              : Effect.andThen(
                  Effect.sync(() => {
                    raced = true;
                  }),
                  Effect.andThen(real.run(statements), real.run(statements)),
                ),
        }),
      );
      expect(yield* Effect.provide(migrateWith({ "1_workspace": WORKSPACE_DDL }), racing)).toEqual(
        [],
      );
      const ids = yield* exec("SELECT migration_id FROM migrations");
      expect(ids.map((r) => r.migration_id)).toEqual([1]);
      // A migration that fails for its own reason still fails.
      const failed = yield* Effect.flip(
        Effect.provide(migrateWith({ "2_bad": ["CREATE TABLE repos (x INTEGER)"] }), racing),
      );
      expect(failed.message).toContain('"2_bad"');
    }).pipe(Effect.provide(Sqlite)),
  );

  it.effect("noServiceLayerRunsAStatementOrMigrates", () =>
    Effect.gen(function* () {
      const before = seen.statements;
      yield* Effect.provide(Effect.void, primaryServices.pipe(Layer.provide(Sqlite)));
      // Building every service ran nothing; Sqlite itself set up only its connection.
      expect(seen.statements - before).toBe(0);
    }),
  );

  it.effect("anotherMigrationUnderTheSameIdIsNoLostRace", () =>
    Effect.gen(function* () {
      // Our `1_mine` fails; a different `1_theirs` holds id 1. Not the same migration: a failure.
      const real = yield* Batch;
      const sql = yield* SqlClient.SqlClient;
      const theirsFirst = Layer.succeed(
        Batch,
        Batch.of({
          run: (statements) =>
            Effect.andThen(
              sql.unsafe(
                "INSERT OR IGNORE INTO migrations (migration_id, name) VALUES (1, 'theirs')",
              ),
              real.run(statements),
            ),
        }),
      );
      const failed = yield* Effect.flip(
        Effect.provide(migrateWith({ "1_mine": ["CREATE TABLE t (x INTEGER)"] }), theirsFirst),
      );
      expect(failed.message).toContain('"1_mine"');
    }).pipe(Effect.provide(Sqlite)),
  );
  // Migration 2 on a database at migration 1 with rows: they stay, and rotate from never tried.
  it.effect("migrationTwoKeepsTheRowsOfOne", () =>
    Effect.gen(function* () {
      expect(yield* migrateWith({ "1_workspace": WORKSPACE_DDL })).toEqual([[1, "workspace"]]);
      yield* exec(
        "INSERT INTO redeliveries (guid, delivery_id, tries, given_up, updated_at) VALUES ('a', 9, 1, 0, 5), ('b', 3, 0, 0, 5), ('c', 1, 3, 1, 5)",
      );
      yield* exec("INSERT INTO redelivery_cursor (id, last) VALUES (1, 9)");
      expect(yield* migrate).toEqual([
        [2, "redelivery_rotation"],
        [3, "rereads"],
        [4, "reread_state"],
        [5, "redelivery_runs"],
        [6, "pushed_commits"],
        [7, "stripe"],
        [8, "session_user"],
        [9, "sign_ins"],
        [10, "fair_use_keys"],
        [11, "runs"],
        [12, "events_without_spend"],
        [13, "events_by_pr"],
      ]);
      const rows = yield* exec(
        "SELECT guid, delivery_id, tries, given_up, updated_at, attempted_at FROM redeliveries ORDER BY guid",
      );
      expect(rows).toEqual([
        { guid: "a", delivery_id: 9, tries: 1, given_up: 0, updated_at: 5, attempted_at: 0 },
        { guid: "b", delivery_id: 3, tries: 0, given_up: 0, updated_at: 5, attempted_at: 0 },
        { guid: "c", delivery_id: 1, tries: 3, given_up: 1, updated_at: 5, attempted_at: 0 },
      ]);
      const r = yield* Redeliveries;
      expect(yield* r.last).toEqual(Option.some(9));
      expect((yield* r.take([], 10, 10)).redeliver.map((d) => d.guid)).toEqual(["b", "a"]);
    }).pipe(Effect.provide(Redeliveries.layer.pipe(Layer.provideMerge(Sqlite)))),
  );
});
