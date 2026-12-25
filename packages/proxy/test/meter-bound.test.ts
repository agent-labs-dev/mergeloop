import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import type { Grant } from "../src/grant.ts";
import { encode } from "../src/json.ts";
import { messagesUsage, reserve, settle } from "../src/meter.ts";

it("covers an unsplit Messages cache write when the request asks for the short TTL", () => {
  const grant: Grant = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    credential: { kind: "apiKey", key: Redacted.make("sk-test") },
  };
  const body = {
    model: grant.model,
    max_tokens: 1,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "x".repeat(10_000), cache_control: { type: "ephemeral" } }],
      },
    ],
  };
  const reservation = reserve("messages", grant, body, encode(body).length);
  // The same worst-case token bound as meter.test.ts, passed through the usage reader.
  // Omitting the optional TTL split is explicitly supported by messagesUsage.
  const usage = messagesUsage(
    reservation.writes,
    { input_tokens: 0, cache_creation_input_tokens: reservation.inputTokens },
    [{ output_tokens: reservation.outputTokens }],
  );
  expect(settle(grant, usage)).toBeLessThanOrEqual(reservation.amount + 1e-12);
});
