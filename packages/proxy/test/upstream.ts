// An unkind upstream for the relay's tests: it replays what the recorder's fake really streams,
// but in any chunking, cut at any byte, with an error instead of an end, slowly, and with the
// credential it was sent echoed in its headers and errors.
import { type MessagesReply, type ResponsesReply, serve } from "../record/fake.ts";
import type { Api } from "../src/grant.ts";

/** What the fake answers `reply` with on `api`: status, headers, the body's bytes. */
export interface Captured {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array;
}

/** The fake's real answer to one request on `api`, as it came over the wire. */
export const capture = async (
  api: Api,
  reply: MessagesReply | ResponsesReply,
  model: string,
): Promise<Captured> => {
  const fake = await serve(
    api === "messages"
      ? { messages: [reply as MessagesReply] }
      : { responses: [reply as ResponsesReply] },
    model,
  );
  try {
    const path = api === "messages" ? "/anthropic/v1/messages" : "/openai/v1/responses";
    const res = await fetch(fake.url + path, { method: "POST", body: "{}" });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return { status: res.status, headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  } finally {
    await fake.close();
  }
};

export interface Unkind {
  /** Bytes per chunk; every byte its own chunk with 1. */
  readonly chunk?: number;
  /** Stop after this many bytes. */
  readonly cutAt?: number;
  /** How the stream stops at `cutAt`: an error (a broken connection) or a clean end. */
  readonly cutWith?: "error" | "end";
  /** Milliseconds before each chunk. */
  readonly delay?: number;
  /** Headers added to the answer. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** What the upstream saw happen to it. */
export interface Seen {
  pulled: number;
  cancelled: boolean;
}

/** `captured`, replayed unkindly, as the `Response` a `fetch` upstream would give. */
export const unkind = (
  captured: Pick<Captured, "status" | "headers" | "bytes">,
  how: Unkind = {},
): { response: Response; seen: Seen } => {
  const seen: Seen = { pulled: 0, cancelled: false };
  const end = Math.min(how.cutAt ?? captured.bytes.length, captured.bytes.length);
  const size = how.chunk ?? 64;
  let at = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (how.delay !== undefined) await new Promise((r) => setTimeout(r, how.delay));
        if (at >= end) {
          if (how.cutAt !== undefined && (how.cutWith ?? "error") === "error")
            controller.error(new Error("connection reset"));
          else controller.close();
          return;
        }
        const next = Math.min(at + size, end);
        controller.enqueue(captured.bytes.slice(at, next));
        seen.pulled += next - at;
        at = next;
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    response: new Response(body, {
      status: captured.status,
      headers: { ...captured.headers, ...how.headers },
    }),
    seen,
  };
};

export const text = (s: string) => new TextEncoder().encode(s);
export const str = (b: Uint8Array) => new TextDecoder().decode(b);

/** Everything a client reads from `res`, and how its stream ended. */
export const drain = async (
  res: Response,
): Promise<{ bytes: Uint8Array; ended: "close" | "error" }> => {
  const parts: Array<Uint8Array> = [];
  const reader = res.body?.getReader();
  if (reader === undefined) return { bytes: new Uint8Array(), ended: "close" };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch {
    return { bytes: concat(parts), ended: "error" };
  }
  return { bytes: concat(parts), ended: "close" };
};

export const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** Resolves once `holds` does, letting pending work run between checks: no time is waited on. */
export const until = async (holds: () => boolean) => {
  for (let i = 0; !holds(); i++) {
    if (i > 10_000) throw new Error("never reached");
    await new Promise((r) => setImmediate(r));
  }
};
