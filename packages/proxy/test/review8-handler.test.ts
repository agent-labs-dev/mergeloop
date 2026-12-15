import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { after, handle, type ModelProxy, REAL_CLOCK } from "../src/handler.ts";
import { CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { text } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const cred: Credential = {
  kind: "apiKey",
  key: Redacted.make("sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ"),
};

const claudeReq = () => {
  const bytes = text(
    JSON.stringify({
      model: MODEL,
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    }),
  );
  return new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(bytes.length),
      "x-api-key": TOKEN,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219",
      accept: "application/json",
      "x-app": "cli",
    },
    body: bytes,
  });
};

describe("review 8 J7: transient cut failure when provider is unreachable still records refusal and returns 502", () => {
  it("retries cut once, records refusal, and returns 502 instead of throwing", async () => {
    const clock = new TestClock();
    const { record, memory } = memoryRecord(
      { token: TOKEN, running: true, deadline: T0 + 60_000, provider: "anthropic", model: MODEL },
      CAPS,
    );
    let cuts = 0;
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        cut: async (id) => {
          if (++cuts === 1) throw new Error("transient DO cut failure");
          return record.cut(id);
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies: new Bodies(undefined, undefined, clock.now),
      waitUntil: () => {},
      clock,
      fetch: async () => {
        throw new Error("network down");
      },
    };
    const res = await handle(proxy, claudeReq());
    expect([res.status, cuts, memory.refusals, memory.inFlight.size]).toEqual([502, 2, 1, 0]);
  });
});

describe("review 8 J8: REAL_CLOCK.after agrees with TestClock on boundary values", () => {
  it("does not throw on fractional ms, NaN, or Infinity", () => {
    expect(() => after(REAL_CLOCK, 0.5)).not.toThrow();
    // biome-ignore lint/suspicious/noDuplicateTestHooks: `after` here is the handler's, not a hook.
    expect(() => after(REAL_CLOCK, Number.NaN)).not.toThrow();
    // biome-ignore lint/suspicious/noDuplicateTestHooks: `after` here is the handler's, not a hook.
    expect(() => after(REAL_CLOCK, Number.POSITIVE_INFINITY)).not.toThrow();
    expect(REAL_CLOCK.after(0).aborted).toBe(true);
  });
});
