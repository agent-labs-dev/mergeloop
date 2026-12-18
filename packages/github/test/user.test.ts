import { readFileSync } from "node:fs";
// The tests of `crates/github/src/setup.rs` that are its user and setup half, ported by name in
// camelCase, and tests of what the port adds: the token exchange, the refresh, paging bounds, a
// repo name with dot segments, and no secret in any failure.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import * as User from "../src/user/index.ts";
import { appLayer } from "./support/app.ts";
import { answeredBy, type Call, expectNoSecret, repo, type Scripted } from "./support/fake.ts";

const CLIENT_SECRET = "cs_FAKE0client0secret0x7q";
const ACCESS = "ghu_FAKE0user0access0token0x7q";
const REFRESH = "ghr_FAKE0user0refresh0token0x7q";

const app: User.AppCredentials = {
  id: 1,
  slug: "mp",
  clientId: "c",
  clientSecret: Redacted.make(CLIENT_SECRET),
  webhookSecret: Option.none(),
  pem: Redacted.make("pem"),
  owner: "o",
  htmlUrl: "https://github.com/apps/mp",
};

/** The client over a fake GitHub that answers as `answer` says. */
const over = (answer: (call: Call) => Scripted) => {
  const { http, calls } = answeredBy(answer);
  const run = <A, E>(f: (client: HttpClient.HttpClient) => Effect.Effect<A, E>) =>
    Effect.flatMap(HttpClient.HttpClient, f).pipe(Effect.provide(http));
  return { run, calls, http };
};

const token = (t: string) => Redacted.make(t);

describe("User", () => {
  it.effect("readsAnExpiringTokenAndALastingOne", () =>
    Effect.sync(() => {
      const expiring = User.userTokenOf(
        {
          access_token: "ghu_a",
          expires_in: 28800,
          refresh_token: "ghr_b",
          refresh_token_expires_in: 15811200,
        },
        1000,
      );
      if (expiring instanceof Error) throw expiring;
      expect(Redacted.value(expiring.accessToken)).toBe("ghu_a");
      expect(expiring.expiresAt).toEqual(Option.some(29800));
      expect(Option.map(expiring.refreshToken, Redacted.value)).toEqual(Option.some("ghr_b"));
      const lasting = User.userTokenOf({ access_token: "gho_c" }, 1000);
      if (lasting instanceof Error) throw lasting;
      expect(lasting.expiresAt).toEqual(Option.none());
      expect(User.expired(lasting, Number.MAX_SAFE_INTEGER)).toBe(false);
    }),
  );

  it.effect("aTokenExpiresAMinuteEarly", () =>
    Effect.sync(() => {
      const t: User.UserToken = {
        accessToken: token(""),
        expiresAt: Option.some(1000),
        refreshToken: Option.none(),
      };
      expect(User.expired(t, 939)).toBe(false);
      expect(User.expired(t, 940)).toBe(true);
    }),
  );

  it.effect("aUserTokenIsSealedAsSerdeWritesIt", () =>
    Effect.sync(() => {
      const encode = Schema.encodeSync(Schema.fromJsonString(User.UserToken));
      const decode = Schema.decodeUnknownSync(Schema.fromJsonString(User.UserToken));
      const t: User.UserToken = {
        accessToken: token("ghu_x"),
        expiresAt: Option.some(5),
        refreshToken: Option.none(),
      };
      expect(encode(t)).toBe('{"access_token":"ghu_x","expires_at":5,"refresh_token":null}');
      const back = decode('{"access_token":"ghu_x","expires_at":null}');
      expect(back.expiresAt).toEqual(Option.none());
      expect(back.refreshToken).toEqual(Option.none());
      expect(String(back.accessToken)).not.toContain("ghu_x");
    }),
  );

  it.effect("appCredentialsAreStoredAsSerdeWritesThem", () =>
    Effect.sync(() => {
      const json =
        '{"id":1,"slug":"mp","client_id":"c","client_secret":"s","webhook_secret":null,"pem":"p","owner":"o","html_url":"https://github.com/apps/mp"}';
      const creds = Schema.decodeUnknownSync(Schema.fromJsonString(User.AppCredentials))(json);
      expect(Schema.encodeSync(Schema.fromJsonString(User.AppCredentials))(creds)).toBe(json);
      expect(User.installUrl(creds)).toBe("https://github.com/apps/mp/installations/new");
      // serde's `Option` reads a missing key as `None`.
      const without = json.replace('"webhook_secret":null,', "");
      expect(
        Schema.decodeUnknownSync(Schema.fromJsonString(User.AppCredentials))(without).webhookSecret,
      ).toEqual(Option.none());
    }),
  );

  it.effect("manifestPointsBackAtUs", () =>
    Effect.sync(() => {
      const m = User.manifest("http://localhost:8080", "agent-labs-dev");
      expect(m.redirect_url).toBe("http://localhost:8080/setup/callback");
      expect((m.callback_urls as ReadonlyArray<string>)[0]).toBe(
        "http://localhost:8080/auth/callback",
      );
      expect((m.name as string).length).toBeLessThanOrEqual(34);
      expect(m.name).toBe("mergeloop-agent-labs-dev");
      expect(User.manifest("http://x", "a".repeat(40)).name).toBe(`mergeloop-${"a".repeat(24)}`);
    }),
  );

  it.effect("theManifestIsTheTextSerdeWrites", () =>
    Effect.sync(() => {
      // `json!` objects are `BTreeMap`s: keys sorted at every depth.
      const text = User.sortedJson(User.manifest("https://m.example", "acme"));
      expect(text).toBe(
        '{"callback_urls":["https://m.example/auth/callback"],"default_events":["pull_request","pull_request_review","pull_request_review_comment","pull_request_review_thread","issue_comment","push","check_suite","check_run","status","workflow_run","branch_protection_rule","repository_ruleset","repository","issues","label"],"default_permissions":{"actions":"write","administration":"read","checks":"read","contents":"write","issues":"write","members":"read","metadata":"read","pull_requests":"write","statuses":"read","workflows":"write"},"description":"Merge queue that rebases PRs and resolves conflicts with an agent.","hook_attributes":{"active":true,"url":"https://m.example/webhooks/github"},"name":"mergeloop-acme","public":false,"redirect_url":"https://m.example/setup/callback","setup_url":"https://m.example/setup/installed","url":"https://m.example"}',
      );
    }),
  );

  it.effect("theManifestAsksTheRustsPermissionsAndMembersRead", () =>
    Effect.sync(() => {
      // Differs on purpose: the owner rule reads an organization's members. The Rust's manifest,
      // which a self-hoster's App is made from until the Worker serves it, lacks it.
      const rust = readFileSync(
        new URL("../../../crates/github/src/setup.rs", import.meta.url),
        "utf8",
      );
      const block = rust.slice(
        rust.indexOf('"default_permissions"'),
        rust.indexOf("}),", rust.indexOf('"default_permissions"')),
      );
      const theirs = Object.fromEntries(
        [...block.matchAll(/"(\w+)": "(read|write)"/g)].map((m) => [m[1], m[2]]),
      );
      expect(User.manifest("https://m.example", "acme").default_permissions).toEqual({
        ...theirs,
        members: "read",
      });
    }),
  );

  it.effect("theHostedAppIsPublic", () =>
    Effect.sync(() => {
      const m = User.hostedManifest("https://mergeloop.ai");
      expect(m.public).toBe(true);
      expect(m.name).toBe("Merge Loop");
      expect((m.hook_attributes as { url: string }).url).toBe(
        "https://mergeloop.ai/webhooks/github",
      );
    }),
  );

  it.effect("orgAndUserFormUrls", () =>
    Effect.sync(() => {
      expect(User.manifestFormUrl("acme", true, "s1")).toBe(
        "https://github.com/organizations/acme/settings/apps/new?state=s1",
      );
      expect(User.manifestFormUrl("me", false, "s1")).toBe(
        "https://github.com/settings/apps/new?state=s1",
      );
    }),
  );

  it.effect("theAuthorizeUrlCarriesTheChallengeFormEncoded", () =>
    Effect.sync(() => {
      expect(User.authorizeUrl(app, "http://localhost:8080/auth/callback", "a b", "ch")).toBe(
        "https://github.com/login/oauth/authorize?client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A8080%2Fauth%2Fcallback&state=a+b&code_challenge=ch&code_challenge_method=S256",
      );
    }),
  );

  it.effect("aTokenMayPushWhereGitHubSaysItsUserMay", () => {
    const gh = over((call) => {
      switch (`${call.token} ${call.path}`) {
        case "ghp_dev /repos/o/r":
          return [200, "", '{"permissions":{"push":true}}'];
        case "ghp_guest /repos/o/r":
          return [200, "", '{"permissions":{"push":false}}'];
        case "ghp_dev /user":
          return [200, "", '{"login":"ana","avatar_url":""}'];
        default:
          return [404, "", "{}"];
      }
    });
    return gh.run((c) =>
      Effect.gen(function* () {
        expect(yield* User.canWrite(c, token("ghp_dev"), repo("o/r"))).toBe(true);
        expect(yield* User.canWrite(c, token("ghp_guest"), repo("o/r"))).toBe(false);
        expect(yield* User.canWrite(c, token("ghp_dev"), repo("o/private"))).toBe(false);
        expect((yield* User.user(c, token("ghp_dev"))).login).toBe("ana");
        // Reads, not admin.
        expect(yield* User.canAdmin(c, token("ghp_dev"), repo("o/r"))).toBe(false);
        expect(yield* User.canRead(c, token("ghp_guest"), repo("o/r"))).toBe(true);
      }),
    );
  });

  it.effect("aUsedUpRateLimitIsRateLimitedAtOnceNotWaitedOut", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_800_000_000_000);
      const reset = 1_800_000_000 + 600;
      const gh = over(() => [
        403,
        `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${reset}\r\n`,
        '{"message":"API rate limit exceeded for user ID 1."}',
      ]);
      const e = yield* Effect.flip(gh.run((c) => User.canRead(c, token("t"), repo("o/r"))));
      expect(e._tag).toBe("GitHubRateLimited");
      expect(gh.calls.length).toBe(1);
    }),
  );

  it.effect("a repo's answer without its id or its name is refused, never read as a repo", () =>
    Effect.gen(function* () {
      for (const body of ['{"id":501}', '{"full_name":"o/r"}', '{"id":501,"full_name":"nope"}']) {
        const gh = over(() => [200, "", body]);
        const e = yield* Effect.flip(gh.run((c) => User.seenAs(c, token("t"), repo("o/r"))));
        expect([body, e._tag]).toEqual([body, "GitHubFailed"]);
      }
      const gh = over(() => [200, "", '{"id":501,"full_name":"o/new"}']);
      const seen = yield* gh.run((c) => User.seenAs(c, token("t"), repo("o/r")));
      expect(Option.map(seen, (s) => [s.repoId, s.name.toString()])).toEqual(
        Option.some([501, "o/new"]),
      );
    }),
  );

  it.effect("open pull requests: the Rust's query, as the user; a GraphQL error fails it", () =>
    Effect.gen(function* () {
      const gh = over(() => [
        200,
        "",
        '{"data":{"repository":{"databaseId":501,"pullRequests":{"nodes":[]}}}}',
      ]);
      expect(yield* gh.run((c) => User.openPullRequests(c, token("t"), repo("o/r"), 100))).toEqual({
        repoId: 501,
        pulls: [],
      });
      const sent = JSON.parse(gh.calls[0]?.body ?? "{}") as {
        query: string;
        variables: unknown;
      };
      expect([sent.query, sent.variables]).toEqual([
        User.OPEN_PULLS_QUERY,
        { owner: "o", name: "r", limit: 100 },
      ]);
      expect(gh.calls[0]?.token).toBe("t");
      const failed = over(() => [200, "", '{"errors":[{"message":"no"}]}']);
      const e = yield* Effect.flip(
        failed.run((c) => User.openPullRequests(c, token("t"), repo("o/r"), 100)),
      );
      expect(e._tag).toBe("GitHubFailed");
      const revoked = over(() => [401, "", "{}"]);
      const r = yield* Effect.flip(
        revoked.run((c) => User.openPullRequests(c, token("t"), repo("o/r"), 100)),
      );
      expect(r._tag).toBe("GitHubRevoked");
    }),
  );

  it.effect("anyOther403IsNoRateLimit", () =>
    Effect.gen(function* () {
      const gh = over(() => [403, "", '{"message":"Forbidden"}']);
      const e = yield* Effect.flip(gh.run((c) => User.canRead(c, token("t"), repo("o/r"))));
      expect(e._tag).toBe("GitHubForbidden");
      const u = yield* Effect.flip(gh.run((c) => User.user(c, token("ghs_bot"))));
      expect(u._tag).toBe("GitHubForbidden");
    }),
  );

  it.effect("a401IsRevokedAndATokenThatDoesNotWorkIsNo", () =>
    Effect.gen(function* () {
      const gh = over((call) =>
        call.token === "ghp_live" ? [200, "", "{}"] : [401, "", '{"message":"Bad credentials"}'],
      );
      expect(yield* gh.run((c) => User.tokenWorks(c, token("ghp_live")))).toBe(true);
      expect(yield* gh.run((c) => User.tokenWorks(c, token("ghp_dead")))).toBe(false);
      const e = yield* Effect.flip(gh.run((c) => User.canRead(c, token("ghp_dead"), repo())));
      expect(e._tag).toBe("GitHubRevoked");
      const i = yield* Effect.flip(gh.run((c) => User.installations(c, token("ghp_dead"))));
      expect(i._tag).toBe("GitHubRevoked");
      // Another refusal of `/rate_limit` is no answer: it fails.
      const odd = over(() => [500, "", "{}"]);
      const f = yield* Effect.flip(odd.run((c) => User.tokenWorks(c, token("x"))));
      expect(f._tag).toBe("GitHubFailed");
      expect(odd.calls.length).toBe(1);
    }),
  );

  it.effect("aRepoNamedWithDotSegmentsIsNoRepoAndGitHubIsNotAsked", () =>
    Effect.gen(function* () {
      // Differs on purpose: the Rust pastes `../x` into `/repos/../x`, which reads `/x`.
      const gh = over(() => [200, "", '{"permissions":{"push":true,"admin":true}}']);
      for (const name of ["../x", "o/..", "./r", "o/r?x", "o/r#x", "o%2f/r"]) {
        const r = repo(name);
        expect(yield* gh.run((c) => User.canRead(c, token("t"), r))).toBe(false);
        expect(yield* gh.run((c) => User.canAdmin(c, token("t"), r))).toBe(false);
      }
      expect(gh.calls.length).toBe(0);
    }),
  );

  it.effect("installationsAreReadPageByPageAndBounded", () =>
    Effect.gen(function* () {
      const inst = (id: number) => ({
        id,
        account: { login: `a${id}`, type: "Organization", avatar_url: "v" },
      });
      const gh = over((call) => {
        const page = Number(new URL(call.url).searchParams.get("page"));
        if (page === 1) {
          const full = Array.from({ length: 100 }, (_, i) => inst(i + 1));
          return [200, "", JSON.stringify({ installations: full })];
        }
        // One without an id is skipped; one without a type is a `User`.
        return [
          200,
          "",
          JSON.stringify({
            installations: [{ account: { login: "x" } }, { id: 500, account: { login: "u" } }],
          }),
        ];
      });
      const all = yield* gh.run((c) => User.installations(c, token("t")));
      expect(all.length).toBe(101);
      expect(all[100]).toEqual({ id: 500, account: "u", accountType: "User", avatarUrl: "" });
      expect(gh.calls.map((c) => c.path)).toEqual([
        "/user/installations?per_page=100&page=1",
        "/user/installations?per_page=100&page=2",
      ]);
      // A list that never ends fails at the cap, never cut short.
      const endless = over(() => [
        200,
        "",
        JSON.stringify({ repositories: Array.from({ length: 100 }, () => ({ full_name: "o/r" })) }),
      ]);
      const e = yield* Effect.flip(endless.run((c) => User.installationRepos(c, token("t"), 7)));
      expect(e._tag).toBe("GitHubFailed");
      expect(endless.calls.length).toBe(50);
      expect(endless.calls[0]?.path).toBe("/user/installations/7/repositories?per_page=100&page=1");
    }),
  );

  it.effect("aCodeIsTradedForTheUsersTokenWithTheVerifier", () =>
    Effect.gen(function* () {
      const gh = over(() => [
        200,
        "",
        JSON.stringify({ access_token: ACCESS, expires_in: 28800, refresh_token: REFRESH }),
      ]);
      const t = yield* gh.run((c) =>
        User.exchangeCode(c, app, "the-code", "http://l/auth/callback", "ver", 1000),
      );
      expect(Redacted.value(t.accessToken)).toBe(ACCESS);
      expect(t.expiresAt).toEqual(Option.some(29800));
      const [call] = gh.calls;
      expect(call?.method).toBe("POST");
      expect(call?.url).toBe("https://github.com/login/oauth/access_token");
      expect(call?.headers.accept).toBe("application/json");
      expect(call?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(Object.fromEntries(new URLSearchParams(call?.body))).toEqual({
        client_id: "c",
        client_secret: CLIENT_SECRET,
        code: "the-code",
        redirect_uri: "http://l/auth/callback",
        code_verifier: "ver",
      });
    }),
  );

  it.effect("aRefusedCodeOrRefreshSaysWhyAndNoSecret", () =>
    Effect.gen(function* () {
      const said = over(() => [
        200,
        "",
        '{"error":"bad_verification_code","error_description":"The code passed is incorrect or expired."}',
      ]);
      const e = yield* Effect.flip(
        said.run((c) => User.exchangeCode(c, app, "x", "http://l/cb", "v", 0)),
      );
      expect(e._tag).toBe("GitHubFailed");
      expect(e._tag === "GitHubFailed" && e.reason).toBe(
        "GitHub sign-in failed: bad_verification_code: The code passed is incorrect or expired.",
      );
      // A refresh token GitHub no longer takes ends the session.
      const bad = over(() => [200, "", '{"error":"bad_refresh_token","error_description":"x"}']);
      const r = yield* Effect.flip(
        bad.run((c) => User.refreshUserToken(c, app, token(REFRESH), 0)),
      );
      expect(r._tag).toBe("GitHubRevoked");
      expect(new URLSearchParams(bad.calls[0]?.body).get("grant_type")).toBe("refresh_token");
      // Whatever goes wrong, nothing the request or the answer carried is in the failure.
      for (const answer of [
        [500, "", `{"access_token":"${ACCESS}"}`],
        [200, "", `not json ${ACCESS} ${REFRESH}`],
        [200, "", `{"refresh_token":"${REFRESH}"}`],
        [200, "", `{"error":"x","error_description":"y"}`],
      ] as const) {
        const gh = over(() => answer);
        const f = yield* Effect.flip(
          gh.run((c) => User.exchangeCode(c, app, "code", "http://l/cb", "v", 0)),
        );
        expectNoSecret(f, [CLIENT_SECRET, ACCESS, REFRESH]);
        const g = yield* Effect.flip(
          gh.run((c) => User.refreshUserToken(c, app, token(REFRESH), 0)),
        );
        expectNoSecret(g, [CLIENT_SECRET, ACCESS, REFRESH]);
      }
    }),
  );

  it.effect("theManifestCodeIsConvertedOnceAndItsSecretsNeverQuoted", () =>
    Effect.gen(function* () {
      const answer = {
        id: 9,
        slug: "mergeloop-acme",
        client_id: "Iv1",
        client_secret: CLIENT_SECRET,
        webhook_secret: "whsec",
        pem: "-----BEGIN RSA PRIVATE KEY-----",
        owner: { login: "acme" },
        html_url: "https://github.com/apps/mergeloop-acme",
      };
      const gh = over(() => [201, "", JSON.stringify(answer)]);
      const creds = yield* gh.run((c) => User.convertManifest(c, "c/../ode"));
      expect(creds.slug).toBe("mergeloop-acme");
      expect(creds.owner).toBe("acme");
      expect(Redacted.value(creds.clientSecret)).toBe(CLIENT_SECRET);
      expect(gh.calls[0]?.url).toBe(
        "https://api.github.com/app-manifests/c%2F..%2Fode/conversions",
      );
      expect(gh.calls[0]?.token).toBe("");
      const { pem: _, ...noPem } = answer;
      const short = over(() => [201, "", JSON.stringify(noPem)]);
      const e = yield* Effect.flip(short.run((c) => User.convertManifest(c, "c")));
      expect(e._tag === "GitHubFailed" && e.reason).toBe("manifest conversion: no pem");
      expectNoSecret(e, [CLIENT_SECRET]);
      const refused = over(() => [422, "", JSON.stringify(answer)]);
      const f = yield* Effect.flip(refused.run((c) => User.convertManifest(c, "c")));
      expectNoSecret(f, [CLIENT_SECRET]);
      expect(refused.calls.length).toBe(1);
    }),
  );

  it.effect("theAppsInstallationOnARepoOrNone", () =>
    Effect.gen(function* () {
      const { http, calls } = answeredBy((call) =>
        call.path === "/repos/o/r/installation" ? [200, "", '{"id":7}'] : [404, "", "{}"],
      );
      const layer = appLayer(http);
      const on = (name: string) =>
        User.installationFor(repo(name)).pipe(Effect.provide(Layer.merge(layer, http)));
      expect(yield* on("o/r")).toEqual(Option.some(7));
      expect(yield* on("o/none")).toEqual(Option.none());
      expect(yield* on("../r")).toEqual(Option.none());
      expect(calls.map((c) => c.path)).toEqual([
        "/repos/o/r/installation",
        "/repos/o/none/installation",
      ]);
    }),
  );

  it.effect("aUserCallTimesOutAfter30SecondsAsTheRustsDoes", () =>
    Effect.gen(function* () {
      const fake = answeredBy(() => [200, "", "{}"]);
      const slow = Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (inner) =>
          HttpClient.make((request) =>
            Effect.andThen(Effect.sleep(31_000), inner.execute(request)),
          ),
        ),
      ).pipe(Layer.provide(fake.http));
      for (const call of [
        (c: HttpClient.HttpClient) => Effect.asVoid(User.tokenWorks(c, token("t"))),
        (c: HttpClient.HttpClient) =>
          Effect.asVoid(User.exchangeCode(c, app, "c", "http://l/cb", "v", 0)),
        (c: HttpClient.HttpClient) => Effect.asVoid(User.convertManifest(c, "c")),
      ] as const) {
        const fiber = yield* Effect.forkChild(
          Effect.flip(Effect.flatMap(HttpClient.HttpClient, call).pipe(Effect.provide(slow))),
        );
        yield* TestClock.adjust(User.USER_CALL_TIMEOUT_MS);
        const e = yield* Fiber.join(fiber);
        expect(e._tag === "GitHubFailed" && e.reason).toMatch(/timed out after 30s$/);
      }
      // A call that answers in time is untouched.
      const quick = over(() => [200, "", "{}"]);
      expect(yield* quick.run((c) => User.tokenWorks(c, token("t")))).toBe(true);
    }),
  );
});
