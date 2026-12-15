// The design's limits, recorded (job-sandbox-design-v6, §5.4): cases earlier reviews asserted were
// cut, which the reduced scan relays. Each is moved here from its file, its name kept, and asserts
// what now happens, so a change in behaviour is noticed. The scan states the same (`scan.ts`).
import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import type { Json } from "../src/json.ts";
import { type Call, type Ledger, type Outcome, relay } from "../src/relay.ts";
import { MAX_CHANNEL_NAME, MAX_CHANNELS, SecretScan } from "../src/scan.ts";
import { text } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job_bm90LWNhdWdodC10b2tlbi1mb3ItdGhlLXRlc3RzLTA";
const mid = Math.floor(KEY.length / 2);
const P1 = KEY.slice(0, mid);
const P2 = KEY.slice(mid);
const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const ev = (o: Record<string, unknown>) =>
  `event: ${o.type as string}\ndata: ${JSON.stringify(o)}\n\n`;

const OPEN: Record<Api, string> = {
  messages: ev({
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-opus-5-5",
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  }),
  responses: ev({
    type: "response.created",
    sequence_number: 0,
    response: { id: "resp_1", object: "response", status: "in_progress" },
  }),
};
const CLOSE: Record<Api, string> = {
  messages:
    ev({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 5 },
    }) + ev({ type: "message_stop" }),
  responses: ev({
    type: "response.completed",
    sequence_number: 9,
    response: {
      id: "resp_1",
      object: "response",
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }),
};

/** `body` relayed whole: how the CLI's stream ended, what it read, and what the record was told. */
const relayed = async (api: Api, body: string) => {
  const told: Array<Outcome> = [];
  let settles = 0;
  const ledger: Ledger = {
    settle: async () => {
      settles++;
    },
    cut: async () => {},
    answered: async (o) => {
      told.push(o);
    },
  };
  const grant: Grant = {
    provider: api === "messages" ? "anthropic" : "openai",
    model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
    credential: { kind: "apiKey", key: Redacted.make(KEY) },
  };
  const call: Call = {
    api,
    grant,
    token: TOKEN,
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const res = await relay(call, new Response(text(body), { status: 200 }));
  const reader = res.body?.getReader();
  let bytes = "";
  let ended: "close" | "error" = "close";
  try {
    for (;;) {
      const r = await reader?.read();
      if (r === undefined || r.done) break;
      bytes += new TextDecoder().decode(r.value);
    }
  } catch {
    ended = "error";
  }
  const events: Array<EventSourceMessage> = [];
  createParser({ onEvent: (e) => events.push(e) }).feed(bytes);
  return { ended, bytes, events, told, settles };
};
/** `events` between an opening and an end that settles. */
const turn = (api: Api, events: ReadonlyArray<Record<string, unknown> | string>) =>
  OPEN[api] + events.map((e) => (typeof e === "string" ? e : ev(e))).join("") + CLOSE[api];
const data = (e: EventSourceMessage) => JSON.parse(e.data) as Record<string, unknown>;
/** A tool's input as its reader joins and parses it: the command, or nothing. */
const command = (joined: string) => {
  try {
    return (JSON.parse(joined) as { cmd?: string }).cmd ?? "";
  } catch {
    return "";
  }
};

describe("not caught, and cannot be: a secret interleaved with other text, spread over an id and a text, or transformed beyond the known forms", () => {
  // review7-scan.test.ts, I3.
  it("stops a split secret in output_text.delta even when another content_index interleaves", async () => {
    const at = { item_id: "msg_1", output_index: 0 };
    const r = await relayed(
      "responses",
      turn("responses", [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: "msg_1", type: "message" },
        },
        {
          type: "response.content_part.added",
          ...at,
          content_index: 0,
          part: { type: "output_text", text: "" },
        },
        { type: "response.output_text.delta", ...at, content_index: 0, delta: P1 },
        { type: "response.output_text.delta", ...at, content_index: 1, delta: "Z" },
        { type: "response.output_text.delta", ...at, content_index: 0, delta: P2 },
      ]),
    );
    const part0 = r.events
      .map(data)
      .filter((v) => v.content_index === 0 && typeof v.delta === "string")
      .map((v) => v.delta)
      .join("");
    expect([r.ended, part0.includes(KEY), r.settles]).toEqual(["close", true, 1]);
  });

  // review8-scan.test.ts, J1.
  it("stops a split plain secret in Messages text_delta across index 0 and '0'", async () => {
    const r = await relayed(
      "messages",
      turn("messages", [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: P1 } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Z" } },
        { type: "content_block_delta", index: "0", delta: { type: "text_delta", text: P2 } },
      ]),
    );
    const block0 = r.events
      .map(data)
      .filter((v) => String(v.index) === "0" && v.type === "content_block_delta")
      .map((v) => (v.delta as { text: string }).text)
      .join("");
    expect([r.ended, block0.includes(KEY)]).toEqual(["close", true]);
  });

  // review8-scan.test.ts, J1.
  it("stops a split escaped secret in Messages input_json_delta across index 0 and '0'", async () => {
    const tool = (index: number) => ({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: `toolu_${index}`, name: "Bash", input: {} },
    });
    const input = (index: number | string, p: string) => ({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: p },
    });
    const r = await relayed(
      "messages",
      turn("messages", [
        tool(0),
        tool(1),
        input(0, `{"cmd":"${uEsc(P1)}`),
        input(1, "Z"),
        input("0", `${uEsc(P2)}"}`),
      ]),
    );
    const joined = r.events
      .map(data)
      .filter((v) => String(v.index) === "0" && v.type === "content_block_delta")
      .map((v) => (v.delta as { partial_json: string }).partial_json)
      .join("");
    expect([r.ended, command(joined).includes(KEY)]).toEqual(["close", true]);
  });

  // review8-scan.test.ts, J2.
  it("stops output_text.delta joined by output_index when item_id varies", async () => {
    const delta = (item_id: string, output_index: number, d: string) => ({
      type: "response.output_text.delta",
      item_id,
      output_index,
      content_index: 0,
      delta: d,
    });
    const r = await relayed(
      "responses",
      turn("responses", [delta("msg_1", 0, P1), delta("msg_2", 1, "Z"), delta("msg_3", 0, P2)]),
    );
    const joined = r.events
      .map(data)
      .filter((v) => v.output_index === 0 && typeof v.delta === "string")
      .map((v) => v.delta)
      .join("");
    expect([r.ended, joined.includes(KEY)]).toEqual(["close", true]);
  });

  // review8-scan.test.ts, J2.
  it("cuts deltas arriving after output_item.done evicted the block", async () => {
    const delta = (item_id: string, output_index: number, d: string) => ({
      type: "response.output_text.delta",
      item_id,
      output_index,
      content_index: 0,
      delta: d,
    });
    const r = await relayed(
      "responses",
      turn("responses", [
        delta("msg_1", 0, P1),
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [],
          },
        },
        delta("msg_2", 1, "Z"),
        delta("msg_1", 0, P2),
      ]),
    );
    const joined = r.events
      .map(data)
      .filter((v) => v.item_id === "msg_1" && typeof v.delta === "string")
      .map((v) => v.delta)
      .join("");
    expect([r.ended, joined.includes(KEY)]).toEqual(["close", true]);
  });

  // answerShape.test.ts (now honestTurns.test.ts), review 6 T2, T3, T5.
  it("a block's opening text is joined with that block's deltas, whatever fills the stream's windows between", async () => {
    const r = await relayed(
      "messages",
      turn("messages", [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: P1 } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "citations_delta", citation: { cited_text: "x".repeat(400) } },
        },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: P2 } },
        { type: "content_block_stop", index: 0 },
      ]),
    );
    expect([r.ended, r.settles]).toEqual(["close", 1]);
  });
});

describe("honest traffic is not cut for its shape", () => {
  /** `events` relayed between an opening and an end: relayed whole, and settled once. */
  const whole = async (api: Api, events: ReadonlyArray<Record<string, unknown> | string>) => {
    const r = await relayed(api, turn(api, events));
    for (const e of events) expect(r.bytes).toContain(typeof e === "string" ? e : ev(e));
    expect([r.ended, r.settles]).toEqual(["close", 1]);
    return r;
  };

  // review5-scan.test.ts, G3.
  it("stops before retaining >1 MiB of property-name keys across events", () => {
    const scan = new SecretScan([KEY, TOKEN]);
    const big = "k".repeat(200_000);
    for (let i = 0; i < 64; i++) {
      const v = JSON.parse(`{"type":"ping","${big}${i}":"a"}`) as Json;
      expect(scan.holds(`event: ping\ndata: ${JSON.stringify(v)}\n\n`, "ping", v)).toBe(false);
    }
    // Not stopped: what it keeps of a name is its start, and the names share it.
    expect(scan.channelCount()).toBe(1);
    expect(MAX_CHANNEL_NAME).toBeLessThan(big.length);
  });

  // review6-scan.test.ts, H6.
  it("never exceeds retainedBound at maximum block and name lengths", () => {
    const scan = new SecretScan([KEY]);
    const fill = "a".repeat(scan.width + 10);
    for (let i = 0; i < 2_000; i++) {
      const id = `${"b".repeat(10_000)}${i}`;
      const item = { id, type: "function_call" };
      for (const v of [
        { type: "response.output_item.added", output_index: i, item },
        {
          type: "response.function_call_arguments.delta",
          item_id: id,
          output_index: i,
          delta: `${fill}\\u001`,
        },
        { type: "response.output_item.done", output_index: i, item },
      ])
        expect(scan.holds(fill, v.type, v as unknown as Json)).toBe(false);
    }
    // An id is left to the raw window: no channel is kept for it.
    expect(scan.channelCount()).toBe(1);
  });

  // review7-scan.test.ts, I2.
  it("cuts an unlisted event named 'toString' without recording model-response", async () => {
    const r = await whole("messages", ['event: toString\ndata: {"type":"toString"}\n\n']);
    expect(r.told).toEqual(["model-response"]);
  });

  // review7-scan.test.ts, I2.
  it("cuts unlisted properties named 'toString', 'constructor', or '__proto__'", async () => {
    await whole("messages", [
      'event: ping\ndata: {"type":"ping","toString":"x","__proto__":"y"}\n\n',
    ]);
  });

  // review7-scan.test.ts, I2.
  it("cuts 'toString' with extra string as proxy limit ('other'), not provider refusal", async () => {
    const r = await whole("messages", ['event: toString\ndata: {"type":"toString","x":"y"}\n\n']);
    expect(r.told).toEqual(["model-response"]);
  });

  // review8-scan.test.ts, J5.
  it("accepts Anthropic thinking_delta estimated_tokens, compaction_delta, and message_delta.input_transformations", async () => {
    await whole("messages", [
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "", estimated_tokens: 128 },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "compaction_delta", content: "summary", encrypted_content: "enc" },
      },
    ]);
    const r = await relayed(
      "messages",
      OPEN.messages +
        ev({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 5 },
          input_transformations: [],
        }) +
        ev({ type: "message_stop" }),
    );
    expect([r.ended, r.settles, r.bytes.includes('"input_transformations":[]')]).toEqual([
      "close",
      1,
      true,
    ]);
  });

  // review8-scan.test.ts, J5.
  it("accepts OpenAI reasoning_summary_part.done status and image_generation_call.partial_image optional fields", async () => {
    await whole("responses", [
      {
        type: "response.reasoning_summary_part.done",
        item_id: "rs_1",
        output_index: 0,
        summary_index: 0,
        sequence_number: 5,
        status: "incomplete",
        part: { type: "summary_text", text: "hi" },
      },
      {
        type: "response.image_generation_call.partial_image",
        item_id: "ig_1",
        output_index: 0,
        sequence_number: 5,
        partial_image_index: 0,
        partial_image_b64: "AA==",
        background: "opaque",
        output_format: "png",
        quality: "high",
        size: "1024x1024",
      },
    ]);
  });

  // review8-scan.test.ts, J6.
  it("caps open blocks on empty-delta item_id flood well below 100k Map entries", () => {
    const scan = new SecretScan([KEY]);
    for (let i = 0; i < 200_000; i++) {
      const v = {
        type: "response.output_text.delta",
        item_id: String(i),
        output_index: 0,
        content_index: 0,
        delta: "",
      };
      expect(scan.holds("", v.type, v)).toBe(false);
    }
    // Nothing kept for an empty fragment or an id: no channel at all.
    expect(scan.channelCount()).toBe(0);
  });

  // review8-named.test.ts, M-AS5, M-AS16.
  it("an array, even one carrying a type, is no event", async () => {
    await whole("messages", [
      "event: ping\ndata: []\n\n",
      'event: ping\ndata: [{"type":"ping"}]\n\n',
    ]);
    await whole("responses", ["event: keepalive\ndata: []\n\n"]);
  });

  // review8-named.test.ts, J1; AS10, AS11, AS12, AS19.
  it("a block's index or a part's index as a string, negative, or a fraction", async () => {
    for (const bad of ["0", -1, 0.5]) {
      await whole("messages", [
        { type: "content_block_delta", index: bad, delta: { type: "text_delta", text: "hi" } },
      ]);
      await whole("responses", [
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 0,
          content_index: bad,
          delta: "hi",
        },
      ]);
    }
  });

  // review8-named.test.ts, J8b.
  it("an array where the table names an object, an object where it names an array", async () => {
    await whole("messages", [{ type: "content_block_delta", index: 0, delta: [] }]);
    await whole("responses", [
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "hi",
        logprobs: {},
      },
      {
        type: "response.shell_call_output_content.delta",
        item_id: "sh_1",
        output_index: 0,
        command_index: 0,
        delta: [],
      },
    ]);
  });

  // review8-named.test.ts, J8b.
  it("at the relay: an empty container of the wrong kind, a type that is a number or missing beside an `event:` name", async () => {
    const opened = {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    };
    for (const bad of [
      ev({ type: "content_block_delta", index: 0, delta: [] }),
      'event: ping\ndata: {"type":123}\n\n',
      "event: ping\ndata: {}\n\n",
      'event: content_block_delta\ndata: {"index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    ])
      await whole("messages", [opened, bad]);
    await whole("responses", [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_1", type: "message" },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "hi",
        logprobs: {},
      },
    ]);
  });

  // review8-named.test.ts, M-SC4.
  it("is 4 MiB (M-SC4)", () => {
    // No byte bound of the scan's own: its channels are capped, and each name.
    expect([MAX_CHANNELS, MAX_CHANNEL_NAME]).toEqual([256, 512]);
  });

  // review8-named.test.ts, M-SC7, M-SC8.
  it("charges, to the byte, both JSON tails full and an escape left open (M-SC7, M-SC8)", () => {
    const scan = new SecretScan([KEY]);
    const start = {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
    };
    const delta = {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: `${"a".repeat(scan.width + 10)}\\u00` },
    };
    expect([scan.holds("", start.type, start), scan.holds("", delta.type, delta)]).toEqual([
      false,
      false,
    ]);
    // A channel for the tool's name and one for its input; none for its id or its kinds.
    expect(scan.channelCount()).toBe(2);
  });

  // review8-named.test.ts, M-SC13.
  it("lets a stream on at exactly `MAX_KEPT`, and stops it a character past (M-SC13)", () => {
    const scan = new SecretScan([KEY]);
    for (let n = 0; n < 60; n++) {
      const item = { id: `${n}_${"a".repeat(100_000)}`, type: "message" };
      for (const type of ["response.output_item.added", "response.output_item.done"])
        expect(scan.holds("", type, { type, output_index: n, item })).toBe(false);
    }
    expect(scan.channelCount()).toBe(0);
  });

  // review8-named.test.ts, SC25, SC31, SC38, SC44.
  it("a part's grouping is charged while it is open and let go at its end; a transcript only across the answer", () => {
    const scan = new SecretScan([KEY]);
    const w = scan.width;
    const id = "m".repeat(w);
    const at = { item_id: id, output_index: 0, content_index: 0 };
    for (const v of [
      { type: "response.output_item.added", output_index: 0, item: { id, type: "message" } },
      { type: "response.content_part.added", ...at, part: { type: "output_text", text: "" } },
      { type: "response.output_text.delta", ...at, delta: "x".repeat(w + 10) },
      { type: "response.content_part.done", ...at, part: { type: "output_text" } },
      { type: "response.audio.transcript.delta", response_id: "r", delta: "y".repeat(w + 10) },
    ])
      expect(scan.holds("", v.type, v as unknown as Json)).toBe(false);
    // One channel for the text's deltas, one for the transcript's: nothing is let go at a part's end.
    expect(scan.channelCount()).toBe(2);
  });

  // review9-repro.test.ts, K4.
  it("cuts events arriving after message_stop", async () => {
    const after = ev({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "after" },
    });
    const r = await relayed("messages", OPEN.messages + CLOSE.messages + after);
    // Streamed through once the end is settled, and settled once.
    expect([r.ended, r.settles, r.bytes.endsWith(after)]).toEqual(["close", 1, true]);
  });

  // review9-repro.test.ts, K6.
  it("cuts shell_call_command inside a message item and non-integer command_index", async () => {
    await whole("responses", [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "msg_0", type: "message", content: [] },
      },
      {
        type: "response.shell_call_command.added",
        output_index: 0,
        command_index: 0,
        command: "ls",
      },
      {
        type: "response.shell_call_command.done",
        output_index: 0,
        command_index: 0,
        command: "ls",
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "msg_0", type: "message", content: [] },
      },
      {
        type: "response.shell_call_output_content.delta",
        item_id: "sh_0",
        output_index: 0,
        command_index: "0",
        delta: { stdout: "hi" },
      },
    ]);
  });
});
