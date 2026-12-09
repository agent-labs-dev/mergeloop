// The Worker's routes: every route of `RoutesApi`, and the dev routes on a dev stack.
//
// What it answers today: the probe, the dev routes, and MCP's protocol. Every other route's port
// answers 501 until its ticket lands (`notImplementedExcept`). The Worker holds no sessions yet,
// so no request has a caller: `NoCaller` answers every route behind `CallerMiddleware` as the
// Rust answers a request with none, 401 `sign in first`, and MCP's `NoBearer` takes no token,
// answering 401 with where to sign in. Both go when the Worker builds `Auth` over its stores.
import { Health } from "@mergeloop/api";
import { MergeLoopDevApi, QueueStatus, StoreProbe } from "@mergeloop/api/dev";
import { ApiErrors, Body } from "@mergeloop/api/errors";
import { notImplementedExcept, SystemHandlers } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import { AuthRefused, CallerMiddleware, refusalReply, toResponse } from "@mergeloop/auth";
import { RepoKey, RepoName } from "@mergeloop/core";
import { McpAuth, serving } from "@mergeloop/mcp";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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

/** No sessions yet: every request is one with no caller, refused as the Rust refuses it. */
const NoCaller = Layer.succeed(
  CallerMiddleware,
  CallerMiddleware.of(() =>
    Effect.map(
      refusalReply(new AuthRefused({ status: 401, message: "sign in first" }), 0),
      toResponse,
    ),
  ),
);

/** No sessions yet: no bearer token is anyone, so an MCP client is pointed at the sign-in. */
const NoBearer = (publicUrl: string) =>
  Layer.succeed(
    McpAuth,
    McpAuth.of({ bearerCaller: () => Effect.succeed(Option.none()), publicUrl }),
  );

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

/**
 * Where users reach MergeLoop: `MERGEPATROL_PUBLIC_URL` of the Rust, under the new name, with the
 * Rust's default; trailing slashes trimmed, as `AuthConfig` trims them.
 */
export const publicUrlAtRuntime = Config.String("MERGELOOP_PUBLIC_URL").pipe(
  Config.withDefault("http://localhost:8080"),
  Config.map((url) => url.replace(/\/+$/, "")),
);

export interface ApiOptions {
  /** Whether `/api/dev/*` is served: only on a dev stack. */
  readonly devRoutes: boolean;
  /** Where users reach MergeLoop, as MCP's sign-in metadata names it. */
  readonly publicUrl: string;
}

/** Every production group's routes, with the ports and middlewares they need but `Workspaces`. */
export const Handlers = (options: ApiOptions) =>
  serving({ version: pkg.version }).pipe(
    Layer.provide(NoBearer(options.publicUrl)),
    Layer.provide(Layer.mergeAll(SystemLive, notImplementedExcept("system", "mcp"))),
    Layer.provide(Layer.mergeAll(ApiErrors.layer, Body.layer, NoCaller)),
  );

/**
 * The API as a router layer, ready for `HttpRouter.toHttpEffect`. Only `devRoutes` serves
 * `/api/dev/*`; without it those paths are unrouted, so 404.
 */
export const ApiLive = (options: ApiOptions) =>
  options.devRoutes
    ? HttpApiBuilder.layer(MergeLoopDevApi).pipe(
        Layer.provide(Layer.mergeAll(Handlers(options), DevLive)),
      )
    : HttpApiBuilder.layer(RoutesApi).pipe(Layer.provide(Handlers(options)));
