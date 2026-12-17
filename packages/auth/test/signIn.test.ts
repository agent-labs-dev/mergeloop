// The sign-in and setup tests of `crates/web/src/lib.rs`, by name in camelCase, and the checks of
// state, PKCE, one-time codes and the setup token the port adds.
import { describe, expect, it } from "@effect/vitest";
import { User } from "@mergeloop/github";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import { Sessions, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { LOGIN_CODE } from "../src/constants.ts";
import { hash, pkce } from "../src/crypto.ts";
import { Seen } from "../src/Seen.ts";
import {
  app,
  appJson,
  bearer,
  bodyOf,
  type Call,
  github,
  params,
  queryParam,
  redirectOf,
  type Scripted,
  session,
  setupSession,
  statusOf,
  stored,
  T0,
  withCookies,
  world,
} from "./support.ts";

/** A setup token as a deploy makes one: 32 random bytes, base64. */
const SETUP = "q8Zf3LkP0vYt7RmW2nXc5HbJ9sDa4GeU1oIrQyTlNwM=";

/** Another isolate on the same stores: as after a restart. Nothing in memory carries over. */
const restarted = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.provide(self, Auth.layer.pipe(Layer.provide(Seen.layerMemory)));

const json = (reply: Parameters<typeof bodyOf>[0]) => JSON.parse(bodyOf(reply));

describe("lib.rs sign-in", () => {
  it.effect("installContextSurvivesSignInButNotANewLogin", () =>
    world().run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        for (const [query, expected] of [
          ["installation_id=42", "mp_install=42"],
          ["", "mp_install="],
        ] as const) {
          const { location, cookies } = redirectOf(yield* auth.login(params(query)));
          expect(location.startsWith("https://github.com/login/oauth/authorize?")).toBe(true);
          expect(cookies).toContain(expected);
        }
      }),
    ),
  );

  it.effect("aSignInSurvivesARestart", () =>
    world().run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("")));
        const state = queryParam(toGithub.location, "state");
        const oauth = toGithub.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
        const callback = (cookie?: string) =>
          restarted(
            Effect.flatMap(Auth, (a) =>
              a.loginCallback(
                cookie === undefined ? {} : { cookie },
                params(`code=c&state=${state}`),
              ),
            ),
          );
        // Past the check of the state, up to GitHub's exchange of the code, which fails here.
        const back = redirectOf(yield* callback(oauth)).location;
        expect(back.startsWith("/?error=")).toBe(true);
        expect(back).not.toContain("expired");
        expect(back).not.toContain("another");
        // Without the browser's cookie, refused.
        expect(redirectOf(yield* callback()).location).toContain("another%20browser");
      }),
    ),
  );

  it.effect("aBrowserSignInSetsTheSessionAndOpensTheNewWorkspace", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("installation_id=1")));
        const back = yield* auth.loginCallback(
          withCookies(...toGithub.cookies),
          params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
        );
        expect(back._tag).toBe("Redirect");
        if (back._tag !== "Redirect") return;
        // The new workspace's settings, where the Rust's `/o/repos` only redirected.
        expect(back.location).toBe("/o/settings");
        const [sessionCookie, clearOauth, clearInstall] = back.cookies;
        expect(sessionCookie).toMatch(
          /^mp_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=34560000$/,
        );
        expect(clearOauth).toBe("mp_oauth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
        expect(clearInstall).toBe("mp_install=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
        // The verifier GitHub got is the one the browser's cookie held.
        const verifier = (toGithub.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "").split(
          ".",
        )[1];
        const exchange = w.calls.find((c) => c.path === "/login/oauth/access_token");
        expect(new URLSearchParams(exchange?.body).get("code_verifier")).toBe(verifier);
        expect(new URLSearchParams(exchange?.body).get("redirect_uri")).toBe(
          "http://localhost:8080/auth/callback",
        );
        // The session is ana's, for 30 days, with her installations.
        const token = (sessionCookie ?? "").split(";")[0]?.slice("mp_session=".length) ?? "";
        const view = json(yield* auth.session(withCookies(`mp_session=${token}`)));
        expect(view.user).toEqual({ login: "ana", avatar_url: "" });
        expect(view.workspaces).toEqual([
          { installation_id: 1, account: "o", account_type: "Organization", avatar_url: "" },
        ]);
        const s = yield* stored(token);
        expect(Option.map(s, (x) => x.expiresAt)).toEqual(Option.some(T0 + 30 * 24 * 3600 * 1000));
      }),
    );
  });

  it.effect("theStateAndTheVerifierAreTheBrowsers", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("")));
        const state = queryParam(toGithub.location, "state");
        const oauth = toGithub.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
        const error = (cookie: string, query: string) =>
          Effect.map(auth.loginCallback({ cookie }, params(query)), (r) => redirectOf(r));
        for (const [cookie, query, says] of [
          // Another sign-in's state.
          [oauth, "code=gh&state=other", "another%20browser"],
          // A cookie without its verifier.
          [`mp_oauth=${state}`, `code=gh&state=${state}`, "expired"],
          // The state alone, no code.
          [oauth, `state=${state}`, "GitHub%20sign-in%20failed"],
          // GitHub said no.
          [
            oauth,
            `error=access_denied&state=${state}`,
            "GitHub%20sign-in%20failed%3A%20access_denied",
          ],
        ] as const) {
          const back = yield* error(cookie, query);
          expect(back.location.startsWith("/?error=")).toBe(true);
          expect(back.location).toContain(says);
          // A failed sign-in sets no session.
          expect(back.cookies.some((c) => c.startsWith("mp_session="))).toBe(false);
        }
        // The same query twice is no query to read.
        const twice = yield* auth.loginCallback(
          { cookie: oauth },
          params(`code=a&code=b&state=${state}`),
        );
        expect(statusOf(twice)).toBe(400);
      }),
    ),
  );

  it.effect("signingOutEndsTheSession", () =>
    world().run(
      Effect.gen(function* () {
        yield* session("tok");
        const auth = yield* Auth;
        const out = yield* auth.logout(withCookies("mp_session=tok"));
        expect(out).toEqual({
          _tag: "NoContent",
          cookies: ["mp_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"],
        });
        expect(yield* stored("tok")).toEqual(Option.none());
      }),
    ),
  );

  it.effect("cookiesAreSecureOnHttps", () =>
    world({ publicUrl: "https://mergeloop.ai" }).run(
      Effect.gen(function* () {
        const { cookies } = yield* Effect.flatMap(Auth, (a) => a.login(params(""))).pipe(
          Effect.map((r) => (r._tag === "Redirect" ? r : { cookies: [] })),
        );
        expect(cookies.length).toBe(3);
        for (const c of cookies) expect(c.endsWith("; Secure")).toBe(true);
      }),
    ),
  );

  it.effect("withoutTheAppTheSignInGoesHome", () =>
    world({ hostedApp: false }).run(
      Effect.gen(function* () {
        expect(yield* Effect.flatMap(Auth, (a) => a.login(params("")))).toEqual({
          _tag: "Redirect",
          location: "/",
          cookies: [],
        });
      }),
    ),
  );
});

describe("lib.rs mcp", () => {
  it.effect("anMcpClientFindsHowToSignIn", () =>
    world().run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        expect(bodyOf(yield* auth.oauthResource)).toBe(
          '{"authorization_servers":["http://localhost:8080"],"bearer_methods_supported":["header"],"resource":"http://localhost:8080/mcp"}',
        );
        expect(bodyOf(yield* auth.oauthServer)).toBe(
          '{"authorization_endpoint":"http://localhost:8080/oauth/authorize","code_challenge_methods_supported":["S256"],"grant_types_supported":["authorization_code"],"issuer":"http://localhost:8080","registration_endpoint":"http://localhost:8080/oauth/register","response_types_supported":["code"],"token_endpoint":"http://localhost:8080/oauth/token","token_endpoint_auth_methods_supported":["none"]}',
        );
        const register = (uris: ReadonlyArray<string>) =>
          auth.register({ client_name: "Claude Code", redirect_uris: uris });
        const ok = yield* register(["http://localhost:9999/callback"]);
        expect(statusOf(ok)).toBe(201);
        const body = bodyOf(ok);
        expect(body).toMatch(
          /^\{"client_id":"[A-Za-z0-9_-]{22}\.Q2xhdWRlIENvZGU","client_name":"Claude Code","grant_types":\["authorization_code"\],"redirect_uris":\["http:\/\/localhost:9999\/callback"\],"response_types":\["code"\],"token_endpoint_auth_method":"none"\}$/,
        );
        // A site, over https: the consent page names it before any code goes there.
        expect(
          statusOf(yield* register(["https://api.nebula.gg/mcp-servers/oauth/callback"])),
        ).toBe(201);
        // Plain http off this machine, where anyone on the way could read the code.
        const evil = yield* register(["http://evil.example/callback"]);
        expect(statusOf(evil)).toBe(400);
        expect(json(evil).error).toBe("invalid_redirect_uri");
        // One bad among good, or none at all.
        expect(statusOf(yield* register(["http://localhost:9/cb", "http://evil.example/cb"]))).toBe(
          400,
        );
        expect(statusOf(yield* register([]))).toBe(400);
        const unnamed = json(yield* auth.register({ redirect_uris: ["http://localhost:9/cb"] }));
        expect(unnamed.client_name).toBeNull();
        expect(unnamed.client_id).toMatch(/^[A-Za-z0-9_-]{22}$/);
        const long = yield* auth.register({
          client_name: "x".repeat(101),
          redirect_uris: ["http://localhost:9/cb"],
        });
        expect(json(long).error).toBe("invalid_client_metadata");
        expect(statusOf(yield* auth.register({ redirect_uris: null }))).toBe(422);
      }),
    ),
  );

  it.effect("anMcpSignInReturnsToTheClient", () =>
    world().run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const { challenge } = yield* pkce;
        const redirectUri = "http%3A%2F%2F127.0.0.1%3A9999%2Fcallback";
        const toGithub = redirectOf(
          yield* auth.authorize(
            params(
              `response_type=code&client_id=c&redirect_uri=${redirectUri}&state=s%20t&code_challenge=${challenge}&code_challenge_method=S256`,
            ),
          ),
        );
        expect(toGithub.location.startsWith("https://github.com/")).toBe(true);
        expect(toGithub.cookies.some((c) => c.startsWith("mp_mcp=") && c.length > 7)).toBe(true);

        // Up to GitHub's exchange of the code, which fails here: the error goes to the client.
        const back = redirectOf(
          yield* auth.loginCallback(
            withCookies(...toGithub.cookies),
            params(`code=c&state=${queryParam(toGithub.location, "state")}`),
          ),
        );
        expect(
          back.location.startsWith(
            "http://127.0.0.1:9999/callback?error=access_denied&error_description=",
          ),
        ).toBe(true);
        expect(back.location.endsWith("&state=s%20t")).toBe(true);
        expect(back.cookies).toContain("mp_mcp=");

        // A cookie planted to send the code over plain http is not followed.
        const planted = Buffer.from(
          JSON.stringify({ redirect_uri: "http://evil.example/cb", state: null, challenge }),
        ).toString("base64url");
        const again = redirectOf(
          yield* auth.authorize(
            params(
              `response_type=code&client_id=c&redirect_uri=${redirectUri}&code_challenge=${challenge}&code_challenge_method=S256`,
            ),
          ),
        );
        const oauth = again.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
        const followed = redirectOf(
          yield* auth.loginCallback(
            withCookies(oauth, `mp_mcp=${planted}`),
            params(`code=c&state=${queryParam(again.location, "state")}`),
          ),
        );
        expect(followed.location.startsWith("/?error=")).toBe(true);

        // Without PKCE, back to the client before GitHub.
        const noPkce = redirectOf(
          yield* auth.authorize(
            params(`response_type=code&client_id=c&redirect_uri=${redirectUri}&state=x`),
          ),
        );
        expect(
          noPkce.location.startsWith("http://127.0.0.1:9999/callback?error=invalid_request"),
        ).toBe(true);
        expect(noPkce.location.endsWith("&state=x")).toBe(true);
        // Without a loopback or https redirect, nowhere.
        const nowhere = yield* auth.authorize(
          params(
            `response_type=code&client_id=c&redirect_uri=http%3A%2F%2Fevil.example%2Fcb&code_challenge=${challenge}&code_challenge_method=S256`,
          ),
        );
        expect(statusOf(nowhere)).toBe(400);
        expect(nowhere._tag).toBe("Text");
      }),
    ),
  );

  it.effect("anAuthorizeRequestIsCheckedPartByPart", () =>
    world().run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const { challenge } = yield* pkce;
        const r = "http%3A%2F%2F127.0.0.1%3A9%2Fcb";
        const ok = `response_type=code&redirect_uri=${r}&code_challenge=${challenge}&code_challenge_method=S256`;
        const toClient = (q: string) =>
          Effect.map(auth.authorize(params(q)), (x) => redirectOf(x).location);
        expect((yield* toClient(ok)).startsWith("https://github.com/")).toBe(true);
        for (const bad of [
          ok.replace("response_type=code", "response_type=token"),
          ok.replace("code_challenge_method=S256", "code_challenge_method=plain"),
          ok.replace(challenge, challenge.slice(1)),
          `${ok}&user_code=`,
          `${ok}&user_code=a%20b`,
        ]) {
          expect(
            (yield* toClient(bad)).startsWith("http://127.0.0.1:9/cb?error=invalid_request"),
          ).toBe(true);
        }
        // A redirect named twice is no redirect to trust.
        const twice = yield* auth.authorize(
          params(`${ok}&redirect_uri=http%3A%2F%2Fevil.example%2F`),
        );
        expect(statusOf(twice)).toBe(400);
        expect(twice._tag).not.toBe("Redirect");
      }),
    ),
  );

  it.effect("anMcpClientTradesItsCodeForASession", () =>
    world().run(
      Effect.gen(function* () {
        yield* session("tok");
        const vault = yield* Vault;
        const sessions = yield* Sessions;
        const p = yield* pkce;
        const code = (c: string, challenge = p.challenge, expiresAt = T0 + 60_000) =>
          Effect.gen(function* () {
            const h = yield* hash(c);
            yield* sessions.createLoginCode(h, {
              tokenHash: yield* hash("tok"),
              challenge,
              token: yield* vault.seal(`login-code/${h}`, "tok"),
              expiresAt,
            });
          });
        yield* code("c");
        const auth = yield* Auth;
        const trade = (form: string) => auth.token(params(form));
        const form = `grant_type=authorization_code&code=c&code_verifier=${p.verifier}&client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcallback`;
        const ok = yield* trade(form);
        expect(ok).toEqual({
          _tag: "Json",
          status: 200,
          body: '{"access_token":"tok","token_type":"Bearer"}',
          cookies: [],
          headers: { "cache-control": "no-store" },
        });
        // Once only.
        expect(json(yield* trade(form)).error).toBe("invalid_grant");
        expect(json(yield* trade("grant_type=refresh_token&refresh_token=r")).error).toBe(
          "unsupported_grant_type",
        );
        expect(json(yield* trade("grant_type=authorization_code&code=c")).error).toBe(
          "invalid_request",
        );
        expect(statusOf(yield* trade("code=c"))).toBe(422);

        // Without the verifier, the code fails, and the session it carried goes with it.
        yield* code("d");
        const other = yield* pkce;
        expect(
          json(yield* trade(`grant_type=authorization_code&code=d&code_verifier=${other.verifier}`))
            .error,
        ).toBe("invalid_grant");
        expect(yield* stored("tok")).toEqual(Option.none());
      }),
    ),
  );

  it.effect("aCodeExpiresWithItsSessionAndAnotherClientsVerifierNeverWorks", () =>
    world().run(
      Effect.gen(function* () {
        yield* session("tok");
        const vault = yield* Vault;
        const sessions = yield* Sessions;
        const p = yield* pkce;
        const h = yield* hash("late");
        yield* sessions.createLoginCode(h, {
          tokenHash: yield* hash("tok"),
          challenge: p.challenge,
          token: yield* vault.seal(`login-code/${h}`, "tok"),
          expiresAt: T0 + LOGIN_CODE,
        });
        yield* TestClock.adjust(LOGIN_CODE);
        const auth = yield* Auth;
        const late = yield* auth.token(
          params(`grant_type=authorization_code&code=late&code_verifier=${p.verifier}`),
        );
        expect(json(late).error).toBe("invalid_grant");
        // A code taken late takes its session with it.
        expect(yield* stored("tok", T0)).toEqual(Option.none());
      }),
    ),
  );
});

describe("lib.rs setup", () => {
  const manifest = (organization: boolean) => ({ owner: "acme", organization });

  it.effect("creatingTheAppSurvivesARestart", () =>
    world({ hostedApp: false, github: () => [422, "", "{}"] }).run(
      Effect.gen(function* () {
        yield* setupSession("setup");
        const auth = yield* Auth;
        const res = yield* auth.startManifest(withCookies("mp_session=setup"), manifest(true));
        expect(statusOf(res)).toBe(200);
        if (res._tag !== "Json") return;
        const set = res.cookies
          .map((c) => c.split(";")[0] ?? "")
          .find((c) => c.startsWith("mp_manifest="));
        const state = set?.slice("mp_manifest=".length) ?? "";
        expect(JSON.parse(res.body).action).toBe(
          `https://github.com/organizations/acme/settings/apps/new?state=${state}`,
        );
        expect(JSON.parse(res.body).manifest).toBe(
          User.sortedJson(User.manifest("http://localhost:8080", "acme")),
        );

        const callback = (cookie?: string, state_ = state) =>
          restarted(
            Effect.flatMap(Auth, (a) =>
              a.manifestCallback(
                cookie === undefined ? {} : { cookie },
                params(`code=c&state=${state_}`),
              ),
            ),
          ).pipe(Effect.map((r) => redirectOf(r).location));
        // Past the checks, up to GitHub's conversion of the code, which fails here.
        const both = yield* callback(`mp_session=setup; ${set}`);
        expect(both.startsWith("/?error=")).toBe(true);
        expect(both).not.toContain("expired");
        expect(both).not.toContain("setup%20token");
        // That verified callback consumed its flow, the setup session too: unlocked again here.
        yield* setupSession("setup");
        expect(yield* callback("mp_session=setup")).toContain("expired");
        // Anyone can set the cookie to match the state: without the setup session, refused.
        expect(yield* callback("mp_manifest=x", "x")).toContain("setup%20token");
      }),
    ),
  );

  it.effect("theCreatedAppIsStoredAndSetupEnds", () =>
    world({
      hostedApp: false,
      setupToken: SETUP,
      github: (call: Call): Scripted =>
        call.path === "/app-manifests/c/conversions"
          ? [
              201,
              "",
              JSON.stringify({
                id: 9,
                slug: "mergeloop-acme",
                client_id: "Iv1",
                client_secret: "cs",
                webhook_secret: null,
                pem: "p",
                owner: { login: "acme" },
                html_url: "https://github.com/apps/mergeloop-acme",
              }),
            ]
          : [404, "", "{}"],
    }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        // The view says setup is needed, and locked.
        const before = json(yield* auth.session({}));
        expect(before).toEqual({
          status: "needs_setup",
          setup_unlocked: false,
          user: null,
          app: null,
          workspaces: [],
          analytics: null,
          pricing: null,
        });
        const unlocked = yield* auth.unlock({ token: `  ${SETUP}\n` });
        expect(unlocked._tag).toBe("NoContent");
        const cookie = unlocked._tag === "NoContent" ? (unlocked.cookies[0] ?? "") : "";
        expect(cookie).toMatch(
          /^mp_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=3600$/,
        );
        const setup = cookie.split(";")[0] ?? "";
        expect(json(yield* auth.session(withCookies(setup))).setup_unlocked).toBe(true);
        const started = yield* auth.startManifest(withCookies(setup), manifest(false));
        const state =
          started._tag === "Json"
            ? (started.cookies[0]?.split(";")[0]?.slice("mp_manifest=".length) ?? "")
            : "";
        const done = redirectOf(
          yield* auth.manifestCallback(
            withCookies(setup, `mp_manifest=${state}`),
            params(`code=c&state=${state}`),
          ),
        );
        expect(done.location).toBe("https://github.com/apps/mergeloop-acme/installations/new");
        // The setup session ends with setup.
        expect(done.cookies).toEqual(["mp_manifest=", "mp_session="]);
        const vault = yield* Vault;
        const kept = yield* vault.get(Scope.instance, GITHUB_APP);
        expect(Option.map(kept, (r) => Redacted.value(r.value))).toEqual(
          Option.some(
            '{"id":9,"slug":"mergeloop-acme","client_id":"Iv1","client_secret":"cs","webhook_secret":null,"pem":"p","owner":"acme","html_url":"https://github.com/apps/mergeloop-acme"}',
          ),
        );
        // Setup is done: the token unlocks nothing now, and the view no longer offers setup.
        const again = yield* auth.unlock({ token: SETUP });
        expect(again).toMatchObject({ status: 409, body: "Setup is done. Sign in with GitHub." });
        const after = json(yield* auth.session(withCookies(setup)));
        expect(after.status).toBe("signed_out");
        expect(after.setup_unlocked).toBe(false);
        expect(after.app).toEqual({
          slug: "mergeloop-acme",
          html_url: "https://github.com/apps/mergeloop-acme",
          install_url: "https://github.com/apps/mergeloop-acme/installations/new",
        });
        // A second callback cannot replace it: its setup session is gone, and were it not, the
        // App is there (see setup.test.ts).
        const twice = redirectOf(
          yield* auth.manifestCallback(
            withCookies(setup, `mp_manifest=${state}`),
            params(`code=c&state=${state}`),
          ),
        );
        expect(twice.location).toContain("setup%20token%20first");
      }),
    ),
  );

  it.effect("setupIsDoneOnceTheAppExistsWhateverThisIsolateHolds", () =>
    // Differs on purpose: the Rust's other processes still take the token after the App exists.
    world({ hostedApp: false, setupToken: SETUP }).run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(Scope.instance, GITHUB_APP, appJson(app));
        const res = yield* Effect.flatMap(Auth, (a) => a.unlock({ token: SETUP }));
        expect(res).toMatchObject({ status: 409, body: "Setup is done. Sign in with GitHub." });
      }),
    ),
  );

  it.effect("theSetupTokenIsCheckedAndTheOwnerToo", () =>
    world({ hostedApp: false, setupToken: SETUP }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        expect(yield* auth.unlock({ token: SETUP.slice(0, -1) })).toMatchObject({
          status: 403,
          body: "That is not the setup token.",
        });
        expect(yield* auth.unlock({ token: `${SETUP}-and-more` })).toMatchObject({
          status: 403,
        });
        expect(statusOf(yield* auth.unlock({}))).toBe(422);
        expect(yield* auth.startManifest({}, manifest(true))).toMatchObject({
          status: 401,
          body: "enter the setup token first",
        });
        // A user session is no setup session.
        yield* session("tok");
        expect(
          yield* auth.startManifest(withCookies("mp_session=tok"), manifest(true)),
        ).toMatchObject({
          status: 401,
        });
        yield* setupSession("setup");
        for (const owner of ["", " ", "a/b", "a b", "../x", "é"]) {
          expect(
            yield* auth.startManifest(withCookies("mp_session=setup"), {
              owner,
              organization: true,
            }),
          ).toMatchObject({ status: 400, body: "the owner must be a GitHub account name" });
        }
        expect(
          statusOf(yield* auth.startManifest(withCookies("mp_session=setup"), { owner: "acme" })),
        ).toBe(422);
      }),
    ),
  );

  it.effect("theHostedAppIsNeverReplaced", () =>
    world({ setupToken: "t" }).run(
      Effect.gen(function* () {
        yield* setupSession("setup");
        const auth = yield* Auth;
        expect(
          yield* auth.startManifest(withCookies("mp_session=setup"), manifest(true)),
        ).toMatchObject({
          status: 409,
          body: "The GitHub App already exists.",
        });
        const back = redirectOf(
          yield* auth.manifestCallback(
            withCookies("mp_session=setup", "mp_manifest=s"),
            params("code=c&state=s"),
          ),
        );
        expect(back.location).toContain("hosted%20GitHub%20App");
      }),
    ),
  );
});

describe("the session view", () => {
  it.effect("theViewIsTheRustsJson", () =>
    world({ pricing: { priceUsd: 10, trialDays: 14, fairUsePrs: 50, fairUseJobs: 100 } }).run(
      Effect.gen(function* () {
        yield* session("tok", { installations: [1] });
        const workspaces = yield* Workspaces;
        yield* workspaces.saveWorkspaces(
          [{ installationId: 1, account: "o", accountType: "Organization", avatarUrl: "a" }],
          T0,
        );
        const auth = yield* Auth;
        expect(bodyOf(yield* auth.session(withCookies("mp_session=tok")))).toBe(
          '{"status":"signed_in","setup_unlocked":false,"user":{"login":"ada","avatar_url":""},"app":{"slug":"mp","html_url":"https://github.com/apps/mp","install_url":"https://github.com/apps/mp/installations/new"},"workspaces":[{"installation_id":1,"account":"o","account_type":"Organization","avatar_url":"a"}],"analytics":null,"pricing":{"price_usd":10,"trial_days":14,"fair_use_prs":50,"fair_use_jobs":100}}',
        );
        expect(json(yield* auth.session(bearer("tok"))).user.login).toBe("ada");
        expect(json(yield* auth.session({})).status).toBe("signed_out");
      }),
    ),
  );
});
