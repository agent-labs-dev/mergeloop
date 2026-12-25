import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { type Call, relay } from "../src/relay.ts";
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

const start =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n';
const usage =
  'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n';
const stop = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

for (const name of ["message_delta", "message_stop"]) {
  it(`cuts a ${name} whose non-JSON data the strict reader refuses`, async () => {
    const { call, ends } = fixture();
    const bad = `event: ${name}\ndata: not JSON\n\n`;
    const result = await drain(await relay(call, new Response(start + usage + bad + stop)));
    expect(ends).toEqual(["cut"]);
    expect(result.ended).toBe("error");
    expect(str(result.bytes)).not.toContain(bad);
  });
}
