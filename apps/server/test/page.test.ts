// The dashboard's page through the Worker's whole router, over in-memory services and assets
// that answer as the deploy's `ASSETS` binding does, with the dashboard's own `index.html`: a
// person opening the Worker's URL, or a client route of it, gets the page, the server's own
// address filled in. The Rust's `ui::serve` tests by name, and where this differs on purpose.
import { readFileSync } from "node:fs";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Limiter } from "@mergeloop/handlers";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Http from "alchemy/Http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterEach, describe, expect, it } from "vitest";
import { ApiLive } from "../src/Http.ts";
import { webhookServices } from "../src/Mount.ts";
import { type AssetFetcher, NOT_BUILT, PLACEHOLDER, Site } from "../src/Page.ts";
import { RepoQueues } from "../src/RepoQueues.ts";
import { handlerServices } from "../src/Services.ts";
import { Workspaces } from "../src/Workspaces.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const URL_ = "https://mergeloop.test";
/** The dashboard's page as its sources hold it, its placeholders and all. */
const INDEX = readFileSync(new URL("../../../ui/index.html", import.meta.url), "utf8");

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

/** The assets as the binding answers: `index.html` at `/`, and nothing else here. */
const assets = (asked: Array<string>): AssetFetcher => ({
  fetch: async (request) => {
    asked.push(new URL(request.url).pathname);
    return new URL(request.url).pathname === "/"
      ? new Response(INDEX, { headers: { "content-type": "text/html" } })
      : new Response("", { status: 404 });
  },
});

const serve = (fetcher: AssetFetcher | undefined) => {
  const stores = primaryServices.pipe(
    Layer.provideMerge(Layer.effectDiscard(migrate)),
    Layer.provideMerge(Batch.sqlite),
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  const services = webhookServices.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        handlerServices({
          publicUrl: URL_,
          secretKey: Redacted.make(KEY),
          limiter: Limiter.memory(),
        }),
        Workspaces.layerMemory(1),
        RepoQueues.lanes.pipe(Layer.provideMerge(RepoQueues.layerMemory)),
      ),
    ),
    Layer.provideMerge(stores),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    ApiLive({ devRoutes: false }).pipe(
      Layer.provide(services),
      Layer.provide(Layer.succeed(Site, { publicUrl: `${URL_}/`, assets: () => fetcher })),
      Layer.provide(Http.Platform),
    ),
  );
  disposers.push(dispose);
  return (path: string, method = "GET") => handler(new Request(`${URL_}${path}`, { method }));
};

describe("the Worker's URL, and a client route of it", () => {
  it("is the dashboard's page, the server's own address filled in", async () => {
    const asked: Array<string> = [];
    const at = serve(assets(asked));
    for (const path of ["/", "/acme/queue", "/acme/pull/7", "/acme"]) {
      const res = await at(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      const body = await res.text();
      expect(body).toContain(`<link rel="canonical" href="${URL_}/" />`);
      expect(body).not.toContain(PLACEHOLDER);
    }
    expect(new Set(asked)).toEqual(new Set(["/"]));
    // HEAD as GET.
    expect((await at("/acme/queue", "HEAD")).status).toBe(200);
  });

  it("crawlersSeeTheServersOwnAddress: a section yet to come is the page with 404; a missing file is a bare 404", async () => {
    const at = serve(assets([]));
    for (const path of ["/docs/queue", "/compare/queue", "/blog"]) {
      const res = await at(path);
      expect(res.status, path).toBe(404);
      expect(await res.text()).toContain(`${URL_}/`);
    }
    const og = await at("/og.png");
    expect(og.status).toBe(404);
    expect(await og.text()).toBe("");
  });

  it("is the page filled in at /index.html too (unlike the Rust, which served its placeholders)", async () => {
    const res = await serve(assets([]))("/index.html");
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(PLACEHOLDER);
  });

  it("aPostNoRouteTakesIsRefused: a page by any method but GET or HEAD", async () => {
    const at = serve(assets([]));
    for (const path of ["/ada/queue", "/"]) {
      const res = await at(path, "POST");
      expect(res.status, path).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD");
    }
    // A path of the server's own is not found by any method (unlike the Rust's 405 to a POST).
    for (const path of ["/webhooks", "/webhooks/", "/api/nothing"])
      expect((await at(path, "POST")).status, path).toBe(404);
  });

  it("an unknown path of the server's own is a 404, never the dashboard (unlike the Rust's 200)", async () => {
    const at = serve(assets([]));
    for (const path of [
      "/api/w/1/nothing",
      "/api/nothing",
      "/api/",
      "/oauth/nothing",
      "/mcp/x",
      "/webhooks/nothing",
      "/auth/nothing",
      "/setup/nothing",
      "/.well-known/nothing",
    ]) {
      const res = await at(path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get("content-type") ?? "", path).not.toContain("text/html");
    }
    // Its routes answer as ever.
    expect((await at("/api/health")).status).toBe(200);
  });

  it("says the dashboard is not built where the deploy has no assets", async () => {
    const res = await serve(undefined)("/");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_BUILT);
  });
});
