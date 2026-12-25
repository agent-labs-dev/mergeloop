// What of a provider's own words reaches the CLI: its errors, error frames and headers. Nothing of
// the provider's is copied. An error is built here from fields whose values are constants of ours,
// members of a closed set, or digits: a type and a code from the lists below; a message this code
// writes for one the pinned Claude Code parses (`MESSAGES`), from the digits it read and the job's
// own model (a name the provider gives must be that one), else a message of this code's own; a
// plan's reset times as numbers; a failed response's id minted here. Headers pass as values of
// their kind. So an echo of the key, in any letter case or encoding, has nowhere to go. `leaks` is a
// second line over what is written: a body that still holds a secret, in any of the forms an echo
// could take, is replaced by one of constants (`WITHHELD`). The model's own output is the relay's
// (`relay.ts`).
//
// What is a refusal (for the job-wide "unavailable", §5.3): a generation request the provider
// answered 401/402/403/429/5xx, or a stream whose error frame names the key, its account or
// credit, a limit, an overload or the provider's own failure (the Rust's classes, `claude.rs`).
import type { Api } from "./grant.ts";
import type { Json } from "./json.ts";
import { parse } from "./json.ts";

/** The most an error the CLI gets may be: what this code writes is far smaller. */
export const MAX_ERROR = 64 * 1024;

/** A run of this many characters of a secret, in any of its forms, is a leak. */
export const SECRET_RUN = 8;

/**
 * The forms of a secret the proxy looks for, the whole list: anything else is out of its reach.
 * Each is matched in any letter case.
 * - the secret itself, and URL-encoded (`encodeURIComponent`);
 * - base64, in the standard alphabet and in the URL-safe one: the characters that encode the
 *   secret's bytes alone, at each of the three byte alignments it could have within a longer
 *   encoded text. Padded and unpadded encodings of the secret alone hold the first, so both are
 *   caught;
 * - hex.
 * Not on the list, so not looked for: base32, decimal, any other encoding, compression or cipher,
 * a secret reversed, or one with other characters between its own.
 */
export const secretForms = (secret: string): ReadonlyArray<string> => {
  if (secret === "") return [];
  const bytes = new TextEncoder().encode(secret);
  const out = new Set<string>([secret, encodeURIComponent(secret), hex(bytes)]);
  for (let at = 0; at < 3; at++) {
    // Encoded after `at` bytes of anything, before two more: only the characters whose six bits
    // all come from the secret are its own.
    const framed = new Uint8Array(at + bytes.length + 2);
    framed.set(bytes, at);
    const b64 = btoa(Array.from(framed, (b) => String.fromCharCode(b)).join(""));
    const own = b64.slice(Math.ceil((8 * at) / 6), Math.floor((8 * (at + bytes.length)) / 6));
    out.add(own);
    out.add(own.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...out].filter((f) => f !== "");
};

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The forms, lowercased: how every match reads them. */
const forms = (secret: string): ReadonlyArray<string> =>
  secretForms(secret).map((f) => f.toLowerCase());

/**
 * Whether `s` holds a run of `SECRET_RUN` characters (or a whole secret shorter than that) of any
 * secret, in any of its forms, whatever the letter case.
 */
export const leaks = (s: string, secrets: ReadonlyArray<string>): boolean => {
  const lower = s.toLowerCase();
  for (const secret of secrets)
    for (const f of forms(secret)) {
      const run = Math.min(SECRET_RUN, f.length);
      for (let i = 0; run > 0 && i + run <= f.length; i++)
        if (lower.includes(f.slice(i, i + run))) return true;
    }
  return false;
};

/**
 * Whether `s` holds a whole secret, in any of its forms, whatever the letter case: what no model
 * output can hold by chance, as a run of 8 can (a key's prefix is public).
 */
export const holdsSecret = (s: string, secrets: ReadonlyArray<string>): boolean => {
  const lower = s.toLowerCase();
  return secrets.some((secret) => secret !== "" && forms(secret).some((f) => lower.includes(f)));
};

/**
 * Each response header the CLIs read, and the values it may have; any other stays here. A
 * provider's request id is not copied: it is the provider's text, and no CLI needs it.
 */
const HEADER_VALUES: Readonly<Record<string, RegExp>> = {
  "retry-after": /^\d{1,6}$/,
  "retry-after-ms": /^\d{1,9}$/,
  "x-should-retry": /^(true|false)$/,
};
export const RESPONSE_HEADERS: ReadonlySet<string> = new Set(Object.keys(HEADER_VALUES));

/** The allowlisted headers of `headers` whose values match their pattern and hold no secret. */
export const responseHeaders = (headers: Headers, secrets: ReadonlyArray<string>): Headers => {
  const out = new Headers();
  headers.forEach((value, name) => {
    const pattern = Object.hasOwn(HEADER_VALUES, name) ? HEADER_VALUES[name] : undefined;
    if (pattern?.test(value) === true && !leaks(value, secrets)) out.set(name, value);
  });
  return out;
};

/** Whether a provider's answer of `status` is a refusal: not the request's fault. */
export const refusingStatus = (status: number): boolean =>
  status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;

/** The error types both APIs name, as the CLIs read them. */
const TYPES: ReadonlySet<string> = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
  "billing_error",
  "timeout_error",
  "server_error",
  "insufficient_quota",
  "usage_limit_reached",
  "usage_not_included",
]);

/** The Responses API's error codes the pinned Codex reads. */
const CODES: ReadonlySet<string> = new Set([
  "context_length_exceeded",
  "rate_limit_exceeded",
  "insufficient_quota",
  "usage_limit_reached",
  "usage_not_included",
  "invalid_prompt",
  "invalid_api_key",
  "server_error",
  "server_is_overloaded",
  "model_not_found",
  "cyber_policy",
]);

/**
 * The provider messages the pinned Claude Code parses (found in its binary), each as a pattern
 * and the message this code writes for it from what the pattern read: digits, and the job's own
 * model, which must be the one named. No text of the provider's is written.
 */
const MESSAGES: ReadonlyArray<{
  readonly read: RegExp;
  readonly write: (digits: ReadonlyArray<string>, model: string) => string;
  /** Whether the pattern names the model: then the name must be the job's. */
  readonly names?: true;
}> = [
  {
    read: /^prompt is too long: (\d{1,8}) tokens > (\d{1,8}) maximum$/,
    write: ([a, b]) => `prompt is too long: ${a} tokens > ${b} maximum`,
  },
  {
    read: /^input length and `max_tokens` exceed context limit: (\d{1,8}) \+ (\d{1,8}) > (\d{1,8}), decrease input length or `max_tokens` and try again$/,
    write: ([a, b, c]) =>
      `input length and \`max_tokens\` exceed context limit: ${a} + ${b} > ${c}, decrease input length or \`max_tokens\` and try again`,
  },
  {
    read: /^max_tokens: (\d{1,8}) > (\d{1,8}), which is the maximum allowed number of output tokens for (.{1,128})$/,
    write: ([a, b], model) =>
      `max_tokens: ${a} > ${b}, which is the maximum allowed number of output tokens for ${model}`,
    names: true,
  },
  { read: /^Overloaded$/, write: () => "Overloaded" },
  {
    read: /^Your credit balance is too low to access the Anthropic API\. Please go to Plans & Billing to upgrade or purchase credits\.$/,
    write: () => CREDIT,
  },
];

/**
 * Anthropic's own words for an account out of credit: what Claude Code reads as the provider
 * unavailable. A 402 from any provider on the Messages API is written as this, since it is one.
 */
const CREDIT =
  "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

/** What a provider message is written as, from what it read; none if it is no message the CLI parses. */
const message = (said: Json | undefined, model: string): string | undefined => {
  if (typeof said !== "string") return undefined;
  for (const m of MESSAGES) {
    const found = m.read.exec(said);
    if (found === null) continue;
    const digits = found.slice(1).filter((d) => /^\d+$/.test(d));
    if (m.names === true && found[3] !== model) return undefined;
    return m.write(digits, model);
  }
  return undefined;
};

/** The refusals among the types and codes. */
const REFUSING: ReadonlySet<string> = new Set([
  "authentication_error",
  "permission_error",
  "billing_error",
  "rate_limit_error",
  "overloaded_error",
  "api_error",
  "invalid_api_key",
  "insufficient_quota",
  "rate_limit_exceeded",
  "server_error",
  "server_is_overloaded",
  "usage_limit_reached",
]);

type Obj = { readonly [k: string]: Json };
const isObj = (v: Json | undefined): v is Obj =>
  v !== undefined && v !== null && typeof v === "object" && !Array.isArray(v);

/** The error object a frame or body names: its `error`, a failed response's, or itself. */
const errorOf = (v: Json | undefined): Obj | undefined =>
  !isObj(v)
    ? undefined
    : isObj(v.error)
      ? v.error
      : isObj(v.response) && isObj(v.response.error)
        ? v.response.error
        : v;

/** Whether a stream's error frame names a refusal. */
export const refusingFrame = (frame: Json): boolean => {
  const e = errorOf(frame);
  return [e?.type, e?.code].some((n) => typeof n === "string" && REFUSING.has(n));
};

/** The type an error of `status` is reported as when the provider's is not on the list. */
const typeOf = (status: number): string =>
  status === 401
    ? "authentication_error"
    : status === 402
      ? "billing_error"
      : status === 403
        ? "permission_error"
        : status === 404
          ? "not_found_error"
          : status === 413
            ? "request_too_large"
            : status === 429
              ? "rate_limit_error"
              : status === 529
                ? "overloaded_error"
                : status >= 500
                  ? "api_error"
                  : "invalid_request_error";

const listed = (set: ReadonlySet<string>, v: Json | undefined): string | undefined =>
  typeof v === "string" && set.has(v) ? v : undefined;
/**
 * The shortest secret this deployment holds: a job's token is minted as `job_` and 43 characters
 * (`mintToken` in `job.ts`), never all digits; a provider's key is longer still (OpenRouter's 73
 * characters, Anthropic's about 108, OpenAI's about 164) and a ChatGPT access token is a JWT.
 */
export const SHORTEST_SECRET = 32;

/**
 * The most digits any slot writes: a count of tokens (8), a sequence number (9), a time in Unix
 * seconds (10). Below `SHORTEST_SECRET`, so no slot can hold a secret.
 */
export const MAX_DIGITS = 10;

/** A count of at most `digits` digits, or none. */
const count = (v: Json | undefined, digits: number): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && String(v).length <= digits
    ? v
    : undefined;

/**
 * A provider's error, built: its type and code only from the lists, its message only as this
 * code writes one it parsed, and a plan's reset times only as numbers. Nothing is copied.
 */
const built = (e: Obj | undefined, fallback: string, said: string, model: string) => {
  const type = listed(TYPES, e?.type) ?? fallback;
  const code = listed(CODES, e?.code);
  return {
    type,
    code,
    message: message(e?.message, model) ?? `${said} (${code ?? type})`,
    // A plan's usage limit says when it resets, which Codex shows.
    resets: {
      resets_at: count(e?.resets_at, MAX_DIGITS),
      resets_in_seconds: count(e?.resets_in_seconds, 8),
    },
  };
};

/**
 * What is written when the last guard finds a secret in a built error: constants only. It is never
 * reached unless the building above let something through, which its tests would show.
 */
export const WITHHELD = "the provider's error was withheld";

/** The body the CLI gets for a provider's non-2xx answer: `raw` is its body, or none past `MAX_ERROR`. */
export const reduceError = (
  api: Api,
  status: number,
  raw: Uint8Array | undefined,
  secrets: ReadonlyArray<string>,
  model: string,
): string => {
  const fallback = typeOf(status);
  const shaped = (type: string, message: string, code?: string, resets?: object) =>
    JSON.stringify(
      api === "messages"
        ? { type: "error", error: { type, message } }
        : { error: { type, message, ...(code === undefined ? {} : { code }), ...resets } },
    );
  if (status === 401 || status === 403)
    return shaped(fallback, "the provider refused the job's credential");
  // Out of credit, as Claude Code reads it, whoever said it.
  if (status === 402 && api === "messages") return shaped("billing_error", CREDIT);
  const parsed = raw === undefined ? undefined : parse(raw);
  const e = errorOf(parsed !== undefined && "value" in parsed ? parsed.value : undefined);
  const b = built(e, fallback, `the provider answered ${status}`, model);
  const body = shaped(b.type, b.message, b.code, b.resets);
  return leaks(body, secrets) ? shaped(fallback, WITHHELD) : body;
};

/** The id a failed response is given here: the provider's is not copied. */
export const FAILED_ID = "resp_failed";

/** A stream's error frame, re-encoded as its data line's JSON. */
export const reduceFrame = (
  api: Api,
  event: string,
  frame: Json | undefined,
  secrets: ReadonlyArray<string>,
  model: string,
): string => {
  const fallback = api === "messages" ? "api_error" : "server_error";
  const b = built(errorOf(frame), fallback, "the provider's stream failed", model);
  const sequence = isObj(frame) ? count(frame.sequence_number, 9) : undefined;
  const at = sequence === undefined ? {} : { sequence_number: sequence };
  const shaped = (type: string, code: string | undefined, message: string, at: object) =>
    JSON.stringify(
      api === "messages"
        ? { type: "error", error: { type, message } }
        : event === "response.failed"
          ? {
              type: event,
              ...at,
              response: {
                id: FAILED_ID,
                object: "response",
                status: "failed",
                error: { code: code ?? type, message },
              },
            }
          : { type: "error", ...at, code: code ?? type, message },
    );
  const body = shaped(b.type, b.code, b.message, at);
  // Withheld: constants only, no digits of the provider's.
  return leaks(body, secrets) ? shaped(fallback, undefined, WITHHELD, {}) : body;
};
