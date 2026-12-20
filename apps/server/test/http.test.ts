import { createHmac } from "node:crypto";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { QueueStatus } from "@mergeloop/api/dev";
import { RoutesApi } from "@mergeloop/api/routes";
import { type Caller, CurrentCaller } from "@mergeloop/auth";
import {
  Limiter,
  ModelProviders,
  OWN_CACHE_CONTROL,
  Owners,
  prefixes,
  ROUTER_CONFIG,
  type Write,
} from "@mergeloop/handlers";
import type { ProbeReport } from "@mergeloop/store/probe";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Http from "alchemy/Http";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { ApiLive } from "../src/Http.ts";
import { webhookServices } from "../src/Mount.ts";
import { publicUrlAtRuntime, publicUrlForStack } from "../src/PublicUrl.ts";
import { TICK_AFTER_MS } from "../src/RepoQueue.ts";
import { RepoQueues } from "../src/RepoQueues.ts";
import {
  bindingsAtRuntime,
  bindingsForStack,
  DEV_SECRET_KEY,
  instanceDefaultsForStack,
  secretKeyAtRuntime,
  secretKeyForStack,
  setupTokenForStack,
} from "../src/Secrets.ts";
import { handlerServices, pullStatusOver } from "../src/Services.ts";
import { Workspaces } from "../src/Workspaces.ts";

// The router the Worker serves, over in-memory services: no Worker, no D1, no Durable Object.

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

/** The workspace stores on SQLite in memory, migrated, as D1 holds them. */
const stores = primaryServices.pipe(
  Layer.provideMerge(Layer.effectDiscard(migrate)),
  Layer.provideMerge(Batch.sqlite),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const serve = (
  options: {
    readonly devRoutes?: boolean;
    readonly workspaces?: Layer.Layer<Workspaces>;
    readonly queues?: Layer.Layer<RepoQueues>;
    /** The Worker's bindings, as `Config` reads them. */
    readonly env?: Record<string, string>;
    /** Routes beside the app's, on the same router. */
    readonly routes?: Layer.Layer<never, never, HttpRouter.HttpRouter>;
  } = {},
) => {
  const services = webhookServices.pipe(
    Layer.provideMerge(pullStatusOver("https://mergeloop.test")),
    Layer.provideMerge(
      Layer.mergeAll(
        handlerServices({
          publicUrl: "https://mergeloop.test",
          secretKey: Redacted.make(KEY),
          limiter: Limiter.memory(),
        }),
        options.workspaces ?? Workspaces.layerMemory(3),
        Layer.merge(RepoQueues.lanes, RepoQueues.wake).pipe(
          Layer.provideMerge(options.queues ?? RepoQueues.layerMemory),
        ),
      ),
    ),
    Layer.provideMerge(Layer.fresh(stores)),
    Layer.provide(
      options.env === undefined
        ? Layer.empty
        : ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.env })),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.mergeAll(
      ApiLive({ devRoutes: options.devRoutes ?? false }),
      options.routes ?? Layer.empty,
    ).pipe(Layer.provide(services), Layer.provide(Http.Platform)),
    { routerConfig: ROUTER_CONFIG },
  );
  disposers.push(dispose);
  return (path: string, method = "GET", init: RequestInit = {}) =>
    handler(new Request(`http://test${path}`, { method, ...init }));
};

const json = async (response: Response) => ({
  status: response.status,
  body: response.status === 200 ? await response.json() : undefined,
});

const status = async (response: Response) => {
  expect(response.status).toBe(200);
  return Schema.decodeUnknownSync(QueueStatus)(await response.json());
};

const queue = "/api/dev/repos/42/queue";
const wake = "/api/dev/repos/42/wake";
const storeProbe = "/api/dev/store-probe";

const measured = (max: number) => ({ max, capped: false, refusal: "why" });

/** Queues whose probe answers `report`; the rest unavailable. */
const probing = (report: ProbeReport) =>
  Layer.succeed(
    RepoQueues,
    RepoQueues.of({
      wake: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      probe: Effect.succeed(report),
      deliver: () => Effect.die("unused"),
      notice: () => Effect.die("unused"),
      door: () => Effect.die("unused"),
      lanes: () => Effect.die("unused"),
      read: () => Effect.die("unused"),
      events: () => Effect.die("unused"),
      need: () => Effect.die("unused"),
      review: () => Effect.die("unused"),
      retryForAuthor: () => Effect.die("unused"),
      retryPostForAuthor: () => Effect.die("unused"),
      dev: () => Effect.die("unused") as never,
      start: () => Effect.die("unused"),
      startCursor: Effect.die("unused"),
      setStartCursor: () => Effect.die("unused"),
    }),
  );

describe("system", () => {
  it("health reports the version and the workspace count", async () => {
    const res = await json(await serve()("/api/health"));
    expect(res).toEqual({ status: 200, body: { version: pkg.version, workspaces: 3 } });
  });

  it("health answers 503 when the store is unavailable", async () => {
    const res = await serve({ workspaces: Workspaces.layerUnavailable })("/api/health");
    expect(res.status).toBe(503);
  });
});

describe("the public URL", () => {
  const run = <A, E>(effect: Effect.Effect<A, E>, env: Record<string, string>) =>
    Effect.runSync(
      Effect.result(
        effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
      ),
    );

  it("is MERGELOOP_PUBLIC_URL without its trailing slashes", () => {
    const set = { MERGELOOP_PUBLIC_URL: "https://mergeloop.ai//" };
    expect(run(publicUrlForStack(false), set)).toEqual(Result.succeed("https://mergeloop.ai"));
    expect(run(publicUrlAtRuntime, set)).toEqual(Result.succeed("https://mergeloop.ai"));
  });

  it("is a URL MergeLoop can be reached at: http or https, https outside dev", () => {
    for (const bad of ["///", "   ", "mergeloop.ai", "ftp://mergeloop.ai", "javascript:alert(1)"]) {
      for (const effect of [publicUrlForStack(true), publicUrlForStack(false)]) {
        const result = run(effect, { MERGELOOP_PUBLIC_URL: bad });
        expect([bad, Result.isFailure(result)]).toEqual([bad, true]);
      }
    }
    const http = { MERGELOOP_PUBLIC_URL: "http://mergeloop.example" };
    expect(Result.isFailure(run(publicUrlForStack(false), http))).toBe(true);
    expect(Result.isFailure(run(publicUrlAtRuntime, http))).toBe(true);
    expect(run(publicUrlForStack(true), http)).toEqual(Result.succeed("http://mergeloop.example"));
    // Running, a dev stack is one that bound its dev routes.
    expect(run(publicUrlAtRuntime, { ...http, MERGELOOP_DEV_ROUTES: "true" })).toEqual(
      Result.succeed("http://mergeloop.example"),
    );
  });

  it("defaults to localhost on a dev stack alone", () => {
    expect(run(publicUrlForStack(true), {})).toEqual(Result.succeed("http://localhost:8080"));
  });

  it("unset outside dev, stops the plan and the Worker, saying what to set", () => {
    for (const effect of [publicUrlForStack(false), publicUrlAtRuntime]) {
      const result = run(effect, {});
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("ConfigError");
        expect(result.failure.message).toContain("MERGELOOP_PUBLIC_URL is not set");
      }
    }
  });
});

describe("the secrets", () => {
  const run = <A, E>(effect: Effect.Effect<A, E>, env: Record<string, string>) =>
    Effect.runSync(
      Effect.result(
        effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
      ),
    );
  const value = <E>(r: Result.Result<Redacted.Redacted<string>, E>) =>
    Result.map(r, Redacted.value);

  it("bind the deployer's master key, and read it back running", () => {
    const set = { MERGELOOP_SECRET_KEY: KEY };
    expect(value(run(secretKeyForStack(false), set))).toEqual(Result.succeed(KEY));
    expect(value(run(secretKeyAtRuntime, set))).toEqual(Result.succeed(KEY));
  });

  it("refuse the dev stack's own key to anything but a dev stack, even given outright", () => {
    const given = { MERGELOOP_SECRET_KEY: DEV_SECRET_KEY };
    expect(Result.isFailure(run(secretKeyForStack(false), given))).toBe(true);
    expect(Result.isFailure(run(secretKeyAtRuntime, given))).toBe(true);
    expect(value(run(secretKeyForStack(true), given))).toEqual(Result.succeed(DEV_SECRET_KEY));
    expect(value(run(secretKeyAtRuntime, { ...given, MERGELOOP_DEV_ROUTES: "true" }))).toEqual(
      Result.succeed(DEV_SECRET_KEY),
    );
  });

  it("give a dev stack a key of its own, and nothing else one", () => {
    expect(value(run(secretKeyForStack(true), {}))).toEqual(Result.succeed(DEV_SECRET_KEY));
    for (const effect of [secretKeyForStack(false), secretKeyAtRuntime]) {
      const result = run(effect, {});
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.message).toContain("MERGELOOP_SECRET_KEY is not set");
      }
    }
  });

  it("bind a setup token only when the deployer set one, and the repo defaults as given", () => {
    const token = "a-setup-token-of-thirty-two-chars-or-more";
    const bound = run(setupTokenForStack, { MERGELOOP_SETUP_TOKEN: token });
    expect(Result.map(bound, Option.map(Redacted.value))).toEqual(
      Result.succeed(Option.some(token)),
    );
    expect(run(setupTokenForStack, {})).toEqual(Result.succeed(Option.none()));
    expect(run(instanceDefaultsForStack, { MERGELOOP_MODEL: "m", OTHER: "x" })).toEqual(
      Result.succeed({ MERGELOOP_MODEL: "m" }),
    );
  });

  it("stop the Worker on a master key that does not parse, naming the binding alone", async () => {
    const services = handlerServices({
      publicUrl: "https://mergeloop.test",
      secretKey: Redacted.make("not-a-key"),
      limiter: Limiter.memory(),
    }).pipe(Layer.provideMerge(Layer.fresh(stores)));
    const exit = await Effect.runPromiseExit(Layer.build(services).pipe(Effect.scoped));
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("MERGELOOP_SECRET_KEY");
    expect(String(exit)).not.toContain("not-a-key");
  });
});

describe("the Worker's wiring", () => {
  const run = <A, E>(effect: Effect.Effect<A, E>, env: Record<string, string>) =>
    Effect.runSync(
      Effect.result(
        effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
      ),
    );

  it("binds the dev routes' switch always, false on a deploy, and the secrets as secrets", () => {
    const deploy = run(bindingsForStack(false), {
      MERGELOOP_PUBLIC_URL: "https://mergeloop.ai",
      MERGELOOP_SECRET_KEY: KEY,
      MERGELOOP_SETUP_TOKEN: "a-setup-token-of-thirty-two-chars-or-more",
      MERGELOOP_EFFORT: "high",
    });
    if (Result.isFailure(deploy)) throw new Error(String(deploy.failure));
    const b = deploy.success;
    expect(b.MERGELOOP_DEV_ROUTES).toBe("false");
    expect(b.MERGELOOP_PUBLIC_URL).toBe("https://mergeloop.ai");
    expect(Redacted.isRedacted(b.MERGELOOP_SECRET_KEY)).toBe(true);
    expect(Redacted.isRedacted(b.MERGELOOP_SETUP_TOKEN)).toBe(true);
    expect(b.MERGELOOP_EFFORT).toBe("high");
    const dev = run(bindingsForStack(true), {});
    if (Result.isFailure(dev)) throw new Error(String(dev.failure));
    expect(dev.success.MERGELOOP_DEV_ROUTES).toBe("true");
    expect("MERGELOOP_SETUP_TOKEN" in dev.success).toBe(false);
  });

  it("binds the queues' switch off on a deploy unless its deployer set it to true, and on in a dev stack", () => {
    const deploy = {
      MERGELOOP_PUBLIC_URL: "https://mergeloop.ai",
      MERGELOOP_SECRET_KEY: KEY,
    };
    const queue = (dev: boolean, env: Record<string, string>) => {
      const b = run(bindingsForStack(dev), env);
      if (Result.isFailure(b)) throw new Error(String(b.failure));
      return b.success.MERGELOOP_QUEUE;
    };
    expect(queue(false, deploy)).toBe("false");
    expect(queue(false, { ...deploy, MERGELOOP_QUEUE: "yes" })).toBe("false");
    expect(queue(false, { ...deploy, MERGELOOP_QUEUE: "true" })).toBe("true");
    expect(queue(true, {})).toBe("true");
  });

  it("binds the test's fakes only into a dev stack, never a deploy, whatever its deployer set", () => {
    const seams = (dev: boolean, env: Record<string, string>) => {
      const b = run(bindingsForStack(dev), env);
      if (Result.isFailure(b)) throw new Error(String(b.failure));
      return b.success.MERGELOOP_DEV_SEAMS;
    };
    const given = { MERGELOOP_DEV_SEAMS: "http://127.0.0.1:9/" };
    const deploy = { MERGELOOP_PUBLIC_URL: "https://mergeloop.ai", MERGELOOP_SECRET_KEY: KEY };
    expect(seams(false, { ...deploy, ...given })).toBe("");
    expect(seams(true, given)).toBe("http://127.0.0.1:9/");
    expect(seams(true, {})).toBe("");
  });

  it("reads its bindings running with dev as the plan bound it: a dev stack's pass, a deploy's are held", () => {
    const devStack = {
      MERGELOOP_DEV_ROUTES: "true",
      MERGELOOP_PUBLIC_URL: "http://localhost:8080",
      MERGELOOP_SECRET_KEY: DEV_SECRET_KEY,
    };
    expect(Result.isSuccess(run(bindingsAtRuntime, devStack))).toBe(true);
    expect(
      Result.isFailure(run(bindingsAtRuntime, { ...devStack, MERGELOOP_DEV_ROUTES: "false" })),
    ).toBe(true);
  });

  it("keeps the key a dev stack's deployer supplied, over its own", () => {
    const given = run(secretKeyForStack(true), { MERGELOOP_SECRET_KEY: KEY });
    expect(Result.map(given, Redacted.value)).toEqual(Result.succeed(KEY));
  });

  it("reads the setup token running: the right one unlocks setup", async () => {
    const token = "a-setup-token-of-thirty-two-chars-or-more";
    const post = serve({ env: { MERGELOOP_SETUP_TOKEN: token } });
    const unlock = (t: string) =>
      post("/api/setup/unlock", "POST", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: t }),
      });
    expect((await unlock("not it")).status).toBe(403);
    const right = await unlock(token);
    expect(right.status).toBe(204);
    expect(right.headers.getSetCookie()[0]).toMatch(/^mp_session=/);
    expect(
      (
        await serve()("/api/setup/unlock", "POST", {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        })
      ).status,
    ).toBe(409);
  });

  const STRIPE = {
    MERGELOOP_STRIPE_SECRET_KEY: "sk_test_PLANTED0stripe0key",
    MERGELOOP_STRIPE_WEBHOOK_SECRET: "whsec_PLANTED0stripe0webhook",
    MERGELOOP_STRIPE_PRICE: "price_1",
  };

  it("binds Stripe's three when all are set, as secrets but the price; none when none", () => {
    const base = { MERGELOOP_PUBLIC_URL: "https://mergeloop.ai", MERGELOOP_SECRET_KEY: KEY };
    const on = run(bindingsForStack(false), { ...base, ...STRIPE });
    if (Result.isFailure(on)) throw new Error(String(on.failure));
    expect(Redacted.isRedacted(on.success.MERGELOOP_STRIPE_SECRET_KEY)).toBe(true);
    expect(Redacted.isRedacted(on.success.MERGELOOP_STRIPE_WEBHOOK_SECRET)).toBe(true);
    expect(on.success.MERGELOOP_STRIPE_PRICE).toBe("price_1");
    const off = run(bindingsForStack(false), base);
    if (Result.isFailure(off)) throw new Error(String(off.failure));
    expect(Object.keys(off.success).filter((k) => k.includes("STRIPE"))).toEqual([]);
    // Some but not all: the deploy stops, as the Rust's start does.
    const { MERGELOOP_STRIPE_PRICE: _, ...two } = STRIPE;
    const partial = run(bindingsForStack(false), { ...base, ...two });
    expect(Result.isFailure(partial)).toBe(true);
    if (Result.isFailure(partial))
      expect(String(partial.failure)).toContain("MERGELOOP_STRIPE_PRICE");
  });

  it("serves billing only when Stripe's bindings turn it on", async () => {
    const hook = (env?: Record<string, string>) =>
      (env === undefined ? serve() : serve({ env }))("/webhooks/stripe", "POST", {
        headers: { "stripe-signature": "t=1,v1=00" },
        body: "{}",
      });
    const off = await hook();
    expect([off.status, await off.text()]).toEqual([404, "billing is off"]);
    // On: the signature is checked, with no call to Stripe, and a signed event of no
    // subscription is taken, still with none.
    const on = await hook(STRIPE);
    expect([on.status, await on.text()]).toEqual([401, "bad signature"]);
    const body = JSON.stringify({ type: "invoice.paid", data: { object: { id: "in_1" } } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", STRIPE.MERGELOOP_STRIPE_WEBHOOK_SECRET)
      .update(`${t}.${body}`)
      .digest("hex");
    const signed = await serve({ env: STRIPE })("/webhooks/stripe", "POST", {
      headers: { "stripe-signature": `t=${t},v1=${v1}` },
      body,
    });
    expect(signed.status).toBe(204);
  });

  // The Rust's session: `pricing: state.billing.is_some().then(PricingView::new)`. Without it a
  // client that reads the plan from the session, as the landing page does, shows none.
  it("names the plan in the session exactly when billing is on", async () => {
    const pricing = async (env?: Record<string, string>) => {
      const res = await (env === undefined ? serve() : serve({ env }))("/api/session");
      expect(res.status).toBe(200);
      return ((await res.json()) as { pricing: unknown }).pricing;
    };
    expect(await pricing()).toBeNull();
    expect(await pricing(STRIPE)).toEqual({
      price_usd: 15,
      trial_days: 14,
      fair_use_prs: 100,
      fair_use_jobs: 50,
    });
  });

  it("binds the model providers through fetch: nothing is called until a route asks", async () => {
    const sent: Array<string> = [];
    const real = globalThis.fetch;
    // No request leaves the test: every one is kept and answered here.
    globalThis.fetch = (async (input: Request | string | URL) => {
      sent.push(input instanceof Request ? input.url : String(input));
      return new Response(JSON.stringify({ device_auth_id: "d", user_code: "U" }), {
        status: 200,
      });
    }) as typeof fetch;
    try {
      const providers = await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(
            Layer.build(
              handlerServices({
                publicUrl: "https://mergeloop.test",
                secretKey: Redacted.make(KEY),
                limiter: Limiter.memory(),
              }).pipe(Layer.provideMerge(Layer.fresh(stores))),
            ),
            (context) => Effect.succeed(Context.get(context, ModelProviders)),
          ),
        ),
      );
      expect(sent).toEqual([]);
      const device = await Effect.runPromise(providers.startChatGpt);
      expect(device.user_code).toBe("U");
      expect(sent).toEqual(["https://auth.openai.com/api/accounts/deviceauth/usercode"]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("the Worker mounts every route", () => {
  it("answers each route behind a caller as the Rust does without one: sign in first", async () => {
    const get = serve();
    for (const [path, method] of [
      ["/api/v1/repos/o/r/pulls/7", "GET"],
      ["/api/v1/repos/o/r/pulls?numbers=1", "GET"],
      ["/api/w/1/lanes", "GET"],
      ["/api/w/1/repos/o/r/pulls/7/queue", "PUT"],
      ["/api/w/1/billing/seats/ana", "DELETE"],
    ] as const) {
      const res = await get(path, method);
      expect([res.status, await res.text()], path).toEqual([401, "sign in first"]);
    }
  });

  it("answers the session from D1: a fresh deployment needs setup", async () => {
    const res = await serve()("/api/session");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "needs_setup",
      setup_unlocked: false,
      user: null,
      app: null,
      workspaces: [],
      analytics: null,
      pricing: null,
    });
  });

  it("answers a workspace's settings to no one: sign in first", async () => {
    const res = await serve()("/api/w/1/settings");
    expect([res.status, await res.text()]).toEqual([401, "sign in first"]);
  });

  it("lets no cache keep what is private, however the router reads the path", async () => {
    for (const path of ["/api/w/1/lanes", "/api/session", "/auth/login", "/setup/installed"]) {
      for (const spelt of [path, `/${path}`, path.toUpperCase(), `${path};x=1`]) {
        const res = await serve()(spelt);
        expect([spelt, res.headers.get("cache-control")]).toEqual([spelt, "no-store"]);
      }
    }
  });

  // Every answer under the server's prefixes is `no-store` unless its route is written down to set
  // its own (`OWN_CACHE_CONTROL`). The Rust sets it on its consent and token answers alone: differs
  // on purpose. Here each route of `RoutesApi` as no one asks it; the handlers' walk asks each as
  // every kind of caller.
  it("lets no cache keep any route's answer, but as its route is written down to set", async () => {
    const PARAMS: Record<string, string> = {
      id: "1",
      owner: "o",
      name: "r",
      number: "7",
      build: "1",
      login: "ana",
      provider: "anthropic",
    };
    const get = serve();
    const seen: Array<string> = [];
    const kept: Array<string> = [];
    for (const [group, g] of Object.entries(
      RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>,
    )) {
      for (const e of Object.values(g.endpoints) as Array<HttpApiEndpoint.Top>) {
        const path = e.path.replace(/:(\w+)/g, (_, p: string) => PARAMS[p] ?? "1");
        const res = await get(
          path,
          e.method,
          e.method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: "{}" },
        );
        const route = `${group}.${e.name}`;
        const set = res.headers.get("cache-control");
        seen.push(`${res.status}`);
        const written = OWN_CACHE_CONTROL.some(
          (o) => o.route === route && o.statuses.includes(res.status) && o.sets === set,
        );
        if (set !== "no-store" && !written) kept.push(`${e.method} ${path} ${res.status}: ${set}`);
      }
    }
    expect(kept).toEqual([]);
    expect(seen.length).toBeGreaterThan(60);
    // Answers of many kinds, not one refusal: the health, the changelog, sign-in's redirect.
    for (const status of ["200", "303", "401", "404", "405"]) expect(seen).toContain(status);
  });

  it("keeps what a route under the server's prefixes sets itself; leaves the rest alone", async () => {
    const get = serve({
      routes: Layer.mergeAll(
        HttpRouter.add(
          "GET",
          "/api/zz-kept",
          HttpServerResponse.text("kept", { headers: { "cache-control": "public, max-age=60" } }),
        ),
        HttpRouter.add("GET", "/api/zz-plain", HttpServerResponse.text("plain")),
        HttpRouter.add("GET", "/zz-not-ours", HttpServerResponse.text("not ours")),
      ),
    });
    const cacheOf = async (path: string) => (await get(path)).headers.get("cache-control");
    expect(await cacheOf("/api/zz-kept")).toBe("public, max-age=60");
    expect(await cacheOf("/api/zz-plain")).toBe("no-store");
    expect(await cacheOf("/zz-not-ours")).toBeNull();
  });

  it("writes down only `/api/v1`'s 200 and 304 as answers a cache may keep", () => {
    expect(OWN_CACHE_CONTROL.map((o) => [o.route, o.statuses, o.sets])).toEqual([
      ["v1.pull", [200, 304], "private, no-cache"],
      ["v1.pulls", [200, 304], "private, no-cache"],
    ]);
  });

  // Every route but the changelog's that is not ported yet wants a caller first, and a caller
  // needs GitHub: MCP's protocol test (`packages/mcp`) shows the 501 itself.
  it("mounts a route whose handler is not ported yet behind its caller", async () => {
    const res = await serve()("/api/w/1/builds");
    expect(res.status).toBe(401);
  });

  it("answers the changelog's newest entries to anyone", async () => {
    const res = await serve()("/api/changelog");
    expect(res.status).toBe(200);
    const shown = (await res.json()) as Array<{ slug: string; kind: string }>;
    expect(shown).toHaveLength(20);
    expect(Object.keys(shown[0] ?? {})).toEqual(["slug", "title", "kind"]);
  });

  it("points an MCP client at the sign-in", async () => {
    // A bearer that is neither a session nor a GitHub token: refused before GitHub is asked.
    const res = await serve()("/mcp", "POST", {
      headers: { "content-type": "application/json", authorization: "Bearer nope" },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mergeloop.test/.well-known/oauth-protected-resource/mcp"',
    );
    expect((await serve()("/mcp")).status).toBe(405);
  });
});

// `prefixes` builds its table with the router's options (`ROUTER_CONFIG`), which the Worker gives
// its router and this test's router is given too. A route beside the app's, on its router, is found
// for a spelling exactly when `prefixes` reads that spelling as under the route's prefix: were the
// two given different options, or read a path differently with the same, this fails.
describe("the router's reading of a path", () => {
  it("is the one `prefixes` has, spelling by spelling", async () => {
    const probe = Layer.mergeAll(
      HttpRouter.add("GET", "/zz", HttpServerResponse.text("probe")),
      HttpRouter.add("GET", "/zz/*", HttpServerResponse.text("probe")),
    );
    const get = serve({ routes: probe });
    const under = prefixes(["zz"]);
    const read: Array<[string, boolean, boolean]> = [];
    for (const path of [
      "/zz",
      "/zz/x",
      "/ZZ/x",
      "/Zz",
      "//zz/x",
      "/zz//x",
      "/zz/",
      "/zz/x/",
      "/%7Az/x",
      "/z%7a",
      "/zz;v=1",
      "/zz;v=1/x",
      "/zz?x=1",
      "/zzx",
      "/x/zz",
      "/z",
    ]) {
      const res = await get(path);
      read.push([path, (await res.text()) === "probe", under(path)]);
    }
    expect(read.filter(([, found, owned]) => found !== owned)).toEqual([]);
    // Both found and not found among them.
    expect(new Set(read.map(([, found]) => found))).toEqual(new Set([true, false]));
    // The one wider on purpose: an escaped `/`, which the router keeps in its segment so no route
    // under the prefix takes it, `prefixes` counts as under it, as its decoded path is.
    for (const path of ["/zz%2Fx", "/zz%2fx"]) {
      expect([path, (await (await get(path)).text()) === "probe", under(path)]).toEqual([
        path,
        false,
        true,
      ]);
    }
  });
});

describe("dev routes", () => {
  it("are not served by the production composition", async () => {
    const get = serve();
    expect((await get(queue)).status).toBe(404);
    expect((await get(wake, "POST")).status).toBe(404);
    expect((await get(storeProbe, "POST")).status).toBe(404);
    expect((await get("/api/dev/repos/42/door")).status).toBe(404);
    expect((await get("/api/dev/webhook-secret", "POST")).status).toBe(404);
  });

  it("set the dev App's webhook secret, and take it away", async () => {
    const get = serve({ devRoutes: true });
    const set = (secret: string | null) =>
      get("/api/dev/webhook-secret", "POST", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret }),
      });
    const app = async () => ((await (await get("/api/session")).json()) as { app: unknown }).app;
    expect(await app()).toBe(null);
    expect((await set("hush")).status).toBe(204);
    expect(await app()).not.toBe(null);
    expect((await set(null)).status).toBe(204);
    expect(await app()).toBe(null);
  });

  it("serve the door's read on a dev stack: an object out of reach is a 503", async () => {
    const get = serve({ devRoutes: true });
    expect((await get("/api/dev/repos/42/door")).status).toBe(503);
    expect((await get("/api/dev/repos/x/door")).status).toBe(400);
  });

  it("wake records the time on the repo's own queue", async () => {
    const get = serve({ devRoutes: true });
    const before = await json(await get(queue));
    expect(before).toEqual({
      status: 200,
      body: { key: "repo:42", woke_at: null, alarm_at: null, ticks: 0 },
    });

    const woken = await status(await get(wake, "POST"));
    expect(woken.alarm_at).toBe((woken.woke_at ?? 0) + TICK_AFTER_MS);

    const other = await json(await get("/api/dev/repos/43/queue"));
    expect(other.body).toMatchObject({ key: "repo:43", woke_at: null });
  });

  it("a later wake keeps the earlier pending alarm", async () => {
    const get = serve({ devRoutes: true });
    const first = await status(await get(wake, "POST"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await status(await get(wake, "POST"));
    expect(second.woke_at).toBeGreaterThan(first.woke_at ?? 0);
    expect(second.alarm_at).toBe(first.alarm_at);
  });

  it("refuses what is no repository id", async () => {
    const get = serve({ devRoutes: true });
    // Digits only, from 1: `+1` and `1` would name one object, and no repository has id 0.
    for (const id of ["0", "+1", "-1", "1.5", "a%2Fb", "9007199254740992"]) {
      expect([id, (await get(`/api/dev/repos/${id}/queue`)).status]).toEqual([id, 400]);
      expect([id, (await get(`/api/dev/repos/${id}/door`)).status]).toEqual([id, 400]);
    }
    expect((await get("/api/dev/repos/1/queue")).status).toBe(200);
  });

  it("answer 503 when the queue actor is unavailable", async () => {
    const get = serve({ devRoutes: true, queues: RepoQueues.layerUnavailable });
    expect((await get(queue)).status).toBe(503);
    expect((await get(wake, "POST")).status).toBe(503);
    expect((await get(storeProbe, "POST")).status).toBe(503);
  });

  it("store probe answers the report in the API's names", async () => {
    const get = serve({
      devRoutes: true,
      queues: probing({
        checks: [{ name: "c", ok: true, detail: "d" }],
        limits: {
          value: measured(1),
          row: measured(2),
          boundParameters: measured(3),
          statement: measured(4),
          statement100KiB: true,
          storeRowLimit: 5,
        },
      }),
    });
    expect(await json(await get(storeProbe, "POST"))).toEqual({
      status: 200,
      body: {
        checks: [{ name: "c", ok: true, detail: "d" }],
        limits: {
          value: measured(1),
          row: measured(2),
          bound_parameters: measured(3),
          statement: measured(4),
          statement_100kib: true,
          store_row_limit: 5,
        },
      },
    });
    expect((await get(storeProbe)).status).toBe(404);
  });
});

describe("the owner rule", () => {
  // A signed-in user of workspace 1, as the caller's check would find them.
  const caller = {
    _tag: "User",
    signedIn: { login: "ada", userId: 7001 },
    workspace: (id: number) => Effect.succeed(id),
    user: Effect.die("unused"),
    githubToken: Effect.succeed(Redacted.make("ghu_x")),
  } as unknown as Caller;

  /** GitHub as the caller meets it: installation 1 on `o`, which approved; `role` theirs. */
  const github = (role: "admin" | "member") =>
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              request.url.includes("/user/installations")
                ? JSON.stringify({
                    total_count: 1,
                    installations: [
                      {
                        id: 1,
                        account: { login: "o", id: 9001, type: "Organization" },
                        permissions: { metadata: "read", members: "read" },
                      },
                    ],
                  })
                : request.url.includes("/user/memberships/orgs/o")
                  ? JSON.stringify({
                      state: "active",
                      role,
                      organization: { login: "o", id: 9001 },
                    })
                  : "{}",
              { status: request.url.includes("api.github.com/user") ? 200 : 404 },
            ),
          ),
        ),
      ),
    );

  const write = (limiter: Layer.Layer<Limiter>, role: "admin" | "member", route: Write) =>
    Effect.runPromiseExit(
      Effect.gen(function* () {
        const owners = yield* Owners;
        return yield* owners.write(1, route).pipe(Effect.provideService(CurrentCaller, caller));
      }).pipe(
        Effect.provide(
          handlerServices({
            publicUrl: "https://mergeloop.test",
            secretKey: Redacted.make(KEY),
            limiter,
            http: github(role),
          }).pipe(Layer.provideMerge(Layer.fresh(stores))),
        ),
        Effect.scoped,
      ),
    );

  it("is wired: a member of an organization that approved is refused, an owner writes", async () => {
    const member = await write(Limiter.memory(), "member", "settings.deleteApiKey");
    // A rule wired as a no-op would answer the workspace.
    expect(Exit.isFailure(member) && String(Cause.squash(member.cause))).toContain("Only an owner");
    expect(await write(Limiter.memory(), "admin", "settings.deleteApiKey")).toEqual(
      Exit.succeed(1),
    );
  });

  it("counts a write with the limiter the Worker passes: past it, 429", async () => {
    const spent = Layer.succeed(
      Limiter,
      Limiter.of({ take: (policy) => Effect.succeed(policy !== "writes") }),
    );
    const exit = await write(spent, "admin", "settings.setApiKey");
    expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain("too many changes");
    // A write that calls nothing shared is not counted.
    expect(await write(spent, "admin", "settings.deleteApiKey")).toEqual(Exit.succeed(1));
  });
});
