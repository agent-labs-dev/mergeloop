// How a request reaches a model provider and how its answer is read, for `Providers.ts`: the one
// list of hosts, one send with the Rust's timeout and no redirect, a body read up to a cap, the
// status as reqwest prints it, JSON read as serde_json reads it, and the one thing of an answer's
// words passed on: an error code from a fixed list.
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

/**
 * Every host this slice calls, as the Rust names them: no request goes anywhere else, and none
 * is built from what a caller or a provider said.
 */
export const HOSTS = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  openrouter: "https://openrouter.ai",
  /** `ChatGptAuth::default`'s issuer. */
  signIn: "https://auth.openai.com",
} as const;

const ORIGINS: ReadonlySet<string> = new Set(Object.values(HOSTS));

/** reqwest's timeout in the Rust, for the whole exchange, its body read too. */
export const TIMEOUT_SECS = 15;

/** The most of an answer's body read; past it, the body is as if it did not parse. */
export const MAX_BODY = 64 * 1024;

/** What a provider answered: its status, and its body as text, if it was UTF-8 within the cap. */
export interface Answered {
  readonly status: number;
  readonly text: string | undefined;
}

/**
 * Nothing the provider said: it was not reached, or not in time, or the request was to a host off
 * `HOSTS` and never left.
 */
export interface Unreached {
  readonly _tag: "Unreached";
  readonly why: "lost" | "timedOut" | "offList";
}

/**
 * `bytes` as UTF-8, `undefined` where they are not. A byte-order mark is kept, so JSON after it
 * does not parse, as serde_json's does not.
 */
export const utf8 = (bytes: Uint8Array): string | undefined => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/** The body, up to `MAX_BODY` bytes: past it, or not UTF-8, `undefined`. */
const readCapped = (res: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    yield* res.stream.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.length;
        over = size > MAX_BODY;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.catchIf(
        (e) => e.reason._tag === "EmptyBodyError",
        () => Effect.void,
      ),
    );
    if (over) return undefined;
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    return utf8(bytes);
  });

/**
 * Whether `url` is one of `HOSTS` exactly: https, its default port, no user, no trailing dot; and
 * written as the parser reads it, so nothing it tidies away (an empty user, a tab, a backslash,
 * a port or case it drops) stands between the URL checked and the URL sent.
 */
const onTheList = (url: string): boolean => {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return (
    u.href === url &&
    u.protocol === "https:" &&
    u.username === "" &&
    u.password === "" &&
    u.port === "" &&
    ORIGINS.has(`https://${u.hostname}`)
  );
};

/**
 * Sends `request` once, as the Rust's reqwest does but for redirects: one is never followed, here
 * or by `fetch`, so a 3xx is an answer like any other. A request to a host off `HOSTS` never
 * leaves. No span is made of it, so no tracer is handed the request, its key or its body.
 */
export const send = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<Answered, Unreached> =>
  Effect.suspend(() =>
    onTheList(request.url)
      ? client.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.flatMap((res) =>
            Effect.map(readCapped(res), (text) => ({ status: res.status, text })),
          ),
          Effect.timeoutOption(`${TIMEOUT_SECS} seconds`),
          Effect.mapError((): Unreached => ({ _tag: "Unreached", why: "lost" })),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail<Unreached>({ _tag: "Unreached", why: "timedOut" }),
              onSome: Effect.succeed,
            }),
          ),
        )
      : Effect.fail<Unreached>({ _tag: "Unreached", why: "offList" }),
  );

/** reqwest's request, with the one header it sends unasked: `accept` of any type. */
export const request = (
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
): HttpClientRequest.HttpClientRequest =>
  HttpClientRequest.make(method)(url).pipe(
    HttpClientRequest.setHeaders({ accept: "*/*", ...headers }),
  );

/** `RequestBuilder::json`: serde_json's text, which sorts an object's keys. */
export const withJson = (
  req: HttpClientRequest.HttpClientRequest,
  body: Readonly<Record<string, string>>,
) =>
  HttpClientRequest.bodyText(
    req,
    JSON.stringify(Object.fromEntries(Object.entries(body).sort(([a], [b]) => (a < b ? -1 : 1)))),
    "application/json",
  );

/** `RequestBuilder::form`: the pairs in order, encoded as serde_urlencoded encodes them. */
export const withForm = (
  req: HttpClientRequest.HttpClientRequest,
  pairs: ReadonlyArray<readonly [string, string]>,
) =>
  HttpClientRequest.bodyText(
    req,
    new URLSearchParams(pairs.map(([k, v]): [string, string] => [k, v])).toString(),
    "application/x-www-form-urlencoded",
  );

/** `StatusCode`'s `Display`, as the http crate the Rust runs on (1.5) prints it. */
const REASONS: Readonly<Record<number, string>> = {
  100: "Continue",
  101: "Switching Protocols",
  102: "Processing",
  103: "Early Hints",
  200: "OK",
  201: "Created",
  202: "Accepted",
  203: "Non Authoritative Information",
  204: "No Content",
  205: "Reset Content",
  206: "Partial Content",
  207: "Multi-Status",
  208: "Already Reported",
  226: "IM Used",
  300: "Multiple Choices",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  305: "Use Proxy",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Payload Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a teapot",
  421: "Misdirected Request",
  422: "Unprocessable Entity",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  510: "Not Extended",
  511: "Network Authentication Required",
};

export const statusText = (status: number): string =>
  `${status} ${REASONS[status] ?? "<unknown status code>"}`;

export const isSuccess = (status: number) => status >= 200 && status < 300;

/** A JSON number as serde_json reads it: its text kept, to tell `1` from `1.0`. */
export class Num {
  constructor(
    readonly value: number,
    readonly text: string,
  ) {}
}

/** serde_json's `Value`, a number with its text. */
export type Value =
  | null
  | boolean
  | string
  | Num
  | ReadonlyArray<Value>
  | { readonly [k: string]: Value };

/** `serde_json::from_str::<Value>`: `undefined` where it fails. */
export const parse = (text: string | undefined): Value | undefined => {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text, (_key, value, context?: { source?: string }) =>
      typeof value === "number" ? new Num(value, context?.source ?? String(value)) : value,
    ) as Value;
  } catch {
    return undefined;
  }
};

/** `v[k1][k2]...`: anything not there, or not an object, reads as `null`. */
export const at = (v: Value | undefined, ...path: ReadonlyArray<string>): Value => {
  let cur: Value | undefined = v;
  for (const k of path) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur) || cur instanceof Num) {
      return null;
    }
    const obj = cur as { readonly [k: string]: Value };
    cur = Object.hasOwn(obj, k) ? obj[k] : undefined;
    if (cur === undefined) return null;
  }
  return cur ?? null;
};

export const asStr = (v: Value): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * `as_u64`: an integer as its text has it, no fraction or exponent, from 0. Past 2^53 - 1 a
 * JavaScript number would hold another value than was sent: none.
 */
export const asU64 = (v: Value): number | undefined =>
  v instanceof Num && /^[0-9]+$/.test(v.text) && Number.isSafeInteger(v.value)
    ? v.value
    : undefined;

/** Whether `v` is an object: what a `#[derive(Deserialize)]` struct reads. */
export const asObject = (v: Value | undefined): { readonly [k: string]: Value } | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Num)
    ? (v as { readonly [k: string]: Value })
    : undefined;

/** Rust's `str::trim`: Unicode's White_Space, which is not JavaScript's `\s`. */
const WHITE_SPACE =
  "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+";
const TRIM = new RegExp(`^${WHITE_SPACE}|${WHITE_SPACE}$`, "g");

export const rustTrim = (s: string) => s.replace(TRIM, "");

/**
 * `str::parse::<u64>`: digits, an optional `+` first. Past 2^53 - 1, where the Rust would read a
 * `u64`, a JavaScript number would hold another value than was sent: none, as `asU64`.
 */
export const parseU64 = (s: string): number | undefined => {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const n = BigInt(s.startsWith("+") ? s.slice(1) : s);
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : undefined;
};

/**
 * `URL_SAFE_NO_PAD.decode`, as strictly as the base64 crate: its alphabet only, no length that
 * leaves a lone character, and no bits set past the last byte.
 */
export const base64UrlStrict = (s: string): Uint8Array | undefined => {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return undefined;
  const std = s.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(std + "=".repeat((4 - (std.length % 4)) % 4));
  // A canonical encoding of the bytes is the text itself: else the last character held bits
  // past the data.
  const again = btoa(binary).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
  if (again !== s) return undefined;
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

/**
 * The error codes a provider's answer may pass on, each a word the provider documents: every other
 * word of an answer stays here, so no echo of a key, a code or a token can reach a caller, in any
 * case or encoding.
 */
export const KEY_CODES: ReadonlySet<string> = new Set([
  // Anthropic's `error.type`.
  "authentication_error",
  "permission_error",
  "billing_error",
  "invalid_request_error",
  "not_found_error",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
  // OpenAI's `error.code`.
  "invalid_api_key",
  "insufficient_quota",
  "rate_limit_exceeded",
  "unsupported_country_region_territory",
]);

/** OAuth 2.0's error codes (RFC 6749, 5.2; RFC 8628, 3.5): what OpenAI's token endpoint answers. */
export const OAUTH_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "expired_token",
  "authorization_pending",
  "slow_down",
  "server_error",
  "temporarily_unavailable",
]);

/** The first of `candidates` that is a string on `allowed`: else none. */
export const codeOf = (
  allowed: ReadonlySet<string>,
  candidates: ReadonlyArray<Value>,
): string | undefined =>
  candidates.find((c): c is string => typeof c === "string" && allowed.has(c));

/** `status`, as reqwest prints it, and the code, if one on the list was given. */
export const answered = (status: number, code: string | undefined) =>
  `${statusText(status)}${code === undefined ? "" : `: ${code}`}`;
