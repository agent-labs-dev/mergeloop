// The job's record and its admission, as the port's in-memory model keeps them: one spend
// inequality, waiting calls admitted in the order they came, and the refund rule.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import {
  type Access,
  CAPS,
  type Caps,
  memoryRecord,
  mintToken,
  STALE_MS,
  unavailable,
} from "../src/job.ts";
import { parse } from "../src/json.ts";
import { reserve } from "../src/meter.ts";
import { SHORTEST_SECRET } from "../src/reduce.ts";

const access = (over: Partial<Access> = {}): Access => ({
  token: "job-token",
  running: true,
  deadline: Date.now() + 60_000,
  provider: "anthropic",
  model: "claude-opus-5-5",
  ...over,
});
const caps: Caps = { ...CAPS, waitMs: 200 };

/** What a 300 KB seat of `model` reserves, from its own recorded request. */
const seat = (model: string) => {
  const run =
    model === "claude-fable-5-1"
      ? "claude-anthropic-edit-answer-claude-fable-5-1"
      : "claude-anthropic-edit-signed";
  const file = join(new URL(".", import.meta.url).pathname, "..", "recordings", `${run}.json`);
  const r = JSON.parse(readFileSync(file, "utf8")) as {
    requests: Array<{ method: string; body: string }>;
  };
  const body = (r.requests.findLast((q) => q.method === "POST") as { body: string }).body;
  const parsed = parse(new TextEncoder().encode(body));
  if ("error" in parsed) throw new Error("a recorded body that does not read");
  const credential = { kind: "apiKey", key: Redacted.make("k") } as const;
  return reserve("messages", { provider: "anthropic", model, credential }, parsed.value, 300_000)
    .amount;
};

describe("the caps: spent + reserved in flight + this reservation ≤ cap", () => {
  it("near the cap, no burst passes it: ten calls of $5 at $49.99 spent are all refused", async () => {
    const { record, memory } = memoryRecord(access(), caps);
    memory.spent = 49.99;
    const tried = await Promise.all(
      Array.from({ length: 10 }, () => record.admit("generation", "usd", 5, Date.now())),
    );
    expect(tried.every((a) => a._tag === "Capped" && a.cap === "spend")).toBe(true);
    expect(memory.inFlight.size).toBe(0);
  });

  it("calls that fit together are admitted, and the rest wait for room, never past the cap", async () => {
    const { record, memory } = memoryRecord(access(), caps);
    memory.spent = 30;
    const tried = [];
    for (let i = 0; i < 6; i++) tried.push(await record.admit("generation", "usd", 5, Date.now()));
    expect(tried.map((a) => a._tag)).toEqual([
      "Admitted",
      "Admitted",
      "Admitted",
      "Admitted",
      "Wait",
      "Wait",
    ]);
    const most = memory.spent + [...memory.inFlight.values()].reduce((a, b) => a + b, 0);
    expect(most).toBeLessThanOrEqual(caps.usd);
  });

  it("reservations alone never trip the spend cap: nine Opus seats of 300 KB go at once", async () => {
    const { record, memory } = memoryRecord(access(), caps);
    const admitted = await Promise.all(
      Array.from({ length: 9 }, () =>
        record.admit("generation", "usd", seat("claude-opus-5-5"), Date.now()),
      ),
    );
    expect(admitted.every((a) => a._tag === "Admitted")).toBe(true);
    expect(memory.spent).toBe(0);
  });

  it("exposure: of nine Fable seats of 300 KB, the seven that fit go, two wait and go as others settle", async () => {
    const amount = seat("claude-fable-5-1");
    expect(amount.toFixed(2)).toBe("6.97");
    const { record, memory } = memoryRecord(access({ model: "claude-fable-5-1" }), caps);
    const first = [];
    for (let i = 0; i < 9; i++)
      first.push(await record.admit("generation", "usd", amount, Date.now()));
    expect(first.filter((a) => a._tag === "Admitted")).toHaveLength(7);
    expect(first.filter((a) => a._tag === "Wait")).toHaveLength(2);
    // Two settle, cheaply: the two waiting, asking again with their tickets, fit now.
    for (const id of [...memory.inFlight.keys()].slice(0, 2)) await record.settle(id, 0.5);
    for (const w of first)
      if (w._tag === "Wait")
        expect((await record.admit("generation", "usd", amount, Date.now(), w.ticket))._tag).toBe(
          "Admitted",
        );
  });

  it("a cut call's reservation is spent; a settled one's is released for its cost", async () => {
    const { record, memory } = memoryRecord(access(), caps);
    const a = await record.admit("generation", "usd", 4, Date.now());
    const b = await record.admit("generation", "usd", 3, Date.now());
    if (a._tag !== "Admitted" || b._tag !== "Admitted") throw new Error("not admitted");
    await record.cut(a.id);
    await record.settle(b.id, 0.25);
    await record.cut(b.id);
    expect(memory.spent).toBe(4.25);
  });

  it("count_tokens is counted apart from generation", async () => {
    const { record, memory } = memoryRecord(access(), { ...caps, requests: 1, counts: 1 });
    expect((await record.admit("generation", "usd", 1, Date.now()))._tag).toBe("Admitted");
    expect((await record.admit("count", "usd", 1, Date.now()))._tag).toBe("Admitted");
    expect(await record.admit("count", "usd", 1, Date.now())).toEqual({
      _tag: "Capped",
      cap: "requests",
    });
    expect(memory.requests).toBe(1);
  });
});

describe("waiting for room", () => {
  it("is first in, first out: a smaller call that would fit waits behind an older one", async () => {
    const { record, memory } = memoryRecord(access(), caps);
    memory.spent = 40;
    const now = Date.now();
    const a = await record.admit("generation", "usd", 6, now);
    if (a._tag !== "Admitted") throw new Error("not admitted");
    // $8 does not fit beside the $6 in flight: it waits, with a ticket.
    const big = await record.admit("generation", "usd", 8, now);
    if (big._tag !== "Wait") throw new Error("not waiting");
    // $2 would fit, but $8 waits before it.
    const small = await record.admit("generation", "usd", 2, now);
    expect(small._tag).toBe("Wait");
    await record.settle(a.id, 1);
    // The older one goes first; then the younger.
    expect(
      (
        await record.admit(
          "generation",
          "usd",
          2,
          now,
          small._tag === "Wait" ? small.ticket : undefined,
        )
      )._tag,
    ).toBe("Wait");
    expect((await record.admit("generation", "usd", 8, now, big.ticket))._tag).toBe("Admitted");
    expect(
      (
        await record.admit(
          "generation",
          "usd",
          2,
          now,
          small._tag === "Wait" ? small.ticket : undefined,
        )
      )._tag,
    ).toBe("Wait");
  });

  it("forgets a waiter that withdrew, or stopped asking", async () => {
    const { record, memory } = memoryRecord(access(), { ...caps, inFlight: 1 });
    const now = Date.now();
    await record.admit("generation", "usd", 1, now);
    const a = await record.admit("generation", "usd", 1, now);
    const b = await record.admit("generation", "usd", 1, now);
    if (a._tag !== "Wait" || b._tag !== "Wait") throw new Error("not waiting");
    await record.withdraw(a.ticket);
    for (const id of [...memory.inFlight.keys()]) await record.settle(id, 0);
    expect((await record.admit("generation", "usd", 1, now, b.ticket))._tag).toBe("Admitted");
    // One that stopped asking is passed once it is stale.
    const c = await record.admit("generation", "usd", 1, now);
    if (c._tag !== "Wait") throw new Error("not waiting");
    for (const id of [...memory.inFlight.keys()]) await record.settle(id, 0);
    expect((await record.admit("generation", "usd", 1, now + STALE_MS + 1))._tag).toBe("Admitted");
  });

  it("ends with the job: a waiter is told the job ended, not admitted", async () => {
    const { record, memory } = memoryRecord(access(), { ...caps, inFlight: 1 });
    const now = Date.now();
    await record.admit("generation", "usd", 1, now);
    const w = await record.admit("generation", "usd", 1, now);
    if (w._tag !== "Wait") throw new Error("not waiting");
    if (memory.access !== undefined) memory.access = { ...memory.access, running: false };
    expect(await record.admit("generation", "usd", 1, now, w.ticket)).toEqual({ _tag: "Ended" });
  });
});

describe("nothing in flight outlives its call (review 6, the lost reply)", () => {
  const T = 1_000_000;
  const at = (over: Partial<Access> = {}) => access({ deadline: T + 4 * CAPS.callMs, ...over });

  it("leases a call for thirty minutes unless the caps say otherwise (J1)", () => {
    expect(CAPS.callMs).toBe(30 * 60_000);
  });

  it("admits a call until `callMs` from now", async () => {
    const { record } = memoryRecord(at(), caps);
    expect(await record.admit("generation", "usd", 1, T)).toEqual({
      _tag: "Admitted",
      id: 1,
      until: T + CAPS.callMs,
    });
  });

  it("cuts a call whose lease has passed when the next is admitted, and not before", async () => {
    const { record, memory } = memoryRecord(at(), caps);
    const first = await record.admit("generation", "usd", 2, T);
    if (first._tag !== "Admitted") throw new Error("admitted");
    await record.admit("generation", "usd", 1, first.until - 1);
    expect([memory.inFlight.has(first.id), memory.spent]).toEqual([true, 0]);
    await record.admit("generation", "usd", 1, first.until);
    expect([memory.inFlight.has(first.id), memory.spent]).toEqual([false, 2]);
    // What reaches the record after it ended does nothing.
    await record.settle(first.id, 0.5);
    await record.cut(first.id);
    expect(memory.spent).toBe(2);
  });

  it("lets a lease go with its call, however it ends", async () => {
    const { record, memory } = memoryRecord(at(), caps);
    for (let i = 0; i < 3; i++) await record.admit("generation", "usd", 1, T);
    await record.settle(1, 0.5);
    await record.cut(2);
    expect([...memory.leases.keys()]).toEqual([3]);
  });

  it("calls admitted in replies that never came back hold their places only until their leases", async () => {
    const { record, memory } = memoryRecord(at(), { ...caps, inFlight: 10 });
    for (let i = 0; i < 10; i++) await record.admit("generation", "usd", 0.01, T);
    expect(await record.admit("generation", "usd", 0.01, T + 1)).toMatchObject({ _tag: "Wait" });
    const next = await record.admit("generation", "usd", 0.01, T + CAPS.callMs, 1);
    expect(next._tag).toBe("Admitted");
    expect(memory.inFlight.size).toBe(1);
  });
});

describe("the refund", () => {
  it("is due only when a provider refused and no model ever answered", () => {
    expect(unavailable({ refusals: 1, responses: 0 })).toBe(true);
    expect(unavailable({ refusals: 3, responses: 1 })).toBe(false);
    expect(unavailable({ refusals: 0, responses: 0 })).toBe(false);
  });
});

describe("the job's token", () => {
  it("is never all digits, and no shorter than the shortest secret the errors are built for", () => {
    for (let i = 0; i < 200; i++) {
      const t = mintToken();
      expect(t).toMatch(/^job_[A-Za-z0-9_-]{43}$/);
      expect(/^\d+$/.test(t)).toBe(false);
      expect(t.length).toBeGreaterThanOrEqual(SHORTEST_SECRET);
    }
  });
});
