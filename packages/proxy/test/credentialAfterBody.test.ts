// The workspace's credential is read only for a body the proxy would send: one bounded, read whole
// and checked first, so a body no CLI sends asks nothing of the vault. A credential the workspace
// has none of, or one that cannot be given, is the proxy's own answer, a 401, with nothing sent.
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { CAPS, memoryRecord } from "../src/job.ts";
import { TestClock } from "./clock.ts";
import { access, BODY, bodyOf, credential, HEADERS, shapes } from "./handlerHarness.ts";
import { text } from "./upstream.ts";

/** One call of `body`, the credential port answering `given`; what the proxy asked, in order. */
const call = async (body: Uint8Array, given: () => Promise<typeof credential | null>) => {
  const clock = new TestClock();
  const { record, memory } = memoryRecord(access(), CAPS);
  const asked: Array<string> = [];
  const roomAtAnswer: Array<number> = [];
  const bodies = new Bodies(undefined, undefined, clock.now);
  const proxy: ModelProxy = {
    job: "job-a",
    record: {
      ...record,
      admit: (...a) => {
        asked.push("admit");
        return record.admit(...a);
      },
      // The body's room, as the call's end is written.
      answered: (outcome) => {
        roomAtAnswer.push(bodies.used);
        return record.answered(outcome);
      },
    },
    credential: () => {
      asked.push("credential");
      return given();
    },
    shapes,
    upstreams: UPSTREAMS,
    bodies,
    waitUntil: () => {},
    clock,
    fetch: async () => {
      asked.push("fetch");
      return new Response("data: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  };
  const res = await handle(
    proxy,
    new Request("http://proxy/anthropic/v1/messages?beta=true", {
      method: "POST",
      headers: { ...HEADERS, "content-length": String(body.length) },
      body,
    }),
  );
  const said = await res.text();
  return { res, said, asked, memory, bodies, roomAtAnswer };
};

describe("the workspace's credential, read for a body the proxy would send", () => {
  it("is not read for a body no CLI sends, nor for another model's", async () => {
    for (const body of [text("x"), text("{}"), bodyOf("another-model")]) {
      const r = await call(body, async () => credential);
      expect(r.res.status).toBe(400);
      expect(r.asked).toEqual([]);
      expect(r.bodies.used).toBe(0);
    }
  });

  it("is read once the body is checked, before the call is admitted", async () => {
    const r = await call(BODY, async () => credential);
    expect(r.res.status).toBe(200);
    expect(r.asked).toEqual(["credential", "admit", "fetch"]);
  });

  it("that cannot be given is the proxy's own 401, nothing admitted or sent", async () => {
    const r = await call(BODY, () => Promise.reject(new Error("the vault could not be read")));
    expect(r.res.status).toBe(401);
    expect(r.res.headers.get("x-should-retry")).toBe("false");
    expect(JSON.parse(r.said)).toMatchObject({
      type: "error",
      error: { type: "authentication_error" },
    });
    expect(r.said).toContain("cannot be used");
    // What failed is not said: only the proxy's own words.
    expect(r.said).not.toContain("vault");
    expect(r.asked).toEqual(["credential"]);
    expect(r.memory.refusals).toBe(1);
    // The body's room let go before the refusal is written, not held through the write.
    expect(r.roomAtAnswer).toEqual([0]);
    expect(r.bodies.used).toBe(0);
  });

  it("that the workspace has none of is the same 401", async () => {
    const r = await call(BODY, async () => null);
    expect(r.res.status).toBe(401);
    expect(r.said).toContain("has no credential");
    expect(r.asked).toEqual(["credential"]);
    expect(r.memory.refusals).toBe(1);
    expect(r.bodies.used).toBe(0);
  });
});
