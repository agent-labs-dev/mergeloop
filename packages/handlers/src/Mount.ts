// How the routes are mounted, the one composition the Worker and the tests share: every group's
// routes over the ports given, MCP's on one clock, with the middlewares every route needs and the
// callers from `Auth`, the caller's check on the request's clock.
import { ApiErrors, Body, BodyLimit } from "@mergeloop/api/errors";
import type { V1Budget } from "@mergeloop/api/routes";
import type { AuthConfig } from "@mergeloop/auth";
import { callersFromAuth, serving } from "@mergeloop/mcp";
import type { Vault } from "@mergeloop/vault";
import * as Layer from "effect/Layer";
import type { Limiter } from "./Limiter.ts";
import { callerOnOneClock, oneClock } from "./OneClock.ts";
import { V1BudgetLive } from "./v1.ts";

/** Who calls: the route's caller and MCP's bearer, from `Auth`, the caller's check on one clock. */
export const Callers = callerOnOneClock.pipe(Layer.provideMerge(callersFromAuth));

/**
 * What every route of `RoutesApi` runs inside: its refusals, its body's limit and check, who calls,
 * and `/api/v1`'s allowance (`v1Budget`, the fixtures' wrong ones in its place).
 */
export const middlewares = (
  v1Budget: Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault> = V1BudgetLive,
) => Layer.mergeAll(ApiErrors.layer, Body.layer, BodyLimit.layer, Callers, v1Budget);

export const Middlewares = middlewares();

/** Every group's routes over `ports`, `/mcp` on one clock: what goes under `HttpApiBuilder.layer`. */
export const mounted = <A, E, R>(
  version: string,
  ports: Layer.Layer<A, E, R>,
  v1Budget?: Layer.Layer<V1Budget, never, Limiter | AuthConfig | Vault>,
) =>
  serving({ version, around: oneClock }).pipe(
    Layer.provide(ports),
    Layer.provide(v1Budget === undefined ? Middlewares : middlewares(v1Budget)),
  );
