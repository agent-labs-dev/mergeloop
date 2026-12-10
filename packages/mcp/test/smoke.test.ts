import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { app, mcpRequest, session, toolCall } from "./support.ts";

describe("smoke", () => {
  it.effect("lists and calls", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const list = yield* a.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
        console.log(list.status, list.text.slice(0, 300));
        const call = yield* a.fetch(toolCall("list_queue", { workspace: 1, repo: "o/r" }));
        console.log(call.status, call.text, JSON.stringify(a.calls));
        expect(call.status).toBe(200);
      }),
    );
  });
});
