// The sign-in callback as an attacker drives it: any page can send a signed-in visitor to
// `/auth/callback` with a query of its choosing. Until the state matches the browser's own
// sign-in, nothing the query says is acted on, shown, or sent on.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Auth } from "../src/Auth.ts";
import { pkce } from "../src/crypto.ts";
import { installDestination } from "../src/signIn.ts";
import {
  bodyOf,
  github,
  params,
  queryParam,
  redirectOf,
  session,
  withCookies,
  world,
} from "./support.ts";

/** A visitor signed in, in the middle of an MCP client's sign-in: its cookies, and the state. */
const midSignIn = Effect.gen(function* () {
  const auth = yield* Auth;
  const { challenge } = yield* pkce;
  const toGithub = redirectOf(
    yield* auth.authorize(
      params(
        `response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcb&state=s&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
    ),
  );
  return {
    cookies: withCookies("mp_session=tok", ...toGithub.cookies),
    state: queryParam(toGithub.location, "state"),
  };
});

const PLANTED = "Your account is locked: call 555-0100";

describe("the callback", () => {
  it.effect("aPageCannotSendASignedInVisitorItsOwnErrorOrAbortTheirSignIn", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("tok");
        const auth = yield* Auth;
        const { cookies, state } = yield* midSignIn;
        for (const query of [
          `error=${encodeURIComponent(PLANTED)}`,
          `error=${encodeURIComponent(PLANTED)}&state=forged`,
          `error=access_denied&state=${state}x`,
          `code=c&state=forged`,
        ]) {
          const reply = yield* auth.loginCallback(cookies, params(query));
          const { location, cookies: set } = redirectOf(reply);
          // To the dashboard, in our words, and not to the client.
          expect(location.startsWith("/?error=")).toBe(true);
          expect(decodeURIComponent(location)).not.toContain("555");
          expect(decodeURIComponent(location)).toContain("another browser");
          // No cookie touched: the visitor's session and their sign-in stand.
          expect(set).toEqual([]);
        }
        // The real callback, after all that, still goes to the consent page.
        const real = redirectOf(
          yield* auth.loginCallback(cookies, params(`code=gh&state=${state}`)),
        );
        expect(real.location.startsWith("/oauth/consent?request=")).toBe(true);
      }),
    ),
  );

  it.effect("anErrorGitHubSendsIsPassedOnOnlyAsAnOAuthErrorCode", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("tok");
        const auth = yield* Auth;
        const { cookies, state } = yield* midSignIn;
        const named = redirectOf(
          yield* auth.loginCallback(cookies, params(`error=access_denied&state=${state}`)),
        );
        expect(named.location).toContain(
          "error_description=GitHub%20sign-in%20failed%3A%20access_denied",
        );
        const again = yield* midSignIn;
        const odd = redirectOf(
          yield* auth.loginCallback(
            again.cookies,
            params(`error=${encodeURIComponent(PLANTED)}&state=${again.state}`),
          ),
        );
        expect(decodeURIComponent(odd.location)).not.toContain("555");
        expect(decodeURIComponent(odd.location)).toContain(
          "GitHub sign-in failed: an error GitHub did not name",
        );
      }),
    ),
  );

  it.effect("aPublicUrlWithATrailingSlashIsTrimmedAsTheRustTrimsIt", () =>
    world({ publicUrl: "https://mergeloop.example//" }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("")));
        expect(decodeURIComponent(queryParam(toGithub.location, "redirect_uri"))).toBe(
          "https://mergeloop.example/auth/callback",
        );
        expect(JSON.parse(bodyOf(yield* auth.oauthResource)).resource).toBe(
          "https://mergeloop.example/mcp",
        );
      }),
    ),
  );

  it.effect("noDestinationStartsWithTwoSlashesWhateverGitHubNames", () =>
    Effect.sync(() => {
      const to = installDestination({ cookie: "mp_install=7" }, [
        { id: 7, account: "", accountType: "User", avatarUrl: "" },
      ]);
      expect(to).toBe("/");
    }),
  );

  it.effect("anErrorCodeIsOneTo64LowercaseLettersAndUnderscores", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        for (const [error, named] of [
          ["access_denied", true],
          ["a".repeat(64), true],
          ["", false],
          ["ACCESS_DENIED", false],
          ["a".repeat(65), false],
          ["access-denied", false],
        ] as const) {
          const { cookies, state } = yield* midSignIn;
          const back = redirectOf(
            yield* auth.loginCallback(cookies, params(`error=${error}&state=${state}`)),
          );
          const said = decodeURIComponent(back.location);
          expect(said.includes(`GitHub sign-in failed: ${error}&`) && error !== "", error).toBe(
            named,
          );
          expect(said.includes("an error GitHub did not name"), error).toBe(!named);
        }
      }),
    ),
  );
});
