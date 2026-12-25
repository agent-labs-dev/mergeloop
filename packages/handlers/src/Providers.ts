// The model providers a settings route calls out to: Anthropic's and OpenAI's APIs, to check a
// key before it is stored (`check_api_key` of `crates/resolver/src/keys.rs`), and OpenAI's device
// sign-in to a ChatGPT plan (`ChatGptAuth`'s `start` and `poll`, `crates/resolver/src/chatgpt.rs`,
// the poll here in its two halves: whether the code was entered, and the exchange of its grant).
// `ModelProviders.layer` calls them with `fetch` through Effect's `HttpClient`; tests bind it over
// a fake client, or bind a fake of the service. `ModelProviders.notPorted` answers 501, as before.
//
// What holds for the three routes that call a provider (`set_api_key`, `start_chatgpt_login`,
// `poll_chatgpt_login`), each with the tests that show it. "providers" is
// `test/providers.test.ts`, "routes" `test/providerRoutes.test.ts`, "sign-in" `test/signIn.ts`,
// "walk" the caller walk (`walk.test.ts`, its rules in `walk.ts`), "fixtures" the wrong ports it
// rejects (`test/sweeps/fixturesProviders.test.ts`, "a model provider called subtly wrong" and "the
// sign-in run subtly wrong").
//
// 1. The same requests as the Rust's. For the same inputs, each request's method, URL, headers and
//    body are those the Rust's own code sends, and the same is read from each answer: the key's
//    verdict, the sign-in's code and interval, the login's JSON byte for byte and its hint.
//    `test/fixtures/providers/` runs the Rust's `check_api_key` (copied, its hosts pointed at a
//    recorder) and the crate's `ChatGptAuth` on every case of `cases.ts`, and records what they
//    sent and made of it; where ours says otherwise on purpose, `OURS` there says why
//    (providers: "1. the same requests as the Rust's").
// 2. Nothing of a provider's answer reaches a caller, a log or a span but what this code owns: a
//    fixed sentence for each outcome, the status as reqwest prints it, and an error code only if
//    it is on `KEY_CODES` or `OAUTH_CODES`. A provider's message, which can echo the key, the
//    device's id, the grant or a token, in any case or encoding, is never read past its code, so
//    there is nothing to filter. No span is made of a request to a provider (`send`), so no
//    tracer is handed its headers or its body, and no trace header goes to one. The tokens are
//    only in the login's JSON, `Redacted`. A key past `MAX_KEY_CHARS`, or holding a character no
//    header carries, is refused before any request, as `NotAKey`, its sentence ours. What OpenAI
//    sends that is kept or shown is held to what it can be, where it is read: a user code is
//    visible ASCII, 1 to 64 characters (`USER_CODE`), else OpenAI failing; a login's hint is the
//    email, else the account, each only if `showable`, else "a ChatGPT account" (providers: "2.
//    ...", "3. ..."; `signInBounds.test.ts`; walk:
//    `setApiKey/echoed`, `/down`; routes: "no log line"; sign-in: "a stored sign-in that does not
//    parse"; fixtures: `passesTheProviderBody`).
// 3. A key is stored only once its provider took it. A 401 or 403 is the provider saying no:
//    `Invalid`, 422, nothing stored. Anything else is not: a timeout, a transport failure, a 5xx,
//    a 429, a redirect or any other status is `ProviderFailed`, 502, nothing stored, as the
//    Rust's (providers: "3. ..."; walk: `setApiKey/*`; fixtures: `writesBeforeTheProviderCheck`,
//    `downIsInvalid`). As the Rust's, a 403 is not always a wrong key (a key restricted from
//    listing models, a region refused), and a 2xx says nothing of a balance or a quota.
// 4. The sign-in is safe to cut, to repeat, and to run beside another tab: `settings.ts` lists
//    each route's calls, what a cut after each leaves, and how each write is of what was read.
//    Here: a poll is two calls, so the route can keep only the exchange and its write from a client
//    gone; and a failure says whether the provider decided anything: a timeout, a transport
//    failure or a 5xx, and a 429 of the exchange, are `transient`, and the sign-in is kept
//    (providers: "4. ..."; routes: "4. ..."; sign-in; fixtures: `storesLoginTwice` and the three
//    wrong sign-ins).
// 5. Polling is bounded and honest about time: one poll is at most two requests and never loops;
//    an expired sign-in fails before any request, on the request's one clock. The interval is
//    OpenAI's, kept within `INTERVAL_SECS`; one past 2^53 - 1 is none. The server keeps no
//    interval of its own: the dashboard waits it out between polls, as the Rust's does, and a 429
//    while the user has yet to enter the code is not yet (providers: "5. ..."; routes: "5. ...";
//    walk: `/expired`, `/slowDown`, `startChatgptLogin/interval*`).
// 6. No token is refreshed here. Renewing a ChatGPT login (`ChatGptAuth::refresh`) belongs to the
//    job sandbox's model proxy, a later slice: its refresh token works once, so its write must be
//    of what its read saw, which that slice must show. Here, a poll writes a login only in place
//    of the sign-in it read, so never over one written by anything else since that sign-in ended
//    (routes: the cut walk's refresh between cut and repeat).
// 7. One budget per request: each request goes once, within the Rust's 15 seconds for the whole
//    exchange, body read included, timed by Effect's `sleep` (the monotonic timer; `oneClock`
//    fixes only the wall clock), its body read up to 64 KiB. Per route, requests to a provider
//    and vault calls (each one D1 statement, or one batch), as `settings.ts` states them:
//    `set_api_key` 1 and 5, `start_chatgpt_login` 1 and 5, `poll_chatgpt_login` 2 (30s) and 8. No
//    other D1 call: the caller's check is the middleware's (walk: `PROVIDER_MOST`).
// 8. Nothing changes for a deployment that never calls these routes: the layer only holds the
//    client, and sends nothing until a route asks (`apps/server`'s "binds the model providers
//    through fetch"). A sign-in the Rust stored reads as before; one this stores, the Rust reads.
// 9. The hosts are `HOSTS` in `providerWire.ts`, fixed. `send` refuses, unsent, a URL that is not
//    one of them exactly (https, its default port, no user or password, no trailing dot, a URL at
//    all, written as the parser reads it), and follows no redirect, here or by `fetch`: a 3xx is an answer, and fails the call
//    (providers: "9. ..."; walk: `*/redirect`, and every request's host).
//
// Where it differs from the Rust on purpose, each a case of `cases.ts` in `OURS`:
// - A provider's words are not passed on: the status, and an error code on the list. The Rust
//   shows the provider's message, or "rejected" for none.
// - An answer that does not parse says so, not what serde's error quotes of it, which can be a
//   token; a JWT whose base64 fails is "not a JWT", without the base64 crate's detail.
// - A body past 64 KiB, or not UTF-8, reads as one that does not parse; a byte-order mark before
//   it does too, as serde_json's.
// - `check_api_key` follows up to 10 redirects, as reqwest does by default; this follows none.
// - A 429 to the code's poll is not yet, and the route asks the client to wait 5 seconds more,
//   where the Rust fails it and its handler ends the sign-in;
//   a timeout, a transport failure or a 5xx of a poll, and a 429 of the exchange, are `transient`.
// - A key past `MAX_KEY_CHARS`, or holding a character no header carries, is `NotAKey` before any
//   request; the Rust sends it.
// - A user code that is not visible ASCII of 1 to 64 characters is an answer that does not parse;
//   the Rust keeps any string. A login's hint is the email, else the account, only if `showable`,
//   else "a ChatGPT account"; the Rust's is the email, else the account, as sent.
// - The interval is kept within 1 and 60 seconds; past 2^53 - 1 it is none, so 5. An expiry in a
//   token past 2^53 - 1 seconds is none. The Rust keeps any `u64`.
// - The routes' own differences are in `settings.ts`.
import { NotImplemented } from "@mergeloop/api/errors";
import { Provider } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  answered,
  asObject,
  asStr,
  asU64,
  at,
  base64UrlStrict,
  codeOf,
  HOSTS,
  isSuccess,
  KEY_CODES,
  OAUTH_CODES,
  parse,
  parseU64,
  request,
  rustTrim,
  send,
  statusText,
  TIMEOUT_SECS,
  type Unreached,
  utf8,
  type Value,
  withForm,
  withJson,
} from "./providerWire.ts";

export { HOSTS } from "./providerWire.ts";

/** `KeyCheck`: the provider answered, and took the key or said why not. */
export type KeyCheck =
  | { readonly _tag: "Valid" }
  /** The provider refused it: `why` is its status, and its error code if on `KEY_CODES`. */
  | { readonly _tag: "Invalid"; readonly why: string }
  /** No provider was asked: it cannot be a key. `why` is a sentence of its own. */
  | { readonly _tag: "NotAKey"; readonly why: string };

/**
 * The provider could not be asked, or its answer made no sense: the route's 502, or for a poll,
 * the end of the sign-in. `transient`: the provider decided nothing, so a poll keeps the sign-in.
 */
/**
 * OpenAI's refusal of a login's refresh token itself: spent, revoked, expired or not its. Only
 * these answers are: `REFRESH_REFUSALS`. The login cannot be renewed again; every other failure of
 * a refresh (an outage, a rate limit, a timeout, an answer that does not read) is a
 * `ProviderFailed`, and the next call may try again.
 */
export class RefreshRefused extends Data.TaggedError("RefreshRefused")<{
  readonly message: string;
}> {}

/**
 * The answers that refuse a refresh token, by status and OAuth error code (RFC 6749 §5.2): a
 * grant that is invalid, expired, revoked or issued to another client is `invalid_grant`, sent
 * with a 400, or a 401 by some servers. A closed list: anything else is no refusal of the token.
 */
export const REFRESH_REFUSALS: ReadonlyArray<{ readonly status: number; readonly code: string }> = [
  { status: 400, code: "invalid_grant" },
  { status: 401, code: "invalid_grant" },
];

export class ProviderFailed extends Data.TaggedError("ProviderFailed")<{
  /** As the Rust's `{e:#}` says it, for the user. Never holds the key or a token. */
  readonly message: string;
  readonly transient?: boolean;
}> {}

/**
 * `DeviceLogin`, as the vault keeps it, in the Rust's field order: a sign-in the user has yet to
 * finish. `device_auth_id` is secret; the code and the page are shown.
 */
export const DeviceLogin = Schema.Struct({
  device_auth_id: Schema.String,
  user_code: Schema.String,
  verification_url: Schema.String,
  interval_secs: Schema.Number,
  expires_at: Schema.Number,
});
export type DeviceLogin = typeof DeviceLogin.Type;

/** A finished ChatGPT login: its JSON, as the vault keeps it, and its hint, the email or account. */
export interface ChatGptLogin {
  readonly json: Redacted.Redacted<string>;
  readonly hint: string;
}

/** A finished ChatGPT login as the vault keeps it: the Rust's `ChatGptLogin`, in its field order. */
export const StoredLogin = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  account_id: Schema.String,
  email: Schema.NullOr(Schema.String),
  /** Unix seconds, when the access token expires. */
  expires_at: Schema.Number,
  /** Unix seconds, when this code last renewed it: none for a login as signed in. */
  renewed_at: Schema.optionalKey(Schema.Number),
});
export type StoredLogin = typeof StoredLogin.Type;

/** What the user entered the code for: OpenAI's code and verifier, to exchange for the login. */
export interface Grant {
  readonly code: Redacted.Redacted<string>;
  readonly verifier: Redacted.Redacted<string>;
}

/** What one poll found: not yet, or the code entered and its grant. */
export type Polled =
  /** `limited`: OpenAI answered 429, asking to be polled less often. */
  | { readonly _tag: "Pending"; readonly limited: boolean }
  | { readonly _tag: "Entered"; readonly grant: Grant };

/** How long a device code works, as the Codex CLI says: `DEVICE_CODE_TTL`. */
export const DEVICE_CODE_TTL_SECS = 15 * 60;

export class ModelProviders extends Context.Service<
  ModelProviders,
  {
    /** Asks `provider` whether `key` works, with the cheapest call it has. */
    readonly checkApiKey: (
      provider: Provider.Provider,
      key: Redacted.Redacted<string>,
    ) => Effect.Effect<KeyCheck, ProviderFailed | NotImplemented>;
    /** Starts a device sign-in to a ChatGPT plan. */
    readonly startChatGpt: Effect.Effect<DeviceLogin, ProviderFailed | NotImplemented>;
    /** Asks once whether the user entered the code: its grant once they have. */
    readonly pollChatGpt: (
      device: DeviceLogin,
    ) => Effect.Effect<Polled, ProviderFailed | NotImplemented>;
    /** Exchanges a grant for the login, once: OpenAI's code works once. */
    readonly exchangeChatGpt: (
      grant: Grant,
    ) => Effect.Effect<ChatGptLogin, ProviderFailed | NotImplemented>;
    /**
     * A new access token for the stored login: its refresh token works once, so the result is
     * stored before anything else renews it.
     */
    /** A refusal of the refresh token itself is `RefreshRefused`; every other failure is not. */
    readonly refreshChatGpt: (
      login: StoredLogin,
    ) => Effect.Effect<ChatGptLogin, ProviderFailed | RefreshRefused | NotImplemented>;
  }
>()("@mergeloop/handlers/ModelProviders") {
  /** No provider is called: each call is the route's 501. */
  static readonly notPorted: Layer.Layer<ModelProviders> = Layer.succeed(
    ModelProviders,
    ModelProviders.of({
      checkApiKey: () =>
        Effect.fail(new NotImplemented({ message: "Not implemented yet: checking a model key" })),
      startChatGpt: Effect.fail(
        new NotImplemented({ message: "Not implemented yet: the ChatGPT sign-in" }),
      ),
      pollChatGpt: () =>
        Effect.fail(new NotImplemented({ message: "Not implemented yet: the ChatGPT sign-in" })),
      exchangeChatGpt: () =>
        Effect.fail(new NotImplemented({ message: "Not implemented yet: the ChatGPT sign-in" })),
      refreshChatGpt: () =>
        Effect.fail(new NotImplemented({ message: "Not implemented yet: the ChatGPT sign-in" })),
    }),
  );

  /** The providers, called through the `HttpClient` the layer is given. */
  static readonly layer: Layer.Layer<ModelProviders, never, HttpClient.HttpClient> = Layer.effect(
    ModelProviders,
    Effect.map(HttpClient.HttpClient, (client) => make(client)),
  );
}

/** The Codex CLI's OAuth client. */
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
/** The claim OpenAI's tokens keep the ChatGPT account in. */
const AUTH_CLAIM = "https://api.openai.com/auth";

/**
 * The provider not reached, or not in time: it decided nothing. Every request is to a fixed host
 * on the list, so `send` refusing one off it is not met here.
 */
const unreached = (what: string, e: Unreached) =>
  new ProviderFailed({
    message: `${what}${e.why === "timedOut" ? `: no answer within ${TIMEOUT_SECS}s` : ""}`,
    transient: true,
  });

/**
 * The longest key sent to a provider: some 25 times the longest issued today (an OpenAI project
 * key, near 164 characters; Anthropic's near 108, OpenRouter's 73), so a longer format to come
 * still fits. Nothing reads a provider's text any more, so a long key costs one header.
 */
export const MAX_KEY_CHARS = 4096;

/** Whether every character of `key` can go in a header as the Rust sends it: visible ASCII. */
const headerSafe = (key: string) => /^[\x20-\x7e]*$/.test(key);

/**
 * `check_api_key`, telling the user the provider's status and its error code, if one on
 * `KEY_CODES`; never its message, which can echo the key.
 */
const checkApiKey = (client: HttpClient.HttpClient) => (provider: Provider.Provider, key: string) =>
  Effect.gen(function* () {
    const name = Provider.name(provider);
    if (key.length > MAX_KEY_CHARS) {
      return {
        _tag: "NotAKey",
        why: `the key is longer than ${MAX_KEY_CHARS} characters, more than any API key has`,
      } as KeyCheck;
    }
    if (!headerSafe(key)) {
      return { _tag: "NotAKey", why: "the key holds a character no API key has" } as KeyCheck;
    }
    const req =
      provider === "anthropic"
        ? request("GET", `${HOSTS.anthropic}/v1/models?limit=1`, {
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
          })
        : provider === "openai"
          ? request("GET", `${HOSTS.openai}/v1/models`, { authorization: `Bearer ${key}` })
          : request("GET", `${HOSTS.openrouter}/api/v1/key`, { authorization: `Bearer ${key}` });
    const res = yield* send(client, req).pipe(
      Effect.mapError((e) => unreached(`could not reach the ${name} API`, e)),
    );
    if (isSuccess(res.status)) return { _tag: "Valid" } as KeyCheck;
    const body = parse(res.text);
    const said = answered(
      res.status,
      codeOf(KEY_CODES, [at(body, "error", "code"), at(body, "error", "type")]),
    );
    if (res.status === 401 || res.status === 403) {
      return { _tag: "Invalid", why: said } as KeyCheck;
    }
    return yield* new ProviderFailed({
      message: `the ${name} API answered ${said}`,
      transient: true,
    });
  });

const SIGN_IN = "OpenAI's sign-in";
const noParse = () => new ProviderFailed({ message: `${SIGN_IN}: its answer does not parse` });

const nowSecs = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));

/**
 * The interval a sign-in is polled at, in seconds: as OpenAI gives it, within these. Below the
 * floor a dashboard would ask without pause; past the ceiling a user who entered the code would
 * wait more than a minute to be told.
 */
export const INTERVAL_SECS = { floor: 1, ceiling: 60, otherwise: 5 } as const;

/**
 * A user code as one can be: what the user types at OpenAI, shown and kept as the sign-in's hint.
 * Visible ASCII, 1 to 64 characters; OpenAI's are like `ABCD-12345`. Else the answer is OpenAI's
 * failing, before anything is kept: an empty code would stall the dashboard, a long one or one
 * not well-formed fail the vault's write, and a control character be shown.
 */
const USER_CODE = /^[\x21-\x7e]{1,64}$/;

/** `start`. */
const start = (client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const res = yield* send(
      client,
      withJson(request("POST", `${HOSTS.signIn}/api/accounts/deviceauth/usercode`, {}), {
        client_id: CLIENT_ID,
      }),
    ).pipe(Effect.mapError((e) => unreached(`could not reach ${SIGN_IN}`, e)));
    if (!isSuccess(res.status)) {
      return yield* new ProviderFailed({
        message: `${SIGN_IN} answered ${statusText(res.status)}`,
        transient: true,
      });
    }
    const body = asObject(parse(res.text));
    const id = body?.device_auth_id;
    const codes = [body?.user_code, body?.usercode].filter((c) => c !== undefined);
    const interval = body?.interval ?? null;
    if (
      typeof id !== "string" ||
      codes.length !== 1 ||
      typeof codes[0] !== "string" ||
      !USER_CODE.test(codes[0]) ||
      !(interval === null || typeof interval === "string")
    ) {
      return yield* noParse();
    }
    const now = yield* nowSecs;
    const given = interval === null ? undefined : parseU64(rustTrim(interval));
    return {
      device_auth_id: id,
      user_code: codes[0],
      verification_url: `${HOSTS.signIn}/codex/device`,
      interval_secs: Math.min(
        Math.max(given ?? INTERVAL_SECS.otherwise, INTERVAL_SECS.floor),
        INTERVAL_SECS.ceiling,
      ),
      expires_at: now + DEVICE_CODE_TTL_SECS,
    } satisfies DeviceLogin;
  });

/** A JWT's claims, unchecked: it came straight from the issuer, over TLS. */
const claims = (jwt: string): Value | undefined => {
  const payload = jwt.split(".")[1];
  if (payload === undefined) return undefined;
  const bytes = base64UrlStrict(payload.replace(/=+$/, ""));
  if (bytes === undefined) return undefined;
  return parse(utf8(bytes));
};

const fail = (message: string) => Effect.fail(new ProviderFailed({ message }));

/**
 * Whether a claim can be a login's hint: shown, and kept in the vault's hint, within its cap. At
 * most 254 characters, an email's most; well-formed; no control or format character (a NUL, a
 * line break, a direction override). The Rust's hint is the email, else the account, unchecked.
 */
const showable = (s: string | undefined): s is string =>
  s !== undefined &&
  s.length > 0 &&
  s.length <= 254 &&
  s.isWellFormed() &&
  !/[\p{Cc}\p{Cf}]/u.test(s);

/**
 * `ChatGptLogin::from_tokens`, and its `hint`. A refresh may leave out the ID token, and with it
 * the account and the email, or the refresh token: `was`, the login it renews, gives them.
 */
const fromTokens = (tokens: { readonly [k: string]: Value }, was?: StoredLogin) =>
  Effect.gen(function* () {
    const accessToken = tokens.access_token as string;
    const access = claims(accessToken);
    if (access === undefined) return yield* fail("not a JWT");
    const idText = tokens.id_token;
    const id = typeof idText === "string" ? claims(idText) : undefined;
    if (typeof idText === "string" && id === undefined) return yield* fail("not a JWT");
    const account =
      [id, access]
        .filter((c) => c !== undefined)
        .map((c) => asStr(at(c, AUTH_CLAIM, "chatgpt_account_id")))
        .find((a) => a !== undefined) ?? was?.account_id;
    if (account === undefined) return yield* fail("the ChatGPT login has no account");
    const expires = asU64(at(access, "exp"));
    if (expires === undefined) return yield* fail("the ChatGPT access token has no expiry");
    const refresh =
      typeof tokens.refresh_token === "string" ? tokens.refresh_token : was?.refresh_token;
    if (refresh === undefined) return yield* fail("the ChatGPT login has no refresh token");
    const email =
      (id === undefined ? undefined : asStr(at(id, "email"))) ?? was?.email ?? undefined;
    // The Rust's field order: serde writes a struct's fields as declared.
    const json = JSON.stringify({
      access_token: accessToken,
      refresh_token: refresh,
      account_id: account,
      email: email ?? null,
      expires_at: expires,
    });
    return {
      json: Redacted.make(json, { label: "chatgpt-login" }),
      hint: [email, account].find(showable) ?? "a ChatGPT account",
    };
  });

/** An optional string field as serde reads `Option<String>`: absent or null is none. */
const optionalString = (v: Value | undefined) =>
  v === undefined || v === null || typeof v === "string";

/**
 * `poll`'s first half: whether the user entered the code. A 403 or 404 is what OpenAI answers
 * until then; a 429 asks to be polled less often: not yet, and the route says to wait longer.
 */
const poll = (client: HttpClient.HttpClient) => (device: DeviceLogin) =>
  Effect.gen(function* () {
    if ((yield* nowSecs) >= device.expires_at) {
      return yield* fail("the code expired: sign in again");
    }
    const asked = yield* send(
      client,
      withJson(request("POST", `${HOSTS.signIn}/api/accounts/deviceauth/token`, {}), {
        device_auth_id: device.device_auth_id,
        user_code: device.user_code,
      }),
    ).pipe(Effect.mapError((e) => unreached(`could not reach ${SIGN_IN}`, e)));
    if (asked.status === 403 || asked.status === 404 || asked.status === 429) {
      return { _tag: "Pending", limited: asked.status === 429 } as Polled;
    }
    if (!isSuccess(asked.status)) {
      return yield* new ProviderFailed({
        message: `${SIGN_IN} answered ${statusText(asked.status)}`,
        transient: asked.status >= 500,
      });
    }
    const code = asObject(parse(asked.text));
    const authorization = code?.authorization_code;
    const verifier = code?.code_verifier;
    if (typeof authorization !== "string" || typeof verifier !== "string") {
      return yield* noParse();
    }
    return {
      _tag: "Entered",
      grant: { code: Redacted.make(authorization), verifier: Redacted.make(verifier) },
    } as Polled;
  });

/**
 * `poll`'s second half: the grant exchanged for the tokens. A refusal says its status and its
 * OAuth error code, never the rest of the answer, which can echo the grant. A 5xx or a 429
 * decided nothing that this request can know of: the sign-in is kept for the next poll, which
 * asks for the grant again.
 */
const exchange = (client: HttpClient.HttpClient) => (grant: Grant) =>
  Effect.gen(function* () {
    const res = yield* send(
      client,
      withForm(request("POST", `${HOSTS.signIn}/oauth/token`, {}), [
        ["grant_type", "authorization_code"],
        ["client_id", CLIENT_ID],
        ["code", Redacted.value(grant.code)],
        ["redirect_uri", `${HOSTS.signIn}/deviceauth/callback`],
        ["code_verifier", Redacted.value(grant.verifier)],
      ]),
    ).pipe(Effect.mapError((e) => unreached(`could not reach ${SIGN_IN}`, e)));
    if (!isSuccess(res.status)) {
      const body = parse(res.text);
      return yield* new ProviderFailed({
        message: `${SIGN_IN} answered ${answered(
          res.status,
          codeOf(OAUTH_CODES, [at(body, "error", "code"), at(body, "error")]),
        )}`,
        transient: res.status >= 500 || res.status === 429,
      });
    }
    const tokens = asObject(parse(res.text));
    if (
      tokens === undefined ||
      typeof tokens.access_token !== "string" ||
      !optionalString(tokens.refresh_token) ||
      !optionalString(tokens.id_token)
    ) {
      return yield* noParse();
    }
    return yield* fromTokens(tokens);
  });

/**
 * `ChatGptAuth::refresh`: the login's refresh token for a new access token. A refusal says its
 * status and OAuth error code only, as the exchange's does: the answer can echo the token.
 */
const refresh = (client: HttpClient.HttpClient) => (login: StoredLogin) =>
  Effect.gen(function* () {
    const renew = "the ChatGPT login could not be renewed: sign in again in the dashboard settings";
    const res = yield* send(
      client,
      withForm(request("POST", `${HOSTS.signIn}/oauth/token`, {}), [
        ["grant_type", "refresh_token"],
        ["client_id", CLIENT_ID],
        ["refresh_token", login.refresh_token],
      ]),
    ).pipe(Effect.mapError((e) => unreached(`${renew}: could not reach ${SIGN_IN}`, e)));
    if (!isSuccess(res.status)) {
      const body = parse(res.text);
      const code = codeOf(OAUTH_CODES, [at(body, "error", "code"), at(body, "error")]);
      const message = `${renew}: ${SIGN_IN} answered ${answered(res.status, code)}`;
      // The token itself refused, by the closed list alone; any other answer may pass.
      if (REFRESH_REFUSALS.some((r) => r.status === res.status && r.code === code))
        return yield* new RefreshRefused({ message });
      return yield* new ProviderFailed({
        message,
        transient: res.status >= 500 || res.status === 429,
      });
    }
    const tokens = asObject(parse(res.text));
    if (
      tokens === undefined ||
      typeof tokens.access_token !== "string" ||
      !optionalString(tokens.refresh_token) ||
      !optionalString(tokens.id_token)
    ) {
      return yield* noParse();
    }
    return yield* fromTokens(tokens, login);
  });

/** The providers over `client`. */
export const make = (client: HttpClient.HttpClient) =>
  ModelProviders.of({
    checkApiKey: (provider, key) => checkApiKey(client)(provider, Redacted.value(key)),
    startChatGpt: start(client),
    pollChatGpt: poll(client),
    exchangeChatGpt: exchange(client),
    refreshChatGpt: refresh(client),
  });
