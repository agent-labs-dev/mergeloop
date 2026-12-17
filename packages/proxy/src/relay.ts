// A provider's answer to a forwarded request, relayed to the CLI as it streams.
//
// What the answer is decides how it goes, never how a header spells it:
// - a 2xx answer is read as the stream every forwarded request asks for (`stream: true` is all a
//   recording showed), as the event-stream format defines it, decoded once and strictly as UTF-8:
//   whole events, their data's lines joined. Bytes that are no UTF-8, a line of no field, or a line
//   left unended are no stream: the call is cut there. An event with no data is none. Nothing else
//   is cut for its shape: an event of any kind, with any fields, in any order, is relayed. What is
//   written is this proxy's own encoding of each event, an `event:` line and `data:` lines: the
//   value it parsed, re-encoded; or, for data that is no JSON (a trailing `[DONE]`), the text as
//   it is, split on its line feeds, so no line of it can be a field of its own. Data that is JSON
//   the strict reader (`json.ts`) refuses (a key twice, too deep, an inexact number, a lone
//   surrogate) is relayed as it came, and scanned as `JSON.parse` reads it. The `event:` line
//   written is the event's own name, else its data's `type` where that is not empty and holds no
//   line break, else none: a standard reader reads back the event this proxy read. An error frame
//   is written here (`reduce.ts`), after what was sent, and ends the stream. Before an event is
//   written, `scan.ts` checks that it does not complete a credential or token in what the CLI
//   will read: a second line, whose limits it states;
// - any other answer is the provider's error, written here, and settled at nothing.
//
// Only the few events about money are read: `message_start` (its input usage), `message_delta`
// (usage, held) and `message_stop` (settled); `response.completed` and `response.incomplete`
// (usage, held and settled); and the error frames (`ERRORS`). An event is about money (`MONEY`)
// when its `event:` name or its data's `type` says so, as the CLIs read the one or the other. It
// is then that one kind only if the strict reader takes its data as an object whose `type` is the
// kind and its name, where it has one, is the same; any other is cut, as its reading decides what
// the call costs, and the reservation spent is never less than any reading would charge. A
// stream has one `message_start`: a second could name less input, and is cut too.
//
// One bound, in bytes as received (`MAX_LINE`): an event, every line of it and its line feeds; a
// line not yet ended; and the events held for the usage, together. What is held is this proxy's
// own writing of them, at most four times as long: a number may come as `1e15` and be written in
// its sixteen digits, a data line gains a space, and an event named by its data's `type` gains an
// `event:` line no longer than that `type`; nothing else it writes is longer than it came.
// The smallest event held is 7 bytes, so at most `MAX_LINE / 7` are held; what is held or written is text, joined once when it
// goes. No walk over an event's data recurses (`scan.ts`), so no depth of it reaches the stack.
//
// The usage is held: Messages' `message_delta` events, cumulative, are held with everything after
// them until `message_stop`, then settled at their last counts; a Responses `response.completed`
// or `response.incomplete` is held until settled. The call ends at the record once (`end`): the
// first settle or cut asked for, which every later caller waits for; a cut that fails, or a settle
// at nothing (a provider's error) that fails, is asked once more. The CLI gets the usage only once
// a settle has committed; after a cut, or a settle that failed, never. Whatever ends the call
// before (the CLI hanging up or never reading, the connection breaking, an error frame, an event
// past `MAX_LINE`, no stream, no usable usage, the job ending) leaves the reservation in place,
// marked cut, and aborts the upstream call. A Worker evicted mid-call never gets here, and the
// reservation stands all the same. Once the answer's end is settled, nothing more is held or
// settled: what follows streams as any other output, and the usage kept is let go.
//
// What the call was, for the refund (§5.3), is told the record once, before the CLI can act on it:
//
// | What the proxy saw                                                    | The record says     |
// |-----------------------------------------------------------------------|---------------------|
// | model output sent to the CLI: the first event past the opening, sent  | model response      |
// |   whole (a held usage event counts once it is released), and handed   |   (before it goes)  |
// |   over: events read before a stop go first, the stop after them       |                     |
// | a 401, 402, 403, 429 or 5xx                                           | refusal             |
// | any other non-2xx                                                     | neither             |
// | before any output: an error frame naming a refusal (the stream's end) | refusal             |
// | before any output: another error frame (the stream's end)             | neither             |
// | before any output: the stream broken, empty, ended, or no stream      | refusal             |
// | before any output: the CLI hanging up, or the job ending              | neither             |
// | before any output: a cut for this proxy's own limits (an event or a   | neither             |
// |   hold past `MAX_LINE`, JSON read two ways, a secret, a failed settle)|                     |
//
// Every write to the record is awaited, and the caller hands each to the platform's own keeping
// (the Worker's `waitUntil`) so none is lost when the response ends.
import { Price } from "@mergeloop/core";
import * as Redacted from "effect/Redacted";
import type { Api, Grant } from "./grant.ts";
import { ANSWER_DEPTH, type Json, parse } from "./json.ts";
import { messagesUsage, type Reservation, responsesUsage, settle } from "./meter.ts";
import {
  MAX_ERROR,
  reduceError,
  reduceFrame,
  refusingFrame,
  refusingStatus,
  responseHeaders,
} from "./reduce.ts";
import { SecretScan, utf8Length } from "./scan.ts";

/** The most bytes, as received, of one event, of a line not yet ended, and of the usage held. */
export const MAX_LINE = 1024 * 1024;

/** What a generation request was, for the refund: answered by the model, refused, or neither. */
export type Outcome = "model-response" | "refusal" | "other";

/** The job record, as the relay tells it how a call ended. Each call gets one settle or one cut. */
export interface Ledger {
  /**
   * Commits what the call cost, in the job's unit, and the tokens the provider reported for it
   * (none for a call settled at nothing); the held usage waits for it.
   */
  readonly settle: (amount: number, usage?: Price.Usage) => Promise<void>;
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
  responses: new Set(["response.created", "response.in_progress", "response.queued", "keepalive"]),
};
const ERRORS: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["error"]),
  responses: new Set(["error", "response.failed"]),
};
/** Where the input usage is, apart from the rest. */
const START: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set(["message_start"]),
  responses: new Set(),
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

/** Every kind of event about money: by its name or its data's `type`, read strictly or cut. */
const MONEY: Readonly<Record<Api, ReadonlySet<string>>> = {
  messages: new Set([
    ...ERRORS.messages,
    ...START.messages,
    ...USAGE.messages,
    ...SETTLED.messages,
  ]),
  responses: new Set([
    ...ERRORS.responses,
    ...START.responses,
    ...USAGE.responses,
    ...SETTLED.responses,
  ]),
};

type Obj = { readonly [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v);
const counts = (o: Json | undefined, k: string): boolean =>
  isObj(o) && typeof o[k] === "number" && Number.isSafeInteger(o[k]) && (o[k] as number) >= 0;
/**
 * An event's data as the CLI decodes it: its JSON value, and whether the strict reader (`json.ts`)
 * takes it (else as `JSON.parse` reads it, as the CLIs do); or the text itself, when it is no JSON.
 */
const dataOf = (
  text: string,
): { readonly json: Json; readonly strict: boolean } | { readonly text: string } => {
  // As deep as a part of any request this proxy sends, echoed (`ANSWER_DEPTH`).
  const r = parse(new TextEncoder().encode(text), ANSWER_DEPTH);
  if ("value" in r) return { json: r.value, strict: true };
  try {
    return { json: JSON.parse(text) as Json, strict: false };
  } catch {
    return { text };
  }
};

/** What a call cost, in the job's unit, and the tokens it cost that for. */
export interface Settled {
  readonly amount: number;
  readonly usage: Price.Usage;
}

/** A call the provider ran nothing for. */
const NOTHING: Settled = { amount: 0, usage: Price.EMPTY_USAGE };

const settled = (call: Call, usage: Price.Usage): Settled => ({
  amount: settle(call.grant, usage),
  usage,
});

/** What a call cost, from the usage the provider reported, or none when it names no input or output. */
const cost = (
  call: Call,
  start: Json | undefined,
  usages: ReadonlyArray<Json>,
): Settled | undefined => {
  if (call.api === "messages") {
    const deltas = usages.map((d) => (isObj(d) ? (d.usage ?? null) : null));
    const output = deltas.some((d) => counts(d, "output_tokens"));
    const input = [start ?? null, ...deltas].some((d) => counts(d, "input_tokens"));
    return output && input
      ? settled(call, messagesUsage(call.writes, start ?? null, deltas))
      : undefined;
  }
  const final = usages.at(-1);
  const usage = isObj(final) && isObj(final.response) ? final.response.usage : undefined;
  return counts(usage, "input_tokens") && counts(usage, "output_tokens")
    ? settled(call, responsesUsage(usage ?? null))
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
        // Cancelled first, so the cancel reaches the provider's stream before the abort ends it.
        await reader.cancel().catch(() => {});
        abort();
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

const encoder = new TextEncoder();

/**
 * One line of the stream, its line feed taken off: or none, when it is no line of the event-stream
 * format as this proxy reads it, and then the stream is cut. A carriage return may end a line only
 * before its line feed. A field is `event`, `data`, `id` or `retry`, its name followed by a colon;
 * its value is what follows, less one space. A comment begins with a colon; a blank line ends an
 * event. Whatever it reads, the proxy writes only what it encodes itself (`relay`), so how another
 * reader would read the provider's bytes does not reach the CLI.
 */
type Line =
  | { readonly kind: "blank" }
  | { readonly kind: "comment" }
  | {
      readonly kind: "field";
      readonly name: "event" | "data" | "id" | "retry";
      readonly value: string;
    };
const readLine = (line: string): Line | undefined => {
  const text = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (text.includes("\r")) return undefined;
  if (text === "") return { kind: "blank" };
  if (text.startsWith(":")) return { kind: "comment" };
  const m = /^(event|data|id|retry):( ?)(.*)$/s.exec(text);
  if (m === null) return undefined;
  return { kind: "field", name: m[1] as "event" | "data" | "id" | "retry", value: m[3] as string };
};

/** `chunk` decoded, carrying a character cut across chunks; the end, with none: or the stream is cut. */
const decodeOrStop = (
  utf8: InstanceType<typeof TextDecoder>,
  chunk: Uint8Array | undefined,
): string => {
  try {
    return chunk === undefined ? utf8.decode() : utf8.decode(chunk, { stream: true });
  } catch {
    throw new Stop(true);
  }
};

/** Why a stream was stopped: it is cut, and the CLI's stream errors, or closes after an error frame. */
class Stop extends Error {
  /** Whether the provider stopped it (no stream), not this proxy's own limits. */
  readonly byProvider: boolean;
  readonly how: "close" | "error";
  constructor(byProvider = false, how: "close" | "error" = "error") {
    super("the stream was stopped");
    this.byProvider = byProvider;
    this.how = how;
  }
}

/** How often each end write is asked before it is let be. */
export const ASKS = 2;

/**
 * `write` asked, and asked again if it fails, up to `ASKS` times; whether one was taken. The
 * record is idempotent by call, so a write asked again after its reply was lost changes nothing.
 */
export const asked = async (write: () => Promise<void>): Promise<boolean> => {
  for (let i = 0; i < ASKS; i++)
    try {
      await write();
      return true;
    } catch {}
  return false;
};

/** The record took neither end: the call is left to its lease (`job.ts`). */
export class Unrecorded extends Error {}

/**
 * The end policy, one for the relay and the handler: a call cut (`cost` none) is cut; one
 * settled at nothing (the provider ran nothing) is settled at nothing, never cut; one with a cost
 * is settled at it, and cut only once that settle has failed every ask. Whether it was settled;
 * `Unrecorded` when the record took neither.
 */
export const endAt = async (ledger: Ledger, cost: Settled | undefined): Promise<boolean> => {
  if (cost !== undefined && (await asked(() => ledger.settle(cost.amount, cost.usage))))
    return true;
  if (cost?.amount === 0) throw new Unrecorded("a settle at nothing the record did not take");
  if (await asked(() => ledger.cut())) return false;
  throw new Unrecorded("a cut the record did not take");
};

/** The provider's answer to `call`, as the CLI gets it. */
export const relay = async (call: Call, upstream: Response): Promise<Response> => {
  const secrets = secretsOf(call.grant, call.token);
  const headers = responseHeaders(upstream.headers, secrets);
  let ending: Promise<boolean> | undefined;
  /**
   * The record's one end (`END`), the first asked for: every later caller waits for it, and is told
   * whether the call was settled (false: cut). It rejects when the record took neither.
   */
  const end = (cost: Settled | undefined): Promise<boolean> =>
    (ending ??= endAt(call.ledger, cost));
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
    // Settled at nothing, or left to the record's lease: never cut, whatever fails. What it was,
    // if the record does not take it, is let be: the CLI still gets the provider's status.
    await end(NOTHING).catch(() => {});
    await tell(refusingStatus(upstream.status) ? "refusal" : "other").catch(() => {});
    return written(upstream.status, raw);
  }
  if (upstream.body === null) {
    await end(undefined).catch(() => {});
    await tell("refusal").catch(() => {});
    return written(502, undefined);
  }

  headers.set("content-type", "text/event-stream");
  const reader = upstream.body.getReader();
  const scan = new SecretScan(secrets);
  /** The `message_start`'s usage; a stream has one, and a second is cut (`onEvent`). */
  let start: Json | undefined;
  let started = false;
  let output = false;
  /** An error frame written before any output: what it says the call was. */
  let frame: Outcome | undefined;
  /** What the call was, had it ended now, by its own end or the provider's (else the CLI's). */
  const outcome = (byProvider: boolean): Outcome =>
    output || unsent
      ? "model-response"
      : (frame ?? (byProvider && !call.endedByJob() ? "refusal" : "other"));
  // The line being read; the event being read, every line of it counted against one bound; and,
  // once the usage began, every event held until it is settled.
  // The stream is decoded once, as UTF-8 and nothing else: bytes that are not are no stream.
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let rest: Array<string> = [];
  let restSize = 0;
  let event: { size: number; name?: string; data: Array<string> } = { size: 0, data: [] };
  let holding = false;
  /** The answer's end is settled: what follows is output like any other. */
  let settled = false;
  /** Model output waiting in `out` to be sent: told the record as it is sent, not before. */
  let unsent = false;
  /** A stop found after output that is still to be sent: done at the next read, once it is. */
  let stopping: { readonly byProvider: boolean; readonly how: "close" | "error" } | undefined;
  /** The events held, as written: text, joined once when they go. */
  const held: Array<string> = [];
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
        // What is to be written, as text, encoded once when it goes: one string per event, however
        // many events a chunk holds.
        const out: Array<string> = [];
        const emit = async () => {
          if (out.length === 0 || closed) return;
          // Told before the CLI can read it. A CLI that hangs up while it is told gets nothing, and
          // the record says the model ran: its own hang-up, no refund either way.
          if (unsent) await first();
          else if (frame !== undefined) await tell(frame);
          unsent = false;
          if (!closed) controller.enqueue(encoder.encode(out.splice(0).join("")));
        };
        /** `text` held, the event's `size` as received counted against `MAX_LINE`. */
        const keep = (text: string, size: number) => {
          heldSize += size;
          if (heldSize > MAX_LINE) throw new Stop();
          held.push(text);
        };
        /**
         * A whole event: its name, its data's lines joined. One with no data is none, as the
         * event-stream format dispatches none. What is written is this proxy's own encoding of what
         * it parsed and checked, never the provider's bytes. `size` is its bytes as received.
         */
        const onEvent = async (
          name: string | undefined,
          dataLines: Array<string>,
          size: number,
        ) => {
          if (dataLines.length === 0) return;
          const received = dataLines.join("\n");
          const data = dataOf(received);
          const v = "json" in data ? data.json : undefined;
          const typed = isObj(v) && typeof v.type === "string" ? v.type : undefined;
          // An empty name is none, as the event-stream format reads it.
          const named = name === "" ? undefined : name;
          const kinds = [named, typed].filter((k) => k !== undefined);
          // An event about money, by either name, is read one way only: the strict reader takes its
          // data as an object, and its name, where it has one, is its `type`. Any other is cut, and
          // the call with it, its reservation spent: never less than the usage, whatever reading
          // it would have had. So a money event is exactly one kind, and every other kind is none.
          if (
            kinds.some((k) => MONEY[call.api].has(k)) &&
            !("json" in data && data.strict && typed !== undefined && (named ?? typed) === typed)
          )
            throw new Stop();
          const is = (set: Readonly<Record<Api, ReadonlySet<string>>>) =>
            kinds.find((k) => set[call.api].has(k));
          // An error frame is the stream's last word: written here, after what was sent, and the call
          // is cut. What was held is not sent: it was never settled.
          const error = is(ERRORS);
          if (error !== undefined) {
            // Output before it, sent or still to be, is the model's answer whatever the frame says.
            if (!output && !unsent)
              frame = v !== undefined && refusingFrame(v) ? "refusal" : "other";
            const written = `event: ${error}\ndata: ${reduceFrame(call.api, error, v, secrets, call.grant.model)}\n\n`;
            out.push(written);
            throw new Stop(true, "close");
          }
          // The value it parsed, re-encoded; what the strict reader refuses, or what is no JSON, as
          // it came: re-encoding a number past 2^53 would change it.
          const body = "json" in data && data.strict ? JSON.stringify(data.json) : received;
          // The name written is the one it was read by: a `type` that is empty, or has a line break
          // in it, would read back as no name or as more lines than one, so it names nothing.
          const kind =
            named ?? (typed !== undefined && /^[^\r\n]+$/.test(typed) ? typed : undefined);
          const text = `${kind === undefined ? "" : `event: ${kind}\n`}${body
            .split("\n")
            .map((l) => `data: ${l}\n`)
            .join("")}\n`;
          // Checked before it is written: with what came before, it must not complete a secret.
          if (scan.holds(text, kind ?? "", "json" in data ? data.json : data.text))
            throw new Stop();
          if (!settled) {
            if (is(START) !== undefined) {
              // A second start could name less input than the first: it is no stream's, and cut.
              if (started) throw new Stop();
              started = true;
              start = isObj(v) && isObj(v.message) ? v.message.usage : undefined;
            }
            if (is(USAGE) !== undefined) {
              holding = true;
              usages.push(v ?? null);
            }
          }
          if (holding) {
            keep(text, size);
            if (is(SETTLED) === undefined) return;
            await emit();
            holding = false;
            // The usage reaches the CLI only once its settle has committed; it is output then.
            if (!(await end(cost(call, start, usages)))) throw new Stop();
            // The answer's end is settled: nothing after it is held or settled, and nothing is kept.
            settled = true;
            usages.length = 0;
            start = undefined;
            out.push(held.join(""));
            held.length = 0;
            unsent = true;
            return;
          }
          // Output unless every name it has is the stream's opening.
          if (!(kinds.length > 0 && kinds.every((k) => OPENING[call.api].has(k)))) unsent = true;
          out.push(text);
        };
        const onLine = async (line: string) => {
          const read = readLine(line);
          if (read === undefined) throw new Stop(true);
          event.size += utf8Length(line) + 1;
          if (event.size > MAX_LINE) throw new Stop();
          if (read.kind === "comment") return;
          if (read.kind === "field") {
            if (read.name === "event") event.name = read.value;
            if (read.name === "data") event.data.push(read.value);
            return;
          }
          const done = event;
          event = { size: 0, data: [] };
          await onEvent(done.name, done.data, done.size);
        };
        const stop = async (how: "close" | "error", byProvider: boolean) => {
          await end(undefined);
          await tell(outcome(byProvider));
          if (closed) return;
          closed = true;
          if (how === "close") controller.close();
          else controller.error(new Error("the provider's stream was cut"));
        };
        if (stopping !== undefined) return stop(stopping.how, stopping.byProvider);
        try {
          while (out.length === 0 && !closed) {
            const { done, value: chunk } = await reader.read();
            if (done) {
              // Bytes left that are no whole character, or a line left unended, are no stream's;
              // an event left unended is dropped.
              const left = rest.join("") + decodeOrStop(utf8, undefined);
              return left.length > 0 ? stop("error", true) : stop("close", true);
            }
            // A line's pieces are kept apart until its end comes: each chunk is searched once.
            const piece = decodeOrStop(utf8, chunk);
            let from = 0;
            for (let nl = piece.indexOf("\n"); nl !== -1; nl = piece.indexOf("\n", from)) {
              const line = rest.join("") + piece.slice(from, nl);
              rest = [];
              restSize = 0;
              from = nl + 1;
              await onLine(line);
            }
            const tail = piece.slice(from);
            if (tail.length > 0) {
              rest.push(tail);
              restSize += utf8Length(tail);
            }
            if (restSize > MAX_LINE) throw new Stop();
          }
          await emit();
        } catch (e) {
          await reader.cancel().catch(() => {});
          call.abort();
          // A cut for this proxy's own limits is neither the model's answer nor a refusal; a
          // broken read or no stream is the provider's.
          const byProvider = e instanceof Stop ? e.byProvider : true;
          const how = e instanceof Stop ? e.how : "error";
          // Whole events read before the stop, each checked, go first; the stop follows at the next
          // read, once the CLI has them, so the record says the model ran only if the CLI got it.
          if (out.length > 0 && !closed) {
            // The call is over upstream: its reservation is cut now, whether or not the CLI reads on.
            await end(undefined);
            stopping = { byProvider, how };
            await emit();
            return;
          }
          await stop(how, byProvider);
        }
      },
      async cancel() {
        closed = true;
        void reader.cancel().catch(() => {});
        call.abort();
        await end(undefined);
        await tell(outcome(false));
      },
    }),
    { status: 200, headers },
  );
};
