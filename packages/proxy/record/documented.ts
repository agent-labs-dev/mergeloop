// Every streaming event the providers publish, as their own references show it: never from a call
// to a provider. Read on 2026-12-14 from:
// - Anthropic, "Streaming messages": https://platform.claude.com/docs/en/build-with-claude/streaming
//   (its four example streams; the web search stream's result list, elided there with `...`, is
//   closed after its one result);
// - Anthropic, "Refusals and fallback":
//   https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback (a refusal's
//   `stop_details`, with every field it documents, on a stream's `message_delta`);
// - OpenAI, "Responses streaming events":
//   https://developers.openai.com/api/reference/resources/responses/streaming-events.md (each of
//   its 59 events' examples);
// - OpenAI, "Create a model response":
//   https://developers.openai.com/api/reference/resources/responses/methods/create.md (its example
//   stream).
import documented from "./documented.json" with { type: "json" };

type Event = { readonly type: string } & Record<string, unknown>;

export const DOCUMENTED = documented as unknown as {
  readonly messages: { readonly streams: ReadonlyArray<ReadonlyArray<Event>> };
  readonly responses: {
    readonly events: Readonly<Record<string, Event>>;
    readonly stream: ReadonlyArray<Event>;
  };
};
