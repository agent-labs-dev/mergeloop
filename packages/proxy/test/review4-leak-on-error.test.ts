import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies, ISOLATE_BODIES, JOB_BODIES } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { text } from "./upstream.ts";

const shapes = shapesJson as Shapes;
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

const opusAccess = (): Access => ({
  token: TOKEN,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model: MODEL,
});

describe("review 4 F3: Bodies and inFlight leaks on transient JobRecord RPC failure", () => {
  it("releases Bodies when record.admit throws", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record } = memoryRecord(opusAccess(), CAPS);
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        admit: async () => {
          throw new Error("DO transient failure");
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () => new Response("{}", { status: 500 }),
    };
    await expect(handle(proxy, claudeReq())).rejects.toThrow("DO transient failure");
    expect(bodies.used).toBe(0);
  });

  it("releases Bodies and settles the reservation at 0 when the second record.access throws", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    let accessCalls = 0;
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        access: async () => {
          if (++accessCalls === 2) throw new Error("DO transient failure");
          return record.access();
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () => new Response("{}", { status: 500 }),
    };
    await expect(handle(proxy, claudeReq())).rejects.toThrow("DO transient failure");
    expect(bodies.used).toBe(0);
    expect(memory.inFlight.size).toBe(0);
  });
});
