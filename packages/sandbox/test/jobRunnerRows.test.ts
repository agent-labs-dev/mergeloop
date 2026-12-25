// The runner's rows over SQLite (`JobRunnerRows.ts`), here node's in-memory SQLite in place of the
// object's own: nothing made until the first write; with no tables, every read is no rows and every
// update or delete changes nothing; a failed transaction reads again what is there; and an object
// that wakes with some of its tables has the rest made, and is read as it was.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import * as Rows from "../src/JobRunnerRows.ts";
import type * as R from "../src/runner.ts";
import { harness, requestOf } from "../src/testing.ts";

const Db = SqliteClient.layer({ filename: ":memory:" });
const key = { attempt: 1, run: 1, name: "result.json" as const, seq: 0 };

/** The runner's tables SQLite holds now, by name. */
const tables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    name: string;
  }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runner_%' ORDER BY name`;
  return rows.map((r) => r.name);
});

/** A live job's record, as a real runner left it: its record, last attempt, custody and owed. */
const live = Effect.gen(function* () {
  const h = harness();
  const runner = yield* JR.make(h.storage, h.alarm, h.ports);
  yield* runner.start(requestOf("review"));
  yield* runner.settled;
  // Its JobBox started: its run's custody holds the read token, its window open.
  const custody = yield* h.storage.custody;
  if (custody === undefined || h.minted.length === 0) throw new Error("no custody");
  return { ...h.s, custody, token: h.minted[0] as string };
});

describe("the runner's rows with no tables", () => {
  it.effect("make none for reads, updates and deletes, which find nothing and fail nothing", () =>
    Effect.gen(function* () {
      const { storage, parts, readStream } = yield* Rows.make;
      expect([yield* storage.job, yield* storage.owed, yield* storage.spec]).toEqual([
        undefined,
        [],
        undefined,
      ]);
      expect(yield* storage.lastAttempt).toBe(0);
      yield* storage.retry(1, 5);
      yield* storage.strike(1);
      yield* storage.putJob(undefined);
      yield* storage.forgetSpec;
      yield* storage.purge(1);
      yield* parts.delete(key);
      expect(yield* readStream(key)).toBeUndefined();
      expect(yield* storage.transaction(parts.read(key))).toBeUndefined();
      // The lockless read is refused outside a transaction, tables or none.
      expect(Exit.isFailure(yield* Effect.exit(parts.read(key)))).toBe(true);
      expect(yield* tables).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("owe a command at its time, as tried as many times as it is owed as tried", () =>
    Effect.gen(function* () {
      const { storage } = yield* Rows.make;
      yield* storage.transaction(
        Effect.gen(function* () {
          yield* storage.owe([{ _tag: "Purge", attempt: 1 }], 5_000, 3);
          yield* storage.owe([{ _tag: "Purge", attempt: 2 }], 7_000);
        }),
      );
      expect((yield* storage.owed).map((o) => [o.at, o.tries])).toEqual([
        [5_000, 3],
        [7_000, 0],
      ]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect(
    "make them on the first insert, and run an update and a delete after it in its transaction",
    () =>
      Effect.gen(function* () {
        const { storage } = yield* Rows.make;
        yield* storage.transaction(
          Effect.gen(function* () {
            yield* storage.putSpec("the spec");
            yield* storage.owe([{ _tag: "Purge", attempt: 1 }], 0);
            const [owed] = yield* storage.owed;
            yield* storage.retry(owed?.id ?? 0, 9);
            expect((yield* storage.owed)[0]?.tries).toBe(1);
            yield* storage.strike(owed?.id ?? 0);
            yield* storage.forgetSpec;
          }),
        );
        expect([yield* storage.owed, yield* storage.spec]).toEqual([[], undefined]);
        expect(yield* tables).toEqual(["runner_chunk", "runner_one", "runner_owed"]);
        // Read after, through the same rows: what is written is there.
        yield* storage.putSpec("again");
        expect(yield* storage.spec).toBe("again");
      }).pipe(Effect.provide(Db)),
  );
});

describe("a transaction that fails", () => {
  it.effect("leaves what was written before it read as it was", () =>
    Effect.gen(function* () {
      const { storage } = yield* Rows.make;
      yield* storage.putSpec("kept");
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            storage.transaction(Effect.andThen(storage.putSpec("lost"), Effect.die("crash"))),
          ),
        ),
      ).toBe(true);
      expect(yield* storage.spec).toBe("kept");
      yield* storage.owe([{ _tag: "Purge", attempt: 1 }], 0);
      expect(yield* storage.owed).toHaveLength(1);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("as the first insert, leaves no table, and the next insert makes them", () =>
    Effect.gen(function* () {
      const { storage } = yield* Rows.make;
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            storage.transaction(Effect.andThen(storage.putSpec("lost"), Effect.die("crash"))),
          ),
        ),
      ).toBe(true);
      expect(yield* tables).toEqual([]);
      expect(yield* storage.spec).toBeUndefined();
      yield* storage.putSpec("written");
      expect(yield* storage.spec).toBe("written");
    }).pipe(Effect.provide(Db)),
  );
});

describe("an object that wakes", () => {
  it.effect("with every table, reads what it holds", () =>
    Effect.gen(function* () {
      const first = yield* Rows.make;
      yield* first.storage.putSpec("held");
      const again = yield* Rows.make;
      expect(yield* again.storage.spec).toBe("held");
    }).pipe(Effect.provide(Db)),
  );

  it.effect("with some of its tables, makes the rest, reads all it held, and keeps its alarm", () =>
    Effect.gen(function* () {
      const s = yield* live;
      const job = s.job as R.Job;
      const first = yield* Rows.make;
      yield* first.storage.putJob(job);
      yield* first.storage.setLastAttempt(s.last);
      yield* first.storage.putCustody(s.custody);
      // Held, in its open window: nothing owed while the run is live.
      expect(C.owed(C.ended(s.custody, C.liveOf(job, 0), 0), 0)).toEqual([]);
      yield* first.storage.owe(
        s.owed.map((o) => o.command),
        0,
      );
      const sql = yield* SqlClient.SqlClient;
      // An older version's object: one table of today's list is not there.
      yield* sql.unsafe("DROP TABLE runner_chunk");
      const woken = yield* Rows.make;
      expect(yield* tables).toEqual(["runner_chunk", "runner_one", "runner_owed"]);
      expect(yield* woken.storage.job).toEqual(job);
      expect(yield* woken.storage.lastAttempt).toBe(s.last);
      // Its custody as it was, the token held; and owed a revoke once its window closes.
      const custody = yield* woken.storage.custody;
      expect(custody).toEqual(s.custody);
      expect(C.owed(C.ended(custody as C.Ledger, C.liveOf(undefined, 0), 0), 0)).toEqual([s.token]);
      expect((yield* woken.storage.owed).map((o) => o.command)).toEqual(
        s.owed.map((o) => o.command),
      );
      expect(yield* woken.storage.transaction(woken.parts.read(key))).toBeUndefined();
      // Its alarm, as the object's runner wakes on it with the job read: kept, not deleted.
      let at: number | null = 123;
      const alarm = {
        get: Effect.sync(() => at),
        set: (t: number) =>
          Effect.sync(() => {
            at = t;
          }),
        delete: Effect.sync(() => {
          at = null;
        }),
      };
      const runner = yield* JR.make(woken.storage, alarm, harness().ports);
      yield* runner.alarm;
      yield* runner.settled;
      expect(at).not.toBeNull();
      expect(yield* woken.storage.job).toMatchObject({ attempt: job.attempt });
    }).pipe(Effect.provide(Db)),
  );
});

describe("the box's row", () => {
  it.effect("is none before it is written, and once written outlives the record and a purge", () =>
    Effect.gen(function* () {
      const first = yield* Rows.make;
      expect(yield* first.containers.get).toBeUndefined();
      const row = {
        runs: { jobbox: { attempt: 1, run: 2, try: 1 }, publisher: { attempt: 1, run: 1, try: 3 } },
        destroyed: { attempt: 1, run: 1 },
      };
      expect(yield* first.containers.update((was) => [row, was])).toEqual({});
      const job = { attempt: 1, phase: { _tag: "Delivered" } } as unknown as R.Job;
      yield* first.storage.transaction(first.storage.putJob(job));
      yield* first.storage.transaction(first.storage.purge(1));
      expect(yield* first.storage.job).toBeUndefined();
      expect(yield* first.containers.get).toEqual(row);
      const again = yield* Rows.make;
      expect(yield* again.containers.get).toEqual(row);
    }).pipe(Effect.provide(Db)),
  );

  it.effect(
    "updated while a transaction is open waits for it, reads what it left, and is kept when it is rolled back",
    () =>
      Effect.gen(function* () {
        const { storage, containers } = yield* Rows.make;
        const open = yield* Deferred.make<void>();
        const writing = yield* Deferred.make<void>();
        const failing = yield* Effect.forkChild(
          Effect.exit(
            storage.transaction(
              Effect.gen(function* () {
                yield* storage.putSpec("lost");
                yield* Deferred.succeed(writing, undefined);
                yield* Deferred.await(open);
                return yield* Effect.die("crash");
              }),
            ),
          ),
        );
        yield* Deferred.await(writing);
        const destroyed = { attempt: 1, run: 1 };
        const update = yield* Effect.forkChild(
          Effect.exit(containers.update((was) => [{ ...was, destroyed }, was])),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(open, undefined);
        expect(Exit.isFailure(yield* Fiber.join(failing))).toBe(true);
        expect(yield* Fiber.join(update)).toEqual(Exit.succeed({}));
        expect(yield* storage.spec).toBeUndefined();
        expect(yield* containers.get).toEqual({ destroyed });
      }).pipe(Effect.provide(Db)),
  );
});

describe("the slots port's key", () => {
  it.effect(
    "is no key before one is written, and once written outlives the record, a purge and the rows that wrote it",
    () =>
      Effect.gen(function* () {
        const first = yield* Rows.make;
        expect(yield* first.slotsKey.get).toBeUndefined();
        expect(yield* tables).toEqual([]);
        yield* first.slotsKey.put("the runner's key");
        expect(yield* first.slotsKey.get).toBe("the runner's key");
        const job = { attempt: 1, phase: { _tag: "Delivered" } } as unknown as R.Job;
        yield* first.storage.transaction(first.storage.putJob(job));
        yield* first.storage.transaction(first.storage.purge(1));
        yield* first.storage.transaction(first.storage.putJob(undefined));
        expect(yield* first.storage.job).toBeUndefined();
        expect(yield* first.slotsKey.get).toBe("the runner's key");
        // The object woken again over the same storage reads it.
        const again = yield* Rows.make;
        expect(yield* again.slotsKey.get).toBe("the runner's key");
      }).pipe(Effect.provide(Db)),
  );

  it.effect(
    "written while the first transaction is open waits for it, and is kept when it is rolled back",
    () =>
      Effect.gen(function* () {
        const { storage, slotsKey } = yield* Rows.make;
        const open = yield* Deferred.make<void>();
        const writing = yield* Deferred.make<void>();
        // The first insert, which makes the tables, then fails: its tables go with it.
        const failing = yield* Effect.forkChild(
          Effect.exit(
            storage.transaction(
              Effect.gen(function* () {
                yield* storage.putSpec("lost");
                yield* Deferred.succeed(writing, undefined);
                yield* Deferred.await(open);
                return yield* Effect.die("crash");
              }),
            ),
          ),
        );
        yield* Deferred.await(writing);
        const put = yield* Effect.forkChild(Effect.exit(slotsKey.put("the runner's key")));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(open, undefined);
        expect(Exit.isFailure(yield* Fiber.join(failing))).toBe(true);
        expect(Exit.isSuccess(yield* Fiber.join(put))).toBe(true);
        expect(yield* storage.spec).toBeUndefined();
        expect(yield* slotsKey.get).toBe("the runner's key");
      }).pipe(Effect.provide(Db)),
  );
});

describe("custody's stretch tokens in the rows", () => {
  it.effect(
    "a ledger written before stretches held any reads as none, and one held is read back as written",
    () =>
      Effect.gen(function* () {
        const first = yield* Rows.make;
        // As an object written before this change kept it: no `held`.
        const before = { runs: [], pending: [], loose: [], owing: false } as C.Ledger;
        yield* first.storage.transaction(first.storage.putCustody(before));
        const read = (yield* first.storage.custody) as C.Ledger;
        expect(C.heldOf(read, 1, "move")).toBeUndefined();
        expect(C.owes(read, C.liveOf(undefined, 0), 0)).toBe(false);
        const token = { token: "fake-move-1", expiresAt: 3_600_000 };
        yield* first.storage.transaction(
          first.storage.putCustody(C.hold(read, 1, "move", token, 0)),
        );
        // The object woken again over the same storage holds it; with the record gone, owes it.
        const again = yield* Rows.make;
        const held = (yield* again.storage.custody) as C.Ledger;
        expect(C.heldOf(held, 1, "move")).toEqual(token);
        expect(C.owed(C.ended(held, C.liveOf(undefined, 0), 0), 0)).toEqual(["fake-move-1"]);
      }).pipe(Effect.provide(Db)),
  );
});
