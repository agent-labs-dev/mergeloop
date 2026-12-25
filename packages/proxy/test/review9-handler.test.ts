// Named tests for review 9's handler findings: K6 (a cut that waits on a failing settle while a
// second settle starts), the lease's bound on a provider's error whose settle at nothing the record
// never takes (Section C.5), a failure to record what the call was on a provider's error, and
// R9-HA7 (the withdrawn place kept past the response).
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { UPSTREAMS } from "../src/grant.ts";
import { Held, handle, type ModelProxy } from "../src/handler.ts";
import { CAPS, type JobRecord, memoryRecord } from "../src/job.ts";
import type { Reservation } from "../src/meter.ts";
import { T0, TestClock } from "./clock.ts";
import { access, BODY, credential, ERROR_BODY, HEADERS, shapes, turns } from "./handlerHarness.ts";
import { text } from "./upstream.ts";

const proxyOf = (
  record: JobRecord,
  clock: TestClock,
  more: Partial<ModelProxy> = {},
): ModelProxy => ({
  job: "job-a",
  record,
  credential: async () => credential,
  shapes,
  upstreams: UPSTREAMS,
  bodies: new Bodies(undefined, undefined, clock.now),
  waitUntil: () => {},
  clock,
  fetch: async () => new Response(text(ERROR_BODY), { status: 500 }),
  ...more,
});
const request = (signal?: AbortSignal) =>
  new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: { ...HEADERS, "content-length": String(BODY.length) },
    body: BODY,
    signal,
  });

/** A promise and the hands that end it. */
const deferred = () => {
  let resolve: () => void = () => {};
  let reject: (e: Error) => void = () => {};
  const promise = new Promise<void>((y, n) => {
    resolve = y;
    reject = n;
  });
  return { promise, resolve, reject };
};

describe("review 9: the handler's end of a call", () => {
  it("K6: a cut waiting on a failing settle waits for a second settle begun before it resumes, and asks nothing once it commits", async () => {
    const clock = new TestClock();
    const { record, memory } = memoryRecord(access(), CAPS);
    const settles = [deferred(), deferred()];
    let asked = 0;
    let cuts = 0;
    const kept: Array<Promise<unknown>> = [];
    const proxy = proxyOf(
      {
        ...record,
        settle: async (id, amount) => {
          await (settles[asked++] as ReturnType<typeof deferred>).promise;
          return record.settle(id, amount);
        },
        cut: async (id) => {
          cuts++;
          return record.cut(id);
        },
      },
      clock,
      { waitUntil: (p) => void kept.push(p) },
    );
    const held = new Held(proxy, clock, { signal: new AbortController().signal, body: null });
    const reservation = { unit: "usd", amount: 1 } as Reservation;
    expect((await held.admit("generation", reservation))._tag).toBe("Admitted");
    const ledger = held.sent("generation", () => {});
    const first = ledger.settle(0.5);
    let second: Promise<void> | undefined;
    // The second settle begins as the first fails, before the waiting cut resumes: as the
    // relay's second ask does.
    void (kept.at(-1) as Promise<unknown>).catch(() => {
      second = ledger.settle(0.5);
    });
    const cut = ledger.cut();
    settles[0]?.reject(new Error("settle failed"));
    await expect(first).rejects.toThrow("settle failed");
    await turns(5);
    expect([asked, cuts]).toEqual([2, 0]);
    settles[1]?.resolve();
    await second;
    await cut;
    expect([cuts, memory.spent, memory.inFlight.size]).toEqual([0, 0.5, 0]);
  });

  it("C.5: a provider's error whose settle at nothing the record never takes is cut at its lease and no sooner, never by the code", async () => {
    const clock = new TestClock();
    const callMs = 30_000;
    const { record, memory } = memoryRecord(access(), { ...CAPS, callMs });
    let cuts = 0;
    const proxy = proxyOf(
      {
        ...record,
        settle: async () => {
          throw new Error("the record is unreachable");
        },
        cut: async (id) => {
          cuts++;
          return record.cut(id);
        },
      },
      clock,
    );
    const res = await handle(proxy, request());
    expect(res.status).toBe(500);
    await turns(50);
    const [id, reserved] = [...memory.inFlight][0] as [number, number];
    expect([cuts, memory.spent, memory.leases.get(id)]).toEqual([0, 0, T0 + callMs]);
    // The record cuts what its lease holds at the next admission: not before the lease...
    const sweep = async (at: number) => {
      const a = await record.admit("count", "usd", 0, at);
      if (a._tag === "Admitted") await record.settle(a.id, 0);
    };
    await sweep(T0 + callMs - 1);
    expect([memory.inFlight.has(id), memory.spent]).toEqual([true, 0]);
    // ...and at it, the whole reservation spent: it fails closed, as the record never heard.
    await sweep(T0 + callMs);
    expect([memory.inFlight.has(id), memory.spent, cuts]).toEqual([false, reserved, 0]);
  });

  it("a provider's error whose kind the record does not take: the CLI still gets its status", async () => {
    const clock = new TestClock();
    const { record, memory } = memoryRecord(access(), CAPS);
    const proxy = proxyOf(
      {
        ...record,
        answered: async () => {
          throw new Error("the record is unreachable");
        },
      },
      clock,
    );
    const res = await handle(proxy, request());
    expect([res.status, memory.spent, memory.inFlight.size]).toEqual([500, 0, 0]);
    // As for an unreachable provider, whose 502 is the proxy's.
    const unreachable = await handle(
      proxyOf({ ...record, answered: proxy.record.answered }, clock, {
        fetch: async () => {
          throw new Error("connection refused");
        },
      }),
      request(),
    );
    expect(unreachable.status).toBe(502);
    // And for a 204, which carries no answer: the CLI gets a 502.
    const empty = await handle(
      proxyOf({ ...record, answered: proxy.record.answered }, clock, {
        fetch: async () => new Response(null, { status: 204 }),
      }),
      request(),
    );
    expect(empty.status).toBe(502);
  });

  it("R9-HA7: a place withdrawn by the call is kept past the response", async () => {
    const clock = new TestClock();
    const { record } = memoryRecord(access(), { ...CAPS, inFlight: 1 });
    // Another call holds the one place throughout.
    expect((await record.admit("generation", "usd", 0.01, T0))._tag).toBe("Admitted");
    const withdrawn: Array<Promise<void>> = [];
    const kept: Array<Promise<unknown>> = [];
    const proxy = proxyOf(
      {
        ...record,
        withdraw: (ticket) => {
          const p = record.withdraw(ticket);
          withdrawn.push(p);
          return p;
        },
      },
      clock,
      { waitUntil: (p) => void kept.push(p), waitStepsMs: [100, 200], waitMs: 300 },
    );
    const res = await handle(proxy, request());
    expect(res.status).toBe(400);
    expect(withdrawn.length).toBe(1);
    expect(kept).toContain(withdrawn[0]);
  });
});
