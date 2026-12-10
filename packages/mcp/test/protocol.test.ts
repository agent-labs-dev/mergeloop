// The MCP protocol as `crates/web/src/lib.rs`'s tests hold it, ported: who may call, what each
// method answers, and what a tool says went wrong before its route answered.
import { describe, expect, it } from "@effect/vitest";
import * as Errors from "@mergeloop/api/errors";
import { notImplementedPort, ReposHandlers } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { INSTRUCTIONS } from "../src/Server.ts";
import { app, mcpRequest, session, toolCall } from "./support.ts";

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

const textOf = (
  body: string,
): { readonly isError: boolean; readonly text: string; readonly meta: unknown } => {
  const r = JSON.parse(body).result;
  return { isError: r.isError, text: r.content[0].text, meta: r._meta };
};

describe("who may call", () => {
  it.effect("mcpTakesAGitHubTokenOrASessionThatHoldsOne", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old");
        yield* session("bare", { github: null });
        const none = yield* a.fetch(mcpRequest(ping, {}));
        expect(none.status).toBe(401);
        // Where an MCP client finds the sign-in.
        expect(none.headers["www-authenticate"]).toBe(
          'Bearer resource_metadata="http://localhost:8080/.well-known/oauth-protected-resource/mcp"',
        );
        expect(none.text).toBe("Sign in, or pass a GitHub token: `Authorization: Bearer <token>`.");
        // The dashboard's cookie is not enough.
        const cookie = yield* a.fetch(mcpRequest(ping, { cookie: "mp_session=old" }));
        expect(cookie.status).toBe(401);
        // A session without a GitHub token cannot act: the client signs in again.
        const bare = yield* a.fetch(mcpRequest(ping, { authorization: "Bearer bare" }));
        expect(bare.status).toBe(401);
        // `strip_prefix("Bearer ")`: the scheme as written, not in any case.
        const lower = yield* a.fetch(mcpRequest(ping, { authorization: "bearer old" }));
        expect(lower.status).toBe(401);
        const empty = yield* a.fetch(mcpRequest(ping, { authorization: "Bearer   " }));
        expect(empty.status).toBe(401);
        const old = yield* a.fetch(mcpRequest(ping, { authorization: "Bearer  old " }));
        expect(old.text).toBe('{"id":1,"jsonrpc":"2.0","result":{}}');
      }),
    );
  });

  it.effect("aBodyAxumWouldRefuseIsRefusedBeforeTheCaller", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const plain = yield* a.fetch(
          new Request("http://localhost:8080/mcp", {
            method: "POST",
            headers: { "content-type": "text/plain" },
            body: "{}",
          }),
        );
        expect([plain.status, plain.text]).toEqual([
          415,
          "Expected request with `Content-Type: application/json`",
        ]);
        const broken = yield* a.fetch(mcpRequest("{", {}));
        expect(broken.status).toBe(400);
        expect(broken.text.startsWith("Failed to parse the request body as JSON: ")).toBe(true);
        const textSuffixed = yield* a.fetch(
          new Request("http://localhost:8080/mcp", {
            method: "POST",
            headers: { "content-type": "text/foo+json" },
            body: "{}",
          }),
        );
        expect(textSuffixed.status).toBe(415);
        const suffixed = yield* a.fetch(
          new Request("http://localhost:8080/mcp", {
            method: "POST",
            headers: { "content-type": "application/vnd.api+json; charset=utf-8" },
            body: "{}",
          }),
        );
        expect(suffixed.status).toBe(401);
      }),
    );
  });
});

describe("the protocol", () => {
  it.effect("mcpSpeaksTheProtocol", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old");
        const auth = { authorization: "Bearer old" };
        const init = (version: string) =>
          mcpRequest(
            {
              jsonrpc: "2.0",
              id: "a",
              method: "initialize",
              params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "t" } },
            },
            auth,
          );
        const known = yield* a.fetch(init("2025-03-26"));
        expect(known.text).toBe(
          JSON.stringify({
            id: "a",
            jsonrpc: "2.0",
            result: {
              capabilities: { tools: {} },
              instructions: INSTRUCTIONS,
              protocolVersion: "2025-03-26",
              serverInfo: { name: "mergeloop", version: "0.1.0" },
            },
          }),
        );
        expect(known.headers["content-type"]).toBe("application/json");
        // A version it does not know gets the newest it does.
        const unknown = yield* a.fetch(init("1999-01-01"));
        expect(JSON.parse(unknown.text).result.protocolVersion).toBe("2025-06-18");
        const none = yield* a.fetch(
          mcpRequest({ jsonrpc: "2.0", id: 9, method: "initialize" }, auth),
        );
        expect(JSON.parse(none.text).result.protocolVersion).toBe("2025-06-18");

        const notified = yield* a.fetch(
          mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, auth),
        );
        expect([notified.status, notified.text]).toEqual([202, ""]);
        const answer = yield* a.fetch(mcpRequest({ jsonrpc: "2.0", id: 4, result: {} }, auth));
        expect(answer.status).toBe(202);
        const batch = yield* a.fetch(mcpRequest([ping], auth));
        expect(batch.status).toBe(202);
        // The Rust reads no `jsonrpc` of a request: one without it is answered all the same.
        const bare = yield* a.fetch(mcpRequest({ id: 5, method: "ping" }, auth));
        expect(bare.text).toBe('{"id":5,"jsonrpc":"2.0","result":{}}');
        // An `id` of null is an id: it is answered.
        const nullId = yield* a.fetch(
          mcpRequest({ jsonrpc: "2.0", id: null, method: "ping" }, auth),
        );
        expect(nullId.text).toBe('{"id":null,"jsonrpc":"2.0","result":{}}');

        const list = yield* a.fetch(
          mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, auth),
        );
        const tools: ReadonlyArray<{
          readonly name: string;
          readonly inputSchema: { readonly required: ReadonlyArray<string> };
          readonly annotations: Record<string, boolean>;
        }> = JSON.parse(list.text).result.tools;
        const tool = (name: string) => tools.find((t) => t.name === name);
        // The repo names the workspace.
        expect(tool("queue_pull")?.inputSchema.required).toEqual(["repo", "number"]);
        expect(tool("queue_pull")?.annotations.readOnlyHint).toBe(false);
        expect(tool("list_repos")?.inputSchema.required).toEqual(["workspace"]);
        expect(tool("delete_api_key")?.annotations.destructiveHint).toBe(true);

        const other = yield* a.fetch(
          mcpRequest({ jsonrpc: "2.0", id: 3, method: "resources/list" }, auth),
        );
        expect(other.text).toBe(
          '{"error":{"code":-32601,"message":"no method resources/list"},"id":3,"jsonrpc":"2.0"}',
        );

        const get = yield* a.fetch(new Request("http://localhost:8080/mcp"));
        expect([get.status, get.text]).toEqual([405, ""]);
      }),
    );
  });
});

describe("a tool says what went wrong", () => {
  it.effect("anMcpToolTellsTheAgentWhatWentWrong", () => {
    const a = app({ hostedApp: false });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const call = (name: string, args: unknown) =>
          Effect.map(a.fetch(toolCall(name, args)), (r) => textOf(r.text));
        expect(yield* call("merge_now", {})).toEqual({
          isError: true,
          text: "No tool merge_now.",
          meta: { status: 400 },
        });
        // A tool's name, exactly: no case folded, no space trimmed.
        expect((yield* call("LIST_QUEUE", { workspace: 1 })).text).toBe("No tool LIST_QUEUE.");
        expect((yield* call(" list_queue", { workspace: 1 })).text).toBe("No tool  list_queue.");
        expect((yield* call("queue_pull", { repo: "acme/app" })).text).toBe(
          "Bad arguments: missing field `number`.",
        );
        // A repo names the workspace: a call with neither says so.
        const neither =
          "Bad arguments: pass `repo` as owner/name, or sign in to MergeLoop and pass `workspace`.";
        expect((yield* call("list_queue", {})).text).toBe(neither);
        expect((yield* call("list_history", { days: 7 })).text).toBe(neither);
        expect((yield* call("queue_pull", { repo: "acme", number: 7 })).text).toBe(
          "`repo` must be owner/name.",
        );
        expect((yield* call("queue_pull", { repo: 7, number: 7 })).text).toBe(
          "`repo` must be owner/name.",
        );
        // Before it asks GitHub anything.
        expect(yield* call("pull_status", { repo: "acme/app", number: 7 })).toEqual({
          isError: true,
          text: "No GitHub App yet.",
          meta: { status: 409 },
        });
        expect((yield* call("list_repos", [])).text).toBe("Bad arguments: not an object.");
        expect((yield* call("list_repos", null)).text).toBe("Bad arguments: not an object.");
        expect((yield* call("list_repos", { workspace: { id: 1 } })).text).toBe(
          "Bad arguments: `workspace` must be a string, number or boolean.",
        );
        expect((yield* call("list_events", { workspace: 1, repo: "o/r", pr: [1] })).text).toBe(
          "Bad arguments: `pr` must be a string, number or boolean.",
        );
        expect(a.calls).toEqual([]);
        // Without `arguments`, the call has none.
        const bare = yield* a.fetch(
          new Request("http://localhost:8080/mcp", {
            method: "POST",
            headers: { authorization: "Bearer tok", "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "get_changelog" },
            }),
          }),
        );
        expect(textOf(bare.text)).toEqual({ isError: false, text: "spied", meta: undefined });
      }),
    );
  });

  it.effect("aRequestTheRouteRefusesIsRefusedAsAxumRefusesIt", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const query = textOf(
          (yield* a.fetch(toolCall("list_history", { workspace: 1, days: "many" }))).text,
        );
        expect(query.meta).toEqual({ status: 400 });
        expect(query.text.startsWith("Failed to deserialize query string: ")).toBe(true);
        const body = textOf(
          (yield* a.fetch(toolCall("set_repo", { workspace: 1, repo: "o/r", enabled: "yes" })))
            .text,
        );
        expect(body.meta).toEqual({ status: 422 });
        expect(
          body.text.startsWith("Failed to deserialize the JSON body into the target type: "),
        ).toBe(true);
        expect(a.calls).toEqual([]);
      }),
    );
  });

  it.effect("aRouteThatAnswersNothingIsDone", () => {
    const a = app({
      ports: {
        repos: Layer.succeed(ReposHandlers, {
          ...notImplementedPort("repos"),
          setRepo: () => Effect.void,
        }) as Layer.Layer<never>,
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(toolCall("set_repo", { workspace: 1, repo: "o/r" }));
        expect(textOf(res.text)).toEqual({ isError: false, text: "Done.", meta: undefined });
        const todo = yield* a.fetch(toolCall("list_repos", { workspace: 1 }));
        expect(textOf(todo.text)).toEqual({
          isError: true,
          text: "Not implemented yet: GET /api/w/:id/repos",
          meta: { status: 501 },
        });
      }),
    );
  });

  it.effect("theRouteChecksWhoMayNotTheTool", () => {
    // `list_repos` as its handler will begin: the caller's workspace, or its refusal.
    const a = app({
      ports: {
        repos: Layer.succeed(ReposHandlers, {
          ...notImplementedPort("repos"),
          repos: ({ params }) =>
            Effect.gen(function* () {
              const caller = yield* CurrentCaller;
              // A number past what JavaScript holds is no workspace: "no such".
              if (typeof params.id !== "number") {
                return yield* new Errors.NotFound({ message: "no such workspace" });
              }
              return yield* caller.workspace(params.id).pipe(
                Effect.as([]),
                Effect.catch((e) => Effect.flatMap(Errors.fromAuth(e, 0), Effect.fail)),
              );
            }),
        }) as Layer.Layer<never>,
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        expect(textOf((yield* a.fetch(toolCall("list_repos", { workspace: 1 }))).text)).toEqual({
          isError: false,
          text: "[]",
          meta: undefined,
        });
        expect(textOf((yield* a.fetch(toolCall("list_repos", { workspace: 2 }))).text)).toEqual({
          isError: true,
          text: "no such workspace",
          meta: { status: 404 },
        });
      }),
    );
  });

  it.effect("aWorkspaceOfARepoThatFailsIsAnInternalError", () => {
    const a = app({ github: () => [500, "", "{}"] });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(toolCall("list_queue", { repo: "o/r" }));
        expect(textOf(res.text)).toEqual({
          isError: true,
          text: "Internal error.",
          meta: { status: 500 },
        });
        expect(a.logs.some((l) => l.includes("MCP error") && l.includes("list_queue"))).toBe(true);
      }),
    );
  });

  it.effect("mcpSaysTheCallersGitHubRateLimitIsUsedUpAndWhenToAskAgain", () => {
    const a = app({
      github: (call) =>
        call.path === "/rate_limit"
          ? [200, "", "{}"]
          : [403, "", '{"message":"You have exceeded a secondary rate limit."}'],
    });
    return a.run(
      Effect.gen(function* () {
        const res = yield* a.fetch(toolCall("pull_status", { repo: "o/r", number: 5 }, "ghp_dev"));
        const r = textOf(res.text);
        expect(r.isError, res.text).toBe(true);
        expect(r.text).toContain("rate limit is used up");
        expect(r.text).toContain("resets at");
        const meta = r.meta as { status: number; retry_after: number };
        expect(meta.status).toBe(503);
        expect(meta.retry_after).toBeGreaterThanOrEqual(50);
        expect(meta.retry_after).toBeLessThanOrEqual(60);
      }),
    );
  });
});
