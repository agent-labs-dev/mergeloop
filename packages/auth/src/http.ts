// The request parts a flow reads, and what it answers: cookies, the session token, the query and
// form fields, and a `Reply` the router turns into a response. `cookie`, `read_cookie`,
// `session_token`, `percent_encode` and `error_redirect` of the Rust.
import { Str } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Cookies, HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { SESSION_COOKIE } from "./constants.ts";
import { type AuthError, AuthRefused, describe, retryAfterSecs, utcOf } from "./errors.ts";

/** A request's headers, by lowercase name, as `HttpServerRequest.headers` holds them. */
export type Headers = { readonly [name: string]: string | undefined };

/**
 * `{name}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={secs}`, and `; Secure` on https: the
 * Rust's attributes, in its order. `maxAgeMs` rounds down to whole seconds.
 */
export const cookie = (name: string, value: string, maxAgeMs: number, secure: boolean): string =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`;

/** The cookie that clears `name`. */
export const clearCookie = (name: string, secure: boolean): string => cookie(name, "", 0, secure);

/**
 * The value of cookie `name`: the first pair of that name, as the Rust reads `Cookie`. `None` when
 * missing or empty.
 */
export const readCookie = (headers: Headers, name: string): Option.Option<string> => {
  const raw = headers.cookie;
  if (raw === undefined) return Option.none();
  for (const pair of raw.split(";")) {
    const trimmed = Str.trim(pair);
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    if (trimmed.slice(0, eq) === name) {
      const value = trimmed.slice(eq + 1);
      return value === "" ? Option.none() : Option.some(value);
    }
  }
  return Option.none();
};

/** The browser's session cookie, or an MCP client's `Authorization: Bearer` header, which wins. */
export const sessionToken = (headers: Headers): Option.Option<Redacted.Redacted<string>> => {
  const auth = headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const t = Str.trim(auth.slice("Bearer ".length));
    if (t !== "") return Option.some(Redacted.make(t, { label: "session-token" }));
  }
  return Option.map(readCookie(headers, SESSION_COOKIE), (t) =>
    Redacted.make(t, { label: "session-token" }),
  );
};

/** `s` as one part of a URL: every byte of its UTF-8 but `A-Za-z0-9-_.~` as `%XX`. */
export const percentEncode = (s: string): string =>
  Array.from(new TextEncoder().encode(s), (b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9\-_.~]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");

/** What a flow answers. The router writes it out with `toResponse`. */
export type Reply =
  /** `Redirect::to`: a 303 to `location`, setting `cookies` (whole `Set-Cookie` values). */
  | {
      readonly _tag: "Redirect";
      readonly location: string;
      readonly cookies: ReadonlyArray<string>;
    }
  /** A 204, setting `cookies`. */
  | { readonly _tag: "NoContent"; readonly cookies: ReadonlyArray<string> }
  /** JSON, its text exactly as the Rust writes it. */
  | {
      readonly _tag: "Json";
      readonly status: number;
      readonly body: string;
      readonly cookies: ReadonlyArray<string>;
      readonly headers: { readonly [name: string]: string };
    }
  /** A page of the sign-in, with the headers that keep it unframed and out of caches. */
  | { readonly _tag: "Page"; readonly status: number; readonly body: string }
  /** Plain text, as `(StatusCode, String)` answers. */
  | {
      readonly _tag: "Text";
      readonly status: number;
      readonly body: string;
      readonly headers: { readonly [name: string]: string };
    };

export const redirect = (location: string, cookies: ReadonlyArray<string> = []): Reply => ({
  _tag: "Redirect",
  location,
  cookies,
});

export const json = (
  status: number,
  body: string,
  options?: {
    readonly cookies?: ReadonlyArray<string>;
    readonly headers?: { readonly [name: string]: string };
  },
): Reply => ({
  _tag: "Json",
  status,
  body,
  cookies: options?.cookies ?? [],
  headers: options?.headers ?? {},
});

export const text = (status: number, body: string): Reply => ({
  _tag: "Text",
  status,
  body,
  headers: {},
});

/** Back to the dashboard, which shows `error`. */
export const errorRedirect = (error: string): Reply => redirect(`/?error=${percentEncode(error)}`);

/**
 * A refusal as the Rust answers it: its status and text; a rate limit with `Retry-After`. The
 * one place a refusal becomes a reply, so the one place an internal error's reason is logged:
 * its 500 says only `internal error`.
 */
export const refusalReply = (e: AuthError, nowMs: number): Effect.Effect<Reply> =>
  e._tag === "AuthInternal"
    ? Effect.as(
        Effect.logError("internal error").pipe(Effect.annotateLogs({ error: e.reason })),
        replyOf(e, nowMs),
      )
    : Effect.succeed(replyOf(e, nowMs));

const replyOf = (e: AuthError, nowMs: number): Reply => {
  switch (e._tag) {
    case "AuthRefused":
      return e.retryAfterSecs === undefined
        ? text(e.status, e.message)
        : {
            _tag: "Text",
            status: e.status,
            body: e.message,
            headers: { "retry-after": String(Math.max(1, Math.floor(e.retryAfterSecs))) },
          };
    case "AuthLimited": {
      const now = utcOf(nowMs);
      return {
        _tag: "Text",
        status: 503,
        body: `${describe(e, now)}.`,
        headers: { "retry-after": String(retryAfterSecs(e, now)) },
      };
    }
    case "AuthInternal":
      return text(500, "internal error");
  }
};

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
} as const;

/**
 * The reply's cookies as Effect's, each its own `Set-Cookie`, as the Rust sends them: a header
 * appended twice would join them with `, `, which a browser reads as one cookie. Effect writes a
 * cookie's attributes in its own order (`Max-Age; Path; HttpOnly; Secure; SameSite`), the same
 * attributes and values as the Rust's; no client reads their order. A cookie Effect cannot read
 * back is a defect of the flow that wrote it, never dropped.
 */
const withCookies = (
  res: HttpServerResponse.HttpServerResponse,
  cookies: ReadonlyArray<string>,
): HttpServerResponse.HttpServerResponse => {
  if (cookies.length === 0) return res;
  const parsed = Cookies.fromSetCookie(cookies);
  if (Cookies.toSetCookieHeaders(parsed).length !== cookies.length) {
    throw new Error(`a reply's cookies do not all read back: ${cookies.length} written`);
  }
  return HttpServerResponse.mergeCookies(res, parsed);
};

/** The reply as Effect's `HttpServerResponse`, headers and cookies as the Rust's. */
export const toResponse = (reply: Reply): HttpServerResponse.HttpServerResponse => {
  switch (reply._tag) {
    case "Redirect":
      return withCookies(
        HttpServerResponse.empty({ status: 303, headers: { location: reply.location } }),
        reply.cookies,
      );
    case "NoContent":
      return withCookies(HttpServerResponse.empty({ status: 204 }), reply.cookies);
    case "Json":
      return withCookies(
        HttpServerResponse.text(reply.body, {
          status: reply.status,
          contentType: "application/json",
          headers: reply.headers,
        }),
        reply.cookies,
      );
    case "Page":
      return HttpServerResponse.text(reply.body, {
        status: reply.status,
        contentType: PAGE_HEADERS["content-type"],
        headers: PAGE_HEADERS,
      });
    case "Text":
      return HttpServerResponse.text(reply.body, {
        status: reply.status,
        contentType: "text/plain; charset=utf-8",
        headers: reply.headers,
      });
  }
};

/**
 * A query or form's fields, as serde reads them into a struct of `Option<String>`: a key given
 * twice is refused, naming it, as `duplicate field`.
 */
export const fields = (
  params: URLSearchParams,
  names: ReadonlyArray<string>,
): { readonly [name: string]: string | undefined } | { readonly duplicate: string } => {
  const out: { [name: string]: string | undefined } = {};
  for (const name of names) {
    const all = params.getAll(name);
    if (all.length > 1) return { duplicate: name };
    out[name] = all[0];
  }
  return out;
};

/** axum's refusal of a query that does not deserialize: 400. */
export const badQuery = (why: string): AuthRefused =>
  new AuthRefused({ status: 400, message: `Failed to deserialize query string: ${why}` });

/** axum's refusal of a form body that does not deserialize: 422. */
export const badForm = (why: string): AuthRefused =>
  new AuthRefused({ status: 422, message: `Failed to deserialize form body: ${why}` });

/** axum's refusal of a JSON body of the wrong shape: 422. */
export const badJson = (why: string): AuthRefused =>
  new AuthRefused({
    status: 422,
    message: `Failed to deserialize the JSON body into the target type: ${why}`,
  });

/** Rust's `str::parse::<u64>`: digits, a leading `+` allowed; `undefined` for anything else. */
export const parseU64 = (s: string): number | undefined => {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : undefined;
};
