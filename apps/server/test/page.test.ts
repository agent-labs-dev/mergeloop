// The dashboard's page through the Worker's whole router, over in-memory services and assets
// that answer as the deploy's `ASSETS` binding does, with the dashboard's own `index.html`: a
// person opening the Worker's URL, or a client route of it, gets the page, the server's own
// address filled in. The Rust's `ui::serve` tests by name, and where this differs on purpose.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { RoutesApi } from "@mergeloop/api/routes";
import { Limiter, ROUTER_CONFIG, SERVER_PREFIXES } from "@mergeloop/handlers";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterEach, describe, expect, it } from "vitest";
import { ApiLive } from "../src/Http.ts";
import { webhookServices } from "../src/Mount.ts";
import {
  ASSETS_FAILED,
  type AssetFetcher,
  BAD_TARGET,
  filled,
  NOT_BUILT,
  PLACEHOLDER,
  page,
  RETRY_AFTER,
  SECTIONS,
  Site,
} from "../src/Page.ts";
import { RepoQueues } from "../src/RepoQueues.ts";
import { handlerServices, pullStatusOver } from "../src/Services.ts";
import { Workspaces } from "../src/Workspaces.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const URL_ = "https://mergeloop.test";
/** The dashboard's page as its sources hold it, its placeholders and all. */
const INDEX = readFileSync(new URL("../../../ui/index.html", import.meta.url), "utf8");

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

/** A built file of the dashboard, as Vite writes one under `assets/`, and one of `ui/public`. */
const BUNDLE = "/assets/index-abc123.js";
const PICTURE = "/changelog/you-tab/needs-you.png";
/** What the asset layer sets on a file. */
const FILE_CACHE = "public, max-age=0, must-revalidate";

/**
 * The assets as the deploy binds them (`htmlHandling: "none"`): a path's own file, with its ETag
 * and a 304 to a request that names it, else 404. Never `index.html` for `/`.
 */
const assets = (
  asked: Array<string>,
  methods: Array<string> = [],
  sent: Array<Headers> = [],
): AssetFetcher => ({
  fetch: async (request) => {
    const path = new URL(request.url).pathname;
    asked.push(path);
    methods.push(request.method);
    sent.push(request.headers);
    const files: Record<string, readonly [string, string]> = {
      "/index.html": [INDEX, "text/html"],
      [BUNDLE]: ["console.log(1)", "text/javascript"],
      [PICTURE]: ["png", "image/png"],
    };
    const file = files[path];
    if (file === undefined) return new Response("", { status: 404 });
    const etag = `"${path.length}"`;
    if (request.headers.get("if-none-match") === etag)
      return new Response(null, { status: 304, headers: { etag } });
    return new Response(request.method === "HEAD" ? null : file[0], {
      headers: { "content-type": file[1], etag, "cache-control": FILE_CACHE },
    });
  },
});

const serve = (fetcher: AssetFetcher | undefined) => {
  const stores = primaryServices.pipe(
    Layer.provideMerge(Layer.effectDiscard(migrate)),
    Layer.provideMerge(Batch.sqlite),
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  const services = webhookServices.pipe(
    Layer.provideMerge(pullStatusOver(URL_)),
    Layer.provideMerge(
      Layer.mergeAll(
        handlerServices({
          publicUrl: URL_,
          secretKey: Redacted.make(KEY),
          limiter: Limiter.memory(),
        }),
        Workspaces.layerMemory(1),
        Layer.merge(RepoQueues.lanes, RepoQueues.wake).pipe(
          Layer.provideMerge(RepoQueues.layerMemory),
        ),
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
    { routerConfig: ROUTER_CONFIG },
  );
  disposers.push(dispose);
  return (path: string, method = "GET", headers: Record<string, string> = {}) =>
    handler(new Request(`${URL_}${path}`, { method, headers }));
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
    // Each path asked of the assets as itself first; the page, as its own file.
    expect(asked).toEqual([
      "/index.html",
      "/acme/queue",
      "/index.html",
      "/acme/pull/7",
      "/index.html",
      "/acme",
      "/index.html",
    ]);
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

  it("serves a file of the dashboard at its own path, as the assets answer it", async () => {
    const asked: Array<string> = [];
    const at = serve(assets(asked));
    for (const [path, type] of [
      [BUNDLE, "text/javascript"],
      [PICTURE, "image/png"],
    ] as const) {
      const res = await at(path);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([path, 200, type]);
      const etag = res.headers.get("etag") ?? "";
      expect((await at(path, "GET", { "if-none-match": etag })).status, path).toBe(304);
    }
    // HEAD asked of the assets as HEAD.
    const methods: Array<string> = [];
    const head = await serve(assets([], methods))(BUNDLE, "HEAD");
    expect([head.status, methods]).toEqual([200, ["HEAD"]]);
    // A file's directory, or the file under another name, is not the file.
    expect((await at("/changelog/you-tab")).status).toBe(200);
    expect(await (await at("/assets/index-abc123.JS")).text()).toBe("");
    // The page's file is never served as it is, placeholders and all.
    expect(await (await at("/index.html")).text()).not.toContain(PLACEHOLDER);
    expect(asked.filter((p) => p === "/")).toEqual([]);
  });

  it("serves no file before the server's own paths, nor by a method that writes", async () => {
    const asked: Array<string> = [];
    const at = serve(assets(asked));
    expect((await at(BUNDLE, "POST")).status).toBe(405);
    expect((await at("/api/nothing")).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("says the dashboard is not built where the deploy has no assets", async () => {
    const res = await serve(undefined)("/");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_BUILT);
  });
});

/** What the page handler answers, called itself: status, content type, body. */
const direct = async (target: string, fetcher: AssetFetcher | undefined = assets([])) => {
  const response = await Effect.runPromise(
    page({ publicUrl: URL_, assets: () => fetcher }, { method: "GET", target, headers: {} }),
  );
  const web = HttpServerResponse.toWeb(response);
  return {
    status: web.status,
    type: web.headers.get("content-type") ?? "",
    text: await web.text(),
  };
};

describe("the path, read as the router reads it", () => {
  it("is the server's own whatever its case, its slashes or its escapes: a plain 404", async () => {
    const at = serve(assets([]));
    for (const path of [
      "//api/nothing",
      "/API/nothing",
      "/%61pi/nothing",
      "/api%2Fnothing",
      "/Api/",
    ]) {
      const res = await at(path);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([
        path,
        404,
        "text/plain",
      ]);
      expect(await res.text()).toBe("not found");
    }
    // As the router reads them, those are its routes'.
    for (const path of ["//api/health", "/API/health", "/%61pi/health"])
      expect([path, (await at(path)).status]).toEqual([path, 200]);
  });

  it("finds a section and a file through repeated slashes, as the router does", async () => {
    const at = serve(assets([]));
    const section = await at("//docs/queue");
    expect([section.status, section.headers.get("content-type")]).toEqual([
      404,
      "text/html; charset=utf-8",
    ]);
    const file = await at("//assets/index-abc123.js");
    expect([file.status, file.headers.get("content-type")]).toEqual([200, "text/javascript"]);
  });

  it("never throws on a target it cannot take as a host, nor on a malformed escape", async () => {
    const at = serve(assets([]));
    // Read as a path, `api:bad` is no prefix of the server's: a client route.
    const colon = await at("//api:bad/x");
    expect([colon.status, colon.headers.get("content-type")]).toEqual([
      200,
      "text/html; charset=utf-8",
    ]);
    // The router finds a malformed escape nowhere; the page, handed one, says so in plain text.
    const routed = await at("/acme/%E0%A4%A");
    expect([routed.status, routed.headers.get("content-type")]).toEqual([404, null]);
    expect(await direct("/acme/%E0%A4%A")).toEqual({
      status: 400,
      type: "text/plain",
      text: BAD_TARGET,
    });
  });

  it("never answers 200 HTML for a path any route of the router answers, however spelled", async () => {
    const routes = Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)
      .flatMap((g) => Object.values(g.endpoints))
      .map((e) => (e as { path: string }).path.replace(/:[^/]+/g, "x1"));
    expect(routes.length).toBeGreaterThan(20);
    const spellings = (p: string) => [
      p,
      p.toUpperCase(),
      `/${p}`,
      `${p}/`,
      `/%${p.charCodeAt(1).toString(16)}${p.slice(2)}`,
      p.replace(/\//g, "//"),
    ];
    for (const path of routes.flatMap(spellings)) {
      const got = await direct(path);
      expect([path, got.status === 200 && got.type.startsWith("text/html")]).toEqual([path, false]);
    }
  });

  it("takes a trailing slash's last segment as the last: a missing file's is a bare 404", async () => {
    const res = await serve(assets([]))("/og.png/");
    expect([res.status, await res.text()]).toEqual([404, ""]);
  });
});

describe("the asset read", () => {
  it("is sent only the headers a static read uses: never the caller's cookie, token or host", async () => {
    const sent: Array<Headers> = [];
    const at = serve(assets([], [], sent));
    const first = await at(BUNDLE, "GET", {
      cookie: "mp_session=PLANTED0session0cookie",
      authorization: "Bearer PLANTED0bearer0token",
      host: "evil.example",
    });
    const etag = first.headers.get("etag") ?? "";
    const again = await at(BUNDLE, "GET", {
      cookie: "mp_session=PLANTED0session0cookie",
      "if-none-match": etag,
    });
    expect(again.status).toBe(304);
    for (const h of sent) {
      expect([h.get("cookie"), h.get("authorization")]).toEqual([null, null]);
      expect(h.get("host") ?? "").not.toBe("evil.example");
    }
    expect(sent.at(-1)?.get("if-none-match")).toBe(etag);
  });

  it("of the page: none in the build is not built, 404; the assets failing to answer, 503", async () => {
    // Each file is not found; the page, `status`.
    const answering = (status: number): AssetFetcher => ({
      fetch: async (request) =>
        new Response("", {
          status: new URL(request.url).pathname === "/index.html" ? status : 404,
        }),
    });
    expect(await direct("/acme/queue", answering(404))).toEqual({
      status: 404,
      type: "text/plain",
      text: NOT_BUILT,
    });
    expect(await direct("/acme/queue", answering(500))).toEqual({
      status: 503,
      type: "text/plain",
      text: ASSETS_FAILED,
    });
  });
});

describe("the asset layer failing", () => {
  const failing: AssetFetcher = { fetch: async () => new Response("internal", { status: 500 }) };
  const rejecting: AssetFetcher = {
    fetch: () => Promise.reject(new Error("the binding is gone")),
  };

  it("is try again, kept by no cache, on the page, a client route and a file alike", async () => {
    for (const [name, fetcher] of [
      ["500 to everything", failing],
      ["rejecting every read", rejecting],
    ] as const) {
      const at = serve(fetcher);
      for (const path of ["/", "/acme/queue", BUNDLE]) {
        const res = await at(path);
        expect([
          name,
          path,
          res.status,
          await res.text(),
          res.headers.get("cache-control"),
          res.headers.get("retry-after"),
        ]).toEqual([name, path, 503, ASSETS_FAILED, "no-store", RETRY_AFTER]);
      }
    }
  });

  it("is try again when the page's body cannot be read", async () => {
    const broken: AssetFetcher = {
      fetch: async (request) =>
        new URL(request.url).pathname === "/index.html"
          ? new Response(
              new ReadableStream({
                start: (c) => c.error(new Error("the stream broke")),
              }),
            )
          : new Response("", { status: 404 }),
    };
    const res = await serve(broken)("/acme/queue");
    expect([res.status, await res.text(), res.headers.get("cache-control")]).toEqual([
      503,
      ASSETS_FAILED,
      "no-store",
    ]);
  });

  it("passes on any other answer of a file's read as it is: a redirect, say", async () => {
    const redirecting: AssetFetcher = {
      fetch: async (request) =>
        new URL(request.url).pathname === "/acme/"
          ? new Response(null, { status: 307, headers: { location: "/acme" } })
          : new Response("", { status: 404 }),
    };
    const res = await serve(redirecting)("/acme/");
    expect([res.status, res.headers.get("location")]).toEqual([307, "/acme"]);
  });
});

describe("the path, read once", () => {
  it("ends at `;` as the router's does: what comes after it is no part of the path", async () => {
    const at = serve(assets([]));
    for (const path of ["/acme/queue;foo=%ZZ", "/index.html;v=1", "/acme;v=1.2"]) {
      const res = await at(path);
      expect([path, res.status, res.headers.get("content-type")]).toEqual([
        path,
        200,
        "text/html; charset=utf-8",
      ]);
    }
    const server = await at("/api/nothing;x");
    expect([server.status, await server.text()]).toEqual([404, "not found"]);
  });

  // As the platform hands them to the Worker, raw: `URL` would resolve both, the router does not.
  it("is none with a dot segment, escaped or not, or a backslash: a plain 404", async () => {
    for (const target of [
      "/x/../docs/queue",
      "/x/%2e%2e/api/health",
      "/x/%2E./acme",
      "/./acme",
      "/\\index.html",
      "/acme\\queue",
    ]) {
      expect([target, await direct(target)]).toEqual([
        target,
        { status: 404, type: "text/plain", text: "not found" },
      ]);
    }
    // A segment that only begins with a dot is a segment.
    expect((await direct("/acme/.hidden/queue")).status).toBe(200);
  });

  it("takes a dot in a segment but the last as a client route's", async () => {
    const res = await serve(assets([]))("/acme/foo.js/pull/7");
    expect([res.status, res.headers.get("content-type")]).toEqual([
      200,
      "text/html; charset=utf-8",
    ]);
  });

  it("keeps the query on a file's read", async () => {
    const urls: Array<string> = [];
    const at = serve({
      fetch: async (request) => {
        urls.push(request.url);
        return new Response("x", { headers: { "content-type": "text/javascript" } });
      },
    });
    expect((await at(`${BUNDLE}?v=2`)).status).toBe(200);
    expect(urls.map((u) => new URL(u).search)).toEqual(["?v=2"]);
  });
});

describe("what a cache may keep", () => {
  it("is a file as the asset layer says; the page, as nothing says", async () => {
    const at = serve(assets([]));
    expect((await at(BUNDLE)).headers.get("cache-control")).toBe(FILE_CACHE);
    for (const path of ["/", "/acme/queue"])
      expect([path, (await at(path)).headers.get("cache-control")]).toEqual([path, null]);
  });
});

describe("the page's own read", () => {
  it("answers HEAD with the page's headers and length, read by GET", async () => {
    const methods: Array<string> = [];
    const at = serve(assets([], methods));
    const got = await at("/acme/queue");
    const length = new TextEncoder().encode(await got.text()).length;
    methods.length = 0;
    const head = await at("/acme/queue", "HEAD");
    expect([head.status, head.headers.get("content-type"), await head.text()]).toEqual([
      200,
      "text/html; charset=utf-8",
      "",
    ]);
    expect(head.headers.get("content-length")).toBe(`${length}`);
    // The client route as itself by HEAD; the page by GET.
    expect(methods).toEqual(["HEAD", "GET"]);
  });

  it("is sent none of the caller's headers: a matching tag is still the page", async () => {
    const asked: Array<string> = [];
    const sent: Array<Headers> = [];
    const at = serve(assets(asked, [], sent));
    // The tag the assets give `/index.html`.
    const tag = `"${"/index.html".length}"`;
    for (const path of ["/", "/acme/queue"]) {
      asked.length = 0;
      sent.length = 0;
      const res = await at(path, "GET", {
        cookie: "mp_session=PLANTED0session0cookie",
        authorization: "Bearer PLANTED0bearer0token",
        "if-none-match": tag,
      });
      expect([path, res.status]).toEqual([path, 200]);
      const read = sent[asked.indexOf("/index.html")];
      expect([path, [...(read?.entries() ?? [])]]).toEqual([path, []]);
    }
  });
});

describe("the server's address in the page", () => {
  it("is escaped for where it lands, and taken as it is, `$` and all", () => {
    const url = "https://m.test/a&b\"c<d$&e$'f";
    const page = filled(INDEX, url);
    expect(page).not.toContain(PLACEHOLDER);
    expect(page).toContain(
      '<link rel="canonical" href="https://m.test/a&#38;b&#34;c&#60;d$&#38;e$&#39;f/" />',
    );
    const ld = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";
    expect(ld).not.toContain("<");
    expect((JSON.parse(ld) as { url: string }).url).toBe(`${url}/`);
    // A trailing slash given is dropped, as before.
    expect(filled(INDEX, "https://m.test/")).toContain('href="https://m.test/"');
  });
});

describe("the dashboard's files", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  /** Every file the build holds but its page: Vite's bundles, and `ui/public`'s as they are. */
  const publicFiles = readdirSync(`${root}ui/public`, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => `${e.parentPath.slice(`${root}ui/public`.length)}/${e.name}`);
  /** Vite's `build.assetsDir`, which `ui/vite.config.ts` leaves as it is. */
  const bundles = "/assets/";
  /** Every route, its parameters any one segment. */
  const routes = Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)
    .flatMap((g) => Object.values(g.endpoints))
    .map((e) => new RegExp(`^${(e as { path: string }).path.replace(/:[^/]+/g, "[^/]+")}$`));
  /** What the server renders itself, as the Rust's does: its crawl files and the changelog. */
  const rendered = [
    "/robots.txt",
    "/sitemap.xml",
    "/llms.txt",
    "/changelog",
    ...readdirSync(`${root}content/changelog`)
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .map((f) => `/changelog/${f.slice(11, -3)}`),
  ];
  const serverOwn = (path: string) => {
    const first = path.split("/")[1] ?? "";
    return SERVER_PREFIXES.includes(first) || SECTIONS.includes(first);
  };

  it("take no route's path, nor one the server renders, nor its prefixes", () => {
    expect(publicFiles.length).toBeGreaterThan(10);
    expect(routes.length).toBeGreaterThan(20);
    for (const path of [...publicFiles, `${bundles}index-abc123.js`]) {
      expect(serverOwn(path), path).toBe(false);
      expect(rendered.includes(path), path).toBe(false);
      expect(
        routes.some((r) => r.test(path)),
        path,
      ).toBe(false);
    }
    // No route, nor a page the server renders, is under Vite's bundles.
    for (const path of rendered) expect(path.startsWith(bundles), path).toBe(false);
    expect(serverOwn(bundles)).toBe(false);
  });

  it("hold no HTML file but the page", () => {
    expect(publicFiles.filter((p) => p.endsWith(".html"))).toEqual([]);
  });
});
