// The job runner's Durable Object as the runtime tests drive it: `JobRunnerObject.activate` with
// fake ports, on a clock the test moves. The fake world is kept in the object's own SQLite, so it
// outlives an eviction: which containers run, which ports hold their answer until released, the
// port call at which the object is evicted, the branch, and every port call made. Test only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { Custody, Gate } from "@mergeloop/gate";
import { type Access, emptyKept } from "@mergeloop/proxy";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as C from "../../src/custody.ts";
import * as JR from "../../src/JobRunner.ts";
import * as JO from "../../src/JobRunnerObject.ts";
import * as Rows from "../../src/JobRunnerRows.ts";
import type * as J from "../../src/job.ts";
import * as M from "../../src/mailbox.ts";
import * as Meter from "../../src/meter.ts";
import type * as R from "../../src/runner.ts";
import * as Slots from "../../src/slots.ts";
import * as SP from "../../src/slotsPort.ts";

export interface World {
  /** How far the object's clock is ahead of the platform's. */
  readonly ahead: number;
  /** Runs that are up: `attempt/run`. A start brings its run up only when `upOnStart`. */
  readonly up: ReadonlyArray<string>;
  readonly upOnStart: boolean;
  /** Ports whose calls wait, once they have looked at the world, until released. */
  readonly hold: ReadonlyArray<string>;
  /** The port call, counted from 1, at which the object is evicted; then it is cleared. */
  readonly evictAt: number | null;
  /** Ports whose calls answer that nothing is known: the command stays owed. */
  readonly unknown: ReadonlyArray<string>;
  readonly calls: number;
  readonly log: ReadonlyArray<string>;
  /**
   * The port calls at whose start custody's rule did not hold: a token the live run does not hold
   * in an open window, with no `Revoke` owed for it.
   */
  readonly broken: ReadonlyArray<string>;
  readonly branch: string;
  /** The leases the fake slots object holds: `key attempt`. */
  readonly leases: ReadonlyArray<string>;
  /** How long a lease of response bytes takes to answer, as a slow object's would. */
  readonly leaseMs: number;
}

const WORLD: World = {
  ahead: 0,
  up: [],
  upOnStart: true,
  hold: [],
  evictAt: null,
  unknown: [],
  calls: 0,
  log: [],
  broken: [],
  branch: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  leases: [],
  leaseMs: 0,
};

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};

type Runner = Effect.Success<ReturnType<typeof JO.activate>>;
type Lease = JR.Lease;

export interface RunnerShape {
  readonly start: (request: J.Request) => Effect.Effect<R.Reply>;
  readonly status: () => Effect.Effect<{ attempt: number; state: R.State } | undefined>;
  readonly job: () => Effect.Effect<R.Job | undefined>;
  /** What a requester asking for `attempt` is told. */
  readonly result: (attempt: number) => Effect.Effect<JR.Told>;
  /** The runner's own tables the object's SQLite holds now, by name. */
  readonly tables: () => Effect.Effect<Array<string>>;
  readonly cancel: (digest: string) => Effect.Effect<void>;
  readonly ack: (attempt: number) => Effect.Effect<void>;
  readonly publisherFetched: (attempt: number, run: number) => Effect.Effect<void>;
  readonly prepared: (attempt: number, run: number, r: R.PrepareReport) => Effect.Effect<void>;
  readonly spec: (caller: M.Caller) => Effect.Effect<M.Answer>;
  readonly upload: (
    caller: M.Caller,
    name: string,
    length: number | undefined,
    stream: ReadableStream<Uint8Array>,
  ) => Effect.Effect<M.Answer>;
  readonly done: (caller: M.Caller) => Effect.Effect<M.Answer>;
  /** The gate's calls (`gateFetch.ts`). */
  readonly grant: (
    caller: M.Caller,
    decision: Gate.Decision,
    external: boolean,
  ) => Effect.Effect<Custody.Grant>;
  readonly responseBytes: (caller: M.Caller, bytes: number) => Effect.Effect<boolean>;
  readonly denied: (caller: M.Caller, denial: Gate.Denial) => Effect.Effect<boolean>;
  /** What the model proxy reads of the job for a call from `caller`. */
  readonly access: (caller: M.Caller) => Effect.Effect<Access | null>;
  readonly confirm: (lease: Lease) => Effect.Effect<"stopped" | "running">;
  /** A stored part's length and SHA-256, or nothing. */
  readonly part: (key: M.PartKey) => Effect.Effect<{ length: number; sha256: string } | null>;
  /**
   * A container's request as the platform would send it through an intercept: to the Worker's own
   * default fetch, minted by this object with `props` (`ctx.exports.default({ props })`).
   */
  readonly viaGate: (
    props: Record<string, unknown>,
    method: string,
    url: string,
  ) => Effect.Effect<{ status: number; body: string }>;
  /** The attempt of the record the object's ports read, through what they were built over. */
  readonly portsSee: () => Effect.Effect<number | null>;
  /** The platform's later word that a start of `run` never ran, as the ports are given to tell. */
  readonly refusedLate: (attempt: number, run: number) => Effect.Effect<void>;
  readonly world: () => Effect.Effect<World>;
  readonly setWorld: (patch: Partial<World>) => Effect.Effect<World>;
  /**
   * Moves the object's clock on by `ms`. The platform keeps the alarm in its own time, so with
   * `fire` an alarm the object armed that is due by its clock is moved to now and runs at once;
   * one not armed, or not yet due, is left as it is. Without, it runs when that time comes.
   */
  readonly warp: (ms: number, fire: boolean) => Effect.Effect<void>;
  readonly evict: () => Effect.Effect<void>;
  /** The key the slots port keeps in the rows, or nothing. */
  readonly slotsKey: () => Effect.Effect<string | null>;
  /** The response bytes the attempt has leased, as its budget's row holds them; none before any. */
  readonly leasedBytes: () => Effect.Effect<number | null>;
  /** The commands owed, by tag. */
  readonly owed: () => Effect.Effect<Array<string>>;
  /**
   * Stores a part straight into the rows from a stream of `bytes` that then breaks off, ends one
   * byte short of its length, or runs one byte past it: whether it failed, whether any chunk is
   * left, and whether the stream was cancelled.
   */
  readonly brokenPart: (
    how: "breaks" | "longer" | "shorter",
    bytes: number,
  ) => Effect.Effect<{ failed: string | null; left: boolean; cancelled: boolean }>;
  /** A transaction that writes the spec, then dies: what the spec is after. */
  readonly failedTransaction: () => Effect.Effect<string | null>;
  /** A stored part read outside a transaction, and inside one: whether each was refused. */
  readonly partReads: () => Effect.Effect<{ outside: boolean; inside: boolean }>;
  /**
   * Stores a record of attempt 2, with its box, its spec and its part, and parts of attempts 1
   * and 10, and the box keeping done's answers of a run of each attempt; then purges attempt 1:
   * what is left of each. With them, the model proxy's token of attempt 1, then of attempt 2,
   * each purged with attempt 1: whether each is left.
   */
  readonly purgeEarlier: () => Effect.Effect<{
    record: number | null;
    box: number | null;
    answers: Array<string>;
    spec: boolean;
    parts: Record<string, boolean>;
    proxy: [boolean, boolean];
    meter: [boolean, boolean];
  }>;
  readonly alarm: (info?: {
    readonly retryCount: number;
  }) => Effect.Effect<void, never, RuntimeContext>;
}

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export default class TestRunner extends Cloudflare.DurableObject<TestRunner>()(
  "TestJobRunner",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const native = state.raw as unknown as cf.DurableObjectState;
      const runtime = yield* RuntimeContext;
      const context = yield* Layer.buildWithScope(
        SqliteClient.layer({ storage: native.storage }),
        Scope.makeUnsafe(),
      );
      const db = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.provide(e, context).pipe(Effect.orDie);
      yield* db(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`CREATE TABLE IF NOT EXISTS fake_world (id INTEGER PRIMARY KEY, world TEXT)`,
        ),
      );
      const load = db(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.map(
            sql<{ world: string }>`SELECT world FROM fake_world WHERE id = 0`,
            (rows): World => (rows[0] === undefined ? WORLD : JSON.parse(rows[0].world)),
          ),
        ),
      );
      const save = (w: World) =>
        db(
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`INSERT INTO fake_world (id, world) VALUES (0, ${JSON.stringify(w)})
              ON CONFLICT (id) DO UPDATE SET world = excluded.world`,
          ),
        ).pipe(Effect.as(w));
      const change = (f: (w: World) => World) => Effect.flatMap(load, (w) => save(f(w)));

      // The object's clock: the platform's, moved on by the world's `ahead`.
      let ahead = (yield* load).ahead;
      const base = yield* Clock.Clock;
      const now = () => base.currentTimeMillisUnsafe() + ahead;
      const nanos = () => base.currentTimeNanosUnsafe() + BigInt(ahead) * 1_000_000n;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now),
        currentTimeNanosUnsafe: nanos,
        currentTimeNanos: Effect.sync(nanos),
        monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: Effect.suspend(() => base.monotonicTimeNanos),
        sleep: (d) => base.sleep(d),
      };
      const timed = <A, E, Rq>(e: Effect.Effect<A, E, Rq>) =>
        Effect.provideService(e, Clock.Clock, clock);

      /**
       * A port call: logged and counted; the object evicted at the world's `evictAt`; `answer`
       * read from the world when asked, then held while the port is held.
       */
      /**
       * Whether custody's rule holds in the rows as committed: every token the live run does not
       * hold in an open window is owed a revoke.
       */
      const holds = db(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.gen(function* () {
            const one = (key: string) =>
              Effect.map(
                sql<{ value: string }>`SELECT value FROM runner_one WHERE key = ${key}`,
                (rows) => (rows[0] === undefined ? undefined : JSON.parse(rows[0].value)),
              );
            const ledger = (yield* one("custody")) as C.Ledger | undefined;
            if (ledger === undefined) return true;
            const job = (yield* one("job")) as R.Job | undefined;
            const owed = yield* sql<{ command: string }>`SELECT command FROM runner_owed`;
            const revoking = owed.some((o) => JSON.parse(o.command)._tag === "Revoke");
            return revoking || !C.owes(ledger, C.liveOf(job, now()), now());
          }),
        ),
      );

      const port = <A>(name: string, line: string, answer: (w: World) => A) =>
        Effect.gen(function* () {
          const kept = yield* holds;
          const w = yield* change((w) => ({
            ...w,
            calls: w.calls + 1,
            log: [...w.log, line],
            broken: kept ? w.broken : [...w.broken, line],
          }));
          if (w.evictAt === w.calls) {
            yield* save({ ...w, evictAt: null });
            // Written through before the eviction, which drops what is not.
            yield* Effect.promise(() => native.storage.sync());
            (native as unknown as { abort: (r: string) => void }).abort("evicted at a port call");
          }
          const a = answer(w);
          while ((yield* load).hold.includes(name)) yield* Effect.sleep(20);
          return a;
        });
      const up = (a: number, r: number) => `${a}/${r}`;
      /** Whether the object's storage holds table `name`. */
      const stored = (name: string) =>
        native.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            name,
          )
          .toArray().length > 0;
      // A second view of the same rows: the slots port's key, and to fail a transaction partway.
      const rows = yield* Effect.provide(Rows.make, context);
      // The slots object, faked in the world so its leases outlive an eviction; the port is the
      // runner's own, over the rows' key.
      const slotsObject: SP.SlotsNamespace = {
        getByName: () => ({
          acquire: (req) =>
            Effect.gen(function* () {
              yield* port("acquire", `acquire ${req.attempt}`, () => undefined);
              const lease = `${req.key} ${req.attempt}`;
              const w = yield* load;
              if (w.leases.includes(lease)) return { _tag: "Held", lease: Slots.leaseOf(req) };
              yield* change((w) => ({ ...w, leases: [...w.leases, lease] }));
              return { _tag: "Acquired", lease: Slots.leaseOf(req) };
            }),
          release: (key, attempt) =>
            Effect.gen(function* () {
              const lost = yield* port("release", `release ${attempt}`, (w) =>
                w.unknown.includes("release"),
              );
              if (lost) return yield* Effect.die("the answer was lost");
              const lease = `${key} ${attempt}`;
              const held = (yield* load).leases.includes(lease);
              yield* change((w) => ({ ...w, leases: w.leases.filter((l) => l !== lease) }));
              return held;
            }),
        }),
      };

      const ports: JO.Ports = {
        containers: {
          start: (c) =>
            Effect.as(
              Effect.andThen(
                port("start", `start ${c.container} ${up(c.attempt, c.run)}`, () => true),
                change((w) => (w.upOnStart ? { ...w, up: [...w.up, up(c.attempt, c.run)] } : w)),
              ),
              JR.Did(),
            ),
          stop: (a, r) =>
            Effect.andThen(
              port("stop", `stop ${up(a, r)}`, () => undefined),
              change((w) => ({ ...w, up: w.up.filter((x) => x !== up(a, r)) })),
            ).pipe(Effect.as(JR.Did())),
          status: (a, r) =>
            Effect.map(
              port("status", `status ${up(a, r)}`, (w) => w.up.includes(up(a, r))),
              (running) => JR.Did(running),
            ),
          destroy: (a, r) =>
            Effect.andThen(
              port("destroy", `destroy ${up(a, r)}`, () => undefined),
              change((w) => ({ ...w, up: w.up.filter((x) => x !== up(a, r)) })),
            ).pipe(Effect.as(JR.Did())),
          destroyAttempt: (a) =>
            Effect.andThen(
              port("destroy", `destroy ${a}`, () => undefined),
              change((w) => ({ ...w, up: w.up.filter((x) => !x.startsWith(`${a}/`)) })),
            ).pipe(Effect.as(JR.Did())),
        },
        slots: SP.make({
          slots: slotsObject,
          job: Effect.suspend(() => runner.job),
          key: rows.slotsKey,
        }),
        github: {
          readPr: () =>
            Effect.map(
              port("readPr", "readPr", (w) => w.unknown.includes("readPr")),
              (u) => (u ? JR.Unknown : JR.Did(pr)),
            ),
          updateBranch: (i) =>
            Effect.tap(
              port("update", `update ${i.expectedOld}->${i.newSha}`, (w) => w.branch),
              (b) =>
                b === i.expectedOld ? change((w) => ({ ...w, branch: i.newSha })) : Effect.void,
            ).pipe(Effect.map((b) => (b === i.expectedOld ? JR.Did() : JR.DidNot()))),
          branchSha: () =>
            Effect.map(
              port("read", "read", (w) => w.branch),
              (sha) => JR.Did(sha),
            ),
        },
        // Each token named for the port call that minted it, so the log says which were minted
        // and which revoked.
        credentials: {
          mint: (credential) =>
            Effect.map(
              port("mint", `mint ${credential}`, (w) => w.calls),
              (call) =>
                JR.Did({ token: `fake-${credential}-${call}`, expiresAt: now() + 3_600_000 }),
            ),
          revoke: (token) =>
            Effect.map(
              port("revoke-token", `revoke-token ${token}`, (w) =>
                w.unknown.includes("revoke-token"),
              ),
              (u) => (u ? JR.Unknown : JR.Did()),
            ),
        },
        // Logged with the result the record tells, as the message names it.
        deliver: (m) =>
          Effect.flatMap(
            Effect.suspend(() => runner.job),
            (j) => {
              const told = j !== undefined && "result" in j.phase ? j.phase.result : undefined;
              const what = told?._tag === "Output" ? told.output : (told?.failure ?? "none");
              return Effect.as(
                port("deliver", `deliver ${m.attempt} ${what}`, () => true),
                JR.Did(),
              );
            },
          ),
        handed: () => null,
        specOf: (job, token) => `spec of ${job.attempt}${token === null ? "" : ` with ${token}`}`,
        check: (_job, parts) =>
          Effect.succeed({ _tag: "Output", output: parts.map((p) => p.sha256).join(",") }),
      };

      // Built over the object's own, as the Worker's object builds its ports: what they read of the
      // object's record is kept to ask.
      let own: JO.Own | undefined;
      const runner: Runner = yield* timed(
        JO.activate(state, (o) =>
          Effect.sync(() => {
            own = o;
            return ports;
          }),
        ),
      );

      return {
        start: (request) => timed(Effect.orDie(runner.start(request))),
        status: () => timed(runner.status),
        job: () => timed(runner.job),
        result: (attempt) => timed(Effect.orDie(runner.result(attempt))),
        tables: () =>
          Effect.sync(() =>
            native.storage.sql
              .exec<{ name: string }>(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'runner_%' ORDER BY name",
              )
              .toArray()
              .map((r) => r.name),
          ),
        cancel: (digest) => timed(runner.cancel(digest)),
        ack: (attempt) => timed(runner.ack(attempt)),
        publisherFetched: (a, r) => timed(runner.publisherFetched(a, r)),
        prepared: (a, r, report) => timed(runner.prepared(a, r, report)),
        spec: (c) => timed(runner.spec(c)),
        upload: (c, name, length, stream) => timed(runner.uploadStream(c, name, length, stream)),
        done: (c) => timed(runner.done(c)),
        grant: (c, decision, external) => timed(runner.grant(c, decision, external)),
        responseBytes: (c, bytes) =>
          Effect.andThen(
            Effect.flatMap(load, (w) => Effect.sleep(w.leaseMs ?? 0)),
            timed(runner.responseBytes(c, bytes)),
          ),
        denied: (c, denial) => timed(runner.denied(c, denial)),
        access: (c) => timed(Effect.map(runner.access(c), (a) => a ?? null)),
        confirm: (lease) => timed(runner.confirm(lease)),
        part: (key) =>
          Effect.gen(function* () {
            // Read as the mailbox serves it: streamed from the rows a chunk at a time.
            const stored = yield* runner.readStream(key);
            if (stored === undefined) return null;
            const bytes = new Uint8Array(
              yield* Effect.promise(() => new Response(stored.stream).arrayBuffer()),
            );
            if (bytes.length !== stored.length) throw new Error("streamed short of its length");
            const sha = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bytes));
            return { length: bytes.length, sha256: hex(sha) };
          }),
        world: () => load,
        setWorld: (patch) => change((w) => ({ ...w, ...patch })),
        warp: (ms, fire) =>
          Effect.gen(function* () {
            ahead += ms;
            yield* change((w) => ({ ...w, ahead }));
            // Only an alarm the object armed, and only once it is due by the object's clock.
            if (!fire) return;
            const armed = yield* Effect.promise(() => native.storage.getAlarm());
            if (armed !== null && armed <= Date.now() + ahead)
              yield* Effect.promise(() => native.storage.setAlarm(Date.now()));
          }),
        brokenPart: (how, bytes) =>
          Effect.gen(function* () {
            let sent = 0;
            let cancelled = false;
            const stream = new ReadableStream<Uint8Array>({
              pull: (c) => {
                if (sent >= bytes) {
                  if (how === "breaks") c.error(new Error("the client went away"));
                  else if (how === "shorter") c.close();
                  else c.enqueue(new Uint8Array(1));
                  return;
                }
                const n = Math.min(64 * 1024, bytes - sent);
                sent += n;
                c.enqueue(new Uint8Array(n));
              },
              cancel: () => {
                cancelled = true;
              },
            });
            const key = { attempt: 9, run: 9, name: "result.bundle" as const, seq: 0 };
            const length = how === "longer" ? bytes : bytes + 1;
            const exit = yield* Effect.exit(rows.parts.put(key, Rows.streamBody(stream), length));
            return {
              failed: Exit.isFailure(exit)
                ? ((Cause.squash(exit.cause) as { reason?: string }).reason ?? "a defect")
                : null,
              left: (yield* rows.storage.transaction(rows.parts.read(key))) !== undefined,
              cancelled,
            };
          }),
        partReads: () =>
          Effect.gen(function* () {
            const key = { attempt: 8, run: 1, name: "result.json" as const, seq: 0 };
            const bytes = new TextEncoder().encode("{}");
            const stream = new ReadableStream<Uint8Array>({
              start: (c) => {
                c.enqueue(bytes);
                c.close();
              },
            });
            yield* Effect.orDie(rows.parts.put(key, Rows.streamBody(stream), bytes.length));
            const outside = yield* Effect.exit(rows.parts.read(key));
            const inside = yield* Effect.exit(rows.storage.transaction(rows.parts.read(key)));
            return { outside: Exit.isFailure(outside), inside: Exit.isFailure(inside) };
          }),
        failedTransaction: () =>
          Effect.gen(function* () {
            yield* Effect.exit(
              rows.storage.transaction(
                Effect.andThen(rows.storage.putSpec("written, then lost"), Effect.die("crash")),
              ),
            );
            return (yield* rows.storage.spec) ?? null;
          }),
        purgeEarlier: () =>
          Effect.gen(function* () {
            const key = (attempt: number) => ({
              attempt,
              run: 1,
              name: "result.json" as const,
              seq: 0,
            });
            const bytes = (n: number) =>
              Rows.streamBody(
                new ReadableStream<Uint8Array>({
                  start: (c) => {
                    c.enqueue(new Uint8Array(n));
                    c.close();
                  },
                }),
              );
            for (const a of [1, 2, 10]) yield* Effect.orDie(rows.parts.put(key(a), bytes(3), 3));
            const job = { attempt: 2, phase: { _tag: "Running" } } as unknown as R.Job;
            yield* rows.storage.transaction(
              Effect.gen(function* () {
                yield* rows.storage.putJob(job);
                yield* rows.storage.putSpec("spec of 2");
                yield* rows.storage.putBox({
                  attempt: 2,
                  run: 1,
                  specServed: false,
                  nextSeq: 0,
                  open: [],
                  parts: [],
                  abandoned: [],
                  done: false,
                  earlier: [
                    { attempt: 1, run: 1, answer: M.PAST },
                    { attempt: 2, run: 0, answer: M.PAST },
                  ],
                });
              }),
            );
            yield* rows.storage.putProxy({ attempt: 1, token: "fake-proxy-1" });
            yield* rows.storage.transaction(rows.storage.purge(1));
            const first = (yield* rows.storage.proxy) !== undefined;
            yield* rows.storage.putProxy({ attempt: 2, token: "fake-proxy-2" });
            yield* rows.storage.transaction(rows.storage.purge(1));
            const second = (yield* rows.storage.proxy) !== undefined;
            // The model proxy's record of attempt 1's calls goes with it; attempt 2's stays.
            yield* rows.storage.putMeter(Meter.rowOf(1, emptyKept()));
            yield* rows.storage.transaction(rows.storage.purge(1));
            const meterFirst = (yield* rows.storage.meter) !== undefined;
            yield* rows.storage.putMeter(Meter.rowOf(2, emptyKept()));
            yield* rows.storage.transaction(rows.storage.purge(1));
            const meterSecond = (yield* rows.storage.meter) !== undefined;
            const parts: Record<string, boolean> = {};
            for (const a of [1, 2, 10])
              parts[a] = (yield* rows.storage.transaction(rows.parts.read(key(a)))) !== undefined;
            return {
              record: (yield* rows.storage.job)?.attempt ?? null,
              box: (yield* rows.storage.box)?.attempt ?? null,
              answers: ((yield* rows.storage.box)?.earlier ?? []).map(
                (e) => `${e.attempt}/${e.run}`,
              ),
              spec: (yield* rows.storage.spec) !== undefined,
              parts,
              proxy: [first, second] as [boolean, boolean],
              meter: [meterFirst, meterSecond] as [boolean, boolean],
            };
          }),
        evict: () =>
          Effect.sync(() => (native as unknown as { abort: (r: string) => void }).abort("evicted")),
        // Read from the object's storage as it is, not through rows that keep their own view.
        leasedBytes: () =>
          db(
            Effect.flatMap(SqlClient.SqlClient, (sql) =>
              Effect.map(
                sql<{ value: string }>`SELECT value FROM runner_one WHERE key = 'budget'`,
                (rows) =>
                  rows[0] === undefined
                    ? null
                    : (JSON.parse(rows[0].value) as { readonly bytes: number }).bytes,
              ),
            ),
          ),
        slotsKey: () =>
          Effect.sync(() => {
            if (!stored("runner_one")) return null;
            const [row] = native.storage.sql
              .exec<{ value: string }>("SELECT value FROM runner_one WHERE key = 'slotsKey'")
              .toArray();
            return row === undefined ? null : (JSON.parse(row.value) as string);
          }),
        owed: () =>
          Effect.sync(() =>
            stored("runner_owed")
              ? native.storage.sql
                  .exec<{ command: string }>("SELECT command FROM runner_owed ORDER BY id")
                  .toArray()
                  .map((r) => (JSON.parse(r.command) as { _tag: string })._tag)
              : [],
          ),

        refusedLate: (attempt, run) =>
          timed(own === undefined ? Effect.void : own.startRefused(attempt, run)),
        portsSee: () =>
          Effect.map(own?.job ?? Effect.succeed(undefined), (j) => j?.attempt ?? null),
        viaGate: (props, method, url) =>
          Effect.gen(function* () {
            const gate = yield* (
              state.exports.default as NonNullable<typeof state.exports.default>
            )({ props });
            return yield* Effect.promise(async () => {
              const res = await gate.raw.fetch(url, { method });
              return { status: res.status, body: await res.text() };
            });
          }).pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
        alarm: () => timed(runner.alarm),
      } satisfies RunnerShape;
    }).pipe(Effect.orDie);
  }),
) {}
