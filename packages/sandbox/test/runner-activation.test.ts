// The runner object's construction run whole, as the platform runs it at each activation
// (`JobRunnerObject.build`): over a Durable Object's storage kept in `node:sqlite`, a container
// that records what it is asked, and a fake GitHub and slots. A job's run starts its own image;
// the object's alarm, and a new activation of the same storage, register its intercepts again;
// and it answers its job's installation.
import { DatabaseSync } from "node:sqlite";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { fromDurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as JO from "../src/JobRunnerObject.ts";
import { PR, requestOf } from "../src/testing.ts";

/** A Durable Object's storage, as the object's SQLite client and alarm use it, in memory. */
const storageOf = () => {
  const db = new DatabaseSync(":memory:");
  let alarm: number | null = null;
  const empty = { columnNames: [] as Array<string>, raw: () => [][Symbol.iterator]() };
  return {
    sql: {
      exec: (q: string, ...params: Array<unknown>) => {
        const statement = db.prepare(q);
        const columns = statement.columns().map((c) => c.name);
        if (columns.length === 0) {
          statement.run(...(params as Array<never>));
          return empty;
        }
        statement.setReturnArrays(true);
        const rows = statement.all(...(params as Array<never>)) as unknown as Array<Array<unknown>>;
        return { columnNames: columns, raw: () => rows[Symbol.iterator]() };
      },
    },
    transaction: async (f: (txn: { rollback(): void }) => Promise<unknown>) => {
      db.exec("BEGIN");
      let rolledBack = false;
      try {
        const out = await f({
          rollback: () => {
            rolledBack = true;
          },
        });
        db.exec(rolledBack ? "ROLLBACK" : "COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
};

/** The object's one container: each start's image, each intercept registered. */
const containerOf = () => {
  const s = {
    running: false,
    info: null as unknown,
    started: [] as Array<string | undefined>,
    intercepts: 0,
    /** Intercepts still to refuse, as a container's that has not come back yet. */
    refuse: 0,
  };
  const intercept = async () => {
    if (s.refuse > 0) {
      s.refuse--;
      throw new Error("the container cannot be reached");
    }
    s.intercepts++;
  };
  const container = {
    get running() {
      return s.running;
    },
    images: { JobBox: "img-jobbox", Publisher: "img-publisher" },
    start(options: { image?: string; labels?: Record<string, string> }) {
      s.started.push(options.image);
      s.running = true;
      s.info = { image: options.image, labels: options.labels ?? {} };
    },
    async inspect() {
      return s.info;
    },
    async destroy() {
      s.running = false;
      s.info = null;
    },
    signal() {},
    async setInactivityTimeout() {},
    interceptOutboundHttp: intercept,
    interceptOutboundHttps: intercept,
    monitor: () => new Promise<void>(() => {}),
  };
  return { s, container };
};

/** GitHub as the runner reads its PR; every other request a 404, a revoke a 204. */
const github = HttpClient.make((request, url) =>
  Effect.sync(() => {
    const [status, json] = /^\/repositories\/42\/pulls\/5$/.test(url.pathname)
      ? [
          200,
          {
            number: 5,
            title: "t",
            body: null,
            maintainer_can_modify: true,
            base: { repo: { id: 42, full_name: "o/r" } },
            head: { sha: PR.headSha, ref: "feat", repo: { id: 42, full_name: "o/r" } },
          },
        ]
      : request.method === "DELETE"
        ? [204, null]
        : [404, { message: "Not Found" }];
    return HttpClientResponse.fromWeb(
      request,
      new Response(json === null ? null : JSON.stringify(json), { status }),
    );
  }),
);

/** The App's mint: each token granted as asked, good for an hour. */
const app = {
  mint: (_installationId: number, scope?: { repository_ids: Array<number>; permissions: object }) =>
    Effect.succeed({
      token: Redacted.make("fake-scoped-token"),
      expiresAtMs: Date.now() + 3_600_000,
      granted: {
        repositorySelection: "selected",
        repositoryIds: scope?.repository_ids ?? [],
        permissions: { ...scope?.permissions, metadata: "read" },
      },
    }),
};

/** One object's storage and container, and the object activated over them, again at each call. */
const objectOf = () => {
  const storage = storageOf();
  const c = containerOf();
  const native = {
    id: { toString: () => "runner" },
    storage,
    container: c.container,
    exports: { default: () => ({ fetch: async () => new Response(null, { status: 404 }) }) },
    blockConcurrencyWhile: (f: () => Promise<unknown>) => f(),
    waitUntil: () => {},
  };
  // Each its own Effect: an id set on a shared one (`Effect.void`) would be the other's too.
  const image = (id: string) =>
    Object.assign(
      Effect.sync(() => {}),
      { "~alchemy/Id": id },
    );
  const bindings = {
    slots: {
      getByName: () => ({
        acquire: (req: { key: string; attempt: number; acceptedAt: number }) =>
          Effect.succeed({
            _tag: "Acquired",
            lease: { ...req, expiresAt: Date.now() + 3_600_000 },
          }),
        release: () => Effect.succeed(true),
      }),
    },
    app,
    http: github,
    queue: { send: () => Effect.void },
  } as unknown as Parameters<typeof JO.build>[0] extends Effect.Effect<infer B> ? B : never;
  const activate = Effect.gen(function* () {
    const activation = yield* JO.build(Effect.succeed(bindings), {
      jobbox: image("JobBox"),
      publisher: image("Publisher"),
    }).pipe(
      Effect.provideService(Cloudflare.DurableObjectState, fromDurableObjectState(native as never)),
    );
    return yield* activation;
  }).pipe(Effect.provideService(RuntimeContext, {} as never), Effect.scoped);
  return { s: c.s, activate };
};

/** Lets the fibers the object started run. */
const settled = Effect.promise(() => new Promise((r) => setTimeout(r, 30)));

describe("the runner object, activated as the platform activates it", () => {
  it.live("starts a job's run in its own image, and answers its installation", () =>
    Effect.gen(function* () {
      const o = objectOf();
      const object = yield* o.activate;
      expect(yield* object.installation()).toBeUndefined();
      const request = requestOf("fix");
      yield* object.start(request);
      yield* settled;
      expect(o.s.started).toEqual(["img-jobbox"]);
      expect(yield* object.installation()).toBe(request.installationId);
    }),
  );

  it.live("registers its run's intercepts again as it is activated anew, before any alarm", () =>
    Effect.gen(function* () {
      const o = objectOf();
      const object = yield* o.activate;
      yield* object.start(requestOf("fix"));
      yield* settled;
      const atStart = o.s.intercepts;
      expect(atStart).toBeGreaterThan(0);
      // Evicted, and activated again over the same storage.
      yield* o.activate;
      yield* settled;
      expect(o.s.intercepts).toBe(2 * atStart);
      expect(o.s.started).toEqual(["img-jobbox"]);
    }),
  );

  it.live("registers them again at its alarm, after the activation's wake answered nothing", () =>
    Effect.gen(function* () {
      const o = objectOf();
      yield* (yield* o.activate).start(requestOf("fix"));
      yield* settled;
      const atStart = o.s.intercepts;
      // Activated anew while the container cannot be reached: its wake answers unknown.
      o.s.refuse = 1;
      const again = yield* o.activate;
      yield* settled;
      expect(o.s.intercepts).toBeLessThan(2 * atStart);
      const before = o.s.intercepts;
      yield* again.alarm();
      yield* settled;
      expect(o.s.intercepts).toBeGreaterThanOrEqual(before + atStart);
    }),
  );
});
