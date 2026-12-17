// The dashboard's page and its files, for every path no route takes: the Rust's `ui::serve`
// (`crates/web/src/ui.rs`), as it orders what it answers. The Worker runs first for every request
// (`Dashboard.ts`), so no path is decided before it: this is where the dashboard's files are found.
//
// The path is read once, as the router reads it (`prefixes` of `@mergeloop/handlers`): it ends at
// `?`, `;` or `#`, its repeated slashes are one, and every check after reads only it. What the router
// would hand to one of the server's own routes is the server's, never the dashboard's, however it
// is spelled.
//
// - A target whose path cannot be read: 400, in plain text.
// - A path with a segment `.` or `..`, escaped or not, or a backslash, which `URL` would resolve and
//   the router does not: a plain 404, as no path at all.
// - A path under one of the server's own prefixes (`SERVER_PREFIXES`): a plain 404, whatever its
//   method, as the API refuses, never the dashboard.
// - Any other path, by a method other than GET or HEAD: 405, `Allow: GET, HEAD`.
// - The file of the same path, with the target's query, in the Worker's assets, answered as the
//   binding answers it (a 304 to a request that has it already, a redirect). The binding finds a
//   path only as itself, and is sent only the headers a static read uses (`STATIC_READ_HEADERS`).
//   `/` and `/index.html` are the page, never its file, which holds the placeholders.
// - A path whose last segment has a dot, no file: a bare 404.
// - Anything else: the dashboard's `index.html`, read by GET with none of the caller's headers, its
//   `__PUBLIC_URL__` filled in with the server's own address, escaped for where each lands. 404
//   under `docs`, `blog` and `compare`, whose pages are to come, so a workspace named like one
//   keeps its dashboard; 200 otherwise, a client route. Without the dashboard built: 404, saying so.
// - The asset layer answering 500 or above, or a read of it rejecting, for a file or the page:
//   503, try again (`Retry-After`), kept by no cache.
//
// Unlike the Rust, on purpose: an unknown path under the server's own prefixes is a 404, where the
// Rust answered the dashboard with 200 (405 to a POST), which a JSON client then failed to parse; and
// `/index.html` is the page filled in too, where the Rust served it with its placeholders.
import { prefixes, serverOwns } from "@mergeloop/handlers";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpMethod from "effect/http/HttpMethod";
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

/** The sections whose pages are to come: the dashboard answers them, with 404. */
export const SECTIONS: ReadonlyArray<string> = ["docs", "blog", "compare"];

/** Whether the router reads a path as a section's (`prefixes`). */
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
/** When to ask again after `ASSETS_FAILED`, in seconds. */
export const RETRY_AFTER = "10";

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

/** Where the target's path ends, as the router reads it: at `?`, `;` or `#`. */
const pathOf = (target: string) => target.split(/[?;#]/, 1)[0] ?? "";

/** The target's query, from its `?` to its fragment: what a file's read is sent with its path. */
const queryOf = (target: string) => {
  const at = target.search(/[?#]/);
  return at === -1 || target[at] === "#" ? "" : (target.slice(at).split("#", 1)[0] ?? "");
};

/**
 * A segment `.` or `..`, escaped or not, or a backslash: `URL` would resolve either, the router
 * does not, so the page reads such a path as none rather than as two different paths.
 */
const RESOLVED = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|\\/i;

/** The asset layer failing, or a read of it rejected: try again, and keep nothing. */
const unavailable = () =>
  HttpServerResponse.text(ASSETS_FAILED, {
    status: 503,
    headers: { "cache-control": "no-store", "retry-after": RETRY_AFTER },
  });

/** A read of the assets: its answer, or none when the layer failed (500 and up) or rejected. */
const read = (assets: AssetFetcher, request: Request) =>
  Effect.tryPromise(() => assets.fetch(request)).pipe(
    Effect.map((answer) => (answer.status >= 500 ? undefined : answer)),
    Effect.orElseSucceed(() => undefined),
  );

/** What a request no route takes gets: a file of the dashboard, the page, or why not. */
export const page = (site: SiteService, asked: Asked) =>
  Effect.gen(function* () {
    const { method, target } = asked;
    // The path as the router reads it, its repeated slashes one; everything after reads only it.
    // Never resolved against a base: `//api` is a path, not a host.
    const path = pathOf(target).replace(/\/\/+/g, "/");
    try {
      // A malformed escape the router finds nowhere; the page reads it as no path at all.
      decodeURIComponent(path);
    } catch {
      return text(BAD_TARGET, 400);
    }
    if (RESOLVED.test(path) || serverOwns(path)) return text("not found", 404);
    if (method !== "GET" && method !== "HEAD")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
    const url = new URL(`http://localhost${path}${queryOf(target)}`);
    const assets = site.assets();
    if (assets !== undefined && !PAGE_PATHS.includes(path)) {
      const headers = Object.fromEntries(
        STATIC_READ_HEADERS.flatMap((h) => {
          const v = asked.headers[h];
          return v === undefined ? [] : [[h, v]];
        }),
      );
      const file = yield* read(assets, new Request(url, { method, headers }));
      if (file === undefined) return unavailable();
      if (file.status !== 404) return HttpServerResponse.fromWeb(file);
    }
    const last =
      path
        .split("/")
        .filter((s) => s !== "")
        .at(-1) ?? "";
    if (last.includes(".") && path !== "/index.html")
      return HttpServerResponse.empty({ status: 404 });
    if (assets === undefined) return text(NOT_BUILT, 404);
    const built = yield* read(assets, new Request(new URL("/index.html", url)));
    // No page in the build is the build's to fix; any other answer is the asset layer failing.
    if (built?.status === 404) return text(NOT_BUILT, 404);
    if (built === undefined || !built.ok) return unavailable();
    const body = yield* Effect.tryPromise(() => built.text()).pipe(Effect.option);
    if (body._tag === "None") return unavailable();
    return html(filled(body.value, site.publicUrl), inSection(path) ? 404 : 200);
  });

/**
 * The route that takes every path no other route does: after them all, as the router ranks it.
 * Under every method but HEAD, which the router answers with a GET route when none is HEAD's own:
 * so a HEAD finds a route's GET before it finds this, and reaches this as the GET it stands for.
 */
export const PageRoute = Layer.unwrap(
  Effect.gen(function* () {
    const site = yield* Site;
    return HttpRouter.addAll(
      [...HttpMethod.all]
        .filter((method) => method !== "HEAD")
        .map((method) =>
          HttpRouter.route(method, "/*", (request) =>
            page(site, { method: request.method, target: request.url, headers: request.headers }),
          ),
        ),
    );
  }),
);
