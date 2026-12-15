// What is written is what was classified (review 11, f1): for every event the relay writes, a
// standard event-stream parser (`eventsource-parser`) reads exactly the event the relay read, under
// the name it read it by and with the data it scanned; and no event about money reaches the CLI
// unless the relay read it as that and settled. Generated over every place a provider's text can
// reach a field line, a hostile alphabet, and data that is strict JSON, JSON only `JSON.parse`
// reads, and no JSON.
import * as Redacted from "effect/Redacted";
import { createParser } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { parse } from "../src/json.ts";
import { type Call, relay } from "../src/relay.ts";
import { drain, str, text } from "./upstream.ts";

const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0written0Q7vX2mN9pL4kR8") },
});
const run = async (api: Api, body: string) => {
  const log: Array<string> = [];
  const call: Call = {
    api,
    grant: grant(api),
    token: "job_d3JpdHRlbi10b2tlbi1mb3ItdGhlLXRlc3RzLTAwMDA",
    ledger: {
      settle: async () => void log.push("settle"),
      cut: async () => void log.push("cut"),
      answered: async () => {},
    },
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const { bytes, ended } = await drain(await relay(call, new Response(text(body))));
  return { written: str(bytes), ended, log };
};

interface Read {
  readonly event: string | undefined;
  readonly data: string;
}
/** `s` as a standard event-stream parser reads it: an empty name is none. */
const parsed = (s: string): Array<Read> => {
  const out: Array<Read> = [];
  const p = createParser({
    onEvent: (e) => out.push({ event: e.event === "" ? undefined : e.event, data: e.data }),
  });
  p.feed(s);
  return out;
};
const typeOf = (data: string): string | undefined => {
  try {
    const v = JSON.parse(data) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) && "type" in v
      ? typeof v.type === "string"
        ? v.type
        : undefined
      : undefined;
  } catch {
    return undefined;
  }
};
const strict = (data: string) => "value" in parse(text(data));

const ERRORS: Record<Api, ReadonlySet<string>> = {
  messages: new Set(["error"]),
  responses: new Set(["error", "response.failed"]),
};
const SETTLING: Record<Api, ReadonlySet<string>> = {
  messages: new Set(["message_delta", "message_stop"]),
  responses: new Set(["response.completed", "response.incomplete"]),
};
const kindsOf = (e: Read) => [e.event, typeOf(e.data)].filter((k) => k !== undefined);

/** The property, for one input and what the relay wrote and told the record. */
const holds = (api: Api, input: string, r: Awaited<ReturnType<typeof run>>) => {
  const read = parsed(input);
  const written = parsed(r.written);
  // Every event written is the one read at its place, or the relay's own error frame, last.
  expect(written.length).toBeLessThanOrEqual(read.length);
  written.forEach((w, i) => {
    const e = read[i] as Read;
    const t = typeOf(e.data);
    const kinds = kindsOf(w);
    if (kinds.some((k) => ERRORS[api].has(k))) {
      expect(i).toBe(written.length - 1);
      expect(kindsOf(e)).toEqual([w.event, w.event]);
      expect(kinds).toEqual([w.event, w.event]);
      expect(r.log).toEqual(["cut"]);
      return;
    }
    expect(w).toEqual({
      event: e.event ?? (t !== undefined && /^[^\r\n]+$/.test(t) ? t : undefined),
      data: strict(e.data) ? JSON.stringify(JSON.parse(e.data)) : e.data,
    });
  });
  // Nothing about the usage or the end reaches the CLI unless it was settled.
  if (written.some((w) => kindsOf(w).some((k) => SETTLING[api].has(k))))
    expect(r.log).toContain("settle");
};

const HOSTILE: ReadonlyArray<readonly [string, string]> = [
  ["LF", "\n"],
  ["CR", "\r"],
  ["CRLF", "\r\n"],
  ["a leading space", " "],
  ["a colon", ":"],
  ["NUL", "\0"],
  ["U+2028", " "],
  ["U+0085", "\u0085"],
  ["an empty string", ""],
  ["a very long name", "n".repeat(70_000)],
];
const MONEY: Record<Api, string> = { messages: "message_delta", responses: "response.completed" };
const USAGE: Record<Api, object> = {
  messages: { usage: { output_tokens: 7 } },
  responses: { response: { usage: { input_tokens: 7, output_tokens: 7 } } },
};
/** The values a hostile character is put in: alone, around a money kind, and an injected event. */
const values = (api: Api, h: string): ReadonlyArray<string> => [
  h,
  `${MONEY[api]}${h}`,
  `${h}${MONEY[api]}`,
  `ping${h}${MONEY[api]}`,
  `ping${h}data: ${JSON.stringify({ type: MONEY[api], ...USAGE[api] })}${h}${h}event: ${MONEY[api]}`,
];
const OPENING: Record<Api, string> = {
  messages:
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
  responses: 'event: response.created\ndata: {"type":"response.created","response":{"id":"r"}}\n\n',
};
const OUTPUT: Record<Api, string> = {
  messages: "content_block_delta",
  responses: "response.output_text.delta",
};
/** An ordinary event after the one in question: what is written is a prefix of what is read. */
const after = (api: Api) =>
  `event: ${OUTPUT[api]}\ndata: ${JSON.stringify({ type: OUTPUT[api], delta: "after" })}\n\n`;
type Form = "strict" | "non-strict" | "no JSON";
const FORMS: ReadonlyArray<Form> = ["strict", "non-strict", "no JSON"];
/** `o`'s data in `form`: as is; with a key twice, which only `JSON.parse` reads; or no JSON. */
const dataIn = (form: Form, o: Record<string, unknown>) => {
  const s = JSON.stringify(o);
  return form === "strict" ? s : form === "non-strict" ? `{"_":0,"_":1,${s.slice(1)}` : `x${s}`;
};

/** Each place a provider's text can reach a field line: the event it makes of `value`. */
const PLACES: ReadonlyArray<readonly [string, (api: Api, value: string, form: Form) => string]> = [
  [
    "the event: line",
    (api, value, form) =>
      `event: ${value}\ndata: ${dataIn(form, { type: OUTPUT[api], delta: "d" })}\n\n`,
  ],
  [
    "the data's type, with no event: line",
    (_api, value, form) => `data: ${dataIn(form, { type: value, delta: "d" })}\n\n`,
  ],
  [
    "the data's type, under an event: line",
    (api, value, form) =>
      `event: ${OUTPUT[api]}\ndata: ${dataIn(form, { type: value, delta: "d" })}\n\n`,
  ],
  [
    "an id: line",
    (api, value, form) =>
      `event: ${OUTPUT[api]}\nid: ${value}\ndata: ${dataIn(form, { type: OUTPUT[api] })}\n\n`,
  ],
  [
    "a retry: line",
    (api, value, form) =>
      `event: ${OUTPUT[api]}\nretry: ${value}\ndata: ${dataIn(form, { type: OUTPUT[api] })}\n\n`,
  ],
  [
    "data that is no JSON, split on its line feeds",
    (api, value, form) =>
      `event: ${OUTPUT[api]}\ndata: ${form === "no JSON" ? "not JSON " : ""}${value}\n\n`,
  ],
  [
    "a string in the data",
    (api, value, form) =>
      `event: ${OUTPUT[api]}\ndata: ${dataIn(form, { type: OUTPUT[api], delta: { text: value } })}\n\n`,
  ],
];

describe("what is written is what was classified (review 11, f1)", () => {
  for (const api of ["messages", "responses"] as const)
    for (const [place, make] of PLACES)
      for (const [name, h] of HOSTILE)
        it(`${api}: ${name} in ${place}`, async () => {
          for (const value of values(api, h))
            for (const form of FORMS) {
              const input = `${OPENING[api]}${make(api, value, form)}${after(api)}`;
              holds(api, input, await run(api, input));
            }
        });

  // 2 APIs x 7 places x 10 characters x 5 values x 3 forms of data.
  it("covers 2,100 streams", () => {
    expect(2 * PLACES.length * HOSTILE.length * 5 * FORMS.length).toBe(2100);
  });
});

describe("the frames the relay builds itself read back as one event of their kind (review 11, f1)", () => {
  /** An error frame of `api` and `type` whose provider's words are `words`. */
  const frames: Record<Api, ReadonlyArray<(words: string) => Record<string, unknown>>> = {
    messages: [(m) => ({ type: "error", error: { type: "api_error", message: m } })],
    responses: [
      (m) => ({ type: "error", code: "server_error", message: m }),
      (m) => ({
        type: "response.failed",
        response: { error: { code: "server_error", message: m } },
      }),
    ],
  };
  for (const api of ["messages", "responses"] as const)
    for (const frame of frames[api])
      it(`${api}: ${frame("").type as string}, whatever its words`, async () => {
        for (const [, h] of HOSTILE) {
          const f = frame(`x${h}event: ${MONEY[api]}${h}${h}data: {}${h}`);
          const input = `${OPENING[api]}event: ${f.type as string}\ndata: ${JSON.stringify(f)}\n\n`;
          const r = await run(api, input);
          const written = parsed(r.written);
          expect(written.length).toBe(2);
          const built = written[1] as Read;
          expect([built.event, typeOf(built.data), r.ended, r.log]).toEqual([
            f.type,
            f.type,
            "close",
            ["cut"],
          ]);
        }
      });
});
