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

it("relays non-money JSON deeper than the strict reader accepts", async () => {
  const { call } = fixture();
  const data = "[".repeat(20_000) + '"ordinary output"' + "]".repeat(20_000);
  const event = `event: future.output\ndata: ${data}\n\n`;
  const result = await drain(await relay(call, new Response(event)));
  expect(result.ended).toBe("close");
  expect(str(result.bytes)).toBe(event);
});
