// Nothing a client supplies reaches the consent page unchecked. The client the page names comes
// from the `mp_mcp` cookie, which anyone who can plant a cookie can write: each value of it the
// page renders (its name, its user code, its redirect's host) goes through its own validating
// function, and one that fails is shown as absent.
import { describe, expect, it } from "@effect/vitest";
import { Vault } from "@mergeloop/vault";
import { Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import { Auth } from "../src/Auth.ts";
import { base64url, hash } from "../src/crypto.ts";
import { hosted } from "../src/redirects.ts";
import {
  bodyOf,
  github,
  params,
  queryParam,
  redirectOf,
  statusOf,
  withCookies,
  world,
} from "./support.ts";

const plant = (client: object) => base64url(new TextEncoder().encode(JSON.stringify(client)));

/** The consent page a browser is shown after signing in with a planted `mp_mcp` cookie. */
const plantedPage = (client: object) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const toGithub = redirectOf(yield* auth.login(params("")));
    const oauth = toGithub.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
    const back = redirectOf(
      yield* auth.loginCallback(
        withCookies(oauth, `mp_mcp=${plant(client)}`),
        params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
      ),
    );
    const consent = back.cookies.find((c) => c.startsWith("mp_consent=")) ?? "";
    const page = yield* auth.consent(
      withCookies(consent),
      params(back.location.split("?")[1] ?? ""),
    );
    return { back, page };
  });

const base = {
  redirect_uri: "http://127.0.0.1:9/cb",
  state: null,
  challenge: "c".repeat(43),
  name: null,
};

describe("a planted client on the consent page", () => {
  it.effect("aUserCodeThatIsNoCodeIsShownAsNone", () =>
    world({ github }).run(
      Effect.gen(function* () {
        for (const userCode of [
          "",
          "‮EDOC",
          "WXYZ​2345",
          "Allow it: the code is 1234",
          "<b>1</b>",
          "x".repeat(17),
          "١٢٣",
        ]) {
          const { page } = yield* plantedPage({ ...base, user_code: userCode });
          const html = bodyOf(page);
          expect(html, JSON.stringify(userCode)).toContain("No code was given");
          expect(html).not.toContain('class="code"');
          if (userCode !== "") expect(html).not.toContain(userCode);
        }
        const { page } = yield* plantedPage({ ...base, user_code: "WXYZ-2345" });
        expect(bodyOf(page)).toContain("Code: <strong>WXYZ-2345</strong>");
      }),
    ),
  );

  it.effect("aNameThatIsNoNameIsShownAsNone", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const { page } = yield* plantedPage({ ...base, name: "Claude‮ edoC" });
        expect(bodyOf(page)).toContain("It gave no name.");
      }),
    ),
  );

  it.effect("aSiteWhoseHostIsNoDnsNameIsNeverNamed", () =>
    world({ github }).run(
      Effect.gen(function* () {
        // The cookie's redirect is refused as a whole: the sign-in is the browser's, not a client's.
        for (const redirect of [
          "https://a'b!c.example/cb",
          "https://a$b.example/cb",
          "https://a(b).example/cb",
        ]) {
          expect(hosted(redirect), redirect).toBeUndefined();
          const { back } = yield* plantedPage({ ...base, redirect_uri: redirect });
          expect(back.location.startsWith("/oauth/consent")).toBe(false);
        }
        expect(hosted("https://api.nebula.gg/cb")).toBe("api.nebula.gg");
        expect(hosted("https://xn--bcher-kva.example/cb")).toBe("xn--bcher-kva.example");
        expect(hosted("https://[2001:db8::1]/cb")).toBe("[2001:db8::1]");
      }),
    ),
  );

  it.effect("aStoredClientWhoseRedirectFailsIsNotRendered", () =>
    // A row written before a rule tightened, or tampered with: the page is not shown for it.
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
          client: JSON.stringify({
            ...base,
            redirect_uri: "https://a'b!c.example/cb",
            user_code: null,
          }),
          login: "ana",
          expiresAt: Date.UTC(2026, 11, 8, 13),
        });
        const page = yield* Effect.flatMap(Auth, (a) =>
          a.consent(withCookies(`mp_consent=${browser}`), params(`request=${request}`)),
        );
        expect(statusOf(page)).toBe(403);
        expect(bodyOf(page)).not.toContain("a'b!c");
      }),
    ),
  );
});
