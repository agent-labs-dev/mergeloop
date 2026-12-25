// The Worker's routes: every route of `RoutesApi`, and the dev routes on a dev stack.
//
// What it answers today: the probe, the dev routes, MCP's protocol, GitHub's webhook (`Webhooks.ts`),
// and `@mergeloop/handlers`' groups: sessions and sign-in with first-run setup, the OAuth server,
// the workspace's settings, the queue's history and statistics, the workspace's plan, Stripe's
// webhook and the changelog.
// Every path no route takes is the dashboard's page (`Page.ts`).
// Every other route's port answers 501 until its ticket lands (`notImplementedExcept`). Who calls
// comes from `Auth` over the Worker's sessions (`callersFromAuth`): the route's caller and MCP's
// bearer together, the caller's check on the request's one clock.
import { Health } from "@mergeloop/api";
import {
  notImplementedExcept,
  SystemHandlers,
  type WebhooksHandlers,
} from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import { GROUPS, Guards, HandlersLive, mounted } from "@mergeloop/handlers";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as Layer from "effect/Layer";
import pkg from "../package.json" with { type: "json" };
import { DevLive, ServerDevApi } from "./DevApi.ts";
import { PageRoute } from "./Page.ts";
import { WebhooksLive } from "./Webhooks.ts";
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

export interface ApiOptions {
  /** Whether `/api/dev/*` is served: only on a dev stack. */
  readonly devRoutes: boolean;
}

/**
 * Every production group's routes, with the ports and middlewares they need but the services:
 * the stores, `Auth`, the vault and the rest of `handlerServices`, and the webhook's ports.
 * `webhooks` serves the webhooks' group: the tests mount wrong ones to show they fail.
 */
export const handlersWith = <E, R>(webhooks: Layer.Layer<WebhooksHandlers, E, R>) =>
  mounted(
    pkg.version,
    Layer.mergeAll(
      SystemLive,
      HandlersLive,
      webhooks,
      notImplementedExcept("system", "mcp", "webhooks", ...GROUPS),
    ),
  );

export const Handlers = handlersWith(WebhooksLive);

/**
 * The API as a router layer over `handlers`, ready for `HttpRouter.toHttpEffect`. Only
 * `devRoutes` serves `/api/dev/*`; without it those paths are unrouted, so 404.
 */
export const routesWith = <E, R>(
  handlers: Layer.Layer<Layer.Success<typeof Handlers>, E, R>,
  options: ApiOptions,
) =>
  options.devRoutes
    ? Layer.mergeAll(HttpApiBuilder.layer(ServerDevApi), Guards, PageRoute).pipe(
        Layer.provide(Layer.mergeAll(handlers, DevLive)),
      )
    : Layer.mergeAll(HttpApiBuilder.layer(RoutesApi), Guards, PageRoute).pipe(
        Layer.provide(handlers),
      );

/** The API as a router layer, ready for `HttpRouter.toHttpEffect`. */
export const ApiLive = (options: ApiOptions) => routesWith(Handlers, options);
