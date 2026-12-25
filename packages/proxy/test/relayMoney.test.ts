// A money event is read strictly or the call is cut, whatever its data is (review 11, f2). An event
// is about money when its `event:` name or its data's `type` is a money kind of its API. Then it is
// that one kind only if the strict reader takes its data as an object whose `type` is that kind, and
// its name, where it has one, is the same; else the call is cut. Generated over every money kind of
// both APIs, every way of naming it, and every form of data, against an oracle written from that
// rule: never from the relay's code.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { parse } from "../src/json.ts";
import { type Call, relay } from "../src/relay.ts";
import { drain, str, text } from "./upstream.ts";

const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: {
    kind: "apiKey",
    key: Redacted.make("sk-ant-api03-PLANTED0money0Q7vX2mN9pL4kR8tY6"),
  },
});
const run = async (api: Api, body: string) => {
  const log: Array<string> = [];
  const amounts: Array<number> = [];
  const call: Call = {
    api,
    grant: grant(api),
    token: "job_bW9uZXktdG9rZW4tZm9yLXRoZS10ZXN0cy0wMDAwMDAw",
    ledger: {
      settle: async (a) => {
        log.push("settle");
        amounts.push(a);
      },
      cut: async () => void log.push("cut"),
      answered: async () => {},
    },
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const { bytes, ended } = await drain(await relay(call, new Response(text(body))));
  return { written: str(bytes), ended, log, amounts };
};

const MONEY: Record<Api, ReadonlyArray<string>> = {
  messages: ["message_start", "message_delta", "message_stop", "error"],
  responses: ["response.completed", "response.incomplete", "error", "response.failed"],
};
const ERRORS = new Set(["error", "response.failed"]);
const OTHER: Record<Api, string> = { messages: "ping", responses: "response.output_text.delta" };
/** Each money kind's fields, but its `type`. */
const FIELDS: Record<string, Record<string, unknown>> = {
  message_start: { message: { usage: { input_tokens: 10, output_tokens: 1 } } },
  message_delta: { usage: { output_tokens: 9 } },
  message_stop: {},
  error: { error: { type: "api_error", message: "m" }, code: "server_error", message: "m" },
  "response.completed": { response: { usage: { input_tokens: 10, output_tokens: 9 } } },
  "response.incomplete": { response: { usage: { input_tokens: 10, output_tokens: 9 } } },
  "response.failed": { response: { error: { code: "server_error", message: "m" } } },
};
const ev = (o: Record<string, unknown>) =>
  `event: ${o.type as string}\ndata: ${JSON.stringify(o)}\n\n`;
/** The honest stream around the event: its usage held before it, its end after. */
const AROUND: Record<Api, readonly [string, string]> = {
  messages: [
    ev({ type: "message_start", ...FIELDS.message_start }) +
      ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }) +
      ev({ type: "message_delta", usage: { output_tokens: 5 } }),
    ev({ type: "message_stop" }),
  ],
  responses: [
    ev({ type: "response.created", response: { id: "r" } }) +
      ev({ type: "response.output_text.delta", delta: "hi" }),
    ev({ type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 5 } } }),
  ],
};

type Naming =
  | "event: only"
  | "type only"
  | "both"
  | "event: money, type other"
  | "event: other, type money"
  | "event: one money kind, type another";
const NAMINGS: ReadonlyArray<Naming> = [
  "event: only",
  "type only",
  "both",
  "event: money, type other",
  "event: other, type money",
  "event: one money kind, type another",
];
/** The `event:` name and the data's `type` for `kind` named by `naming`. */
const names = (api: Api, kind: string, naming: Naming): readonly [string?, string?] => {
  const another = MONEY[api][(MONEY[api].indexOf(kind) + 1) % MONEY[api].length] as string;
  switch (naming) {
    case "event: only":
      return [kind, undefined];
    case "type only":
      return [undefined, kind];
    case "both":
      return [kind, kind];
    case "event: money, type other":
      return [kind, OTHER[api]];
    case "event: other, type money":
      return [OTHER[api], kind];
    case "event: one money kind, type another":
      return [kind, another];
  }
};
type Form = "strict" | "non-strict JSON" | "no JSON" | "empty" | "a JSON scalar" | "an array";
const FORMS: ReadonlyArray<Form> = [
  "strict",
  "non-strict JSON",
  "no JSON",
  "empty",
  "a JSON scalar",
  "an array",
];
const dataIn = (form: Form, o: Record<string, unknown>): string => {
  const s = JSON.stringify(o);
  switch (form) {
    case "strict":
      return s;
    case "non-strict JSON":
      return `{"_":0,"_":1,${s.slice(1)}`;
    case "no JSON":
      return "not JSON";
    case "empty":
      return "";
    case "a JSON scalar":
      return "5";
    case "an array":
      return `[${s}]`;
  }
};

/** The rule, as the oracle reads it: the one money kind the event is, none, or cut. */
const rule = (
  api: Api,
  name: string | undefined,
  data: string,
): { kind: string } | "none" | "cut" => {
  let type: unknown;
  try {
    const v = JSON.parse(data) as unknown;
    if (v !== null && typeof v === "object" && !Array.isArray(v))
      type = (v as { type?: unknown }).type;
  } catch {}
  const money = [name, type].some((k) => typeof k === "string" && MONEY[api].includes(k));
  if (!money) return "none";
  const strict = "value" in parse(text(data));
  return strict && typeof type === "string" && (name === undefined || name === type)
    ? { kind: type }
    : "cut";
};

describe("a money event is read strictly or the call is cut, whatever its data is (review 11, f2)", () => {
  for (const api of ["messages", "responses"] as const)
    for (const kind of MONEY[api])
      for (const naming of NAMINGS)
        it(`${api}: ${kind}, ${naming}`, async () => {
          const [before, after] = AROUND[api];
          const plain = await run(api, before + after);
          for (const form of FORMS) {
            const [name, type] = names(api, kind, naming);
            const data = dataIn(form, { ...(type === undefined ? {} : { type }), ...FIELDS[kind] });
            const event = `${name === undefined ? "" : `event: ${name}\n`}data: ${data}\n\n`;
            const r = await run(api, before + event + after);
            const is = rule(api, name, data);
            const at = [form, r.log, r.ended];
            // The stream already has its start: a second is cut as well.
            if (is === "cut" || (is !== "none" && is.kind === "message_start")) {
              // Cut, and the usage held before it never reaches the CLI.
              expect(at).toEqual([form, ["cut"], "error"]);
              expect(r.written).not.toContain('"output_tokens":5');
            } else if (is !== "none" && ERRORS.has(is.kind)) {
              expect(at).toEqual([form, ["cut"], "close"]);
              expect(r.written).not.toContain('"output_tokens":5');
            } else expect(at).toEqual([form, ["settle"], "close"]);
            // An event that is about no money changes nothing the call costs.
            if (is === "none") expect(r.amounts).toEqual(plain.amounts);
          }
        });

  // 2 APIs x 4 money kinds x 6 namings x 6 forms of data.
  it("covers 288 streams", () => {
    expect(2 * 4 * NAMINGS.length * FORMS.length).toBe(288);
  });
});
