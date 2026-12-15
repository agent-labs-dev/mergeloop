// Every event the providers document, and every honest shape their readers allow (review 9, K3),
// passes the relay unchanged: what the CLI reads is the value, re-encoded, and the stream ends as a
// stream does, settled once.
import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import { DOCUMENTED } from "../record/documented.ts";
import { HONEST, type HonestEvent } from "../record/honest.ts";
import type { Api, Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, text, unkind } from "./upstream.ts";

const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0documented0Q7vX2mN9") },
});
const call = (api: Api, log: Array<string> = []): Call => {
  const ledger: Ledger = {
    settle: async () => {
      log.push("settle");
    },
    cut: async () => {
      log.push("cut");
    },
    answered: async () => {},
  };
  return {
    api,
    grant: grant(api),
    token: "job_ZG9jdW1lbnRlZC10b2tlbi1mb3ItdGhlLXRlc3RzLTA",
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
};
/** `events` as a provider sends them: data that is no JSON with no `event:` line. */
const sse = (events: ReadonlyArray<HonestEvent>) =>
  text(
    events
      .map((e) =>
        typeof e === "string"
          ? `data: ${e}\n\n`
          : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`,
      )
      .join(""),
  );
const relayed = async (api: Api, events: ReadonlyArray<HonestEvent>) => {
  const log: Array<string> = [];
  const { bytes, ended } = await drain(
    await relay(call(api, log), unkind({ status: 200, headers: {}, bytes: sse(events) }).response),
  );
  const got: Array<EventSourceMessage> = [];
  createParser({ onEvent: (e) => got.push(e) }).feed(new TextDecoder().decode(bytes));
  return {
    ended,
    got: got.map((e) =>
      e.event === undefined && e.data === "[DONE]"
        ? { event: undefined, data: e.data }
        : { event: e.event, data: JSON.parse(e.data) },
    ),
    log,
  };
};
const as = (events: ReadonlyArray<HonestEvent>) =>
  events.map((e) =>
    typeof e === "string" ? { event: undefined, data: e } : { event: e.type, data: e },
  );

/** Where a stream's usage is held from, and whether its usage can be settled. */
const USAGE = new Set(["message_delta", "response.completed", "response.incomplete"]);
const counts = (u: unknown, k: string) =>
  typeof (u as Record<string, unknown> | null | undefined)?.[k] === "number";
const settles = (events: ReadonlyArray<Record<string, unknown>>) => {
  const start = events.find((e) => e.type === "message_start")?.message as
    | Record<string, unknown>
    | undefined;
  const deltas = events.filter((e) => e.type === "message_delta").map((e) => e.usage);
  if (start !== undefined)
    return (
      [start.usage, ...deltas].some((u) => counts(u, "input_tokens")) &&
      deltas.some((u) => counts(u, "output_tokens"))
    );
  const last = events.filter((e) => USAGE.has(e.type as string)).at(-1)?.response as
    | Record<string, unknown>
    | undefined;
  return counts(last?.usage, "input_tokens") && counts(last?.usage, "output_tokens");
};
/**
 * What the CLI reads of `events`: each unchanged, and the stream closed; or, for a documented
 * example whose usage cannot be settled, every event before its usage, and the stream cut.
 */
const expected = (events: ReadonlyArray<{ type: string }>) => {
  if (settles(events as ReadonlyArray<Record<string, unknown>>))
    return { ended: "close", got: as(events) };
  const held = events.findIndex((e) => USAGE.has(e.type));
  return { ended: "error", got: as(events.slice(0, held)) };
};

// Errors are the relay's own frames, built here: an error ends the stream (`relay.ts`).
const ERRORS = new Set(["error", "response.failed"]);

describe("every documented event passes the relay unchanged (review 7, I6)", () => {
  for (const [i, stream] of DOCUMENTED.messages.streams.entries())
    it(`Anthropic's example stream ${i + 1}: ${[...new Set(stream.map((e) => e.type))].join(", ")}`, async () => {
      const { ended, got } = await relayed("messages", stream);
      expect({ ended, got }).toEqual(expected(stream));
    });

  it("OpenAI's example stream", async () => {
    const stream = DOCUMENTED.responses.stream;
    const { ended, got } = await relayed("responses", stream);
    expect({ ended, got }).toEqual(expected(stream));
  });

  const created = DOCUMENTED.responses.events["response.created"] as { type: string };
  const completed = DOCUMENTED.responses.events["response.completed"] as { type: string };
  for (const [type, e] of Object.entries(DOCUMENTED.responses.events))
    it(`OpenAI's ${type}`, async () => {
      if (ERRORS.has(type)) {
        const { got } = await relayed("responses", [created, e]);
        expect(got.map((g) => g.event)).toEqual(["response.created", type]);
        return;
      }
      // Each as it is, after an opening: nothing around it need make it stand anywhere.
      const stream =
        type === "response.created"
          ? [e, completed]
          : type === "response.completed" || type === "response.incomplete"
            ? [created, e]
            : [created, e, completed];
      const { ended, got } = await relayed("responses", stream);
      expect({ ended, got }).toEqual(expected(stream));
    });
});

describe("every honest Responses shape its readers allow is relayed unchanged, settled once (review 9, K3)", () => {
  for (const { name, events } of HONEST.responses)
    it(name, async () => {
      expect(await relayed("responses", events)).toEqual({
        ended: "close",
        got: as(events),
        log: ["settle"],
      });
    });
});

describe("data the strict reader refuses but JSON.parse reads is relayed byte for byte, settled once (review 10, L1)", () => {
  for (const { name, api, sse } of HONEST.raw)
    it(name, async () => {
      const log: Array<string> = [];
      const { bytes, ended } = await drain(
        await relay(call(api, log), new Response(text(sse), { status: 200 })),
      );
      expect({ ended, written: new TextDecoder().decode(bytes), log }).toEqual({
        ended: "close",
        written: sse,
        log: ["settle"],
      });
    });
});
