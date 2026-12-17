// The unit tests of `crates/web/src/auth.rs` and `oauth.rs`, by name in camelCase, and the pure
// helpers' own: cookies, tokens, names, redirects.
import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { isGitHubToken } from "../src/caller.ts";
import { validUserCode } from "../src/consent.ts";
import { MAX_STALE, RECHECK } from "../src/constants.ts";
import {
  base64url,
  constantTimeEqual,
  decodeBase64url,
  hash,
  pkce,
  pkceChallenge,
  randomToken,
  secretsEqual,
} from "../src/crypto.ts";
import { clearCookie, cookie, percentEncode, readCookie, sessionToken } from "../src/http.ts";
import {
  clientCookie,
  clientOfCookie,
  encodeClient,
  type McpClient,
  mcpRedirect,
} from "../src/mcpClient.ts";
import { nameOf, validChallenge, validName } from "../src/oauth.ts";
import { hosted, loopback, redirectAllowed } from "../src/redirects.ts";
import { recent, SEEN_CAP } from "../src/Seen.ts";
import { checkDue, stillValid } from "../src/sessions.ts";
import { installed } from "../src/setup.ts";
import { installDestination } from "../src/signIn.ts";
import { params, redirectOf } from "./support.ts";

describe("auth.rs", () => {
  it.effect("installReturnKeepsTheNewWorkspace", () =>
    Effect.gen(function* () {
      for (const [query, expected] of [
        ["installation_id=42&setup_action=install", "/auth/login?installation_id=42"],
        ["", "/auth/login"],
      ] as const) {
        const reply = yield* installed(params(query));
        expect(reply).toEqual({ _tag: "Redirect", location: expected, cookies: [] });
      }
      const bad = yield* Effect.flip(installed(params("installation_id=x")));
      expect(bad.status).toBe(400);
    }),
  );

  it.effect("installDestinationRequiresAccessToTheNewWorkspace", () =>
    Effect.sync(() => {
      const installations = [
        { id: 1, account: "old-org", accountType: "Organization", avatarUrl: "" },
        { id: 42, account: "new-org", accountType: "Organization", avatarUrl: "" },
      ];
      for (const [c, expected] of [
        // Its settings, unlike the Rust's `/repos`, which the dashboard only redirects there.
        ["mp_install=42", "/new-org/settings"],
        ["mp_install=+42", "/new-org/settings"],
        ["mp_install=999", "/"],
        ["mp_install=invalid", "/"],
        ["mp_install=", "/"],
        ["mp_session=token", "/"],
      ] as const) {
        expect(installDestination({ cookie: c }, installations)).toBe(expected);
      }
    }),
  );

  it.effect("theDestinationIsAlwaysAPathOfThisSite", () =>
    Effect.sync(() => {
      // An account GitHub names can never make the path leave the site.
      for (const account of ["/evil.example", "evil.example/x", "\\evil", "..", "a b"]) {
        const to = installDestination({ cookie: "mp_install=7" }, [
          { id: 7, account, accountType: "User", avatarUrl: "" },
        ]);
        expect(to.startsWith("/")).toBe(true);
        expect(to.startsWith("//")).toBe(false);
        expect(to.slice(1, -"/settings".length)).not.toMatch(/[/\\ ]/);
      }
    }),
  );

  it.effect("readsTheRightCookie", () =>
    Effect.sync(() => {
      const h = { cookie: "a=1; mp_session=tok; b=2" };
      expect(readCookie(h, "mp_session")).toEqual(Option.some("tok"));
      expect(readCookie(h, "mp_oauth")).toEqual(Option.none());
      // The first of a name counts; an empty one is none.
      expect(readCookie({ cookie: "x=; x=2" }, "x")).toEqual(Option.none());
      expect(readCookie({ cookie: "x=1; x=2" }, "x")).toEqual(Option.some("1"));
      expect(readCookie({ cookie: "xx=1" }, "x")).toEqual(Option.none());
      expect(readCookie({ cookie: "v=a=b" }, "v")).toEqual(Option.some("a=b"));
    }),
  );

  it.effect("trustsUncheckedInstallationsFor8Hours", () =>
    Effect.sync(() => {
      const session = (checkedAt: number, github = true) => ({
        kind: { _tag: "User" as const, login: "ada", avatarUrl: "", installations: [1] },
        expiresAt: Number.MAX_SAFE_INTEGER,
        checkedAt,
        github: github
          ? Option.some({ nonce: new Uint8Array(), ciphertext: new Uint8Array() })
          : Option.none(),
      });
      const now = 100_000_000;
      expect(checkDue(session(now - RECHECK + 1), now)).toBe(false);
      expect(checkDue(session(now - RECHECK), now)).toBe(true);
      // Without a token, or for setup, never.
      expect(checkDue(session(0, false), now)).toBe(false);
      expect(
        checkDue(
          { kind: { _tag: "Setup" }, expiresAt: 0, checkedAt: 0, github: Option.none() },
          now,
        ),
      ).toBe(false);
      expect(Option.isSome(stillValid(session(now - MAX_STALE + 1), now))).toBe(true);
      // Differs on purpose: the Rust errs (a 500); here the session does not count.
      expect(stillValid(session(now - MAX_STALE), now)).toEqual(Option.none());
    }),
  );

  it.effect("prefersTheBearerHeader", () =>
    Effect.sync(() => {
      const value = (h: { readonly [k: string]: string }) =>
        Option.map(sessionToken(h), Redacted.value);
      expect(value({ cookie: "mp_session=cookie" })).toEqual(Option.some("cookie"));
      expect(value({ cookie: "mp_session=cookie", authorization: "Bearer tok" })).toEqual(
        Option.some("tok"),
      );
      // An empty bearer, or another scheme, falls back to the cookie.
      expect(value({ cookie: "mp_session=cookie", authorization: "Bearer   " })).toEqual(
        Option.some("cookie"),
      );
      expect(value({ cookie: "mp_session=cookie", authorization: "Basic x" })).toEqual(
        Option.some("cookie"),
      );
      expect(value({ authorization: "bearer tok" })).toEqual(Option.none());
      // A session token never prints.
      expect(
        String(Option.getOrThrow(sessionToken({ authorization: "Bearer s3cret" }))),
      ).not.toContain("s3cret");
    }),
  );

  it.effect("encodesErrorsForTheQuery", () =>
    Effect.sync(() => {
      expect(percentEncode("a b/c")).toBe("a%20b%2Fc");
      expect(percentEncode("é~-_.")).toBe("%C3%A9~-_.");
    }),
  );
});

describe("cookies", () => {
  it.effect("aCookieHasTheRustsAttributesInItsOrder", () =>
    Effect.sync(() => {
      expect(cookie("mp_session", "t", 400 * 24 * 3600 * 1000, false)).toBe(
        "mp_session=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000",
      );
      expect(cookie("mp_oauth", "s.v", 600_000, true)).toBe(
        "mp_oauth=s.v; Path=/; HttpOnly; SameSite=Lax; Max-Age=600; Secure",
      );
      expect(clearCookie("mp_mcp", false)).toBe(
        "mp_mcp=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      );
    }),
  );
});

describe("crypto", () => {
  it.effect("tokensAreRandomBase64urlOfTheirBytes", () =>
    Effect.sync(() => {
      expect(randomToken(24)).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(randomToken(32)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(randomToken(16)).not.toBe(randomToken(16));
    }),
  );

  it.effect("pkceChallengeIs43Chars", () =>
    Effect.gen(function* () {
      const p = yield* pkce;
      expect(p.challenge.length).toBe(43);
      expect(p.verifier.length).toBe(43);
      // As node's own SHA-256 and base64url make it.
      expect(yield* pkceChallenge(p.verifier)).toBe(
        createHash("sha256").update(p.verifier).digest("base64url"),
      );
      expect(validChallenge(p.challenge)).toBe(true);
    }),
  );

  it.effect("aTokenIsKeptAsItsSha256InHex", () =>
    Effect.gen(function* () {
      expect(yield* hash("abc")).toBe(
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
    }),
  );

  it.effect("base64urlRoundTripsAndRefusesWhatTheRustRefuses", () =>
    Effect.sync(() => {
      for (const n of [0, 1, 2, 3, 4, 5, 31, 32]) {
        const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 0xff);
        expect(decodeBase64url(base64url(bytes))).toEqual(bytes);
      }
      expect(decodeBase64url("QQ==")).toBeUndefined();
      expect(decodeBase64url("QR")).toBeUndefined(); // stray bits
      expect(decodeBase64url("Q")).toBeUndefined();
      expect(decodeBase64url("Q+")).toBeUndefined();
      expect(decodeBase64url("QQ")).toEqual(Uint8Array.of(65));
    }),
  );

  it.effect("secretsAreComparedAsDigestsWhateverTheirLengths", () =>
    Effect.gen(function* () {
      expect(yield* secretsEqual("abc", "abc")).toBe(true);
      expect(yield* secretsEqual("abc", "abd")).toBe(false);
      expect(yield* secretsEqual("abc", "ab")).toBe(false);
      expect(yield* secretsEqual("", "")).toBe(true);
      expect(yield* secretsEqual("", "a")).toBe(false);
      expect(yield* secretsEqual("\u00e9", "e\u0301")).toBe(false);
    }),
  );

  it.effect("equalityLooksAtEveryByte", () =>
    Effect.sync(() => {
      expect(constantTimeEqual("abc", "abc")).toBe(true);
      expect(constantTimeEqual("abc", "abd")).toBe(false);
      expect(constantTimeEqual("abc", "ab")).toBe(false);
      expect(constantTimeEqual("ab", "abc")).toBe(false);
      expect(constantTimeEqual("", "")).toBe(true);
      expect(constantTimeEqual("", "a")).toBe(false);
      expect(constantTimeEqual("a\u0000", "a")).toBe(false);
    }),
  );

  it.effect("gitHubsTokenFormats", () =>
    Effect.sync(() => {
      for (const t of [
        "ghp_x",
        "gho_x",
        "ghu_x",
        "ghs_x",
        "github_pat_x",
        "a".repeat(40),
        "0123456789ABCDEFabcdef0123456789abcdef01",
      ]) {
        expect(isGitHubToken(t)).toBe(true);
      }
      for (const t of ["tok", "ghr_x", "a".repeat(39), "a".repeat(41), "g".repeat(40), "GHP_x"]) {
        expect(isGitHubToken(t)).toBe(false);
      }
    }),
  );
});

describe("oauth.rs", () => {
  it.effect("redirectsOnlyToThisMachine", () =>
    Effect.sync(() => {
      expect(loopback("http://127.0.0.1:33418/callback")).toBe(true);
      expect(loopback("http://localhost:6274/oauth/callback?x=1")).toBe(true);
      expect(loopback("http://[::1]:8080/cb")).toBe(true);
      expect(loopback("https://127.0.0.1/cb")).toBe(false);
      expect(loopback("http://127.0.0.1.evil.com/cb")).toBe(false);
      expect(loopback("http://localhost@evil.com/cb")).toBe(false);
      expect(loopback("https://claude.ai/api/mcp/auth_callback")).toBe(false);
      expect(loopback("/callback")).toBe(false);
      expect(loopback("http://127.0.0.1:9/cb#x")).toBe(false);
    }),
  );

  it.effect("redirectsToASiteOverHttps", () =>
    Effect.sync(() => {
      expect(hosted("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai");
      expect(hosted("https://API.Nebula.gg:443/mcp-servers/oauth/callback?x=1")).toBe(
        "api.nebula.gg",
      );
      expect(hosted("http://evil.example/cb")).toBeUndefined();
      expect(hosted("https://nebula.gg@evil.example/cb")).toBeUndefined();
      expect(hosted("https://evil.example/cb#x")).toBeUndefined();
      expect(hosted("/callback")).toBeUndefined();
      expect(hosted("javascript:alert(1)")).toBeUndefined();
      expect(redirectAllowed("http://127.0.0.1:9/cb")).toBe(true);
      expect(redirectAllowed("https://claude.ai/api/mcp/auth_callback")).toBe(true);
      expect(redirectAllowed("http://evil.example/cb")).toBe(false);
    }),
  );

  it.effect("aRedirectTwoParsersReadTwoWaysIsRefused", () =>
    Effect.sync(() => {
      // Differs on purpose: each of these the Rust's `http::Uri` reads one way, a browser another,
      // or it holds what RFC 3986 does not allow.
      for (const uri of [
        "https://%65vil.example/cb",
        "https://good.example\\@evil.example/cb",
        "https://good.example\\.evil.example/cb",
        "http://0x7f.0.0.1/cb",
        "http://127.1/cb",
        "https://good.example /cb",
        'https://good.example/"cb',
        "https://good.example:99999/cb",
        "https://:443/cb",
        "https:///evil.example",
        "https:/evil.example",
        "HTTPS//evil.example",
        "https://exаmple.com/cb",
        "http://LOCALHOST:9/cb",
        "http://[::1/cb",
      ]) {
        expect(redirectAllowed(uri), uri).toBe(false);
      }
      expect(hosted("HTTPS://Claude.AI/cb")).toBe("claude.ai");
      // User info hides where the code goes from whoever reads the URL: refused here as for a site.
      expect(loopback("http://u@localhost:9/cb")).toBe(false);
      expect(loopback("http://x@127.0.0.1/cb")).toBe(false);
    }),
  );

  it.effect("aClientsNameAndCodeMustBeShowable", () =>
    Effect.sync(() => {
      expect(validName("x".repeat(100))).toBe(true);
      expect(validName("x".repeat(101))).toBe(false);
      expect(validName("😀".repeat(100))).toBe(true);
      expect(validName("a\nb")).toBe(false);
      expect(validName("a\u0085b")).toBe(false);
      expect(validName("a b")).toBe(true);
      expect(nameOf(`id.${base64url(new TextEncoder().encode("Claude Code"))}`)).toEqual(
        Option.some("Claude Code"),
      );
      expect(nameOf("id")).toEqual(Option.none());
      expect(nameOf("id.!!")).toEqual(Option.none());
      expect(nameOf(`id.${base64url(Uint8Array.of(0xff))}`)).toEqual(Option.none());
      expect(nameOf(`id.${base64url(new TextEncoder().encode("a\u0007"))}`)).toEqual(Option.none());
      expect(validUserCode("WXYZ-2345")).toBe(true);
      expect(validUserCode("")).toBe(false);
      expect(validUserCode("x".repeat(17))).toBe(false);
      expect(validUserCode("x".repeat(16))).toBe(true);
      expect(validUserCode("<b>")).toBe(false);
      expect(validChallenge("a".repeat(42))).toBe(false);
      expect(validChallenge("a".repeat(44))).toBe(false);
      expect(validChallenge(`${"a".repeat(42)}=`)).toBe(false);
    }),
  );
});

describe("mcp client", () => {
  const client: McpClient = {
    redirectUri: "http://127.0.0.1:9/cb",
    state: Option.some("s t"),
    challenge: "c",
    name: Option.none(),
    userCode: Option.some("AB-12"),
  };

  it.effect("theClientIsKeptAsSerdeWritesIt", () =>
    Effect.sync(() => {
      expect(encodeClient(client)).toBe(
        '{"redirect_uri":"http://127.0.0.1:9/cb","state":"s t","challenge":"c","name":null,"user_code":"AB-12"}',
      );
      expect(clientOfCookie(clientCookie(client))).toEqual(Option.some(client));
    }),
  );

  it.effect("aCookieThatSendsTheCodeElsewhereIsNotFollowed", () =>
    Effect.sync(() => {
      const planted = (json: string) => base64url(new TextEncoder().encode(json));
      expect(
        clientOfCookie(
          planted('{"redirect_uri":"http://evil.example/cb","state":null,"challenge":"c"}'),
        ),
      ).toEqual(Option.none());
      // The Rust's older cookies, without `name` or `user_code`, still read.
      expect(
        Option.isSome(
          clientOfCookie(
            planted('{"redirect_uri":"http://127.0.0.1:9/cb","state":null,"challenge":"c"}'),
          ),
        ),
      ).toBe(true);
      expect(clientOfCookie("%%%")).toEqual(Option.none());
      expect(clientOfCookie(planted("not json"))).toEqual(Option.none());
    }),
  );

  it.effect("theAnswerGoesBackWithItsState", () =>
    Effect.sync(() => {
      expect(mcpRedirect(client, { code: "abc" })).toBe(
        "http://127.0.0.1:9/cb?code=abc&state=s%20t",
      );
      expect(
        mcpRedirect(
          { ...client, redirectUri: "http://127.0.0.1:9/cb?x=1", state: Option.none() },
          { error: "No." },
        ),
      ).toBe("http://127.0.0.1:9/cb?x=1&error=access_denied&error_description=No.");
    }),
  );
});

describe("seen", () => {
  it.effect("anEntryHoldsFiveMinutesFromItsStamp", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const r = recent<number>();
      yield* r.put("k", 1);
      yield* TestClock.setTime(1000 + 5 * 60_000 - 1);
      expect(yield* r.get("k")).toEqual(Option.some(1));
      expect(yield* r.get("other")).toEqual(Option.none());
      yield* TestClock.setTime(1000 + 5 * 60_000);
      expect(yield* r.get("k")).toEqual(Option.none());
      // A clock that went back before the stamp knows nothing young.
      yield* TestClock.setTime(999);
      expect(yield* r.get("k")).toEqual(Option.none());
    }),
  );
});

describe("seen at its cap", () => {
  it.effect("theCapEvictsTheOldestFirst", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const r = recent<number>();
      for (let i = 0; i <= SEEN_CAP; i++) yield* r.put(`k${i}`, i);
      expect(r.size()).toBe(SEEN_CAP);
      expect(yield* r.get("k0")).toEqual(Option.none());
      expect(yield* r.get("k1")).toEqual(Option.some(1));
      expect(yield* r.get(`k${SEEN_CAP}`)).toEqual(Option.some(SEEN_CAP));
    }),
  );

  it.effect("aRePutMovesAnEntryFromAnywhereToTheBack", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const r = recent<number>(4);
      for (const k of ["a", "b", "c", "d"]) yield* r.put(k, 0);
      // `c`, in the middle, put again: it goes to the back; at the cap, `a` then `b` go first.
      yield* TestClock.setTime(2000);
      yield* r.put("c", 1);
      expect(r.entries().map((e) => e.key)).toEqual(["a", "b", "d", "c"]);
      yield* r.put("e", 0);
      yield* r.put("f", 0);
      expect(r.entries().map((e) => e.key)).toEqual(["d", "c", "e", "f"]);
      expect(yield* r.get("c")).toEqual(Option.some(1));
    }),
  );

  it.effect("theExpiredGoFromTheFrontAsNewOnesComeIn", () =>
    Effect.gen(function* () {
      const r = recent<number>();
      yield* TestClock.setTime(0);
      yield* r.put("a", 1);
      yield* TestClock.setTime(1000);
      yield* r.put("b", 2);
      yield* TestClock.setTime(5 * 60_000 + 500);
      yield* r.put("c", 3);
      // `a` expired and went; `b` is live and stays, and stops the sweep.
      expect(r.entries().map((e) => e.key)).toEqual(["b", "c"]);
      expect(yield* r.get("b")).toEqual(Option.some(2));
    }),
  );

  it.effect("aClockThatWentBackStampsFromTheNewTime", () =>
    Effect.gen(function* () {
      const r = recent<number>();
      yield* TestClock.setTime(10_000);
      yield* r.put("a", 1);
      // The clock goes back: what was known is forgotten, and the next stamp is the clock's.
      yield* TestClock.setTime(4_000);
      yield* r.put("b", 2);
      expect(r.entries()).toEqual([{ key: "b", at: 4_000 }]);
    }),
  );
});

describe("redirect helpers", () => {
  it.effect("redirectOfReadsTheCookies", () =>
    Effect.sync(() => {
      expect(
        redirectOf({ _tag: "Redirect", location: "/", cookies: ["a=1; Path=/"] }).cookies,
      ).toEqual(["a=1"]);
    }),
  );
});
