// The slots' rows in SQLite: `JobSlots.Storage` over an `effect/sql` client, here node's
// in-memory SQLite in place of the object's own. The object's logic runs over it as over memory.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as JobSlots from "../src/JobSlots.ts";
import * as SlotRows from "../src/SlotRows.ts";
import * as Slots from "../src/slots.ts";

const Db = SqliteClient.layer({ filename: ":memory:" });
const migrated = Effect.andThen(SlotRows.migrate, SlotRows.storage);

const lease = (key: string, attempt = 1, failures = 0): Slots.Lease => ({
  ...Slots.leaseOf({ key, installationId: 7, attempt, acceptedAt: 1_000 }),
  failures,
});

describe("SlotRows", () => {
  it.effect("keeps leases and attempts seen, and forgets them", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      yield* rows.put(lease("a"));
      yield* rows.put(lease("b"));
      yield* rows.put(lease("a", 2, 1));
      yield* rows.see("a", { attempt: 2, released: false, at: 5 });
      yield* rows.see("b", { attempt: 1, released: true, at: 6 });
      expect(yield* rows.all).toEqual(
        new Map([
          ["a", lease("a", 2, 1)],
          ["b", lease("b")],
        ]),
      );
      expect(yield* rows.seen).toEqual(
        new Map([
          ["a", { attempt: 2, released: false, at: 5 }],
          ["b", { attempt: 1, released: true, at: 6 }],
        ]),
      );
      yield* rows.remove("a");
      yield* rows.forget("b");
      expect([...(yield* rows.all).keys()]).toEqual(["b"]);
      expect([...(yield* rows.seen).keys()]).toEqual(["a"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("keeps each key's fence, one of no known end among them, raises it, and lifts it", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      yield* rows.fence("a", { attempt: 1, until: 70 });
      yield* rows.fence("b", { attempt: 3, until: null });
      yield* rows.fence("a", { attempt: 2, until: 90 });
      expect(yield* rows.fences).toEqual(
        new Map([
          ["a", { attempt: 2, until: 90 }],
          ["b", { attempt: 3, until: null }],
        ]),
      );
      yield* rows.lift("a");
      expect([...(yield* rows.fences).keys()]).toEqual(["b"]);
    }).pipe(Effect.provide(Layer.fresh(Db))),
  );

  it.effect("replaces every column of a lease put again", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      yield* rows.put(lease("a"));
      yield* rows.put({ ...lease("a", 3, 2), installationId: 9 });
      expect((yield* rows.all).get("a")).toEqual({ ...lease("a", 3, 2), installationId: 9 });
    }).pipe(Effect.provide(Db)),
  );

  it.effect("keeps when the last round began, and nothing before the first", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      expect(yield* rows.lastRound).toBeNull();
      yield* rows.roundBegan(5);
      yield* rows.roundBegan(9);
      expect(yield* rows.lastRound).toBe(9);
      const failed = yield* Effect.exit(
        rows.transaction(Effect.andThen(rows.roundBegan(20), Effect.fail("no"))),
      );
      expect(failed._tag).toBe("Failure");
      expect(yield* rows.lastRound).toBe(9);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("migrates once: a second migration of the same database changes nothing", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      yield* rows.put(lease("a"));
      const again = yield* migrated;
      expect([...(yield* again.all).keys()]).toEqual(["a"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("a transaction that fails writes nothing, in either table", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      const exit = yield* Effect.exit(
        rows.transaction(
          Effect.gen(function* () {
            yield* rows.put(lease("a"));
            yield* rows.see("a", { attempt: 1, released: false, at: 1 });
            return yield* Effect.fail("no");
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect((yield* rows.all).size).toBe(0);
      expect((yield* rows.seen).size).toBe(0);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("a write outside a transaction waits for one in progress", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      const inside = yield* Deferred.make<void>();
      const go = yield* Deferred.make<void>();
      const tx = yield* Effect.forkChild(
        rows.transaction(
          Effect.gen(function* () {
            yield* rows.put(lease("a"));
            yield* Deferred.succeed(inside, undefined);
            yield* Deferred.await(go);
            return yield* Effect.fail("roll back");
          }),
        ),
      );
      yield* Deferred.await(inside);
      const outside = yield* Effect.forkChild(rows.put(lease("b")));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      yield* Deferred.succeed(go, undefined);
      yield* Fiber.await(tx);
      yield* Fiber.join(outside);
      expect([...(yield* rows.all).keys()]).toEqual(["b"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("the slots' logic over it survives a rebuild, as over memory", () =>
    Effect.gen(function* () {
      const rows = yield* migrated;
      const runner: JobSlots.Runner = {
        confirm: () => Effect.succeed("stopped"),
        reconcile: () => Effect.succeed("stopped"),
        destroy: () => Effect.void,
      };
      const req = { key: "k", installationId: 7, attempt: 1, acceptedAt: 0 };
      const slots = yield* JobSlots.make(rows, runner);
      expect((yield* slots.acquire(req))._tag).toBe("Acquired");
      const rebuilt = yield* JobSlots.make(yield* migrated, runner);
      expect((yield* rebuilt.acquire(req))._tag).toBe("Held");
      expect((yield* rebuilt.acquire({ ...req, attempt: 2 }))._tag).toBe("Acquired");
      expect((yield* rebuilt.acquire(req))._tag).toBe("Superseded");
      expect(yield* rebuilt.release("k", 2)).toBe(true);
      expect((yield* rows.all).size).toBe(0);
      expect((yield* rows.seen).get("k")).toMatchObject({ attempt: 2, released: true });
    }).pipe(Effect.provide(Db)),
  );

  it.effect("its tables are the slots' own", () =>
    Effect.gen(function* () {
      yield* migrated;
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`;
      expect(tables.map((t) => t.name)).toEqual([
        "slot_fences",
        "slot_leases",
        "slot_meta",
        "slot_migrations",
        "slot_seen",
      ]);
    }).pipe(Effect.provide(Layer.fresh(Db))),
  );
});
