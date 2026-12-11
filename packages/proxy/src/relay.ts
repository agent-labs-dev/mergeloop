// A provider's answer to a forwarded request, relayed to the CLI as it streams.
//
// What the answer is decides how it goes, never how a header spells it:
// - a 2xx answer is read as the stream every forwarded request asks for (`stream: true` is all a
//   recording showed). Its lines go through byte for byte, a line at a time, while each is a field
//   of a stream; anything else (a JSON body, a line of no field) is no stream, and the call is cut
//   with an error written here. An error frame in it is written here (`reduce.ts`). A line that
//   holds a whole secret, in any form, stops the stream there: no provider writes one;
// - any other answer is the provider's error, written here, and settled at nothing.
//
// The usage is held: Messages' `message_delta` events, cumulative, are held with everything after
// them until `message_stop`, then settled at their last counts; a Responses `response.completed`
// or `response.incomplete` is held until settled. The CLI gets them only once the settle commits.
// Whatever ends the call before (the CLI hanging up or never reading, the connection breaking, a
// line past `MAX_LINE`, no stream, no usable usage, the job ending) leaves the reservation in
// place, marked cut, and aborts the upstream call. A Worker evicted mid-call never gets here, and
// the reservation stands all the same.
//
// What the call was, for the refund (§5.3), is told the record once, before the CLI can act on it:
//
// | What the proxy saw                                              | The record says   |
// |-----------------------------------------------------------------|-------------------|
// | model output (any event but the stream's opening, or an error)  | model response, before that output is sent |
// | a 401, 402, 403, 429 or 5xx                                     | refusal           |
// | any other non-2xx                                               | neither           |
// | before any output: an error frame naming a refusal              | refusal           |
// | before any output: another error frame                          | neither           |
// | before any output: the stream broken, empty, ended, or no stream | refusal          |
// | before any output: the CLI hanging up, or the job ending        | neither           |
//
// Every write to the record is awaited, and the caller hands each to the platform's own keeping
// (the Worker's `waitUntil`) so none is lost when the response ends.
import * as Redacted from "effect/Redacted";
import type { Api, Grant } from "./grant.ts";
import { type Json, parse } from "./json.ts";
import { messagesUsage, responsesUsage, settle } from "./meter.ts";
import {
  holdsSecret,
  MAX_ERROR,
  reduceError,
  reduceFrame,
  refusingFrame,
  refusingStatus,
  responseHeaders,
} from "./reduce.ts";

/** The longest line a stream may send, and the most of a stream held at once. */
export const MAX_LINE = 1024 * 1024;

/** What a generation request was, for the refund: answered by the model, refused, or neither. */
export type Outcome = "model-response" | "refusal" | "other";

/** The job record, as the relay tells it how a call ended. Each call gets one settle or one cut. */
export interface Ledger {
  /** Commits what the call cost, in the job's unit; the held usage waits for it. */
  readonly settle: (amount: number) => Promise<void>;
  /** The call ended before its usage: the reservation stays, spent. */
  readonly cut: () => Promise<void>;
  /** What the call was; told once. */
  readonly answered: (outcome: Outcome) => Promise<void>;
}

export interface Call {
  readonly api: Api;
  readonly grant: Grant;
  /** The job's token, which never comes back either. */
  readonly token: string;
  readonly ledger: Ledger;
  /** Aborts the upstream call. */
  readonly abort: () => void;
  /** Whether the proxy ended the call itself, for the job's end or its deadline. */
  readonly endedByJob: () => boolean;
}

/** Everything that must never reach the CLI. */
const secretsOf = (grant: Grant, token: string): ReadonlyArray<string> =>
  grant.credential.kind === "apiKey"
    ? [token, Redacted.value(grant.credential.key)]
    : [token, Redacted.value(grant.credential.accessToken), grant.credential.accountId];

/** The events that open a stream: no model output yet. */
const OPENING: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["message_start", "ping"]),
  responses: new Set(["response.created", "response.in_progress", "response.queued"]),
};
const ERRORS: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["error"]),
  responses: new Set(["error", "response.failed"]),
};
/** Where the usage is: held from the first of these, settled at the end of `SETTLED`'s. */
const USAGE: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["message_delta"]),
  responses: new Set(["response.completed", "response.incomplete"]),
};
const SETTLED: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["message_stop"]),
  responses: new Set(["response.completed", "response.incomplete"]),
};

type Obj = { readonly [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v);
const counts = (o: Json | undefined, k: string): boolean =>
  isObj(o) && typeof o[k] === "number" && Number.isSafeInteger(o[k]) && (o[k] as number) >= 0;
const value = (text: string): Json | undefined => {
  const r = parse(new TextEncoder().encode(text));
  return "value" in r ? r.value : undefined;
};

/** What a call cost, from the usage the provider reported, or none when it names no input or output. */
const cost = (
  call: Call,
  start: Json | undefined,
  usages: ReadonlyArray<Json>,
): number | undefined => {
  if (call.api === "messages") {
    const deltas = usages.map((d) => (isObj(d) ? (d.usage ?? null) : null));
    const output = deltas.some((d) => counts(d, "output_tokens"));
    const input = [start, ...deltas].some((d) => counts(d ?? null, "input_tokens"));
    return output && input
      ? settle(call.grant, messagesUsage(start ?? null, ...deltas))
      : undefined;
  }
  const final = usages.at(-1);
  const usage = isObj(final) && isObj(final.response) ? final.response.usage : undefined;
  return counts(usage, "input_tokens") && counts(usage, "output_tokens")
    ? settle(call.grant, responsesUsage(usage ?? null))
    : undefined;
};

/** `body` read whole, or none when it passes `max` or breaks: then the upstream is let go. */
const readUpTo = async (
  body: ReadableStream<Uint8Array> | null,
  max: number,
  abort: () => void,
): Promise<Uint8Array | undefined> => {
  if (body === null) return new Uint8Array();
  const reader = body.getReader();
  const parts: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        abort();
        await reader.cancel().catch(() => {});
        return undefined;
      }
      parts.push(value);
    }
  } catch {
    abort();
    return undefined;
  }
  return concat(parts);
};

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (parts.length === 1) return parts[0] as Uint8Array;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** A line's text, without its ending. */
const content = (line: Uint8Array): string => decoder.decode(line).replace(/\r?\n$/, "");

/** An SSE field's value: `name:` then one optional space. */
const field = (text: string, name: string): string | undefined =>
  text.startsWith(`${name}:`) ? text.slice(name.length + 1).replace(/^ /, "") : undefined;

/** Whether a line is one a stream has: a field, a comment, or the blank that ends an event. */
const streamLine = (text: string): boolean =>
  text === "" || text.startsWith(":") || /^(event|data|id|retry)(:|$)/.test(text);

/** Why a stream was stopped: it is cut, and the CLI's stream errors. */
class Stop extends Error {
  /** Whether the provider stopped it (no stream), not this proxy's own limits. */
  readonly byProvider: boolean;
  constructor(byProvider = false) {
    super("the stream was stopped");
    this.byProvider = byProvider;
  }
}

/** Every string a JSON value holds, by the name of the field it is under (`""` in an array). */
function* strings(v: Json, key = ""): Generator<[string, string]> {
  if (typeof v === "string") yield [key, v];
  else if (Array.isArray(v)) for (const x of v) yield* strings(x as Json);
  else if (v !== null && typeof v === "object")
    for (const [k, x] of Object.entries(v)) yield* strings(x as Json, k);
}

/** The most field names whose text is followed across a stream. */
const FIELDS = 64;

/** The provider's answer to `call`, as the CLI gets it. */
export const relay = async (call: Call, upstream: Response): Promise<Response> => {
  const secrets = secretsOf(call.grant, call.token);
  const headers = responseHeaders(upstream.headers, secrets);
  let ended = false;
  /** The record's one settle or cut; false when the settle failed (then it is cut). */
  const end = async (amount: number | undefined): Promise<boolean> => {
    if (ended) return true;
    ended = true;
    if (amount === undefined) {
      await call.ledger.cut();
      return false;
    }
    try {
      await call.ledger.settle(amount);
      return true;
    } catch {
      await call.ledger.cut();
      return false;
    }
  };
  let told = false;
  const tell = async (outcome: Outcome) => {
    if (told) return;
    told = true;
    await call.ledger.answered(outcome);
  };
  const written = async (status: number, raw: Uint8Array | undefined) => {
    headers.set("content-type", "application/json");
    if (status === 401 || status === 403) headers.set("x-should-retry", "false");
    // Only an error status carries a body: any other (a 204, a 304) is answered as a 502.
    const shown = status >= 400 && status <= 599 ? status : 502;
    return new Response(reduceError(call.api, shown, raw, secrets, call.grant.model), {
      status: shown,
      headers,
    });
  };

  if (upstream.status < 200 || upstream.status > 299) {
    const raw = await readUpTo(upstream.body, MAX_ERROR, call.abort);
    await end(0);
    await tell(refusingStatus(upstream.status) ? "refusal" : "other");
    return written(upstream.status, raw);
  }
  if (upstream.body === null) {
    await end(undefined);
    await tell("refusal");
    return written(502, undefined);
  }

  headers.set("content-type", "text/event-stream");
  const reader = upstream.body.getReader();
  let start: Json | undefined;
  let output = false;
  let refused = false;
  /** What the call was, had it ended now, by its own end or the provider's (else the CLI's). */
  const outcome = (byProvider: boolean): Outcome =>
    output ? "model-response" : refused || (byProvider && !call.endedByJob()) ? "refusal" : "other";
  // The line being read; the event being read (its kind once known, what of it is kept); and,
  // once the usage began, everything held until it is settled.
  let rest: Array<Uint8Array> = [];
  let restSize = 0;
  type Kind = "pass" | "start" | "usage" | "error";
  let event: {
    kind: Kind | undefined;
    type: string;
    lines: Array<Uint8Array>;
    data: Array<string>;
    /** Whether it is model output: any event but the stream's opening. */
    output: boolean;
  } = { kind: undefined, type: "", lines: [], data: [], output: false };
  let holding = false;
  const held: Array<Uint8Array> = [];
  let heldSize = 0;
  const usages: Array<Json> = [];
  let closed = false;
  // What the CLI will decode, followed across lines and events: for each field, the end of the
  // text sent under it (a model's text comes in pieces), long enough to hold any secret's form.
  const tail = 3 * Math.max(0, ...secrets.map((x) => x.length)) + 8;
  const followed = new Map<string, string>();
  const scan = (text: string) => {
    if (holdsSecret(text, secrets)) throw new Stop();
    const data = field(text, "data");
    const v = data === undefined ? undefined : value(data);
    if (v === undefined) return;
    for (const [k, piece] of strings(v)) {
      const joined = (followed.get(k) ?? "") + piece;
      if (holdsSecret(joined, secrets)) throw new Stop();
      followed.delete(k);
      followed.set(k, joined.slice(-tail));
      if (followed.size > FIELDS) followed.delete(followed.keys().next().value as string);
    }
  };
  // The first output is told the record before the CLI can read it.
  const first = async () => {
    if (output) return;
    output = true;
    await tell("model-response");
  };

  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const out: Array<Uint8Array> = [];
        const emit = () => {
          if (out.length > 0 && !closed) controller.enqueue(concat(out.splice(0)));
        };
        const keep = (line: Uint8Array) => {
          heldSize += line.length;
          if (heldSize > MAX_LINE) throw new Stop();
          held.push(line);
        };
        const put = (bytes: Uint8Array) => (holding ? keep(bytes) : out.push(bytes));
        // A line sent as it came: never one that, with what was sent before it, holds a whole
        // secret. The first line of model output's data is told the record before it goes.
        const send = async (line: Uint8Array, output: boolean) => {
          const text = content(line);
          scan(text);
          if (output && field(text, "data") !== undefined) await first();
          put(line);
        };
        const onLine = async (line: Uint8Array) => {
          const text = content(line);
          if (!streamLine(text)) throw new Stop(true);
          if (text === "") {
            const { kind, type, lines, output } = event;
            const data = event.data.join("\n");
            event = { kind: undefined, type: "", lines: [], data: [], output: false };
            // An event with no type, or none ended, goes nowhere: no CLI acts on it.
            if (kind === undefined) return;
            if (kind === "error") {
              const v = value(data);
              if (!output) refused ||= v !== undefined && refusingFrame(v);
              if (!output) await tell(refused ? "refusal" : "other");
              put(
                encoder.encode(
                  `event: ${type}\ndata: ${reduceFrame(call.api, type, v, secrets, call.grant.model)}\n\n`,
                ),
              );
              return;
            }
            if (kind === "start") {
              const v = value(data);
              start = isObj(v) && isObj(v.message) ? v.message.usage : undefined;
            }
            if (kind === "usage") usages.push(value(data) ?? null);
            for (const l of lines) await send(l, output);
            await send(line, output);
            if (SETTLED[call.api].has(type) && holding) {
              emit();
              holding = false;
              const settled = await end(cost(call, start, usages));
              // The usage reaches the CLI only once its settle has committed.
              if (!settled) throw new Stop();
              out.push(...held.splice(0));
              heldSize = 0;
            }
            return;
          }
          const data = field(text, "data");
          if (data !== undefined) {
            event.data.push(data);
            if (event.data.reduce((n, d) => n + d.length, 0) > MAX_LINE) throw new Stop();
          }
          if (event.kind !== undefined) {
            if (event.kind === "error") return;
            return send(line, event.output);
          }
          event.lines.push(line);
          const named = field(text, "event");
          const v = named === undefined && data !== undefined ? value(data) : undefined;
          const type = named ?? (isObj(v) && typeof v.type === "string" ? v.type : undefined);
          if (type === undefined) return;
          event.type = type;
          if (ERRORS[call.api].has(type)) {
            event.kind = "error";
            event.lines = [];
            return;
          }
          event.output = !OPENING[call.api].has(type);
          event.kind = USAGE[call.api].has(type)
            ? "usage"
            : type === "message_start"
              ? "start"
              : "pass";
          if (event.kind === "usage") holding = true;
          for (const l of event.lines.splice(0)) await send(l, event.output);
        };
        const stop = async (how: "close" | "error", byProvider: boolean) => {
          await end(undefined);
          await tell(outcome(byProvider));
          if (closed) return;
          closed = true;
          if (how === "close") controller.close();
          else controller.error(new Error("the provider's stream was cut"));
        };
        try {
          while (out.length === 0 && !closed) {
            const { done, value: chunk } = await reader.read();
            // Whatever of an event or line is left unended is dropped: no CLI acts on it.
            // A line left unended is no stream's; an event left unended is dropped.
            if (done) return rest.length > 0 ? stop("error", true) : stop("close", true);
            let from = 0;
            for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
              const piece = chunk.subarray(from, nl + 1);
              from = nl + 1;
              if (restSize + piece.length > MAX_LINE + 2) throw new Stop();
              const line = rest.length === 0 ? piece : concat([...rest, piece]);
              rest = [];
              restSize = 0;
              await onLine(line);
            }
            const tail = chunk.subarray(from);
            restSize += tail.length;
            if (restSize > MAX_LINE) throw new Stop();
            if (tail.length > 0) rest.push(tail.slice());
          }
          emit();
        } catch (e) {
          call.abort();
          await reader.cancel().catch(() => {});
          // A cut for this proxy's own limits is neither the model's answer nor a refusal; a
          // broken read or no stream is the provider's.
          await stop("error", e instanceof Stop ? e.byProvider : true);
        }
      },
      async cancel() {
        closed = true;
        call.abort();
        await end(undefined);
        await tell(outcome(false));
        await reader.cancel().catch(() => {});
      },
    }),
    { status: 200, headers },
  );
};
