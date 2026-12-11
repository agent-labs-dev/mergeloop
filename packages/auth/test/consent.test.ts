// `crates/web/src/tests/consent.rs`, by name in camelCase: an MCP client's sign-in, through GitHub
// (faked) and the consent page. No code reaches the client until the user says yes on the page,
// in the browser that signed in. And the MCP tests of `crates/web/src/lib.rs` that are auth's.
import { describe, expect, it } from "@effect/vitest";
import { Vault } from "@mergeloop/vault";
import { Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { askPage, escapeHtml, shownClient } from "../src/consent.ts";
import { CONSENT, LOGIN_CODE } from "../src/constants.ts";
import { hash, pkce } from "../src/crypto.ts";
import { percentEncode, type Reply, toResponse } from "../src/http.ts";
import { encodeClient } from "../src/mcpClient.ts";
import {
  bearer,
  bodyOf,
  github,
  params,
  queryParam,
  redirectOf,
  session,
  statusOf,
  stored,
  withCookies,
  world,
} from "./support.ts";

const REDIRECT = "http://127.0.0.1:9999/callback";
/** Where Nebula's MCP connector has its code sent. */
const SITE = "https://api.nebula.gg/mcp-servers/oauth/callback";

/** A client signing in, up to the consent page. */
const startAt = (name: string, redirectUri: string, extra: string) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const registered = yield* auth.register({
      client_name: name,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
    expect(statusOf(registered)).toBe(201);
    const clientId = JSON.parse(bodyOf(registered)).client_id as string;
    const p = yield* pkce;
    const toGithub = redirectOf(
      yield* auth.authorize(
        params(
          `response_type=code&client_id=${percentEncode(clientId)}&redirect_uri=${percentEncode(redirectUri)}&state=s%20t&code_challenge=${p.challenge}&code_challenge_method=S256${extra}`,
        ),
      ),
    );
    expect(toGithub.location.startsWith("https://github.com/")).toBe(true);
    const back = redirectOf(
      yield* auth.loginCallback(
        withCookies(...toGithub.cookies),
        params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
      ),
    );
    const cookies = back.cookies.filter((c) => !c.endsWith("=")).join("; ");
    const request = () => queryParam(back.location, "request");
    return { pkce: p, page: back.location, cookies, request };
  });

const start = (name: string, extra = "") => startAt(name, REDIRECT, extra);

type SignIn = Effect.Success<ReturnType<typeof start>>;

/** The consent page, as the browser with `cookies` gets it. */
const pageAs = (s: SignIn, cookies: string) =>
  Effect.flatMap(Auth, (auth) =>
    auth.consent({ cookie: cookies }, params(s.page.split("?")[1] ?? "")),
  );

/** The page's answer `decision` for `request`, as the browser with `cookies` posts it. */
const answerAs = (cookies: string, request: string, decision: string) =>
  Effect.flatMap(Auth, (auth) =>
    auth.answer({ cookie: cookies }, params(`request=${request}&decision=${decision}`)),
  );

const answer = (s: SignIn, decision: string) => answerAs(s.cookies, s.request(), decision);

/** Trades the code the client got for its session. */
const trade = (s: SignIn, code: string) =>
  Effect.flatMap(Auth, (auth) =>
    auth.token(
      params(`grant_type=authorization_code&code=${code}&code_verifier=${s.pkce.verifier}`),
    ),
  ).pipe(Effect.map((r) => JSON.parse(bodyOf(r))));

const loginOf = (token: string) =>
  Effect.flatMap(Auth, (auth) => auth.session(bearer(token))).pipe(
    Effect.map((r) => JSON.parse(bodyOf(r)).user?.login),
  );

const refused = (reply: Reply) => {
  expect(statusOf(reply)).toBe(403);
  expect(reply._tag).not.toBe("Redirect");
};

describe("consent.rs", () => {
  it.effect("anMcpSignInGivesItsCodeOnlyAfterTheUserAllowsIt", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("Claude Code");
        // The callback goes to the page, not the client.
        expect(s.page.startsWith("/oauth/consent?request=")).toBe(true);
        expect(s.cookies.startsWith("mp_consent=")).toBe(true);
        expect(s.page).not.toContain("code=");

        const page = yield* pageAs(s, s.cookies);
        expect(page._tag).toBe("Page");
        expect(statusOf(page)).toBe(200);
        const html = bodyOf(page);
        for (const words of [
          "Claude Code",
          "A program on this computer",
          "ana",
          "acts as you",
          "No code was given",
        ]) {
          expect(html).toContain(words);
        }
        expect(html).toContain(s.request());

        const back = redirectOf(yield* answer(s, "allow"));
        expect(back.location.startsWith("http://127.0.0.1:9999/callback?code=")).toBe(true);
        expect(back.location.endsWith("&state=s%20t")).toBe(true);
        const token = yield* trade(s, queryParam(back.location, "code"));
        expect(token.token_type).toBe("Bearer");
        expect(yield* loginOf(token.access_token)).toBe("ana");
      }),
    ),
  );

  it.effect("thePageShowsTheCodeTheSignInCarries", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("mergeloop login", "&user_code=WXYZ-2345");
        const html = bodyOf(yield* pageAs(s, s.cookies));
        expect(html).toContain("WXYZ-2345");
        expect(html).toContain("must match");
        expect(html).not.toContain("No code was given");

        // A name is the client's to choose: it is shown, never run.
        const named = yield* start("<script>x</script>");
        const page = bodyOf(yield* pageAs(named, named.cookies));
        expect(page).not.toContain("<script>x");
        // Not on the allowlist: shown as no name at all.
        expect(page).toContain("It gave no name.");

        // A code that is not one, back to the client before GitHub.
        const auth = yield* Auth;
        const p = yield* pkce;
        const back = redirectOf(
          yield* auth.authorize(
            params(
              `response_type=code&client_id=c&redirect_uri=${percentEncode(REDIRECT)}&state=x&code_challenge=${p.challenge}&code_challenge_method=S256&user_code=%3Cb%3E`,
            ),
          ),
        );
        expect(
          back.location.startsWith("http://127.0.0.1:9999/callback?error=invalid_request"),
        ).toBe(true);
      }),
    ),
  );

  it.effect("onlyTheBrowserThatSignedInMayAnswerAndOnlyOnceInTime", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("Claude Code");
        const other = yield* start("Claude Code");

        // Another browser, or none: neither the page nor the answer.
        expect(statusOf(yield* pageAs(s, other.cookies))).toBe(403);
        refused(yield* answerAs(other.cookies, s.request(), "allow"));
        refused(yield* answerAs("", s.request(), "allow"));
        // The browser, but a request it was not shown.
        refused(yield* answerAs(s.cookies, "guess", "allow"));

        // Once only.
        const back = redirectOf(yield* answer(s, "allow"));
        expect(back.location).toContain("code=");
        refused(yield* answer(s, "allow"));
        refused(yield* answer(s, "deny"));

        // Not after its time.
        yield* TestClock.adjust(CONSENT);
        expect(statusOf(yield* pageAs(other, other.cookies))).toBe(403);
        refused(yield* answer(other, "allow"));
      }),
    ),
  );

  it.effect("aDeniedSignInReachesTheClientAsAnError", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("Claude Code");
        const sql = yield* SqlClient.SqlClient;
        const sessions = Effect.map(
          sql<{ n: number }>`SELECT count(*) AS n FROM sessions`,
          (r) => r[0]?.n,
        );
        const before = yield* sessions;

        const back = redirectOf(yield* answer(s, "deny"));
        expect(
          back.location.startsWith(
            "http://127.0.0.1:9999/callback?error=access_denied&error_description=",
          ),
        ).toBe(true);
        expect(back.location.endsWith("&state=s%20t")).toBe(true);
        // The session it would have handed over is gone.
        expect(yield* sessions).toBe((before ?? 0) - 1);
      }),
    ),
  );

  it.effect("aSiteSignsInAsNebulaDoes", () =>
    world({ github }).run(
      Effect.gen(function* () {
        // Nebula names the MCP resource, and the scopes it found, which are none.
        const s = yield* startAt(
          "Nebula",
          SITE,
          "&resource=http%3A%2F%2Flocalhost%3A8080%2Fmcp&scope=",
        );
        expect(s.page.startsWith("/oauth/consent?request=")).toBe(true);

        // The page names the site the code goes to, and no terminal code.
        const page = yield* pageAs(s, s.cookies);
        expect(statusOf(page)).toBe(200);
        const html = bodyOf(page);
        expect(html).toContain('The site <strong class="host">api.nebula.gg</strong>');
        expect(html).toContain("Nebula");
        expect(html).not.toContain("A program on this computer");
        expect(html).not.toContain("No code was given");

        const back = redirectOf(yield* answer(s, "allow"));
        expect(back.location.startsWith(`${SITE}?code=`)).toBe(true);
        expect(back.location.endsWith("&state=s%20t")).toBe(true);

        // Nebula's exchange carries its client, redirect and resource too.
        const auth = yield* Auth;
        const token = JSON.parse(
          bodyOf(
            yield* auth.token(
              params(
                `grant_type=authorization_code&code=${queryParam(back.location, "code")}&code_verifier=${s.pkce.verifier}&client_id=x&redirect_uri=${percentEncode(SITE)}&resource=http%3A%2F%2Flocalhost%3A8080%2Fmcp`,
              ),
            ),
          ),
        );
        expect(yield* loginOf(token.access_token)).toBe("ana");

        // A bad link to a site is answered here: mergeloop.ai bounces no browser to a site.
        const bad = yield* auth.authorize(
          params(
            `response_type=code&client_id=c&redirect_uri=${percentEncode("https://evil.example/cb")}&state=x`,
          ),
        );
        expect(bad).toEqual({
          _tag: "Text",
          status: 400,
          body: "This sign-in link is not valid.",
          headers: {},
        });
      }),
    ),
  );
});

describe("the consent page", () => {
  it.effect("thePageIsTheRustsByteForByteAndNeverFramed", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("Claude Code", "&user_code=AB-12");
        const page = yield* pageAs(s, s.cookies);
        expect(page).toEqual({
          _tag: "Page",
          status: 200,
          body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · MergeLoop</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:16px;background:#fff;color:#111;overflow-wrap:anywhere}main{max-width:32rem;margin:10vh auto}.code strong{font:600 1.5rem ui-monospace,monospace;letter-spacing:.1em}.host{font-family:ui-monospace,monospace}button{font:inherit;padding:.5rem 1.25rem;margin-right:.5rem}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}</style></head><body><main><h1>Allow this sign-in?</h1><p>A program on this computer asks to sign in to MergeLoop as you, <strong>ana</strong>. It calls itself <strong>Claude Code</strong>, a name anyone can give it.</p><p>If you allow it, it acts as you in MergeLoop: it can do anything you can do there, in every workspace you can reach, until it goes 30 days without using the sign-in.</p><p class="code">Code: <strong>AB-12</strong></p><p>This code must match the one your terminal shows. If it does not, or you did not just start this sign-in, deny it.</p><form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${s.request()}"><button name="decision" value="deny">Deny</button> <button name="decision" value="allow">Allow</button></form></main></body></html>`,
        });
        const res = toResponse(page);
        expect(res.headers["x-frame-options"]).toBe("DENY");
        expect(res.headers["referrer-policy"]).toBe("no-referrer");
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers["content-security-policy"]).toBe(
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
      }),
    ),
  );

  it.effect("twoSignInsInOneBrowserCanBothBeAnswered", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const first = yield* start("Claude Code");
        // The second sign-in starts in the same browser: it keeps its consent secret.
        const auth = yield* Auth;
        const p = yield* pkce;
        const toGithub = redirectOf(
          yield* auth.authorize(
            params(
              `response_type=code&client_id=c&redirect_uri=${percentEncode(REDIRECT)}&code_challenge=${p.challenge}&code_challenge_method=S256`,
            ),
          ),
        );
        const back = redirectOf(
          yield* auth.loginCallback(
            withCookies(...toGithub.cookies, first.cookies),
            params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
          ),
        );
        expect(back.cookies.find((c) => c.startsWith("mp_consent="))).toBe(first.cookies);
        const second = queryParam(back.location, "request");
        expect(redirectOf(yield* answerAs(first.cookies, second, "allow")).location).toContain(
          "code=",
        );
        expect(redirectOf(yield* answer(first, "allow")).location).toContain("code=");
      }),
    ),
  );

  it.effect("theCodeAYesGivesLastsTwoMinutes", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("Claude Code");
        const back = redirectOf(yield* answer(s, "allow"));
        yield* TestClock.adjust(LOGIN_CODE);
        const late = yield* trade(s, queryParam(back.location, "code"));
        expect(late.error).toBe("invalid_grant");
      }),
    ),
  );

  it.effect("aConsentNamingARedirectNoClientMayHaveIsNotAnswered", () =>
    // Not in the Rust: the server wrote the row, and checked its redirect then; a row that says
    // otherwise, tampered or from an older rule, is no request to answer.
    world({ github }).run(
      Effect.gen(function* () {
        const sessions = yield* Sessions;
        const vault = yield* Vault;
        const browser = "b".repeat(32);
        const request = "r".repeat(43);
        const requestHash = yield* hash(request);
        yield* sessions.createConsent(requestHash, {
          browserHash: yield* hash(browser),
          tokenHash: yield* hash("tok"),
          token: yield* vault.seal(`consent/${requestHash}`, "tok"),
          client: encodeClient({
            redirectUri: "http://evil.example/cb",
            state: Option.none(),
            challenge: "c",
            name: Option.none(),
            userCode: Option.none(),
          }),
          login: "ana",
          expiresAt: Date.UTC(2026, 11, 8, 13),
        });
        yield* session("tok");
        refused(yield* answerAs(`mp_consent=${browser}`, request, "allow"));
        // The session the row would have handed over goes with it.
        expect(yield* stored("tok")).toEqual(Option.none());
      }),
    ),
  );

  it.effect("aConsentSecretOfAnotherLengthIsReplacedNotReused", () =>
    world({ github }).run(
      Effect.gen(function* () {
        // A cookie a sibling site planted, or an old one: the browser gets a secret of its own.
        const auth = yield* Auth;
        const p = yield* pkce;
        // Each its own sign-in: a sign-in trades its code once.
        for (const planted of ["x", "y".repeat(31), "z".repeat(33)]) {
          const toGithub = redirectOf(
            yield* auth.authorize(
              params(
                `response_type=code&redirect_uri=${percentEncode(REDIRECT)}&code_challenge=${p.challenge}&code_challenge_method=S256`,
              ),
            ),
          );
          const back = redirectOf(
            yield* auth.loginCallback(
              withCookies(...toGithub.cookies, `mp_consent=${planted}`),
              params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
            ),
          );
          const secret = back.cookies
            .find((c) => c.startsWith("mp_consent="))
            ?.slice("mp_consent=".length);
          expect(secret).toMatch(/^[A-Za-z0-9_-]{32}$/);
          expect(secret).not.toBe(planted);
        }
      }),
    ),
  );

  it.effect("aNameThatDrawsNothingReachesThePageAsNoName", () =>
    // Registration takes it (no control or format character), the cookie carries it: the page,
    // whose one function decides, shows no name.
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("\u2800\u2800\u2800");
        const html = bodyOf(yield* pageAs(s, s.cookies));
        expect(html).toContain("It gave no name.");
        expect(html).not.toContain("\u2800");
      }),
    ),
  );

  it.effect("aQuoteInANameNeverLeavesItsText", () =>
    world({ github }).run(
      Effect.sync(() => {
        expect(escapeHtml(`"'<>&`)).toBe("&quot;'&lt;&gt;&amp;");
        // A name may not hold one; the request and the login, in attributes and text, are escaped.
        const html = askPage(
          Option.getOrThrow(
            shownClient({
              redirectUri: REDIRECT,
              state: Option.none(),
              challenge: "c",
              name: Option.none(),
              userCode: Option.none(),
            }),
          ),
          'an" onmouseover="x',
          'r" onmouseover="x',
        );
        expect(html).toContain('value="r&quot; onmouseover=&quot;x"');
        expect(html).toContain("an&quot; onmouseover=&quot;x");
        expect(html).not.toContain('" onmouseover="');
      }),
    ),
  );

  it.effect("aNameThatIsBlankOrReordersThePageIsRefused", () =>
    world().run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        for (const name of [
          "",
          "   ",
          "\u00a0",
          "Claude\u202eedoC",
          "a\u2066b\u2069",
          "a\u200fb",
          "a\u2028b",
          "a\u2029b",
          "a\u0000b",
          "a\u00adb",
        ]) {
          const r = yield* auth.register({ client_name: name, redirect_uris: [REDIRECT] });
          expect(statusOf(r), name).toBe(400);
          expect(JSON.parse(bodyOf(r)).error).toBe("invalid_client_metadata");
        }
        expect(
          statusOf(yield* auth.register({ client_name: "Claude Code", redirect_uris: [REDIRECT] })),
        ).toBe(201);
      }),
    ),
  );

  it.effect("aMalformedAnswerIsRefusedAsAxumRefusesIt", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const s = yield* start("Claude Code");
        const bad = yield* answerAs(s.cookies, s.request(), "maybe");
        expect(statusOf(bad)).toBe(422);
        expect(
          statusOf(
            yield* Effect.flatMap(Auth, (a) =>
              a.answer({ cookie: s.cookies }, params("decision=allow")),
            ),
          ),
        ).toBe(422);
        // The request still waits for its answer.
        expect(redirectOf(yield* answer(s, "allow")).location).toContain("code=");
      }),
    ),
  );
});
