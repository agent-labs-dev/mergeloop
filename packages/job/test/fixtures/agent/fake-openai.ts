// A local fake of the Responses API, scripted per run: what `record-codex.ts` records against,
// and what the pinned-CLI test runs against. No provider is ever called.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const MODEL = "gpt-6.1-sol";

export type Reply =
  | { readonly text: string }
  /** A call of Codex's `exec` tool, which runs `code` with its tools in scope. */
  | { readonly exec: string }
  | { readonly failed: string; readonly message: string }
  | {
      readonly status: number;
      readonly message: string;
      readonly code?: string;
      /** The error's `type`; a ChatGPT plan's usage limit is `usage_limit_reached`. */
      readonly type?: string;
    };

/** What the fake answers each request of a run, in order. */
export const SCENARIOS: Record<string, ReadonlyArray<Reply>> = {
  answer: [{ text: "Resolved the conflict in src/a.ts." }],
  "gave-up": [
    { text: "Both sides rename it.\nMERGEPATROL_GIVE_UP: both sides rename the function" },
  ],
  "tool-then-answer": [
    { exec: 'await tools.exec_command({ cmd: "echo checked" });' },
    { text: "Checked: done." },
  ],
  "quota-refused": [{ failed: "insufficient_quota", message: "You exceeded your current quota." }],
  "key-refused": [{ status: 401, message: "Incorrect API key provided.", code: "invalid_api_key" }],
  "rate-limited": [{ status: 429, message: "Rate limit reached.", code: "rate_limit_exceeded" }],
  outage: [{ status: 500, message: "The server had an error." }],
  "request-refused": [
    { status: 400, message: "Invalid 'input': too long.", code: "invalid_request" },
  ],
  "payment-required": [{ status: 402, message: "Payment required." }],
  forbidden: [{ status: 403, message: "Country, region, or territory not supported" }],
  "bad-gateway": [{ status: 502, message: "Bad gateway." }],
  unavailable: [{ status: 503, message: "The engine is currently overloaded." }],
  "gateway-timeout": [{ status: 504, message: "Gateway timeout." }],
  overloaded: [{ status: 529, message: "Overloaded." }],
  "usage-limit": [
    { status: 429, message: "The usage limit has been reached", type: "usage_limit_reached" },
  ],
  "rate-limited-stream": [{ failed: "rate_limit_exceeded", message: "Rate limit exceeded." }],
  "stream-failed": [{ failed: "server_error", message: "An error occurred." }],
  "not-found": [{ status: 404, message: "Not found." }],
  "work-then-unavailable": [
    { exec: 'await tools.exec_command({ cmd: "echo checked" });' },
    { status: 503, message: "The engine is currently overloaded." },
  ],
  "work-then-usage-limit": [
    { exec: 'await tools.exec_command({ cmd: "echo checked" });' },
    { status: 429, message: "The usage limit has been reached", type: "usage_limit_reached" },
  ],
};

const usage = {
  input_tokens: 5200,
  input_tokens_details: { cached_tokens: 4000 },
  output_tokens: 60,
  output_tokens_details: { reasoning_tokens: 20 },
  total_tokens: 5260,
};

const sse = (res: ServerResponse, events: ReadonlyArray<Record<string, unknown>>) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};

const answer = (res: ServerResponse, reply: Reply, n: number) => {
  if ("status" in reply) {
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          message: reply.message,
          type: reply.type ?? "invalid_request_error",
          code: reply.code ?? null,
        },
      }),
    );
    return;
  }
  const response = {
    id: `resp_${n}`,
    object: "response",
    model: MODEL,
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
  const item =
    "text" in reply
      ? {
          type: "message",
          id: `msg_${n}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply.text, annotations: [] }],
        }
      : {
          type: "custom_tool_call",
          id: `ctc_${n}`,
          call_id: `call_${n}`,
          name: "exec",
          input: reply.exec,
          status: "completed",
        };
  sse(res, [
    { type: "response.created", response },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress" },
    },
    ...("text" in reply
      ? [
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            item_id: item.id,
            delta: reply.text,
          },
        ]
      : []),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: { ...response, status: "completed", output: [item], usage },
    },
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

/** Serves `replies` in order to a run's requests; says what it was asked. */
export const serve = async (replies: ReadonlyArray<Reply>) => {
  let n = 0;
  const seen: Array<string> = [];
  /** Each request's body, to see the prompt reached the model. */
  const bodies: Array<string> = [];
  const server = createServer(async (req, res) => {
    bodies.push(await body(req));
    seen.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && req.url?.endsWith("/responses")) {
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
    url: `http://127.0.0.1:${port}/v1`,
    seen,
    bodies,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
};
