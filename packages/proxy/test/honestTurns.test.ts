// Every recorded answer relayed unchanged, and honest turns of every shape read through to their end.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { MessagesReply, ResponsesReply } from "../record/fake.ts";
import type { Api, Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { capture, drain, str, text, unkind } from "./upstream.ts";

/** Every kind of answer the recordings script the fake with (`record/runs.ts`). */
const REPLIES: {
  readonly messages: ReadonlyArray<MessagesReply>;
  readonly responses: ReadonlyArray<ResponsesReply>;
} = {
  messages: [
    { text: "Done." },
    { text: "Done.", thinking: "signed" },
    { text: "Done.", thinking: "redacted" },
    { text: "Done.", edits: true },
    { tool: "Bash", input: { command: "ls", description: "list" } },
    {
      tool: "Edit",
      input: { file_path: "a.ts", old_string: "a", new_string: "b" },
      thinking: "signed",
    },
    { streamError: "overloaded_error" },
  ],
  responses: [
    { text: "Done." },
    { text: "Done.", reasoning: true },
    { exec: "ls", reasoning: true, say: "Looking." },
    { call: "shell", args: { command: ["ls"] }, say: "Listing." },
    { failed: "server_error", message: "x" },
  ],
};

const call = (api: Api): Call => {
  const grant: Grant = {
    provider: api === "messages" ? "anthropic" : "openai",
    model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
    credential: { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0shape") },
  };
  const ledger: Ledger = { settle: async () => {}, cut: async () => {}, answered: async () => {} };
  return {
    api,
    grant,
    token: "job_shape",
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
};

describe("every recorded answer is relayed unchanged", () => {
  for (const api of ["messages", "responses"] as const)
    it(`every event the ${api} recordings answer with reaches the CLI as it came`, async () => {
      let seen = 0;
      for (const reply of REPLIES[api]) {
        const c = await capture(api, reply, api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol");
        if (c.status !== 200) continue;
        const events = (bytes: Uint8Array) =>
          str(bytes)
            .split("\n\n")
            .map((b) => b.split("\n").find((l) => l.startsWith("data: ")))
            .filter((d) => d !== undefined)
            .map((d) => JSON.parse(d.slice(6)) as { type: string });
        const sent = events(c.bytes);
        const res = await relay(call(api), unkind(c, { chunk: 1 << 30 }).response);
        const got = events((await drain(res)).bytes);
        // Errors are built by the relay, never relayed: what comes before them is.
        const end = sent.findIndex((v) => v.type === "error" || v.type === "response.failed");
        expect(end === -1 ? got : got.slice(0, end)).toEqual(
          end === -1 ? sent : sent.slice(0, end),
        );
        seen += sent.length;
      }
      expect(seen).toBeGreaterThan(10);
    });
});

const ended = async (api: Api, events: ReadonlyArray<string>) =>
  (
    await drain(
      await relay(
        call(api),
        unkind({ status: 200, headers: {}, bytes: text(`${events.join("\n\n")}\n\n`) }).response,
      ),
    )
  ).ended;
const ev = (v: Record<string, unknown>) => `event: ${v.type as string}\ndata: ${JSON.stringify(v)}`;
const MS = ev({
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [],
    model: "claude-opus-5-5",
    usage: { input_tokens: 10, output_tokens: 1 },
  },
});
const ME = [
  ev({
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 5 },
  }),
  ev({ type: "message_stop" }),
];
const RS = ev({
  type: "response.created",
  sequence_number: 0,
  response: { id: "resp_1", object: "response", status: "in_progress" },
});
const RE = [
  ev({
    type: "response.completed",
    sequence_number: 1,
    response: {
      id: "resp_1",
      object: "response",
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }),
];

/** A Messages tool block at `i`: started, its input in three pieces, stopped. */
const tool = (i: number) => {
  const input = JSON.stringify({ command: `echo "step ${i}"\nls`, description: `step ${i}` });
  return [
    ev({
      type: "content_block_start",
      index: i,
      content_block: { type: "tool_use", id: `toolu_${i}`, name: "Bash", input: {} },
    }),
    ...[input.slice(0, 7), input.slice(7, 20), input.slice(20)].map((p) =>
      ev({
        type: "content_block_delta",
        index: i,
        delta: { type: "input_json_delta", partial_json: p },
      }),
    ),
    ev({ type: "content_block_stop", index: i }),
  ];
};
const thinking = (i: number) => [
  ev({
    type: "content_block_start",
    index: i,
    content_block: { type: "thinking", thinking: "", signature: "" },
  }),
  ev({
    type: "content_block_delta",
    index: i,
    delta: { type: "thinking_delta", thinking: `think ${i}` },
  }),
  ev({
    type: "content_block_delta",
    index: i,
    delta: { type: "signature_delta", signature: `sig${i}` },
  }),
  ev({ type: "content_block_stop", index: i }),
];
/** A Responses function call `i`: added, its arguments in pieces each with its obfuscation, done. */
const call_ = (i: number) => {
  const args = JSON.stringify({ cmd: `ls ${i}` });
  const item = {
    type: "function_call",
    id: `fc_${i}`,
    call_id: `call_${i}`,
    name: "exec_command",
    arguments: "",
    status: "in_progress",
  };
  return [
    ev({ type: "response.output_item.added", sequence_number: 1, output_index: i, item }),
    ...[args.slice(0, 5), args.slice(5)].map((d) =>
      ev({
        type: "response.function_call_arguments.delta",
        sequence_number: 1,
        item_id: `fc_${i}`,
        output_index: i,
        delta: d,
        obfuscation: "pad",
      }),
    ),
    ev({
      type: "response.function_call_arguments.done",
      sequence_number: 1,
      item_id: `fc_${i}`,
      output_index: i,
      arguments: args,
    }),
    ev({
      type: "response.output_item.done",
      sequence_number: 1,
      output_index: i,
      item: { ...item, arguments: args, status: "completed" },
    }),
  ];
};

describe("honest turns, of every shape, are read to their end (review 6, H4)", () => {
  // Well past what the reviewer measured: 127 tool calls, 64 parallel calls, 43 interleaved blocks.
  it("a thousand tool calls one after another", async () => {
    expect(
      await ended("messages", [
        MS,
        ...Array.from({ length: 1_000 }, (_, i) => tool(i)).flat(),
        ...ME,
      ]),
    ).toBe("close");
  });
  it("five hundred thinking and tool blocks, interleaved", async () => {
    expect(
      await ended("messages", [
        MS,
        ...Array.from({ length: 500 }, (_, i) => [...thinking(2 * i), ...tool(2 * i + 1)]).flat(),
        ...ME,
      ]),
    ).toBe("close");
  });
  it("five hundred Responses calls, each with its obfuscation", async () => {
    expect(
      await ended("responses", [
        RS,
        ...Array.from({ length: 500 }, (_, i) => call_(i)).flat(),
        ...RE,
      ]),
    ).toBe("close");
  });
  it("ten thousand blocks one after another are read: no count of blocks cuts a turn (review 7, I6)", async () => {
    const blocks = Array.from({ length: 10_000 }, (_, i) => [
      ev({
        type: "content_block_start",
        index: i,
        content_block: { type: "tool_use", id: `toolu_${i}`, name: "Bash", input: {} },
      }),
      ev({
        type: "content_block_delta",
        index: i,
        delta: { type: "input_json_delta", partial_json: "{" },
      }),
      ev({ type: "content_block_stop", index: i }),
    ]).flat();
    expect(await ended("messages", [MS, ...blocks, ...ME])).toBe("close");
  });
});
