// Every way out of the handler, generated: for each await it makes, each way of leaving it (the
// CLI hanging up before it, the CLI hanging up during it, the awaited call failing, the deadline
// passing during it), the call lets go of exactly what it took (the body's room, its place waiting
// for room, its reservation), sends nothing after the hang-up, aborts the provider's call it
// started, and records nothing that did not happen.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, type JobRecord, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { text, until } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const credential: Credential = { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0exits") };
const DEADLINE = T0 + 60_000;

const BODY = text(
  JSON.stringify({
    model: MODEL,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: "user", content: "hi" }],
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  }),
);

/** The awaits of the handler, in the order a call meets them. */
const AWAITS = [
  "access",
  "credential",
  "room",
  "body",
  "admit",
  "sleep",
  "withdraw",
  "event",
  "again",
  "fetch",
] as const;
type Await = (typeof AWAITS)[number];
const WAYS = ["hang-up before", "hang-up during", "fails", "deadline during"] as const;
type Way = (typeof WAYS)[number];

/** Awaits a call meets only while it waits for room: its slot is taken, its wait runs out. */
const WAITING: ReadonlySet<Await> = new Set(["sleep", "withdraw", "event"]);

const run = async (at: Await, way: Way) => {
  const waits = WAITING.has(at);
  const clock = new TestClock();
  const access: Access = {
    token: TOKEN,
    running: true,
    deadline: DEADLINE,
    provider: "anthropic",
    model: MODEL,
  };
  const { record, memory } = memoryRecord(access, { ...CAPS, inFlight: 1, waitMs: 10 });
  // Another call holds the one slot, so this one waits for room, and its wait runs out.
  const other = waits ? await record.admit("generation", "usd", 0.01, T0) : undefined;
  const leaving = new AbortController();
  let met = 0;
  let fetched = 0;
  let upstreamSignal: AbortSignal | undefined;
  /** At `name`, leave by `way`: then go on as the real call would. */
  const gate = async <T>(name: Await, call: () => Promise<T>): Promise<T> => {
    if (name !== at || met++ > 0) return call();
    if (way === "hang-up before") leaving.abort();
    if (way === "fails") throw new Error(`${name} failed`);
    const going = call();
    await Promise.resolve();
    if (way === "hang-up during") leaving.abort();
    else clock.advance(2 * 60_000);
    return going;
  };
  const recorded: JobRecord = {
    ...record,
    admit: (...a) => gate("admit", () => record.admit(...a)),
    withdraw: (t) => gate("withdraw", () => record.withdraw(t)),
    event: (e) => gate("event", () => record.event(e)),
  };
  let accesses = 0;
  const bodies = new Bodies(undefined, undefined, clock.now);
  const proxy: ModelProxy = {
    job: "job-a",
    record: {
      ...recorded,
      // The first access is the caller's check; the second, the last moment before sending.
      access: () =>
        ++accesses === 1
          ? gate("access", () => record.access())
          : gate("again", () => record.access()),
    },
    credential: () => gate("credential", async () => credential),
    shapes,
    upstreams: UPSTREAMS,
    bodies: {
      acquire: (job: string, n: number, signal?: AbortSignal) =>
        gate("room", () => bodies.acquire(job, n, signal)),
    } as unknown as Bodies,
    waitUntil: () => {},
    clock: {
      ...clock,
      sleep: (ms, signal) => gate("sleep", () => clock.sleep(ms, signal)),
    },
    waitStepsMs: [5, 5],
    waitMs: 10,
    fetch: (_url, init) =>
      gate("fetch", async () => {
        fetched++;
        upstreamSignal = init.signal ?? undefined;
        // The provider takes its time: it answers only if the call is not aborted first.
        return new Promise<Response>((resolve, reject) => {
          const signal = init.signal as AbortSignal;
          if (signal.aborted) return reject(new Error("aborted"));
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          setImmediate(() => resolve(new Response("{}", { status: 500 })));
        });
      }),
  };
  // The body arrives through a gate too: its one chunk is the await of the read, asked for only
  // once the handler reads.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        try {
          const chunk = await gate("body", async () => BODY);
          c.enqueue(chunk);
          c.close();
        } catch (e) {
          c.error(e);
        }
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(BODY.length),
      "x-api-key": TOKEN,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219",
      accept: "application/json",
      "x-app": "cli",
    },
    body,
    signal: leaving.signal,
    duplex: "half",
  } as RequestInit);
  let settled = false;
  let status: number | "threw" = "threw";
  let said = "";
  void handle(proxy, request).then(
    async (r) => {
      status = r.status;
      said = r.status === 400 ? await r.clone().text() : "";
      await r.body?.cancel();
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await until(() => settled);
  return { memory, record, bodies, fetched, upstreamSignal, leaving, met, status, said, other };
};

describe("every way out of the handler lets go of what the call took (review 4, F2, F3, F5, F8)", () => {
  for (const at of AWAITS)
    for (const way of WAYS)
      it(`${way} ${at}`, async () => {
        const r = await run(at, way);
        // The await was met: the case is the one named.
        expect(r.met).toBeGreaterThan(0);
        // The body's room, whole.
        expect(r.bodies.used).toBe(0);
        // The reservation released or spent, once: only the other call's is in flight.
        expect(r.memory.inFlight.size).toBe(r.other === undefined ? 0 : 1);
        // Its place waiting for room let go: once the other call ends, a new one goes at once.
        if (r.other?._tag === "Admitted") await r.record.settle(r.other.id, 0);
        // (Past the deadline, the job has ended: then no call goes.)
        const now = way === "deadline during" ? T0 + 2 * 60_000 : T0;
        expect((await r.record.admit("generation", "usd", 0.01, now))._tag).toBe(
          way === "deadline during" ? "Ended" : "Admitted",
        );
        // Nothing sent for a CLI that had gone; a call sent, aborted when it went.
        const hungUp = way.startsWith("hang-up");
        if (hungUp && at !== "fetch") expect(r.fetched).toBe(0);
        if (hungUp && at === "fetch") expect(r.upstreamSignal?.aborted).toBe(true);
        // Told what happened: a CLI that went is told it gave up, a job past its deadline that it
        // ended (once it was waiting for anything of the job's).
        // (A cap already being written when the CLI went is said: it happened.)
        if (way.startsWith("hang-up") && !["fetch", "access", "event"].includes(at))
          expect(r.said).toContain("given up");
        if (way === "deadline during" && ["room", "admit", "sleep", "again"].includes(at))
          expect(r.said).toContain("the job has ended");
        // Nothing recorded that did not happen: no refusal, and a cap only where the wait ran out
        // before the CLI went (the event already being written).
        // (A provider that could not be reached is its refusal: that happened. So is a credential
        // that could not be given: the proxy's own 401, nothing sent.)
        const refusedAt = way === "fails" && (at === "fetch" || at === "credential");
        expect(r.memory.refusals).toBe(refusedAt ? 1 : 0);
        if (at === "credential" && way === "fails") expect([r.status, r.fetched]).toEqual([401, 0]);
        const caps = r.memory.events.filter((e) => e.kind === "proxy-cap");
        if (at !== "event" || way === "fails") expect(caps).toEqual([]);
      });
});
