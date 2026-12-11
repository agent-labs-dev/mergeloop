// A provider's answer to a forwarded request, relayed to the CLI as it streams.
//
// What the answer is decides how it goes, never how a header spells it:
// - a 2xx answer is read as the stream every forwarded request asks for (`stream: true` is all a
//   recording showed), as the event-stream format defines it: whole events, their data's lines
//   joined, every line of an event counted against one bound (`MAX_LINE`). Each event goes through
//   byte for byte once it is whole; a line of no field is no stream, and the call is cut, as it is
//   for an event whose data does not read as JSON (`json.ts`), which is not sent. An error
//   frame is written here (`reduce.ts`). Before an event is sent, `scan.ts` checks that it does not
//   complete a credential or token in what the CLI will read: a second line, whose limits it states;
// - any other answer is the provider's error, written here, and settled at nothing.
//
// The usage is held: Messages' `message_delta` events, cumulative, are held with everything after
// them until `message_stop`, then settled at their last counts; a Responses `response.completed`
// or `response.incomplete` is held until settled. The CLI gets them only once the settle commits.
// Whatever ends the call before (the CLI hanging up or never reading, the connection breaking, an
// event past `MAX_LINE`, no stream, no usable usage, the job ending) leaves the reservation in
// place, marked cut, and aborts the upstream call. A Worker evicted mid-call never gets here, and
// the reservation stands all the same.
//
// What the call was, for the refund (§5.3), is told the record once, before the CLI can act on it:
//
// | What the proxy saw                                                    | The record says     |
// |-----------------------------------------------------------------------|---------------------|
// | model output sent to the CLI: the first event past the opening, sent  | model response      |
// |   whole (a held usage event counts once it is released), and handed   |   (before it goes)  |
// |   over: events read before a stop go first, the stop after them      |                     |
// | a 401, 402, 403, 429 or 5xx                                           | refusal             |
// | any other non-2xx                                                     | neither             |
// | before any output: an error frame naming a refusal                    | refusal             |
// | before any output: another error frame                                | neither             |
// | before any output: the stream broken, empty, ended, or no stream      | refusal             |
// | before any output: the CLI hanging up, or the job ending              | neither             |
// | before any output: a cut for this proxy's own limits (an event or a   | neither             |
// |   hold past `MAX_LINE`, a secret, a settle that failed)               |                     |
//
// Every write to the record is awaited, and the caller hands each to the platform's own keeping
// (the Worker's `waitUntil`) so none is lost when the response ends.
import * as Redacted from "effect/Redacted";
import type { Api, Grant } from "./grant.ts";
import { type Json, parse } from "./json.ts";
import { messagesUsage, type Reservation, responsesUsage, settle } from "./meter.ts";
import {
  MAX_ERROR,
  reduceError,
  reduceFrame,
  refusingFrame,
  refusingStatus,
  responseHeaders,
} from "./reduce.ts";
import { SecretScan } from "./scan.ts";

/** The most one event may be, every line of it counted, and the most of a stream held at once. */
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
  /**
   * The cache writes this call's reservation read from its request (`reserve`): what a cache write
   * its stream names by no TTL is priced at (`messagesUsage`).
   */
  readonly writes: Reservation["writes"];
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
      ? settle(call.grant, messagesUsage(call.writes, start ?? null, ...deltas))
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

/**
 * One line of the stream, as this proxy reads it and as any reader of the event-stream format
 * would: or none, when the two could read it differently, and then it is not sent. A line ends at
 * a line feed, with a carriage return before it or not; a carriage return anywhere else would end a
 * line for another reader and not for this one. A field is `event`, `data`, `id` or `retry`, its
 * name followed by a colon (a bare name is a field to another reader); its value is what follows,
 * less one space. A comment begins with a colon; a blank line ends an event.
 */
type Line =
  | { readonly kind: "blank" }
  | { readonly kind: "comment" }
  | {
      readonly kind: "field";
      readonly name: "event" | "data" | "id" | "retry";
      readonly value: string;
    };
const readLine = (line: Uint8Array): Line | undefined => {
  const text = decoder.decode(line).replace(/\r?\n$/, "");
  if (text.includes("\r")) return undefined;
  if (text === "") return { kind: "blank" };
  if (text.startsWith(":")) return { kind: "comment" };
  const m = /^(event|data|id|retry):( ?)(.*)$/s.exec(text);
  if (m === null) return undefined;
  return { kind: "field", name: m[1] as "event" | "data" | "id" | "retry", value: m[3] as string };
};

/**
 * What kind of event it is: its `event:` name and its data's `type`, which the CLIs read (Claude
 * Code the one, Codex the other). Every provider names both alike; an event naming two kinds is
 * none, and is not sent (`Mismatch`). Neither named: it goes nowhere.
 */
const MISMATCH = Symbol("an event of two kinds");

/**
 * Which content block an event's data belongs to, as a CLI joins a tool's partial input: its kind,
 * and its block's `index` (Messages) or its item's `item_id` (Responses).
 */
const blockOf = (type: string, v: Json | undefined): string => {
  const at = (k: string) => (isObj(v) && v[k] !== undefined ? JSON.stringify(v[k]) : "");
  return `${type}\u0000${at("index")}\u0000${at("item_id")}`;
};
const kindOf = (
  name: string | undefined,
  v: Json | undefined,
): string | undefined | typeof MISMATCH => {
  const typed = isObj(v) && typeof v.type === "string" ? v.type : undefined;
  if (name !== undefined && typed !== undefined && name !== typed) return MISMATCH;
  return name ?? typed;
};

/** Why a stream was stopped: it is cut, and the CLI's stream errors. */
class Stop extends Error {
  /** Whether the provider stopped it (no stream), not this proxy's own limits. */
  readonly byProvider: boolean;
  constructor(byProvider = false) {
    super("the stream was stopped");
    this.byProvider = byProvider;
  }
}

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
    if (status === 401 || status === 403) {
      // Never retried: no time to wait either.
      headers.set("x-should-retry", "false");
      headers.delete("retry-after");
      headers.delete("retry-after-ms");
    }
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
  const scan = new SecretScan(secrets);
  let start: Json | undefined;
  let output = false;
  let refused = false;
  /** What the call was, had it ended now, by its own end or the provider's (else the CLI's). */
  const outcome = (byProvider: boolean): Outcome =>
    output ? "model-response" : refused || (byProvider && !call.endedByJob()) ? "refusal" : "other";
  // The line being read; the event being read, every line of it counted against one bound; and,
  // once the usage began, every event held until it is settled.
  let rest: Array<Uint8Array> = [];
  let restSize = 0;
  let event: { lines: Array<Uint8Array>; size: number; name?: string; data: Array<string> } = {
    lines: [],
    size: 0,
    data: [],
  };
  let holding = false;
  /** Model output waiting in `out` to be sent: told the record as it is sent, not before. */
  let unsent = false;
  /** A stop found after output that is still to be sent: done at the next read, once it is. */
  let stopping: { readonly byProvider: boolean } | undefined;
  const held: Array<Uint8Array> = [];
  let heldSize = 0;
  const usages: Array<Json> = [];
  let closed = false;
  // The model ran once its output is sent to the CLI: told the record before the CLI can read it,
  // and only when the bytes are handed over (`emit`), never for output a later stop keeps back.
  const first = async () => {
    if (output) return;
    output = true;
    await tell("model-response");
  };

  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const out: Array<Uint8Array> = [];
        const emit = async () => {
          if (out.length === 0 || closed) return;
          // Told before the CLI can read it. A CLI that hangs up while it is told gets nothing, and
          // the record says the model ran: its own hang-up, no refund either way.
          if (unsent) await first();
          unsent = false;
          if (!closed) controller.enqueue(concat(out.splice(0)));
        };
        const keep = (bytes: Uint8Array) => {
          heldSize += bytes.length;
          if (heldSize > MAX_LINE) throw new Stop();
          held.push(bytes);
        };
        /** A whole event, as the event-stream format reads it: its name, its data's lines joined. */
        const onEvent = async (
          raw: Uint8Array,
          name: string | undefined,
          dataLines: Array<string>,
        ) => {
          const data = dataLines.join("\n");
          const v = dataLines.length === 0 ? undefined : value(data);
          // Data that does not read as JSON is not looked at less: it is not sent at all.
          if (dataLines.length > 0 && v === undefined) throw new Stop();
          const type = kindOf(name, v);
          if (type === MISMATCH) throw new Stop();
          // An event with no type goes nowhere: no CLI acts on it.
          if (type === undefined) return;
          if (ERRORS[call.api].has(type)) {
            if (!output) refused ||= v !== undefined && refusingFrame(v);
            if (!output) await tell(refused ? "refusal" : "other");
            const frame = `event: ${type}\ndata: ${reduceFrame(call.api, type, v, secrets, call.grant.model)}\n\n`;
            return void (holding ? keep : (b: Uint8Array) => out.push(b))(encoder.encode(frame));
          }
          // Checked before it is sent: with what came before, it must not complete a secret.
          if (scan.holds(decoder.decode(raw), v === undefined ? undefined : data, blockOf(type, v)))
            throw new Stop();
          if (type === "message_start")
            start = isObj(v) && isObj(v.message) ? v.message.usage : undefined;
          if (USAGE[call.api].has(type)) {
            holding = true;
            usages.push(v ?? null);
          }
          if (holding) {
            keep(raw);
            if (!SETTLED[call.api].has(type)) return;
            await emit();
            holding = false;
            // The usage reaches the CLI only once its settle has committed; it is output then.
            if (!(await end(cost(call, start, usages)))) throw new Stop();
            out.push(...held.splice(0));
            unsent = true;
            heldSize = 0;
            return;
          }
          if (!OPENING[call.api].has(type)) unsent = true;
          out.push(raw);
        };
        const onLine = async (line: Uint8Array) => {
          const read = readLine(line);
          if (read === undefined) throw new Stop(true);
          event.size += line.length;
          if (event.size > MAX_LINE) throw new Stop();
          event.lines.push(line);
          if (read.kind === "comment") return;
          if (read.kind === "field") {
            if (read.name === "event") event.name = read.value;
            if (read.name === "data") event.data.push(read.value);
            return;
          }
          const done = event;
          event = { lines: [], size: 0, data: [] };
          await onEvent(concat(done.lines), done.name, done.data);
        };
        const stop = async (how: "close" | "error", byProvider: boolean) => {
          await end(undefined);
          await tell(outcome(byProvider));
          if (closed) return;
          closed = true;
          if (how === "close") controller.close();
          else controller.error(new Error("the provider's stream was cut"));
        };
        if (stopping !== undefined) return stop("error", stopping.byProvider);
        try {
          while (out.length === 0 && !closed) {
            const { done, value: chunk } = await reader.read();
            // A line left unended is no stream's; an event left unended is dropped.
            if (done) return rest.length > 0 ? stop("error", true) : stop("close", true);
            let from = 0;
            for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
              const piece = chunk.subarray(from, nl + 1);
              from = nl + 1;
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
          await emit();
        } catch (e) {
          call.abort();
          await reader.cancel().catch(() => {});
          // A cut for this proxy's own limits is neither the model's answer nor a refusal; a
          // broken read or no stream is the provider's.
          const byProvider = e instanceof Stop ? e.byProvider : true;
          // Whole events read before the stop, each checked, go first; the stop follows at the next
          // read, once the CLI has them, so the record says the model ran only if the CLI got it.
          if (out.length > 0 && !closed) {
            stopping = { byProvider };
            await emit();
            return;
          }
          await stop("error", byProvider);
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
