// The dashboard's page and its files, for every path no route takes: the Rust's `ui::serve`
// (`crates/web/src/ui.rs`), as it orders what it answers. The Worker runs first for every request
// (`Dashboard.ts`), so no path is decided before it: this is where the dashboard's files are found.
//
// - A path under one of the server's own prefixes (`/api`, `/oauth`, `/mcp`, `/webhooks`, `/auth`,
//   `/setup`, `/.well-known`): 404, whatever its method, as the API refuses, never the dashboard.
// - Any other path, by a method other than GET or HEAD: 405, `Allow: GET, HEAD`.
// - The file of the same path in the Worker's assets, answered as the binding answers it (a 304
//   to a request that has it already, say). The binding finds a path only as itself. `/` and
//   `/index.html` are the page, never its file, which holds the placeholders.
// - A path whose last segment has a dot, no file: a bare 404.
// - Anything else: the dashboard's `index.html`, from the Worker's assets, its `__PUBLIC_URL__`
//   filled in with the server's own address. 404 under `docs`, `blog` and `compare`, whose pages
//   are to come, so a workspace named like one keeps its dashboard; 200 otherwise, a client route.
//   Without the dashboard built: 404, saying so.
//
// Unlike the Rust, on purpose: an unknown path under the server's own prefixes is a 404, where the
// Rust answered the dashboard with 200 (405 to a POST), which a JSON client then failed to parse; and
// `/index.html` is the page filled in too, where the Rust served it with its placeholders.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

/** What answers a request for the Worker's assets: its `ASSETS` binding. */
export interface AssetFetcher {
  readonly fetch: (request: Request) => Promise<Response>;
}

/** The server's own address, and its assets, read as each request comes. */
export interface SiteService {
  readonly publicUrl: string;
  readonly assets: () => AssetFetcher | undefined;
}

/** Without a site, as a test of the API alone: no address, no dashboard. */
export const Site = Context.Reference<SiteService>("@mergeloop/server/Site", {
  defaultValue: () => ({ publicUrl: "", assets: () => undefined }),
});

/** The server's own paths: one no route takes is not a page. */
export const SERVER_PREFIXES: ReadonlyArray<string> = [
  "api",
  "oauth",
  "mcp",
  "webhooks",
  "auth",
  "setup",
  ".well-known",
];

/** The sections whose pages are to come: the dashboard answers them, with 404. */
export const SECTIONS: ReadonlyArray<string> = ["docs", "blog", "compare"];

export const PLACEHOLDER = "__PUBLIC_URL__";
export const NOT_BUILT = "The dashboard is not built. Run `pnpm build` in ui/.";

const html = (body: string, status: number) =>
  HttpServerResponse.text(body, { status, contentType: "text/html; charset=utf-8" });

/** The page's own paths: never its file, which holds the placeholders. */
const PAGE_PATHS: ReadonlyArray<string> = ["/", "/index.html"];

/** A request no route takes, as the page reads it. */
export interface Asked {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
}

/** What a request no route takes gets: a file of the dashboard, the page, or why not. */
export const page = (site: SiteService, asked: Asked) =>
  Effect.gen(function* () {
    const { method, url } = asked;
    const segments = url.pathname.split("/").filter((s) => s !== "");
    const first = segments[0] ?? "";
    if (SERVER_PREFIXES.includes(first))
      return HttpServerResponse.text("not found", { status: 404 });
    if (method !== "GET" && method !== "HEAD")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
    const assets = site.assets();
    if (assets !== undefined && !PAGE_PATHS.includes(url.pathname)) {
      const file = yield* Effect.promise(() =>
        assets.fetch(new Request(url, { method, headers: asked.headers })),
      );
      if (file.status !== 404) return HttpServerResponse.fromWeb(file);
    }
    const last = segments.at(-1) ?? "";
    if (last.includes(".") && url.pathname !== "/index.html")
      return HttpServerResponse.empty({ status: 404 });
    const built =
      assets === undefined
        ? undefined
        : yield* Effect.promise(() => assets.fetch(new Request(new URL("/index.html", url))));
    if (built === undefined || !built.ok)
      return HttpServerResponse.text(NOT_BUILT, { status: 404 });
    const text = yield* Effect.promise(() => built.text());
    const filled = text.replaceAll(PLACEHOLDER, site.publicUrl.replace(/\/+$/, ""));
    return html(filled, SECTIONS.includes(first) ? 404 : 200);
  });

/** The route that takes every path no other route does: after them all, as the router ranks it. */
export const PageRoute = Layer.unwrap(
  Effect.gen(function* () {
    const site = yield* Site;
    return HttpRouter.add("*", "/*", (request) =>
      page(site, {
        method: request.method,
        url: new URL(request.url, "http://localhost"),
        headers: request.headers,
      }),
    );
  }),
);
