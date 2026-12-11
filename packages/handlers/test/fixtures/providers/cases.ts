// The cases `src/main.rs` answers with the Rust's own code, and `providers.test.ts` with ours: a
// provider's answer, scripted, to each call the settings routes make (`check`: `check_api_key`;
// `start`, `poll`: `ChatGptAuth`'s), and what each makes of it. `node cases.ts` writes them, one a
// line. A case marked `ours` is one where we differ on purpose: the test checks our answer is
// `ours.result` and says why; the requests must still be the Rust's.
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** A JWT as the Rust tests' `jwt` makes one: `{}` as its header, `sig` as its signature. */
export const jwt = (claims: unknown) => `${b64("{}")}.${b64(JSON.stringify(claims))}.sig`;

const AUTH = "https://api.openai.com/auth";
export const EXP = 1_900_000_000;
const access = (claims: Record<string, unknown> = {}) =>
  jwt({ exp: EXP, [AUTH]: { chatgpt_account_id: "acct" }, ...claims });
const idToken = (claims: Record<string, unknown> = {}) =>
  jwt({ email: "me@example.com", [AUTH]: { chatgpt_account_id: "acct-id" }, ...claims });

/** `b64` whose last symbol keeps its bytes but sets bits past them: the base64 crate refuses it. */
const trailingBits = (b: string) => {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  if (b.length % 4 === 0) throw new Error("no spare bits");
  const last = ALPHABET.indexOf(b.at(-1) ?? "A");
  return `${b.slice(0, -1)}${ALPHABET[last | 1]}`;
};

/** A scripted answer: its status and body text. */
export interface Answer {
  readonly status: number;
  readonly body: string;
}

export type Call =
  | {
      readonly check: {
        readonly provider: "anthropic" | "openai" | "openrouter";
        readonly key: string;
      };
    }
  | { readonly start: Record<string, never> }
  | { readonly poll: { readonly device: Record<string, unknown> } };

export interface Case {
  readonly name: string;
  readonly call: Call;
  /** The provider's answers, in the order its requests come. */
  readonly answers: ReadonlyArray<Answer>;
  /** Where ours differs from the Rust's on purpose: what ours makes of it, and why. */
  readonly ours?: { readonly result: unknown; readonly why: string };
}

const json = (status: number, body: unknown): Answer => ({ status, body: JSON.stringify(body) });

export const KEY = "sk-ant-api03-fixture0key0Q9";
const FAR = 4_102_444_800;
export const DEVICE = {
  device_auth_id: "dev_fixture0id",
  user_code: "ABCD-1234",
  verification_url: "https://auth.openai.com/codex/device",
  interval_secs: 5,
  expires_at: FAR,
};
const CODE = json(200, {
  authorization_code: "code_fixture0auth",
  code_challenge: "c",
  code_verifier: "ver_fixture0verifier",
});

const check = (
  name: string,
  answer: Answer,
  provider: "anthropic" | "openai" | "openrouter" = "anthropic",
  key = KEY,
  ours?: Case["ours"],
): Case => ({
  name: `check ${provider}: ${name}`,
  call: { check: { provider, key } },
  answers: [answer],
  ...(ours === undefined ? {} : { ours }),
});

const start = (name: string, answer: Answer, ours?: Case["ours"]): Case => ({
  name: `start: ${name}`,
  call: { start: {} },
  answers: [answer],
  ...(ours === undefined ? {} : { ours }),
});

const poll = (
  name: string,
  answers: ReadonlyArray<Answer>,
  device: Record<string, unknown> = DEVICE,
  ours?: Case["ours"],
): Case => ({
  name: `poll: ${name}`,
  call: { poll: { device } },
  answers,
  ...(ours === undefined ? {} : { ours }),
});

const tokens = (body: Record<string, unknown>) => json(200, body);

/** Ours says less than the Rust's where serde's error would: it can quote what it read. */
const decodeOurs = (message: string): Case["ours"] => ({
  result: { error: message },
  why: "serde's message can quote the answer's values, a token among them: ours names no value",
});

const listed = (): ReadonlyArray<Case> => [
  ...(["anthropic", "openai", "openrouter"] as const).flatMap((p) => [
    check("taken", json(200, { data: [] }), p),
    check("refused 401", json(401, { error: { message: "invalid x-api-key" } }), p),
    check("refused 403", json(403, { error: { message: "no access" } }), p),
    check("down 500", json(500, { error: { message: "overloaded" } }), p),
  ]),
  check(
    "refused, as Anthropic answers",
    json(401, {
      type: "error",
      error: { type: "authentication_error", message: "invalid x-api-key" },
    }),
  ),
  check(
    "refused, as OpenAI answers",
    json(401, {
      error: {
        message: "Incorrect API key",
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
    }),
    "openai",
  ),
  check("refused, no JSON", { status: 401, body: "nope" }),
  check("refused, message not a string", json(401, { error: { message: 7 } })),
  check("refused, the error a string", json(401, { error: "bad key" })),
  check("refused, empty body", { status: 401, body: "" }),
  check("taken, any body", { status: 204, body: "" }),
  check("limited 429", json(429, { error: { message: "rate limited" } })),
  check("503, no body", { status: 503, body: "" }),
  check("400", json(400, { error: { message: "bad request" } })),
  check("404", { status: 404, body: "<html>" }),
  check("418", json(418, {})),
  check("599", json(599, {})),
  check("300", { status: 300, body: "" }),
  check(
    "refused, the message echoing the key",
    json(401, { error: { message: `Incorrect API key provided: ${KEY}.` } }),
    "openai",
    KEY,
  ),
  check(
    "down, the message echoing the key",
    json(500, { error: { message: `bad key ${KEY}` } }),
    "anthropic",
    KEY,
  ),
  check(
    "down, the message echoing part of the key",
    json(500, { error: { message: `bad key ${KEY.slice(0, 10)}...${KEY.slice(-4)}` } }),
    "anthropic",
    KEY,
  ),

  start("a code", json(200, { device_auth_id: "dev", user_code: "ABCD-1234", interval: "3" })),
  start(
    "usercode, padded interval",
    json(200, { device_auth_id: "d", usercode: "WXYZ", interval: " 7 " }),
  ),
  start("no interval", json(200, { device_auth_id: "d", user_code: "U" })),
  start("interval not a number", json(200, { device_auth_id: "d", user_code: "U", interval: "x" })),
  start("interval with a plus", json(200, { device_auth_id: "d", user_code: "U", interval: "+4" })),
  start("interval negative", json(200, { device_auth_id: "d", user_code: "U", interval: "-1" })),
  start("interval zero", json(200, { device_auth_id: "d", user_code: "U", interval: "0" })),
  start(
    "interval past u64",
    json(200, { device_auth_id: "d", user_code: "U", interval: "99999999999999999999" }),
  ),
  start(
    "interval after a next-line",
    json(200, { device_auth_id: "d", user_code: "U", interval: "\u00857" }),
  ),
  start(
    "interval after a byte-order mark",
    json(200, { device_auth_id: "d", user_code: "U", interval: "\ufeff7" }),
  ),
  start(
    "interval u64's most",
    json(200, { device_auth_id: "d", user_code: "U", interval: "18446744073709551615" }),
  ),
  start(
    "interval 2^53",
    json(200, { device_auth_id: "d", user_code: "U", interval: "9007199254740992" }),
  ),
  start("interval 61", json(200, { device_auth_id: "d", user_code: "U", interval: "61" })),
  start("interval 60", json(200, { device_auth_id: "d", user_code: "U", interval: "60" })),
  start("interval 1", json(200, { device_auth_id: "d", user_code: "U", interval: "1" })),
  start("a byte-order mark before the answer", {
    status: 200,
    body: `\ufeff${JSON.stringify({ device_auth_id: "d", user_code: "U" })}`,
  }),
  start("interval null", json(200, { device_auth_id: "d", user_code: "U", interval: null })),
  start("other fields", json(200, { device_auth_id: "d", user_code: "U", expires_in: 900 })),
  start(
    "interval a number",
    json(200, { device_auth_id: "d", user_code: "U", interval: 3 }),
    decodeOurs("OpenAI's sign-in: its answer does not parse"),
  ),
  start(
    "no device id",
    json(200, { user_code: "U" }),
    decodeOurs("OpenAI's sign-in: its answer does not parse"),
  ),
  start(
    "both codes",
    json(200, { device_auth_id: "d", user_code: "U", usercode: "V" }),
    decodeOurs("OpenAI's sign-in: its answer does not parse"),
  ),
  start("down 500", json(500, { error: "x" })),
  start("limited 429", { status: 429, body: "" }),
  start("refused 400, echoing", json(400, { device_auth_id: "dev_secret" })),

  poll("pending 403", [json(403, {})]),
  poll("pending 404", [{ status: 404, body: "" }]),
  poll("done", [
    CODE,
    tokens({ access_token: access(), refresh_token: "r1", id_token: idToken() }),
  ]),
  poll("done, no ID token", [CODE, tokens({ access_token: access(), refresh_token: "r1" })]),
  poll("done, account only in the access token", [
    CODE,
    tokens({
      access_token: access(),
      refresh_token: "r1",
      id_token: jwt({ email: "e@x.com" }),
    }),
  ]),
  poll("done, email not a string", [
    CODE,
    tokens({ access_token: access(), refresh_token: "r1", id_token: idToken({ email: 7 }) }),
  ]),
  poll("no account", [CODE, tokens({ access_token: jwt({ exp: EXP }), refresh_token: "r1" })]),
  poll(
    "refresh token not a string",
    [CODE, tokens({ access_token: access(), refresh_token: 7 })],
    DEVICE,
    decodeOurs("OpenAI's sign-in: its answer does not parse"),
  ),
  poll("expiry written as a fraction", [
    CODE,
    tokens({
      access_token: `${b64("{}")}.${b64(`{"exp":1900000000.0,"${AUTH}":{"chatgpt_account_id":"a"}}`)}.s`,
      refresh_token: "r1",
    }),
  ]),
  poll(
    "access token's last symbol with bits past its bytes",
    [
      CODE,
      tokens({
        access_token: `${b64("{}")}.${trailingBits(access({ pad: "x" }).split(".")[1] ?? "")}.s`,
        refresh_token: "r1",
      }),
    ],
    DEVICE,
    { result: { error: "not a JWT" }, why: "the base64 crate's own words are not carried over" },
  ),
  poll("expiry 2^53", [
    CODE,
    tokens({ access_token: access({ exp: 2 ** 53 }), refresh_token: "r1" }),
  ]),
  poll("expiry 2^53 - 1", [
    CODE,
    tokens({ access_token: access({ exp: 2 ** 53 - 1 }), refresh_token: "r1" }),
  ]),
  poll("access token's payload a lone symbol long", [
    CODE,
    tokens({ access_token: `${b64("{}")}.abcde.s`, refresh_token: "r1" }),
  ]),
  poll("access token's payload after a byte-order mark", [
    CODE,
    tokens({
      access_token: `${b64("{}")}.${b64(`\ufeff${JSON.stringify({ exp: EXP, [AUTH]: { chatgpt_account_id: "a" } })}`)}.s`,
      refresh_token: "r1",
    }),
  ]),
  poll("the code's answer after a byte-order mark", [{ status: 200, body: `\ufeff${CODE.body}` }]),
  poll("id token not a string", [
    CODE,
    tokens({ access_token: access(), refresh_token: "r1", id_token: 123 }),
  ]),
  poll("no refresh token", [CODE, tokens({ access_token: access(), id_token: idToken() })]),
  poll("access token not a JWT", [CODE, tokens({ access_token: "opaque", refresh_token: "r1" })]),
  poll(
    "access token's payload not base64",
    [CODE, tokens({ access_token: "a.!!!.c", refresh_token: "r1" })],
    DEVICE,
    { result: { error: "not a JWT" }, why: "the base64 crate's own words are not carried over" },
  ),
  poll("access token's payload padded", [
    CODE,
    tokens({
      access_token: `${b64("{}")}.${Buffer.from(JSON.stringify({ exp: EXP, [AUTH]: { chatgpt_account_id: "p" } })).toString("base64url")}==.s`,
      refresh_token: "r1",
    }),
  ]),
  poll("no expiry", [
    CODE,
    tokens({ access_token: jwt({ [AUTH]: { chatgpt_account_id: "a" } }), refresh_token: "r1" }),
  ]),
  poll("expiry not an integer", [
    CODE,
    tokens({ access_token: access({ exp: 1.5 }), refresh_token: "r1" }),
  ]),
  poll("expiry negative", [
    CODE,
    tokens({ access_token: access({ exp: -1 }), refresh_token: "r1" }),
  ]),
  poll("id token not a JWT", [
    CODE,
    tokens({ access_token: access(), refresh_token: "r1", id_token: "x" }),
  ]),
  poll(
    "token answer without access token",
    [CODE, tokens({ refresh_token: "r1" })],
    DEVICE,
    decodeOurs("OpenAI's sign-in: its answer does not parse"),
  ),
  poll("down 500", [json(500, {})]),
  poll("limited 429", [json(429, {})]),
  poll("denied 400", [json(400, { error: "access_denied" })]),
  poll(
    "code answer without verifier",
    [json(200, { authorization_code: "c" })],
    DEVICE,
    decodeOurs("OpenAI's sign-in: its answer does not parse"),
  ),
  poll("token refused, code", [CODE, json(400, { error: { code: "invalid_grant" } })]),
  poll("token refused, string", [
    CODE,
    json(400, { error: "invalid_grant", error_description: "code_fixture0auth was used" }),
  ]),
  poll("token refused, no body", [CODE, { status: 401, body: "" }]),
  poll("token down", [CODE, json(502, { error: { message: "x" } })]),
  poll(
    "token refused, echoing the grant",
    [CODE, json(400, { error: { code: "code_fixture0auth" } })],
    DEVICE,
  ),
  poll("a device with characters to escape", [json(403, {})], {
    ...DEVICE,
    device_auth_id: 'd"\\\u0001é\u2028',
    user_code: "Ü/ +&=",
  }),
  poll("a grant with characters to encode", [
    json(200, { authorization_code: "a b&c=d/é+%", code_verifier: "~*'()!" }),
    tokens({ access_token: access(), refresh_token: "r1" }),
  ]),
  poll("expired", [], { ...DEVICE, expires_at: 1 }),
];

/**
 * Where ours says other than the Rust's on purpose, by case: what ours makes of it, and why. Kept
 * apart from the cases, which the Rust answers.
 */
const OURS: Readonly<Record<string, NonNullable<Case["ours"]>>> = {
  "check anthropic: refused 401": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: refused 403": {
    result: { invalid: "403 Forbidden" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: down 500": {
    result: { error: "the Anthropic API answered 500 Internal Server Error" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openai: refused 401": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openai: refused 403": {
    result: { invalid: "403 Forbidden" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openai: down 500": {
    result: { error: "the OpenAI API answered 500 Internal Server Error" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openrouter: refused 401": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openrouter: refused 403": {
    result: { invalid: "403 Forbidden" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openrouter: down 500": {
    result: { error: "the OpenRouter API answered 500 Internal Server Error" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: refused, no JSON": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: refused, message not a string": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: refused, the error a string": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: refused, empty body": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: limited 429": {
    result: { error: "the Anthropic API answered 429 Too Many Requests" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: 503, no body": {
    result: { error: "the Anthropic API answered 503 Service Unavailable" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: 400": {
    result: { error: "the Anthropic API answered 400 Bad Request" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: 404": {
    result: { error: "the Anthropic API answered 404 Not Found" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: 418": {
    result: { error: "the Anthropic API answered 418 I'm a teapot" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: 599": {
    result: { error: "the Anthropic API answered 599 <unknown status code>" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: 300": {
    result: { error: "the Anthropic API answered 300 Multiple Choices" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openai: refused, the message echoing the key": {
    result: { invalid: "401 Unauthorized" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: down, the message echoing the key": {
    result: { error: "the Anthropic API answered 500 Internal Server Error" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check anthropic: down, the message echoing part of the key": {
    result: { error: "the Anthropic API answered 500 Internal Server Error" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "start: interval zero": {
    result: {
      device: {
        device_auth_id: "d",
        user_code: "U",
        verification_url: "https://auth.openai.com/codex/device",
        interval_secs: 1,
        expires_at: 900,
      },
      expires_in_from: "the start's now",
    },
    why: "the interval is kept within `INTERVAL_SECS`: below it a dashboard asks without pause, past it a user waits",
  },
  "start: interval u64's most": {
    result: {
      device: {
        device_auth_id: "d",
        user_code: "U",
        verification_url: "https://auth.openai.com/codex/device",
        interval_secs: 5,
        expires_at: 900,
      },
      expires_in_from: "the start's now",
    },
    why: "past 2^53 - 1 a JavaScript number would hold another value than was sent: none, so the 5 seconds of a missing one",
  },
  "start: interval 2^53": {
    result: {
      device: {
        device_auth_id: "d",
        user_code: "U",
        verification_url: "https://auth.openai.com/codex/device",
        interval_secs: 5,
        expires_at: 900,
      },
      expires_in_from: "the start's now",
    },
    why: "past 2^53 - 1 a JavaScript number would hold another value than was sent: none, so the 5 seconds of a missing one",
  },
  "start: interval 61": {
    result: {
      device: {
        device_auth_id: "d",
        user_code: "U",
        verification_url: "https://auth.openai.com/codex/device",
        interval_secs: 60,
        expires_at: 900,
      },
      expires_in_from: "the start's now",
    },
    why: "the interval is kept within `INTERVAL_SECS`: below it a dashboard asks without pause, past it a user waits",
  },
  "start: a byte-order mark before the answer": {
    result: { error: "OpenAI's sign-in: its answer does not parse" },
    why: "serde_json refuses a byte-order mark, and so does ours; serde's words, which can quote the answer, are not carried over",
  },
  "poll: expiry 2^53": {
    result: { error: "the ChatGPT access token has no expiry" },
    why: "past 2^53 - 1 a JavaScript number would hold another value than was sent: no expiry",
  },
  "poll: access token's payload a lone symbol long": {
    result: { error: "not a JWT" },
    why: "the base64 crate's own words are not carried over",
  },
  "poll: access token's payload after a byte-order mark": {
    result: { error: "not a JWT" },
    why: "serde_json refuses a byte-order mark, and so does ours; serde's words, which can quote the answer, are not carried over",
  },
  "poll: the code's answer after a byte-order mark": {
    result: { error: "OpenAI's sign-in: its answer does not parse" },
    why: "serde_json refuses a byte-order mark, and so does ours; serde's words, which can quote the answer, are not carried over",
  },
  "poll: id token not a string": {
    result: { error: "OpenAI's sign-in: its answer does not parse" },
    why: "serde's message can quote the answer's values, a token among them: ours names no value",
  },
  "poll: limited 429": {
    result: "pending",
    why: "the Rust fails a 429, and its handler ends the sign-in: ours takes it for not yet, and the sign-in goes on",
  },
  "poll: token refused, no body": {
    result: { error: "OpenAI's sign-in answered 401 Unauthorized" },
    why: "the Rust passes the error's code on, 'rejected' for none, and it can echo the grant: ours says the status, and an OAuth code only if on `OAUTH_CODES`",
  },
  "poll: token down": {
    result: { error: "OpenAI's sign-in answered 502 Bad Gateway" },
    why: "the Rust passes the error's code on, 'rejected' for none, and it can echo the grant: ours says the status, and an OAuth code only if on `OAUTH_CODES`",
  },
  "poll: token refused, echoing the grant": {
    result: { error: "OpenAI's sign-in answered 400 Bad Request" },
    why: "the Rust passes the error's code on, 'rejected' for none, and it can echo the grant: ours says the status, and an OAuth code only if on `OAUTH_CODES`",
  },
  "check anthropic: refused, as Anthropic answers": {
    result: { invalid: "401 Unauthorized: authentication_error" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
  "check openai: refused, as OpenAI answers": {
    result: { invalid: "401 Unauthorized: invalid_api_key" },
    why: "the Rust passes the provider's message on, which can echo the key: ours says the status, and an error code only if on `KEY_CODES`",
  },
};

export const cases = (): ReadonlyArray<Case> =>
  listed().map((c) => {
    const ours = OURS[c.name];
    if (ours !== undefined && c.ours !== undefined) throw new Error(`${c.name}: ours twice`);
    return ours === undefined ? c : { ...c, ours };
  });

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const c of cases()) process.stdout.write(`${JSON.stringify(c)}\n`);
}
