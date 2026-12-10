// The whole API in process, as the Worker will mount it: `RoutesApi`, its middlewares, the MCP
// server, and a port per group. Over auth's test world: the stores on SQLite in memory, GitHub
// faked, the clock at `T0`. A group's port is a spy unless the test gives it one: each route
// answers `spied`, and the spy keeps what it decoded.

import { ApiErrors, Body } from "@mergeloop/api/errors";
import { type GroupName, notImplemented, PORTS } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import { CallerMiddleware } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { type Options, world } from "../../auth/test/support.ts";
import { McpAuth, serving } from "../src/index.ts";

export { bearer, session, T0 } from "../../auth/test/support.ts";

/** What a spied route decoded. */
export interface Spied {
  readonly group: string;
  readonly endpoint: string;
  readonly params: unknown;
  readonly query: unknown;
  readonly payload: unknown;
  readonly authorization: string | undefined;
  /** The query as the route was handed it, before decoding. */
  readonly rawQuery: unknown;
  /** The body as the route was handed it, before decoding. */
  readonly rawBody: string;
}

const platform = Layer.mergeAll(
  Etag.layer,
  Path.layer,
  HttpPlatform.layer,
  FileSystem.layerNoop({}),
).pipe(Layer.provideMerge(FileSystem.layerNoop({})));

const groupEndpoints = (name: string): ReadonlyArray<HttpApiEndpoint.Top> =>
  Object.values(
    (RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)[name]?.endpoints ?? {},
  );

/** A port whose every route keeps what it decoded, and answers `spied`. */
const spyPort = (name: string, calls: Array<Spied>) =>
  Object.fromEntries(
    groupEndpoints(name).map((e) => [
      e.identifier,
      (request: {
        readonly params?: unknown;
        readonly query?: unknown;
        readonly payload?: unknown;
        readonly request: HttpServerRequest.HttpServerRequest;
      }) =>
        Effect.gen(function* () {
          const rawQuery = yield* HttpServerRequest.ParsedSearchParams;
          const rawBody = yield* Effect.orDie(request.request.text);
          calls.push({
            group: name,
            endpoint: e.identifier,
            params: request.params,
            query: request.query,
            payload: request.payload,
            authorization: request.request.headers.authorization,
            rawQuery,
            rawBody,
          });
          return HttpServerResponse.text("spied");
        }),
    ]),
  );

export interface AppOptions extends Options {
  /** Ports to use instead of a spy, by group. */
  readonly ports?: Partial<Record<GroupName, Layer.Layer<never>>>;
  /** Every port but MCP's answers 501, as `notImplemented`. */
  readonly unimplemented?: boolean;
}

/** The app, and the world it runs in. */
export const app = (options: AppOptions = {}) => {
  const w = world(options);
  const calls: Array<Spied> = [];
  const ports = (Object.keys(PORTS) as Array<GroupName>)
    .filter((n) => n !== "mcp")
    .map(
      (n) =>
        options.ports?.[n] ??
        (options.unimplemented
          ? (notImplemented(n) as Layer.Layer<never>)
          : (Layer.succeed(PORTS[n] as never, spyPort(n, calls) as never) as Layer.Layer<never>)),
    )
    .reduce((a: Layer.Layer<never>, b) => Layer.merge(a, b), Layer.empty);
  const middlewares = Layer.mergeAll(ApiErrors.layer, Body.layer, CallerMiddleware.layer);
  const routes = HttpApiBuilder.layer(RoutesApi).pipe(
    Layer.provide(serving({ version: "0.1.0" })),
    Layer.provide(McpAuth.layer),
    Layer.provide(ports),
    Layer.provide(middlewares),
    Layer.provide(platform),
  );
  /** Answers `request` as the Worker would. */
  const fetch = (request: Request) =>
    Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes as Layer.Layer<never, never, never>);
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request),
        ),
        Effect.scoped,
      );
      const web = HttpServerResponse.toWeb(response);
      return {
        status: web.status,
        headers: Object.fromEntries(web.headers.entries()),
        text: yield* Effect.promise(() => web.text()),
      };
    }).pipe(Effect.scoped);
  return { ...w, calls, fetch };
};

let ids = 0;

/** A JSON-RPC request to `/mcp`, as `token`. */
export const mcpRequest = (
  message: unknown,
  headers: Record<string, string> = { authorization: "Bearer tok" },
) =>
  new Request("http://localhost:8080/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });

/** A `tools/call` of `name` with `args`. */
export const toolCall = (name: string, args: unknown, token = "tok") =>
  mcpRequest(
    { jsonrpc: "2.0", id: ++ids, method: "tools/call", params: { name, arguments: args } },
    { authorization: `Bearer ${token}` },
  );
