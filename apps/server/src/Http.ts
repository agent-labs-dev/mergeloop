// The Worker's routes: every route of `RoutesApi`, and the dev routes on a dev stack.
//
// What it answers today: the probe, the dev routes, MCP's protocol, and `@mergeloop/handlers`'
// groups: sessions and sign-in with first-run setup, the OAuth server, the workspace's settings.
// Every other route's port answers 501 until its ticket lands (`notImplementedExcept`). Who calls
// comes from `Auth` over the Worker's sessions (`callersFromAuth`): the route's caller and MCP's
// bearer together, the caller's check on the request's one clock.
import { Health } from "@mergeloop/api";
import { MergeLoopDevApi, QueueStatus, StoreProbe } from "@mergeloop/api/dev";
import { ApiErrors, Body, BodyLimit } from "@mergeloop/api/errors";
import { notImplementedExcept, SystemHandlers } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import { RepoKey, RepoName } from "@mergeloop/core";
import {
  CookieOrigin,
  callerOnOneClock,
  GROUPS,
  HandlersLive,
  oneClock,
} from "@mergeloop/handlers";
import { callersFromAuth, serving } from "@mergeloop/mcp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import pkg from "../package.json" with { type: "json" };
import type { RepoQueueState } from "./RepoQueue.ts";
import { RepoQueues } from "./RepoQueues.ts";
import { Workspaces } from "./Workspaces.ts";

/** An infrastructure failure is the caller's to retry: 503, with the cause left in the log. */
const unavailable = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) => Effect.logWarning("dependency unavailable", error)),
    Effect.mapError(() => new HttpApiError.ServiceUnavailable()),
  );

const SystemLive = Layer.effect(
  SystemHandlers,
  Effect.map(Workspaces, (workspaces) =>
    SystemHandlers.of({
      health: () =>
        workspaces.count.pipe(
          Effect.map((n) => new Health({ version: pkg.version, workspaces: n })),
          unavailable,
        ),
    }),
  ),
);

/**
 * Who calls: the route's caller and MCP's bearer, both from the Worker's `Auth`, the caller's
 * middleware on one clock with the route it guards.
 */
export const Callers = callerOnOneClock.pipe(Layer.provideMerge(callersFromAuth));

const status = (s: RepoQueueState) =>
  new QueueStatus({ key: s.key, woke_at: s.wokeAt, alarm_at: s.alarmAt, ticks: s.ticks });

const DevLive = HttpApiBuilder.group(
  MergeLoopDevApi,
  "dev",
  Effect.fn(function* (handlers) {
    const queues = yield* RepoQueues;
    const key = (p: { installation: number; owner: string; name: string }) =>
      new RepoKey({
        installationId: p.installation,
        repo: new RepoName({ owner: p.owner, name: p.name }),
      });
    return handlers
      .handle("wake", ({ params }) =>
        queues.wake(key(params)).pipe(Effect.map(status), unavailable),
      )
      .handle("queue", ({ params }) =>
        queues.status(key(params)).pipe(Effect.map(status), unavailable),
      )
      .handle("storeProbe", () =>
        queues.probe.pipe(
          Effect.map(
            ({ checks, limits }) =>
              new StoreProbe({
                checks,
                limits: {
                  value: limits.value,
                  row: limits.row,
                  bound_parameters: limits.boundParameters,
                  statement: limits.statement,
                  statement_100kib: limits.statement100KiB,
                  store_row_limit: limits.storeRowLimit,
                },
              }),
          ),
          unavailable,
        ),
      );
  }),
);

export interface ApiOptions {
  /** Whether `/api/dev/*` is served: only on a dev stack. */
  readonly devRoutes: boolean;
}

/**
 * Every production group's routes, with the ports and middlewares they need but the services:
 * the stores, `Auth`, the vault and the rest of `handlerServices`.
 */
export const Handlers = serving({ version: pkg.version, around: oneClock }).pipe(
  Layer.provide(
    Layer.mergeAll(SystemLive, HandlersLive, notImplementedExcept("system", "mcp", ...GROUPS)),
  ),
  Layer.provide(Layer.mergeAll(ApiErrors.layer, Body.layer, BodyLimit.layer)),
  Layer.provide(Callers),
);

/**
 * The API as a router layer, ready for `HttpRouter.toHttpEffect`. Only `devRoutes` serves
 * `/api/dev/*`; without it those paths are unrouted, so 404.
 */
export const ApiLive = (options: ApiOptions) =>
  options.devRoutes
    ? Layer.mergeAll(HttpApiBuilder.layer(MergeLoopDevApi), CookieOrigin).pipe(
        Layer.provide(Layer.mergeAll(Handlers, DevLive)),
      )
    : Layer.mergeAll(HttpApiBuilder.layer(RoutesApi), CookieOrigin).pipe(Layer.provide(Handlers));
