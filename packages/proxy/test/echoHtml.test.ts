import { readFileSync } from "node:fs";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { type Grant, UPSTREAMS } from "../src/grant.ts";
import type { Json } from "../src/json.ts";
import { responsesUsage, settle } from "../src/meter.ts";
import { type Call, relay } from "../src/relay.ts";
import { decide } from "../src/request.ts";
import type { Recorded, Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { drain, text } from "./upstream.ts";

it("refuses an echo that HTML escaping makes too large, or relays it and settles", async () => {
  const run = JSON.parse(
    readFileSync(
      new URL("../recordings/codex-openrouter-other-shell.json", import.meta.url),
      "utf8",
    ),
  ) as { requests: Array<Recorded> };
  const request = run.requests.findLast((r) => r.method === "POST") as Recorded;
  const body = JSON.parse(request.body);
  const tool = body.tools.find((t: { type: string }) => t.type === "function");
  tool.description = "<".repeat(200_000);
  const grant: Grant = {
    provider: "openrouter",
    model: body.model,
    credential: { kind: "apiKey", key: Redacted.make("sk-or-PLANTED-echo-html-credential") },
  };
  const decision = decide(
    {
      method: request.method,
      path: request.path,
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      body: text(JSON.stringify(body)),
    },
    grant,
    shapesJson as unknown as Shapes,
    UPSTREAMS,
  );
  if (decision._tag === "Refused") {
    expect(decision.status).toBe(400);
    expect(decision.refusal?.why).toContain("echo");
    return;
  }
  expect(decision._tag).toBe("Forward");
  if (decision._tag !== "Forward") return;
  const { input: _, ...echoed } = decision.value as Record<string, Json>;
  const usage = { input_tokens: 12, output_tokens: 7 };
  const data = {
    type: "response.completed",
    response: { ...echoed, id: "resp_html", status: "completed", output: [], usage },
  };
  // Go's encoding/json uses these escapes by default, without any change to the values.
  const encoded = JSON.stringify(data).replace(
    /[<>&]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  expect(JSON.parse(encoded)).toEqual(data);
  const ends: Array<string> = [];
  const call: Call = {
    api: "responses",
    grant,
    token: "job_PLANTED-echo-html-token",
    ledger: {
      settle: async (amount) => void ends.push(`settle:${amount}`),
      cut: async () => void ends.push("cut"),
      answered: async () => {},
    },
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const result = await drain(
    await relay(call, new Response(`event: response.completed\ndata: ${encoded}\n\n`)),
  );
  expect({ ended: result.ended, ends }).toEqual({
    ended: "close",
    ends: [`settle:${settle(grant, responsesUsage(usage))}`],
  });
});
