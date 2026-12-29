// The MCP server's invariants, each a walk over every tool of `RoutesApi`:
//
// 1. Every tool's listing, its input schema derived from its route's schemas, is the one the Rust
//    serves (`Tool::listing` over `ROUTES`, read from `routes.rs`), byte for byte as serde_json
//    writes it; and `tools/list` answers them all, in the table's order.
// 2. Every tool call reaches exactly its route, with exactly its arguments: the path's in the path,
//    the others in the query of a GET or the body of anything else, and the caller's token.
// 3. A refusal of the route reaches the agent as the route answered it: the same status and text,
//    with the refusal's kind and the rate limit's wait in `_meta`.
// 4. Without a caller, every tool's route but the session's and the changelog's answers 401.
import { describe, expect, it } from "@effect/vitest";
import { toolsOf } from "@mergeloop/api";
import * as Errors from "@mergeloop/api/errors";
import { type GroupName, PORTS } from "@mergeloop/api/handlers";
import { RoutesApi } from "@mergeloop/api/routes";
import * as Effect from "effect/Effect";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import { axumPath, ROUTES, type RustRoute, rustListing } from "../../api/test/rust.ts";
import { stringify } from "../src/Json.ts";
import { listing } from "../src/Listing.ts";
import { toolList } from "../src/Server.ts";
import { app, mcpRequest, session, toolCall } from "./support.ts";

const TOOLS = toolsOf(RoutesApi);

const rustRouteOf = (endpoint: HttpApiEndpoint.Top): RustRoute => {
  const r = ROUTES.find((x) => x.method === endpoint.method && x.path === axumPath(endpoint.path));
  if (r === undefined) throw new Error(`no Rust route ${endpoint.method} ${endpoint.path}`);
  return r;
};

/** Bodies a route that takes its body whole accepts. */
const BODIES: Record<string, unknown> = {
  propose_repo_config: {
    label: "mergeloop",
    batch_size: 1,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    effort: "high",
    overrides: { rebase: null, fix: null, review: { provider: "openai", model: "gpt-5" } },
    verify: ["cargo test"],
    fix_ci: true,
    fix_ci_attempts: 2,
    branches: ["main"],
    up_to_date_paths: [],
    review: { enabled: null, bars: [{ kind: "security", bar: 70 }], depth: "deep" },
  },
  set_repo_defaults: {
    label: "mergeloop",
    batch_size: 1,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    effort: "high",
    overrides: { rebase: null, fix: null, review: null },
    fix_ci: false,
    fix_ci_attempts: 0,
  },
  set_review_settings: {
    enabled: true,
    bars: [{ kind: "other", bar: "always_ask" }],
    require_resolved: false,
    depth: "quick",
  },
};

/** A value of each argument the Rust's listing declares, every one given. */
const argumentsOf = (route: RustRoute): Record<string, unknown> => {
  const schema = rustListing(route) as {
    readonly name: string;
    readonly inputSchema: {
      readonly properties: Record<string, { readonly type: string; readonly enum?: string[] }>;
    };
  };
  return Object.fromEntries(
    Object.entries(schema.inputSchema.properties).map(([name, p]) => {
      if (name === "workspace") return [name, 1];
      if (name === "repo") return [name, "o/r"];
      if (p.enum !== undefined) return [name, p.enum[p.enum.length - 1]];
      switch (p.type) {
        case "integer":
          return [name, name === "days" ? 30 : 7];
        case "boolean":
          return [name, true];
        case "object":
          return [name, BODIES[schema.name]];
        default:
          return [name, `s-${name}`];
      }
    }),
  );
};

const PATH_NAMES = new Set(["workspace", "repo", "number", "provider", "login", "build"]);

/** The arguments that are not the path's: a `repo` is the path's only where the path has one. */
const ownArgs = (
  endpoint: HttpApiEndpoint.Top,
  tool: { readonly body: unknown },
  args: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(args).filter(
      ([k]) =>
        !PATH_NAMES.has(k) ||
        (k === "repo" && !endpoint.path.includes(":owner") && tool.body === undefined),
    ),
  );

const groupOf = (endpoint: HttpApiEndpoint.Top): string =>
  Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>).find((g) =>
    Object.values(g.endpoints).includes(endpoint),
  )?.identifier ?? "?";

const resultOf = (text: string) =>
  JSON.parse(text) as {
    readonly result: {
      readonly content: ReadonlyArray<{ readonly text: string }>;
      readonly isError: boolean;
      readonly _meta?: Record<string, unknown>;
    };
  };

describe("listings", () => {
  it("everyToolsListingIsTheRustsByteForByte", () => {
    expect(TOOLS.length).toBe(ROUTES.filter((r) => r.agent._tag === "Tool").length);
    for (const { endpoint, tool } of TOOLS) {
      expect(stringify(listing(endpoint, tool)), tool.name).toBe(
        stringify(rustListing(rustRouteOf(endpoint))),
      );
    }
  });

  it.effect("toolsListAnswersEveryToolInTheTablesOrder", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
        const rust = ROUTES.filter((r) => r.agent._tag === "Tool").map(rustListing);
        expect(res.text).toBe(stringify({ id: 2, jsonrpc: "2.0", result: { tools: rust } }));
        expect(stringify(toolList())).toBe(stringify({ tools: rust }));
      }),
    );
  });
});

describe("calls", () => {
  it.effect("everyToolCallReachesExactlyItsRouteWithExactlyItsArguments", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        for (const { endpoint, tool } of TOOLS) {
          const route = rustRouteOf(endpoint);
          const args = argumentsOf(route);
          a.calls.length = 0;
          const res = yield* a.fetch(toolCall(tool.name, args));
          const r = resultOf(res.text).result;
          expect(r, tool.name).toEqual({
            content: [{ type: "text", text: "spied" }],
            isError: false,
          });
          expect(a.calls.length, tool.name).toBe(1);
          const call = a.calls[0];
          expect(call?.group, tool.name).toBe(groupOf(endpoint));
          expect(call?.endpoint, tool.name).toBe(endpoint.identifier);
          expect(call?.authorization, tool.name).toBe("Bearer tok");
          // The path's arguments, decoded from the path.
          const params = (call?.params ?? {}) as Record<string, unknown>;
          const expected: Record<string, unknown> = {};
          for (const p of endpoint.path.split("/").filter((s) => s.startsWith(":"))) {
            const name = p.slice(1);
            expected[name] =
              name === "id"
                ? 1
                : name === "owner"
                  ? "o"
                  : name === "name"
                    ? "r"
                    : args[name === "id" ? "workspace" : name];
          }
          expect(params, tool.name).toEqual(expected);
          // The others, in the query or the body: exactly the arguments the route takes.
          const own = ownArgs(endpoint, tool, args);
          // The route was handed exactly these, and no path argument besides: a GET's query as
          // strings, anything else's body as serde_json writes the object.
          if (endpoint.method === "GET") {
            expect(call?.rawQuery, tool.name).toEqual(
              Object.fromEntries(Object.entries(own).map(([k, v]) => [k, String(v)])),
            );
          } else {
            expect(call?.rawBody, tool.name).toBe(
              stringify(tool.body === undefined ? own : own[tool.body.name]),
            );
          }
          const got = endpoint.method === "GET" ? call?.query : call?.payload;
          if (tool.body !== undefined) {
            expect(got, tool.name).toEqual(own[tool.body.name]);
          } else if (Object.keys(own).length === 0) {
            expect(got ?? {}, tool.name).toEqual({});
          } else {
            expect(got, tool.name).toEqual(own);
          }
        }
      }),
    );
  });

  it.effect("everyRequiredArgumentLeftOutIsNamedAndNoRouteRuns", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        let checked = 0;
        for (const { endpoint, tool } of TOOLS) {
          const route = rustRouteOf(endpoint);
          const required = (
            rustListing(route) as { readonly inputSchema: { readonly required: string[] } }
          ).inputSchema.required;
          for (const name of required) {
            const args = argumentsOf(route);
            delete args[name];
            a.calls.length = 0;
            const r = resultOf((yield* a.fetch(toolCall(tool.name, args))).text).result;
            expect([r.isError, r.content[0]?.text], `${tool.name} without ${name}`).toEqual([
              true,
              `Bad arguments: missing field \`${name}\`.`,
            ]);
            expect(a.calls, tool.name).toEqual([]);
            checked++;
          }
        }
        // Every required argument of every tool, as the Rust's listing has them: 71.
        expect(checked).toBe(
          ROUTES.flatMap((r) =>
            r.agent._tag === "Tool"
              ? (rustListing(r) as { readonly inputSchema: { readonly required: string[] } })
                  .inputSchema.required
              : [],
          ).length,
        );
        expect(checked).toBe(71);
      }),
    );
  });

  it.effect("aPathArgumentIsEncodedSoTheRouteGetsItWhole", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(toolCall("free_seat", { workspace: 1, login: "a?b#c%d e" }));
        expect(resultOf(res.text).result.isError, res.text).toBe(false);
        expect(a.calls[0]?.params).toEqual({ id: 1, login: "a?b#c%d e" });
      }),
    );
  });

  it.effect("aRepoNamesTheWorkspaceItIsIn", () => {
    // GitHub says the caller reads o/r, on which the App's installation is 1.
    const a = app({
      github: (call) => {
        if (call.path === "/repos/o/r")
          return [200, "", '{"id":501,"full_name":"o/r","permissions":{"pull":true}}'];
        if (call.path === "/repos/o/r/installation") return [200, "", '{"id":1}'];
        if (call.path === "/app/installations/1/access_tokens")
          return [201, "", '{"token":"ghs_x","expires_at":"2026-12-08T13:00:00Z"}'];
        return [404, "", "{}"];
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(toolCall("list_queue", { repo: "o/r" }));
        expect(resultOf(res.text).result.isError, res.text).toBe(false);
        expect(a.calls[0]?.params).toEqual({ id: 1 });
        expect(a.calls[0]?.query).toEqual({ repo: "o/r" });
      }),
    );
  });
});

/** A port for every group whose every route refuses with `refusal`. */
const refusing = (refusal: Errors.ApiError) =>
  Object.fromEntries(
    (Object.keys(PORTS) as Array<GroupName>)
      .filter((n) => n !== "mcp")
      .map((n) => {
        const group = (RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)[n];
        const port = Object.fromEntries(
          Object.values(group?.endpoints ?? {}).map((e) => [
            e.identifier,
            () => Effect.fail(refusal),
          ]),
        );
        return [n, Layer.succeed(PORTS[n] as never, port as never) as Layer.Layer<never>];
      }),
  );

/** Each refusal, and the status the Rust's `ApiError` answers it with. */
const STATUS: ReadonlyArray<number> = [400, 404, 409, 403, 503, 503, 500, 502];

const REFUSALS: ReadonlyArray<Errors.ApiError> = [
  new Errors.BadRequest({ message: "days must be from 1 to 365" }),
  new Errors.NotFound({ message: "no such workspace" }),
  Errors.refused("lost", "You no longer hold build 7."),
  Errors.refused("may_not_push", "GitHub says you may not push to o/r."),
  new Errors.Unavailable({ message: "GitHub's rate limit is used up.", retryAfterSecs: 42 }),
  new Errors.Unavailable({ message: "GitHub's rate limit is used up.", retryAfterSecs: 0 }),
  new Errors.Internal({ message: "the store is down" }),
  new Errors.BadGateway({ message: "ChatGPT did not answer." }),
];

describe("refusals", () => {
  REFUSALS.forEach((refusal, k) => {
    it.effect(`aRefusalReachesTheAgentAsTheRouteAnsweredIt: ${refusal._tag}`, () => {
      const a = app({ ports: refusing(refusal) });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          for (const { endpoint, tool } of TOOLS) {
            const args = argumentsOf(rustRouteOf(endpoint));
            const res = yield* a.fetch(toolCall(tool.name, args));
            // The route, as the dashboard calls it, with the same arguments.
            const own = ownArgs(endpoint, tool, args);
            const path = endpoint.path
              .replace(":id", "1")
              .replace(":owner/:name", "o/r")
              .replace(/:(\w+)/g, (_, p) => String(args[p]));
            const query = new URLSearchParams(
              Object.entries(own).map(([k, v]) => [k, String(v)]),
            ).toString();
            const direct = yield* a.fetch(
              endpoint.method === "GET"
                ? new Request(`http://localhost:8080${path}${query === "" ? "" : `?${query}`}`, {
                    headers: { authorization: "Bearer tok" },
                  })
                : new Request(`http://localhost:8080${path}`, {
                    method: endpoint.method,
                    headers: { authorization: "Bearer tok", "content-type": "application/json" },
                    body: JSON.stringify(tool.body === undefined ? own : own[tool.body.name]),
                  }),
            );
            const r = resultOf(res.text).result;
            expect(r.isError, tool.name).toBe(true);
            expect(direct.status, tool.name).toBe(STATUS[k]);
            // An internal error's reason is the log's: the answer says only `internal error`.
            if (refusal._tag === "Internal") {
              expect(direct.text, tool.name).toBe("internal error");
              expect(a.logs.some((l) => l.includes("the store is down"))).toBe(true);
            }
            const meta: Record<string, unknown> = { status: direct.status };
            if ("refusal" in refusal && refusal.refusal !== undefined) {
              meta.refusal = refusal.refusal;
            }
            if (
              (direct.status === 503 || direct.status === 429) &&
              direct.headers["retry-after"] !== undefined
            ) {
              meta.retry_after = Math.max(1, Number(direct.headers["retry-after"]));
            }
            expect(r._meta, tool.name).toEqual(meta);
            expect(r.content[0]?.text, tool.name).toBe(direct.text);
          }
        }),
      );
    });
  });

  it.effect("withoutACallerEveryToolsRouteButTheSessionsAndTheChangelogsIs401", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        for (const { endpoint, tool } of TOOLS) {
          if (["/api/session", "/api/changelog"].includes(endpoint.path)) continue;
          const path = endpoint.path
            .replace(":id", "1")
            .replace(":owner/:name", "acme/app")
            .replace(/:(\w+)/g, "7");
          const headers: ReadonlyArray<Record<string, string>> = [
            {},
            { authorization: "Bearer nope" },
            { cookie: "mp_session=nope" },
          ];
          for (const header of headers) {
            const res = yield* a.fetch(
              new Request(`http://localhost:8080${path}`, {
                method: endpoint.method,
                headers: { "content-type": "application/json", ...header },
                ...(endpoint.method === "GET" ? {} : { body: "{}" }),
              }),
            );
            expect(res.status, `${tool.name} ${JSON.stringify(header)}`).toBe(401);
          }
        }
        expect(a.calls).toEqual([]);
      }),
    );
  });
});
