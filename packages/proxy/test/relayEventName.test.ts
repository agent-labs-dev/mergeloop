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

it("a JSON type cannot inject an unheld usage event into the CLI stream", async () => {
  const { call, ends } = fixture();
  const type =
    'message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\nevent: ping';
  const original = JSON.stringify({ type });
  const result = await drain(await relay(call, new Response(`data: ${original}\n\n`)));
  // This is one ordinary event, not a usage event. No event header may turn the
  // escaped line feeds in its JSON type into additional SSE fields or events.
  expect(ends).toEqual(["cut"]);
  expect(str(result.bytes)).not.toContain('event: message_delta\ndata: {"type":"message_delta"');
});
