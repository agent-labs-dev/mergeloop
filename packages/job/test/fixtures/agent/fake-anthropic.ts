// A local fake of the Anthropic Messages API, scripted per run: what `record-claude.ts` records
// against, and what the pinned-CLI test runs against. No provider is ever called.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const MODEL = "claude-haiku-5-5";

export type Reply =
  | { readonly text: string }
  | { readonly tool: string; readonly input: Record<string, unknown> }
  | { readonly status: number; readonly error: string; readonly message: string };

/** What the fake answers each streamed request of a run, in order. */
export const SCENARIOS: Record<string, ReadonlyArray<Reply>> = {
  answer: [{ text: "Resolved the conflict in src/a.ts." }],
  "gave-up": [
    { text: "Both sides rename it.\nMERGEPATROL_GIVE_UP: both sides rename the function" },
  ],
  "tool-then-answer": [
    { tool: "Bash", input: { command: "echo checked" } },
    { text: "Checked: done." },
  ],
  "key-refused": [{ status: 401, error: "authentication_error", message: "invalid x-api-key" }],
  "request-refused": [
    { status: 400, error: "invalid_request_error", message: "prompt is too long" },
  ],
  "credit-refused": [
    {
      status: 400,
      error: "invalid_request_error",
      message: "Your credit balance is too low to access the Anthropic API.",
    },
  ],
  overloaded: [{ status: 529, error: "overloaded_error", message: "Overloaded" }],
};

const sse = (res: ServerResponse, events: ReadonlyArray<Record<string, unknown>>) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};

const usage = {
  input_tokens: 1200,
  output_tokens: 1,
  cache_creation_input_tokens: 300,
  cache_read_input_tokens: 4000,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 300 },
};

const answer = (res: ServerResponse, reply: Reply, n: number) => {
  if ("status" in reply) {
    // As the API answers: no header here tells the CLI whether to retry.
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ type: "error", error: { type: reply.error, message: reply.message } }),
    );
    return;
  }
  const block =
    "text" in reply
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: reply.text },
          },
        ]
      : [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: `toolu_${n}`, name: reply.tool, input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
          },
        ];
  sse(res, [
    {
      type: "message_start",
      message: {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    },
    ...block,
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 40 },
    },
    { type: "message_stop" },
  ]);
};

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
    });
    req.on("end", () => resolve(b));
  });

/** Serves `replies` in order to a run's streamed requests; says what it was asked. */
export const serve = async (replies: ReadonlyArray<Reply>) => {
  let n = 0;
  const seen: Array<string> = [];
  /** Each request's body, to see the prompt reached the model. */
  const bodies: Array<string> = [];
  const server = createServer(async (req, res) => {
    const b = await body(req);
    bodies.push(b);
    seen.push(`${req.method} ${req.url}`);
    if (
      req.method === "POST" &&
      req.url?.startsWith("/v1/messages") &&
      !req.url.includes("count_tokens")
    ) {
      if ((JSON.parse(b) as { stream?: boolean }).stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_x",
            type: "message",
            role: "assistant",
            model: MODEL,
            content: [{ type: "text", text: "x" }],
            stop_reason: "end_turn",
            usage,
          }),
        );
        return;
      }
      const reply = replies[Math.min(n, replies.length - 1)] as Reply;
      n++;
      return answer(res, reply, n);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    seen,
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};
