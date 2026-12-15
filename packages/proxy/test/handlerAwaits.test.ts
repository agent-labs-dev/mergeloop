// Every await of the handler, found by running each way a call can go with a recording fake, not
// listed by hand: every call to the record, the credential, the bodies' room, the body's read, a
// step's wait, the provider and its answer's read is one. Then, for each, the CLI hangs up as that
// await begins; separately, each call to the record fails in turn; and the job's deadline passes
// during each await in turn. After each run: the room whole, nothing in flight (where the failing
// write was the settle or cut itself, once the record has cut the call at its lease), no poll
// left, the provider's call aborted if it was started and not done, nothing after the hang-up but
// what lets go, and nothing charged unless a call went out while the CLI was there. Apart from
// the runs, the handler's source is read: every wait in it is one of its scope's (`Held`).
import { readFileSync } from "node:fs";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, type JobRecord, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { type Captured, capture, text, until } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const credential: Credential = {
  kind: "apiKey",
  key: Redacted.make("sk-ant-api03-PLANTED0awaits"),
};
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

/** The ways a call can go. */
const PATHS = [
  "refused before its body",
  "no credential",
  "a wait for room, then admitted",
  "a whole answer streamed",
  "a slow error body",
  "the provider not reached",
  "the CLI going as the provider answers",
] as const;
type Path = (typeof PATHS)[number];

interface Plan {
  /** The await, counted from 1, at which the CLI hangs up as it begins. */
  readonly hangAt?: number;
  /** The call to the record, counted from 1, that fails. */
  readonly failRecordAt?: number;
  /** The await, counted from 1, during which the job's deadline passes. */
  readonly deadlineAt?: number;
}

let streamed: Captured;

const run = async (path: Path, plan: Plan) => {
  const clock = new TestClock();
  const access: Access = {
    token: TOKEN,
    running: true,
    deadline: T0 + 60_000,
    provider: "anthropic",
    model: MODEL,
  };
  const { record, memory } = memoryRecord(access, { ...CAPS, inFlight: 1 });
  const other =
    path === "a wait for room, then admitted"
      ? await record.admit("generation", "usd", 0.01, T0)
      : undefined;
  const leaving = new AbortController();
  const log: Array<string> = [];
  let awaits = 0;
  let recordCalls = 0;
  let hungUpAt = -1;
  /** One await of the handler's: counted, and where the plan says, the CLI hangs up as it begins. */
  const meet = (name: string) => {
    awaits++;
    log.push(name);
    if (awaits === plan.hangAt) {
      hungUpAt = log.length;
      leaving.abort();
    }
    if (awaits === plan.deadlineAt) queueMicrotask(() => clock.advance(2 * 60_000));
  };
  const rec =
    <A extends Array<unknown>, R>(name: string, f: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      meet(`record.${name}`);
      if (++recordCalls === plan.failRecordAt) throw new Error(`record.${name} failed`);
      return f(...a);
    };
  const recorded: JobRecord = {
    access: rec("access", record.access),
    admit: rec("admit", record.admit),
    withdraw: rec("withdraw", record.withdraw),
    settle: rec("settle", record.settle),
    cut: rec("cut", record.cut),
    answered: rec("answered", record.answered),
    event: rec("event", record.event),
    ended: rec("ended", record.ended),
  };
  const bodies = new Bodies(undefined, undefined, clock.now);
  let fetched: { signal: AbortSignal; live: boolean } | undefined;
  let answerRead = false;
  /** A provider's answer, read a chunk at a time, each read an await. */
  const answer = (status: number, chunks: ReadonlyArray<Uint8Array>) => {
    let at = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(c) {
            meet("answer.read");
            await Promise.resolve();
            if (at < chunks.length) c.enqueue(chunks[at++] as Uint8Array);
            else {
              answerRead = true;
              c.close();
            }
          },
        },
        { highWaterMark: 0 },
      ),
      {
        status,
        headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" },
      },
    );
  };
  const half = (b: Uint8Array) => [b.slice(0, b.length >> 1), b.slice(b.length >> 1)];
  const proxy: ModelProxy = {
    job: "job-a",
    record: recorded,
    credential: async () => {
      meet("credential");
      return path === "no credential" ? null : credential;
    },
    shapes,
    upstreams: UPSTREAMS,
    bodies: {
      acquire: (job: string, n: number, signal?: AbortSignal) => {
        meet("bodies.acquire");
        return bodies.acquire(job, n, signal);
      },
    } as unknown as Bodies,
    waitUntil: () => {},
    clock: {
      ...clock,
      sleep: (ms, signal) => {
        meet("clock.sleep");
        // The other call ends while this one waits: the next ask admits it.
        if (other?._tag === "Admitted") void record.settle(other.id, 0);
        return clock.sleep(ms, signal);
      },
    },
    waitStepsMs: [5, 5],
    fetch: async (_url, init) => {
      // Sent while the CLI was there, or not: as the call begins, before anything else happens.
      const signal = init.signal as AbortSignal;
      fetched = { signal, live: !signal.aborted };
      meet("fetch");
      await Promise.resolve();
      if (path === "the provider not reached") throw new Error("connection refused");
      // The answer has come as the CLI goes: it is the handler's to let go.
      if (path === "the CLI going as the provider answers") {
        leaving.abort();
        return answer(200, half(streamed.bytes));
      }
      if (signal.aborted) throw new Error("aborted");
      return path === "a slow error body"
        ? answer(500, half(text('{"type":"error","error":{"type":"api_error","message":"x"}}')))
        : answer(200, half(streamed.bytes));
    },
  };
  // The body arrives in two pieces, each read an await.
  let sentBody = 0;
  const requestBody = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        meet("body.read");
        await Promise.resolve();
        const pieces = half(BODY);
        if (sentBody < pieces.length) c.enqueue(pieces[sentBody++] as Uint8Array);
        else c.close();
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
      ...(path === "refused before its body" ? { "x-unrecorded": "1" } : {}),
    },
    body: requestBody,
    signal: leaving.signal,
    duplex: "half",
  } as RequestInit);
  let done = false;
  void (async () => {
    try {
      const res = await handle(proxy, request);
      // A CLI gone before the answer came never reads it, nor cancels it: the runtime drops it.
      // One there reads the answer to its end, or stops reading, and cancels, when it goes.
      const reader = leaving.signal.aborted ? undefined : res.body?.getReader();
      for (;;) {
        if (reader === undefined) break;
        if (leaving.signal.aborted) {
          await reader.cancel().catch(() => {});
          break;
        }
        const r = await reader.read().catch(() => ({ done: true }));
        if (r.done) break;
      }
    } catch {
      // A failing record may fail the call: what it held is still let go.
    } finally {
      done = true;
    }
  })();
  await until(() => done);
  // The other call's place is its own: given back here, so what is left in flight is this call's.
  if (other?._tag === "Admitted") await record.settle(other.id, 0);
  return { record, memory, bodies, clock, log, awaits, recordCalls, hungUpAt, fetched, answerRead };
};

describe("every await of the handler, every way out (review 5, G4, G5, G6, G7)", () => {
  it("records the provider's answer to stream", async () => {
    streamed = await capture("messages", { text: "Done." }, MODEL);
    expect(streamed.bytes.length).toBeGreaterThan(0);
  });

  for (const path of PATHS)
    it(`${path}: the CLI hanging up at each await, and each call to the record failing`, async () => {
      const dry = await run(path, {});
      expect(dry.awaits).toBeGreaterThan(1);
      let runs = 0;
      const check = async (r: Awaited<ReturnType<typeof run>>, plan: Plan, failing?: string) => {
        const label = JSON.stringify({ path, plan, failing, at: r.log[r.hungUpAt - 1] });
        runs++;
        expect([label, r.bodies.used]).toEqual([label, 0]);
        // A failing write that is itself the release (a settle, a cut) cannot let go: the record
        // cuts the call once its lease has passed, when the next call is admitted.
        if (failing === "record.settle" || failing === "record.cut") {
          r.clock.advance(CAPS.callMs);
          await r.record.admit("generation", "usd", 0, r.clock.now());
        }
        expect([label, r.memory.inFlight.size]).toEqual([label, 0]);
        expect([label, r.clock.polls()]).toEqual([label, 0]);
        if (plan.hangAt === undefined) return;
        if (r.fetched !== undefined && !r.answerRead)
          expect([label, r.fetched.signal.aborted]).toEqual([label, true]);
        const after = r.log.slice(r.hungUpAt);
        // After the hang-up: only what lets go, and reads of what was already under way.
        const letsGo = [
          "record.settle",
          "record.cut",
          "record.withdraw",
          "answer.read",
          "body.read",
        ];
        expect([label, after.filter((w) => !letsGo.includes(w))]).toEqual([label, []]);
        // A refusal begun as the CLI went was the CLI's own call's: only one after is not.
        const begun = r.log[r.hungUpAt - 1] === "record.answered" ? 1 : 0;
        expect([label, r.memory.refusals <= begun]).toEqual([label, true]);
        if (r.fetched === undefined || !r.fetched.live)
          expect([label, r.memory.spent]).toEqual([label, 0]);
      };
      await check(dry, {});
      for (let k = 1; k <= dry.awaits; k++)
        await check(await run(path, { hangAt: k }), { hangAt: k });
      for (let k = 1; k <= dry.recordCalls; k++) {
        const failing = dry.log.filter((w) => w.startsWith("record."))[k - 1];
        await check(await run(path, { failRecordAt: k }), { failRecordAt: k }, failing);
      }
      for (let k = 1; k <= dry.awaits; k++)
        await check(await run(path, { deadlineAt: k }), { deadlineAt: k });
      expect(runs).toBe(1 + 2 * dry.awaits + dry.recordCalls);
    });
});

describe("every wait of the handler is one of its scope's (review 6, H10)", () => {
  const source = readFileSync(new URL("../src/handler.ts", import.meta.url), "utf8");
  /** The text of the top-level function `name`, comments taken out. */
  const body = (name: string) => {
    const start = source.indexOf(`const ${name} = async (`);
    const end = source.indexOf("\n};\n", start);
    expect([name, start > 0 && end > start]).toEqual([name, true]);
    return source
      .slice(start, end)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
  };
  /** Each wait not routed through `Held`: `forward` is itself read. */
  const unheld = (text: string) =>
    [...text.matchAll(/\bawait\s+(?!held\.|forward\()[^;\n]*/g)].map((m) => m[0]);

  it("handle and forward wait only through `Held`", () => {
    for (const name of ["handle", "forward"])
      expect([name, unheld(body(name))]).toEqual([name, []]);
  });

  it("finds a wait that is not (the reviewer's three)", () => {
    const handle = body("handle");
    const bare = handle.replace("await held.step(proxy.credential(", "await (proxy.credential(");
    expect(unheld(bare)).toEqual(["await (proxy.credential(access.provider))"]);
    const twice = `${handle}\n{ await Promise.resolve(); await durable(proxy.record.event(r)); }`;
    expect(unheld(twice)).toHaveLength(2);
    expect(unheld(`${handle}\nawait proxy.record.ended();`)).toEqual([
      "await proxy.record.ended()",
    ]);
  });
});
