// Every way out of a callback whose state was verified consumes that flow: its cookies cleared,
// its session ended, in one place. Before the state is verified, nothing is touched: the query
// may be anyone's. An App GitHub created that we did not store is named, by slug and URL, in the
// reply and the log; a failure to tidy up after success is logged and is not turned into an
// error.
import { describe, expect, it } from "@effect/vitest";
import { StoreError } from "@mergeloop/store/errors";
import { GITHUB_APP, Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Auth } from "../src/Auth.ts";
import { pkce } from "../src/crypto.ts";
import {
  app,
  appJson,
  type Call,
  params,
  queryParam,
  redirectOf,
  type Scripted,
  setupSession,
  github as signInGitHub,
  stored,
  withCookies,
  world,
} from "./support.ts";

const TOKEN = "st_9fK2mQ7xR4vL8pW1zN6cJ3hT5yB0dG7a";
const SETUP_FLOW = ["mp_manifest=", "mp_session="];
const SIGN_IN_FLOW = ["mp_oauth=", "mp_install=", "mp_mcp="];

const conversion = (slug: string) =>
  JSON.stringify({
    id: 9,
    slug,
    client_id: "Iv1",
    client_secret: "cs",
    webhook_secret: null,
    pem: "p",
    owner: { login: "acme" },
    html_url: `https://github.com/apps/${slug}`,
  });

/** GitHub converts code `c` into App `mergeloop-made`, and fails every other. */
const manifestGitHub = (call: Call): Scripted =>
  call.path === "/app-manifests/c/conversions"
    ? [201, "", conversion("mergeloop-made")]
    : [422, "", "{}"];

/** A verified setup callback: the setup session, its manifest cookie, and the matching state. */
const setupCallback = (code = "c") =>
  Effect.gen(function* () {
    yield* setupSession("setup");
    const auth = yield* Auth;
    return yield* auth.manifestCallback(
      withCookies("mp_session=setup", "mp_manifest=state0"),
      params(`code=${code}&state=state0`),
    );
  });

const setupEnded = Effect.map(stored("setup"), Option.isNone);

describe("the setup callback's exits", () => {
  it.effect("aConversionGitHubRefusesConsumesTheFlow", () =>
    world({ hostedApp: false, setupToken: TOKEN, github: manifestGitHub }).run(
      Effect.gen(function* () {
        const { location, cookies } = redirectOf(yield* setupCallback("other"));
        expect(location.startsWith("/?error=")).toBe(true);
        expect(cookies).toEqual(SETUP_FLOW);
        expect(yield* setupEnded).toBe(true);
      }),
    ),
  );

  it.effect("theAppAlreadyThereConsumesTheFlow", () =>
    world({ hostedApp: false, setupToken: TOKEN, github: manifestGitHub }).run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(Scope.instance, GITHUB_APP, appJson(app));
        const { location, cookies } = redirectOf(yield* setupCallback());
        expect(decodeURIComponent(location)).toContain("already exists");
        expect(cookies).toEqual(SETUP_FLOW);
        expect(yield* setupEnded).toBe(true);
      }),
    ),
  );

  it.effect("theLoserOfTheRaceConsumesTheFlowAndIsToldItsAppIsUnused", () => {
    let blind = true;
    return world({
      hostedApp: false,
      setupToken: TOKEN,
      github: manifestGitHub,
      vault: (v) => ({
        ...v,
        get: (scope, name) =>
          blind && name === GITHUB_APP ? Effect.succeed(Option.none()) : v.get(scope, name),
      }),
    }).run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        // Another callback stored its App after this one looked.
        yield* vault.set(Scope.instance, GITHUB_APP, appJson(app));
        const { location, cookies } = redirectOf(yield* setupCallback());
        const said = decodeURIComponent(location);
        expect(said).toContain("mergeloop-made");
        expect(said).toContain("unused");
        expect(cookies).toEqual(SETUP_FLOW);
        expect(yield* setupEnded).toBe(true);
        blind = false;
      }),
    );
  });

  it.effect("anAppGitHubMadeThatCouldNotBeStoredIsNamedInTheReplyAndTheLog", () => {
    const w = world({
      hostedApp: false,
      setupToken: TOKEN,
      github: manifestGitHub,
      vault: (v) => ({
        ...v,
        setIfAbsent: () => Effect.fail(new SecretRowsError({ message: "D1 is down" })),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        const { location, cookies } = redirectOf(yield* setupCallback());
        const said = decodeURIComponent(location);
        expect(said).toContain("mergeloop-made");
        expect(said).toContain("https://github.com/apps/mergeloop-made");
        expect(cookies).toEqual(SETUP_FLOW);
        expect(
          w.logs.some(
            (l) =>
              l.includes("mergeloop-made") && l.includes("https://github.com/apps/mergeloop-made"),
          ),
        ).toBe(true);
      }),
    );
  });

  it.effect("aSetupSessionThatCannotBeEndedAfterSuccessIsLoggedNotAnError", () => {
    const w = world({
      hostedApp: false,
      setupToken: TOKEN,
      github: manifestGitHub,
      sessions: (s) => ({
        ...s,
        delete: () => Effect.fail(new StoreError({ message: "D1 is down" })),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        const { location, cookies } = redirectOf(yield* setupCallback());
        expect(location).toBe("https://github.com/apps/mergeloop-made/installations/new");
        expect(cookies).toEqual(SETUP_FLOW);
        expect(w.logs.some((l) => l.includes("level=ERROR") && l.includes("setup session"))).toBe(
          true,
        );
      }),
    );
  });

  it.effect("anUnverifiedCallbackTouchesNothing", () =>
    world({ hostedApp: false, setupToken: TOKEN, github: manifestGitHub }).run(
      Effect.gen(function* () {
        yield* setupSession("setup");
        const auth = yield* Auth;
        for (const [cookie, query] of [
          ["mp_session=setup; mp_manifest=state0", "code=c&state=other"],
          ["mp_session=setup; mp_manifest=state0", "code=c&state="],
          ["mp_session=setup", "code=c&state=state0"],
        ] as const) {
          const { cookies } = redirectOf(yield* auth.manifestCallback({ cookie }, params(query)));
          expect(cookies).toEqual([]);
        }
        expect(yield* setupEnded).toBe(false);
      }),
    ),
  );
});

describe("the sign-in callback's exits", () => {
  it.effect("aDashboardSignInThatFailsConsumesItsCookies", () =>
    world({
      github: (call) =>
        call.path === "/login/oauth/access_token" ? [500, "", "{}"] : signInGitHub(call),
    }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        for (const make of [
          (state: string) => `error=access_denied&state=${state}`,
          (state: string) => `code=c&state=${state}`,
        ]) {
          const toGithub = redirectOf(yield* auth.login(params("installation_id=1")));
          const state = queryParam(toGithub.location, "state");
          const back = redirectOf(
            yield* auth.loginCallback(withCookies(...toGithub.cookies), params(make(state))),
          );
          expect(back.location.startsWith("/?error=")).toBe(true);
          expect(back.cookies).toEqual(SIGN_IN_FLOW);
        }
      }),
    ),
  );

  it.effect("anEmptyStateNeverMatches", () =>
    world({ github: signInGitHub }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const back = redirectOf(
          yield* auth.loginCallback(withCookies("mp_oauth=.verifier"), params("code=c&state=")),
        );
        expect(decodeURIComponent(back.location)).toContain("another browser");
        expect(back.cookies).toEqual([]);
      }),
    ),
  );

  it.effect("anMcpSignInThatFailsAfterItsSessionWasMadeEndsTheSession", () => {
    const w = world({
      github: signInGitHub,
      sessions: (s) => ({
        ...s,
        createConsent: () => Effect.fail(new StoreError({ message: "D1 is down" })),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const p = yield* pkce;
        const toGithub = redirectOf(
          yield* auth.authorize(
            params(
              `response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcb&state=s&code_challenge=${p.challenge}&code_challenge_method=S256`,
            ),
          ),
        );
        const back = redirectOf(
          yield* auth.loginCallback(
            withCookies(...toGithub.cookies),
            params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
          ),
        );
        expect(back.location.startsWith("http://127.0.0.1:9/cb?error=access_denied")).toBe(true);
        expect(back.cookies).toEqual(SIGN_IN_FLOW);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM sessions`;
        expect(row?.n).toBe(0);
      }),
    );
  });
});
