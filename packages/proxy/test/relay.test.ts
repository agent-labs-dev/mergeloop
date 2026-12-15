// A provider's answer, relayed to the CLI: the model's stream byte for byte, its usage-bearing final
// event held until the settle commits, any cut leaving the reservation, and nothing of the key or
// the token in what reaches the CLI, whatever the upstream echoes.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { beforeAll, describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { type Json, parse } from "../src/json.ts";
import { messagesUsage, reserve, responsesUsage, settle } from "../src/meter.ts";
import { leaks as leaksIn } from "../src/reduce.ts";
import { type Call, type Ledger, MAX_LINE, type Outcome, relay } from "../src/relay.ts";
import { type Captured, capture, concat, drain, str, text, unkind, until } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job-token-5d1c0e9a7b3f42e8";
const ACCESS = "eyJhbGciOiJSUzI1NiJ9.plan-access-token-c41f";
const ACCOUNT = "acct-7f3e2a91-0c5d-4b8e";

const anthropic: Grant = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
};
const openai: Grant = {
  provider: "openai",
  model: "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
};
const plan: Grant = {
  provider: "openai",
  model: "gpt-6.1-sol",
  credential: { kind: "chatgpt", accessToken: Redacted.make(ACCESS), accountId: ACCOUNT },
};

/** The reservation each grant's request makes: what a cut leaves spent. */
const reservation = (api: Api, grant: Grant): number => {
  const run = api === "messages" ? "claude-anthropic-edit-signed" : "codex-openai-reasoned";
  const file = join(new URL(".", import.meta.url).pathname, "..", "recordings", `${run}.json`);
  const r = JSON.parse(readFileSync(file, "utf8")) as {
    requests: Array<{ method: string; body: string }>;
  };
  const body = (r.requests.findLast((q) => q.method === "POST") as { body: string }).body;
  return reserve(api, grant, json(text(body)), text(body).length).amount;
};

/**
 * A job record that keeps what the relay told it and what it leaves spent: a settle's amount, or
 * a cut's whole reservation. Its settle commits when `commit` is called, if `manual`.
 */
const record = (manual = false, reserved = 0) => {
  const log: Array<string> = [];
  const state = {
    log,
    settled: undefined as number | undefined,
    spent: 0,
    cuts: 0,
    outcomes: [] as Array<Outcome>,
    commit: () => {},
  };
  const ledger: Ledger = {
    settle: (amount) => {
      log.push("settle");
      state.settled = amount;
      state.spent = amount;
      return manual
        ? new Promise<void>((resolve) => {
            state.commit = resolve;
          })
        : Promise.resolve();
    },
    cut: async () => {
      log.push("cut");
      state.cuts++;
      state.spent = reserved;
    },
    answered: async (o) => {
      state.outcomes.push(o);
    },
  };
  return { state, ledger };
};

type Relay = (call: Call, upstream: Response) => Promise<Response>;

const call = (
  api: Api,
  grant: Grant,
  ledger: Ledger,
  abort = () => {},
  endedByJob = () => false,
  writes: Call["writes"] = "none",
): Call => ({ api, grant, token: TOKEN, ledger, abort, endedByJob, writes });

const json = (b: Uint8Array): Json => {
  const r = parse(b);
  if ("error" in r) throw new Error(`not JSON: ${str(b)}`);
  return r.value;
};

/** Every SSE event's data in `bytes`, parsed. */
const events = (bytes: Uint8Array): Array<{ event: string; data: Json }> =>
  str(bytes)
    .split("\n\n")
    .filter((e) => e.trim() !== "")
    .map((e) => {
      const lines = e.split("\n");
      const ev = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
      const data = lines
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .join("\n");
      return { event: ev, data: json(text(data)) };
    });

/** Whether `out` holds any run of 8 characters of a secret, in its bytes or its headers. */
const leaks = (res: Response, body: Uint8Array, secrets: ReadonlyArray<string>): boolean => {
  const all = [str(body), ...[...res.headers].map(([k, v]) => `${k}: ${v}`)].join("\n");
  return leaksIn(all, secrets);
};

let messagesText: Captured;
let messagesThinking: Captured;
let messagesTool: Captured;
let responsesText: Captured;
let responsesExec: Captured;
let streamError: Captured;
let responsesFailed: Captured;

beforeAll(async () => {
  messagesText = await capture("messages", { text: "Both sides renamed it." }, anthropic.model);
  messagesThinking = await capture(
    "messages",
    { text: "Kept theirs.", thinking: "signed" },
    anthropic.model,
  );
  messagesTool = await capture(
    "messages",
    { tool: "Read", input: { file_path: "/work/a.ts" }, thinking: "redacted" },
    anthropic.model,
  );
  responsesText = await capture("responses", { text: "Kept ours.", reasoning: true }, openai.model);
  responsesExec = await capture("responses", { exec: "git status", reasoning: true }, openai.model);
  streamError = await capture("messages", { streamError: "overloaded_error" }, anthropic.model);
  responsesFailed = await capture(
    "responses",
    { failed: "rate_limit_exceeded", message: `slow down, ${KEY}` },
    openai.model,
  );
});

/** What the settle should be for a clean capture: the usage its final event names. */
const expected = (api: Api, grant: Grant, c: Captured): number => {
  if (api === "messages") {
    const start = dataOf(c, "message_start") as { message: { usage: Json } };
    const delta = dataOf(c, "message_delta") as { usage: Json };
    return settle(grant, messagesUsage("none", start.message.usage, [delta.usage]));
  }
  const done = dataOf(c, "response.completed") as { response: { usage: Json } };
  return settle(grant, responsesUsage(done.response.usage));
};

/** The data of `c`'s first `name` event. */
const dataOf = (c: Captured, name: string): Json => {
  const e = events(c.bytes).find((e) => e.event === name);
  if (e === undefined) throw new Error(`no ${name} event`);
  return e.data;
};

/** Where the settled usage ends in `c`: the byte after its last event's blank line. */
const finalEnd = (api: Api, c: Captured): number => {
  const s = str(c.bytes);
  const at = s.indexOf(api === "messages" ? "event: message_stop" : "event: response.completed");
  return new TextEncoder().encode(s.slice(0, s.indexOf("\n\n", at) + 2)).length;
};

/** Where the first model output's first line ends in `c`: from there the model has answered. */
const outputAt = (api: Api, c: Captured): number => {
  // The model's output is on its way once the first output event is sent, whole.
  const name =
    api === "messages" ? "event: content_block_start\n" : "event: response.output_item.added\n";
  const s = str(c.bytes);
  return new TextEncoder().encode(s.slice(0, s.indexOf("\n\n", s.indexOf(name)) + 2)).length;
};

describe("a clean stream", () => {
  const cases = () =>
    [
      ["messages", anthropic, messagesText],
      ["messages", anthropic, messagesThinking],
      ["messages", anthropic, messagesTool],
      ["responses", openai, responsesText],
      ["responses", openai, responsesExec],
      ["responses", plan, responsesExec],
    ] as const;

  it("reaches the CLI byte for byte, in any chunking, and settles at its usage once", async () => {
    for (const [api, grant, c] of cases())
      for (const chunk of [1, 7, 64, c.bytes.length]) {
        const { state, ledger } = record();
        const res = await relay(call(api, grant, ledger), unkind(c, { chunk }).response);
        const { bytes, ended } = await drain(res);
        expect(ended).toBe("close");
        expect(str(bytes)).toBe(str(c.bytes));
        expect(state.log).toEqual(["settle"]);
        expect(state.settled).toBe(expected(api, grant, c));
        expect(state.settled).toBeGreaterThan(0);
        expect(state.outcomes).toEqual(["model-response"]);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("text/event-stream");
      }
  });

  it("is settled from a slow upstream's late usage", async () => {
    const { state, ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind(messagesText, { chunk: 40, delay: 5 }).response,
    );
    await drain(res);
    expect(state.settled).toBe(expected("messages", anthropic, messagesText));
  });

  it("on a ChatGPT plan is metered in weighted tokens", async () => {
    const { state, ledger } = record();
    await drain(await relay(call("responses", plan, ledger), unkind(responsesText).response));
    const done = dataOf(responsesText, "response.completed") as { response: { usage: Json } };
    const usage = responsesUsage(done.response.usage);
    expect(state.settled).toBe(usage.input + usage.cacheWrite + 5 * usage.output);
  });
});

describe("the usage-bearing final event", () => {
  for (const [api, grant, name] of [
    ["messages", anthropic, "message_delta"],
    ["responses", openai, "response.completed"],
  ] as const)
    it(`${name} reaches the CLI only once the settle has committed`, async () => {
      const c = api === "messages" ? messagesText : responsesText;
      const { state, ledger } = record(true);
      const res = await relay(call(api, grant, ledger), unkind(c, { chunk: 1 }).response);
      const reader = res.body?.getReader();
      if (reader === undefined) throw new Error("no body");
      const got: Array<Uint8Array> = [];
      // Read until the relay waits on the settle; the read left waiting is kept for after.
      let pending = reader.read();
      for (;;) {
        const next = await Promise.race([
          pending,
          new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 50)),
        ]);
        if (next === "waiting") break;
        if (next.done) throw new Error("the stream ended before the settle committed");
        got.push(next.value);
        pending = reader.read();
      }
      expect(state.log).toEqual(["settle"]);
      expect(str(concat(got))).not.toContain(`event: ${name}`);
      expect(str(c.bytes).startsWith(str(concat(got)))).toBe(true);
      state.commit();
      for (let next = await pending; !next.done; next = await reader.read()) got.push(next.value);
      expect(str(concat(got))).toBe(str(c.bytes));
    });

  it("held in a wrong proxy (the Rust's: every byte straight through) shows it to this test", async () => {
    const wrong: Relay = async (_call, upstream) => upstream;
    const { state, ledger } = record(true);
    const res = await wrong(call("messages", anthropic, ledger), unkind(messagesText).response);
    const { bytes } = await drain(res);
    expect(state.log).toEqual([]);
    expect(str(bytes)).toContain("event: message_delta");
  });
});

describe("a cut", () => {
  const cases = () =>
    [
      ["messages", anthropic, messagesThinking],
      ["responses", openai, responsesExec],
    ] as const;

  // Each stream, cut by an error and by an end, its own test: every byte of it a cut point, in the
  // upstream's usual chunks (any chunking is tested above).
  // The streams are read once the suite starts: each test takes its own by its place.
  for (const [n, api] of (["messages", "responses"] as const).entries())
    for (const cutWith of ["error", "end"] as const)
      it(`upstream ${api}, by ${cutWith}, at every byte: never recorded below what was billed, and told what it was`, async () => {
        const [, grant, c] = cases()[n] as ReturnType<typeof cases>[number];
        const whole = finalEnd(api, c);
        const answered = outputAt(api, c);
        const reserved = reservation(api, grant);
        // The oracle: the provider bills at most the whole stream's usage, at any cut.
        const billed = expected(api, grant, c);
        expect(reserved).toBeGreaterThan(billed);
        for (let at = 0; at < c.bytes.length; at++) {
          const { state, ledger } = record(false, reserved);
          let aborted = 0;
          const res = await relay(
            call(api, grant, ledger, () => aborted++),
            unkind(c, { cutAt: at, cutWith }).response,
          );
          const { bytes, ended } = await drain(res);
          const label = `${api} cut at ${at} by ${cutWith}`;
          expect(str(c.bytes).startsWith(str(bytes)), label).toBe(true);
          expect(state.spent, label).toBeGreaterThanOrEqual(billed);
          if (at >= whole) {
            expect([state.log, state.settled], label).toEqual([["settle"], billed]);
          } else {
            expect([state.log, state.spent], label).toEqual([["cut"], reserved]);
            expect(str(bytes), label).not.toContain(
              api === "messages" ? "event: message_delta" : "event: response.completed",
            );
            // A clean end on a line's end closes; one inside a line, or a break, is an error.
            const onLine = at === 0 || c.bytes[at - 1] === 10;
            expect(ended, label).toBe(cutWith === "end" && onLine ? "close" : "error");
          }
          expect(state.outcomes, label).toEqual([at >= answered ? "model-response" : "refusal"]);
          if (cutWith === "error") expect(aborted, label).toBe(1);
        }
      });

  it("by the CLI hanging up, at any point: the reservation left unless settled at its usage", async () => {
    for (const [api, grant, c] of cases()) {
      const whole = finalEnd(api, c);
      const reserved = reservation(api, grant);
      for (let reads = 0; reads * 9 < c.bytes.length + 9; reads++) {
        const { state, ledger } = record(false, reserved);
        let aborted = 0;
        const up = unkind(c, { chunk: 9 });
        const res = await relay(
          call(api, grant, ledger, () => aborted++),
          up.response,
        );
        const reader = res.body?.getReader();
        if (reader === undefined) throw new Error("no body");
        for (let i = 0; i < reads; i++) if ((await reader.read()).done) break;
        await reader.cancel();
        const label = `${api} after ${reads} reads`;
        if (up.seen.pulled < whole) {
          expect([state.log, state.spent], label).toEqual([["cut"], reserved]);
          expect(aborted, label).toBe(1);
          expect(up.seen.cancelled, label).toBe(true);
        } else
          expect([state.log, state.settled], label).toEqual([["settle"], expected(api, grant, c)]);
        expect(state.spent, label).toBeGreaterThanOrEqual(expected(api, grant, c));
      }
    }
  });

  it("by a hang-up before any output says neither model response nor refusal", async () => {
    const { state, ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind(messagesText, { chunk: 4 }).response,
    );
    const reader = res.body?.getReader();
    await reader?.read();
    await reader?.cancel();
    expect(state.outcomes).toEqual(["other"]);
  });

  it("after the last byte changes nothing", async () => {
    const { state, ledger } = record();
    const res = await relay(call("messages", anthropic, ledger), unkind(messagesText).response);
    const reader = res.body?.getReader();
    if (reader === undefined) throw new Error("no body");
    for (;;) if ((await reader.read()).done) break;
    await reader.cancel();
    expect(state.log).toEqual(["settle"]);
  });

  it("by a hang-up while the settle commits still settles", async () => {
    const { state, ledger } = record(true);
    const res = await relay(call("messages", anthropic, ledger), unkind(messagesText).response);
    const reader = res.body?.getReader();
    if (reader === undefined) throw new Error("no body");
    const pending = reader.read().then(async function more(): Promise<void> {
      const n = await reader.read();
      if (!n.done) return more();
    });
    await until(() => state.log.length > 0);
    expect(state.log).toEqual(["settle"]);
    // The CLI's cancel waits for the settle in flight: it is the call's one end.
    const cancelled = reader.cancel();
    state.commit();
    await cancelled;
    await pending.catch(() => {});
    expect(state.log).toEqual(["settle"]);
  });

  it("by a CLI that never reads holds the upstream back", async () => {
    const { state, ledger } = record();
    const up = unkind(messagesThinking, { chunk: 16 });
    await relay(call("messages", anthropic, ledger), up.response);
    await new Promise((r) => setTimeout(r, 50));
    expect(up.seen.pulled).toBeLessThan(messagesThinking.bytes.length / 2);
    expect(state.log).toEqual([]);
  });

  it("by a line longer than MAX_LINE: aborted, the reservation left", async () => {
    const head = str(messagesText.bytes).split("\n\n")[0];
    const long = text(`${head}\n\nevent: ping\ndata: "${"x".repeat(MAX_LINE)}"\n\n`);
    const { state, ledger } = record();
    let aborted = 0;
    const up = unkind({ ...messagesText, bytes: long }, { chunk: 65536 });
    const res = await relay(
      call("messages", anthropic, ledger, () => aborted++),
      up.response,
    );
    const { bytes, ended } = await drain(res);
    expect(ended).toBe("error");
    expect(state.log).toEqual(["cut"]);
    expect(aborted).toBe(1);
    expect(up.seen.cancelled).toBe(true);
    expect(bytes.length).toBeLessThan(MAX_LINE);
  });

  it("by a line longer than MAX_LINE that came whole in one chunk", async () => {
    const head = str(messagesText.bytes).split("\n\n")[0];
    const long = text(`${head}\n\nevent: ${"x".repeat(MAX_LINE + 8)}\n\n`);
    const { state, ledger } = record();
    const up = unkind({ ...messagesText, bytes: long }, { chunk: long.length });
    const { bytes, ended } = await drain(
      await relay(call("messages", anthropic, ledger), up.response),
    );
    expect(ended).toBe("error");
    expect(state.log).toEqual(["cut"]);
    expect(bytes.length).toBeLessThan(MAX_LINE);
  });

  it("by a line that never ends: stopped at MAX_LINE, not at the stream's end", async () => {
    const head = str(messagesText.bytes).split("\n\n")[0];
    const endless = text(`${head}\n\nevent: ping\ndata: "${"x".repeat(3 * MAX_LINE)}`);
    const { state, ledger } = record();
    let aborted = 0;
    const up = unkind({ ...messagesText, bytes: endless }, { chunk: 65536 });
    const res = await relay(
      call("messages", anthropic, ledger, () => aborted++),
      up.response,
    );
    const { ended } = await drain(res);
    expect(ended).toBe("error");
    expect(state.log).toEqual(["cut"]);
    expect(aborted).toBe(1);
    expect(up.seen.pulled).toBeLessThan(MAX_LINE + 2 * 65536);
  });

  it("settles from message_start's input when the final delta names only its output", async () => {
    const s = str(messagesText.bytes)
      .split("\n\n")
      .map((e) => {
        if (!e.startsWith("event: message_delta\n")) return e;
        const data = JSON.parse(e.split("\ndata: ")[1] ?? "");
        return `event: message_delta\ndata: ${JSON.stringify({ ...data, usage: { output_tokens: 40 } })}`;
      })
      .join("\n\n");
    const start = dataOf(messagesText, "message_start") as { message: { usage: Json } };
    const { state, ledger } = record();
    await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: text(s) }).response,
      ),
    );
    expect(state.settled).toBe(
      settle(anthropic, messagesUsage("none", start.message.usage, [{ output_tokens: 40 }])),
    );
  });

  it("of a stream whose usage never names its input leaves the reservation", async () => {
    // No `message_start`, and a delta that names only its output: the input is not known.
    const s = str(messagesText.bytes)
      .split("\n\n")
      .slice(1)
      .map((e) => {
        if (!e.startsWith("event: message_delta\n")) return e;
        const data = JSON.parse(e.split("\ndata: ")[1] ?? "");
        return `event: message_delta\ndata: ${JSON.stringify({ ...data, usage: { output_tokens: 40 } })}`;
      })
      .join("\n\n");
    expect(s).toContain('"usage":{"output_tokens":40}');
    const { state, ledger } = record();
    await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: text(s) }).response,
      ),
    );
    expect(state.log).toEqual(["cut"]);
  });

  it("when the settle fails: the reservation left, the usage never sent, the stream broken", async () => {
    const state = { log: [] as Array<string> };
    const ledger: Ledger = {
      settle: () => {
        state.log.push("settle");
        return Promise.reject(new Error("record unavailable"));
      },
      cut: async () => {
        state.log.push("cut");
      },
      answered: async () => {},
    };
    const { bytes, ended } = await drain(
      await relay(call("messages", anthropic, ledger), unkind(messagesText).response),
    );
    // A settle with a cost is asked twice before the call is cut.
    expect(state.log).toEqual(["settle", "settle", "cut"]);
    expect(ended).toBe("error");
    expect(str(bytes)).not.toContain("event: message_delta");
  });

  it("waits for the record: the CLI's stream ends only once its cut and its outcome are written", async () => {
    const log: Array<string> = [];
    const slow = (what: string, ms: number) => () =>
      new Promise<void>((r) =>
        setTimeout(() => {
          log.push(what);
          r();
        }, ms),
      );
    // The cut is the slower: it is written before the outcome only if it was waited for.
    const ledger: Ledger = {
      settle: slow("settled", 5),
      cut: slow("cut", 40),
      answered: slow("answered", 5),
    };
    const up = unkind(messagesText, { chunk: 9, cutAt: 30 });
    const { ended } = await drain(await relay(call("messages", anthropic, ledger), up.response));
    expect(ended).toBe("error");
    expect(log).toEqual(["cut", "answered"]);
    const hung = await relay(call("messages", anthropic, ledger), unkind(messagesText).response);
    log.length = 0;
    await hung.body?.cancel();
    expect(log).toEqual(["cut", "answered"]);
  });
});

describe("a provider error", () => {
  const echoing = (
    status: number,
    body: string,
    headers: Record<string, string> = {},
    secret = KEY,
  ) =>
    unkind({
      status,
      headers: {
        "content-type": "application/json",
        "x-echo": `Bearer ${secret}`,
        "request-id": `req_${secret.slice(10, 30)}`,
        ...headers,
      },
      bytes: text(body),
    });

  it("401 or 403 gets a fixed body, says not to retry, and counts as a refusal", async () => {
    for (const [status, type] of [
      [401, "authentication_error"],
      [403, "permission_error"],
    ] as const)
      for (const [api, grant] of [
        ["messages", anthropic],
        ["responses", openai],
        ["responses", plan],
      ] as const) {
        const { state, ledger } = record();
        // The upstream echoes the credential it was sent, whichever it is.
        const secret = grant === plan ? ACCESS : KEY;
        const body = JSON.stringify({
          type: "error",
          error: { type: "invalid_key", message: `the key ${secret} for ${ACCOUNT} is not valid` },
        });
        const up = echoing(status, body, {}, secret);
        const res = await relay(call(api, grant, ledger), up.response);
        const { bytes } = await drain(res);
        expect(res.status).toBe(status);
        expect(res.headers.get("x-should-retry")).toBe("false");
        const err = json(bytes) as { error: { type: string; message: string } };
        expect(err.error.type).toBe(type);
        expect(str(bytes)).not.toContain("invalid_key");
        expect(leaks(res, bytes, grant === plan ? [secret, TOKEN, ACCOUNT] : [secret, TOKEN])).toBe(
          false,
        );
        expect(state.log).toEqual(["settle"]);
        expect(state.settled).toBe(0);
        expect(state.outcomes).toEqual(["refusal"]);
      }
  });

  it("402, 429, 5xx and 529 are written here, nothing of the key in them, as refusals", async () => {
    for (const status of [402, 429, 500, 503, 529]) {
      const { state, ledger } = record();
      const message = `over the limit for ${KEY} (token ${TOKEN}), key ends ${KEY.slice(-9)}`;
      const up = echoing(
        status,
        JSON.stringify({
          type: "error",
          error: { type: "rate_limit_error", message, key: KEY },
          request_id: KEY,
        }),
        { "retry-after": "7" },
      );
      const res = await relay(call("messages", anthropic, ledger), up.response);
      const { bytes } = await drain(res);
      expect(res.status).toBe(status);
      expect(res.headers.get("retry-after")).toBe("7");
      expect(res.headers.get("x-should-retry")).toBeNull();
      expect(leaks(res, bytes, [KEY, TOKEN])).toBe(false);
      const err = json(bytes) as { type: string; error: Record<string, string> };
      // A 402 is written as Anthropic's words for no credit, which Claude Code reads as unavailable.
      expect(err).toEqual({
        type: "error",
        error:
          status === 402
            ? {
                type: "billing_error",
                message:
                  "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
              }
            : {
                type: "rate_limit_error",
                message: `the provider answered ${status} (rate_limit_error)`,
              },
      });
      expect(state.outcomes).toEqual(["refusal"]);
      expect(state.settled).toBe(0);
    }
  });

  it("400 is re-encoded as the API's own, and is no refusal", async () => {
    const { state, ledger } = record();
    const res = await relay(
      call("responses", openai, ledger),
      echoing(
        400,
        JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: `too long; your key ${KEY}`,
            param: "input",
          },
        }),
      ).response,
    );
    const { bytes } = await drain(res);
    expect(json(bytes)).toEqual({
      error: {
        type: "invalid_request_error",
        code: "context_length_exceeded",
        message: "the provider answered 400 (context_length_exceeded)",
      },
    });
    expect(state.outcomes).toEqual(["other"]);
  });

  it("that is not JSON, or huge, is reduced to its status's type, within MAX_ERROR", async () => {
    for (const body of [`<html>${KEY}</html>`, `{"error":{"message":"${"y".repeat(200_000)}"}}`]) {
      const { state, ledger } = record();
      const up = echoing(529, body);
      const res = await relay(call("messages", anthropic, ledger), up.response);
      const { bytes } = await drain(res);
      expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
      const err = json(bytes) as { error: { type: string } };
      expect(err.error.type).toBe("overloaded_error");
      expect(leaks(res, bytes, [KEY])).toBe(false);
      expect(state.outcomes).toEqual(["refusal"]);
    }
  });

  it("with an error type that holds the key loses that type", async () => {
    const { ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      echoing(429, JSON.stringify({ type: "error", error: { type: KEY, message: "no" } })).response,
    );
    const { bytes } = await drain(res);
    expect((json(bytes) as { error: { type: string } }).error.type).toBe("rate_limit_error");
  });

  it("in a stream is written here, nothing of the key in it, and counts as a refusal", async () => {
    const withKey = text(
      str(streamError.bytes).replace('"Overloaded"', JSON.stringify(`busy ${KEY}`)),
    );
    const { state, ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind({ ...streamError, bytes: withKey }, { chunk: 3 }).response,
    );
    const { bytes } = await drain(res);
    expect(leaks(res, bytes, [KEY])).toBe(false);
    const evs = events(bytes);
    expect(evs.map((e) => e.event)).toEqual(["message_start", "error"]);
    expect(evs[1]?.data).toEqual({
      type: "error",
      error: {
        type: "overloaded_error",
        message: "the provider's stream failed (overloaded_error)",
      },
    });
    // The stream had no usage: its reservation stands.
    expect(state.log).toEqual(["cut"]);
    expect(state.outcomes).toEqual(["refusal"]);
  });

  it("as a failed response keeps the code Codex reads, nothing of the key", async () => {
    const { state, ledger } = record();
    const res = await relay(call("responses", openai, ledger), unkind(responsesFailed).response);
    const { bytes } = await drain(res);
    expect(leaks(res, bytes, [KEY])).toBe(false);
    const failed = events(bytes).find((e) => e.event === "response.failed")?.data as {
      response: { status: string; error: { code: string; message: string } };
    };
    expect(failed.response.status).toBe("failed");
    expect(failed.response.error).toEqual({
      code: "rate_limit_exceeded",
      message: "the provider's stream failed (rate_limit_exceeded)",
    });
    expect(state.outcomes).toEqual(["refusal"]);
  });

  it("in a stream that is the request's own fault is no refusal", async () => {
    const bad = text(str(streamError.bytes).replace("overloaded_error", "invalid_request_error"));
    const { state, ledger } = record();
    await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...streamError, bytes: bad }).response,
      ),
    );
    expect(state.outcomes).toEqual(["other"]);
  });
});

describe("response headers", () => {
  it("only the allowlisted ones reach the CLI, each a value of its kind, none holding the key", async () => {
    const { ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind(messagesText, {
        headers: {
          "set-cookie": "s=1",
          "x-api-key": KEY,
          "anthropic-organization-id": "org_1",
          "request-id": `req_${KEY}`,
          "x-request-id": "req_011CVa",
          "retry-after": "1",
        },
      }).response,
    );
    await drain(res);
    // No id of the provider's is copied, however plain.
    expect([...res.headers.keys()].sort()).toEqual(["content-type", "retry-after"]);
  });

  it("differs from the Rust, which forwarded every header the provider sent", async () => {
    const { ledger } = record();
    const res = await relay(
      call("responses", openai, ledger),
      unkind(responsesText, { headers: { "x-echo": KEY, "openai-organization": "org" } }).response,
    );
    await drain(res);
    expect(res.headers.has("x-echo")).toBe(false);
    expect(res.headers.has("openai-organization")).toBe(false);
  });

  it("differs from the Rust, which passed a provider's error body through as it came", async () => {
    const { ledger } = record();
    const body = JSON.stringify({
      error: { message: `bad key ${KEY}`, type: "invalid_request_error" },
    });
    const res = await relay(
      call("responses", openai, ledger),
      unkind({ status: 400, headers: {}, bytes: text(body) }).response,
    );
    const { bytes } = await drain(res);
    expect(str(bytes)).not.toBe(body);
    expect(leaks(res, bytes, [KEY])).toBe(false);
  });

  it("a wrong proxy that passes errors through is caught by the leak check", async () => {
    const wrong: Relay = async (_call, upstream) => upstream;
    const { ledger } = record();
    const res = await wrong(
      call("messages", anthropic, ledger),
      unkind({ status: 500, headers: { "x-echo": KEY }, bytes: text(`{"m":"${KEY}"}`) }).response,
    );
    const { bytes } = await drain(res);
    expect(leaks(res, bytes, [KEY])).toBe(true);
  });
});

describe("what the answer is decides how it goes, never a header's spelling", () => {
  it("a stream however its type is spelled, or with none, is read as a stream", async () => {
    const withKey = text(
      str(streamError.bytes).replace('"Overloaded"', JSON.stringify(`busy ${KEY}`)),
    );
    for (const type of [
      "TEXT/EVENT-STREAM",
      "Text/Event-Stream; charset=utf-8",
      " text/event-stream",
      "application/json",
      "",
    ]) {
      const { state, ledger } = record();
      const res = await relay(
        call("messages", anthropic, ledger),
        unkind({
          status: 200,
          headers: type === "" ? {} : { "content-type": type },
          bytes: withKey,
        }).response,
      );
      const { bytes } = await drain(res);
      expect([type, leaks(res, bytes, [KEY])]).toEqual([type, false]);
      expect(events(bytes).map((e) => e.event)).toEqual(["message_start", "error"]);
      expect(state.outcomes).toEqual(["refusal"]);
    }
  });

  it("a 2xx body that is no stream is cut and sent nowhere", async () => {
    const body = JSON.stringify({
      type: "message",
      content: [{ type: "text", text: KEY }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    for (const type of ["application/json", "text/event-stream"]) {
      const { state, ledger } = record();
      const res = await relay(
        call("messages", anthropic, ledger),
        unkind({ status: 200, headers: { "content-type": type }, bytes: text(body) }).response,
      );
      const { bytes, ended } = await drain(res);
      expect([str(bytes), ended]).toEqual(["", "error"]);
      expect(state.log).toEqual(["cut"]);
      expect(state.outcomes).toEqual(["refusal"]);
    }
  });

  it("a line no stream has, with nothing of a secret in it, stops the stream there", async () => {
    const odd = text(
      str(messagesText.bytes).replace(
        "event: content_block_start",
        '{\n  "text": 1\n}\nevent: content_block_start',
      ),
    );
    const { state, ledger } = record();
    const { bytes, ended } = await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: odd }).response,
      ),
    );
    expect(ended).toBe("error");
    expect(str(bytes)).not.toContain('"text": 1');
    expect(state.log).toEqual(["cut"]);
  });

  it("a line no stream has stops the stream there", async () => {
    const odd = text(
      str(messagesText.bytes).replace(
        "event: content_block_start",
        `junk ${KEY}\nevent: content_block_start`,
      ),
    );
    const { state, ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind({ ...messagesText, bytes: odd }).response,
    );
    const { bytes, ended } = await drain(res);
    expect(ended).toBe("error");
    expect(leaks(res, bytes, [KEY])).toBe(false);
    expect(state.log).toEqual(["cut"]);
  });

  it("a whole secret in the stream, in any form, stops it before that line is sent", async () => {
    for (const echo of [KEY, KEY.toUpperCase(), btoa(KEY), TOKEN]) {
      const echoed = text(str(messagesText.bytes).replace("Both sides renamed it.", `see ${echo}`));
      const { state, ledger } = record();
      const res = await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: echoed }).response,
      );
      const { bytes, ended } = await drain(res);
      expect([echo, ended, str(bytes).includes(echo)]).toEqual([echo, "error", false]);
      expect(state.log).toEqual(["cut"]);
    }
    // A plan's account too.
    const planned = text(str(responsesText.bytes).replace("Kept ours.", `for ${ACCOUNT}`));
    const p = record();
    const { ended } = await drain(
      await relay(
        call("responses", plan, p.ledger),
        unkind({ ...responsesText, bytes: planned }).response,
      ),
    );
    expect([ended, p.state.log]).toEqual(["error", ["cut"]]);
    // A part of a key, as a model may write one, goes through.
    const part = text(
      str(messagesText.bytes).replace("Both sides renamed it.", `keys start ${KEY.slice(0, 13)}`),
    );
    const { bytes } = await drain(
      await relay(
        call("messages", anthropic, record().ledger),
        unkind({ ...messagesText, bytes: part }).response,
      ),
    );
    expect(str(bytes)).toBe(str(part));
  });

  it("a status with no body (204, 304) is answered as a 502 written here", async () => {
    for (const status of [204, 205, 304]) {
      const { state, ledger } = record();
      const res = await relay(call("messages", anthropic, ledger), new Response(null, { status }));
      expect(res.status).toBe(502);
      expect(json((await drain(res)).bytes)).toEqual({
        type: "error",
        error: { type: "api_error", message: "the provider answered 502 (api_error)" },
      });
      expect(state.log).toEqual([status === 304 ? "settle" : "cut"]);
      expect(state.outcomes).toEqual([status === 304 ? "other" : "refusal"]);
    }
  });
});

describe("the usage", () => {
  /** `c` with its delta replaced by `deltas`, each with the output given. */
  const deltas = (c: Captured, outputs: ReadonlyArray<number>) =>
    text(
      str(c.bytes)
        .split("\n\n")
        .flatMap((e) => {
          if (!e.startsWith("event: message_delta\n")) return [e];
          const data = JSON.parse(e.split("\ndata: ")[1] ?? "");
          return outputs.map(
            (o) =>
              `event: message_delta\ndata: ${JSON.stringify({ ...data, usage: { ...data.usage, output_tokens: o } })}`,
          );
        })
        .join("\n\n"),
    );

  it("is read to the last of several deltas, all held until the stream's stop", async () => {
    const s = deltas(messagesText, [1, 50_000]);
    const { state, ledger } = record(true);
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind({ ...messagesText, bytes: s }, { chunk: 1 }).response,
    );
    const reader = res.body?.getReader();
    if (reader === undefined) throw new Error("no body");
    const got: Array<Uint8Array> = [];
    let pending = reader.read();
    for (;;) {
      const next = await Promise.race([
        pending,
        new Promise<"waiting">((r) => setTimeout(() => r("waiting"), 50)),
      ]);
      if (next === "waiting") break;
      if (next.done) throw new Error("ended before the settle");
      got.push(next.value);
      pending = reader.read();
    }
    expect(str(concat(got))).not.toContain("message_delta");
    const start = dataOf(messagesText, "message_start") as { message: { usage: Json } };
    const delta = dataOf(messagesText, "message_delta") as { usage: Record<string, Json> };
    expect(state.settled).toBe(
      settle(
        anthropic,
        messagesUsage("none", start.message.usage, [{ ...delta.usage, output_tokens: 50_000 }]),
      ),
    );
    state.commit();
    for (let next = await pending; !next.done; next = await reader.read()) got.push(next.value);
    expect(str(concat(got))).toBe(str(s));
  });

  it("of deltas whose stream never stops is cut, the reservation left", async () => {
    const s = text(
      str(deltas(messagesText, [1, 9])).replace(/event: message_stop\ndata: [^\n]*\n\n/, ""),
    );
    const { state, ledger } = record();
    const { bytes } = await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: s }).response,
      ),
    );
    expect(state.log).toEqual(["cut"]);
    expect(str(bytes)).not.toContain("message_delta");
  });

  it("of an incomplete response is held and settled once, as a completed one", async () => {
    const s = text(
      str(responsesText.bytes).replaceAll("response.completed", "response.incomplete"),
    );
    const { state, ledger } = record();
    const { bytes } = await drain(
      await relay(
        call("responses", openai, ledger),
        unkind({ ...responsesText, bytes: s }, { chunk: 3 }).response,
      ),
    );
    expect(state.log).toEqual(["settle"]);
    expect(state.settled).toBe(expected("responses", openai, responsesText));
    expect(str(bytes)).toBe(str(s));
  });
});

describe("the refund: what the record is told the call was", () => {
  it("a model response, before the first output reaches the CLI, whatever the CLI does next", async () => {
    const { state, ledger } = record(true);
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind(messagesText, { chunk: 1 }).response,
    );
    const reader = res.body?.getReader();
    if (reader === undefined) throw new Error("no body");
    let got = "";
    // Output reaches the CLI with its first data line.
    const data = 'data: {"type":"content_block_start"';
    while (!got.includes(data)) {
      const n = await reader.read();
      if (n.done) break;
      got += str(n.value);
      if (!got.includes(data)) expect(state.outcomes).toEqual([]);
    }
    expect(state.outcomes).toEqual(["model-response"]);
    // The CLI holds the socket, then hangs up: still a model response.
    await reader.cancel();
    expect(state.outcomes).toEqual(["model-response"]);
  });

  it("a refusal for a stream broken, empty or ended before any output; neither for the job's end", async () => {
    const opening = text(str(messagesText.bytes).split("event: content_block_start")[0] ?? "");
    for (const [bytes, cutWith] of [
      [new Uint8Array(), "end"],
      [opening, "end"],
      [opening, "error"],
    ] as const) {
      const { state, ledger } = record();
      await drain(
        await relay(
          call("messages", anthropic, ledger),
          unkind({ ...messagesText, bytes }, { cutAt: bytes.length, cutWith }).response,
        ),
      );
      expect(state.outcomes).toEqual(["refusal"]);
      const ended = record();
      await drain(
        await relay(
          call(
            "messages",
            anthropic,
            ended.ledger,
            () => {},
            () => true,
          ),
          unkind({ ...messagesText, bytes }, { cutAt: bytes.length, cutWith }).response,
        ),
      );
      expect(ended.state.outcomes).toEqual(["other"]);
    }
  });

  it("an error frame after output changes nothing", async () => {
    const late = text(
      str(messagesText.bytes).replace(
        "event: message_delta",
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\nevent: message_delta',
      ),
    );
    const { state, ledger } = record();
    await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: late }).response,
      ),
    );
    expect(state.outcomes).toEqual(["model-response"]);
  });
});

/** `c` with its one text delta replaced by one per piece of `texts`. */
const deltas = (c: Captured, texts: ReadonlyArray<string>, raw = false): Uint8Array =>
  text(
    str(c.bytes)
      .split("\n\n")
      .flatMap((e) => {
        if (!e.startsWith("event: content_block_delta\n")) return [e];
        const data = JSON.parse(e.split("\ndata: ")[1] ?? "") as { delta: Record<string, string> };
        return texts.map((t) => {
          const line = JSON.stringify({ ...data, delta: { ...data.delta, text: t } });
          // `raw`: the text as given, JSON escapes and all.
          return `event: content_block_delta\ndata: ${raw ? line.replace(JSON.stringify(t), `"${t}"`) : line}`;
        });
      })
      .join("\n\n"),
  );

/** The text the CLI decodes from the text deltas it got. */
const decoded = (bytes: Uint8Array): string =>
  str(bytes)
    .split("\n\n")
    .filter((e) => e.startsWith("event: content_block_delta\n"))
    .map(
      (e) =>
        (JSON.parse(e.split("\ndata: ")[1] ?? "{}") as { delta?: { text?: string } }).delta?.text ??
        "",
    )
    .join("");

describe("a whole secret, wherever the stream puts it (review 2, N3)", () => {
  it("split across two events is stopped before the CLI has it whole", async () => {
    const s = deltas(messagesText, [`see ${KEY.slice(0, 20)}`, `${KEY.slice(20)} now`]);
    const { state, ledger } = record();
    const { bytes, ended } = await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: s }).response,
      ),
    );
    expect(ended).toBe("error");
    expect(decoded(bytes)).not.toContain(KEY);
    expect(state.log).toEqual(["cut"]);
  });

  it("written with JSON escapes, or in upper case, is stopped", async () => {
    const escaped = `see \\u0073${KEY.slice(1)}`;
    for (const t of [
      escaped,
      `see ${KEY.toUpperCase()}`,
      `see ${TOKEN.slice(0, 5)}`,
      `see ${TOKEN.slice(5)}`,
    ]) {
      const s = deltas(
        messagesText,
        t === `see ${TOKEN.slice(0, 5)}` ? [t, TOKEN.slice(5)] : [t],
        true,
      );
      const { bytes, ended } = await drain(
        await relay(
          call("messages", anthropic, record().ledger),
          unkind({ ...messagesText, bytes: s }).response,
        ),
      );
      expect([t, ended]).toEqual([t, t === `see ${TOKEN.slice(5)}` ? "close" : "error"]);
      expect(decoded(bytes).toLowerCase()).not.toContain(KEY.toLowerCase());
    }
  });

  it("in a line that is no JSON (an id, a data line of text) never reaches the CLI", async () => {
    // An id is not written at all; data that is no JSON stops the stream.
    for (const [odd, how] of [
      [`id: ${KEY}`, "close"],
      [`data: plain ${KEY}`, "error"],
    ] as const) {
      const s = text(
        str(messagesText.bytes).replace(
          "event: content_block_stop\n",
          `event: content_block_stop\n${odd}\n`,
        ),
      );
      const { bytes, ended } = await drain(
        await relay(
          call("messages", anthropic, record().ledger),
          unkind({ ...messagesText, bytes: s }).response,
        ),
      );
      expect([odd, ended, str(bytes).includes(KEY)]).toEqual([odd, how, false]);
    }
  });

  it("is scanned with bounded memory: a long clean stream goes through", async () => {
    const s = deltas(
      messagesText,
      Array.from({ length: 300 }, (_, i) => `piece ${i} of a long answer. `),
    );
    const { bytes, ended } = await drain(
      await relay(
        call("messages", anthropic, record().ledger),
        unkind({ ...messagesText, bytes: s }).response,
      ),
    );
    expect([ended, str(bytes)]).toEqual(["close", str(s)]);
  });
});

describe("the refund, each row from both sides (review 2, N4, N5)", () => {
  const head = (c: Captured, name: string) => {
    const s = str(c.bytes);
    return text(s.slice(0, s.indexOf(name) + name.length));
  };

  it("the model ran: written only once output's data is on its way, not on the event's name", async () => {
    // The stream breaks after an output event's name, before its data: no output was sent.
    const cut = head(messagesText, "event: content_block_start\n");
    const { state, ledger } = record();
    const { bytes } = await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes: cut }, { cutAt: cut.length }).response,
      ),
    );
    expect(str(bytes)).not.toContain('data: {"type":"content_block_start"');
    expect(state.outcomes).toEqual(["refusal"]);
    // Its data sent: the model ran, whatever follows.
    const sent = head(messagesText, '"content_block":');
    const after = record();
    await drain(
      await relay(
        call("messages", anthropic, after.ledger),
        unkind(
          { ...messagesText, bytes: text(`${str(sent)}{"type":"text","text":""}}\n\n`) },
          { cutAt: sent.length + 30 },
        ).response,
      ),
    );
    expect(after.state.outcomes).toEqual(["model-response"]);
  });

  it("this proxy's own limits are never a refusal: a first line over MAX_LINE, a secret before output", async () => {
    // A first event too long (a provider echoing a request's tools, say).
    const long = text(
      `event: response.created\ndata: {"type":"response.created","tools":"${"x".repeat(MAX_LINE)}"}\n\n`,
    );
    const a = record();
    await drain(
      await relay(
        call("responses", openai, a.ledger),
        unkind({ ...responsesText, bytes: long }, { chunk: 65536 }).response,
      ),
    );
    expect(a.state.outcomes).toEqual(["other"]);
    // A secret in the first output: stopped before it, and the model did not reach the CLI.
    const s = deltas(messagesText, [`see ${KEY}`]);
    const b = record();
    const firstText = text(str(s).replace('"text":""', `"text":"${KEY}"`));
    const { bytes } = await drain(
      await relay(
        call("messages", anthropic, b.ledger),
        unkind({ ...messagesText, bytes: firstText }).response,
      ),
    );
    expect(str(bytes)).not.toContain(KEY);
    expect(b.state.outcomes).toEqual(["other"]);
  });

  it("a provider failure before output still refunds: no stream, broken, empty", async () => {
    for (const bytes of [
      text('{"not":"a stream"}\n'),
      text(""),
      head(messagesText, "event: message_start\n"),
    ]) {
      const { state, ledger } = record();
      await drain(
        await relay(
          call("messages", anthropic, ledger),
          unkind({ ...messagesText, bytes }, { cutAt: bytes.length }).response,
        ),
      );
      expect(state.outcomes).toEqual(["refusal"]);
    }
  });
});

/** The model text a CLI decodes from `bytes`: each event's data lines joined, every text field, and its tool input parsed. */
const cliText = (bytes: Uint8Array): string => {
  const out: Array<string> = [];
  let partial = "";
  for (const block of str(bytes).split("\n\n")) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "") continue;
    let v: unknown;
    try {
      v = JSON.parse(data);
    } catch {
      out.push(data);
      continue;
    }
    const walk = (x: unknown, k = ""): void => {
      if (typeof x === "string") {
        if (k === "partial_json") partial += x;
        else out.push(x);
      } else if (Array.isArray(x)) for (const y of x) walk(y);
      else if (x !== null && typeof x === "object")
        for (const [kk, y] of Object.entries(x)) walk(y, kk);
    };
    walk(v);
  }
  let parsed = "";
  try {
    parsed = JSON.stringify(JSON.parse(partial));
    parsed =
      JSON.parse(partial) && Object.values(JSON.parse(partial) as Record<string, string>).join("");
  } catch {
    parsed = partial;
  }
  return out.join("") + parsed;
};

/** A Messages stream whose deltas are `blocks`, each an event's raw data line(s). */
const stream = (blocks: ReadonlyArray<string>): Uint8Array => {
  const s = str(messagesText.bytes);
  const at = s.indexOf("event: content_block_delta\n");
  const end = s.indexOf("\n\n", at) + 2;
  return text(s.slice(0, at) + blocks.map((b) => `${b}\n\n`).join("") + s.slice(end));
};
/** A Messages stream whose one block, start to stop, is replaced by `events`. */
const whole = (events: ReadonlyArray<string>): Uint8Array => {
  const s = str(messagesText.bytes);
  const at = s.indexOf("event: content_block_start\n");
  const end = s.indexOf("\n\n", s.indexOf("event: content_block_stop\n")) + 2;
  return text(s.slice(0, at) + events.map((e) => `${e}\n\n`).join("") + s.slice(end));
};
const delta = (key: string, piece: string) =>
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: key === "partial_json" ? "input_json_delta" : key === "thinking" ? "thinking_delta" : "text_delta", [key]: piece } })}`;

describe("the secret scan, built once (review 3, R1)", () => {
  const stopped = async (bytes: Uint8Array) => {
    const { state, ledger } = record();
    const { bytes: got, ended } = await drain(
      await relay(
        call("messages", anthropic, ledger),
        unkind({ ...messagesText, bytes }, { chunk: 7 }).response,
      ),
    );
    return { ended, whole: cliText(got).includes(KEY), log: state.log };
  };

  it("catches the reviewer's four: multi-line data, past many fields, across two fields, inside an escape", async () => {
    const half = 20;
    const start = (i: number, block: Record<string, unknown>) =>
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: i, content_block: block })}`;
    const end = (i: number) =>
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: i })}`;
    const TEXT = { type: "text", text: "" };
    const at = (i: number, d: string) => d.replace('"index":0', `"index":${i}`);
    // Each case's blocks, whole, with `k` in them: the key, or a near one for the control.
    const cases = [
      // An event's data over two lines, the key's first letter escaped.
      (k: string) => [
        start(0, TEXT),
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,\ndata: "delta":{"type":"text_delta","text":"see \\u0073${k.slice(1)}"}}`,
        end(0),
      ],
      // Past sixty-four other fields in between: a citation's, in the same block.
      (k: string) => [
        start(0, TEXT),
        delta("text", k.slice(0, half)),
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "citations_delta", citation: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}`, 1])) } })}`,
        delta("text", k.slice(half)),
        end(0),
      ],
      // Its halves in two fields, each in a block of its own.
      (k: string) => [
        start(0, { type: "thinking", thinking: "", signature: "" }),
        delta("thinking", k.slice(0, half)),
        end(0),
        start(1, TEXT),
        at(1, delta("text", k.slice(half))),
        end(1),
      ],
      // Split inside an escape, in a tool's partial input.
      (k: string) => [
        start(0, { type: "tool_use", id: "toolu_1", name: "Bash", input: {} }),
        delta("partial_json", '{"k":"\\u00'),
        delta("partial_json", `73${k.slice(1)}"}`),
        end(0),
      ],
    ];
    const near = `${KEY.slice(0, -1)}${KEY.endsWith("q") ? "z" : "q"}`;
    for (const c of cases) {
      const label = (c(KEY)[1] as string).slice(0, 60);
      const r = await stopped(whole(c(KEY)));
      expect([label, r.ended, r.whole]).toEqual([label, "error", false]);
      // The same blocks with no secret in them are relayed: only the key stops them.
      expect([label, (await stopped(whole(c(near)))).ended]).toEqual([label, "close"]);
    }
  });

  it("never lets a secret reach the CLI whole, however it is split across events, fields and escapes", async () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      // The high bits: the low bits of this generator repeat with a short period.
      return Math.floor(seed / 2 ** 16) % n;
    };
    const escaped = (s: string, style: number) =>
      style === 0
        ? s
        : [...s]
            .map((c) =>
              random(3) === 0 ? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}` : c,
            )
            .join("");
    for (let cut = 1; cut < KEY.length; cut++) {
      const pieces = [KEY.slice(0, cut), KEY.slice(cut)];
      if (random(2) === 0 && cut > 2)
        pieces.splice(0, 1, KEY.slice(0, cut - 1), KEY.slice(cut - 1, cut));
      const field = ["text", "thinking"][random(2)] as string;
      const blocks = pieces.map((p, i) => {
        const style = random(2);
        const data = JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", [i % 2 === 0 ? field : "text"]: "§" },
        });
        const line = `event: content_block_delta\ndata: ${data.replace('"§"', `"${escaped(p, style)}"`)}`;
        // Sometimes the data over two lines.
        return random(3) === 0 ? line.replace(',"delta":', ',\ndata: "delta":') : line;
      });
      const r = await stopped(stream(blocks));
      expect([cut, r.whole]).toEqual([cut, false]);
      expect([cut, r.ended]).toEqual([cut, "error"]);
    }
  });

  it("states its limit: a secret interleaved with other text is not one it can see", async () => {
    const interleaved = [...KEY].join(" ");
    const r = await stopped(stream([delta("text", interleaved)]));
    expect(r.ended).toBe("close");
  });
});

describe("one bounded event (review 3, R3)", () => {
  it("lines before an event's name count toward its bound: comments past MAX_LINE stop the stream", async () => {
    const comments = Array.from({ length: 40 }, () => `: ${"x".repeat(100_000)}`).join("\n");
    const s = text(`${comments}\nevent: ping\ndata: {"type":"ping"}\n\n`);
    const { state, ledger } = record();
    const up = unkind({ ...messagesText, bytes: s }, { chunk: 65_536 });
    const { ended } = await drain(await relay(call("messages", anthropic, ledger), up.response));
    expect(ended).toBe("error");
    expect(up.seen.pulled).toBeLessThan(MAX_LINE + 2 * 65_536);
    expect(state.outcomes).toEqual(["other"]);
  });
});

describe("the model ran only once output is sent (review 3, R4)", () => {
  // A stream whose first event past the opening is the usage, which is held.
  const usageFirst = (c: Captured, from: string) => {
    const s = str(c.bytes);
    const open = s.slice(0, s.indexOf("\n\n") + 2);
    return text(open + s.slice(s.indexOf(from)));
  };

  it("a held usage event is not output: a settle that fails after it is neither", async () => {
    for (const [api, grant, c, from] of [
      ["messages", anthropic, messagesText, "event: message_delta"],
      ["responses", openai, responsesText, "event: response.completed"],
    ] as const) {
      const outcomes: Array<Outcome> = [];
      const ledger: Ledger = {
        settle: () => Promise.reject(new Error("record unavailable")),
        cut: async () => {},
        answered: async (o) => {
          outcomes.push(o);
        },
      };
      const { bytes } = await drain(
        await relay(
          call(api, grant, ledger),
          unkind({ ...c, bytes: usageFirst(c, from) }).response,
        ),
      );
      expect([api, str(bytes).includes(from)]).toEqual([api, false]);
      expect([api, outcomes]).toEqual([api, ["other"]]);
    }
  });

  it("a stream that drops while its usage is held is the provider's failure; released, the model ran", async () => {
    const held = usageFirst(messagesText, "event: message_delta");
    const dropped = text(str(held).slice(0, str(held).indexOf("event: message_stop")));
    const a = record();
    await drain(
      await relay(
        call("messages", anthropic, a.ledger),
        unkind({ ...messagesText, bytes: dropped }).response,
      ),
    );
    expect(a.state.outcomes).toEqual(["refusal"]);
    const b = record();
    await drain(
      await relay(
        call("messages", anthropic, b.ledger),
        unkind({ ...messagesText, bytes: held }).response,
      ),
    );
    expect(b.state.outcomes).toEqual(["model-response"]);
  });
});

describe("the model ran only once the CLI has its output (review 4, F4)", () => {
  const start =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
  // A text block opened, then its text: the output.
  const hello =
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}\n\n';
  // Whatever stops the stream right after the output, in the same chunk: a line of no stream, an
  // event about money the strict reader refuses, an event past its bound, a credential.
  const stops = [
    "GARBAGE_NOT_SSE_LINE\n",
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5},"_":0,"_":1}\n\n',
    `: ${"x".repeat(MAX_LINE)}\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY}"}}\n\n`,
  ];

  it("says model-response exactly when the CLI got output, a stop in the same chunk or not", async () => {
    for (const [i, stop] of stops.entries())
      for (const chunk of [1 << 30, 7]) {
        const { state, ledger } = record();
        const bytes = text(start + hello + stop);
        const res = await relay(
          call("messages", anthropic, ledger),
          unkind({ status: 200, headers: {}, bytes }, { chunk }).response,
        );
        const got = await drain(res);
        const saw = str(got.bytes).includes('"text":"hello"');
        expect([i, chunk, got.ended, saw, state.outcomes]).toEqual([
          i,
          chunk,
          "error",
          saw,
          [saw ? "model-response" : "other"],
        ]);
        // Whole events read before the stop are each checked, and go first.
        expect([i, chunk, saw]).toEqual([i, chunk, true]);
      }
  });
});

describe("what is scanned, and what is not sent (review 4, F1)", () => {
  it("reads a tool call whose input names ten thousand properties: no count of names cuts it (review 7, I6)", async () => {
    // In a tool's input, where any names may stand (`content_block.input.**`).
    const start = (n: number) =>
      text(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_1",
            name: "Bash",
            input: Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}`, "v"])),
          },
        })}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
      );
    const ended = async (bytes: Uint8Array) =>
      (
        await drain(
          await relay(
            call("messages", anthropic, record().ledger),
            unkind({ status: 200, headers: {}, bytes }).response,
          ),
        )
      ).ended;
    // No count of names cuts an honest event: what bounds one is its bytes (`MAX_LINE`).
    expect(await ended(start(10_000))).toBe("close");
  });

  it("gives a refused credential's answer no time to wait", async () => {
    for (const status of [401, 403, 429]) {
      const upstream = new Response("{}", {
        status,
        headers: { "retry-after": "30", "retry-after-ms": "30000" },
      });
      const res = await relay(call("messages", anthropic, record().ledger), upstream);
      await drain(res);
      expect([status, res.headers.get("retry-after"), res.headers.get("retry-after-ms")]).toEqual(
        status === 429 ? [status, "30", "30000"] : [status, null, null],
      );
    }
  });
});

describe("a stop after only the opening, in the same chunk (review 5, M20)", () => {
  it("is the provider's when it was no stream, and this proxy's when it was its own limit", async () => {
    const start =
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
    for (const [stop, outcome] of [
      ["GARBAGE_NOT_SSE_LINE\n", "refusal"],
      [
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5},"_":0,"_":1}\n\n',
        "other",
      ],
    ] as const) {
      const { state, ledger } = record();
      const bytes = text(start + stop);
      const res = await relay(
        call("messages", anthropic, ledger),
        unkind({ status: 200, headers: {}, bytes }, { chunk: 1 << 30 }).response,
      );
      await drain(res);
      expect([stop.slice(0, 8), state.outcomes]).toEqual([stop.slice(0, 8), [outcome]]);
    }
  });
});

describe("an event naming two kinds, one of them an error, is cut (review 5, G8; review 11, f2)", () => {
  it("whether its name or its data's type is the error, the provider's words never reach the CLI", async () => {
    const RAW = "PLANTED0provider0words";
    const cases: ReadonlyArray<readonly [Api, string, string]> = [
      [
        "responses",
        "response.in_progress",
        `{"type":"response.failed","response":{"status":"failed","error":{"code":"server_error","message":"${RAW}"}}}`,
      ],
      [
        "responses",
        "response.failed",
        `{"type":"response.in_progress","response":{"status":"failed","error":{"code":"server_error","message":"${RAW}"}}}`,
      ],
      ["messages", "ping", `{"type":"error","error":{"type":"api_error","message":"${RAW}"}}`],
      ["messages", "error", `{"type":"ping","error":{"type":"api_error","message":"${RAW}"}}`],
    ];
    for (const [api, name, data] of cases) {
      const bytes = text(`event: ${name}\ndata: ${data}\n\n`);
      const res = await relay(
        call(api, api === "messages" ? anthropic : openai, record().ledger),
        unkind({ status: 200, headers: {}, bytes }).response,
      );
      const got = await drain(res);
      // Its names disagree, one of them about money: it is no one kind, and the call is cut.
      expect([name, got.ended, str(got.bytes).includes(RAW)]).toEqual([name, "error", false]);
    }
  });
});

describe("a tool's input is read as its CLI joins it: per block (review 5, G2)", () => {
  const ended = async (api: Api, events: ReadonlyArray<string>) => {
    const bytes = text(`${events.map((e) => `data: ${e}`).join("\n\n")}\n\n`);
    const res = await relay(
      call(api, api === "messages" ? anthropic : openai, record().ledger),
      unkind({ status: 200, headers: {}, bytes }).response,
    );
    return (await drain(res)).ended;
  };
  const half = 20;

  it("two Responses items' arguments, one after the other: a secret split across them is whole", async () => {
    const item = (i: number, does: "added" | "done") =>
      JSON.stringify({
        type: `response.output_item.${does}`,
        output_index: i,
        item: { id: `fc_${i}`, type: "function_call", arguments: "" },
      });
    const args = (i: number, delta: string) =>
      JSON.stringify({
        type: "response.function_call_arguments.delta",
        item_id: `fc_${i}`,
        output_index: i,
        delta,
      });
    // One item at a time: what was interleaved comes as two whole items, the secret across them.
    const items = (a: string, b: string) => [
      item(0, "added"),
      args(0, `{"x":"${a}`),
      item(0, "done"),
      item(1, "added"),
      args(1, `${b}"}`),
      item(1, "done"),
    ];
    expect(await ended("responses", items(KEY.slice(0, half), KEY.slice(half)))).toBe("error");
    expect(await ended("responses", items("sk-ant-api03", "-not-the-key"))).toBe("close");
  });

  it("a Messages block's input with a ping between its pieces: a secret in it is whole", async () => {
    const input = (p: string) =>
      JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: p },
      });
    const block = (a: string, b: string) => [
      JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
      }),
      input(`{"x":"${a}`),
      JSON.stringify({ type: "ping" }),
      input(`${b}"}`),
    ];
    expect(await ended("messages", block(KEY.slice(0, half), KEY.slice(half)))).toBe("error");
    expect(await ended("messages", block("sk-ant-api03", "-not-the-key"))).toBe("close");
    // A ping that carries a block's fields is relayed like any event: nothing is cut for its shape.
    expect(
      await ended("messages", [
        ...block("a", "b").slice(0, 2),
        JSON.stringify({ type: "ping", index: 0, delta: { partial_json: "~" } }),
      ]),
    ).toBe("close");
  });
});

describe("a cache write named by no TTL is priced as the call's own reservation read it", () => {
  it("a short-TTL request whose stream names no TTL settles within its reservation", async () => {
    const body = {
      model: anthropic.model,
      max_tokens: 1,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "x".repeat(10_000), cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    };
    const reservation = reserve(
      "messages",
      anthropic,
      body as Json,
      text(JSON.stringify(body)).length,
    );
    expect(reservation.writes).toBe("short");
    // Every input token a cache write, its TTL named nowhere.
    const start = {
      input_tokens: 0,
      cache_creation_input_tokens: reservation.inputTokens,
      output_tokens: 0,
    };
    const stream = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: start } })}`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: reservation.outputTokens } })}`,
      'event: message_stop\ndata: {"type":"message_stop"}',
    ].join("\n\n");
    const { state, ledger } = record(false, reservation.amount);
    const res = await relay(
      call(
        "messages",
        anthropic,
        ledger,
        () => {},
        () => false,
        reservation.writes,
      ),
      unkind({ status: 200, headers: {}, bytes: text(`${stream}\n\n`) }).response,
    );
    await drain(res);
    expect(state.settled).toBeLessThanOrEqual(reservation.amount + 1e-12);
    // At the long TTL's price it would not fit: which TTL is read is what this test shows.
    const long = settle(
      anthropic,
      messagesUsage("long", start, [{ output_tokens: reservation.outputTokens }]),
    );
    expect(long).toBeGreaterThan(reservation.amount);
  });
});

describe("a long honest turn is read to its end (review 5)", () => {
  it("a hundred tool calls, each started, its input streamed in pieces, and stopped", async () => {
    const events = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}',
    ];
    for (let i = 0; i < 100; i++) {
      const input = JSON.stringify({
        command: `echo "step ${i}"\nls -la`,
        description: `step ${i}`,
      });
      events.push(
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: i, content_block: { type: "tool_use", id: `toolu_${i}`, name: "Bash", input: {} } })}`,
        ...[input.slice(0, 7), input.slice(7, 20), input.slice(20)].map(
          (p) =>
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: p } })}`,
        ),
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: i })}`,
      );
    }
    events.push(
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    );
    const bytes = text(`${events.join("\n\n")}\n\n`);
    const res = await relay(
      call("messages", anthropic, record().ledger),
      unkind({ status: 200, headers: {}, bytes }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });
});

describe("named mutants of review 6 (R5, R6, R9, M3, U1, U2, U3)", () => {
  const ended = async (events: ReadonlyArray<string>) =>
    (
      await drain(
        await relay(
          call("messages", anthropic, record().ledger),
          unkind({ status: 200, headers: {}, bytes: text(`${events.join("\n\n")}\n\n`) }).response,
        ),
      )
    ).ended;
  const start =
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}';
  const input = (i: number, p: string) =>
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: p } })}`;
  /** Block `i` opened, of `type`, and ended. */
  const open = (i: number, type: "text" | "tool_use") =>
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: i, content_block: type === "text" ? { type, text: "" } : { type, id: `toolu_${i}`, name: "Bash", input: {} } })}`;
  const close = (i: number) =>
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: i })}`;

  it("one space after a field's colon is the format's; two make another name, relayed as it is (R5)", async () => {
    const written = async (e: string) =>
      str(
        (
          await drain(
            await relay(
              call("messages", anthropic, record().ledger),
              unkind({ status: 200, headers: {}, bytes: text(`${start}\n\n${e}\n\n`) }).response,
            ),
          )
        ).bytes,
      );
    expect(await written('event:  ping\ndata: {"type":"ping"}')).toContain("event:  ping\n");
    expect(await written('event: ping\ndata: {"type":"ping"}')).toContain("event: ping\n");
    expect(await ended([start, 'event:  ping\ndata: {"type":"ping"}'])).toBe("close");
  });

  it("a line separator inside a string is a character of the line, not its end (R6)", async () => {
    const text_ = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a b c"}}`;
    expect(await ended([start, open(0, "text"), text_])).toBe("close");
  });

  it("a byte-order mark is a character, so a stream that begins with one is cut (M3)", async () => {
    expect(await ended([`\uFEFF${start}`])).toBe("error");
    expect(await ended([start])).toBe("close");
  });

  it("a stream that ends inside a character is cut (U1)", async () => {
    const bytes = text(`${start}\n\n`);
    const res = await relay(
      call("messages", anthropic, record().ledger),
      unkind({ status: 200, headers: {}, bytes: new Uint8Array([...bytes, 0xe2, 0x82]) }).response,
    );
    expect((await drain(res)).ended).toBe("error");
  });

  it("a character split across chunks is one character (U2)", async () => {
    const said = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "é € 𝄞" } })}`;
    const bytes = text(`${[start, open(0, "text"), said].join("\n\n")}\n\n`);
    const res = await relay(
      call("messages", anthropic, record().ledger),
      unkind({ status: 200, headers: {}, bytes }, { chunk: 1 }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });

  it("a stop behind whole events cuts the reservation before the CLI reads on (U3)", async () => {
    const { state, ledger } = record();
    const bytes = text(`${start}\n\nnot a field\n\n`);
    const res = await relay(
      call("messages", anthropic, ledger),
      unkind({ status: 200, headers: {}, bytes }, { chunk: bytes.length }).response,
    );
    const reader = res.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    expect(state.cuts).toBe(1);
    await reader?.cancel();
  });

  it("two tool blocks one after the other: a secret split across them is joined by its channel (R9)", async () => {
    const half = 20;
    // One block at a time: what was interleaved comes as two whole blocks, the secret across them.
    const blocks = (a: string, b: string) => [
      start,
      open(0, "tool_use"),
      input(0, `{"x":"${a}`),
      close(0),
      open(1, "tool_use"),
      input(1, `${b}"}`),
      close(1),
    ];
    expect(await ended(blocks(KEY.slice(0, half), KEY.slice(half)))).toBe("error");
    expect(await ended(blocks("sk-ant-api03", "-not-the-key"))).toBe("close");
  });
});

describe("the answer's end is settled once, and nothing after it is held or kept (review 9, K4, R9-RE5)", () => {
  const ev = (o: Record<string, unknown>) =>
    `event: ${o.type as string}\ndata: ${JSON.stringify(o)}\n\n`;
  const START = ev({
    type: "message_start",
    message: { id: "msg_1", usage: { input_tokens: 10, output_tokens: 1 } },
  });
  const DELTA = (n: number) =>
    ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: n } });
  const STOP = ev({ type: "message_stop" });
  const CREATED = ev({ type: "response.created", response: { id: "resp_1" } });
  const COMPLETED = (n: number) =>
    ev({
      type: "response.completed",
      response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: n } },
    });
  const relayed = async (api: Api, body: string) => {
    const { state, ledger } = record();
    const res = await relay(
      call(api, api === "messages" ? anthropic : openai, ledger),
      new Response(text(body), { status: 200 }),
    );
    const { bytes, ended } = await drain(res);
    return { got: str(bytes), ended, state };
  };

  it("a usage after the end streams at once, never held: the CLI gets it with no end after it (K4)", async () => {
    const after = DELTA(7);
    const r = await relayed("messages", START + DELTA(5) + STOP + after);
    expect([r.ended, r.got.endsWith(after), r.state.log]).toEqual(["close", true, ["settle"]]);
  });

  it("a stream that keeps sending its end is settled once, at its first end's usage, every event relayed (K4)", async () => {
    for (const api of ["messages", "responses"] as const) {
      const first = api === "messages" ? START + DELTA(5) + STOP : CREATED + COMPLETED(5);
      const once = await relayed(api, first);
      const ends = Array.from({ length: 50 }, (_, i) =>
        api === "messages" ? DELTA(1_000 + i) + STOP : COMPLETED(1_000 + i),
      );
      const r = await relayed(api, first + ends.join(""));
      expect([api, r.ended, r.state.log, r.state.settled]).toEqual([
        api,
        "close",
        ["settle"],
        once.state.settled,
      ]);
      expect([api, r.got]).toEqual([api, once.got + ends.join("")]);
    }
  });

  it("a 2xx with no body, its cut never taken: a refusal, answered 502 (R9-RE5)", async () => {
    const told: Array<Outcome> = [];
    let cuts = 0;
    const ledger: Ledger = {
      settle: async () => {},
      cut: async () => {
        cuts++;
        throw new Error("the record is down");
      },
      answered: async (o) => {
        told.push(o);
      },
    };
    const res = await relay(
      call("messages", anthropic, ledger),
      new Response(null, { status: 200 }),
    );
    expect([res.status, told, cuts]).toEqual([502, ["refusal"], 2]);
  });
});

describe("data that is no JSON is relayed as the text it is, its own lines", () => {
  it("a trailing [DONE] after the end, and text over two lines, each line a `data:` line", async () => {
    const { state, ledger } = record();
    const body =
      'event: response.created\ndata: {"type":"response.created"}\n\n' +
      'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n' +
      "data: not json\ndata: event: injected\n\n" +
      "data: [DONE]\n\n";
    const res = await relay(
      call("responses", openai, ledger),
      new Response(text(body), { status: 200 }),
    );
    const { bytes, ended } = await drain(res);
    expect([ended, state.log]).toEqual(["close", ["settle"]]);
    // A line of the text is never a field of its own: each is written as data.
    expect(str(bytes).endsWith("data: not json\ndata: event: injected\n\ndata: [DONE]\n\n")).toBe(
      true,
    );
  });

  it("JSON the strict reader refuses is relayed as it came, unless it is about money (review 10, L1)", async () => {
    // Any other event: relayed byte for byte as received, as `JSON.parse` and the CLIs read it.
    for (const data of [
      '{"type":"ping","a":1,"a":2}',
      '{"type":"ping","n":12345678901234567890}',
      '{"type":"ping","s":"\\ud83d"}',
    ]) {
      const { state, ledger } = record();
      const res = await relay(
        call("messages", anthropic, ledger),
        new Response(text(`event: ping\ndata: ${data}\n\n`), { status: 200 }),
      );
      const { bytes, ended } = await drain(res);
      expect([data, ended, str(bytes), state.log]).toEqual([
        data,
        "close",
        `event: ping\ndata: ${data}\n\n`,
        ["cut"],
      ]);
    }
    // The usage, the answer's end, an error frame: read one way only, or the call is cut, its
    // reservation spent, never less than what any reading of the usage would charge.
    for (const data of [
      '{"type":"message_delta","usage":{"output_tokens":5,"output_tokens":6}}',
      '{"type":"message_stop","n":1e400}',
      '{"type":"error","error":{"type":"overloaded_error","type":"x"}}',
    ]) {
      const { state, ledger } = record();
      const res = await relay(
        call("messages", anthropic, ledger),
        new Response(text(`event: x\ndata: ${data}\n\n`), { status: 200 }),
      );
      expect([data, (await drain(res)).ended, state.log.includes("settle")]).toEqual([
        data,
        "error",
        false,
      ]);
    }
  });

  it("an error frame named by its data's type alone is built here, the text never copied", async () => {
    const { ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      new Response(
        text('data: {"type":"error","error":{"type":"x","message":"PLANTED0words"}}\n\n'),
        {
          status: 200,
        },
      ),
    );
    const { bytes, ended } = await drain(res);
    expect([
      ended,
      str(bytes).startsWith("event: error\n"),
      str(bytes).includes("PLANTED0"),
    ]).toEqual(["close", true, false]);
  });
});

describe("an event is about money when its name or its data's type says so: the CLIs read the one or the other, so the two must agree (review 11, f2)", () => {
  const START =
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
  const USAGE =
    '{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}';
  const relayed = async (body: string) => {
    const { state, ledger } = record();
    const res = await relay(
      call("messages", anthropic, ledger),
      new Response(text(body), { status: 200 }),
    );
    const { bytes, ended } = await drain(res);
    return { ended, log: state.log, outcomes: state.outcomes, got: str(bytes) };
  };

  it("a usage named so by its data alone, or by its name alone, is cut", async () => {
    for (const usage of [
      `event: ping\ndata: ${USAGE}\n\n`,
      `event: message_delta\ndata: ${USAGE.replace('"message_delta"', '"ping"')}\n\n`,
    ]) {
      const r = await relayed(
        `${START}${usage}event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      );
      expect([usage, r.ended, r.log, r.got.includes('"output_tokens":5')]).toEqual([
        usage,
        "error",
        ["cut"],
        false,
      ]);
    }
  });

  it("an end named so by its data alone, or by its name alone, is cut, the usage held never sent", async () => {
    for (const stop of [
      'event: ping\ndata: {"type":"message_stop"}\n\n',
      'event: message_stop\ndata: {"type":"ping"}\n\n',
    ]) {
      const r = await relayed(`${START}event: message_delta\ndata: ${USAGE}\n\n${stop}`);
      expect([stop, r.ended, r.log, r.got.includes('"output_tokens":5')]).toEqual([
        stop,
        "error",
        ["cut"],
        false,
      ]);
    }
  });

  it("an event is the opening only when every name it has is: else it is the model's output", async () => {
    const r = await relayed(
      `${START}event: ping\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n`,
    );
    expect([r.ended, r.outcomes]).toEqual(["close", ["model-response"]]);
  });
});

describe("named mutants of review 10 (R2a, R2b, R10, R11b, R12, R16, R18, R20, R24a)", () => {
  const ev = (o: Record<string, unknown>, name: string | undefined = o.type as string) =>
    `${name === undefined ? "" : `event: ${name}\n`}data: ${JSON.stringify(o)}\n\n`;
  const run = async (api: Api, body: string, ledger = record()) => {
    const res = await relay(
      call(api, api === "messages" ? anthropic : openai, ledger.ledger),
      new Response(text(body), { status: 200 }),
    );
    return { ...(await drain(res)), state: ledger.state };
  };

  for (const opening of ["response.in_progress", "response.queued"])
    it(`a stream that ends after \`${opening}\`, its opening, gave no output: a refusal (R2a, R2b)`, async () => {
      const body =
        ev({ type: "response.created", response: { id: "r" } }) +
        ev({ type: opening, response: { id: "r" } });
      expect((await run("responses", body)).state.outcomes).toEqual(["refusal"]);
    });

  it("an event named only by its data's type is written with that name (R16)", async () => {
    // No `event:` line at all: the data's `type` is its only name.
    const body = `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`;
    expect(str((await run("messages", body)).bytes)).toMatch(/^event: message_start\ndata: /);
  });

  it("data with no kind at all is output: the model's answer (R24a)", async () => {
    expect((await run("messages", "data: hello\n\n")).state.outcomes).toEqual(["model-response"]);
  });

  it("comments and blank lines between events write nothing of their own (R12)", async () => {
    const body = `: keep-alive\n\n\n${ev({ type: "ping" })}: again\n\n`;
    expect(str((await run("messages", body)).bytes)).toBe('event: ping\ndata: {"type":"ping"}\n\n');
  });

  it("each kind of event is its own channel: one kind's text between another's halves hides nothing (R18)", async () => {
    const delta = (type: string, d: string) => ev({ type, item_id: "i", delta: d });
    const body =
      delta("response.output_text.delta", KEY.slice(0, 20)) +
      delta("response.reasoning_text.delta", "Z") +
      delta("response.output_text.delta", KEY.slice(20));
    expect((await run("responses", body)).ended).toBe("error");
  });

  it("the output before the usage is told the record before the settle is asked (R20)", async () => {
    const order: Array<string> = [];
    const ledger: Ledger = {
      settle: async () => {
        order.push("settle");
      },
      cut: async () => {
        order.push("cut");
      },
      answered: async (o) => {
        order.push(o);
      },
    };
    const body =
      ev({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }) +
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }) +
      ev({ type: "message_delta", delta: {}, usage: { output_tokens: 5 } }) +
      ev({ type: "message_stop" });
    await drain(
      await relay(call("messages", anthropic, ledger), new Response(text(body), { status: 200 })),
    );
    expect(order).toEqual(["model-response", "settle"]);
  });

  it("a record that fails to take what the call was never turns the provider's answer into an error (R10, R11b)", async () => {
    for (const [status, body, shown] of [
      [500, '{"type":"error"}', 500],
      [204, null, 502],
    ] as const) {
      const r = record();
      const failing: Ledger = {
        ...r.ledger,
        answered: async () => {
          throw new Error("the record did not answer");
        },
      };
      const res = await relay(call("messages", anthropic, failing), new Response(body, { status }));
      expect([status, res.status]).toEqual([status, shown]);
    }
  });
});

describe("a stream's start is read once (review 11)", () => {
  it("a second message_start, naming less input, is cut: the first's input is never lowered", async () => {
    const { state, ledger } = record();
    const start = (input: number) =>
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: input, output_tokens: 1 } } })}\n\n`;
    const res = await relay(
      call("messages", anthropic, ledger),
      new Response(
        text(
          `${start(100_000)}${start(1)}event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
        ),
        { status: 200 },
      ),
    );
    const { ended } = await drain(res);
    expect([ended, state.log]).toEqual(["error", ["cut"]]);
  });
});
