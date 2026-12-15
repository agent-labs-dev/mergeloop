// Honest OpenAI Responses streams of the shapes review 9 (K3) found the providers and their readers
// allow: each hand-written, small, and modelled on public source only, never on a call to a
// provider. Read on 2026-12-15 from:
// - openai/openai-node, `src/lib/responses/ResponseStream.ts`:
//   https://raw.githubusercontent.com/openai/openai-node/master/src/lib/responses/ResponseStream.ts
//   (items kept open in a map by output index, put back in order; interim `response.in_progress`);
// - openai/openai-node, `tests/lib/response-stream-sparse.test.ts`:
//   https://raw.githubusercontent.com/openai/openai-node/master/tests/lib/response-stream-sparse.test.ts
//   (sparse output indices 7 and 99; a function call with no id; `response.in_progress` while an
//   item is open);
// - openai/openai-node, `tests/lib/response-accumulator-item-identity.test.ts`:
//   https://raw.githubusercontent.com/openai/openai-node/master/tests/lib/response-accumulator-item-identity.test.ts
//   (events of two items interleaved; an item's id given at its completion);
// - openai/codex, `codex-rs/codex-api/src/sse/responses.rs`:
//   https://raw.githubusercontent.com/openai/codex/main/codex-rs/codex-api/src/sse/responses.rs
//   (`response.metadata` and `codex.response.metadata`; a custom tool call's input keyed by
//   `item_id` or else `call_id`; a late `data: [DONE]`; an unknown kind skipped).
// Each stream opens with `response.created` and ends with a `response.completed` carrying usage.
// An event that is the string `[DONE]` is data that is no JSON, sent with no `event:` line.
// `raw`: whole streams as text. For data only text can hold (review 10, L1): a surrogate pair split
// across two deltas, an integer past 2^53 in metadata, a tool schema echoed two levels deeper than
// a request may nest; `JSON.parse` reads each, the strict reader refuses each. And what any request
// this proxy sends may be echoed as: its tools at the deepest a request may nest, one level deeper
// in `response.completed`; its largest whole number and a number in the provider's own form.
import honest from "./honest.json" with { type: "json" };

export type HonestEvent = ({ readonly type: string } & Record<string, unknown>) | "[DONE]";

export const HONEST = honest as unknown as {
  readonly responses: ReadonlyArray<{
    readonly name: string;
    readonly source: string;
    readonly events: ReadonlyArray<HonestEvent>;
  }>;
  readonly raw: ReadonlyArray<{
    readonly name: string;
    readonly api: "messages" | "responses";
    readonly source: string;
    readonly sse: string;
  }>;
};
