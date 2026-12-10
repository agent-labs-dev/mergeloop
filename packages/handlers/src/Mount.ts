// How the routes are mounted, the one composition the Worker and the tests share: every group's
// routes over the ports given, MCP's on one clock, with the middlewares every route needs and the
// callers from `Auth`, the caller's check on the request's clock.
import { ApiErrors, Body, BodyLimit } from "@mergeloop/api/errors";
import { callersFromAuth, serving } from "@mergeloop/mcp";
import * as Layer from "effect/Layer";
import { callerOnOneClock, oneClock } from "./OneClock.ts";

/** Who calls: the route's caller and MCP's bearer, from `Auth`, the caller's check on one clock. */
export const Callers = callerOnOneClock.pipe(Layer.provideMerge(callersFromAuth));

/** What every route of `RoutesApi` runs inside: its refusals, its body's limit and check, who calls. */
export const Middlewares = Layer.mergeAll(ApiErrors.layer, Body.layer, BodyLimit.layer, Callers);

/** Every group's routes over `ports`, `/mcp` on one clock: what goes under `HttpApiBuilder.layer`. */
export const mounted = <A, E, R>(version: string, ports: Layer.Layer<A, E, R>) =>
  serving({ version, around: oneClock }).pipe(Layer.provide(ports), Layer.provide(Middlewares));
