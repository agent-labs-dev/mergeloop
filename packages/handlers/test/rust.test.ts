// The Rust's route-level tests that touch these groups, by name, at the HTTP level through the
// mounted API: `crates/web/src/lib.rs` and `crates/web/src/tests/consent.rs`. A test whose Rust
// reaches a route left 501 here (`/api/w/1/lanes`, the queue's) asks the same of a route this
// package serves behind the same middleware (`/api/w/1/settings`), and says so.
import { describe, it } from "@effect/vitest";
import { Auth, hash, pkceChallenge, Seen } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import { Vault } from "@mergeloop/vault";
import { Projection, Sessions, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { ROUTES } from "./routes.ts";
import {
  type Answer,
  app,
  HOUR,
  MIN,
  req,
  session,
  setupSession,
  T0,
  T0_SECS,
  toolCall,
  userToken,
} from "./support.ts";

/** Where a redirect goes, and the `name=value` of each cookie it sets: `redirect` of the Rust. */
const redirect = (a: Answer) => {
  expect(a.status).toBe(303);
  return {
    location: a.headers.location ?? "",
    cookies: a.cookies.map((c) => c.split(";")[0] ?? ""),
  };
};

const queryParam = (url: string, name: string) => {
  const found = url.split(/[?&]/).find((p) => p.startsWith(`${name}=`));
  if (found === undefined) throw new Error(`no ${name} in ${url}`);
  return found.slice(name.length + 1);
};

const get = (path: string, headers: Record<string, string> = {}) => req("GET", path, { headers });
// biome-ignore lint/suspicious/noExplicitAny: a JSON answer, read field by field as the Rust's tests do.
type Json = any;
const jsonOf = (a: Answer) => JSON.parse(a.text) as Record<string, Json>;

/** Another isolate on the same database: a fresh `Auth` and `Seen`, as after a restart. */
const restarted = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.provide(
    self,
    Layer.fresh(Auth.layer).pipe(Layer.provideMerge(Layer.fresh(Seen.layerMemory))),
  );

const expired = () => userToken("ghu_x", T0_SECS - 10);
const live = () => userToken("ghu_x", T0_SECS + 3600);

const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

describe("crates/web/src/lib.rs", () => {
  it.effect("install_context_survives_sign_in_but_not_a_new_login", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        for (const [path, expected] of [
          ["/auth/login?installation_id=42", "mp_install=42"],
          ["/auth/login", "mp_install="],
        ] as const) {
          const { location, cookies } = redirect(
            yield* a.fetch(get(path, { cookie: "mp_install=99" })),
          );
          expect(location.startsWith("https://github.com/login/oauth/authorize?")).toBe(true);
          expect(cookies).toContain(expected);
        }
      }),
    );
  });

  it.effect("a_sign_in_survives_a_restart", () => {
    const a = app({ github: () => [404, "", "{}"] });
    return a.run(
      Effect.gen(function* () {
        const { location, cookies } = redirect(yield* a.fetch(get("/auth/login")));
        const state = queryParam(location, "state");
        const oauth = cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
        const callback = (cookie?: string) =>
          a.fetch(get(`/auth/callback?code=c&state=${state}`, cookie ? { cookie } : {}));
        // Past the check of the state, up to GitHub's exchange of the code, which fails here.
        const back = redirect(yield* restarted(callback(oauth))).location;
        expect(back.startsWith("/?error=")).toBe(true);
        expect(back.includes("expired") || back.includes("another")).toBe(false);
        // Without the browser's cookie, refused.
        expect(redirect(yield* restarted(callback())).location).toContain("another%20browser");
      }),
    );
  });

  it.effect("a_session_ends_when_its_github_token_does (on /api/w/1/settings)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - 2 * HOUR, github: expired() });
        const res = yield* a.fetch(get("/api/w/1/settings", { cookie: "mp_session=old" }));
        expect(res.status).toBe(401);
        const sessions = yield* Sessions;
        expect(yield* sessions.session(yield* hash("old"), T0)).toEqual(Option.none());
      }),
    );
  });

  it.effect("a_session_checked_lately_or_from_before_is_not_checked (its settings halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: expired() });
        expect(
          (yield* a.fetch(get("/api/w/1/settings", { cookie: "mp_session=old" }))).status,
        ).toBe(200);
        const sessions = yield* Sessions;
        yield* sessions.delete(yield* hash("old"));
        yield* session("old", { checkedAt: 0, github: null });
        expect(
          (yield* a.fetch(get("/api/w/1/settings", { cookie: "mp_session=old" }))).status,
        ).toBe(200);
      }),
    );
  });

  it.effect("a_session_reads_the_api_as_a_bearer_token (on /api/w/1/settings)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const as = (auth: string) => a.fetch(get("/api/w/1/settings", { authorization: auth }));
        expect((yield* as("Bearer tok")).status).toBe(200);
        expect((yield* as("Bearer nope")).status).toBe(401);
      }),
    );
  });

  it.effect("mcp_takes_a_github_token_or_a_session_that_holds_one", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: live() });
        yield* session("bare", { github: null });
        const ping = (headers: Record<string, string>) =>
          a.fetch(
            req("POST", "/mcp", {
              headers: { "content-type": "application/json", ...headers },
              body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
            }),
          );
        const none = yield* ping({});
        expect(none.status).toBe(401);
        expect(none.headers["www-authenticate"]).toBe(
          'Bearer resource_metadata="http://localhost:8080/.well-known/oauth-protected-resource/mcp"',
        );
        // The dashboard's cookie is not enough.
        expect((yield* ping({ cookie: "mp_session=old" })).status).toBe(401);
        // A session without a GitHub token cannot act: the client signs in again.
        expect((yield* ping({ authorization: "Bearer bare" })).status).toBe(401);
        expect(jsonOf(yield* ping({ authorization: "Bearer old" })).result).toEqual({});
      }),
    );
  });

  it.effect("every_tool_route_needs_a_caller (the tools of these groups)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        for (const route of ROUTES) {
          // The session status and the changelog alone are public.
          if (route.tool === undefined || ["/api/session", "/api/changelog"].includes(route.path)) {
            continue;
          }
          const auths: Array<Record<string, string>> = [
            {},
            { authorization: "Bearer nope" },
            { cookie: "mp_session=nope" },
          ];
          for (const auth of auths) {
            const res = yield* a.fetch(
              req(route.method, route.path, {
                headers: { "content-type": "application/json", ...auth },
                ...(route.method === "GET" ? {} : { body: "{}" }),
              }),
            );
            expect([route.tool.name, res.status]).toEqual([route.tool.name, 401]);
          }
        }
      }),
    );
  });

  it.effect("an_mcp_tool_calls_its_route (its routes of these groups)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: live() });
        const result = (res: Answer) => {
          const r = jsonOf(res).result as { isError: boolean; content: Array<{ text: string }> };
          return [r.isError, r.content[0]?.text ?? ""] as const;
        };
        const [error, text] = result(yield* a.fetch(toolCall("get_session", {}, "old")));
        expect(error).toBe(false);
        expect(JSON.parse(text).user.login).toBe("ada");
        // The route checks who may: not the tool.
        expect(result(yield* a.fetch(toolCall("get_settings", { workspace: 2 }, "old")))).toEqual([
          true,
          "no such workspace",
        ]);
      }),
    );
  });

  it.effect("an_mcp_client_finds_how_to_sign_in", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const resource = jsonOf(yield* a.fetch(get("/.well-known/oauth-protected-resource/mcp")));
        expect(resource.resource).toBe("http://localhost:8080/mcp");
        expect(resource.authorization_servers).toEqual(["http://localhost:8080"]);
        const server = jsonOf(yield* a.fetch(get("/.well-known/oauth-authorization-server")));
        expect(server.issuer).toBe("http://localhost:8080");
        expect(server.authorization_endpoint).toBe("http://localhost:8080/oauth/authorize");
        expect(server.code_challenge_methods_supported).toEqual(["S256"]);
        const register = (uris: ReadonlyArray<string>) =>
          a.fetch(
            req("POST", "/oauth/register", {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ client_name: "Claude Code", redirect_uris: uris }),
            }),
          );
        const res = yield* register(["http://localhost:9999/callback"]);
        expect(res.status).toBe(201);
        expect(typeof jsonOf(res).client_id).toBe("string");
        expect((yield* register(["https://api.nebula.gg/mcp-servers/oauth/callback"])).status).toBe(
          201,
        );
        const evil = yield* register(["http://evil.example/callback"]);
        expect(evil.status).toBe(400);
        expect(jsonOf(evil).error).toBe("invalid_redirect_uri");
      }),
    );
  });

  it.effect("an_mcp_sign_in_returns_to_the_client", () => {
    const a = app({ github: () => [404, "", "{}"] });
    return a.run(
      Effect.gen(function* () {
        const challenge = yield* pkceChallenge(VERIFIER);
        const authorize = (query: string) => a.fetch(get(`/oauth/authorize?${query}`));
        const redirectUri = "http%3A%2F%2F127.0.0.1%3A9999%2Fcallback";
        const first = redirect(
          yield* authorize(
            `response_type=code&client_id=c&redirect_uri=${redirectUri}&state=s%20t&code_challenge=${challenge}&code_challenge_method=S256`,
          ),
        );
        expect(first.location.startsWith("https://github.com/")).toBe(true);
        expect(first.cookies.some((c) => c.startsWith("mp_mcp=") && c.length > 7)).toBe(true);
        const back = redirect(
          yield* a.fetch(
            get(`/auth/callback?code=c&state=${queryParam(first.location, "state")}`, {
              cookie: first.cookies.join("; "),
            }),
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
        const second = redirect(
          yield* authorize(
            `response_type=code&client_id=c&redirect_uri=${redirectUri}&code_challenge=${challenge}&code_challenge_method=S256`,
          ),
        );
        const oauth = second.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
        const forged = redirect(
          yield* a.fetch(
            get(`/auth/callback?code=c&state=${queryParam(second.location, "state")}`, {
              cookie: `${oauth}; mp_mcp=${planted}`,
            }),
          ),
        );
        expect(forged.location.startsWith("/?error=")).toBe(true);

        // Without PKCE, back to the client before GitHub.
        const noPkce = redirect(
          yield* authorize(`response_type=code&client_id=c&redirect_uri=${redirectUri}&state=x`),
        );
        expect(
          noPkce.location.startsWith("http://127.0.0.1:9999/callback?error=invalid_request"),
        ).toBe(true);
        expect(noPkce.location.endsWith("&state=x")).toBe(true);
        // Without a loopback or https redirect, nowhere.
        const nowhere = yield* authorize(
          `response_type=code&client_id=c&redirect_uri=http%3A%2F%2Fevil.example%2Fcb&code_challenge=${challenge}&code_challenge_method=S256`,
        );
        expect(nowhere.status).toBe(400);
      }),
    );
  });

  it.effect("an_mcp_client_trades_its_code_for_a_session", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const sessions = yield* Sessions;
        const vault = yield* Vault;
        const challenge = yield* pkceChallenge(VERIFIER);
        const code = (c: string) =>
          Effect.gen(function* () {
            const codeHash = yield* hash(c);
            yield* sessions.createLoginCode(codeHash, {
              tokenHash: yield* hash("tok"),
              challenge,
              token: yield* vault.seal(`login-code/${codeHash}`, "tok"),
              expiresAt: T0 + MIN,
            });
          });
        yield* code("c");
        const trade = (form: string) =>
          a.fetch(
            req("POST", "/oauth/token", {
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: form,
            }),
          );
        const form = `grant_type=authorization_code&code=c&code_verifier=${VERIFIER}&client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcallback`;
        const res = yield* trade(form);
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(jsonOf(res)).toEqual({ access_token: "tok", token_type: "Bearer" });
        // Once only.
        expect(jsonOf(yield* trade(form)).error).toBe("invalid_grant");
        expect(jsonOf(yield* trade("grant_type=refresh_token&refresh_token=r")).error).toBe(
          "unsupported_grant_type",
        );
        // Without the verifier, the code fails, and the session it carried goes with it.
        yield* code("d");
        const stolen = `grant_type=authorization_code&code=d&code_verifier=${"x".repeat(43)}&client_id=x`;
        expect(jsonOf(yield* trade(stolen)).error).toBe("invalid_grant");
        expect(yield* sessions.session(yield* hash("tok"), T0)).toEqual(Option.none());
      }),
    );
  });

  it.effect("creating_the_app_survives_a_restart", () => {
    const a = app({ hostedApp: false, github: () => [404, "", "{}"] });
    return a.run(
      Effect.gen(function* () {
        yield* setupSession("setup");
        const start = yield* a.fetch(
          req("POST", "/api/setup/manifest", {
            headers: { cookie: "mp_session=setup", "content-type": "application/json" },
            body: '{"owner":"acme","organization":true}',
          }),
        );
        expect(start.status).toBe(200);
        const manifest =
          start.cookies
            .map((c) => c.split(";")[0] ?? "")
            .find((c) => c.startsWith("mp_manifest=")) ?? "";
        const state = manifest.slice("mp_manifest=".length);
        const callback = (cookie?: string) =>
          restarted(
            a.fetch(get(`/setup/callback?code=c&state=${state}`, cookie ? { cookie } : {})),
          );
        const back = redirect(yield* callback(`mp_session=setup; ${manifest}`)).location;
        expect(back.startsWith("/?error=")).toBe(true);
        expect(back.includes("expired") || back.includes("setup%20token")).toBe(false);
        // Differs, in `@mergeloop/auth`'s `finishSetup`: a verified callback ends the setup
        // session whatever its outcome, where the Rust keeps it after a failed conversion. So
        // the callback without the browser's cookie is asked of a second setup session.
        yield* setupSession("setup2");
        expect(redirect(yield* callback("mp_session=setup2")).location).toContain("expired");
        // Anyone can set the cookie to match the state: without the setup session, refused.
        const forged = redirect(
          yield* restarted(
            a.fetch(get("/setup/callback?code=c&state=x", { cookie: "mp_manifest=x" })),
          ),
        ).location;
        expect(forged).toContain("setup%20token");
      }),
    );
  });

  it.effect("a_user_reaches_only_their_workspaces (its settings halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const cookie = { cookie: "mp_session=tok" };
        expect((yield* a.fetch(get("/api/w/1/settings", cookie))).status).toBe(200);
        expect((yield* a.fetch(get("/api/w/2/settings", cookie))).status).toBe(404);
      }),
    );
  });

  it.effect("the_agents_review_shows_and_its_settings_save (its settings halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        // The review the Rust stores, as the projection carries it to the workspace.
        const workspaces = yield* Workspaces;
        yield* workspaces.setEnabled(
          1,
          { repoId: 10, name: Option.getOrThrow(RepoName.parse("o/r")) },
          Option.some(true),
          T0,
        );
        const finding = (id: string, confidence: number, asked: boolean) => ({
          id,
          kind: "security",
          confidence,
          lean: "fine" as const,
          asked,
          sentBack: false,
          withdrawn: false,
          outcome: null,
        });
        const projection = yield* Projection;
        const applied = yield* projection.apply([
          {
            _tag: "Review",
            installationId: 1,
            repoId: 10,
            reviewId: 1,
            number: 7,
            status: "asks",
            answered: false,
            waitedSecs: Option.none(),
            findings: [finding("f1", 97, false), finding("f2", 52, true)],
            answers: {},
            createdAt: T0 - MIN,
            version: 1,
          },
        ]);
        expect(applied.refused).toEqual([]);
        const json = (method: string, path: string, body?: unknown) =>
          Effect.map(
            a.fetch(
              req(method, path, {
                headers: { cookie: "mp_session=tok", "content-type": "application/json" },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
              }),
            ),
            (r) =>
              [
                r.status,
                r.text === ""
                  ? null
                  : (JSON.parse(r.text.startsWith("{") ? r.text : "null") as Json),
              ] as const,
          );

        // What repos inherit: the instance's, then the workspace's.
        const path = "/api/w/1/settings/repo-defaults";
        const [status, d] = yield* json("GET", path);
        expect(status).toBe(200);
        const defaults = { ...d.defaults, batch_size: 0 };
        expect((yield* json("PUT", path, defaults))[0]).toBe(422);
        expect((yield* json("PUT", path, { ...defaults, batch_size: 3, label: "queue" }))[0]).toBe(
          200,
        );
        const [, after] = yield* json("GET", path);
        expect(after.defaults.label).toBe("queue");
        expect(after.defaults.batch_size).toBe(3);

        // Settings: the defaults, then saved.
        const [s1, s] = yield* json("GET", "/api/w/1/settings/review");
        expect(s1).toBe(200);
        expect(s.enabled).toBe(true);
        expect(s.bars).toContainEqual({ kind: "migrations", bar: "always_ask" });
        expect(s.history[0].kind).toBe("security");
        expect(s.history[0].bands[9].findings).toBe(1);
        const [s2, saved] = yield* json("PUT", "/api/w/1/settings/review", {
          enabled: true,
          bars: [{ kind: "other", bar: 70 }],
        });
        expect(s2).toBe(200);
        expect(saved.enabled).toBe(true);
        expect(saved.bars).toContainEqual({ kind: "other", bar: 70 });
        const bad = { enabled: true, bars: [{ kind: "other", bar: 20 }] };
        expect((yield* json("PUT", "/api/w/1/settings/review", bad))[0]).toBe(422);
        expect((yield* json("GET", "/api/w/2/settings/review"))[0]).toBe(404);
      }),
    );
  });

  it.effect("signed_out_gets_nothing (on /api/w/1/settings)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        expect((yield* a.fetch(get("/api/w/1/settings"))).status).toBe(401);
        expect(
          (yield* a.fetch(get("/api/w/1/settings", { cookie: "mp_session=forged" }))).status,
        ).toBe(401);
        expect((yield* a.fetch(get("/api/session"))).status).toBe(200);
      }),
    );
  });

  it.effect("a_workspace_signs_in_to_chatgpt", () => {
    let polls = 0;
    const a = app({ providers: { poll: () => (++polls === 1 ? "pending" : "done") } });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const call = (method: string, path: string) =>
          a.fetch(
            req(method, `/api/w/1/settings/chatgpt${path}`, {
              headers: { cookie: "mp_session=tok" },
            }),
          );
        const settings = (res: Answer) => {
          expect(res.status).toBe(200);
          return jsonOf(res).chatgpt;
        };
        const started = settings(yield* call("POST", ""));
        expect(started.sign_in.user_code).toBe("ABCD-1234");
        expect(started.login).toBeNull();
        // The user has yet to enter the code.
        expect(settings(yield* call("POST", "/poll")).sign_in.user_code).toBe("ABCD-1234");
        // OpenAI is asked again no sooner than its interval: the Rust's dashboard waits it out.
        yield* TestClock.adjust("5 seconds");
        const done = settings(yield* call("POST", "/poll"));
        expect(done.sign_in).toBeNull();
        expect(done.login.hint).toBe("ada@example.com");
        expect((yield* call("POST", "/poll")).status).toBe(409);
        expect(settings(yield* call("DELETE", "")).login).toBeNull();
      }),
    );
  });
});

/** An MCP client's sign-in through GitHub (faked), up to the consent page: `SignIn` of the Rust. */
const signIn = (
  a: ReturnType<typeof app>,
  name: string,
  extra = "",
  redirectUri = "http://127.0.0.1:9999/callback",
) =>
  Effect.gen(function* () {
    const registered = jsonOf(
      yield* a.fetch(
        req("POST", "/oauth/register", {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        }),
      ),
    );
    const challenge = yield* pkceChallenge(VERIFIER);
    const toGitHub = redirect(
      yield* a.fetch(
        get(
          `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(registered.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=s%20t&code_challenge=${challenge}&code_challenge_method=S256${extra}`,
        ),
      ),
    );
    expect(toGitHub.location.startsWith("https://github.com/")).toBe(true);
    const back = redirect(
      yield* a.fetch(
        get(`/auth/callback?code=gh&state=${queryParam(toGitHub.location, "state")}`, {
          cookie: toGitHub.cookies.join("; "),
        }),
      ),
    );
    const cookies = back.cookies.filter((c) => !c.endsWith("=")).join("; ");
    const request = () => queryParam(back.location, "request");
    const pageAs = (cookie: string) => a.fetch(get(back.location, { cookie }));
    const answerAs = (cookie: string, req_: string, decision: string) =>
      a.fetch(
        req("POST", "/oauth/consent", {
          headers: { "content-type": "application/x-www-form-urlencoded", cookie },
          body: `request=${req_}&decision=${decision}`,
        }),
      );
    const trade = (code: string) =>
      Effect.map(
        a.fetch(
          req("POST", "/oauth/token", {
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: `grant_type=authorization_code&code=${code}&code_verifier=${VERIFIER}`,
          }),
        ),
        jsonOf,
      );
    return {
      page: back.location,
      cookies,
      request,
      pageAs,
      answerAs,
      answer: (decision: string) => answerAs(cookies, request(), decision),
      trade,
    };
  });

describe("crates/web/src/tests/consent.rs", () => {
  it.effect("an_mcp_sign_in_gives_its_code_only_after_the_user_allows_it", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const s = yield* signIn(a, "Claude Code");
        expect(s.page.startsWith("/oauth/consent?request=")).toBe(true);
        expect(s.cookies.startsWith("mp_consent=")).toBe(true);
        expect(s.page).not.toContain("code=");
        const page = yield* s.pageAs(s.cookies);
        expect(page.status).toBe(200);
        for (const said of [
          "Claude Code",
          "A program on this computer",
          "ana",
          "acts as you",
          "No code was given",
          s.request(),
        ]) {
          expect(page.text).toContain(said);
        }
        expect(page.headers["x-frame-options"]).toBe("DENY");
        expect(page.headers["referrer-policy"]).toBe("no-referrer");
        expect(page.headers["cache-control"]).toBe("no-store");
        const back = redirect(yield* s.answer("allow")).location;
        expect(back.startsWith("http://127.0.0.1:9999/callback?code=")).toBe(true);
        expect(back.endsWith("&state=s%20t")).toBe(true);
        const token = (yield* s.trade(queryParam(back, "code"))).access_token as string;
        const view = jsonOf(
          yield* a.fetch(get("/api/session", { authorization: `Bearer ${token}` })),
        );
        expect(view.user.login).toBe("ana");
      }),
    );
  });

  it.effect("the_page_shows_the_code_the_sign_in_carries", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const s = yield* signIn(a, "mergeloop login", "&user_code=WXYZ-2345");
        const page = (yield* s.pageAs(s.cookies)).text;
        expect(page).toContain("WXYZ-2345");
        expect(page).toContain("must match");
        expect(page).not.toContain("No code was given");
        const named = yield* signIn(a, "<script>x</script>");
        const shown = (yield* named.pageAs(named.cookies)).text;
        expect(shown).not.toContain("<script>x");
        // Differs on purpose, in `@mergeloop/auth`: a name off its allowlist is shown as no name,
        // where the Rust escapes it (`&lt;script&gt;x`). Either way it never runs.
        const challenge = yield* pkceChallenge(VERIFIER);
        const back = redirect(
          yield* a.fetch(
            get(
              `/oauth/authorize?response_type=code&client_id=c&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/callback")}&state=x&code_challenge=${challenge}&code_challenge_method=S256&user_code=%3Cb%3E`,
            ),
          ),
        ).location;
        expect(back.startsWith("http://127.0.0.1:9999/callback?error=invalid_request")).toBe(true);
      }),
    );
  });

  it.effect("only_the_browser_that_signed_in_may_answer_and_only_once_in_time", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const s = yield* signIn(a, "Claude Code");
        const other = yield* signIn(a, "Claude Code");
        const refused = (res: Answer) => {
          expect(res.status).toBe(403);
          expect(res.headers.location).toBeUndefined();
        };
        expect((yield* s.pageAs(other.cookies)).status).toBe(403);
        refused(yield* s.answerAs(other.cookies, s.request(), "allow"));
        refused(yield* s.answerAs("", s.request(), "allow"));
        refused(yield* s.answerAs(s.cookies, "guess", "allow"));
        expect(redirect(yield* s.answer("allow")).location).toContain("code=");
        refused(yield* s.answer("allow"));
        refused(yield* s.answer("deny"));
        // Not after its time: the consent lives 5 minutes.
        yield* TestClock.adjust(6 * MIN);
        expect((yield* other.pageAs(other.cookies)).status).toBe(403);
        refused(yield* other.answer("allow"));
      }),
    );
  });

  it.effect("a_denied_sign_in_reaches_the_client_as_an_error", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const s = yield* signIn(a, "Claude Code");
        const count = Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.map(sql<{ n: number }>`SELECT count(*) AS n FROM sessions`, (r) => r[0]?.n ?? 0),
        );
        const before = yield* count;
        const back = redirect(yield* s.answer("deny")).location;
        expect(
          back.startsWith("http://127.0.0.1:9999/callback?error=access_denied&error_description="),
        ).toBe(true);
        expect(back.endsWith("&state=s%20t")).toBe(true);
        expect(yield* count).toBe(before - 1);
      }),
    );
  });

  it.effect("a_site_signs_in_as_nebula_does", () => {
    const a = app();
    const SITE = "https://api.nebula.gg/mcp-servers/oauth/callback";
    return a.run(
      Effect.gen(function* () {
        const s = yield* signIn(
          a,
          "Nebula",
          "&resource=http%3A%2F%2Flocalhost%3A8080%2Fmcp&scope=",
          SITE,
        );
        expect(s.page.startsWith("/oauth/consent?request=")).toBe(true);
        const page = yield* s.pageAs(s.cookies);
        expect(page.status).toBe(200);
        expect(page.text).toContain('The site <strong class="host">api.nebula.gg</strong>');
        expect(page.text).toContain("Nebula");
        expect(page.text).not.toContain("A program on this computer");
        expect(page.text).not.toContain("No code was given");
        const back = redirect(yield* s.answer("allow")).location;
        expect(back.startsWith(`${SITE}?code=`)).toBe(true);
        expect(back.endsWith("&state=s%20t")).toBe(true);
        const token = jsonOf(
          yield* a.fetch(
            req("POST", "/oauth/token", {
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: `grant_type=authorization_code&code=${queryParam(back, "code")}&code_verifier=${VERIFIER}&client_id=x&redirect_uri=${encodeURIComponent(SITE)}&resource=http%3A%2F%2Flocalhost%3A8080%2Fmcp`,
            }),
          ),
        ).access_token as string;
        const view = jsonOf(
          yield* a.fetch(get("/api/session", { authorization: `Bearer ${token}` })),
        );
        expect(view.user.login).toBe("ana");
        const bad = yield* a.fetch(
          get(
            `/oauth/authorize?response_type=code&client_id=c&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&state=x`,
          ),
        );
        expect(bad.status).toBe(400);
        expect(bad.headers.location).toBeUndefined();
      }),
    );
  });
});
