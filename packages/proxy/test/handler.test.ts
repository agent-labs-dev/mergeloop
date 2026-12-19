// The model proxy as a job's CLI meets it: the token and the job's state, the body read within
// its bounds, the request decided, the call admitted under the job's caps, forwarded, relayed and
// metered, and ended with the job. Against the in-memory record and an unkind upstream.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Price } from "@mergeloop/core";
import * as Redacted from "effect/Redacted";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AGED_MS, Bodies, ISOLATE_BODIES, JOB_BODIES } from "../src/bodies.ts";
import type { Credential, Provider } from "../src/grant.ts";
import {
  after,
  type Clock,
  Held,
  handle,
  MAX_BODY,
  type ModelProxy,
  REAL_CLOCK,
} from "../src/handler.ts";
import {
  type Access,
  CAPS,
  type Caps,
  type JobRecord,
  memoryRecord,
  unavailable,
} from "../src/job.ts";
import type { Json } from "../src/json.ts";
import { messagesUsage, reserve, responsesUsage, settle } from "../src/meter.ts";
import { leaks as leaksIn } from "../src/reduce.ts";
import type { Recorded, Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { type Captured, capture, drain, str, text, unkind, until } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const dir = join(new URL(".", import.meta.url).pathname, "..", "recordings");
const runs = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map(
    (f) =>
      JSON.parse(readFileSync(join(dir, f), "utf8")) as {
        run: string;
        model: string;
        requests: Array<Recorded>;
      },
  );
const recorded = (run: string): Recorded => {
  const r = runs.find((x) => x.run === run);
  if (r === undefined) throw new Error(`no run ${run}`);
  return r.requests.findLast((q) => q.method === "POST") as Recorded;
};
const lowered = (r: Recorded) =>
  Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v]));
/** The data of `c`'s first `name` event. */
const dataOf = (c: Captured, name: string): Json => {
  const block = str(c.bytes)
    .split("\n\n")
    .find((e) => e.startsWith(`event: ${name}\n`));
  if (block === undefined) throw new Error(`no ${name} event`);
  return JSON.parse(block.split("\ndata: ")[1] ?? "") as Json;
};
const hello = runs.flatMap((r) => r.requests).find((q) => q.method === "HEAD") as Recorded;
const claude = recorded("claude-anthropic-edit-signed");
const codex = recorded("codex-openai-reasoned");

const KEY = "sk-ant-api03-PLANTED0workspace0key0Q7vX2mN9pL4";
const TOKEN = "job-token";
const UPSTREAMS = {
  anthropic: "https://anthropic.test",
  openai: "https://openai.test/v1",
  chatgpt: "https://chatgpt.test/backend-api/codex",
  openrouter: "https://openrouter.test/api/v1",
};

const access = (provider: Provider, model: string, over: Partial<Access> = {}): Access => ({
  token: TOKEN,
  running: true,
  deadline: T0 + 60_000,
  provider,
  model,
  ...over,
});

/** The CLI's request, as the proxy receives it, with `token` in place of the recorded one. */
const request = (
  r: Recorded,
  token = TOKEN,
  change?: (h: Record<string, string>) => void,
  signal?: AbortSignal,
) => {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.headers)) headers[k.toLowerCase()] = v;
  if (headers["x-api-key"] !== undefined) headers["x-api-key"] = token;
  if (headers.authorization !== undefined) headers.authorization = `Bearer ${token}`;
  delete headers.host;
  delete headers.connection;
  // The recording rewrote the machine's paths in the body, so its length is the body's now.
  if (r.method !== "HEAD") headers["content-length"] = String(text(r.body).length);
  change?.(headers);
  return new Request(`http://models.mergeloop.internal${r.path}`, {
    method: r.method,
    headers,
    body: r.method === "HEAD" ? undefined : r.body,
    signal,
  });
};

/** What the upstream was sent, and how each call went for it. */
interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly redirect: RequestInit["redirect"];
  aborted: boolean;
}

type Answer =
  | Captured
  | "hang"
  | "unreachable"
  | ((s: Sent, signal?: AbortSignal) => Promise<Response>);

/** An upstream answering `answers` in turn (the last one again after), honouring the abort. */
const upstream = (...answers: Array<Answer>) => {
  const sent: Array<Sent> = [];
  const fetch: ModelProxy["fetch"] = async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const s: Sent = {
      url,
      headers,
      body: new TextDecoder().decode(init.body as Uint8Array),
      redirect: init.redirect,
      aborted: false,
    };
    sent.push(s);
    const answer = answers[Math.min(sent.length - 1, answers.length - 1)] as Answer;
    if (answer === "unreachable") throw new Error(`connect failed with ${KEY}`);
    if (typeof answer === "function") return answer(s, init.signal ?? undefined);
    const signal = init.signal as AbortSignal;
    let stop: (() => void) | undefined;
    signal.addEventListener("abort", () => {
      s.aborted = true;
      stop?.();
    });
    if (answer === "hang")
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(text('event: message_start\ndata: {"type":"message_start"}\n\n'));
            stop = () => c.error(new Error("aborted"));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    return unkind(answer).response;
  };
  return { sent, fetch };
};

const key: Credential = { kind: "apiKey", key: Redacted.make(KEY) };

/** The proxy over an in-memory record; `kept` is every write handed to the platform's keeping. */
const proxyOf = (
  a: Access | undefined,
  fetch: ModelProxy["fetch"],
  {
    caps = CAPS,
    credential = key as Credential | null,
    pollMs = 10_000,
    bodies = new Bodies(),
    job = "job-a",
    bodyMs = 30_000,
    clock = new TestClock(),
  } = {},
) => {
  const { record, memory } = memoryRecord(a, caps);
  const kept: Array<Promise<unknown>> = [];
  const proxy: ModelProxy = {
    job,
    record,
    credential: async () => credential,
    shapes,
    upstreams: UPSTREAMS,
    fetch,
    bodies,
    waitUntil: (p) => {
      kept.push(p);
    },
    pollMs,
    waitMs: caps.waitMs,
    waitStepsMs: [5, 20],
    bodyMs,
    clock,
  };
  return { proxy, memory, record, kept, clock };
};

const leaks = async (res: Response) => {
  const body = str((await drain(res)).bytes);
  const all = [body, ...[...res.headers].map(([k, v]) => `${k}: ${v}`)].join("\n");
  return { body, leaked: leaksIn(all, [KEY]) };
};

let messagesText: Captured;
let responsesText: Captured;
let overloaded: Captured;
beforeAll(async () => {
  messagesText = await capture("messages", { text: "Done." }, "claude-opus-5-5");
  responsesText = await capture("responses", { text: "Done." }, "gpt-6.1-sol");
  overloaded = await capture(
    "messages",
    { status: 529, error: "overloaded_error", message: "Overloaded" },
    "claude-opus-5-5",
  );
});

const opus = () => access("anthropic", "claude-opus-5-5");

/** What the proxy answered, its body parsed. */
const said = async (res: Response) =>
  JSON.parse(str((await drain(res)).bytes)) as { error: { message: string } };

/** A recorded request's first user prompt grown to `bytes` in all: still the shape, only bigger. */
const grown = (r: Recorded, bytes: number): Recorded => {
  const body = JSON.parse(r.body) as { messages: Array<{ role: string; content: unknown }> };
  const first = body.messages[0] as { content: string };
  first.content += "x".repeat(Math.max(0, bytes - text(r.body).length));
  return { ...r, body: JSON.stringify(body) };
};

describe("the Rust's proxy, ported by name", () => {
  it("refuses_an_unknown_token (with a 400 the CLIs end on, where the Rust answered 401)", async () => {
    const up = upstream(messagesText);
    const { proxy } = proxyOf(opus(), up.fetch);
    for (const r of [claude, codex]) {
      const res = await handle(proxy, request(r, "guess"));
      expect(res.status).toBe(400);
      expect(res.headers.get("x-should-retry")).toBe("false");
      expect((await leaks(res)).leaked).toBe(false);
    }
    expect(up.sent).toEqual([]);
  });

  it("a_token_ends_with_its_job", async () => {
    for (const over of [{ running: false }, { deadline: T0 - 1 }]) {
      const up = upstream(messagesText);
      const { proxy } = proxyOf(access("anthropic", "claude-opus-5-5", over), up.fetch);
      const res = await handle(proxy, request(claude));
      expect(res.status).toBe(400);
      expect((await said(res)).error.message).toBe("the job has ended, or this is not its token");
      expect(up.sent).toEqual([]);
    }
    const { proxy } = proxyOf(undefined, upstream(messagesText).fetch);
    expect((await handle(proxy, request(claude))).status).toBe(400);
  });

  it("a_token_runs_out_of_requests (a 400 naming the cap, where the Rust answered 401)", async () => {
    const up = upstream(messagesText);
    const { proxy, memory } = proxyOf(opus(), up.fetch, { caps: { ...CAPS, requests: 2 } });
    for (let i = 0; i < 2; i++) {
      const res = await handle(proxy, request(claude));
      expect(res.status).toBe(200);
      await drain(res);
    }
    const res = await handle(proxy, request(claude));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-should-retry")).toBe("false");
    expect((await said(res)).error.message).toBe("proxy-cap: requests: the job reached its cap");
    expect(up.sent).toHaveLength(2);
    expect(memory.events).toEqual([{ kind: "proxy-cap", cap: "requests" }]);
  });
});

describe("a forwarded call", () => {
  it("sends the checked bytes with the key, relays the answer, and meters it at the provider's usage", async () => {
    for (const [r, provider, model, answer] of [
      [claude, "anthropic", "claude-opus-5-5", () => messagesText],
      [codex, "openai", "gpt-6.1-sol", () => responsesText],
    ] as const) {
      const up = upstream(answer());
      const { proxy, memory } = proxyOf(access(provider, model), up.fetch);
      const res = await handle(proxy, request(r));
      const { body, leaked } = await leaks(res);
      expect(res.status).toBe(200);
      expect(body).toBe(str(answer().bytes));
      expect(leaked).toBe(false);
      const [sent] = up.sent;
      expect(sent?.body).toBe(r.body);
      expect(sent?.redirect).toBe("manual");
      expect(JSON.stringify(sent?.headers)).toContain(KEY);
      expect(JSON.stringify(sent?.headers)).not.toContain(TOKEN);
      expect(memory.requests).toBe(1);
      expect(memory.inFlight.size).toBe(0);
      // Exactly the provider's usage, priced: not the reservation, not nothing.
      const grant = { provider, model, credential: key } as const;
      const usage = dataOf(
        answer(),
        provider === "anthropic" ? "message_delta" : "response.completed",
      );
      const start =
        provider === "anthropic"
          ? (dataOf(answer(), "message_start") as { message: { usage: Json } }).message.usage
          : null;
      const metered =
        provider === "anthropic"
          ? // At the cache writes the request's own reservation read.
            messagesUsage(
              reserve("messages", grant, JSON.parse(r.body) as Json, text(r.body).length).writes,
              start,
              [(usage as { usage: Json }).usage],
            )
          : responsesUsage((usage as { response: { usage: Json } }).response.usage);
      expect(memory.spent).toBe(settle(grant, metered));
      // And its tokens, by kind, as the provider reported them.
      expect(memory.tokens).toEqual(metered);
      expect(memory.unit).toBe("usd");
      expect(memory.cut).toBe(0);
      expect(memory.responses).toBe(1);
    }
  });

  it("refused by its shape sends nothing and records why", async () => {
    const up = upstream(messagesText);
    const { proxy, memory } = proxyOf(opus(), up.fetch);
    const r = { ...claude, body: claude.body.replace('"stream":true', '"stream":false') };
    const res = await handle(proxy, request(r));
    expect(res.status).toBe(400);
    expect(up.sent).toEqual([]);
    expect(memory.events.map((e) => e.kind)).toEqual(["proxy-refused"]);
    expect(memory.requests).toBe(0);
  });

  // Review 10, L2: a request that does not stream is refused before the record sees it.
  for (const [api, r, a, answer] of [
    ["messages", () => claude, opus, () => messagesText],
    ["responses", () => codex, () => access("openai", "gpt-6.1-sol"), () => responsesText],
  ] as const)
    for (const [name, stream] of [
      ["false", false],
      ["absent", undefined],
      ['"true"', "true"],
    ] as const)
      it(`${api}: stream ${name} is refused with nothing reserved, sent or charged`, async () => {
        const up = upstream(answer());
        const { proxy, memory } = proxyOf(a(), up.fetch);
        const b = JSON.parse(r().body) as Record<string, Json>;
        if (stream === undefined) delete b.stream;
        else b.stream = stream;
        const res = await handle(proxy, request({ ...r(), body: JSON.stringify(b) }));
        expect({
          status: res.status,
          sent: up.sent.length,
          requests: memory.requests,
          inFlight: memory.inFlight.size,
          spent: memory.spent,
          events: memory.events.map((e) => e.kind),
        }).toEqual({
          status: 400,
          sent: 0,
          requests: 0,
          inFlight: 0,
          spent: 0,
          events: ["proxy-refused"],
        });
      });

  it("Claude Code's hello is answered here, with no token, while the job runs", async () => {
    const up = upstream(messagesText);
    const running = proxyOf(opus(), up.fetch);
    expect((await handle(running.proxy, request(hello))).status).toBe(200);
    const ended = proxyOf(access("anthropic", "claude-opus-5-5", { running: false }), up.fetch);
    expect((await handle(ended.proxy, request(hello))).status).toBe(400);
    expect(up.sent).toEqual([]);
  });

  it("that cannot reach the provider is a 502, its reservation spent, and a refusal", async () => {
    const { proxy, memory } = proxyOf(opus(), upstream("unreachable").fetch);
    const res = await handle(proxy, request(claude));
    expect(res.status).toBe(502);
    expect((await leaks(res)).leaked).toBe(false);
    expect(memory.inFlight.size).toBe(0);
    expect(memory.spent).toBeGreaterThan(0);
    expect(memory.cut).toBe(1);
    expect(memory.tokens).toEqual(Price.EMPTY_USAGE);
    expect(unavailable(memory)).toBe(true);
  });

  it("a provider's refusal counts toward the job's unavailable", async () => {
    const { proxy, memory } = proxyOf(opus(), upstream(overloaded).fetch);
    await drain(await handle(proxy, request(claude)));
    expect(memory.refusals).toBe(1);
    expect(unavailable(memory)).toBe(true);
    expect(memory.spent).toBe(0);
    // Settled at nothing, never cut: the provider ran nothing.
    expect(memory.cut).toBe(0);
  });

  it("with no credential left is refused as the provider would, without calling it", async () => {
    const up = upstream(messagesText);
    const { proxy, memory } = proxyOf(opus(), up.fetch, { credential: null });
    const res = await handle(proxy, request(claude));
    expect(res.status).toBe(401);
    expect(up.sent).toEqual([]);
    expect(unavailable(memory)).toBe(true);
  });

  it("with no credential left, a request to no model API is no refusal", async () => {
    const { proxy, memory } = proxyOf(opus(), upstream(messagesText).fetch, { credential: null });
    const res = await handle(proxy, request({ ...claude, path: "/anthropic/v1/files" }));
    expect(res.status).toBe(404);
    expect(memory.refusals).toBe(0);
  });
});

describe("the refund, from the job's side", () => {
  it("a run that produced output cannot be made to look refused by holding its stream open", async () => {
    // Call 1: the model answers; the job reads the output and never finishes reading.
    const { proxy, memory } = proxyOf(opus(), upstream(messagesText, overloaded).fetch);
    const res = await handle(proxy, request(claude));
    const reader = res.body?.getReader();
    let got = "";
    while (!got.includes("content_block_delta")) {
      const n = await reader?.read();
      if (n === undefined || n.done) break;
      got += str(n.value);
    }
    // Call 2: refused by the provider.
    await drain(await handle(proxy, request(claude)));
    expect([memory.responses, memory.refusals, unavailable(memory)]).toEqual([1, 1, false]);
    await reader?.cancel();
  });

  it("a provider that fails before any output still refunds; the job's own end does not", async () => {
    const broken = (s: Sent) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new Error(`reset ${s.url}`));
            },
          }),
          { status: 200 },
        ),
      );
    const a = proxyOf(opus(), upstream(broken).fetch);
    await drain(await handle(a.proxy, request(claude)));
    expect(unavailable(a.memory)).toBe(true);
    // The job ends while the provider is still being reached: fetch fails, as it does on an abort.
    const reaching = (_s: Sent, signal?: AbortSignal) =>
      new Promise<Response>((_, reject) =>
        signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    const reached = upstream(reaching);
    const c = proxyOf(access("anthropic", "claude-opus-5-5", { deadline: T0 + 40 }), reached.fetch);
    const calling = handle(c.proxy, request(claude));
    await until(() => reached.sent.length === 1);
    c.clock.advance(40);
    expect((await calling).status).toBe(502);
    expect([c.memory.refusals, unavailable(c.memory)]).toEqual([0, false]);
    const b = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 40 }),
      upstream("hang").fetch,
    );
    const hung = await handle(b.proxy, request(claude));
    b.clock.advance(40);
    await drain(hung);
    expect([b.memory.refusals, b.memory.responses]).toEqual([0, 0]);
  });
});

/**
 * The bodies of the tests that hold many: `MAX_BODY` and the bounds, all divided by `SCALE`. What
 * is held is counted the same at any scale; nine bodies of 8 MiB would cost only time to parse.
 * One body of the largest size is read whole below.
 */
const SCALE = 8;
const SCALED = MAX_BODY / SCALE;

describe("the body", () => {
  const sized = (change: (h: Record<string, string>) => void) => request(claude, TOKEN, change);

  it("is refused without a length, past MAX_BODY, encoded, or not its stated length", async () => {
    const up = upstream(messagesText);
    const { proxy, memory } = proxyOf(opus(), up.fetch);
    const cases: Array<[number, (h: Record<string, string>) => void]> = [
      [411, (h) => delete h["content-length"]],
      [413, (h) => (h["content-length"] = String(MAX_BODY + 1))],
      // An encoding is a header no recording has: refused by the shape before any body is read.
      [400, (h) => (h["content-encoding"] = "gzip")],
      [400, (h) => (h["content-length"] = String(Number(h["content-length"]) - 1))],
      [400, (h) => (h["content-length"] = "1e3")],
    ];
    for (const [status, change] of cases) {
      const res = await handle(proxy, sized(change));
      expect(res.status).toBe(status);
    }
    expect(up.sent).toEqual([]);
    expect(proxy.bodies.used).toBe(0);
    expect(memory.requests).toBe(0);
  });

  it("shorter than its stated length is refused, once the CLI stops sending", async () => {
    const { proxy } = proxyOf(opus(), upstream(messagesText).fetch);
    const res = await handle(
      proxy,
      request(claude, TOKEN, (h) => {
        h["content-length"] = String(Number(h["content-length"]) + 10);
      }),
    );
    expect(res.status).toBe(400);
    expect((await said(res)).error.message).toBe("a body not of its stated length");
    expect(proxy.bodies.used).toBe(0);
  });

  it("that never arrives is given up within its time, its room freed", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(text("{"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { proxy, clock } = proxyOf(opus(), upstream(messagesText).fetch, { bodyMs: 40 });
    const reading = handle(
      proxy,
      new Request("http://models.mergeloop.internal/anthropic/v1/messages?beta=true", {
        method: "POST",
        headers: { ...lowered(claude), "x-api-key": TOKEN, "content-length": "5000000" },
        body: stalled,
        duplex: "half",
      } as RequestInit),
    );
    // Its turn has come and its read begun: the deadline's timer and the read's are set.
    await until(() => clock.afters >= 2);
    clock.advance(40);
    const res = await reading;
    expect(res.status).toBe(408);
    expect(cancelled).toBe(true);
    expect(proxy.bodies.used).toBe(0);
  });

  it("is cancelled when refused unread, so the CLI is not left hanging", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true;
      },
    });
    const { proxy } = proxyOf(opus(), upstream(messagesText).fetch);
    const res = await handle(
      proxy,
      new Request("http://models.mergeloop.internal/anthropic/v1/messages?beta=true", {
        method: "POST",
        headers: { ...lowered(claude), "x-api-key": TOKEN, "content-length": String(MAX_BODY + 1) },
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
  });

  it("holds one copy of a body while it is sent, and none once the answer is being relayed", async () => {
    const big = grown(claude, MAX_BODY - 64);
    const bodies = new Bodies();
    let heldWhileSent = -1;
    const answering = async () => {
      heldWhileSent = bodies.used;
      return unkind(messagesText).response;
    };
    const { proxy } = proxyOf(opus(), upstream(answering).fetch, {
      bodies,
      caps: { ...CAPS, usd: 10_000 },
    });
    const res = await handle(proxy, request(big));
    expect(heldWhileSent).toBe(text(big.body).length);
    expect(bodies.used).toBe(0);
    await drain(res);
  });

  it("nine seats, each over half its job's bound: the isolate holds at most its bound, one at a time", async () => {
    const big = grown(claude, SCALED - 64);
    const bodies = new Bodies(ISOLATE_BODIES / SCALE, JOB_BODIES / SCALE);
    const { proxy } = proxyOf(opus(), upstream(messagesText).fetch, {
      bodies,
      caps: { ...CAPS, usd: 10_000 },
    });
    const all = await Promise.all(Array.from({ length: 9 }, () => handle(proxy, request(big))));
    for (const r of all) expect(r.status).toBe(200);
    await Promise.all(all.map((r) => drain(r)));
    expect(bodies.most).toBeLessThanOrEqual(ISOLATE_BODIES / SCALE);
    // One copy each, within the job's own bound: they take turns.
    expect(bodies.most).toBeGreaterThanOrEqual(text(big.body).length);
    expect(bodies.most).toBeLessThanOrEqual(JOB_BODIES / SCALE);
    expect(bodies.used).toBe(0);
  });
});

describe("the caps: spent + reserved in flight + this reservation ≤ cap", () => {
  const caps: Caps = { ...CAPS, waitMs: 200 };

  it("a single honest request reserving more than what is left is refused at once, the reason in the events", async () => {
    const up = upstream(messagesText);
    const { proxy, memory } = proxyOf(opus(), up.fetch, { caps });
    memory.spent = caps.usd - 0.01;
    const res = await handle(proxy, request(claude));
    expect(res.status).toBe(400);
    expect((await said(res)).error.message).toBe("proxy-cap: spend: the job reached its cap");
    expect(memory.events).toEqual([{ kind: "proxy-cap", cap: "spend" }]);
    expect(up.sent).toEqual([]);
  });

  it("in flight: the eleventh call waits for one of ten to end, then goes", async () => {
    const up = upstream("hang");
    const { proxy, memory, clock } = proxyOf(opus(), up.fetch, {
      caps: { ...caps, usd: 10_000 },
      clock: new TestClock(false),
    });
    const open = await Promise.all(
      Array.from({ length: 10 }, () => handle(proxy, request(claude))),
    );
    expect(memory.inFlight.size).toBe(10);
    const eleventh = handle(proxy, request(claude));
    await until(() => clock.sleeps === 1);
    expect(up.sent).toHaveLength(10);
    await open[0]?.body?.cancel();
    clock.advance(5);
    const res = await eleventh;
    expect(res.status).toBe(200);
    expect(up.sent).toHaveLength(11);
    for (const r of open.slice(1)) await r.body?.cancel();
    await res.body?.cancel();
  });

  it("in flight: a call that waits too long is a 400 naming the cap", async () => {
    const up = upstream("hang");
    const { proxy, memory } = proxyOf(opus(), up.fetch, {
      caps: { ...caps, inFlight: 1, waitMs: 30 },
    });
    const first = await handle(proxy, request(claude));
    const second = await handle(proxy, request(claude));
    expect(second.status).toBe(400);
    expect((await said(second)).error.message).toBe(
      "proxy-cap: in-flight: the job reached its cap",
    );
    expect(memory.events).toEqual([{ kind: "proxy-cap", cap: "in-flight" }]);
    await first.body?.cancel();
    // The one that gave up left its place: the next call goes at once.
    const next = await handle(proxy, request(claude));
    expect(next.status).toBe(200);
    await next.body?.cancel();
  });
});

describe("the job's end", () => {
  it("a call waiting for room when the job ends is never admitted nor sent", async () => {
    const up = upstream("hang");
    const { proxy, memory, clock } = proxyOf(opus(), up.fetch, {
      caps: { ...CAPS, inFlight: 1, waitMs: 2_000 },
      clock: new TestClock(false),
    });
    const first = await handle(proxy, request(claude));
    const waiting = handle(proxy, request(claude));
    await until(() => clock.sleeps === 1);
    if (memory.access !== undefined) memory.access = { ...memory.access, running: false };
    await first.body?.cancel();
    clock.advance(5);
    const res = await waiting;
    expect(res.status).toBe(400);
    expect(up.sent).toHaveLength(1);
    expect(memory.requests).toBe(1);
  });

  it("a job that ends between admission and sending sends nothing, its reservation released", async () => {
    const up = upstream(messagesText);
    const { proxy, memory, record } = proxyOf(opus(), up.fetch);
    const ending: ModelProxy = {
      ...proxy,
      record: {
        ...record,
        admit: async (...a) => {
          const admitted = await record.admit(...a);
          if (memory.access !== undefined) memory.access = { ...memory.access, running: false };
          return admitted;
        },
      },
    };
    const res = await handle(ending, request(claude));
    expect(res.status).toBe(400);
    expect(up.sent).toEqual([]);
    expect([memory.inFlight.size, memory.spent]).toEqual([0, 0]);
  });

  it("at the deadline, the call in flight is aborted and its reservation spent", async () => {
    const up = upstream("hang");
    const { proxy, memory, clock } = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 50 }),
      up.fetch,
    );
    const res = await handle(proxy, request(claude));
    clock.advance(50);
    const { ended } = await drain(res);
    expect(ended).toBe("error");
    expect(up.sent[0]?.aborted).toBe(true);
    expect(memory.inFlight.size).toBe(0);
    expect(memory.spent).toBeGreaterThan(0);
  });

  it("a provider that answers only after the call was aborted has its answer's stream cancelled", async () => {
    const answered = Promise.withResolvers<void>();
    const s = { cancelled: false };
    // A provider that ignores the call's signal and answers late, its stream still open.
    const up = upstream(async () => {
      await answered.promise;
      return new Response(
        new ReadableStream<Uint8Array>({
          cancel: () => {
            s.cancelled = true;
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const { proxy, clock } = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 50 }),
      up.fetch,
    );
    const handled = handle(proxy, request(claude));
    await until(() => up.sent.length === 1);
    clock.advance(50);
    answered.resolve();
    // Its own body fails, as an aborted call's does: a cancelled stream alone would end it cleanly.
    expect((await drain(await handled)).ended).toBe("error");
    await until(() => s.cancelled);
    expect(s.cancelled).toBe(true);
  });

  it("when the job leaves running, the next poll aborts the call in flight, and polling stops", async () => {
    const up = upstream("hang");
    const { proxy, memory, record, clock } = proxyOf(opus(), up.fetch, { pollMs: 20 });
    let polls = 0;
    const counted: ModelProxy = {
      ...proxy,
      record: {
        ...record,
        ended: () => {
          polls++;
          return record.ended();
        },
      },
    };
    const res = await handle(counted, request(claude));
    // Polled on the clock: none until it moves.
    expect(polls).toBe(0);
    clock.advance(20);
    expect(polls).toBe(1);
    if (memory.access !== undefined) memory.access = { ...memory.access, running: false };
    clock.advance(20);
    const { ended } = await drain(res);
    expect(ended).toBe("error");
    expect(up.sent[0]?.aborted).toBe(true);
    expect(memory.inFlight.size).toBe(0);
    const after = polls;
    clock.advance(10 * 20);
    expect(polls).toBe(after);
  });
});

describe("the record's writes", () => {
  it("are each handed to the platform's keeping, and settled by the time the response is done", async () => {
    const { proxy, kept, memory } = proxyOf(opus(), upstream(messagesText).fetch);
    await drain(await handle(proxy, request(claude)));
    // Admission, the outcome, the settle.
    expect(kept.length).toBeGreaterThanOrEqual(3);
    await Promise.all(kept);
    expect([memory.inFlight.size, memory.responses]).toEqual([0, 1]);
  });
});

describe("review 2: what is sent, and what is held while waiting", () => {
  it("a body that encodes longer than it was read is not sent, and its room is given back whole", async () => {
    // Numbers written short (1e15) inside a tool call's arguments re-encode longer (1000000000000000).
    const body = claude.body.replace(
      '"input":{"command":"echo checked"}',
      `"input":{"command":"echo checked","n":[${Array(20_000).fill("1e15").join(",")}]}`,
    );
    expect(body).not.toBe(claude.body);
    const up = upstream(messagesText);
    const bodies = new Bodies();
    const { proxy } = proxyOf(opus(), up.fetch, { bodies });
    const res = await handle(proxy, request({ ...claude, body }));
    expect(res.status).toBe(400);
    expect((await said(res)).error.message).toBe("a body that encodes longer than it was sent");
    expect(up.sent).toEqual([]);
    expect(bodies.used).toBe(0);
  });

  it("one job's calls waiting on a slow provider do not hold another job back, nor time out in the queue", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES / SCALE, JOB_BODIES / SCALE, clock.now);
    // Two of job A's bodies are more than its own bound: the second waits for the first.
    const big = grown(claude, SCALED - 64);
    expect(2 * text(big.body).length).toBeGreaterThan(JOB_BODIES / SCALE);
    // The provider answers job A's calls only when told.
    const answers: Array<() => void> = [];
    const slow = () =>
      new Promise<Response>((resolve) =>
        answers.push(() => resolve(unkind(messagesText).response)),
      );
    const a = proxyOf(opus(), upstream(slow).fetch, {
      bodies,
      job: "job-a",
      bodyMs: 40,
      caps: { ...CAPS, usd: 10_000 },
      clock,
    });
    const b = proxyOf(opus(), upstream(messagesText).fetch, { bodies, job: "job-b", clock });
    const first = handle(a.proxy, request(big));
    const second = handle(a.proxy, request(big));
    await until(() => answers.length === 1);
    // Job A's second has waited past `AGED_MS`, and past its read time, on its own job alone.
    clock.advance(2 * AGED_MS);
    // Job B's call goes all the same.
    let done = false;
    const other = handle(b.proxy, request(claude)).then((r) => {
      done = true;
      return r;
    });
    await until(() => done);
    expect((await other).status).toBe(200);
    await drain(await other);
    // Job A's second goes once its first is answered, and is not refused for its wait.
    answers.shift()?.();
    await until(() => answers.length === 1);
    answers.shift()?.();
    const [r1, r2] = await Promise.all([first, second]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    await Promise.all([drain(r1), drain(r2)]);
    expect(bodies.used).toBe(0);
  });

  it("a call waiting for room never waits past the job's deadline", async () => {
    const up = upstream("hang");
    const { proxy, clock } = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 60 }),
      up.fetch,
      {
        caps: { ...CAPS, inFlight: 1, waitMs: 10_000 },
      },
    );
    const slowSteps: ModelProxy = { ...proxy, waitStepsMs: [500, 500] };
    const first = await handle(slowSteps, request(claude));
    const second = await handle(slowSteps, request(claude));
    expect(second.status).toBe(400);
    // Its one wait ended at the deadline, not a step of 500 later.
    expect(clock.now()).toBe(T0 + 60);
    await first.body?.cancel();
  });

  it("a CLI that hangs up while waiting leaves no cap and no refusal, and gives its place up", async () => {
    const up = upstream("hang");
    const { proxy, memory, record, clock } = proxyOf(opus(), up.fetch, {
      caps: { ...CAPS, inFlight: 1, waitMs: 10_000 },
      clock: new TestClock(false),
    });
    const first = await handle(proxy, request(claude));
    const leaving = new AbortController();
    const waiting = handle(proxy, request(claude, TOKEN, undefined, leaving.signal));
    await until(() => clock.sleeps === 1);
    leaving.abort();
    await waiting;
    expect([memory.events, memory.refusals]).toEqual([[], 0]);
    await first.body?.cancel();
    // Its place is let go: a new call is admitted at once.
    expect((await record.admit("generation", "usd", 1, clock.now()))._tag).toBe("Admitted");
  });

  it("a CLI that hangs up while the provider is reached is no refusal", async () => {
    const leaving = new AbortController();
    const reaching = (_s: Sent, signal?: AbortSignal) =>
      new Promise<Response>((_, reject) => {
        leaving.signal.addEventListener("abort", () => reject(new Error("aborted")));
        signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const reached = upstream(reaching);
    const { proxy, memory } = proxyOf(opus(), reached.fetch);
    const call = handle(proxy, request(claude, TOKEN, undefined, leaving.signal));
    await until(() => reached.sent.length === 1);
    leaving.abort();
    await call;
    expect([memory.refusals, unavailable(memory)]).toEqual([0, false]);
  });
});

describe("a hang-up during admission (review 3, R6)", () => {
  /** A proxy whose record hears the CLI hang up while it is asked for room. */
  const hangingUpIn = (waitMs: number) => {
    const up = upstream("hang");
    const bodies = new Bodies();
    const { proxy, memory, record, clock } = proxyOf(opus(), up.fetch, {
      bodies,
      caps: { ...CAPS, inFlight: 1, waitMs },
    });
    const leaving = new AbortController();
    let asked = 0;
    const slow: ModelProxy = {
      ...proxy,
      waitStepsMs: [2_000, 2_000],
      record: {
        ...record,
        admit: async (...a) => {
          const r = await record.admit(...a);
          if (r._tag === "Wait" && ++asked === 1) leaving.abort();
          return r;
        },
      },
    };
    return { slow, memory, bodies, leaving, clock };
  };

  it("is heard at once, not after a step: its body and its place let go", async () => {
    const { slow, memory, bodies, leaving, clock } = hangingUpIn(10_000);
    const first = await handle(slow, request(claude));
    const res = await handle(slow, request(claude, TOKEN, undefined, leaving.signal));
    expect(res.status).toBe(400);
    // Heard before any step was slept.
    expect([clock.sleeps, clock.now()]).toEqual([0, T0]);
    expect(bodies.used).toBe(0);
    expect(memory.events).toEqual([]);
    await first.body?.cancel();
  });

  it("during the last ask records no cap that did not happen", async () => {
    const { slow, memory, leaving } = hangingUpIn(0);
    const first = await handle(slow, request(claude));
    const res = await handle(slow, request(claude, TOKEN, undefined, leaving.signal));
    expect((await said(res)).error.message).toBe("the request was given up before it was sent");
    expect(memory.events).toEqual([]);
    await first.body?.cancel();
  });
});

describe("the platform's clock", () => {
  it("sleeps not at all for a call already hung up, and as long as asked otherwise", async () => {
    let woke = false;
    void REAL_CLOCK.sleep(60_000, AbortSignal.abort()).then(() => {
      woke = true;
    });
    await until(() => woke);
    const going = new AbortController();
    let slept = false;
    void REAL_CLOCK.sleep(60_000, going.signal).then(() => {
      slept = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(slept).toBe(false);
    going.abort();
    await until(() => slept);
    const zero = REAL_CLOCK.after(0);
    await until(() => zero.aborted);
  });
});

describe("a wait already over before it starts (review 4, F5, F8)", () => {
  it("a body whose time has run out before its read is given up at once, its room freed", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { proxy } = proxyOf(opus(), upstream(messagesText).fetch, { bodyMs: 0 });
    const res = await handle(
      proxy,
      new Request("http://models.mergeloop.internal/anthropic/v1/messages?beta=true", {
        method: "POST",
        headers: { ...lowered(claude), "x-api-key": TOKEN, "content-length": "5" },
        body: stalled,
        duplex: "half",
      } as RequestInit),
    );
    expect([res.status, cancelled, proxy.bodies.used]).toEqual([408, true, 0]);
  });

  it("the platform's timers: none for a signal already aborted, and stopped with it", () => {
    vi.useFakeTimers();
    try {
      let ticks = 0;
      REAL_CLOCK.every(10, () => ticks++, AbortSignal.abort());
      vi.advanceTimersByTime(100);
      expect(ticks).toBe(0);
      const going = new AbortController();
      REAL_CLOCK.every(10, () => ticks++, going.signal);
      vi.advanceTimersByTime(30);
      going.abort();
      vi.advanceTimersByTime(100);
      expect(ticks).toBe(3);
      // A time already past is past at once, synchronously, by the clock contract (`timer`).
      expect(REAL_CLOCK.after(-1).aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the deadline and the CLI, at their edges (review 4)", () => {
  it("a body waiting for room when the deadline passes is told the job has ended, its place let go", async () => {
    const bodies = new Bodies(2 * MAX_BODY, MAX_BODY);
    const { proxy, clock } = proxyOf(opus(), upstream(messagesText).fetch, { bodies });
    // Another job's two bodies leave no room.
    const a = await bodies.acquire("other-1", MAX_BODY);
    const b = await bodies.acquire("other-2", MAX_BODY);
    let done = false;
    const res = handle(proxy, request(claude)).then((r) => {
      done = true;
      return r;
    });
    await until(() => clock.afters >= 1);
    clock.advance(2 * 60_000);
    await until(() => done);
    expect((await said(await res)).error.message).toBe(
      "the job has ended, or this is not its token",
    );
    a.release();
    b.release();
    expect(bodies.used).toBe(0);
  });

  it("a CLI that hangs up once the provider has answered is no refusal: the relay hears it", async () => {
    const up = upstream("hang");
    const { proxy, memory } = proxyOf(opus(), up.fetch);
    const leaving = new AbortController();
    const res = await handle(proxy, request(claude, TOKEN, undefined, leaving.signal));
    // The CLI reads the opening, and waits on the rest when it hangs up.
    const reader = res.body?.getReader();
    await reader?.read();
    const waiting = reader?.read();
    leaving.abort();
    await new Promise((r) => setImmediate(r));
    await reader?.cancel();
    await waiting?.catch(() => {});
    expect([memory.refusals, unavailable(memory)]).toEqual([0, false]);
  });
});

describe("letting go, counted (review 5, G6, G7, M32, M38, M43, M45)", () => {
  /** The record, its calls counted, and any of them made to fail. */
  const counted = (record: JobRecord, fail: Partial<Record<keyof JobRecord, true>> = {}) => {
    const calls: Record<string, number> = {};
    const wrapped = Object.fromEntries(
      Object.entries(record).map(([k, f]) => [
        k,
        async (...a: Array<unknown>) => {
          calls[k] = (calls[k] ?? 0) + 1;
          if (fail[k as keyof JobRecord]) throw new Error(`${k} failed`);
          return (f as (...x: Array<unknown>) => Promise<unknown>)(...a);
        },
      ]),
    ) as unknown as JobRecord;
    return { wrapped, calls };
  };

  it("a call admitted after waiting withdraws nothing: its place became its admission (M32)", async () => {
    const { proxy, memory, record } = proxyOf(opus(), upstream(messagesText).fetch, {
      caps: { ...CAPS, inFlight: 1, waitMs: 10_000 },
    });
    const other = await record.admit("generation", "usd", 0.01, T0);
    const { wrapped, calls } = counted(record);
    let asked = 0;
    const res = await handle(
      {
        ...proxy,
        record: {
          ...wrapped,
          admit: async (...a) => {
            if (++asked === 2 && other._tag === "Admitted") await record.settle(other.id, 0);
            return wrapped.admit(...a);
          },
        },
      },
      request(claude),
    );
    await drain(res);
    expect([res.status, calls.withdraw ?? 0, memory.inFlight.size]).toEqual([200, 0, 0]);
  });

  it("a call that waited too long withdraws its place once (M43)", async () => {
    const { proxy, record } = proxyOf(opus(), upstream("hang").fetch, {
      caps: { ...CAPS, inFlight: 1, waitMs: 10 },
    });
    await record.admit("generation", "usd", 0.01, T0);
    const { wrapped, calls } = counted(record);
    const res = await handle({ ...proxy, record: wrapped, waitMs: 10 }, request(claude));
    expect([res.status, calls.withdraw]).toEqual([400, 1]);
  });

  it("a release whose own writes fail still answers, and still asks each (M38a, M38b)", async () => {
    // Admitted, then the job ends before sending: its reservation is settled at nothing, and that
    // settle fails.
    const a = proxyOf(opus(), upstream(messagesText).fetch);
    const ending = counted(a.record, { settle: true });
    let accesses = 0;
    const res = await handle(
      {
        ...a.proxy,
        record: {
          ...ending.wrapped,
          access: async () => {
            const got = await a.record.access();
            return ++accesses === 2 && got !== undefined ? { ...got, running: false } : got;
          },
        },
      },
      request(claude),
    );
    // A settle at nothing that fails is asked once more (review 7).
    expect([res.status, ending.calls.settle]).toEqual([400, 2]);
    // A call waiting for room whose CLI goes: its place withdrawn, and that withdraw fails.
    const b = proxyOf(opus(), upstream("hang").fetch, {
      caps: { ...CAPS, inFlight: 1, waitMs: 10_000 },
      clock: new TestClock(false),
    });
    await b.record.admit("generation", "usd", 0.01, T0);
    const leaving = counted(b.record, { withdraw: true });
    const going = new AbortController();
    const waiting = handle(
      { ...b.proxy, record: leaving.wrapped },
      request(claude, TOKEN, undefined, going.signal),
    );
    await until(() => b.clock.sleeps === 1);
    going.abort();
    expect([(await waiting).status, leaving.calls.withdraw]).toEqual([400, 1]);
  });

  it("a body's room that fails to let go still leaves the reservation settled (G6)", async () => {
    const { proxy, memory, record } = proxyOf(opus(), upstream(messagesText).fetch);
    const real = new Bodies();
    const bodies = {
      acquire: async (job: string, n: number, signal?: AbortSignal) => {
        const hold = await real.acquire(job, n, signal);
        return {
          release: (bytes?: number) => {
            hold.release(bytes);
            if (bytes === undefined) throw new Error("the room could not be given back");
          },
        };
      },
    } as unknown as Bodies;
    let accesses = 0;
    await handle(
      {
        ...proxy,
        bodies,
        record: {
          ...record,
          access: async () => {
            if (++accesses === 2) throw new Error("the record failed");
            return record.access();
          },
        },
      },
      request(claude),
    ).catch(() => undefined);
    expect(memory.inFlight.size).toBe(0);
  });

  it("the deadline a call is sent under is the latest read's: one extended meanwhile is not cut (G7, M45)", async () => {
    const up = upstream(messagesText);
    const { proxy, memory, record, clock } = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 10 }),
      up.fetch,
    );
    let accesses = 0;
    const res = await handle(
      {
        ...proxy,
        record: {
          ...record,
          access: async () => {
            if (++accesses === 2 && memory.access !== undefined) {
              // The first deadline passes; the job's is extended before the last read.
              memory.access = { ...memory.access, deadline: T0 + 60_000 };
              clock.advance(20);
            }
            return record.access();
          },
        },
      },
      request(claude),
    );
    const { ended } = await drain(res);
    expect([res.status, ended, up.sent[0]?.aborted, memory.inFlight.size]).toEqual([
      200,
      "close",
      false,
      0,
    ]);
  });
});

describe("one settle or one cut, whichever way the call ends (review 5, G4)", () => {
  it("a CLI going while the provider's error is read: settled at nothing once, the relay's own settle after it ignored", async () => {
    let unblock!: () => void;
    const slow = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            return new Promise<void>((resolve) => {
              unblock = () => {
                // Its stream may have been cancelled by then, as a call's abort cancels it.
                try {
                  c.enqueue(text("{}"));
                  c.close();
                } catch {}
                resolve();
              };
            });
          },
        }),
        { status: 500 },
      );
    const { proxy, record, memory } = proxyOf(opus(), upstream(slow).fetch);
    let settles = 0;
    const going = new AbortController();
    const res = handle(
      {
        ...proxy,
        record: {
          ...record,
          settle: async (...a) => {
            settles++;
            return record.settle(...a);
          },
        },
      },
      request(claude, TOKEN, undefined, going.signal),
    );
    await until(() => unblock !== undefined);
    going.abort();
    await res;
    unblock();
    await new Promise((r) => setImmediate(r));
    expect([settles, memory.inFlight.size, memory.refusals]).toEqual([1, 0, 0]);
  });
});

describe("named mutants of review 6 (H7, H9, H10.2, H14, H17, H18)", () => {
  const sse = (events: ReadonlyArray<Record<string, unknown>>) =>
    text(events.map((e) => `event: ${e.type as string}\ndata: ${JSON.stringify(e)}\n\n`).join(""));

  it("a short-TTL request's unnamed cache writes settle at the short price, through the handler (H18)", async () => {
    const start = { input_tokens: 10, cache_creation_input_tokens: 10_000, output_tokens: 1 };
    const delta = { output_tokens: 5 };
    const up = upstream(
      async () =>
        new Response(
          sse([
            {
              type: "message_start",
              message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                content: [],
                model: "claude-opus-5-5",
                usage: start,
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn", stop_sequence: null },
              usage: delta,
            },
            { type: "message_stop" },
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    );
    const { proxy, memory } = proxyOf(opus(), up.fetch);
    // The recorded request marks its cache with no TTL: the short one.
    expect(claude.body.includes('"ttl"')).toBe(false);
    const { ended } = await drain(await handle(proxy, request(claude)));
    const grant = { provider: "anthropic" as const, model: "claude-opus-5-5", credential: key };
    const short = settle(grant, messagesUsage("short", start, [delta]));
    const long = settle(grant, messagesUsage("long", start, [delta]));
    expect(long).toBeGreaterThan(short);
    expect([ended, memory.spent]).toEqual(["close", short]);
  });

  it("the body's room is given back once the provider has the body, while its error is read (H17)", async () => {
    const bodies = new Bodies();
    let finish!: () => void;
    let reading = false;
    const up = upstream(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              reading = true;
              return new Promise<void>((resolve) => {
                finish = () => {
                  c.enqueue(text('{"type":"error","error":{"type":"api_error","message":"x"}}'));
                  c.close();
                  resolve();
                };
              });
            },
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        ),
    );
    const { proxy } = proxyOf(opus(), up.fetch, { bodies });
    const pending = handle(proxy, request(claude));
    await until(() => reading && finish !== undefined);
    expect(bodies.used).toBe(0);
    finish();
    expect((await pending).status).toBe(500);
  });

  it("a call whose lease passes during the last read of its job is not sent, nor charged (H14)", async () => {
    const up = upstream(messagesText);
    const { proxy, memory, record, clock } = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 4 * CAPS.callMs }),
      up.fetch,
    );
    let accesses = 0;
    const res = await handle(
      {
        ...proxy,
        record: {
          ...record,
          access: async () => {
            if (++accesses === 2) clock.advance(CAPS.callMs);
            return record.access();
          },
        },
      },
      request(claude),
    );
    expect([res.status, up.sent.length, memory.spent, memory.inFlight.size]).toEqual([
      400, 0, 0, 0,
    ]);
  });

  it("a CLI gone as the provider answers is answered as gone, the provider's call aborted (H10.2)", async () => {
    const leaving = new AbortController();
    let sent: AbortSignal | undefined;
    const up = upstream(async (_s, signal) => {
      sent = signal;
      leaving.abort();
      return new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    const { proxy, memory } = proxyOf(opus(), up.fetch);
    const res = await handle(proxy, request(claude, TOKEN, undefined, leaving.signal));
    expect([res.status, sent?.aborted, memory.inFlight.size, memory.refusals]).toEqual([
      400,
      true,
      0,
      0,
    ]);
  });

  const held = (signal: AbortSignal) => {
    const { proxy, clock } = proxyOf(opus(), upstream(messagesText).fetch);
    return new Held(proxy, clock, { signal, body: null });
  };

  it("what is to run on a hang-up already heard runs at once (H7)", () => {
    const leaving = new AbortController();
    leaving.abort();
    let ran = 0;
    held(leaving.signal).onHangUp(() => ran++);
    expect(ran).toBe(1);
  });

  it("once let go, the scope hears no hang-up (H9)", async () => {
    const leaving = new AbortController();
    const h = held(leaving.signal);
    let ran = 0;
    h.onHangUp(() => ran++);
    await h.release();
    leaving.abort();
    expect(ran).toBe(0);
  });
});

describe("review 7: one clock behaviour, a cancel that reaches the provider, and named survivors (I5, I9, H1, H6, H10, H14)", () => {
  const sse = (events: ReadonlyArray<Record<string, unknown>>) =>
    text(events.map((e) => `event: ${e.type as string}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  const START = {
    type: "message_start",
    message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1 } },
  };
  // A text block opened, so that its text is a fragment of it.
  const OPENED = {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  };
  const said = (t: string) => ({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: t },
  });

  for (const edge of ["lease", "deadline"] as const)
    for (const d of [-1, 0, 1])
      it(`the last read ${d < 0 ? "a moment before" : d === 0 ? "at" : "a moment after"} the ${edge}: the same on the platform's clock and a test's (I5)`, async () => {
        const results: Array<unknown> = [];
        for (const real of [true, false]) {
          let t = T0;
          const test = new TestClock(false);
          const clock: Clock = real
            ? { ...REAL_CLOCK, now: () => t }
            : { ...test, now: () => t, after: test.after, sleep: test.sleep, every: test.every };
          let fetched = 0;
          const { proxy, record } = proxyOf(
            access("anthropic", "claude-opus-5-5", { deadline: T0 + 60_000 }),
            async () => {
              fetched++;
              return new Response(text('{"type":"error"}'), { status: 500 });
            },
            { caps: { ...CAPS, callMs: edge === "lease" ? 1_000 : 10 * 60_000 } },
          );
          let accesses = 0;
          const res = await handle(
            {
              ...proxy,
              clock,
              record: {
                ...record,
                access: async () => {
                  if (++accesses === 2) t = (edge === "lease" ? T0 + 1_000 : T0 + 60_000) + d;
                  return record.access();
                },
              },
            },
            request(claude),
          );
          results.push([res.status, fetched]);
        }
        const sent = d < 0;
        expect(results).toEqual([
          [sent ? 500 : 400, sent ? 1 : 0],
          [sent ? 500 : 400, sent ? 1 : 0],
        ]);
      });

  /** An upstream whose body is `bytes`, then nothing more, telling when it is cancelled. */
  const cancellable = (status: number, bytes: Uint8Array) => {
    const seen = { cancelled: false };
    const fetch = upstream(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(bytes);
            },
            pull: () => new Promise(() => {}),
            cancel() {
              seen.cancelled = true;
            },
          }),
          {
            status,
            headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" },
          },
        ),
    ).fetch;
    return { seen, fetch };
  };

  it("a cancel reaches the provider's stream on every path that cancels it (I9)", async () => {
    const paths: Record<string, { status: number; bytes: Uint8Array; cli: "reads" | "cancels" }> = {
      "the CLI cancels": { status: 200, bytes: sse([START, OPENED, said("hi")]), cli: "cancels" },
      "a secret stops it": { status: 200, bytes: sse([START, OPENED, said(KEY)]), cli: "reads" },
      "an error frame ends it": {
        status: 200,
        bytes: sse([START, { type: "error", error: { type: "overloaded_error", message: "x" } }]),
        cli: "reads",
      },
      "a provider's error past its bound": {
        status: 500,
        bytes: new Uint8Array(70 * 1024),
        cli: "reads",
      },
    };
    for (const [name, p] of Object.entries(paths)) {
      const up = cancellable(p.status, p.bytes);
      const { proxy } = proxyOf(opus(), up.fetch);
      const res = await handle(proxy, request(claude));
      const reader = res.body?.getReader();
      if (p.cli === "cancels") {
        await reader?.read();
        await reader?.cancel();
      } else
        for (;;) {
          const r = await reader?.read().catch(() => ({ done: true }));
          if (r === undefined || r.done) break;
        }
      await until(() => up.seen.cancelled);
      expect([name, up.seen.cancelled]).toEqual([name, true]);
    }
  });

  it("a time not in the future is past on every clock at once: neither is asked for it (I5)", () => {
    for (const clock of [REAL_CLOCK, new TestClock(false)])
      for (const ms of [-1, 0, 1]) expect([ms, after(clock, ms).aborted]).toEqual([ms, ms <= 0]);
  });

  it("an answer of no body is no stream: a 502, nothing left in flight (H1)", async () => {
    const { proxy, memory } = proxyOf(
      opus(),
      upstream(async () => new Response(null, { status: 204 })).fetch,
    );
    const res = await handle(proxy, request(claude));
    expect([res.status, memory.inFlight.size]).toEqual([502, 0]);
  });

  it("once the answer is the CLI's, what the call was is recorded though its request has gone (H6)", async () => {
    const { proxy, memory, record } = proxyOf(opus(), upstream("hang").fetch);
    const told: Array<string> = [];
    const leaving = new AbortController();
    const res = await handle(
      {
        ...proxy,
        record: {
          ...record,
          answered: async (o) => {
            told.push(o);
            return record.answered(o);
          },
        },
      },
      request(claude, TOKEN, undefined, leaving.signal),
    );
    const reader = res.body?.getReader();
    await reader?.read();
    leaving.abort();
    await reader?.cancel();
    // Its opening read, no output: neither, told though the request has gone.
    expect([told, memory.refusals, memory.inFlight.size]).toEqual([["other"], 0, 0]);
    // Output reached the CLI before it went: the model ran, and the record says so.
    const up = cancellable(200, sse([START, OPENED, said("hi")]));
    const b = proxyOf(opus(), up.fetch);
    const going = new AbortController();
    const got = await handle(b.proxy, request(claude, TOKEN, undefined, going.signal));
    const r = got.body?.getReader();
    await r?.read();
    going.abort();
    await r?.cancel();
    expect([b.memory.responses, b.memory.inFlight.size]).toEqual([1, 0]);
  });

  it("a cut that fails once on the way out is asked again, so nothing stays in flight (H10)", async () => {
    const { proxy, memory, record } = proxyOf(opus(), upstream("unreachable").fetch);
    let cuts = 0;
    const res = await handle(
      {
        ...proxy,
        record: {
          ...record,
          cut: async (id) => {
            if (++cuts === 1) throw new Error("the record did not answer");
            return record.cut(id);
          },
        },
      },
      request(claude),
    );
    // Asked again under the end policy, and never thrown out: the CLI gets its 502 (review 8, J7).
    expect([res.status, cuts, memory.inFlight.size, memory.refusals]).toEqual([502, 2, 0, 1]);
  });

  it("a lease passed at the last read is told as the job's end, not as a CLI gone (H14)", async () => {
    const { proxy, record, clock } = proxyOf(
      access("anthropic", "claude-opus-5-5", { deadline: T0 + 4 * CAPS.callMs }),
      upstream(messagesText).fetch,
    );
    let accesses = 0;
    const res = await handle(
      {
        ...proxy,
        record: {
          ...record,
          access: async () => {
            if (++accesses === 2) clock.advance(CAPS.callMs);
            return record.access();
          },
        },
      },
      request(claude),
    );
    expect([res.status, str((await drain(res)).bytes).includes("the job has ended")]).toEqual([
      400,
      true,
    ]);
  });
});
