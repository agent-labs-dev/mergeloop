// One state machine, one end policy (review 8, J3, J4): for every order of frames, every way the
// bytes come in chunks, and every way the record's end writes go, what the record is told and
// which end is asked follow from the relay's rules, written here as an oracle, never from its code.
// `relayEnds.test.ts` runs every order of up to one frame; `sweeps/relayEnds.test.ts`, up to three.
import * as Redacted from "effect/Redacted";
import type { Api, Grant } from "../src/grant.ts";
import { type Call, type Ledger, type Outcome, relay } from "../src/relay.ts";
import { text } from "./upstream.ts";

const KEY = "sk-ant-api03-PLANTED0relayends0Q7vX2mN9pL4kR8tY6wE1z";
export const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
});
const ev = (v: Record<string, unknown>) =>
  `event: ${v.type as string}\ndata: ${JSON.stringify(v)}\n\n`;

/** One frame of a stream. Responses has no stop of its own: its usage settles as it comes. */
type Frame = "output" | "usage" | "stop" | "refusing" | "erring" | "quiet";
const FRAMES: Record<Api, ReadonlyArray<Frame>> = {
  messages: ["output", "usage", "stop", "refusing", "erring", "quiet"],
  responses: ["output", "usage", "refusing", "erring", "quiet"],
};
/** The text of the `n`th output frame: its reaching the CLI is the model's answer reaching it. */
const said = (n: number) => `OUTPUT-TEXT-${n}`;

/** Each frame's events, the `n`th output frame a whole block or item at index `n`. */
export const events = (api: Api, f: Frame, n: number): Array<string> => {
  if (api === "messages")
    switch (f) {
      case "output":
        return [
          ev({ type: "content_block_start", index: n, content_block: { type: "text", text: "" } }),
          ev({
            type: "content_block_delta",
            index: n,
            delta: { type: "text_delta", text: said(n) },
          }),
          ev({ type: "content_block_stop", index: n }),
        ];
      case "usage":
        return [
          ev({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 5 },
          }),
        ];
      case "stop":
        return [ev({ type: "message_stop" })];
      case "refusing":
        return [ev({ type: "error", error: { type: "overloaded_error", message: "x" } })];
      case "erring":
        return [ev({ type: "error", error: { type: "invalid_request_error", message: "x" } })];
      case "quiet":
        return [ev({ type: "ping" })];
    }
  switch (f) {
    case "output": {
      const id = `msg_${n}`;
      return [
        ev({
          type: "response.output_item.added",
          output_index: n,
          item: { id, type: "message", content: [] },
        }),
        ev({
          type: "response.output_item.done",
          output_index: n,
          item: { id, type: "message", content: [{ type: "output_text", text: said(n) }] },
        }),
      ];
    }
    case "usage":
      return [
        ev({
          type: "response.completed",
          response: { id: "r", status: "completed", usage: { input_tokens: 10, output_tokens: 5 } },
        }),
      ];
    case "refusing":
      return [ev({ type: "error", code: "server_error", message: "x" })];
    case "erring":
      return [ev({ type: "error", code: "invalid_prompt", message: "x" })];
    default:
      return [ev({ type: "keepalive" })];
  }
};
export const OPENING: Record<Api, string> = {
  messages: ev({
    type: "message_start",
    message: { id: "m", usage: { input_tokens: 10, output_tokens: 1 } },
  }),
  responses: ev({ type: "response.created", response: { id: "r" } }),
};
/** The events that are no output of the model's: the opening, a quiet event, an error frame. */
const QUIET: ReadonlySet<string> = new Set([
  "message_start",
  "ping",
  "response.created",
  "keepalive",
  "error",
]);
/** The events a held usage is in: the CLI gets them only once settled. */
const HELD: Record<Api, string> = { messages: "message_delta", responses: "response.completed" };

/** Every order of `n` frames. */
const orders = (api: Api, n: number): Array<Array<Frame>> =>
  n === 0 ? [[]] : orders(api, n - 1).flatMap((o) => FRAMES[api].map((f) => [...o, f]));

/** Every composition of `list` into consecutive, non-empty chunks. */
function* compositions(list: ReadonlyArray<string>): Generator<Array<string>> {
  const cuts = list.length - 1;
  for (let mask = 0; mask < 2 ** cuts; mask++) {
    const chunks: Array<string> = [];
    let cur = list[0] as string;
    for (let i = 1; i < list.length; i++) {
      if (mask & (1 << (i - 1))) {
        chunks.push(cur);
        cur = "";
      }
      cur += list[i];
    }
    chunks.push(cur);
    yield chunks;
  }
}

/** How each end write goes: it succeeds, fails once, fails twice, or commits and loses its reply. */
type Mode = "ok" | "fails once" | "fails twice" | "reply lost";
const MODES: ReadonlyArray<Mode> = ["ok", "fails once", "fails twice", "reply lost"];

/** A turn of the event loop: whatever was ready, the CLI's reads among it, runs first. */
const turn = () => new Promise<void>((r) => setImmediate(r));

/**
 * A record whose settle and cut each go as `mode` says, on their own count of asks. It is
 * idempotent by call, as the real one is: an ask again after a lost reply changes nothing.
 * Everything it sees goes on `timeline`, with what the CLI reads.
 */
const record = (mode: Mode, timeline: Array<string>) => {
  const asks: Array<string> = [];
  const effects: Array<string> = [];
  const amounts: Array<number> = [];
  const told: Array<Outcome> = [];
  const count = { settle: 0, cut: 0 };
  const write = async (kind: "settle" | "cut") => {
    asks.push(kind);
    timeline.push(`ask ${kind}`);
    const n = ++count[kind];
    // The record is elsewhere: its answer comes after the CLI has had its turn to read.
    await turn();
    if (mode === "fails once" && n === 1) throw new Error(`${kind}: the record is down`);
    if (mode === "fails twice" && n <= 2) throw new Error(`${kind}: the record is down`);
    if (!effects.includes(kind)) {
      effects.push(kind);
      timeline.push(`effect ${kind}`);
    }
    if (mode === "reply lost" && n === 1) throw new Error(`${kind}: its reply was lost`);
  };
  const ledger: Ledger = {
    settle: (amount) => {
      amounts.push(amount);
      return write("settle");
    },
    cut: () => write("cut"),
    answered: async (o) => {
      await turn();
      told.push(o);
      timeline.push(`told ${o}`);
    },
  };
  return { ledger, asks, effects, amounts, told };
};

/** `chunks` as a provider's body: one chunk each pull. */
export const body = (chunks: ReadonlyArray<string>) => {
  let at = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = chunks[at++];
        if (next === undefined) controller.close();
        else controller.enqueue(text(next));
      },
    },
    { highWaterMark: 0 },
  );
};

interface Expected {
  readonly asks: ReadonlyArray<string>;
  readonly effect: "settle" | "cut" | undefined;
  /** What the record is told; "as sent": the model's answer exactly when the CLI got some of it. */
  readonly told: ReadonlyArray<Outcome> | "as sent";
  readonly ended: "close" | "error";
  readonly usageSent: boolean;
}

/** What the relay must do with `frames` when the record's writes go as `mode` says: its rules. */
const oracle = (api: Api, frames: ReadonlyArray<Frame>, mode: Mode): Expected => {
  const asks: Array<string> = [];
  let end: "settle" | "cut" | "neither" | undefined;
  /** A write asked up to twice: whether it was taken. */
  const ask = (kind: string) => {
    asks.push(kind);
    if (mode !== "ok") asks.push(kind);
    return mode !== "fails twice";
  };
  /** The call's one end: a settle with a cost, cut once it has failed every ask; or a cut. */
  const endAt = (settle: boolean) => {
    if (end === undefined)
      end = settle && ask("settle") ? "settle" : ask("cut") ? "cut" : "neither";
    return end;
  };
  let output = false;
  let frame: Outcome | undefined;
  let holding = false;
  let usageSent = false;
  const result = (
    ended: "close" | "error",
    told: ReadonlyArray<Outcome> | "as sent",
  ): Expected => ({
    asks,
    effect: end === "neither" ? undefined : end,
    told,
    ended,
    usageSent,
  });
  const answer = (otherwise: ReadonlyArray<Outcome>): ReadonlyArray<Outcome> =>
    output ? ["model-response"] : otherwise;
  for (const f of frames) {
    if (f === "quiet") continue;
    if (f === "refusing" || f === "erring") {
      // The stream's last word. It says what the call was only when no output came before it.
      if (!output) frame = f === "refusing" ? "refusal" : "other";
      // The record took neither: nothing more is written, so output still to be sent is not.
      if (endAt(false) === "neither") return result("error", output ? "as sent" : []);
      return result("close", answer([frame as Outcome]));
    }
    if (f === "output") {
      // Held behind a usage, output is not sent until settled.
      if (!holding) output = true;
      continue;
    }
    if (api === "messages" && f === "usage") {
      holding = true;
      continue;
    }
    if (api === "messages" && f === "stop" && !holding) {
      output = true;
      continue;
    }
    // A settle: Messages' stop after its usage, or Responses' usage itself. What came before it
    // is sent, and told, before it is asked.
    holding = false;
    const e = endAt(true);
    if (e === "settle") {
      output = true;
      usageSent = true;
      continue;
    }
    // Not settled: the usage is never sent, and the stream is cut by this proxy.
    return result("error", answer(e === "cut" ? ["other"] : []));
  }
  // The provider's end: what is held is not sent, and the call is cut unless it was settled.
  if (endAt(false) === "neither") return result("error", answer([]));
  return result("close", answer(["refusal"]));
};

/** The relay on `chunks`, read to its end by a CLI that logs each read on the record's timeline. */
const run = async (api: Api, chunks: ReadonlyArray<string>, mode: Mode) => {
  const timeline: Array<string> = [];
  const r = record(mode, timeline);
  const call: Call = {
    api,
    grant: grant(api),
    token: "job_cmVsYXktZW5kcy10b2tlbi1mb3ItdGVzdHMtMDAw",
    ledger: r.ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const res = await relay(call, new Response(body(chunks), { status: 200 }));
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let got = "";
  let ended: "close" | "error" = "close";
  try {
    for (;;) {
      const next = await reader?.read();
      if (next === undefined || next.done) break;
      const s = decoder.decode(next.value);
      timeline.push(`cli ${s}`);
      got += s;
    }
  } catch {
    ended = "error";
  }
  return { ...r, timeline, got, ended };
};

/**
 * Every order of up to `most` frames on `api`, every chunking of its events, every end-write mode:
 * how many cases, and the first few that broke the relay's rules.
 */
export const everyEnd = async (api: Api, most: number) => {
  let cases = 0;
  const failures: Array<unknown> = [];
  for (let n = 0; n <= most; n++)
    for (const frames of orders(api, n)) {
      let outputs = 0;
      const list = [
        OPENING[api],
        ...frames.flatMap((f) => events(api, f, f === "output" ? outputs++ : 0)),
      ];
      for (const mode of MODES) {
        const want = oracle(api, frames, mode);
        for (const chunks of compositions(list)) {
          cases++;
          const r = await run(api, chunks, mode);
          const sawOutput = [0, 1, 2].some((k) => r.got.includes(said(k)));
          const usageSent = r.got.includes(`event: ${HELD[api]}\n`);
          // Any event of the model's reaching the CLI, the opening and an error frame aside.
          const sent = [...r.got.matchAll(/^event: (.*)$/gm)].some(
            (m) => !QUIET.has(m[1] as string),
          );
          const told = want.told === "as sent" ? (sent ? ["model-response"] : []) : want.told;
          const at = (pred: (l: string) => boolean) => r.timeline.findIndex(pred);
          const firstUsage = at((l) => l.startsWith("cli ") && l.includes(`event: ${HELD[api]}\n`));
          const firstError = at((l) => l.startsWith("cli ") && l.includes("event: error\n"));
          const firstOutput = at(
            (l) => l.startsWith("cli ") && [0, 1, 2].some((k) => l.includes(said(k))),
          );
          const problems = [
            // What is recorded and which end is asked: the oracle's.
            ["asks", r.asks, want.asks],
            ["told", r.told, told],
            ["ended", r.ended, want.ended],
            ["usage sent", usageSent, want.usageSent],
            ["effects", r.effects, want.effect === undefined ? [] : [want.effect]],
            // The output's text reaching the CLI is the model's answer, told before it is read.
            ["output told", sawOutput && !(r.told[0] === "model-response"), false],
            [
              "told before read",
              sawOutput && !(at((l) => l === "told model-response") < firstOutput),
              false,
            ],
            // The usage reaches the CLI only once a settle took effect, and never after a cut was asked.
            [
              "usage after settle",
              usageSent &&
                !(
                  at((l) => l === "effect settle") < firstUsage && at((l) => l === "ask cut") === -1
                ),
              false,
            ],
            // The stream's last word reaches the CLI only once the record has the call's end.
            [
              "end before error frame",
              firstError !== -1 &&
                !(
                  at((l) => l.startsWith("effect ")) !== -1 &&
                  at((l) => l.startsWith("effect ")) < firstError
                ),
              false,
            ],
            // What the call was is told before the CLI can read the stream's last word.
            [
              "told before error frame",
              firstError !== -1 &&
                !(
                  at((l) => l.startsWith("told ")) !== -1 &&
                  at((l) => l.startsWith("told ")) < firstError
                ),
              false,
            ],
            // At most one end takes effect; a settle is at the usage's cost, never nothing.
            ["one end", r.effects.length <= 1, true],
            ["a cost", r.amounts.every((a) => a > 0), true],
          ].filter(([, got, wanted]) => JSON.stringify(got) !== JSON.stringify(wanted));
          if (problems.length > 0 && failures.length < 5)
            failures.push({ frames, mode, chunks: chunks.length, problems });
        }
      }
    }
  return { cases, failures };
};
