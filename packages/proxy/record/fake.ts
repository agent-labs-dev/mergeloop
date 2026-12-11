// A local fake of both model APIs, at the paths the proxy serves them on: the Messages API under
// `/anthropic`, the Responses API under `/openai/v1`. Scripted per run, it answers each generation
// request with the next reply, and keeps every request whole: method, path, headers and body bytes.
// It is what `record.ts` runs the pinned CLIs against. No provider is ever called.
//
// What its answers carry is what a later request echoes back, so the recording has every shape a
// turn after the first can send: thinking with its signature, redacted thinking, context edits, a
// tool result with an image, Responses reasoning with encrypted content, and retries after a 429,
// a 529 or an error inside a stream.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** One request as it reached the fake. */
export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** A Messages API answer. */
export type MessagesReply =
  | { readonly text: string; readonly thinking?: "signed" | "redacted"; readonly edits?: true }
  | {
      readonly tool: string;
      readonly input: Record<string, unknown>;
      readonly thinking?: "signed" | "redacted";
    }
  | { readonly status: number; readonly error: string; readonly message: string }
  /** A 200 stream that breaks with an `event: error` frame. */
  | { readonly streamError: string };

/** A Responses API answer. */
export type ResponsesReply =
  | { readonly text: string; readonly reasoning?: true }
  /**
   * A call of Codex's `exec` tool, which runs `code` with its tools in scope; `say` is a message
   * the model writes before it, as Codex's prompt asks for.
   */
  | { readonly exec: string; readonly reasoning?: true; readonly say?: string }
  /** A call of a function tool by name. */
  | { readonly call: string; readonly args: Record<string, unknown>; readonly say?: string }
  | { readonly status: number; readonly message: string; readonly code?: string }
  | { readonly failed: string; readonly message: string };

const json = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

const sse = (res: ServerResponse, events: ReadonlyArray<Record<string, unknown>>) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};

const messagesUsage = {
  input_tokens: 1200,
  output_tokens: 40,
  cache_creation_input_tokens: 300,
  cache_read_input_tokens: 4000,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 300 },
};

/** A thinking block's events at `index`: signed, or redacted. */
const thinkingBlock = (index: number, kind: "signed" | "redacted") =>
  kind === "signed"
    ? [
        {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: "Both sides rename the same function." },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: "EqQBCkgIARABGAIiQL2s9zFAKE0signature" },
        },
        { type: "content_block_stop", index },
      ]
    : [
        {
          type: "content_block_start",
          index,
          content_block: { type: "redacted_thinking", data: "EmwKAhgBEgy3FAKE0redacted0data" },
        },
        { type: "content_block_stop", index },
      ];

const messages = (res: ServerResponse, reply: MessagesReply, n: number, model: string) => {
  if ("status" in reply) {
    return json(
      res,
      reply.status,
      { type: "error", error: { type: reply.error, message: reply.message } },
      // So the CLI retries at once: the recording wants its retry, not its wait.
      { "retry-after": "0" },
    );
  }
  const message = {
    id: `msg_${n}`,
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { ...messagesUsage, output_tokens: 1 },
  };
  if ("streamError" in reply) {
    return sse(res, [
      { type: "message_start", message },
      { type: "error", error: { type: reply.streamError, message: "Overloaded" } },
    ]);
  }
  const head = reply.thinking === undefined ? [] : thinkingBlock(0, reply.thinking);
  const at = head.length === 0 ? 0 : 1;
  const body =
    "text" in reply
      ? [
          { type: "content_block_start", index: at, content_block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: at,
            delta: { type: "text_delta", text: reply.text },
          },
          { type: "content_block_stop", index: at },
        ]
      : [
          {
            type: "content_block_start",
            index: at,
            content_block: { type: "tool_use", id: `toolu_${n}`, name: reply.tool, input: {} },
          },
          {
            type: "content_block_delta",
            index: at,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
          },
          { type: "content_block_stop", index: at },
        ];
  const edits =
    "text" in reply && reply.edits === true
      ? {
          context_management: {
            applied_edits: [
              { type: "clear_tool_uses_20250919", cleared_tool_uses: 1, cleared_input_tokens: 120 },
            ],
          },
        }
      : {};
  sse(res, [
    { type: "message_start", message },
    ...head,
    ...body,
    {
      type: "message_delta",
      delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use", stop_sequence: null },
      usage: messagesUsage,
      ...edits,
    },
    { type: "message_stop" },
  ]);
};

const responsesUsage = {
  input_tokens: 5200,
  input_tokens_details: { cached_tokens: 4000 },
  output_tokens: 60,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 5260,
};

const responses = (res: ServerResponse, reply: ResponsesReply, n: number, model: string) => {
  if ("status" in reply) {
    return json(
      res,
      reply.status,
      {
        error: { message: reply.message, type: "invalid_request_error", code: reply.code ?? null },
      },
      { "retry-after": "0" },
    );
  }
  const response = {
    id: `resp_${n}`,
    object: "response",
    model,
    status: "in_progress",
    output: [],
  };
  if ("failed" in reply) {
    return sse(res, [
      { type: "response.created", response },
      {
        type: "response.failed",
        response: {
          ...response,
          status: "failed",
          error: { code: reply.failed, message: reply.message },
        },
      },
    ]);
  }
  const reasoning =
    "reasoning" in reply && reply.reasoning === true
      ? [
          {
            type: "reasoning",
            id: `rs_${n}`,
            summary: [{ type: "summary_text", text: "Both sides rename it." }],
            encrypted_content: "gAAAAABFAKE0encrypted0reasoning0content",
          },
        ]
      : [];
  const item =
    "text" in reply
      ? {
          type: "message",
          id: `msg_${n}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply.text, annotations: [] }],
        }
      : "exec" in reply
        ? {
            type: "custom_tool_call",
            id: `ctc_${n}`,
            call_id: `call_${n}`,
            name: "exec",
            input: reply.exec,
            status: "completed",
          }
        : {
            type: "function_call",
            id: `fc_${n}`,
            call_id: `call_${n}`,
            name: reply.call,
            arguments: JSON.stringify(reply.args),
            status: "completed",
          };
  const said =
    "say" in reply && reply.say !== undefined
      ? [
          {
            type: "message",
            id: `msg_said_${n}`,
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: reply.say, annotations: [] }],
          },
        ]
      : [];
  const output = [...reasoning, ...said, item];
  sse(res, [
    { type: "response.created", response },
    ...output.flatMap((it, i) => [
      { type: "response.output_item.added", output_index: i, item: it },
      { type: "response.output_item.done", output_index: i, item: it },
    ]),
    {
      type: "response.completed",
      response: { ...response, status: "completed", output, usage: responsesUsage },
    },
  ]);
};

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });

/** The fake, answering `script`'s replies in order to the generation requests it gets. */
export const serve = async (
  script: {
    readonly messages?: ReadonlyArray<MessagesReply>;
    readonly responses?: ReadonlyArray<ResponsesReply>;
  },
  model: string,
) => {
  const seen: Array<Seen> = [];
  let m = 0;
  let r = 0;
  const server = createServer(async (req, res) => {
    const body = await read(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k] = String(v);
    const path = req.url ?? "/";
    seen.push({ method: req.method ?? "", path, headers, body });
    const route = path.split("?")[0];
    if (route === "/anthropic/v1/messages/count_tokens")
      return json(res, 200, { input_tokens: 5200 });
    if (route === "/anthropic/v1/messages") {
      const reply = script.messages?.[m] ?? { text: "Done." };
      m++;
      return messages(res, reply, m, model);
    }
    if (route === "/openai/v1/responses") {
      const reply = script.responses?.[r] ?? { text: "Done." };
      r++;
      return responses(res, reply, r, model);
    }
    if (route === "/anthropic/api/hello") {
      res.writeHead(200);
      return res.end();
    }
    json(res, 404, { error: { message: `the fake has no ${req.method} ${route}` } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};
