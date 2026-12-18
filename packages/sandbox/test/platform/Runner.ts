// The job runner's Durable Object as the local platform test drives it (test only):
// `JobRunnerObject.activate` with its containers on the local platform's Docker (`platform.ts`),
// reached over HTTP; the gate's grant and budgets and the mailbox over HTTP served as the object
// serves them; and the other ports faked, each call logged in the object's own SQLite, so the log
// outlives an eviction.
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
import * as C from "../../src/custody.ts";
import * as JR from "../../src/JobRunner.ts";
import * as JO from "../../src/JobRunnerObject.ts";
import type * as J from "../../src/job.ts";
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

      /** The record's key: the job each container call is about. */
      const key = Effect.map(
        Effect.suspend(() => job),
        (r) => r?.digest ?? "",
      );

      const ports: JO.Ports = {
        containers: {
          start: (c) =>
            Effect.gen(function* () {
              const record = yield* job;
              if (record === undefined) return JR.DidNot();
              const props = C.propsOf(record, c);
              yield* note(`start ${c.container} ${c.attempt}/${c.run}`);
              const a = yield* control<{ started: boolean }>("/start", {
                key: record.digest,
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
        deliver: (attempt, result) =>
          Effect.as(
            note(`deliver ${attempt} ${result._tag === "Output" ? "output" : result.failure}`),
            JR.Did(),
          ),
        // The job's real spec, with the stub's own commands beside it.
        specOf: (record, token) => {
          const spec = JSON.parse(Spec.jobSpecOf(record, token)) as Record<string, unknown>;
          return JSON.stringify({ ...spec, run: runCommands });
        },
        check: (_record, parts) =>
          Effect.succeed({ _tag: "Output", output: parts.map((p) => p.sha256).join(",") }),
      };
      let runCommands: ReadonlyArray<ReadonlyArray<string>> = (yield* config).run;

      const runner = yield* JO.activate(state, ports);
      // Made once for this instance: what tells a new one from the last.
      const instance = crypto.randomUUID();
      job = runner.job;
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
              runCommands = c.run;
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
        evict: () =>
          Effect.sync(() => (native as unknown as { abort: (r: string) => void }).abort("evicted")),
        alarm: () => runner.alarm,
      } satisfies PlatformShape;
    }).pipe(Effect.orDie);
  }),
) {}
