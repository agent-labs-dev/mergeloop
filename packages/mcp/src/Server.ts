// The MCP server at `/mcp`, for coding agents: a tool for each route of `RoutesApi` that has one,
// so an agent does what the dashboard does. `crates/web/src/mcp.rs`. The bearer token is a
// GitHub token, or a MergeLoop session from signing in through `/oauth`, which holds one; either
// way an agent acts as the person or bot the GitHub token is for, and GitHub checks what they may
// do. Streamable HTTP without sessions: each POST carries one JSON-RPC message, answered as JSON.
//
// Nothing here is written beside the table: the tool list, each tool's input schema and each
// call are derived from `RoutesApi`, and a call is its route, run in this process as the caller.
import { toolsOf } from "@mergeloop/api";
import * as Errors from "@mergeloop/api/errors";
import { HandlersLive, McpHandlers, notImplemented, ToolCall } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import {
  Auth,
  AuthConfig,
  type AuthError,
  type Caller,
  CallerMiddleware,
  percentEncode,
  refusalReply,
  toResponse,
} from "@mergeloop/auth";
import { Str } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  HttpClientRequest,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  callError,
  fromRoute,
  type RouteAnswer,
  type RouteInput,
  result,
  toolRequest,
} from "./Call.ts";
import { stringify } from "./Json.ts";
import { listing } from "./Listing.ts";

/** The newest first: the protocol versions this server speaks. */
export const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export const INSTRUCTIONS =
  "MergeLoop is the merge queue of the repos it is installed on. Queue a PR with `queue_pull` instead of merging it, then call `next_need` until it merges: it says what the PR needs of you next, and what to do about it. `pull_status` says where it is. The other tools do what the MergeLoop dashboard does. Calls act as the GitHub user or bot you connected as. A GitHub token reaches single repos: the tools for a whole workspace need a MergeLoop sign-in.";

/** Every tool, in the table's order, with its route. */
export const TOOLS = toolsOf(RoutesApi);

/** `tools/list`'s answer. */
export const toolList = (): unknown => ({
  tools: TOOLS.map(({ endpoint, tool }) => listing(endpoint, tool)),
});

/** What `serve` leaves in context for a group: its handlers, and a route for each, in one order. */
interface GroupService {
  readonly routes: ReadonlyArray<HttpRouter.Route<unknown, unknown>>;
  readonly handlers: ReadonlyMap<string, { readonly endpoint: HttpApiEndpoint.Top }>;
}

const GROUPS = Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>);

/**
 * Each endpoint's own route, from the group services `HttpApiBuilder.group` left in `context`:
 * Effect keeps a group's handlers and routes as two lists in one order, which is its internals'
 * business, so they are used only where everything that ties a route to its endpoint holds: the
 * lists the same length; each route the method and path of the endpoint at its place; each
 * endpoint the table's own, under its own name, once; no method and path twice. A group where
 * anything does not hold has no routes here, and each call of it answers 404: never another
 * route. (`serve` checks again, inside the route, that the route was built from the endpoint.)
 */
export const ownRoutes = (
  context: Context.Context<never>,
): ReadonlyMap<HttpApiEndpoint.Top, HttpRouter.Route<unknown, unknown>> => {
  const own = new Map<HttpApiEndpoint.Top, HttpRouter.Route<unknown, unknown>>();
  for (const group of GROUPS) {
    const service = context.mapUnsafe.get(group.key) as GroupService | undefined;
    if (service === undefined) continue;
    const entries = [...service.handlers.entries()];
    if (entries.length !== service.routes.length) continue;
    const pairs = new Map<HttpApiEndpoint.Top, HttpRouter.Route<unknown, unknown>>();
    const seen = new Set<string>();
    const holds = entries.every(([name, { endpoint }], i) => {
      const route = service.routes[i];
      const key = `${endpoint.method} ${endpoint.path}`;
      const ok =
        route !== undefined &&
        name === endpoint.identifier &&
        group.endpoints[name] === endpoint &&
        route.method === endpoint.method &&
        route.path === endpoint.path &&
        Option.isNone(route.prefix) &&
        !seen.has(key) &&
        !pairs.has(endpoint);
      seen.add(key);
      if (ok) pairs.set(endpoint, route);
      return ok;
    });
    if (holds) for (const [endpoint, route] of pairs) own.set(endpoint, route);
  }
  return own;
};

/**
 * The URL a tool call's arguments make, for display alone: each path parameter and query value
 * percent-encoded, dots too, so no reader takes a segment for `.` or `..`.
 */
export const displayUrl = (input: RouteInput): string => {
  const encode = (v: string) => percentEncode(v).replace(/\./g, "%2E");
  const path = input.endpoint.path.replace(/:(\w+)/g, (_, p: string) =>
    encode(input.params[p] ?? ""),
  );
  const query = Object.entries(input.query)
    .map(([k, v]) => `${encode(k)}=${encode(v)}`)
    .join("&");
  return query === "" ? path : `${path}?${query}`;
};

/** The Rust's `oneshot` of a route that is not there: a 404 with nothing in it. */
const NOT_FOUND: RouteAnswer = { status: 404, text: "", refusal: undefined, retryAfter: undefined };

/**
 * A tool's route, called in this process: the tool's endpoint, by identity, and no other. It runs
 * the route `HttpApiBuilder.group` built for that endpoint (its middlewares, its decoding, its
 * handler) with the call's path parameters, query and body handed over already separated, so no
 * argument is ever parsed as a URL or matched by a router. The request it reads carries the
 * caller's token, the body, and the endpoint's own path template as its URL.
 */
export class Dispatch extends Context.Service<
  Dispatch,
  { readonly call: (input: RouteInput) => Effect.Effect<RouteAnswer> }
>()("@mergeloop/mcp/Dispatch") {
  /**
   * Over `handlers`: the group layers of `RoutesApi` (`HandlersLive` with its ports), built once.
   * MCP's own routes are left out, as no tool calls them.
   */
  static readonly fromHandlers = <A, E, R>(handlers: Layer.Layer<A, E, R>) =>
    Layer.effect(
      Dispatch,
      Effect.gen(function* () {
        const context = yield* Layer.build(handlers);
        const routes = ownRoutes(context);
        return Dispatch.of({
          call: (input) =>
            Effect.gen(function* () {
              const route = routes.get(input.endpoint);
              if (route === undefined) return NOT_FOUND;
              let refusal: Errors.Refusal | undefined;
              const headers: Record<string, string> = { authorization: input.authorization };
              // Made for the endpoint's own path; its URL then set, unparsed, to the one the
              // arguments make, for display: nothing routes it.
              let client = HttpClientRequest.make(input.endpoint.method as "GET")(
                `http://mergeloop${input.endpoint.path}`,
                { headers },
              );
              if (input.body !== undefined) {
                client = HttpClientRequest.bodyText(client, input.body, "application/json");
              }
              const url = displayUrl(input);
              const request = HttpServerRequest.fromClientRequest(client).modify({ url });
              const response = yield* route.handler.pipe(
                Effect.provideService(HttpServerRequest.HttpServerRequest, request),
                Effect.provideService(
                  ToolCall,
                  ToolCall.of({ tool: input.tool, endpoint: input.endpoint, url }),
                ),
                Effect.provideService(HttpServerRequest.ParsedSearchParams, input.query),
                Effect.provideService(HttpRouter.RouteContext, { params: input.params, route }),
                Effect.provideService(
                  Errors.RefusalSlot,
                  Errors.RefusalSlot.of({
                    set: (r) => {
                      refusal = r;
                    },
                  }),
                ),
                // As the server answers a failure it was not given an answer for.
                Effect.catchCause((cause) =>
                  Effect.map(HttpServerError.causeResponse(cause), ([r]) => r),
                ),
                Effect.scoped,
              );
              const text = yield* HttpServerResponse.toClientResponse(response, {
                request: client,
              }).text;
              return {
                status: response.status,
                text,
                refusal,
                retryAfter: response.headers["retry-after"],
              };
            }).pipe(Effect.orDie) as Effect.Effect<RouteAnswer>,
        });
      }),
    );
}

/** The groups' handlers `Dispatch` runs: every group of `RoutesApi`, MCP's answering 501. */
export const handlersWithoutMcp = HandlersLive.pipe(Layer.provide(notImplemented("mcp")));

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(body, { status, headers });

/** The bearer token of `Authorization: Bearer <token>`, trimmed: `None` without one. */
export const bearerOf = (authorization: string | undefined): Option.Option<string> => {
  if (authorization === undefined || !authorization.startsWith("Bearer ")) return Option.none();
  const token = Str.trim(authorization.slice("Bearer ".length));
  return token === "" ? Option.none() : Option.some(token);
};

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

/** What the server asks of auth: who a bearer token is, and where users reach MergeLoop. */
export class McpAuth extends Context.Service<
  McpAuth,
  {
    /** `bearer_caller`: `None` when the token is neither a session nor a GitHub token. */
    readonly bearerCaller: (
      bearer: Redacted.Redacted<string>,
    ) => Effect.Effect<Option.Option<Caller>, AuthError>;
    /** Where the sign-in's metadata is: `{publicUrl}/.well-known/…`. */
    readonly publicUrl: string;
  }
>()("@mergeloop/mcp/McpAuth") {
  /** From `@mergeloop/auth`'s `Auth` and `AuthConfig`. */
  static readonly layer: Layer.Layer<McpAuth, never, Auth | AuthConfig> = Layer.effect(
    McpAuth,
    Effect.gen(function* () {
      const auth = yield* Auth;
      const config = yield* AuthConfig;
      return McpAuth.of({ bearerCaller: auth.bearerCaller, publicUrl: config.publicUrl });
    }),
  );
}

/**
 * Who calls, as one thing: the route's caller (`CallerMiddleware`) and MCP's bearer (`McpAuth`),
 * which must come from the same sessions, so a Worker swaps both or neither.
 */
export type Callers = CallerMiddleware | McpAuth;

/** Both, from `@mergeloop/auth`: what a Worker with sessions provides. */
export const callersFromAuth: Layer.Layer<Callers, never, Auth | AuthConfig> = Layer.mergeAll(
  CallerMiddleware.layer,
  McpAuth.layer,
);

/** Options of the server: what `initialize` says of it. */
export interface McpOptions {
  /** `serverInfo.version`: the Rust says its crate's, `0.1.0`. */
  readonly version: string;
  /**
   * Runs around each request to `/mcp`, the bearer's check and the tool's route both: the
   * Worker's `oneClock`, so the request reads the time once.
   */
  readonly around?: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/** The MCP routes' handlers, as `McpHandlers` is the port of. */
export const make = (options: McpOptions) =>
  Effect.gen(function* () {
    const auth = yield* McpAuth;
    const dispatch = yield* Dispatch;

    /** Points an MCP client at the sign-in (RFC 9728), and anyone else at the header. */
    const unauthorized = text(
      401,
      "Sign in, or pass a GitHub token: `Authorization: Bearer <token>`.",
      {
        "www-authenticate": `Bearer resource_metadata="${auth.publicUrl}/.well-known/oauth-protected-resource/mcp"`,
      },
    );

    const initialize = (params: unknown) => {
      const asked = isObject(params) ? params.protocolVersion : undefined;
      return {
        protocolVersion: VERSIONS.find((v) => v === asked) ?? VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "mergeloop", version: options.version },
        instructions: INSTRUCTIONS,
      };
    };

    /** A tool's result: its route's answer. Its errors are the tool's, not the protocol's. */
    const call = (caller: Caller, bearer: string, params: unknown) =>
      Effect.gen(function* () {
        const name = isObject(params) && typeof params.name === "string" ? params.name : "";
        const args = isObject(params) && "arguments" in params ? params.arguments : {};
        const found = TOOLS.find((t) => t.tool.name === name);
        if (found === undefined) {
          return result(Option.some({ _tag: "Status", status: 400, text: `No tool ${name}.` }), "");
        }
        const outcome = yield* toolRequest(found.endpoint, found.tool, args, bearer, (repo) =>
          Effect.catch(caller.workspaceOf(repo), (e) =>
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
              Effect.flatMap(Errors.fromAuth(e, now), Effect.fail),
            ),
          ),
        ).pipe(
          Effect.mapError(callError),
          Effect.flatMap((request) => Effect.flatMap(dispatch.call(request), fromRoute)),
          Effect.result,
        );
        if (outcome._tag === "Success") return result(Option.none(), outcome.success);
        if (outcome.failure._tag === "Internal") {
          yield* Effect.logError("MCP error").pipe(Effect.annotateLogs({ tool: name }));
        }
        return result(Option.some(outcome.failure), "");
      });

    const post = (request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        // axum's `Json` extractor runs before the handler, so a body it refuses is refused first.
        if (!Errors.isJsonContentType(request.headers["content-type"])) {
          return text(415, Errors.JSON_CONTENT_TYPE);
        }
        // Buffered as axum buffers it, up to the route's limit (`BodyLimit`): past it, a 413.
        const read = yield* Effect.result(Errors.bodyText(request));
        if (read._tag === "Failure") return Errors.toResponse(read.failure);
        const raw = read.success;
        let message: unknown;
        try {
          message = JSON.parse(raw);
        } catch (e) {
          return text(400, `Failed to parse the request body as JSON: ${(e as Error).message}`);
        }
        const bearer = bearerOf(request.headers.authorization);
        if (Option.isNone(bearer)) return unauthorized;
        const caller = yield* Effect.result(auth.bearerCaller(Redacted.make(bearer.value)));
        if (caller._tag === "Failure") {
          return toResponse(yield* refusalReply(caller.failure, yield* Clock.currentTimeMillis));
        }
        if (Option.isNone(caller.success)) return unauthorized;
        // A notification, or the client's answer to a request: nothing to answer.
        if (!isObject(message) || !("id" in message) || typeof message.method !== "string") {
          return HttpServerResponse.empty({ status: 202 });
        }
        const { id, method } = message;
        const params = message.params ?? null;
        let answer: { readonly result: unknown } | { readonly error: unknown };
        switch (method) {
          case "initialize":
            answer = { result: initialize(params) };
            break;
          case "ping":
            answer = { result: {} };
            break;
          case "tools/list":
            answer = { result: toolList() };
            break;
          case "tools/call":
            answer = { result: yield* call(caller.success.value, bearer.value, params) };
            break;
          default:
            answer = { error: { code: -32601, message: `no method ${method}` } };
        }
        return HttpServerResponse.text(stringify({ jsonrpc: "2.0", id, ...answer }), {
          contentType: "application/json",
        });
      });

    const around = options.around ?? ((self) => self);
    return McpHandlers.of({
      post: ({ request }) => around(post(request)),
      /** No server-sent events: everything is answered in the POST. */
      get: () => Effect.succeed(HttpServerResponse.empty({ status: 405 })),
    });
  });

/** The MCP routes' port. */
export const layer = (options: McpOptions) => Layer.effect(McpHandlers, make(options));

/**
 * Every group's routes, MCP's answered by this server and its tools by `Dispatch`: what the Worker
 * mounts under `HttpApiBuilder.layer(RoutesApi)`. Needs every other port, the middlewares'
 * layers, and `McpAuth`.
 */
export const serving = (options: McpOptions) =>
  HandlersLive.pipe(
    Layer.provide(layer(options)),
    Layer.provide(Dispatch.fromHandlers(handlersWithoutMcp)),
  );
