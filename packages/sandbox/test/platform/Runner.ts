// The job runner's Durable Object as the local platform test drives it (test only):
// `JobRunnerObject.activate` with its containers on the local platform's Docker (`platform.ts`),
// reached over HTTP; the gate's grant and budgets and the mailbox over HTTP served as the object
// serves them; done's files checked by the job program's own check when the test asks for it; and
// the other ports faked, each call logged in the object's own SQLite, so the log outlives an
// eviction.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as cf from "@cloudflare/workers-types";
import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import type { Gate } from "@mergeloop/gate";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
// The job program's own check of what it hands back, which needs nothing of Node: the runner's
// check port runs it in the object, as the platform's will.
import * as Handed from "../../../job/src/handed.ts";
import * as C from "../../src/custody.ts";
import * as Delivered from "../../src/delivered.ts";
import * as JR from "../../src/JobRunner.ts";
import * as JO from "../../src/JobRunnerObject.ts";
import * as J from "../../src/job.ts";
import type * as M from "../../src/mailbox.ts";
import * as MH from "../../src/mailboxHttp.ts";
import type * as R from "../../src/runner.ts";
import * as Spec from "../../src/spec.ts";

/** What the test's boxes run, besides their spec: the stub's own commands, reported in its result. */
export interface Config {
  /** The local platform's control, the runner's containers port. */
  readonly control: string;
  /** Commands the stub runs and reports, added to its spec. */
  readonly run: ReadonlyArray<ReadonlyArray<string>>;
  /** Fields over the runner's JobBox spec: where its repository is, inside the box. */
  readonly spec?: Readonly<Record<string, unknown>>;
  /** Whether done's files are checked by the job program's own check; else taken as they are. */
  readonly checked?: boolean;
}

export const PR: J.Pr = {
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

export interface Answered {
  readonly status: number;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: ReadableStream<Uint8Array> | null;
}

export interface PlatformShape {
  readonly configure: (config: Config) => Effect.Effect<void>;
  readonly start: (request: J.Request) => Effect.Effect<R.Reply>;
  readonly status: () => Effect.Effect<{ attempt: number; state: R.State } | undefined>;
  readonly log: () => Effect.Effect<ReadonlyArray<string>>;
  readonly grant: (
    caller: M.Caller,
    decision: Gate.Decision,
    external: boolean,
  ) => Effect.Effect<unknown>;
  readonly responseBytes: (caller: M.Caller, bytes: number) => Effect.Effect<boolean>;
  readonly denied: (caller: M.Caller, denial: Gate.Denial) => Effect.Effect<boolean>;
  readonly mailbox: (
    props: unknown,
    method: string,
    url: string,
    headers: ReadonlyArray<readonly [string, string]>,
    body: ReadableStream<Uint8Array> | null,
  ) => Effect.Effect<Answered>;
  /** A stored part's text, or null. */
  readonly part: (key: M.PartKey) => Effect.Effect<string | null>;
  /** A stored part's bytes, as base64, or null. */
  readonly partBytes: (key: M.PartKey) => Effect.Effect<string | null>;
  readonly evict: () => Effect.Effect<void>;
  /** This instance of the object: a new one after an eviction. */
  readonly instance: () => Effect.Effect<string>;
  /** The attempt's budgets as the runner keeps them, or null. */
  readonly budget: () => Effect.Effect<unknown>;
  readonly alarm: (info?: {
    readonly retryCount: number;
  }) => Effect.Effect<void, never, RuntimeContext>;
}

export default class PlatformRunner extends Cloudflare.DurableObject<PlatformRunner>()(
  "PlatformJobRunner",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    return Effect.gen(function* () {
      const native = state.raw as unknown as cf.DurableObjectState;
      const context = yield* Layer.buildWithScope(
        SqliteClient.layer({ storage: native.storage }),
        Scope.makeUnsafe(),
      );
      const db = <A, E>(e: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.provide(e, context).pipe(Effect.orDie);
      yield* db(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.andThen(
            sql`CREATE TABLE IF NOT EXISTS platform_config (id INTEGER PRIMARY KEY, config TEXT)`,
            sql`CREATE TABLE IF NOT EXISTS platform_log (id INTEGER PRIMARY KEY AUTOINCREMENT, line TEXT)`,
          ),
        ),
      );
      const config = db(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.map(
            sql<{ config: string }>`SELECT config FROM platform_config WHERE id = 0`,
            (rows): Config =>
              rows[0] === undefined ? { control: "", run: [] } : JSON.parse(rows[0].config),
          ),
        ),
      );
      const note = (line: string) =>
        db(
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`INSERT INTO platform_log (line) VALUES (${line})`,
          ),
        ).pipe(Effect.asVoid);
      /** A call to the platform's control, answered as JSON. */
      const control = <A>(path: string, body: unknown) =>
        Effect.flatMap(config, (c) =>
          Effect.promise(async () => {
            const res = await fetch(`${c.control}${path}`, {
              method: "POST",
              body: JSON.stringify(body),
            });
            return (await res.json()) as A;
          }),
        );

      // The record, for the containers port to bind each run's props as the platform binds them.
      let job: Effect.Effect<R.Job | undefined> = Effect.succeed(undefined);
      // The object's stored parts, for the check to read.
      let readStream: (
        key: M.PartKey,
      ) => Effect.Effect<{ readonly stream: ReadableStream<Uint8Array> } | undefined> = () =>
        Effect.succeed(undefined);
      const bytesOf = (key: M.PartKey) =>
        Effect.flatMap(
          Effect.suspend(() => readStream(key)),
          (stored) =>
            stored === undefined
              ? Effect.succeed(undefined)
              : Effect.promise(
                  async () => new Uint8Array(await new Response(stored.stream).arrayBuffer()),
                ),
        );

      /** The record's key, the object's name: the job each container call is about. */
      const key = Effect.flatMap(
        Effect.suspend(() => job),
        (r) => (r === undefined ? Effect.succeed("") : J.keyOf(r.request)),
      );

      const ports: JO.Ports = {
        containers: {
          start: (c) =>
            Effect.gen(function* () {
              const record = yield* job;
              if (record === undefined) return JR.DidNot();
              const props = C.propsOf(record, c, yield* J.keyOf(record.request));
              yield* note(`start ${c.container} ${c.attempt}/${c.run}`);
              const a = yield* control<{ started: boolean }>("/start", {
                key: props.key,
                attempt: c.attempt,
                run: c.run,
                container: c.container,
                props,
              });
              return a.started ? JR.Did() : JR.DidNot();
            }),
          stop: (attempt, run) =>
            Effect.gen(function* () {
              yield* note(`stop ${attempt}/${run}`);
              yield* control("/stop", { key: yield* key, attempt, run });
              return JR.Did();
            }),
          status: (attempt, run) =>
            Effect.gen(function* () {
              const a = yield* control<{ running: boolean }>("/status", {
                key: yield* key,
                attempt,
                run,
              });
              return JR.Did(a.running);
            }),
          destroy: (attempt, run) =>
            Effect.gen(function* () {
              yield* note(`destroy ${attempt}/${run}`);
              yield* control("/destroy", { key: yield* key, attempt, run });
              return JR.Did();
            }),
          destroyAttempt: (attempt) =>
            Effect.gen(function* () {
              yield* control("/destroyAttempt", { key: yield* key, attempt, run: 0 });
              return JR.Did();
            }),
        },
        slots: {
          acquire: () => Effect.succeed(JR.Did()),
          release: () => Effect.succeed(JR.Did()),
        },
        github: {
          readPr: () => Effect.succeed(JR.Did(PR)),
          updateBranch: () => Effect.succeed(JR.Did()),
          branchSha: () => Effect.succeed(JR.Did(PR.headSha)),
        },
        credentials: {
          mint: (credential) =>
            Effect.map(Clock.currentTimeMillis, (now) =>
              JR.Did({ token: `fake-${credential}-${now}`, expiresAt: now + 3_600_000 }),
            ),
          revoke: () => Effect.succeed(JR.Did()),
        },
        // Logged with the result the record tells, as the message names it.
        deliver: (m) =>
          Effect.flatMap(job, (j) => {
            const told = j !== undefined && "result" in j.phase ? j.phase.result : undefined;
            const what = told?._tag === "Output" ? "output" : (told?.failure ?? "none");
            return Effect.as(note(`deliver ${m.attempt} ${what}`), JR.Did());
          }),
        // The job's real spec, the test's fields over it, and the stub's own commands beside it.
        handed: () => null,
        specOf: (record, token) => {
          const spec = JSON.parse(Spec.jobSpecOf(record, token)) as Record<string, unknown>;
          return JSON.stringify({ ...spec, ...current.spec, run: current.run });
        },
        check: (record, parts) =>
          Effect.gen(function* () {
            if (current.checked !== true)
              return { _tag: "Output", output: parts.map((p) => p.sha256).join(",") } as const;
            const run = "run" in record.phase ? record.phase.run : 0;
            // Each file's parts in order, whole; the bundle only as there, as the check reads it.
            const files: Record<string, Uint8Array | true> = {};
            for (const p of parts.toSorted((a, b) => a.seq - b.seq)) {
              if (p.name === "result.bundle") {
                files[p.name] = true;
                continue;
              }
              const bytes = yield* bytesOf({
                attempt: record.attempt,
                run,
                name: p.name,
                seq: p.seq,
              });
              const had = files[p.name];
              files[p.name] =
                had instanceof Uint8Array && bytes !== undefined
                  ? new Uint8Array([...had, ...bytes])
                  : (bytes ?? new Uint8Array());
            }
            const task = (JSON.parse(Spec.jobSpecOf(record, null)) as { task: Handed.Task }).task;
            const ending = Delivered.endingOf(
              Handed.check(task, files as Handed.Files<true>) as Delivered.Checked,
              parts,
            );
            yield* note(
              ending._tag === "Output"
                ? "check accepted"
                : `check ${ending.failure}: ${ending.reason}`,
            );
            return ending;
          }),
      };
      let current: Config = yield* config;

      const runner = yield* JO.activate(state, ports);
      // Made once for this instance: what tells a new one from the last.
      const instance = crypto.randomUUID();
      job = runner.job;
      readStream = runner.readStream;
      const serve = MH.serve(runner);

      return {
        configure: (c: Config) =>
          Effect.andThen(
            db(
              Effect.flatMap(
                SqlClient.SqlClient,
                (sql) =>
                  sql`INSERT INTO platform_config (id, config) VALUES (0, ${JSON.stringify(c)})
                  ON CONFLICT (id) DO UPDATE SET config = excluded.config`,
              ),
            ),
            Effect.sync(() => {
              current = c;
            }),
          ),
        start: (request: J.Request) => Effect.orDie(runner.start(request)),
        status: () => runner.status,
        log: () =>
          db(
            Effect.flatMap(SqlClient.SqlClient, (sql) =>
              Effect.map(sql<{ line: string }>`SELECT line FROM platform_log ORDER BY id`, (rows) =>
                rows.map((r) => r.line),
              ),
            ),
          ),
        grant: (caller: M.Caller, decision: Gate.Decision, external: boolean) =>
          runner.grant(caller, decision, external),
        responseBytes: (caller: M.Caller, bytes: number) => runner.responseBytes(caller, bytes),
        denied: (caller: M.Caller, denial: Gate.Denial) => runner.denied(caller, denial),
        mailbox: (
          props: unknown,
          method: string,
          url: string,
          headers: ReadonlyArray<readonly [string, string]>,
          body: ReadableStream<Uint8Array> | null,
        ) =>
          Effect.map(
            serve(
              props,
              new Request(url, {
                method,
                headers: [...headers],
                body,
                ...(body === null ? {} : { duplex: "half" }),
              } as RequestInit),
            ),
            (res): Answered => ({
              status: res.status,
              headers: [...res.headers.entries()],
              body: res.body as ReadableStream<Uint8Array> | null,
            }),
          ),
        part: (key: M.PartKey) =>
          Effect.gen(function* () {
            const stored = yield* runner.readStream(key);
            if (stored === undefined) return null;
            return yield* Effect.promise(() => new Response(stored.stream).text());
          }),
        instance: () => Effect.succeed(instance),
        budget: () =>
          db(
            Effect.flatMap(SqlClient.SqlClient, (sql) =>
              Effect.map(
                sql<{ value: string }>`SELECT value FROM runner_one WHERE key = 'budget'`,
                (rows) => (rows[0] === undefined ? null : JSON.parse(rows[0].value)),
              ),
            ),
          ),
        partBytes: (key: M.PartKey) =>
          Effect.map(bytesOf(key), (b) =>
            b === undefined ? null : btoa(Array.from(b, (c) => String.fromCharCode(c)).join("")),
          ),
        evict: () =>
          Effect.sync(() => (native as unknown as { abort: (r: string) => void }).abort("evicted")),
        alarm: () => runner.alarm,
      } satisfies PlatformShape;
    }).pipe(Effect.orDie);
  }),
) {}
