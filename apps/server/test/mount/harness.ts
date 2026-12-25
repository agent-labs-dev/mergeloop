// The world a delivery lands in, for the mount's tests: the Worker's real routes and services over
// SQLite in memory, D1's stores and the vault included, with the repositories' objects simulated
// by the objects' own code (`Delivery.ts`), each on a SQLite of its own held to a Durable
// Object's limits, its alarm a row of that database so it commits and rolls back with the rest.
// What runs after a response is collected, not run, so a test runs it when it chooses.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import type { WebhooksHandlers } from "@mergeloop/api/handlers";
import { rereads } from "@mergeloop/discovery";
import { type BillingServices, fixedAt, Limiter, repoLanes } from "@mergeloop/handlers";
import * as Store from "@mergeloop/store";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import {
  type DoorMessage,
  type DoorMessageEncoded,
  type Rereads,
  sign,
  WebhookSecret,
} from "@mergeloop/webhooks";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Http from "alchemy/Http";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Scope_ from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { type DoorAlarm, type DoorView, deliver, view } from "../../src/Delivery.ts";
import { devApp } from "../../src/DevApi.ts";
import { handlersWith, routesWith } from "../../src/Http.ts";
import { drainAfterDelivery } from "../../src/Mount.ts";
import {
  objectEvents,
  objectNeed,
  objectRead,
  objectRetryForAuthor,
  objectRetryPostForAuthor,
  objectReview,
} from "../../src/RepoQueue.ts";
import { QueueUnavailable, RepoQueues } from "../../src/RepoQueues.ts";
import { handlerServices, pullStatusOver } from "../../src/Services.ts";
import { Background, Drain, logged, WebhooksLive } from "../../src/Webhooks.ts";
import { Workspaces } from "../../src/Workspaces.ts";

export const SECRET = "hush";
/** The instant every request is at: 2026-12-08T12:00:00Z. */
export const T0 = Date.UTC(2026, 11, 8, 12);
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

/** One simulated object: its stores, its alarm, and its SQLite. */
export interface Obj {
  readonly context: Context.Context<
    Store.RepoStore | Store.ReadCache | Store.ReviewStore | Store.Heard | SqlClient.SqlClient
  >;
  readonly store: Store.RepoStore["Service"];
  readonly alarm: DoorAlarm<never>;
  /** What the door handed to the queue, in order. */
  readonly handed: Array<DoorMessage>;
}

/** How an object applies a message: `deliver`, or a wrong way a fixture gives. */
export type Apply = (obj: Obj, message: unknown) => Effect.Effect<unknown, unknown>;

export const applyInTransaction: Apply = (obj, message) =>
  deliver(
    obj.store,
    obj.alarm,
    message,
    (m) => Effect.sync(() => void obj.handed.push(m)),
    Effect.void,
  ).pipe(Effect.provide(obj.context));

/** What a world saw. */
export interface Seen {
  /** Statements run on objects' databases since the last reset. */
  objectStatements: number;
  /** The object statement, counted from 1, at which the object is evicted. */
  crashAt: number;
  /** Statements on D1 that are not reads. */
  d1Writes: number;
  d1Statements: number;
  /** What was handed to run after a response. */
  /** What was handed to run after a response, with how many asks D1 held when it was. */
  background: Array<{
    readonly what: string;
    readonly work: Effect.Effect<void>;
    readonly asksAtStart: number;
  }>;
  /** Calls to the drain after a delivery, when it is the counting one. */
  drains: number;
  /** Messages handed to `RepoQueues.deliver`, by object name. */
  delivered: Array<string>;
  /** Each request posted, held weakly: one still alive once collected is held by something. */
  requests: Array<WeakRef<Request>>;
  /** Each request as the server held it when it reached an object, held weakly. */
  served: Array<WeakRef<object>>;
  /** What was logged: level, message, annotations. */
  logs: Array<{ readonly level: string; readonly message: string; readonly annotations: object }>;
}

export interface Options {
  /** The webhooks' routes: `WebhooksLive` unless a fixture's. */
  readonly webhooks?: Layer.Layer<
    WebhooksHandlers,
    never,
    RepoQueues | Rereads | WebhookSecret | Background | Drain | BillingServices
  >;
  /**
   * The name a delivery's object is found by, as a wrong mount would make it: `repo:<id>`, the
   * test's own writing of the name, unless given.
   */
  readonly nameOf?: (repoId: number, message: DoorMessageEncoded) => string;
  readonly apply?: Apply;
  /** The objects' `Heard`, as a wrong store would keep the facts: the store's unless given. */
  readonly heard?: Layer.Layer<Store.Heard, never, SqlClient.SqlClient>;
  /** The objects cannot be reached. */
  readonly unreachable?: boolean;
  /** The objects never answer. */
  readonly hang?: boolean;
  /** A D1 statement whose text matches never answers, as a stalled D1 does. */
  readonly stall?: RegExp;
  /** The App's credentials, as the vault keeps them: a dev App with `SECRET` unless given. */
  readonly app?: string | null;
  /** The real drain after a delivery, rather than a counting one. */
  readonly realDrain?: boolean;
  /** What the real drain reaches GitHub through: `fetch` unless given. */
  readonly http?: Layer.Layer<HttpClient.HttpClient>;
  /** What runs after the response: collected, not run, unless given. */
  readonly background?: Layer.Layer<Background>;
  /** The drain after a delivery, as given, over the counting or the real one. */
  readonly drain?: Layer.Layer<Drain>;
  /** A wall clock that moves a millisecond each read, from `T0`, rather than one fixed there. */
  readonly ticking?: boolean;
}

const DO_MAX_PARAMETERS = 100;
const DO_MAX_STATEMENT_BYTES = 100_000;

/** A world: the app, its objects and its D1, built once; `reset` empties what a delivery left. */
export const makeWorld = async (options: Options = {}) => {
  const seen: Seen = {
    objectStatements: 0,
    crashAt: Number.POSITIVE_INFINITY,
    d1Writes: 0,
    d1Statements: 0,
    background: [],
    drains: 0,
    delivered: [],
    requests: [],
    served: [],
    logs: [],
  };
  const capture = Logger.make((o) => {
    const message = Array.isArray(o.message) ? o.message.map(String).join(" ") : String(o.message);
    seen.logs.push({
      level: o.logLevel,
      message,
      annotations: o.fiber.getRef(References.CurrentLogAnnotations),
    });
  });
  const objects = new Map<string, Obj>();

  const objectTransformer = (statement: Statement.Statement<unknown>) =>
    Effect.suspend(() => {
      seen.objectStatements++;
      if (seen.objectStatements === seen.crashAt) {
        return Effect.die(new Error("the object is evicted"));
      }
      const [text, params] = statement.compile();
      const bytes = new TextEncoder().encode(text).length;
      return params.length > DO_MAX_PARAMETERS || bytes > DO_MAX_STATEMENT_BYTES
        ? Effect.die(new Error(`a Durable Object refuses ${params.length} parameters: ${text}`))
        : Effect.succeed(statement);
    });

  const makeObject = Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      (options.heard === undefined
        ? Store.layer
        : // The later of the two stands: the fixture's `Heard` over the store's.
          Layer.merge(Store.layer, options.heard)
      ).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
        Layer.provideMerge(Layer.succeed(Statement.CurrentTransformer, objectTransformer)),
      ),
      Scope_.makeUnsafe(),
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* sql`CREATE TABLE test_alarm (id INTEGER PRIMARY KEY CHECK (id = 1), at INTEGER)`;
    const store = Context.get(context, Store.RepoStore);
    const wrapAlarm = <A, E>(e: Effect.Effect<A, E>) =>
      Effect.mapError(e, (cause) => new Store.StoreError({ message: "alarm", cause }));
    const alarm: DoorAlarm<never> = {
      get: wrapAlarm(
        Effect.map(sql<{ at: number }>`SELECT at FROM test_alarm`, (r) => r[0]?.at ?? null),
      ),
      set: (at) =>
        wrapAlarm(
          Effect.asVoid(sql`INSERT INTO test_alarm (id, at) VALUES (1, ${at})
            ON CONFLICT (id) DO UPDATE SET at = excluded.at`),
        ),
    };
    return { context, store, alarm, handed: [] } satisfies Obj;
  }).pipe(Effect.orDie);

  const objectOf = (name: string) =>
    Effect.gen(function* () {
      const kept = objects.get(name);
      if (kept !== undefined) return kept;
      // Making the object's database is not the message's work: no eviction counted there.
      const crashAt = seen.crashAt;
      seen.crashAt = Number.POSITIVE_INFINITY;
      const made = yield* makeObject;
      seen.objectStatements = 0;
      seen.crashAt = crashAt;
      objects.set(name, made);
      return made;
    });

  const apply = options.apply ?? applyInTransaction;
  const unreachable = (name: string) =>
    Effect.fail(new QueueUnavailable({ key: name, cause: "down" }));
  const queues = Layer.succeed(
    RepoQueues,
    RepoQueues.of({
      wake: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      probe: Effect.die("unused"),
      notice: () => Effect.die("unused"),
      start: () => Effect.die("unused"),
      startCursor: Effect.die("unused"),
      setStartCursor: () => Effect.die("unused"),
      deliver: (repoId, message) => {
        const name = options.nameOf?.(repoId, message) ?? `repo:${repoId}`;
        if (options.hang) {
          return Effect.andThen(
            Effect.sync(() => void seen.delivered.push(name)),
            Effect.never,
          );
        }
        return options.unreachable
          ? unreachable(name)
          : Effect.gen(function* () {
              seen.delivered.push(name);
              // The request the delivery came in, as the server holds it, held weakly.
              const served = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
              if (served._tag === "Some") seen.served.push(new WeakRef(served.value.source));
              const obj = yield* objectOf(name);
              return (yield* apply(obj, message)) as never;
            }).pipe(
              Effect.catchCause((cause) => Effect.fail(new QueueUnavailable({ key: name, cause }))),
            );
      },
      door: (repoId) =>
        Effect.gen(function* () {
          const name = `repo:${repoId}`;
          const obj = objects.get(name);
          if (obj === undefined) return yield* Effect.die(`no object ${name}`);
          return yield* view(obj.alarm).pipe(Effect.provide(obj.context), Effect.orDie);
        }),
      dev: () => Effect.die("unused") as never,
      lanes: (repoId, repo) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed([])
          : repoLanes(repo).pipe(Effect.provide(obj.context), Effect.orDie);
      },
      read: (repoId, repo, prs) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed({ lanes: [], exits: [] })
          : objectRead(repoId, repo.toString(), prs).pipe(
              Effect.provide(obj.context),
              Effect.orDie,
            );
      },
      events: (repoId, pr, limit) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed([])
          : objectEvents(repoId, pr, limit).pipe(Effect.provide(obj.context), Effect.orDie);
      },
      need: (repoId, repo, pr, limit) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed({
              read: { lanes: [], exits: [] },
              exit: null,
              events: [],
              enqueued: null,
            })
          : objectNeed(repoId, repo.toString(), pr, limit).pipe(
              Effect.provide(obj.context),
              Effect.orDie,
            );
      },
      review: (repoId, repo, pr, head) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed(Option.none())
          : objectReview(repoId, repo.toString(), pr, Option.getOrNull(head)).pipe(
              Effect.map(Option.fromNullishOr),
              Effect.provide(obj.context),
              Effect.orDie,
            );
      },
      retryForAuthor: (repoId, pr, head, trunk, max) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed(false)
          : objectRetryForAuthor(repoId, pr, head, trunk, max).pipe(
              Effect.provide(obj.context),
              Effect.orDie,
            );
      },
      retryPostForAuthor: (repoId, pr, head, trunk, max) => {
        const obj = objects.get(`repo:${repoId}`);
        return obj === undefined
          ? Effect.succeed("not queued" as const)
          : objectRetryPostForAuthor(repoId, pr, head, trunk, max).pipe(
              Effect.provide(obj.context),
              Effect.orDie,
            );
      },
    }),
  );

  const d1Transformer = (statement: Statement.Statement<unknown>) =>
    Effect.suspend(() => {
      seen.d1Statements++;
      const [text] = statement.compile();
      if (!/^\s*(SELECT|PRAGMA|WITH)/i.test(text)) seen.d1Writes++;
      return options.stall?.test(text) ? Effect.never : Effect.succeed(statement);
    });
  const d1 = primaryServices.pipe(
    Layer.provideMerge(Workspaces.layer),
    Layer.provideMerge(Layer.effectDiscard(migrate)),
    Layer.provideMerge(Batch.sqlite),
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
    Layer.provideMerge(Layer.succeed(Statement.CurrentTransformer, d1Transformer)),
  );

  const background = Layer.effect(
    Background,
    Effect.map(SqlClient.SqlClient, (sql) =>
      Background.of({
        run: (what, work) =>
          sql<{ n: number }>`SELECT count(*) AS n FROM reread_asks`.pipe(
            Effect.orDie,
            Effect.flatMap((rows) =>
              Effect.sync(() => {
                seen.background.push({
                  what,
                  work: logged(what, work),
                  asksAtStart: rows[0]?.n ?? 0,
                });
              }),
            ),
          ),
      }),
    ),
  );
  const drain =
    options.drain !== undefined
      ? options.drain
      : options.realDrain
        ? options.http === undefined
          ? drainAfterDelivery
          : drainAfterDelivery.pipe(Layer.provide(options.http))
        : Layer.succeed(
            Drain,
            Drain.of({
              once: Effect.sync(() => {
                seen.drains++;
              }),
            }),
          );

  const real = Effect.runSync(Clock.clockWith(Effect.succeed));
  let tick = T0;
  const clock: Clock.Clock = options.ticking
    ? {
        ...fixedAt(T0, real),
        currentTimeMillisUnsafe: () => tick++,
        currentTimeMillis: Effect.sync(() => tick++),
        currentTimeNanosUnsafe: () => BigInt(tick++) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(tick++) * 1_000_000n),
      }
    : fixedAt(T0, real);
  const services = Layer.mergeAll(
    rereads,
    WebhookSecret.layerVault,
    options.background ?? background,
    drain,
  ).pipe(
    Layer.provideMerge(pullStatusOver("https://mergeloop.test")),
    Layer.provideMerge(
      Layer.mergeAll(
        handlerServices({
          publicUrl: "https://mergeloop.test",
          secretKey: Redacted.make(KEY),
          limiter: Limiter.memory(),
        }),
        Layer.merge(RepoQueues.lanes, RepoQueues.wake).pipe(Layer.provideMerge(queues)),
      ),
    ),
    Layer.provideMerge(d1),
    Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
    Layer.provideMerge(Logger.layer([capture])),
  );
  const runtime = ManagedRuntime.make(services);
  const context = await runtime.context();
  const { handler, dispose } = HttpRouter.toWebHandler(
    routesWith(handlersWith(options.webhooks ?? WebhooksLive), { devRoutes: false }).pipe(
      Layer.provide(Layer.succeedContext(context)),
      Layer.provide(Http.Platform),
    ),
  );

  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof services>>) =>
    runtime.runPromise(effect);

  const setApp = (json: string | null) =>
    run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        if (json === null) yield* vault.delete(Scope.instance, GITHUB_APP);
        else yield* vault.set(Scope.instance, GITHUB_APP, Redacted.make(json));
      }),
    );
  await setApp(options.app === undefined ? JSON.stringify(devApp(SECRET)) : options.app);

  const reset = async () => {
    objects.clear();
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM reread_asks`;
      }),
    );
    seen.objectStatements = 0;
    seen.crashAt = Number.POSITIVE_INFINITY;
    seen.d1Writes = 0;
    seen.d1Statements = 0;
    seen.background = [];
    seen.drains = 0;
    seen.delivered = [];
    seen.logs = [];
  };

  /** Posts `body` as GitHub does: `event`, `delivery`, and a signature under `secret`. */
  /**
   * Posts `body` as GitHub does: `event`, `delivery`, a signature under `secret`, and its
   * `Content-Length`. `stream` sends those bytes as a stream instead, for a body that comes
   * slowly or not at all; `contentLength: null` leaves the header out.
   */
  const post = async (
    event: string | undefined,
    body: Uint8Array,
    options: {
      readonly delivery?: string;
      readonly signature?: string;
      readonly secret?: string;
      readonly stream?: ReadableStream<Uint8Array>;
      readonly contentLength?: number | null;
    } = {},
  ) => {
    const signature =
      options.signature ??
      (await Effect.runPromise(sign(Redacted.make(options.secret ?? SECRET), body)));
    const headers = new Headers({ "x-hub-signature-256": signature });
    if (event !== undefined) headers.set("x-github-event", event);
    if (options.delivery !== undefined) headers.set("x-github-delivery", options.delivery);
    const length = options.contentLength === undefined ? body.length : options.contentLength;
    if (length !== null) headers.set("content-length", String(length));
    const request = new Request("http://test/webhooks/github", {
      method: "POST",
      headers,
      body: options.stream ?? (body as Uint8Array<ArrayBuffer>),
      ...(options.stream === undefined ? {} : { duplex: "half" }),
    } as RequestInit);
    seen.requests.push(new WeakRef(request));
    const response = await handler(request);
    return { status: response.status, text: await response.text() };
  };

  /** The view of the object named `name`, or `undefined` when there is none. */
  const doorOf = async (name: string): Promise<DoorView | undefined> =>
    objects.has(name)
      ? await run(
          Effect.suspend(() => {
            const obj = objects.get(name) as Obj;
            return view(obj.alarm).pipe(Effect.provide(obj.context), Effect.orDie);
          }),
        )
      : undefined;

  /** D1's asks, as `[installation, repository]`. */
  const asks = () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ installation: number; repository: number }>`SELECT
          installation, repository FROM reread_asks ORDER BY installation, repository`;
        return rows.map((r) => [r.installation, r.repository] as const);
      }),
    );

  return {
    seen,
    objects,
    post,
    reset,
    doorOf,
    asks,
    run,
    setApp,
    handler,
    dispose: async () => {
      await dispose();
      await runtime.dispose();
    },
  };
};

export type World = Awaited<ReturnType<typeof makeWorld>>;
