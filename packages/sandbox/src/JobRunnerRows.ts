// The job runner's rows, in its Durable Object's SQLite: the machine's record, the commands it
// owes, the count of attempts begun, the mailbox's box and the spec it serves, custody, the model
// proxy's token, and the job's parts.
// One lock runs every transaction alone, and every part's write between them, so nothing written
// outside a transaction can land inside one and roll back with it.
import type * as cf from "@cloudflare/workers-types";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ContainerPorts from "./containerPorts.ts";
import type * as C from "./custody.ts";
import type * as G from "./grants.ts";
import type * as JR from "./JobRunner.ts";
import * as Mailbox from "./mailbox.ts";
import type * as Meter from "./meter.ts";
import type * as P from "./proxyToken.ts";
import type * as O from "./RunnerObject.ts";
import type * as R from "./runner.ts";

/** A SQLite row holds at most 2 MB: a part is stored in chunks of this many bytes. */
export const CHUNK = 1024 * 1024;

/** A request body as the object receives it. */
export interface StreamBody extends Mailbox.Body {
  readonly stream: ReadableStream<Uint8Array>;
}

export const streamBody = (stream: ReadableStream<Uint8Array>): StreamBody => ({
  stream,
  cancel: Effect.promise(() => stream.cancel().catch(() => undefined)),
});

/** Each table, by its name, and how it is made: the one list the check of what is made reads too. */
export const TABLES: ReadonlyArray<readonly [string, string]> = [
  ["runner_one", "(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT"],
  // AUTOINCREMENT: an id is never used again, even once the row is gone.
  // `at`: when it is next tried; `tries`: how many times it was picked to run.
  [
    "runner_owed",
    "(id INTEGER PRIMARY KEY AUTOINCREMENT, command TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL) STRICT",
  ],
  [
    "runner_chunk",
    "(part TEXT NOT NULL, seq INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (part, seq)) STRICT",
  ],
];

/**
 * The chunks `seqs` as one stream, each read by `chunk` only when the reader asks for it. A chunk
 * gone meanwhile errors the stream: the reader is never handed a part short of what it holds.
 */
export const chunkStream = (
  seqs: ReadonlyArray<number>,
  chunk: (seq: number) => Promise<Uint8Array | ArrayBuffer | undefined>,
): ReadableStream<Uint8Array> => {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull: async (out) => {
      const seq = seqs[next++];
      if (seq === undefined) return out.close();
      const b = await chunk(seq);
      if (b === undefined) return out.error(new Error("a chunk of the part is gone"));
      out.enqueue(b instanceof Uint8Array ? b : new Uint8Array(b));
    },
  });
};

/**
 * Whether the fiber runs inside one of the rows' transactions: set by `transaction` alone, for the
 * part read that takes no lock of its own to refuse to run anywhere else.
 */
const InTransaction = Context.Reference<boolean>("@mergeloop/sandbox/InTransaction", {
  defaultValue: () => false,
});

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);
  const run = <A>(e: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
    Effect.provideService(e, SqlClient.SqlClient, sql).pipe(Effect.orDie);
  // Nothing is made until the first row is written: an object only asked, and never written, keeps
  // no table. What is there is read as it wakes, and again after a transaction that failed, which
  // may have taken the tables it made with it: none, nothing is made; every one, all is made; some
  // (an older object that a newer list has more tables for), the missing ones are made at once.
  const makeAll = Effect.forEach(
    TABLES,
    ([name, columns]) => run(sql.unsafe(`CREATE TABLE IF NOT EXISTS ${name} ${columns}`)),
    { discard: true },
  );
  const there = Effect.gen(function* () {
    const rows = yield* run(
      sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type = 'table'`,
    );
    const names = new Set(rows.map((r) => r.name));
    const found = TABLES.filter(([name]) => names.has(name)).length;
    if (found === 0) return false;
    if (found < TABLES.length) yield* makeAll;
    return true;
  });
  let made = yield* there;
  /** A query: what it finds, or what it would find in no table, with none made yet. */
  const query = <A>(e: Effect.Effect<ReadonlyArray<A>, unknown, SqlClient.SqlClient>) =>
    Effect.suspend(() => (made ? run(e) : Effect.succeed<ReadonlyArray<A>>([])));
  /** An insert: the tables made first, by the first. */
  const insert = <A>(e: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
    Effect.suspend(() =>
      made
        ? run(e)
        : Effect.andThen(
            makeAll,
            Effect.andThen(
              Effect.sync(() => {
                made = true;
              }),
              run(e),
            ),
          ),
    );
  /** An update or a delete: nothing to change in no table. */
  const change = <A>(e: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
    Effect.suspend(() => (made ? Effect.asVoid(run(e)) : Effect.void));

  /** One value of the single-row kind: the record, the last attempt, the box, the spec, custody. */
  const one = <A>(key: string) => ({
    get: Effect.map(
      query(sql<{ value: string }>`SELECT value FROM runner_one WHERE key = ${key}`),
      (rows) => (rows[0] === undefined ? undefined : (JSON.parse(rows[0].value) as A)),
    ),
    put: (value: A | undefined) =>
      value === undefined
        ? change(sql`DELETE FROM runner_one WHERE key = ${key}`)
        : insert(
            sql`INSERT INTO runner_one (key, value) VALUES (${key}, ${JSON.stringify(value)})
              ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          ).pipe(Effect.asVoid),
  });
  const job = one<R.Job>("job");
  const last = one<number>("lastAttempt");
  const box = one<Mailbox.Box>("box");
  /**
   * One text of the single-row kind, stored as it is: the spec, already JSON, is not encoded a
   * second time, which would grow it by an escape for every quote and backslash.
   */
  const text = (key: string) => ({
    get: Effect.map(
      query(sql<{ value: string }>`SELECT value FROM runner_one WHERE key = ${key}`),
      (rows) => (rows[0] === undefined ? undefined : rows[0].value),
    ),
    put: (value: string | undefined) =>
      value === undefined
        ? change(sql`DELETE FROM runner_one WHERE key = ${key}`)
        : insert(
            sql`INSERT INTO runner_one (key, value) VALUES (${key}, ${value})
              ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
          ).pipe(Effect.asVoid),
  });
  const spec = text("spec");
  // Kept through a purge: the tokens it owes outlive the record that minted them.
  const custody = one<C.Ledger>("custody");
  const proxy = one<P.Held>("proxy");
  const budget = one<G.Spent>("budget");
  const meter = one<Meter.Row>("meter");
  // The object's key, as its slots port names its lease: kept through a purge, as a release owed
  // after one still names it.
  const slotsKey = one<string>("slotsKey");
  // The box's row (`containerPorts.ts`): kept through a purge, as a run destroyed stays destroyed.
  const containers = one<ContainerPorts.Row>("containers");

  const storage: JR.Storage = {
    job: job.get,
    putJob: job.put,
    owed: Effect.map(
      query(
        sql<{
          id: number;
          command: string;
          at: number;
          tries: number;
        }>`SELECT id, command, at, tries FROM runner_owed ORDER BY id`,
      ),
      (rows): ReadonlyArray<O.Owed> =>
        rows.map((r) => ({
          id: Number(r.id),
          command: JSON.parse(r.command) as O.Action,
          at: Number(r.at),
          tries: Number(r.tries),
        })),
    ),
    owe: (commands, at, tries = 0) =>
      Effect.forEach(
        commands,
        (c) =>
          insert(
            sql`INSERT INTO runner_owed (command, at, tries) VALUES (${JSON.stringify(c)}, ${at}, ${tries})`,
          ),
        { discard: true },
      ),
    retry: (id, at) =>
      change(sql`UPDATE runner_owed SET at = ${at}, tries = tries + 1 WHERE id = ${id}`),
    strike: (id) => change(sql`DELETE FROM runner_owed WHERE id = ${id}`),
    lastAttempt: Effect.map(last.get, (n) => n ?? 0),
    setLastAttempt: last.put,
    // The record of that attempt or an earlier one, with the box and parts of those attempts and
    // the answers done gave their runs, their token for the model proxy and its record of their
    // calls, and the spec once no record is left to serve it; never what is owed, nor the last
    // attempt.
    purge: (attempt) =>
      Effect.gen(function* () {
        const record = yield* job.get;
        if (record !== undefined && record.attempt <= attempt) yield* job.put(undefined);
        const kept = yield* box.get;
        if (kept !== undefined && kept.attempt <= attempt) yield* box.put(undefined);
        else if (kept?.earlier?.some((e) => e.attempt <= attempt))
          yield* box.put({ ...kept, earlier: kept.earlier.filter((e) => e.attempt > attempt) });
        if ((yield* job.get) === undefined) yield* spec.put(undefined);
        const held = yield* proxy.get;
        if (held !== undefined && held.attempt <= attempt) yield* proxy.put(undefined);
        const spent = yield* budget.get;
        if (spent !== undefined && spent.attempt <= attempt) yield* budget.put(undefined);
        const metered = yield* meter.get;
        if (metered !== undefined && metered.attempt <= attempt) yield* meter.put(undefined);
        yield* change(
          sql`DELETE FROM runner_chunk WHERE CAST(substr(part, 1, instr(part, '/') - 1) AS INTEGER) <= ${attempt}`,
        );
      }),
    spec: spec.get,
    custody: custody.get,
    putCustody: custody.put,
    proxy: proxy.get,
    putProxy: proxy.put,
    budget: budget.get,
    putBudget: budget.put,
    meter: meter.get,
    putMeter: meter.put,
    putSpec: spec.put,
    forgetSpec: spec.put(undefined),
    box: box.get,
    putBox: box.put,
    transaction: (e) =>
      lock.withPermit(
        run(sql.withTransaction(Effect.provideService(e, InTransaction, true))).pipe(
          // Rolled back: the tables it made, if it made them, are gone with it.
          Effect.onError(() =>
            Effect.flatMap(there, (t) =>
              Effect.sync(() => {
                made = t;
              }),
            ),
          ),
        ),
      ),
  };

  const keyOf = (k: Mailbox.PartKey) => Mailbox.partKey(k);
  const deletePart = (part: string) =>
    lock.withPermit(change(sql`DELETE FROM runner_chunk WHERE part = ${part}`));
  const fail = (reason: string) => new Mailbox.PartFailed({ reason });

  /**
   * Streams exactly `length` bytes into chunks, hashing them as they pass. The store owns the body
   * while it reads it: on any end but success (a body longer or shorter than its length, one that
   * breaks off, a write that fails, a cut) it cancels its reader and deletes every chunk written.
   */
  const put = (key: Mailbox.PartKey, body: StreamBody, length: number) =>
    Effect.suspend(() => {
      const part = keyOf(key);
      const reader = body.stream.getReader();
      return written(part, reader, length).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Effect.andThen(
                Effect.promise(() => reader.cancel().catch(() => undefined)),
                deletePart(part),
              ),
        ),
      );
    });

  const written = (part: string, reader: ReadableStreamDefaultReader<Uint8Array>, length: number) =>
    Effect.gen(function* () {
      const Digest = (crypto as unknown as { DigestStream: typeof cf.DigestStream }).DigestStream;
      const digest = new Digest("SHA-256");
      const hashing = digest.getWriter();
      let seq = 0;
      let got = 0;
      let pending: Array<Uint8Array> = [];
      let held = 0;
      const flush = Effect.suspend(() => {
        if (held === 0) return Effect.void;
        const bytes = new Uint8Array(held);
        let at = 0;
        for (const p of pending) {
          bytes.set(p, at);
          at += p.length;
        }
        pending = [];
        held = 0;
        const n = seq++;
        return lock.withPermit(
          insert(sql`INSERT INTO runner_chunk (part, seq, bytes) VALUES (${part}, ${n}, ${bytes})`),
        );
      });
      for (;;) {
        const { done, value } = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: () => fail("the body broke off"),
        });
        if (done) break;
        got += value.length;
        if (got > length) return yield* Effect.fail(fail("longer than its length"));
        yield* Effect.promise(() => hashing.write(value));
        for (let at = 0; at < value.length; ) {
          const take = Math.min(CHUNK - held, value.length - at);
          pending.push(value.subarray(at, at + take));
          held += take;
          at += take;
          if (held === CHUNK) yield* flush;
        }
      }
      if (got < length) return yield* Effect.fail(fail("shorter than its length"));
      yield* flush;
      yield* Effect.promise(() => hashing.close());
      const hash = new Uint8Array(yield* Effect.promise(() => digest.digest));
      return { sha256: [...hash].map((b) => b.toString(16).padStart(2, "0")).join("") };
    });

  /** A part's bytes, whole, or nothing when none are stored. */
  const read = (key: Mailbox.PartKey) =>
    Effect.flatMap(Effect.service(InTransaction), (inside) =>
      inside ? bytesOf(key) : Effect.die(new Error("a part read outside a transaction")),
    );
  const bytesOf = (key: Mailbox.PartKey) =>
    Effect.map(
      query(
        sql<{
          bytes: Uint8Array | ArrayBuffer;
        }>`SELECT bytes FROM runner_chunk WHERE part = ${keyOf(key)} ORDER BY seq`,
      ),
      // Each chunk copied once, straight from its row into the whole.
      (rows) => {
        if (rows.length === 0) return undefined;
        const out = new Uint8Array(rows.reduce((n, r) => n + r.bytes.byteLength, 0));
        let at = 0;
        for (const r of rows) {
          out.set(r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes), at);
          at += r.bytes.byteLength;
        }
        return out;
      },
    );

  const parts: Mailbox.Parts<StreamBody> = {
    put,
    delete: (key) => deletePart(keyOf(key)),
    read,
  };

  /**
   * A part's bytes as a stream, one chunk read from its rows at a time as the reader asks for it,
   * with their whole length: so one part is never held whole in memory while it is served. None
   * when no chunk is stored.
   */
  const readStream = (key: Mailbox.PartKey) =>
    Effect.map(
      // Each query takes the lock alone, as every other does, never across the reader's waits.
      lock.withPermit(
        query(
          sql<{
            seq: number;
            n: number;
          }>`SELECT seq, length(bytes) AS n FROM runner_chunk WHERE part = ${keyOf(key)} ORDER BY seq`,
        ),
      ),
      (rows) => {
        if (rows.length === 0) return undefined;
        const stream = chunkStream(
          rows.map((r) => Number(r.seq)),
          async (seq) =>
            (
              await Effect.runPromise(
                lock.withPermit(
                  query(
                    sql<{
                      bytes: Uint8Array | ArrayBuffer;
                    }>`SELECT bytes FROM runner_chunk WHERE part = ${keyOf(key)} AND seq = ${seq}`,
                  ),
                ),
              )
            )[0]?.bytes,
        );
        return { length: rows.reduce((n, r) => n + Number(r.n), 0), stream };
      },
    );

  return {
    storage,
    parts,
    readStream,
    // Under the lock, as every access outside a transaction: never inside one, nor in the gap
    // after one rolled back.
    slotsKey: {
      get: lock.withPermit(slotsKey.get),
      put: (key: string) => lock.withPermit(slotsKey.put(key)),
    },
    containers: {
      get: lock.withPermit(containers.get),
      /** `f` over the box's row, read, decided and written in one step under the lock. */
      update: <A>(f: (row: ContainerPorts.Row) => readonly [ContainerPorts.Row, A]) =>
        lock.withPermit(
          Effect.flatMap(containers.get, (row) => {
            const [next, answer] = f(row ?? {});
            return Effect.as(containers.put(next), answer);
          }),
        ),
    },
  };
});
