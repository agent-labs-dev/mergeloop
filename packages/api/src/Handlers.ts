// The handlers as a port: each group's are a service, one method per route, that a later ticket
// implements. `serve` mounts a group's service on `RoutesApi`; `notImplemented` answers each of a
// group's routes 501, enough to mount the whole API before its handlers are ported.
//
// A method gets the route's decoded request (with the raw `HttpServerRequest` as `request`), may
// read `CurrentCaller` on a route under `CallerMiddleware`, and fails with an `ApiError`, which
// `ApiErrors` answers as the Rust does. It may answer a raw `HttpServerResponse`, as a redirect.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { PullsGroup, QueueGroup, ReposGroup, SettingsGroup } from "./Api/Api.ts";
import type { AuthGroup } from "./Api/Auth.ts";
import type { BillingGroup } from "./Api/Billing.ts";
import type { BuildsGroup } from "./Api/Builds.ts";
import type { ChangelogGroup } from "./Api/Changelog.ts";
import type { McpGroup } from "./Api/Mcp.ts";
import type { NeedGroup } from "./Api/Need.ts";
import type { OAuthGroup } from "./Api/OAuth.ts";
import type { AgentReviewGroup, ReviewSettingsGroup } from "./Api/Review.ts";
import type { ReviewStatsGroup } from "./Api/ReviewStats.ts";
import type { V1Group } from "./Api/V1.ts";
import type { WebhooksGroup } from "./Api/Webhook.ts";
import { type ApiError, NotFound, NotImplemented } from "./Errors.ts";
import { RoutesApi } from "./Routes.ts";
import type { SystemGroup } from "./System.ts";

/** One route's handler. */
export type Handler<E> = E extends HttpApiEndpoint.Constraint
  ? (
      request: E["~Request"],
    ) => Effect.Effect<
      E["~Success"]["Type"] | HttpServerResponse.HttpServerResponse,
      ApiError | E["~Error"]["Type"],
      HttpApiEndpoint.MiddlewareProvides<E>
    >
  : never;

/** A group's handlers: one per route, by the route's identifier. */
export type Port<G extends HttpApiGroup.Constraint> = {
  readonly [E in HttpApiGroup.Endpoints<G> as HttpApiEndpoint.Identifier<E>]: Handler<E>;
};

export class SystemHandlers extends Context.Service<SystemHandlers, Port<typeof SystemGroup>>()(
  "@mergeloop/api/SystemHandlers",
) {}
export class ChangelogHandlers extends Context.Service<
  ChangelogHandlers,
  Port<typeof ChangelogGroup>
>()("@mergeloop/api/ChangelogHandlers") {}
export class AuthHandlers extends Context.Service<AuthHandlers, Port<typeof AuthGroup>>()(
  "@mergeloop/api/AuthHandlers",
) {}
export class WebhooksHandlers extends Context.Service<
  WebhooksHandlers,
  Port<typeof WebhooksGroup>
>()("@mergeloop/api/WebhooksHandlers") {}
export class McpHandlers extends Context.Service<McpHandlers, Port<typeof McpGroup>>()(
  "@mergeloop/api/McpHandlers",
) {}
export class OAuthHandlers extends Context.Service<OAuthHandlers, Port<typeof OAuthGroup>>()(
  "@mergeloop/api/OAuthHandlers",
) {}
export class V1Handlers extends Context.Service<V1Handlers, Port<typeof V1Group>>()(
  "@mergeloop/api/V1Handlers",
) {}
export class QueueHandlers extends Context.Service<QueueHandlers, Port<typeof QueueGroup>>()(
  "@mergeloop/api/QueueHandlers",
) {}
export class ReviewStatsHandlers extends Context.Service<
  ReviewStatsHandlers,
  Port<typeof ReviewStatsGroup>
>()("@mergeloop/api/ReviewStatsHandlers") {}
export class ReposHandlers extends Context.Service<ReposHandlers, Port<typeof ReposGroup>>()(
  "@mergeloop/api/ReposHandlers",
) {}
export class NeedHandlers extends Context.Service<NeedHandlers, Port<typeof NeedGroup>>()(
  "@mergeloop/api/NeedHandlers",
) {}
export class PullsHandlers extends Context.Service<PullsHandlers, Port<typeof PullsGroup>>()(
  "@mergeloop/api/PullsHandlers",
) {}
export class AgentReviewHandlers extends Context.Service<
  AgentReviewHandlers,
  Port<typeof AgentReviewGroup>
>()("@mergeloop/api/AgentReviewHandlers") {}
export class SettingsHandlers extends Context.Service<
  SettingsHandlers,
  Port<typeof SettingsGroup>
>()("@mergeloop/api/SettingsHandlers") {}
export class ReviewSettingsHandlers extends Context.Service<
  ReviewSettingsHandlers,
  Port<typeof ReviewSettingsGroup>
>()("@mergeloop/api/ReviewSettingsHandlers") {}
export class BuildsHandlers extends Context.Service<BuildsHandlers, Port<typeof BuildsGroup>>()(
  "@mergeloop/api/BuildsHandlers",
) {}
export class BillingHandlers extends Context.Service<BillingHandlers, Port<typeof BillingGroup>>()(
  "@mergeloop/api/BillingHandlers",
) {}

/** Each group of `RoutesApi`, and the service its handlers are. */
export const PORTS = {
  system: SystemHandlers,
  changelog: ChangelogHandlers,
  auth: AuthHandlers,
  webhooks: WebhooksHandlers,
  mcp: McpHandlers,
  oauth: OAuthHandlers,
  v1: V1Handlers,
  queue: QueueHandlers,
  reviewStats: ReviewStatsHandlers,
  repos: ReposHandlers,
  need: NeedHandlers,
  pulls: PullsHandlers,
  agentReview: AgentReviewHandlers,
  settings: SettingsHandlers,
  reviewSettings: ReviewSettingsHandlers,
  builds: BuildsHandlers,
  billing: BillingHandlers,
} as const;

export type GroupName = keyof typeof PORTS;
type PortService<N extends GroupName> = (typeof PORTS)[N];
type PortShape<N extends GroupName> = Context.Service.Shape<PortService<N>>;
type Identifier<N extends GroupName> = Context.Service.Identifier<PortService<N>>;

const endpointsOf = (name: GroupName): ReadonlyArray<HttpApiEndpoint.Top> =>
  Object.values(
    (RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)[name]?.endpoints ?? {},
  );

/** What `serve` needs of a group's `Handlers`: the one generic call the typed builder hides. */
interface Handlers {
  readonly handle: (identifier: string, handler: (request: unknown) => unknown) => Handlers;
}

/**
 * The mark of a tool call: its request was made in process by the MCP server, for `tool`, not
 * sent by a client. A handler, a rate limiter or a log reads it here, in context, where no
 * client can set it: the request it is handed has no client's address, and as its URL the one
 * its arguments make, for display only, never routed. `endpoint` is the route the call is for:
 * `serve` runs a port only for it.
 */
export class ToolCall extends Context.Service<
  ToolCall,
  {
    readonly tool: string;
    readonly endpoint: HttpApiEndpoint.Top;
    /** The URL the arguments make, as `percentEncode` writes each path parameter: for display. */
    readonly url: string;
  }
>()("@mergeloop/api/ToolCall") {}

/** The Rust's `oneshot` of a route that is not the one asked for: 404, nothing in it. */
const notThisRoute = new NotFound({ message: "" });

/**
 * The group's routes, answered by its port. Each route's handler checks the endpoint the route
 * was built from, which Effect hands it with the request: in a tool call, a route built for any
 * endpoint but the call's answers 404 and runs no port. Typed by the port's shape, which `Port` derives
 * from the group: the builder's own types cannot follow a route list known only at runtime.
 */
export const serve = <N extends GroupName>(
  name: N,
): Layer.Layer<HttpApiGroup.Service<"MergeLoopApi", N>, never, Identifier<N>> => {
  const build = (handlers: Handlers) =>
    Effect.map(
      PORTS[name] as unknown as Effect.Effect<Record<string, (request: unknown) => unknown>>,
      (port) =>
        endpointsOf(name).reduce(
          (h, e) =>
            h.handle(e.identifier, (request) =>
              Effect.flatMap(Effect.serviceOption(ToolCall), (call) =>
                Option.isSome(call) &&
                (call.value.endpoint !== e ||
                  (request as { readonly endpoint?: unknown }).endpoint !== e)
                  ? Effect.fail(notThisRoute)
                  : (port[e.identifier]?.(request) as Effect.Effect<unknown>),
              ),
            ),
          handlers,
        ),
    );
  return HttpApiBuilder.group(RoutesApi, name, build as never) as unknown as Layer.Layer<
    HttpApiGroup.Service<"MergeLoopApi", N>,
    never,
    Identifier<N>
  >;
};

/** A port that answers each of the group's routes 501. */
export const notImplementedPort = <N extends GroupName>(name: N): PortShape<N> =>
  Object.fromEntries(
    endpointsOf(name).map((e) => [
      e.identifier,
      () =>
        Effect.fail(new NotImplemented({ message: `Not implemented yet: ${e.method} ${e.path}` })),
    ]),
  ) as unknown as PortShape<N>;

/** The group's port, answering each route 501. */
export const notImplemented = <N extends GroupName>(name: N): Layer.Layer<Identifier<N>> =>
  Layer.succeed(
    PORTS[name] as unknown as Context.Key<Identifier<N>, PortShape<N>>,
    notImplementedPort(name),
  );

/** Every group's routes, answered by its port. */
export const HandlersLive = Layer.mergeAll(
  serve("system"),
  serve("changelog"),
  serve("auth"),
  serve("webhooks"),
  serve("mcp"),
  serve("oauth"),
  serve("v1"),
  serve("queue"),
  serve("reviewStats"),
  serve("repos"),
  serve("need"),
  serve("pulls"),
  serve("agentReview"),
  serve("settings"),
  serve("reviewSettings"),
  serve("builds"),
  serve("billing"),
);

/** Every port but those in `except` answering 501. */
export const notImplementedExcept = <const E extends GroupName = never>(
  ...except: ReadonlyArray<E>
): Layer.Layer<Identifier<Exclude<GroupName, E>>> =>
  (Object.keys(PORTS) as Array<GroupName>)
    .filter((n) => !(except as ReadonlyArray<GroupName>).includes(n))
    .reduce(
      (layer: Layer.Layer<never>, n) => Layer.merge(layer, notImplemented(n) as Layer.Layer<never>),
      Layer.empty,
    ) as Layer.Layer<Identifier<Exclude<GroupName, E>>>;
