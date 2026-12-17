// The dashboard's page and its files, for every path no route takes: the Rust's `ui::serve`
// (`crates/web/src/ui.rs`), as it orders what it answers. The Worker runs first for every request
// (`Dashboard.ts`), so no path is decided before it: this is where the dashboard's files are found.
//
// The path is read as the router reads it (`prefixes` of `@mergeloop/handlers`): what the router would hand to one of the
// server's own routes is the server's, never the dashboard's, however it is spelled.
//
// - A target whose path cannot be read: 400, in plain text.
// - A path under one of the server's own prefixes (`/api`, `/oauth`, `/mcp`, `/webhooks`, `/auth`,
//   `/setup`, `/.well-known`): 404, whatever its method, as the API refuses, never the dashboard.
// - Any other path, by a method other than GET or HEAD: 405, `Allow: GET, HEAD`.
// - The file of the same path in the Worker's assets, answered as the binding answers it (a 304
//   to a request that has it already, say). The binding finds a path only as itself, and is sent
//   only the headers a static read uses (`STATIC_READ_HEADERS`). `/` and `/index.html` are the
//   page, never its file, which holds the placeholders.
// - A path whose last segment has a dot, no file: a bare 404.
// - Anything else: the dashboard's `index.html`, from the Worker's assets, its `__PUBLIC_URL__`
//   filled in with the server's own address, escaped for where each lands. 404 under `docs`,
//   `blog` and `compare`, whose pages are to come, so a workspace named like one keeps its
//   dashboard; 200 otherwise, a client route. Without the dashboard built: 404, saying so; with
//   the assets failing to answer for it: 503.
//
// Unlike the Rust, on purpose: an unknown path under the server's own prefixes is a 404, where the
// Rust answered the dashboard with 200 (405 to a POST), which a JSON client then failed to parse; and
// `/index.html` is the page filled in too, where the Rust served it with its placeholders.
import { prefixes } from "@mergeloop/handlers";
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

/** Whether the router reads a path as the server's own, or a section's (`prefixes`). */
const serverOwns = prefixes(SERVER_PREFIXES);
const inSection = prefixes(SECTIONS);

/**
 * The headers a read of a static file uses: `If-None-Match`, by which the asset layer answers 304
 * to a caller who has the file. It reads no other to answer a file, so none other is sent: never
 * the caller's `Cookie` or `Authorization`, nor its `Host`.
 */
export const STATIC_READ_HEADERS: ReadonlyArray<string> = ["if-none-match"];

export const PLACEHOLDER = "__PUBLIC_URL__";
export const NOT_BUILT = "The dashboard is not built. Run `pnpm build` in ui/.";

export const BAD_TARGET = "The request's path cannot be read.";
export const ASSETS_FAILED = "The dashboard's files could not be read. Try again in a moment.";

const html = (body: string, status: number) =>
  HttpServerResponse.text(body, { status, contentType: "text/html; charset=utf-8" });

const text = (body: string, status: number) => HttpServerResponse.text(body, { status });

/** `s` as an HTML attribute's value, or text, may hold it. */
const htmlEscaped = (s: string) => s.replace(/[&"'<>]/g, (c) => `&#${c.charCodeAt(0)};`);

/** `s` as a JSON string's content inside a `<script>`, which `</` must never close. */
const jsonEscaped = (s: string) =>
  JSON.stringify(s)
    .slice(1, -1)
    .replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);

const JSON_LD = /(<script type="application\/ld\+json">)([\s\S]*?)(<\/script>)/g;

/**
 * The page with each `__PUBLIC_URL__` the server's address, escaped for where it lands: a JSON
 * string in the JSON-LD block, an attribute's value or text elsewhere. A function replaces each,
 * so a `$` in the address is itself.
 */
export const filled = (page: string, publicUrl: string): string => {
  const url = publicUrl.replace(/\/+$/, "");
  const inJson = jsonEscaped(url);
  const inHtml = htmlEscaped(url);
  return page
    .replace(
      JSON_LD,
      (_all, open: string, body: string, close: string) =>
        `${open}${body.replaceAll(PLACEHOLDER, () => inJson)}${close}`,
    )
    .replaceAll(PLACEHOLDER, () => inHtml);
};

/** The page's own paths: never its file, which holds the placeholders. */
const PAGE_PATHS: ReadonlyArray<string> = ["/", "/index.html"];

/** A request no route takes, as the page reads it: its target as it came, path and query. */
export interface Asked {
  readonly method: string;
  readonly target: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Where the target's path ends: at its query or its fragment. */
const pathOf = (target: string) => target.split(/[?#]/, 1)[0] ?? "";

/** What a request no route takes gets: a file of the dashboard, the page, or why not. */
export const page = (site: SiteService, asked: Asked) =>
  Effect.gen(function* () {
    const { method, target } = asked;
    // The path as it came, never resolved against a base: `//api` is a path, not a host.
    const path = pathOf(target);
    const query = target.slice(pathOf(target).length);
    // A malformed escape the router finds nowhere; the page reads it as no path at all.
    let url: URL;
    try {
      decodeURIComponent(path);
      url = new URL(`http://localhost${path.replace(/\/\/+/g, "/")}${query}`);
    } catch {
      return text(BAD_TARGET, 400);
    }
    if (serverOwns(path)) return text("not found", 404);
    if (method !== "GET" && method !== "HEAD")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
    const assets = site.assets();
    if (assets !== undefined && !PAGE_PATHS.includes(url.pathname)) {
      const headers = Object.fromEntries(
        STATIC_READ_HEADERS.flatMap((h) => {
          const v = asked.headers[h];
          return v === undefined ? [] : [[h, v]];
        }),
      );
      const file = yield* Effect.promise(() => assets.fetch(new Request(url, { method, headers })));
      if (file.status !== 404) return HttpServerResponse.fromWeb(file);
    }
    const last =
      url.pathname
        .split("/")
        .filter((s) => s !== "")
        .at(-1) ?? "";
    if (last.includes(".") && url.pathname !== "/index.html")
      return HttpServerResponse.empty({ status: 404 });
    if (assets === undefined) return text(NOT_BUILT, 404);
    const built = yield* Effect.promise(() =>
      assets.fetch(new Request(new URL("/index.html", url))),
    );
    // No page in the build is the build's to fix; any other answer is the asset layer failing.
    if (built.status === 404) return text(NOT_BUILT, 404);
    if (!built.ok) return text(ASSETS_FAILED, 503);
    const body = yield* Effect.promise(() => built.text());
    return html(filled(body, site.publicUrl), inSection(path) ? 404 : 200);
  });

/** The route that takes every path no other route does: after them all, as the router ranks it. */
export const PageRoute = Layer.unwrap(
  Effect.gen(function* () {
    const site = yield* Site;
    return HttpRouter.add("*", "/*", (request) =>
      page(site, { method: request.method, target: request.url, headers: request.headers }),
    );
  }),
);
