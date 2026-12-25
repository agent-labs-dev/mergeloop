// The checks every request meets before routing. A request a cookie authenticates, but for a read, must come from the dashboard. Its cookies are
// `SameSite=Lax`, which a sibling subdomain or another port of the same site passes, so a page
// there could post to a route as the signed-in user. A browser says where a request comes from:
// when it sends `Origin`, that must be the public URL's origin, and when it sends
// `Sec-Fetch-Site`, that must be `same-origin`. A bearer is no browser's: not subject to it.
// One place, before routing, so before any caller is found. The Rust has no such check; this
// differs on purpose.
import { AuthConfig } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import { serverOwns } from "./RouterPaths.ts";

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export const CROSS_SITE = "This request came from another site: send it from the dashboard.";

/** Why `request` may not go on, or `undefined` when it may. */
export const crossSite = (
  request: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
  },
  origin: string,
): string | undefined => {
  if (READS.has(request.method.toUpperCase())) return undefined;
  const h = request.headers;
  if (h.authorization?.startsWith("Bearer ")) return undefined;
  if (h.cookie === undefined || h.cookie.trim() === "") return undefined;
  const from = h.origin;
  if (from !== undefined && from !== origin) return CROSS_SITE;
  const site = h["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin") return CROSS_SITE;
  return undefined;
};

/** The check, on every request the router serves: what the Worker merges into its app. */
export const CookieOrigin = HttpRouter.middleware(
  Effect.map(AuthConfig, (config) => {
    const origin = new URL(config.publicUrl).origin;
    return <E, R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        crossSite(request, origin) === undefined
          ? effect
          : Effect.succeed(HttpServerResponse.text(CROSS_SITE, { status: 403 })),
      );
  }),
  { global: true },
);

/**
 * The routes that set a `Cache-Control` of their own, and what and why: the one list of answers a
 * cache may keep, so each is a decision written down. A test walks every route and holds each
 * answer to `no-store` or to this list. The consent page and the token set `no-store`
 * themselves, which is the rule's own answer, so they are not here.
 */
export const OWN_CACHE_CONTROL: ReadonlyArray<{
  /** The route, as `group.endpoint` of `RoutesApi`. */
  readonly route: string;
  /** The answers it sets it on, by status, and the value. */
  readonly statuses: ReadonlyArray<number>;
  readonly sets: string;
  readonly why: string;
}> = ["v1.pull", "v1.pulls"].map((route) => ({
  route,
  statuses: [200, 304],
  sets: "private, no-cache",
  why:
    "Another app polls `/api/v1` with the ETag it holds (`v1.ts`): a 304 spares it the body. " +
    "`private` keeps it out of shared caches; `no-cache` has the client ask again each time. " +
    "Every other answer of the route is `no-store`.",
}));

/**
 * `no-store` on every answer under the server's own prefixes (`SERVER_PREFIXES`), as the router
 * reads the path, unless the route that answered set a `Cache-Control` itself. The Rust sets it
 * only on the consent pages and the token; differs on purpose. The dashboard's page and files are
 * under none, and keep what they have.
 */
export const NoStore = HttpRouter.middleware(
  <E, R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      serverOwns(request.url)
        ? Effect.map(effect, (answer) =>
            answer.headers["cache-control"] === undefined
              ? HttpServerResponse.setHeader(answer, "cache-control", "no-store")
              : answer,
          )
        : effect,
    ),
  { global: true },
);

/** The checks every request meets before routing: what the Worker merges into its app. */
export const Guards = Layer.mergeAll(CookieOrigin, NoStore);
