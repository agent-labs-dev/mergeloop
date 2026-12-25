// The consent page: no code goes to an MCP client before the user says yes, in the browser that
// signed in, and a yes is never remembered. `ask`, `consent`, `answer` and the page of
// `crates/web/src/oauth.rs`.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { loginCode } from "./codes.ts";
import { secureCookies } from "./config.ts";
import { CONSENT, CONSENT_COOKIE } from "./constants.ts";
import { hash, randomToken } from "./crypto.ts";
import type { Deps } from "./deps.ts";
import { AuthInternal, type AuthLimited, internal } from "./errors.ts";
import {
  badForm,
  badQuery,
  cookie,
  fields,
  type Headers,
  type Reply,
  readCookie,
  redirect,
  refusalReply,
} from "./http.ts";
import { decodeClient, encodeClient, type McpClient, mcpRedirect } from "./mcpClient.ts";
import { hosted, redirectAllowed } from "./redirects.ts";
import { consentSecret } from "./sessions.ts";

/**
 * Asks the user, in the browser that signed in, whether `client` may have the session `token`
 * of `login`: the cookie that binds the request to the browser, and the consent page's path.
 */
export const ask = (
  d: Deps,
  headers: Headers,
  client: McpClient,
  token: Redacted.Redacted<string>,
  login: string,
  now: number,
): Effect.Effect<{ readonly cookie: string; readonly page: string }, AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    // A browser keeps its secret, so two sign-ins in one browser can both be answered.
    const browser = Option.getOrElse(
      Option.filter(readCookie(headers, CONSENT_COOKIE), (b) => b.length === 32),
      () => randomToken(24),
    );
    const request = randomToken(32);
    const requestHash = yield* hash(request);
    const sealed = yield* d.vault
      .seal(consentSecret(requestHash), token)
      .pipe(Effect.mapError(internal));
    yield* d.sessions
      .createConsent(requestHash, {
        browserHash: yield* hash(browser),
        tokenHash: yield* hash(Redacted.value(token)),
        token: sealed,
        client: encodeClient(client),
        login,
        expiresAt: now + CONSENT,
      })
      .pipe(Effect.mapError(internal));
    return {
      cookie: cookie(CONSENT_COOKIE, browser, CONSENT, secureCookies(d.config.publicUrl)),
      page: `/oauth/consent?request=${request}`,
    };
  });

/** The hash of the browser's consent secret, if it has one. */
const browserHash = (headers: Headers): Effect.Effect<Option.Option<string>> =>
  Option.match(readCookie(headers, CONSENT_COOKIE), {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (b) => Effect.map(hash(b), Option.some),
  });

/** `GET /oauth/consent`: who asks, what a yes gives it, and the code to compare. */
export const consentPage = (
  d: Deps,
  headers: Headers,
  query: URLSearchParams,
  now: number,
): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const q = fields(query, ["request"]);
    if ("duplicate" in q) {
      return yield* refusalReply(badQuery(`duplicate field \`${q.duplicate}\``), now);
    }
    const request = q.request ?? "";
    const browser = yield* browserHash(headers);
    if (Option.isNone(browser)) return unanswerable;
    const found = yield* Effect.result(
      d.sessions.consent(yield* hash(request), browser.value, now),
    );
    if (found._tag === "Failure") return yield* internalError(found.failure.message, now);
    if (Option.isNone(found.success)) return unanswerable;
    const client = decodeClient(found.success.value.client);
    if (Option.isNone(client)) {
      return yield* internalError("a consent's client does not parse", now);
    }
    // A client whose redirect no client may have is no request to show: `answer` refuses it too.
    const shown = shownClient(client.value);
    if (Option.isNone(shown)) return unanswerable;
    return page(200, askPage(shown.value, found.success.value.login, request));
  });

/**
 * `POST /oauth/consent`: the user's answer, from the consent page in the browser that signed in,
 * once. The client gets its one-time code, or OAuth's `access_denied`.
 */
export const answer = (
  d: Deps,
  headers: Headers,
  form: URLSearchParams,
  now: number,
): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const f = fields(form, ["request", "decision"]);
    if ("duplicate" in f)
      return yield* refusalReply(badForm(`duplicate field \`${f.duplicate}\``), now);
    if (f.request === undefined)
      return yield* refusalReply(badForm("missing field `request`"), now);
    if (f.decision === undefined)
      return yield* refusalReply(badForm("missing field `decision`"), now);
    const decision = f.decision;
    if (decision !== "allow" && decision !== "deny") {
      return yield* refusalReply(
        badForm(`unknown variant \`${decision}\`, expected \`allow\` or \`deny\``),
        now,
      );
    }
    const browser = yield* browserHash(headers);
    if (Option.isNone(browser)) return unanswerable;
    const requestHash = yield* hash(f.request);
    const outcome = yield* Effect.result(
      Effect.gen(function* () {
        const taken = yield* d.sessions
          .takeConsent(requestHash, browser.value, now)
          .pipe(Effect.mapError(internal));
        if (taken._tag !== "Taken") return Option.none<string>();
        const client = decodeClient(taken.value.client);
        // The server wrote both, and checked the redirect before: a row that says otherwise is
        // no request to answer.
        if (Option.isNone(client) || !redirectAllowed(client.value.redirectUri)) {
          // The session it would have handed over goes with it.
          yield* d.sessions.delete(taken.value.tokenHash).pipe(Effect.mapError(internal));
          return Option.none<string>();
        }
        if (decision === "deny") {
          yield* d.sessions.delete(taken.value.tokenHash).pipe(Effect.mapError(internal));
          return Option.some(mcpRedirect(client.value, { error: "You denied the sign-in." }));
        }
        const token = yield* d.vault
          .open(consentSecret(requestHash), taken.value.token)
          .pipe(Effect.mapError(internal));
        const code = yield* loginCode(d, token.value, client.value.challenge, now);
        return Option.some(mcpRedirect(client.value, { code: Redacted.value(code) }));
      }),
    );
    if (outcome._tag === "Failure") {
      const e = outcome.failure;
      return yield* internalError(e._tag === "AuthInternal" ? e.reason : e._tag, now);
    }
    return Option.match(outcome.success, {
      onNone: () => unanswerable,
      onSome: (to) => redirect(to),
    });
  });

/** A page of the sign-in. Never framed, so no other page can trick a click onto it. */
export const page = (status: number, body: string): Reply => ({
  _tag: "Page",
  status,
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · MergeLoop</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`,
});

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:16px;background:#fff;color:#111;overflow-wrap:anywhere}main{max-width:32rem;margin:10vh auto}.code strong{font:600 1.5rem ui-monospace,monospace;letter-spacing:.1em}.host{font-family:ui-monospace,monospace}button{font:inherit;padding:.5rem 1.25rem;margin-right:.5rem}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}";

const unanswerable: Reply = page(
  403,
  "<h1>This sign-in cannot be answered here</h1><p>It expired, was answered already, or started in another browser. Start the sign-in again from the program that asked.</p>",
);

/** A 500 that says `internal error`, its reason in the log alone. */
const internalError = (reason: string, now: number): Effect.Effect<Reply> =>
  refusalReply(new AuthInternal({ reason }), now);

/** A value a client supplied that its own validating function let onto the page. */
declare const shown: unique symbol;
export type ShownText = string & { readonly [shown]: true };

const mint = (s: string): ShownText => s as ShownText;

/**
 * The characters a name on the page may hold: ASCII letters, digits, space, and
 * `. , - _ ' ( ) + : / ! ? # @ &`.
 */
const SHOWN = /^[A-Za-z0-9 .,\-_'()+:/!?#@&]{1,64}$/;

/**
 * A client's name as the page shows it: only if every character is on the allowlist, 1 to 64 of
 * them, at least one a letter or a digit. Any other name is as no name. Differs on purpose: the
 * Rust shows any name without a control character, and a name can draw nothing, stack marks
 * over the lines around it, or turn the page's warning around itself.
 */
export const shownName = (name: string): Option.Option<ShownText> =>
  SHOWN.test(name) && /[A-Za-z0-9]/.test(name) ? Option.some(mint(name)) : Option.none();

/** A code a terminal can show: 1 to 16 letters, digits and dashes. */
export const validUserCode = (code: string): boolean => /^[A-Za-z0-9-]{1,16}$/.test(code);

/**
 * A client's user code as the page shows it: what `validUserCode` takes, 1 to 16 letters, digits
 * and dashes. Any other is as no code. The cookie's client is checked here: `authorize` is not
 * the only way in.
 */
export const shownCode = (code: string): Option.Option<ShownText> =>
  validUserCode(code) ? Option.some(mint(code)) : Option.none();

/** The site a redirect goes to, as the page names it: `hosted`'s DNS name or IPv6 literal. */
export const shownHost = (redirectUri: string): Option.Option<ShownText> =>
  Option.map(Option.fromNullishOr(hosted(redirectUri)), mint);

/**
 * Every value of a client the page renders, each through its own function: the page takes only
 * this, so no value reaches it unchecked. `None` for a client whose redirect no client may have:
 * its page is not shown.
 */
export interface ShownClient {
  /** The site the code goes to; `None` for a program on this machine. */
  readonly site: Option.Option<ShownText>;
  readonly name: Option.Option<ShownText>;
  readonly userCode: Option.Option<ShownText>;
}

export const shownClient = (client: McpClient): Option.Option<ShownClient> =>
  redirectAllowed(client.redirectUri)
    ? Option.some({
        site: shownHost(client.redirectUri),
        name: Option.flatMap(client.name, shownName),
        userCode: Option.flatMap(client.userCode, shownCode),
      })
    : Option.none();

/** HTML text: `escape` of `crates/web/src/blog.rs`. */
export const escapeHtml = (s: string): string =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/**
 * The question, in plain words: a program on this computer, or the site the code goes to, and how
 * the user tells it is the one they started.
 */
export const askPage = (client: ShownClient, login: string, request: string): string => {
  const [who, guard] = Option.isSome(client.site)
    ? [
        `The site <strong class="host">${escapeHtml(client.site.value)}</strong>`,
        `<p>Allow only if you just started this sign-in yourself, on ${escapeHtml(client.site.value)}.</p>`,
      ]
    : [
        "A program on this computer",
        Option.match(client.userCode, {
          onSome: (code) =>
            `<p class="code">Code: <strong>${escapeHtml(code)}</strong></p><p>This code must match the one your terminal shows. If it does not, or you did not just start this sign-in, deny it.</p>`,
          onNone: () =>
            "<p><strong>No code was given.</strong> <code>mergeloop login</code> always shows one, so this is not it. Allow only if you just started this sign-in yourself, from the program named above.</p>",
        }),
      ];
  const name = Option.match(client.name, {
    onSome: (n) => `It calls itself <strong>${escapeHtml(n)}</strong>, a name anyone can give it.`,
    onNone: () => "It gave no name.",
  });
  return `<h1>Allow this sign-in?</h1><p>${who} asks to sign in to MergeLoop as you, <strong>${escapeHtml(login)}</strong>. ${name}</p><p>If you allow it, it acts as you in MergeLoop: it can do anything you can do there, in every workspace you can reach, until it goes 30 days without using the sign-in.</p>${guard}<form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${escapeHtml(request)}"><button name="decision" value="deny">Deny</button> <button name="decision" value="allow">Allow</button></form>`;
};
