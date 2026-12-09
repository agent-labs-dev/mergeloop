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
import { HandlersLive, McpHandlers, notImplemented } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import { Auth, AuthConfig, type Caller, refusalReply, toResponse } from "@mergeloop/auth";
import { Str } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  type HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { callError, fromRoute, type RouteAnswer, result, toolRequest } from "./Call.ts";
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

/** The routes, called in this process: what a tool call goes through. */
export class Dispatch extends Context.Service<
  Dispatch,
  { readonly call: (request: HttpClientRequest.HttpClientRequest) => Effect.Effect<RouteAnswer> }
>()("@mergeloop/mcp/Dispatch") {
  /**
   * `app`'s routes as one handler. `app` is `RoutesApi` with its handlers and middleware, built
   * without MCP's own routes, which no tool calls.
   */
  static readonly fromApp = <E, R>(app: Layer.Layer<never, E, R>) =>
    Layer.effect(
      Dispatch,
      Effect.gen(function* () {
        const handler = yield* HttpRouter.toHttpEffect(app);
        return Dispatch.of({
          call: (request) =>
            Effect.gen(function* () {
              let refusal: Errors.Refusal | undefined;
              const response = yield* handler.pipe(
                Effect.provideService(
                  HttpServerRequest.HttpServerRequest,
                  HttpServerRequest.fromClientRequest(request),
                ),
                Effect.provideService(
                  Errors.RefusalSlot,
                  Errors.RefusalSlot.of({
                    set: (r) => {
                      refusal = r;
                    },
                  }),
                ),
                Effect.scoped,
              );
              const text = yield* HttpServerResponse.toClientResponse(response, { request }).text;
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

/**
 * `RoutesApi` served with `ports`' handlers, MCP's routes left out: the app `Dispatch` calls.
 * Needs the middlewares' layers and the platform, as the Worker's own app does.
 */
export const appWithoutMcp = HttpApiBuilder.layer(RoutesApi).pipe(
  Layer.provide(HandlersLive),
  Layer.provide(notImplemented("mcp")),
);

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
  HttpServerResponse.text(body, { status, headers });

/** axum's `Json` takes `application/json` or any `+json` type. */
const isJson = (contentType: string | undefined): boolean => {
  const essence = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return essence === "application/json" || /^application\/[^/\s]+\+json$/.test(essence);
};

/** The bearer token of `Authorization: Bearer <token>`, trimmed: `None` without one. */
export const bearerOf = (authorization: string | undefined): Option.Option<string> => {
  if (authorization === undefined || !authorization.startsWith("Bearer ")) return Option.none();
  const token = Str.trim(authorization.slice("Bearer ".length));
  return token === "" ? Option.none() : Option.some(token);
};

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);

/** Options of the server: what `initialize` says of it. */
export interface McpOptions {
  /** `serverInfo.version`: the Rust says its crate's, `0.1.0`. */
  readonly version: string;
}

/** The MCP routes' handlers, as `McpHandlers` is the port of. */
export const make = (options: McpOptions) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const config = yield* AuthConfig;
    const dispatch = yield* Dispatch;

    /** Points an MCP client at the sign-in (RFC 9728), and anyone else at the header. */
    const unauthorized = text(
      401,
      "Sign in, or pass a GitHub token: `Authorization: Bearer <token>`.",
      {
        "www-authenticate": `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp"`,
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
        if (!isJson(request.headers["content-type"])) {
          return text(415, "Expected request with `Content-Type: application/json`");
        }
        const raw = yield* Effect.orDie(request.text);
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

    return McpHandlers.of({
      post: ({ request }) => post(request),
      /** No server-sent events: everything is answered in the POST. */
      get: () => Effect.succeed(HttpServerResponse.empty({ status: 405 })),
    });
  });

/** The MCP routes' port. */
export const layer = (options: McpOptions) => Layer.effect(McpHandlers, make(options));
