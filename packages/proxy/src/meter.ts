// What a request may cost before it is sent (its reservation), and what it did cost once the
// provider says (its settle). A job is metered in dollars where its model has a price and it pays
// by the token (an API key); otherwise, for a model with no price (most OpenRouter names) or on a
// ChatGPT plan, in weighted tokens: input + cache writes + 5 × output.
//
// The reservation is what stands if the call is cut before its usage arrives, so it covers every
// price that can apply to this request, and only those:
// - input: the body's bytes plus `FRAMING`, never fewer tokens than bytes; each image at most
//   `IMAGE_TOKENS`, whatever its bytes;
// - input price: a cache write's where a write can happen, the long write's where a one-hour TTL
//   is asked for (Messages: `cache_control`; Responses: always, since the API caches any prompt
//   on its own and bills the write), else the plain input price;
// - output: the request's own bound, `max_tokens` or `max_output_tokens`; Codex sends none, so
//   `DEFAULT_OUTPUT` then, and the request is left as it came;
// - the long-context tier, for input and output alike, only where the input can pass the model's
//   threshold.
// The settle prices what the provider reports at that request's own tier (`Price.requestCostUsd`).
// What it reports without a price to it (a Messages cache write named by no TTL) is read at the
// dearest price the reservation covered (`messagesUsage`).
import { Price } from "@mergeloop/core";
import * as Option from "effect/Option";
import type { Api, Grant } from "./grant.ts";
import type { Json } from "./json.ts";

/** Tokens a request's framing (roles, tool wiring) may add beyond its bytes. Pending L8. */
export const FRAMING = 2_000;

/**
 * The most tokens one image can cost on either provider, whatever its bytes: above both vendors'
 * own maxima for an image after their resizing. Pending L8.
 */
export const IMAGE_TOKENS = 6_000;

/** Output reserved when a request names no bound: Codex never does. */
export const DEFAULT_OUTPUT = 32_000;

/** How much an output token weighs against an input token where a job is metered in tokens. */
export const OUTPUT_WEIGHT = 5;

/**
 * Every field a recorded request carries whose value changes what the request can bill, and how
 * the reservation covers it. A test reads every field of the closed shape: each is here or in
 * `UNPRICED`, so a field a new recording brings is placed before it is sent.
 */
export const PRICED: Readonly<Record<string, string>> = {
  model: "exactly the granted model (request.ts), priced as itself",
  max_tokens: "the output reserved",
  max_output_tokens: "the output reserved; DEFAULT_OUTPUT when absent (the stated exception)",
  cache_control: "a cache write's price where one is asked",
  ttl: "the long write's price for `1h`",
  type: "a provider tool or a file block is refused (deny.ts); each image block counted",
  tools: "only the CLIs' own tools; a provider's is refused (deny.ts)",
  source: "an image counted at IMAGE_TOKENS at least",
  data: "an image counted at IMAGE_TOKENS at least",
  media_type: "only the raster kinds recorded",
  image_url: "an inline image counted at IMAGE_TOKENS at least",
  detail: "only the details recorded (`high`): an image at IMAGE_TOKENS",
  thinking: "thinking is output, within the output reserved",
  display: "what thinking shows: output, within the output reserved",
  effort: "more or less output, within the output reserved",
  reasoning: "reasoning is output, within the output reserved",
  reasoning_effort: "more or less output, within the output reserved",
  summary: "a reasoning summary is output, within the output reserved",
  verbosity: "more or less output, within the output reserved",
  output_config: "its effort: output, within the output reserved",
  context_management: "only clears what is sent: less input",
  edits: "only clears what is sent: less input",
  keep: "only clears what is sent: less input",
  prompt_cache_key: "where the cache is looked: a read costs less than input",
  store: "only `false` is sent (deny.ts)",
  external_web_access: "the search tool it belongs to is taken out before sending (deny.ts)",
};

/**
 * The fields whose value changes no price: text and ids, counted as the bytes they are, and the
 * CLIs' own tools' schemas.
 */
export const UNPRICED: ReadonlySet<string> = new Set([
  "$schema",
  "additionalProperties",
  "allow_large",
  "annotations",
  "arguments",
  "audio_url",
  "call_id",
  "cell_id",
  "chars",
  "client_metadata",
  "cmd",
  "command",
  "content",
  "context",
  "dangerouslyDisableSandbox",
  "default",
  "definition",
  "description",
  "duration_ms",
  "encrypted",
  "encrypted_content",
  "enum",
  "exclusiveMinimum",
  "file_path",
  "fork_context",
  "fork_turns",
  "format",
  "header",
  "id",
  "include",
  "input",
  "input_schema",
  "interrupt",
  "is_error",
  "items",
  "justification",
  "label",
  "limit",
  "login",
  "maximum",
  "message",
  "messages",
  "metadata",
  "minItems",
  "minimum",
  "name",
  "new_string",
  "objective",
  "offset",
  "old_string",
  "options",
  "output",
  "pages",
  "parallel_tool_calls",
  "parameters",
  "path",
  "path_prefix",
  "prefix_rule",
  "properties",
  "question",
  "questions",
  "replace_all",
  "required",
  "role",
  "root_turn_id",
  "sandbox_permissions",
  "session_id",
  "shell",
  "signature",
  "status",
  "stream",
  "strict",
  "syntax",
  "system",
  "target",
  "targets",
  "task_name",
  "terminate",
  "text",
  "thread_id",
  "timeout",
  "timeout_ms",
  "title",
  "token_budget",
  "tool_choice",
  "tool_use_id",
  "tty",
  "turn_id",
  "user_id",
  "workdir",
  "x-codex-installation-id",
  "x-codex-turn-metadata",
  "x-codex-window-id",
  "yield_time_ms",
]);

/** What a job's spend is counted in. */
export type Unit = "usd" | "tokens";

/** Dollars where the model is priced and billed per token; weighted tokens otherwise. */
export const unitOf = (grant: Grant): Unit =>
  grant.credential.kind === "apiKey" && Option.isSome(Price.of(grant.model)) ? "usd" : "tokens";

/** A request's reservation, and what it rests on. */
export interface Reservation {
  readonly unit: Unit;
  readonly amount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly writes: "none" | "short" | "long";
  readonly long: boolean;
}

type Obj = { readonly [k: string]: Json };
const isObj = (v: Json): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** Every object in `v`, at any depth. */
function* objects(v: Json): Generator<Obj> {
  if (Array.isArray(v)) for (const x of v) yield* objects(x as Json);
  else if (isObj(v)) {
    yield v;
    for (const x of Object.values(v)) yield* objects(x);
  }
}

/** What a request may cost, before it is sent: `bytes` is the length of the body sent. */
export const reserve = (api: Api, grant: Grant, value: Json, bytes: number): Reservation => {
  let images = 0;
  let writes: Reservation["writes"] = api === "responses" ? "short" : "none";
  for (const o of objects(value)) {
    if (o.type === "image" && isObj(o.source as Json)) {
      const data = (o.source as Obj).data;
      images += Math.max(0, IMAGE_TOKENS - (typeof data === "string" ? data.length : 0));
    }
    if (o.type === "input_image") {
      const url = o.image_url;
      images += Math.max(0, IMAGE_TOKENS - (typeof url === "string" ? url.length : 0));
    }
    const cc = o.cache_control;
    if (isObj(cc as Json))
      writes = (cc as Obj).ttl === "1h" ? "long" : writes === "long" ? "long" : "short";
  }
  const inputTokens = bytes + FRAMING + images;
  const body = isObj(value) ? value : {};
  const bound = api === "messages" ? body.max_tokens : body.max_output_tokens;
  const outputTokens =
    typeof bound === "number" && Number.isSafeInteger(bound) && bound > 0 ? bound : DEFAULT_OUTPUT;
  const long = Option.match(Price.longContextOf(grant.model), {
    onNone: () => false,
    onSome: (lc) => inputTokens > lc.threshold,
  });
  const unit = unitOf(grant);
  if (unit === "tokens")
    return {
      unit,
      amount: inputTokens + OUTPUT_WEIGHT * outputTokens,
      inputTokens,
      outputTokens,
      writes,
      long,
    };
  const price = Option.getOrThrow(Price.requestPrice(grant.model, inputTokens));
  const perInput =
    writes === "long" ? price.cacheWriteLong : writes === "short" ? price.cacheWrite : price.input;
  const amount =
    (inputTokens * Math.max(perInput, price.input) + outputTokens * price.output) / 1e6;
  return { unit, amount, inputTokens, outputTokens, writes, long };
};

/** What a request cost, from the usage the provider reported, in the job's unit. */
export const settle = (grant: Grant, usage: Price.Usage): number =>
  unitOf(grant) === "usd"
    ? Option.getOrThrow(Price.requestCostUsd(usage, grant.model))
    : usage.input + usage.cacheWrite + usage.cacheWriteLong + OUTPUT_WEIGHT * usage.output;

/**
 * The usage a Messages API stream reported: its `message_start`, then each `message_delta`. The
 * counts are cumulative, so each is the highest any event named: a later, higher count is read,
 * and a later zero lowers nothing (whether the API ever sends one is a live check; this reading
 * cannot read less). Undefined fields count none.
 *
 * A write the stream names by its TTL is priced as named. A write it does not name is priced at
 * the dearest TTL the request asked for, `writes` as its reservation read it: the short one where
 * the request asked only for that, else the long one. So the reservation covers these too.
 */
export const messagesUsage = (
  writes: Reservation["writes"],
  start: Json,
  ...deltas: ReadonlyArray<Json>
): Price.Usage => {
  const n = (o: Json, k: string): number | undefined => {
    if (!isObj(o)) return undefined;
    const v = o[k];
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
  };
  const all = [start, ...deltas];
  const pick = (k: string, of: (o: Json) => Json = (o) => o) =>
    all.reduce<number>((m, o) => Math.max(m, n(of(o), k) ?? 0), 0);
  const creation = (o: Json) =>
    isObj(o) && isObj(o.cache_creation as Json) ? (o.cache_creation as Json) : null;
  const short = pick("ephemeral_5m_input_tokens", creation);
  const long = pick("ephemeral_1h_input_tokens", creation);
  const unnamed = Math.max(0, pick("cache_creation_input_tokens") - short - long);
  return {
    input: pick("input_tokens"),
    cacheRead: pick("cache_read_input_tokens"),
    cacheWrite: short + (writes === "short" ? unnamed : 0),
    cacheWriteLong: long + (writes === "short" ? 0 : unnamed),
    output: pick("output_tokens"),
  };
};

/**
 * The usage a Responses API answer reported: its input counts the cache's reads and writes too,
 * and its output the reasoning. Which field names OpenAI's writes is a live check: an answer
 * that names none has all its uncached input priced as a short write, the dearer reading, as
 * OpenAI writes any prompt it caches; one that names the writes, even as none, is read as named.
 */
export const responsesUsage = (usage: Json): Price.Usage => {
  const n = (o: Json, k: string): number => {
    if (!isObj(o)) return 0;
    const v = o[k];
    return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
  };
  const input = n(usage, "input_tokens");
  const details = isObj(usage) ? (usage.input_tokens_details as Json) : null;
  const read = Math.min(input, n(details, "cached_tokens"));
  const named = (o: Json, k: string) => isObj(o) && typeof o[k] === "number";
  const written = Math.min(
    input - read,
    named(details, "cache_write_tokens")
      ? n(details, "cache_write_tokens")
      : named(usage, "cache_write_input_tokens")
        ? n(usage, "cache_write_input_tokens")
        : input - read,
  );
  return {
    input: input - read - written,
    cacheRead: read,
    cacheWrite: written,
    cacheWriteLong: 0,
    output: n(usage, "output_tokens"),
  };
};
