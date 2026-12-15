// Generated over the relay's own rules (review 7, I7, I8):
// - every limit is bytes as received: an event, a line not yet ended, and the usage held, each at
//   its limit and one byte over, in characters of one, two, three and four bytes;
// - every order of frames the relay accepts: what is recorded is how the stream ended;
// - and the named survivors of review 7.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { parse } from "../src/json.ts";
import { refusingFrame } from "../src/reduce.ts";
import { type Call, type Ledger, MAX_LINE, type Outcome, relay } from "../src/relay.ts";
import { utf8Length } from "../src/scan.ts";
import { drain, text, unkind } from "./upstream.ts";

const KEY = "sk-ant-api03-PLANTED0relaygen0Q7vX2mN9pL4kR8tY6wE1z";
const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
});
const mk = (api: Api) => {
  const log: Array<string> = [];
  const ledger: Ledger = {
    settle: async () => {
      log.push("settle");
    },
    cut: async () => {
      log.push("cut");
    },
    answered: async (o: Outcome) => {
      log.push(o);
    },
  };
  const call: Call = {
    api,
    grant: grant(api),
    token: "job_cmVsYXktZ2VuZXJhdGVkLXRva2VuLWZvci10ZXN0cy0w",
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  return { call, log };
};
const run = async (api: Api, bytes: Uint8Array) => {
  const { call, log } = mk(api);
  const { ended } = await drain(
    await relay(call, unkind({ status: 200, headers: {}, bytes }).response),
  );
  return { ended, log };
};
const ev = (v: { type: string }) => `event: ${v.type}\ndata: ${JSON.stringify(v)}\n\n`;
const START = ev({
  type: "message_start",
  message: { id: "m", usage: { input_tokens: 10, output_tokens: 1 } },
} as { type: string });
const USAGE = ev({
  type: "message_delta",
  delta: { stop_reason: "end_turn" },
  usage: { output_tokens: 5 },
} as { type: string });
const STOP = ev({ type: "message_stop" });
/** A text block's opening and its end, as a provider sends them around a delta. */
const OPENED = ev({
  type: "content_block_start",
  index: 0,
  content_block: { type: "text", text: "" },
} as { type: string });
const ENDED = ev({ type: "content_block_stop", index: 0 } as { type: string });

/** A text delta whose bytes as received, its blank line included, are exactly `target`. */
const sized = (c: string, target: number) => {
  const of = (t: string) =>
    ev({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: t },
    } as { type: string });
  const base = utf8Length(of(""));
  const per = utf8Length(c);
  const k = Math.floor((target - base) / per);
  const out = of(c.repeat(k) + "a".repeat(target - base - k * per));
  expect(utf8Length(out)).toBe(target);
  return out;
};
const CHARS = ["a", "é", "€", "𝄞"];

describe("every limit is bytes as received (review 7, I7a)", () => {
  for (const c of CHARS)
    for (const [over, ended] of [
      [0, "close"],
      [1, "error"],
    ] as const) {
      it(`an event of MAX_LINE${over ? " + 1" : ""} bytes in ${utf8Length(c)}-byte characters`, async () => {
        const r = await run(
          "messages",
          text(START + OPENED + sized(c, MAX_LINE + over) + ENDED + USAGE + STOP),
        );
        expect(r.ended).toBe(ended);
      });

      it(`the usage held, MAX_LINE${over ? " + 1" : ""} bytes of it in ${utf8Length(c)}-byte characters`, async () => {
        // Its text in a block of its own after the usage, the block's events held with it.
        const around =
          utf8Length(USAGE) + utf8Length(OPENED) + utf8Length(ENDED) + utf8Length(STOP);
        const held = MAX_LINE + over - around;
        const r = await run(
          "messages",
          text(START + USAGE + OPENED + sized(c, held) + ENDED + STOP),
        );
        expect([r.ended, r.log.includes("settle")]).toEqual([ended, over === 0]);
      });

      it(`the usage held, MAX_LINE${over ? " + 1" : ""} bytes of it as received, written escaped`, async () => {
        // Received as `\u0061`, six bytes to the one written: the bound counts what was received.
        const around =
          utf8Length(USAGE) + utf8Length(OPENED) + utf8Length(ENDED) + utf8Length(STOP);
        const plain = sized("a", MAX_LINE + over - around);
        const escaped = plain.replace(/aaaaaa/g, "\\u0061");
        const pad = utf8Length(plain) - utf8Length(escaped);
        const held = escaped.replace('"text":"', `"text":"${"a".repeat(pad)}`);
        expect(utf8Length(held)).toBe(utf8Length(plain));
        const r = await run("messages", text(START + USAGE + OPENED + held + ENDED + STOP));
        expect([r.ended, r.log.includes("settle")]).toEqual([ended, over === 0]);
      });

      it(`a line not yet ended, MAX_LINE${over ? " + 1" : ""} bytes of it in ${utf8Length(c)}-byte characters`, async () => {
        const prefix = "data: ";
        const n = MAX_LINE + over - prefix.length;
        const per = utf8Length(c);
        const line = c.repeat(Math.floor(n / per)) + "a".repeat(n % per);
        let cancelled = false;
        const chunks = [text(START), text(prefix + line)];
        const body = new ReadableStream<Uint8Array>(
          {
            pull(ctl) {
              const next = chunks.shift();
              if (next === undefined) return new Promise(() => {});
              ctl.enqueue(next);
            },
            cancel() {
              cancelled = true;
            },
          },
          { highWaterMark: 0 },
        );
        const { call } = mk("messages");
        const res = await relay(call, new Response(body, { status: 200 }));
        const reader = res.body?.getReader();
        await reader?.read();
        // The relay reads on until the line passes its bound, or waits for the rest of it.
        const next = reader?.read().then(
          () => "read",
          () => "cut",
        );
        const waited = await Promise.race([
          next,
          new Promise((r) => setTimeout(() => r("waiting"), 50)),
        ]);
        expect([waited, cancelled]).toEqual(over ? ["cut", true] : ["waiting", false]);
        await reader?.cancel().catch(() => {});
      });
    }
});

/** One frame of a stream, as a symbol of the orders generated. */
type Frame = "output" | "usage" | "stop" | "refusing" | "erring" | "quiet";
/**
 * The `n`th output frame of a stream: a whole text block, opened at the next index (and, on
 * Responses, an item of an id of its own with its one part), its text, and its end.
 */
const OUTPUT: Record<Api, (n: number) => string> = {
  messages: (index) =>
    [
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: { type: "text_delta", text: "hi" } },
      { type: "content_block_stop", index },
    ]
      .map(ev)
      .join(""),
  responses: (n) => {
    const item = { id: `msg_${n}`, type: "message" };
    const at = { item_id: item.id, output_index: n, content_index: 0 };
    const part = { type: "output_text", text: "" };
    return [
      { type: "response.output_item.added", output_index: n, item },
      { type: "response.content_part.added", ...at, part },
      { type: "response.output_text.delta", ...at, delta: "hi" },
      { type: "response.content_part.done", ...at, part },
      { type: "response.output_item.done", output_index: n, item },
    ]
      .map(ev)
      .join("");
  },
};
const FRAMES: Record<Api, Record<Frame, string>> = {
  messages: {
    output: OUTPUT.messages(0),
    usage: USAGE,
    stop: STOP,
    refusing: ev({ type: "error", error: { type: "overloaded_error", message: "x" } } as {
      type: string;
    }),
    erring: ev({ type: "error", error: { type: "invalid_request_error", message: "x" } } as {
      type: string;
    }),
    quiet: ev({ type: "ping" }),
  },
  responses: {
    output: OUTPUT.responses(0),
    usage: ev({
      type: "response.completed",
      response: { id: "r", usage: { input_tokens: 10, output_tokens: 5 } },
    } as { type: string }),
    stop: ev({ type: "keepalive" }),
    refusing: ev({ type: "error", code: "server_error", message: "x" } as { type: string }),
    erring: ev({ type: "error", code: "invalid_prompt", message: "x" } as { type: string }),
    quiet: ev({ type: "keepalive" }),
  },
};
const OPEN: Record<Api, string> = {
  messages: START,
  responses: ev({ type: "response.created", response: { id: "r" } } as { type: string }),
};
/** `frames` as a stream sends them: each output frame the next block. */
const render = (api: Api, frames: ReadonlyArray<Frame>) => {
  let blocks = 0;
  return frames.map((f) => (f === "output" ? OUTPUT[api](blocks++) : FRAMES[api][f])).join("");
};

/** What the relay must record for `frames`, written from its rules, not from its code. */
const expected = (api: Api, frames: ReadonlyArray<Frame>) => {
  const log: Array<string> = [];
  let output = false;
  let holding = false;
  const tell = (o: string) => {
    if (!log.some((l) => l !== "settle" && l !== "cut")) log.push(o);
  };
  // One end per call: the first settle or cut asked for.
  const end = (e: "settle" | "cut") => {
    if (!log.includes("settle") && !log.includes("cut")) log.push(e);
  };
  for (const f of frames) {
    if (f === "refusing" || f === "erring") {
      // An error frame is the stream's last word: nothing held is sent, and the call is cut. It
      // says what the call was only when no output was sent or is to be sent before it.
      const data = FRAMES[api][f].split("data: ")[1] as string;
      const r = parse(text(data.trim()));
      if (!output) tell("error" in r ? "other" : refusingFrame(r.value) ? "refusal" : "other");
      end("cut");
      return log;
    }
    const usage = api === "messages" ? f === "usage" : f === "usage";
    const settles = api === "messages" ? f === "stop" && holding : f === "usage";
    if (usage) holding = true;
    if (holding) {
      if (!settles) continue;
      end("settle");
      holding = false;
      // Released once settled: the usage event counts as output.
      if (!output) tell("model-response");
      output = true;
      continue;
    }
    if (f === "quiet" || (api === "responses" && f === "stop")) continue;
    if (!output) tell("model-response");
    output = true;
  }
  // The stream's end: unsettled, the call is cut; the provider ended it.
  end("cut");
  if (!output) tell("refusal");
  return log;
};

const orders = (n: number): Array<Array<Frame>> =>
  n === 0
    ? [[]]
    : orders(n - 1).flatMap((o) =>
        (Object.keys(FRAMES.messages) as Array<Frame>).map((f) => [...o, f]),
      );

describe("what is recorded is how the stream ended, for every order of frames (review 7, I7b)", () => {
  for (const api of ["messages", "responses"] as const)
    it(`${api}: every order of up to four frames`, async () => {
      let cases = 0;
      for (let n = 0; n <= 4; n++)
        for (const frames of orders(n)) {
          const { ended, log } = await run(api, text(OPEN[api] + render(api, frames)));
          // An error frame, or the provider's own end, closes the CLI's stream.
          expect([frames, ended]).toEqual([frames, "close"]);
          const kinds = (l: ReadonlyArray<string>) => [
            l.filter((x) => x !== "settle" && x !== "cut"),
            l.filter((x) => x === "settle" || x === "cut"),
          ];
          expect([frames, ...kinds(log)]).toEqual([frames, ...kinds(expected(api, frames))]);
          cases++;
        }
      expect(cases).toBe(1 + 6 + 36 + 216 + 1296);
    });
});

describe("named survivors of review 7 (R1, R4, A2)", () => {
  it("a stream whose every line ends in CR LF is read as the same stream (R1)", async () => {
    const lf = START + render("messages", ["output"]) + USAGE + STOP;
    const crlf = lf.replaceAll("\n", "\r\n");
    const [a, b] = [await run("messages", text(lf)), await run("messages", text(crlf))];
    expect(b).toEqual(a);
    expect(a).toEqual({ ended: "close", log: ["model-response", "settle"] });
  });

  it("bytes that are no UTF-8, before any output, are the provider's: a refusal (R4)", async () => {
    const bytes = new Uint8Array([...text(START), 0xff, ...text("\n\n")]);
    const r = await run("messages", bytes);
    expect(r).toEqual({ ended: "error", log: ["cut", "refusal"] });
  });

  it("an ending event that does not say what it ends, or a fragment with no identity, is relayed: nothing is cut for its shape (A2)", async () => {
    for (const frame of [
      ev({ type: "content_block_stop" }),
      ev({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } as {
        type: string;
      }),
      ev({
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        delta: "hi",
      } as { type: string }),
      // An identity that is neither a name nor a number places nothing.
      ev({
        type: "content_block_delta",
        index: true,
        delta: { type: "text_delta", text: "hi" },
      } as {
        type: string;
      }),
      ev({
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: null,
        delta: "hi",
      } as { type: string }),
    ]) {
      const api = frame.includes("response.") ? "responses" : "messages";
      const r = await run(api, text(OPEN[api] + frame));
      expect([frame, r.ended, r.log]).toEqual([frame, "close", ["model-response", "cut"]]);
    }
  });
});

describe("the call's end at the record, each write asked again when it fails once; a cancel that reaches the provider (review 7, I4, I9)", () => {
  /** A record whose writes of each kind in `fails` fail their first `times` asks. */
  const failing = (fails: Set<string>, times = 1) => {
    const log: Array<string> = [];
    const failed = new Map<string, number>();
    const write = (kind: string) => async () => {
      if (fails.has(kind) && (failed.get(kind) ?? 0) < times) {
        failed.set(kind, (failed.get(kind) ?? 0) + 1);
        log.push(`${kind}:fail`);
        throw new Error(`${kind} failed`);
      }
      log.push(kind);
    };
    const ledger: Ledger = {
      settle: write("settle"),
      cut: write("cut"),
      answered: async () => {},
    };
    return { ledger, log };
  };
  const callWith = (ledger: Ledger, abort: () => void = () => {}): Call => ({
    ...mk("messages").call,
    ledger,
    abort,
  });

  it("a settle at nothing that fails once is asked again: a provider's error is not cut", async () => {
    const { ledger, log } = failing(new Set(["settle"]));
    const res = await relay(callWith(ledger), new Response("{}", { status: 500 }));
    expect([res.status, log]).toEqual([500, ["settle:fail", "settle"]]);
  });

  it("a settle of usage that fails once is asked again, and settles: the usage sent", async () => {
    const { ledger, log } = failing(new Set(["settle"]));
    const r = await drain(
      await relay(
        callWith(ledger),
        unkind({ status: 200, headers: {}, bytes: text(START + USAGE + STOP) }).response,
      ),
    );
    expect([r.ended, log]).toEqual(["close", ["settle:fail", "settle"]]);
  });

  it("a settle of usage that fails twice is cut: the usage never sent", async () => {
    const { ledger, log } = failing(new Set(["settle"]), 2);
    const r = await drain(
      await relay(
        callWith(ledger),
        unkind({ status: 200, headers: {}, bytes: text(START + USAGE + STOP) }).response,
      ),
    );
    expect([r.ended, log]).toEqual(["error", ["settle:fail", "settle:fail", "cut"]]);
  });

  it("a cut that fails once is asked again", async () => {
    const { ledger, log } = failing(new Set(["cut"]));
    const r = await drain(
      await relay(
        callWith(ledger),
        unkind({ status: 200, headers: {}, bytes: text(START) }).response,
      ),
    );
    expect([r.ended, log]).toEqual(["close", ["cut:fail", "cut"]]);
  });

  it("the relay's cancel reaches the provider's stream before its abort ends it, on every path", async () => {
    // The abort fails the provider's stream, as the handler's does: a cancel after it reaches nothing.
    const provider = (bytes: Uint8Array) => {
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const seen = { cancelled: false };
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          ctl = c;
          c.enqueue(bytes);
        },
        pull: () => new Promise(() => {}),
        cancel() {
          seen.cancelled = true;
        },
      });
      return { body, seen, abort: () => ctl.error(new Error("aborted")) };
    };
    for (const [name, status, bytes, cancels] of [
      ["a provider's error past its bound", 500, new Uint8Array(70 * 1024), false],
      ["a stop", 200, text(`${START}not a field\n\n`), false],
      ["the CLI's cancel", 200, text(START + render("messages", ["output"])), true],
    ] as const) {
      const p = provider(bytes);
      const { ledger } = failing(new Set());
      const res = await relay(callWith(ledger, p.abort), new Response(p.body, { status }));
      const reader = res.body?.getReader();
      if (cancels) {
        await reader?.read();
        await reader?.cancel();
      } else
        for (;;) {
          const r = await reader?.read().catch(() => ({ done: true }));
          if (r === undefined || r.done) break;
        }
      expect([name, p.seen.cancelled]).toEqual([name, true]);
    }
  });
});
