import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { type Call, MAX_LINE, relay } from "../src/relay.ts";
import { drain, str } from "./upstream.ts";

const fixture = () => {
  const ends: Array<string> = [];
  const call: Call = {
    api: "messages",
    grant: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      credential: {
        kind: "apiKey",
        key: Redacted.make("sk-ant-PLANTED-review-regression-credential"),
      },
    },
    token: "job_PLANTED-review-regression-token",
    ledger: {
      settle: async () => {
        ends.push("settle");
      },
      cut: async () => {
        ends.push("cut");
      },
      answered: async () => {},
    },
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  return { call, ends };
};

it("releases a held stream below MAX_LINE even with many small events", async () => {
  const { call, ends } = fixture();
  const opening =
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n';
  const usage =
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n';
  const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
  const held = usage + "data:\n\n".repeat(135_000) + stop;
  expect(new TextEncoder().encode(held).length).toBeLessThan(MAX_LINE);
  const result = await drain(await relay(call, new Response(opening + held)));
  expect(ends).toEqual(["settle"]);
  expect(result.ended).toBe("close");
  expect(str(result.bytes)).toContain(usage);
  expect(str(result.bytes)).toContain(stop);
});
