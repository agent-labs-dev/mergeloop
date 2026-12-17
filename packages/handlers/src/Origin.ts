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
import { prefixes } from "./RouterPaths.ts";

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
 * Where every answer is someone's own, so never kept by a cache: `Cache-Control: no-store` on
 * each, as the Rust sets it only on the consent pages. Differs on purpose.
 */
export const PRIVATE = ["/api/session", "/api/w/", "/auth/", "/setup/"] as const;

const isPrivate = prefixes(PRIVATE);

/** `no-store` on every answer under `PRIVATE`, whatever answered it, as the router reads the path. */
export const NoStore = HttpRouter.middleware(
  <E, R>(effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      isPrivate(request.url)
        ? Effect.map(effect, HttpServerResponse.setHeader("cache-control", "no-store"))
        : effect,
    ),
  { global: true },
);

/** The checks every request meets before routing: what the Worker merges into its app. */
export const Guards = Layer.mergeAll(CookieOrigin, NoStore);
