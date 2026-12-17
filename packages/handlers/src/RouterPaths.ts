// Whether the router reads a request's path as one of some prefixes': the one way the checks that
// run before routing, and the page after it, judge a path, so none of them reads it otherwise than
// the routes do.
//
// The table is the router's own `FindMyWay`, with the router's own options (`ROUTER_CONFIG`): case
// ignored, repeated and trailing slashes dropped, `?`, `;` and `#` ending the path, every escape
// decoded but those of a reserved character, a target that is no path's (`//api`) read as a path,
// never a host.
import * as FindMyWay from "effect/http/FindMyWay";

/**
 * The options of the Worker's router, which it is given as `HttpRouter.RouterConfig`: the
 * router's defaults. `prefixes` builds its table with the same, so the two read a path alike.
 */
export const ROUTER_CONFIG: Partial<FindMyWay.RouterConfig> = {};

/** Paths under any of `list`, each a path from `/` (its slashes at either end aside), itself and all under it. */
export const prefixes = (list: ReadonlyArray<string>) => {
  const table = FindMyWay.make<true>(ROUTER_CONFIG);
  for (const given of list) {
    const p = given.replace(/^\/+|\/+$/g, "");
    table.on("GET", `/${p}`, true);
    table.on("GET", `/${p}/*`, true);
  }
  /**
   * Whether `target`, a request's path and query as it came, is under one. An escaped `/` the
   * router keeps in its segment (`/api%2Fnothing`), so no route under the prefix takes it; decoded,
   * the path is under the prefix, so it counts as under it too.
   */
  return (target: string): boolean =>
    table.find("GET", target) !== undefined ||
    table.find("GET", target.replace(/%2f/gi, "/")) !== undefined;
};

/**
 * The server's own paths: the routes' prefixes. Every answer under one is the server's, never the
 * dashboard's page, and no cache keeps it unless its route says it may (`NoStore`).
 */
export const SERVER_PREFIXES: ReadonlyArray<string> = [
  "api",
  "oauth",
  "mcp",
  "webhooks",
  "auth",
  "setup",
  ".well-known",
];

/** Whether the router reads a path as the server's own. */
export const serverOwns = prefixes(SERVER_PREFIXES);
