// No operation's cost or limit depends on how many events were held, or how deep a provider's data
// nests (review 11, f3, f4). Held events are bounded by their bytes as received (`MAX_LINE`): the
// smallest event that is held, `data:` and a blank line, is 7 bytes, so at most
// floor(MAX_LINE / 7) events are ever held. Each test is at the largest count or depth the bound
// allows. `JSON.parse` reads the deepest data `MAX_LINE` holds, on Node and on the Workers runtime
// alike, so such data is JSON, relayed as it came and walked by the scan without recursion.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { type Call, MAX_LINE, relay } from "../src/relay.ts";
import { utf8Length } from "../src/scan.ts";
import { drain, str, text } from "./upstream.ts";

const KEY = "sk-ant-api03-PLANTED0scale0Q7vX2mN9pL4kR8tY6wE1zA5";
const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
});
const run = async (api: Api, body: string) => {
  const log: Array<string> = [];
  const call: Call = {
    api,
    grant: grant(api),
    token: "job_c2NhbGUtdG9rZW4tZm9yLXRoZS10ZXN0cy0wMDAwMDAwMA",
    ledger: {
      settle: async () => void log.push("settle"),
      cut: async () => void log.push("cut"),
      answered: async () => {},
    },
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const { bytes, ended } = await drain(await relay(call, new Response(text(body))));
  return { written: str(bytes), ended, log };
};

const START =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
const USAGE =
  'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

describe("as many held events as the bound allows go whole once settled (review 11, f3)", () => {
  // The held events: the usage, `n` of the smallest, and the end, at most MAX_LINE as received.
  const most = (unit: string) =>
    Math.floor((MAX_LINE - utf8Length(USAGE) - utf8Length(STOP)) / utf8Length(unit));
  for (const [name, unit, written] of [
    ["empty data, 7 bytes: the most there can be", "data:\n\n", "data: \n\n"],
    ["a comment before empty data", ":\ndata:\n\n", "data: \n\n"],
    ["a usage event each, as small as one is", 'data:{"type":"message_delta"}\n\n', null],
  ] as const)
    it(name, async () => {
      const n = most(unit);
      if (unit === "data:\n\n") expect(n).toBeGreaterThan(149_000);
      const r = await run("messages", START + USAGE + unit.repeat(n) + STOP);
      expect([r.ended, r.log]).toEqual(["close", ["settle"]]);
      expect(r.written.endsWith('event: message_stop\ndata: {"type":"message_stop"}\n\n')).toBe(
        true,
      );
      if (written !== null) expect(r.written.split(written).length - 1).toBe(n);
      // One more is past the bound: cut, and nothing held is sent.
      const over = await run("messages", START + USAGE + unit.repeat(n + 1) + STOP);
      expect([over.ended, over.log, over.written.includes("message_delta")]).toEqual([
        "error",
        ["cut"],
        false,
      ]);
    });

  it("events not held, as many as one chunk brings, go in one write", async () => {
    const n = 300_000;
    const r = await run("messages", START + "data:\n\n".repeat(n) + USAGE + STOP);
    expect([r.ended, r.log, r.written.split("data: \n\n").length - 1]).toEqual([
      "close",
      ["settle"],
      n,
    ]);
  });
});

describe("no walk recurses on how deep a provider's data nests (review 11, f4)", () => {
  // Each shape at the deepest one event's data can be within MAX_LINE.
  const room = MAX_LINE - utf8Length("event: future.output\ndata: \n\n");
  const SHAPES: ReadonlyArray<readonly [string, string, string, string]> = [
    ["arrays", "[", "]", '"x"'],
    ["objects", '{"a":', "}", '"x"'],
    ["arrays and objects alternating", '[{"a":', "}]", '"x"'],
  ];
  const deepest = (open: string, close: string, leaf: string) => {
    const d = Math.floor((room - leaf.length) / (open.length + close.length));
    return open.repeat(d) + leaf + close.repeat(d);
  };
  for (const [name, open, close, leaf] of SHAPES) {
    it(`${name}: relayed as it came`, async () => {
      const data = deepest(open, close, leaf);
      expect(() => JSON.parse(data)).not.toThrow();
      const event = `event: future.output\ndata: ${data}\n\n`;
      expect(utf8Length(event)).toBeLessThanOrEqual(MAX_LINE);
      const r = await run("messages", event);
      expect([r.ended, r.written === event]).toEqual(["close", true]);
    });
    it(`${name}: a secret at the bottom is found`, async () => {
      const data = deepest(open, close, JSON.stringify(KEY));
      const r = await run("messages", `event: future.output\ndata: ${data}\n\n`);
      expect([r.ended, r.written.includes("PLANTED0scale")]).toEqual(["error", false]);
    });
  }
  it("data `JSON.parse` does not read, however deep, is relayed as text", async () => {
    const data = "[".repeat(room - 1);
    const event = `event: future.output\ndata: ${data}\n\n`;
    const r = await run("messages", event);
    expect([r.ended, r.written === event]).toEqual(["close", true]);
  });
});
