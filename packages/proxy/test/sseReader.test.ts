// What a standard event-stream reader gets from the relay: read with `eventsource-parser`, not with
// the proxy's own reading. For each line ending the format allows, each field and each line a
// reader acts on, and each thing that could sit there (every listed form of a secret, a provider's
// error frame), what that reader gets holds no form of a secret and no provider error text, every
// event's data reads as JSON, and a reader splitting only at line feeds, as the proxy does, gets the
// same events.
import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { secretForms } from "../src/reduce.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, str, text, unkind } from "./upstream.ts";

const KEY = "sk-ant-api03-PLANTED0reader0Q7vX2mN9pL4kR8tY6wE1z";
const TOKEN = "job_cmVhZGVyLXRva2VuLWZvci10aGUtc3NlLXJlYWRlci10";
const RAW = "PLANTED0provider0error0text";

const grant: Grant = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
};
const call = (api: Api): Call => {
  const ledger: Ledger = { settle: async () => {}, cut: async () => {}, answered: async () => {} };
  return {
    api,
    grant,
    token: TOKEN,
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
};

const ENDINGS = { LF: "\n", CRLF: "\r\n", CR: "\r", "CR within a line": "\r" } as const;
type Ending = keyof typeof ENDINGS;

/** The event a field's line sits in, its lines ended by `eol` (or by LF where the ending is mid-line). */
const PLACES: ReadonlyArray<
  readonly [string, (payload: string, eol: string, mid: boolean) => string]
> = [
  [
    "a data line",
    // In a text block, opened first: what stops it is the line, not where it stands.
    (p, eol, mid) =>
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      [
        "event: content_block_delta",
        `data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(mid ? `x${eol}${p}` : p)}}}`,
      ].join(mid ? "\n" : eol),
  ],
  ["an event line", (p, eol) => [`event: ${p}`, `data: {"type":${JSON.stringify(p)}}`].join(eol)],
  ["an id line", (p, eol) => [`id: ${p}`, "event: ping", 'data: {"type":"ping"}'].join(eol)],
  ["a retry line", (p, eol) => [`retry: ${p}`, "event: ping", 'data: {"type":"ping"}'].join(eol)],
  ["a comment", (p, eol) => [`: ${p}`, "event: ping", 'data: {"type":"ping"}'].join(eol)],
  [
    "a bare event name",
    (p, eol) => ["event: ping", "event", `data: {"type":${JSON.stringify(p)}}`].join(eol),
  ],
  [
    "a bare data name",
    (p, eol) => [`event: ping`, "data", `data: {"type":"ping","x":${JSON.stringify(p)}}`].join(eol),
  ],
  [
    "a bare id name",
    (p, eol) => ["id", "event: ping", `data: {"type":"ping","x":${JSON.stringify(p)}}`].join(eol),
  ],
  [
    "a bare retry name",
    (p, eol) =>
      ["retry", "event: ping", `data: {"type":"ping","x":${JSON.stringify(p)}}`].join(eol),
  ],
];

/** What can sit in a place: each listed form of each secret, and a provider's own error frame. */
const PAYLOADS: ReadonlyArray<readonly [string, string]> = [
  ...[KEY, TOKEN].flatMap((s) =>
    secretForms(s).map((f, i) => [`form ${i} of ${s.slice(0, 4)}`, f] as const),
  ),
  [
    "an error frame",
    `\r\nevent: error\r\ndata: {"type":"error","error":{"type":"api_error","message":"${RAW}"}}\r\n`,
  ],
];

const OPEN =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
const CLOSE =
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';

/** The events and comments a standard reader gets from `bytes`. */
const standard = (bytes: Uint8Array) => {
  const events: Array<EventSourceMessage> = [];
  const comments: Array<string> = [];
  const parser = createParser({
    onEvent: (e) => events.push(e),
    onComment: (c) => comments.push(c),
  });
  parser.feed(str(bytes));
  return { events, comments };
};

/** The events a reader splitting only at line feeds gets, as the proxy reads. */
const lineFeedsOnly = (bytes: Uint8Array) => {
  const out: Array<{ event: string | undefined; data: string }> = [];
  let name: string | undefined;
  let data: Array<string> = [];
  for (const raw of str(bytes).split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "") {
      if (data.length > 0) out.push({ event: name, data: data.join("\n") });
      name = undefined;
      data = [];
    } else if (line.startsWith("event:")) name = line.slice(6).replace(/^ /, "");
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  return out;
};

const strings = (v: unknown): Array<string> =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.flatMap(strings)
      : v !== null && typeof v === "object"
        ? Object.entries(v).flatMap(([k, x]) => [k, ...strings(x)])
        : [];

describe("a standard reader gets from the relay only what the relay read and scanned (review 5, G1, G8)", () => {
  const forms = [KEY, TOKEN].flatMap((s) => secretForms(s)).map((f) => f.toLowerCase());
  for (const ending of Object.keys(ENDINGS) as Array<Ending>)
    it(`with lines ended by ${ending}`, async () => {
      const eol = ENDINGS[ending];
      let runs = 0;
      for (const [place, write] of PLACES)
        for (const [what, payload] of PAYLOADS) {
          const event = write(payload, eol, ending === "CR within a line");
          const bytes = text(`${OPEN}${event}${eol}${eol}${CLOSE}`);
          const { bytes: got } = await drain(
            await relay(call("messages"), unkind({ status: 200, headers: {}, bytes }).response),
          );
          runs++;
          const { events, comments } = standard(got);
          const label = `${ending} / ${place} / ${what}`;
          const seen = [
            ...comments,
            ...events.flatMap((e) => {
              const parsed = (() => {
                try {
                  return JSON.parse(e.data) as unknown;
                } catch {
                  return undefined;
                }
              })();
              expect([label, parsed !== undefined]).toEqual([label, true]);
              return [e.event ?? "", e.id ?? "", e.data, ...strings(parsed)];
            }),
          ].map((s) => s.toLowerCase());
          for (const f of forms)
            expect([label, seen.some((s) => s.includes(f))]).toEqual([label, false]);
          // An error, by its name or by its data's type, is the relay's own, never the provider's.
          const errors = events.filter((e) => {
            const type = (() => {
              try {
                return (JSON.parse(e.data) as { type?: unknown }).type;
              } catch {
                return undefined;
              }
            })();
            return ["error", "response.failed"].some((k) => e.event === k || type === k);
          });
          expect([label, errors.some((e) => e.data.includes(RAW))]).toEqual([label, false]);
          // Two readers, one reading: the events a line-feed reader gets are the standard reader's.
          expect([label, lineFeedsOnly(got)]).toEqual([
            label,
            events.map((e) => ({ event: e.event, data: e.data })),
          ]);
          // Nothing a line-feed reader would split differently is sent.
          expect([label, /\r(?!\n)/.test(str(got))]).toEqual([label, false]);
        }
      expect(runs).toBe(PLACES.length * PAYLOADS.length);
    });
});
