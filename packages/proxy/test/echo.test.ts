// No request this proxy forwards can, by its own shape, make an honest answer to it be cut. For
// each API, a request at each limit the request check accepts (its depth, the largest integer, the
// longest number, a character outside the BMP, the size of what the answer echoes) is accepted, and
// the provider's answer echoing every part of it the answer echoes, at each event about money and
// in each encoding a provider may write, is read, relayed and settled once at its cost. One past
// each limit is refused before anything is reserved. The shape of each request is derived from it
// (`derive`), so each limit is the strict reader's and the proxy's own, never a recording's.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { withoutOfferedSearch } from "../src/deny.ts";
import { type Grant, type Provider, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { memoryRecord } from "../src/job.ts";
import { ANSWER_DEPTH, type Json, MAX_DEPTH } from "../src/json.ts";
import { messagesUsage, responsesUsage, settle } from "../src/meter.ts";
import { type Call, relay } from "../src/relay.ts";
import { decide, ECHO_MAX, type Incoming, worstEncoded } from "../src/request.ts";
import { derive, type Recorded } from "../src/shape.ts";
import { CLASSES, ENCODERS } from "./encoders.ts";
import { drain, str, text } from "./upstream.ts";

const dir = join(new URL(".", import.meta.url).pathname, "..", "recordings");
const lastPost = (run: string) => {
  const r = JSON.parse(readFileSync(join(dir, `${run}.json`), "utf8")) as {
    mode: Provider;
    requests: Array<Recorded>;
  };
  return {
    provider: r.mode,
    request: r.requests.findLast((q) => q.method === "POST") as Recorded,
  };
};

type Api = "messages" | "responses";
const RUNS: Record<Api, string> = {
  messages: "claude-anthropic-edit-signed",
  responses: "codex-openrouter-other-shell",
};
const KEY = "sk-ant-api03-PLANTED0echo0Q7vX2mN9pL4kR8tY6wE1zA5";
const TOKEN = "job_ZWNoby10b2tlbi1mb3ItdGhlLXRlc3RzLTAwMDAwMDAw";

/** The depth of `v` as the strict reader counts it (`json.ts`): each value one level, inside its container. */
const depthOf = (v: Json): number =>
  v !== null && typeof v === "object"
    ? 1 + Math.max(0, ...(Array.isArray(v) ? v : Object.values(v)).map((x) => depthOf(x as Json)))
    : 1;
const nested = (levels: number): Json => {
  let v: Json = "bottom";
  for (let i = 0; i < levels; i++) v = [v];
  return v;
};

/** Where each API's request holds a value of the test's own: a tool's schema, or a tool call's input. */
const place = (api: Api, body: Record<string, Json>, value: Json): Record<string, Json> => {
  const b = structuredClone(body) as Record<string, Json> & {
    tools?: Array<{ type?: string; parameters?: { properties: Record<string, Json> } }>;
    messages?: Array<{ content: Array<{ type?: string; input?: Record<string, Json> }> | string }>;
  };
  if (api === "responses") {
    const tool = b.tools?.find((t) => t.type === "function" && t.parameters !== undefined);
    if (tool?.parameters === undefined) throw new Error("no function tool");
    tool.parameters.properties.limit = { type: "string", default: value };
  } else {
    const use = b.messages
      ?.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find((c) => c.type === "tool_use");
    if (use?.input === undefined) throw new Error("no tool_use");
    use.input.limit = value;
  }
  return b;
};

/** A request at a limit, by name: its body as text (a number may need its own spelling). */
interface Limit {
  readonly name: string;
  readonly apis: ReadonlyArray<Api>;
  /** The body at the limit, and one past it. */
  readonly at: (api: Api, body: Record<string, Json>) => string;
  readonly past: (api: Api, body: Record<string, Json>) => string;
}

/** `value` placed, then the placeholder `"@@"` swapped for `raw` text. */
const spelled = (api: Api, body: Record<string, Json>, raw: string) =>
  JSON.stringify(place(api, body, "@@")).replace('"@@"', raw);

/** A body whose depth is exactly `d`, by the depth of what it holds at its place. */
const atDepth = (api: Api, body: Record<string, Json>, d: number) => {
  for (let levels = 0; levels <= d; levels++) {
    const b = place(api, body, nested(levels));
    if (depthOf(b) === d) return JSON.stringify(b);
  }
  throw new Error(`no body of depth ${d}`);
};

const LIMITS: ReadonlyArray<Limit> = [
  {
    name: `nesting ${MAX_DEPTH} deep`,
    apis: ["messages", "responses"],
    at: (api, b) => atDepth(api, b, MAX_DEPTH),
    past: (api, b) => atDepth(api, b, MAX_DEPTH + 1),
  },
  {
    name: "the largest whole number, 2^53 - 1",
    apis: ["messages", "responses"],
    at: (api, b) => spelled(api, b, "9007199254740991"),
    past: (api, b) => spelled(api, b, "9007199254740992"),
  },
  {
    name: "the longest number, 400 characters",
    apis: ["messages", "responses"],
    at: (api, b) => spelled(api, b, `1.${"3".repeat(398)}`),
    past: (api, b) => spelled(api, b, `1.${"3".repeat(399)}`),
  },
  {
    name: "a character outside the BMP, escaped as a pair",
    apis: ["messages", "responses"],
    at: (api, b) => spelled(api, b, '"\\ud83d\\ude80"'),
    past: (api, b) => spelled(api, b, '"\\ud83d"'),
  },
  {
    name: `what the answer echoes, at worst ${ECHO_MAX} bytes`,
    apis: ["responses"],
    at: (api, b) => echoing(api, b, 0),
    past: (api, b) => echoing(api, b, 1),
  },
];

/** The Responses fields its answer echoes: every one but `input`. */
const echoed = (body: Record<string, Json>): Record<string, Json> => {
  const { input: _, ...rest } = body;
  return rest;
};

/** What is forwarded of `body`: the search a CLI offers taken out (`withoutOfferedSearch`). */
const forwarded = (body: Record<string, Json>) =>
  withoutOfferedSearch(body) as Record<string, Json>;

/**
 * A body whose forwarded echoed fields, encoded at worst (`worstEncoded`), are as long as the
 * check takes, padded with ASCII letters; `more` letters past that.
 */
const echoing = (api: Api, body: Record<string, Json>, more: number) => {
  const base = worstEncoded(echoed(forwarded(place(api, body, ""))));
  const b = place(api, body, "x".repeat(Math.floor((ECHO_MAX - base) / 6) + more));
  return JSON.stringify(b);
};

/** How a provider may write its JSON (`encoders.ts`). */
const ENCODINGS = ENCODERS;

const incoming = (r: Recorded, body: string): Incoming => ({
  method: r.method,
  path: r.path,
  headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v])),
  body: text(body),
});

const grantOf = (provider: Provider, model: string): Grant => ({
  provider,
  model,
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
});

/** The provider's honest answer to `body`, echoing what it echoes, ending at `money`. */
const answer = (
  api: Api,
  body: Record<string, Json>,
  money: string,
  write: (v: Json) => string,
) => {
  const ev = (v: Record<string, Json>) => `event: ${v.type as string}\ndata: ${write(v)}\n\n`;
  if (api === "messages") {
    const usage = { input_tokens: 12, output_tokens: 1 };
    return [
      ev({
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: body.model as string,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      }),
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } }),
      ev({ type: "content_block_stop", index: 0 }),
      ev({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 7 },
      }),
      ev({ type: "message_stop" }),
    ].join("");
  }
  const response = (status: string, extra: Record<string, Json> = {}) => ({
    id: "resp_1",
    object: "response",
    status,
    ...echoed(body),
    output: [],
    ...extra,
  });
  const usage = {
    input_tokens: 12,
    output_tokens: 7,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  return [
    ev({ type: "response.created", sequence_number: 0, response: response("in_progress") }),
    ev({ type: "response.in_progress", sequence_number: 1, response: response("in_progress") }),
    ev({
      type: "response.output_text.delta",
      sequence_number: 2,
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: "Done.",
    }),
    ev({
      type: money,
      sequence_number: 3,
      response: response(money === "response.completed" ? "completed" : "incomplete", { usage }),
    }),
  ].join("");
};

/** What the answer should cost, from the usage it reports. */
const costOf = (api: Api, grant: Grant) =>
  api === "messages"
    ? settle(
        grant,
        messagesUsage("none", { input_tokens: 12, output_tokens: 1 }, [{ output_tokens: 7 }]),
      )
    : settle(
        grant,
        responsesUsage({
          input_tokens: 12,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        }),
      );

const MONEY: Record<Api, ReadonlyArray<string>> = {
  messages: ["message_stop"],
  responses: ["response.completed", "response.incomplete"],
};

describe("an honest answer to any request this proxy forwards is never cut by its shape (generated)", () => {
  for (const limit of LIMITS)
    for (const api of limit.apis) {
      const { provider, request } = lastPost(RUNS[api]);
      const body = JSON.parse(request.body) as Record<string, Json>;
      const grant = grantOf(provider, body.model as string);

      it(`${api}: ${limit.name}: accepted, and every echo of it read, relayed and settled once`, async () => {
        const at = limit.at(api, body);
        const shapes = derive([{ ...request, body: at }]);
        const d = decide(incoming(request, at), grant, shapes, UPSTREAMS);
        expect([limit.name, d._tag]).toEqual([limit.name, "Forward"]);
        if (d._tag !== "Forward") return;
        // The provider echoes what it was sent.
        const sent = d.value as Record<string, Json>;
        for (const money of MONEY[api])
          for (const [encoding, write] of ENCODINGS) {
            const settles: Array<number> = [];
            const cuts: Array<string> = [];
            const call: Call = {
              api,
              grant,
              token: TOKEN,
              ledger: {
                settle: async (a) => void settles.push(a),
                cut: async () => void cuts.push("cut"),
                answered: async () => {},
              },
              abort: () => {},
              endedByJob: () => false,
              writes: "none",
            };
            const sse = answer(api, sent, money, write);
            const r = await drain(await relay(call, new Response(text(sse))));
            const label = [limit.name, money, encoding];
            expect([label, r.ended, settles, cuts]).toEqual([
              label,
              "close",
              [costOf(api, grant)],
              [],
            ]);
            // What the CLI reads is the answer, every event of it.
            expect([label, str(r.bytes).split("\n\n").length]).toEqual([
              label,
              sse.split("\n\n").length,
            ]);
          }
      });

      it(`${api}: one past ${limit.name}: refused before anything is reserved`, async () => {
        const at = limit.at(api, body);
        const past = limit.past(api, body);
        const shapes = derive([{ ...request, body: at }]);
        const { record, memory } = memoryRecord({
          token: TOKEN,
          running: true,
          deadline: Date.now() + 60_000,
          provider,
          model: body.model as string,
        });
        let sent = 0;
        const proxy: ModelProxy = {
          job: "job",
          record,
          credential: async () => grant.credential,
          shapes,
          upstreams: UPSTREAMS,
          fetch: async () => {
            sent++;
            return new Response(null, { status: 500 });
          },
          bodies: new Bodies(),
          waitUntil: () => {},
        };
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = v;
        if (headers["x-api-key"] !== undefined) headers["x-api-key"] = TOKEN;
        if (headers.authorization !== undefined) headers.authorization = `Bearer ${TOKEN}`;
        delete headers.host;
        delete headers.connection;
        headers["content-length"] = String(text(past).length);
        const res = await handle(
          proxy,
          new Request(`http://models.mergeloop.internal${request.path}`, {
            method: "POST",
            headers,
            body: past,
          }),
        );
        expect([
          limit.name,
          res.status,
          sent,
          memory.requests,
          memory.inFlight.size,
          memory.spent,
        ]).toEqual([limit.name, 400, 0, 0, 0, 0]);
      });
    }

  it(`messages: a body past ${ECHO_MAX} bytes is accepted, its answer echoing none of it`, () => {
    const { provider, request } = lastPost(RUNS.messages);
    const body = JSON.parse(request.body) as Record<string, Json>;
    const big = JSON.stringify(place("messages", body, "x".repeat(2 * ECHO_MAX)));
    const d = decide(
      incoming(request, big),
      grantOf(provider, body.model as string),
      derive([{ ...request, body: big }]),
      UPSTREAMS,
    );
    expect(d._tag).toBe("Forward");
  });

  it("measures at worst: never less than any encoder writes, and all of an all-escaping one's (generated)", () => {
    let seed = 7;
    const r = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const chars = CLASSES.map(([, c]) => c);
    const str = () =>
      Array.from({ length: Math.floor(r() * 6) }, () => chars[Math.floor(r() * chars.length)]).join(
        "",
      );
    const value = (depth: number, numbers: boolean): Json => {
      const k = r();
      if (depth > 3 || k < 0.3)
        return numbers && k < 0.1 ? (r() - 0.5) * 10 ** Math.floor(r() * 40 - 20) : str();
      if (k < 0.5) return k < 0.35 ? null : k < 0.4;
      if (k < 0.75)
        return Array.from({ length: Math.floor(r() * 4) }, () => value(depth + 1, numbers));
      return Object.fromEntries(
        Array.from({ length: Math.floor(r() * 4) }, () => [str(), value(depth + 1, numbers)]),
      );
    };
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    for (let i = 0; i < 2_000; i++) {
      const numbers = i % 2 === 0;
      const v = value(0, numbers);
      const worst = worstEncoded(v);
      for (const [name, write] of ENCODERS) {
        expect(JSON.parse(write(v))).toEqual(v);
        expect([name, v, bytes(write(v)) <= worst]).toEqual([name, v, true]);
      }
      // With no number, the worst is exactly what an encoder escaping everything writes.
      if (!numbers)
        expect([v, worst]).toEqual([v, bytes((ENCODERS[3] as (typeof ENCODERS)[number])[1](v))]);
    }
  });

  it("reads an answer's events as deep as any request this proxy sends, echoed", () => {
    expect(ANSWER_DEPTH).toBe(MAX_DEPTH + 1);
  });
});
