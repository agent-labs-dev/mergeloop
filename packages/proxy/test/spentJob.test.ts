// A job whose caps are spent, as its record says when its access is read (`Access.spent`), is
// refused before anything is read of the call or for it: no body read, no credential read. So
// once a job can be admitted no further call, its calls stop asking the workspace's credential,
// for as long as the job runs; and calls refused for want of a credential stop asking it after
// `NO_CREDENTIAL_MAX` of them.
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import {
  CAPS,
  type Caps,
  capsSpent,
  decodeKept,
  emptyKept,
  encodeKept,
  memoryRecord,
  NO_CREDENTIAL_MAX,
} from "../src/job.ts";
import { TestClock } from "./clock.ts";
import { access, BODY, credential, HEADERS, shapes } from "./handlerHarness.ts";

/** A job's proxy over `caps`, the credential port answering `given`; what was read, and sent. */
const job = (caps: Caps, given: () => Promise<typeof credential | null>) => {
  const clock = new TestClock();
  const { record, memory } = memoryRecord(access(), caps);
  const read = { credential: 0, fetch: 0 };
  const proxy: ModelProxy = {
    job: "job-a",
    record,
    credential: () => {
      read.credential++;
      return given();
    },
    shapes,
    upstreams: UPSTREAMS,
    bodies: new Bodies(undefined, undefined, clock.now),
    waitUntil: () => {},
    clock,
    fetch: async () => {
      read.fetch++;
      return new Response("data: {}\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    },
  };
  const call = async () => {
    const res = await handle(
      proxy,
      new Request("http://proxy/anthropic/v1/messages?beta=true", {
        method: "POST",
        headers: { ...HEADERS, "content-length": String(BODY.length) },
        body: BODY,
      }),
    );
    const said = await res.text();
    return { status: res.status, said };
  };
  return { call, read, memory };
};

describe("a job whose caps are spent", () => {
  it("reads no credential for a call past its request cap", async () => {
    const j = job({ ...CAPS, requests: 2 }, async () => credential);
    for (let i = 0; i < 2; i++) expect((await j.call()).status).toBe(200);
    for (let i = 0; i < 10; i++) {
      const r = await j.call();
      expect(r.status).toBe(400);
      expect(r.said).toContain("proxy-cap: requests: the job reached its cap");
    }
    // The two admitted calls' reads, and none since.
    expect(j.read).toEqual({ credential: 2, fetch: 2 });
    expect(j.memory.requests).toBe(2);
  });

  it("reads no credential for a call past its spend cap", async () => {
    const j = job(CAPS, async () => credential);
    j.memory.unit = "usd";
    j.memory.spent = CAPS.usd;
    const r = await j.call();
    expect(r.status).toBe(400);
    expect(r.said).toContain("proxy-cap: spend: the job reached its cap");
    expect(j.read).toEqual({ credential: 0, fetch: 0 });
  });

  for (const [name, given] of [
    ["has none", async () => null],
    ["cannot give one", () => Promise.reject(new Error("the vault could not be read"))],
  ] as const)
    it(`stops reading the credential the workspace ${name} after NO_CREDENTIAL_MAX calls`, async () => {
      const j = job(CAPS, given);
      for (let i = 0; i < NO_CREDENTIAL_MAX; i++) expect((await j.call()).status).toBe(401);
      for (let i = 0; i < 20; i++) {
        const r = await j.call();
        expect(r.status).toBe(400);
        expect(r.said).toContain("proxy-cap: credential");
      }
      expect(j.read).toEqual({ credential: NO_CREDENTIAL_MAX, fetch: 0 });
      // Each was a refusal, so the refund rule holds: no model ran any of them.
      expect(j.memory.refusals).toBe(NO_CREDENTIAL_MAX);
      expect(j.memory.noCredential).toBe(NO_CREDENTIAL_MAX);
    });
});

describe("what a record says is spent", () => {
  const kept = (o: Partial<ReturnType<typeof emptyKept>>) => ({ ...emptyKept(), ...o });

  it("is each route's cap, by the numbers the admission refuses by", () => {
    expect(capsSpent(kept({}))).toEqual({ generation: undefined, count: undefined });
    expect(capsSpent(kept({ requests: CAPS.requests - 1 })).generation).toBeUndefined();
    expect(capsSpent(kept({ requests: CAPS.requests }))).toEqual({
      generation: "requests",
      count: undefined,
    });
    expect(capsSpent(kept({ counts: CAPS.counts }))).toEqual({
      generation: undefined,
      count: "requests",
    });
    expect(capsSpent(kept({ unit: "usd", spent: CAPS.usd })).generation).toBe("spend");
    expect(capsSpent(kept({ unit: "usd", spent: CAPS.usd - 0.01 })).generation).toBeUndefined();
    expect(capsSpent(kept({ unit: "tokens", spent: CAPS.tokens })).generation).toBe("spend");
    // A spend in no unit yet is none.
    expect(capsSpent(kept({ spent: CAPS.usd })).generation).toBeUndefined();
    expect(capsSpent(kept({ noCredential: NO_CREDENTIAL_MAX }))).toEqual({
      generation: "credential",
      count: "credential",
    });
    expect(capsSpent(kept({ noCredential: NO_CREDENTIAL_MAX - 1 })).generation).toBeUndefined();
  });

  it("reads a row written before calls refused for no credential were counted", () => {
    const { noCredential: _, ...older } = encodeKept(kept({ requests: 3 }));
    const back = decodeKept(older);
    expect(back.noCredential).toBe(0);
    expect(back.requests).toBe(3);
    expect(decodeKept(encodeKept(kept({ noCredential: 4 }))).noCredential).toBe(4);
  });
});
