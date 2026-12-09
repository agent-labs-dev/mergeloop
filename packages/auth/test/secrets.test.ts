// Not in the Rust: every failure path, swept for planted secrets. A user's GitHub token, its
// refresh token, a session token, the App's client secret and private key, a one-time code and a
// PKCE verifier are planted where a failure could quote them, and GitHub echoes them back in every
// answer. None may reach a reply's body, location or headers, an error, or a log line.
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import { Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { Auth } from "../src/Auth.ts";
import { RECHECK } from "../src/constants.ts";
import { hash, pkce } from "../src/crypto.ts";
import type { Reply } from "../src/http.ts";
import {
  app,
  bearer,
  CLIENT_SECRET,
  params,
  queryParam,
  redirectOf,
  session,
  setupSession,
  T0,
  T0_SECS,
  userToken,
  withCookies,
  world,
} from "./support.ts";

/** A secret at full entropy, as each is made: 32 random bytes, base64url. */
const planted = (prefix = "") => `${prefix}${randomBytes(32).toString("base64url")}`;

const ACCESS = planted("ghu_");
const REFRESH = planted("ghr_");
const SESSION = planted();
const BEARER_GH = planted("ghp_");
const CODE = planted();
const VERIFIER = planted();
/** The deploy's `MERGELOOP_SETUP_TOKEN`, and a guess that shares all but its last character. */
const SETUP_TOKEN = planted("st_");
const SETUP = `${SETUP_TOKEN.slice(0, -1)}${SETUP_TOKEN.endsWith("A") ? "B" : "A"}`;
const WEBHOOK = planted("whsec_");
const PEM_LINES = Redacted.value(app.pem)
  .split("\n")
  .filter((l) => l.length > 0 && !l.startsWith("-----"));
const SECRETS = [
  ACCESS,
  REFRESH,
  SESSION,
  BEARER_GH,
  CODE,
  VERIFIER,
  SETUP_TOKEN,
  SETUP,
  WEBHOOK,
  CLIENT_SECRET,
  ...PEM_LINES,
];

/** The App, with a webhook secret too. */
const withWebhook = { ...app, webhookSecret: Option.some(Redacted.make(WEBHOOK)) };

/** GitHub, failing every way, with every secret in its answer. */
const echo = `${ACCESS} ${REFRESH} ${CLIENT_SECRET} ${SESSION} ${BEARER_GH}`;
const answers = [
  [500, "", `{"message":"${echo}"}`],
  [403, "", `{"message":"${echo}"}`],
  [401, "", `{"message":"${echo}"}`],
  [200, "", `not json ${echo}`],
  [200, "", `{"error":"bad","error_description":"x","access_token":"${ACCESS}"}`],
  [404, "", echo],
  [422, "", echo],
] as const;

const shown = (x: unknown): string =>
  [String(x), JSON.stringify(x) ?? "", inspect(x, { depth: 10 })].join("\n");

const sweep = (what: string, text: string) => {
  for (const s of SECRETS) {
    if (text.includes(s))
      throw new Error(`${s.slice(0, 12)}… leaked in ${what}: ${text.slice(0, 400)}`);
  }
};

describe("no secret in any failure", () => {
  for (const [i, answer] of answers.entries()) {
    it.effect(`everyFailurePathIsSweptForPlantedSecrets${i}`, () => {
      const w = world({ github: () => answer, hostedApp: withWebhook, setupToken: SETUP_TOKEN });
      return w.run(
        Effect.gen(function* () {
          const auth = yield* Auth;
          const seen: Array<[string, unknown]> = [];
          const reply = (what: string, r: Effect.Effect<Reply>) =>
            Effect.map(r, (x) => {
              seen.push([what, x]);
              return x;
            });
          const failure = <A, E>(what: string, r: Effect.Effect<A, E>) =>
            Effect.map(Effect.result(r), (x) => {
              seen.push([what, x]);
            });

          // A browser's sign-in whose exchange, user or installations fail.
          const toGithub = redirectOf(yield* auth.login(params("")));
          const oauth = toGithub.cookies.find((c) => c.startsWith("mp_oauth=")) ?? "";
          const state = queryParam(toGithub.location, "state");
          yield* reply(
            "callback",
            auth.loginCallback({ cookie: oauth }, params(`code=${CODE}&state=${state}`)),
          );
          yield* reply(
            "callback, GitHub's error",
            auth.loginCallback({ cookie: oauth }, params(`error=access_denied&state=${state}`)),
          );
          // An MCP client's.
          const p = yield* pkce;
          const mcp = redirectOf(
            yield* auth.authorize(
              params(
                `response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcb&state=s&code_challenge=${p.challenge}&code_challenge_method=S256`,
              ),
            ),
          );
          yield* reply(
            "mcp callback",
            auth.loginCallback(
              withCookies(...mcp.cookies),
              params(`code=${CODE}&state=${queryParam(mcp.location, "state")}`),
            ),
          );
          // A session due its check, whose refresh or read fails.
          yield* session(SESSION, {
            checkedAt: T0 - RECHECK,
            github: userToken(ACCESS, T0_SECS + 60, REFRESH),
          });
          yield* failure("recheck", auth.caller(withCookies(`mp_session=${SESSION}`)));
          yield* failure("recheck again", auth.caller(bearer(SESSION)));
          // A live one whose reads fail.
          const sessions = yield* Sessions;
          yield* sessions.delete(yield* hash(SESSION));
          yield* session(SESSION, { github: userToken(ACCESS, T0_SECS + 8 * 3600, REFRESH) });
          const user = yield* Effect.result(auth.caller(bearer(SESSION)));
          if (user._tag === "Success") {
            const r = Option.getOrThrow(RepoName.parse("o/r"));
            yield* failure("readable", user.success.workspaceRepos(1));
            yield* failure("repo", user.success.repo(1, r));
            yield* failure("installation", user.success.installationOn(r));
            if (user.success._tag === "User")
              yield* failure("push", user.success.signedIn.mayPush(r));
          }
          // A GitHub token GitHub refuses, or whose reads fail.
          yield* failure("bearer", auth.caller(bearer(BEARER_GH)));
          yield* failure("bearer, mcp", auth.bearerCaller(Redacted.make(BEARER_GH)));
          // A code or verifier not the server's.
          yield* reply(
            "token",
            auth.token(
              params(`grant_type=authorization_code&code=${CODE}&code_verifier=${VERIFIER}`),
            ),
          );
          yield* reply(
            "answer",
            auth.answer(
              withCookies(`mp_consent=${CODE}`),
              params(`request=${CODE}&decision=allow`),
            ),
          );
          yield* reply(
            "consent",
            auth.consent(withCookies(`mp_consent=${CODE}`), params(`request=${CODE}`)),
          );
          // The setup token guessed, and a manifest conversion that fails.
          yield* reply("unlock", auth.unlock({ token: SETUP }));
          const selfHosted = world({
            hostedApp: false,
            setupToken: SETUP_TOKEN,
            github: () => answer,
          });
          yield* reply(
            "unlock, self-hosted",
            selfHosted
              .run(Effect.flatMap(Auth, (a) => a.unlock({ token: SETUP })))
              .pipe(Effect.orDie),
          );
          yield* reply(
            "manifest",
            selfHosted
              .run(
                Effect.gen(function* () {
                  yield* setupSession("setup");
                  return yield* (yield* Auth).manifestCallback(
                    withCookies("mp_session=setup", "mp_manifest=s"),
                    params(`code=${CODE}&state=s`),
                  );
                }),
              )
              .pipe(Effect.orDie),
          );
          for (const line of selfHosted.logs) sweep("a log", line);
          expect(selfHosted.calls.length).toBe(1);
          // An App stored that does not parse, holding every secret it would: a 500 whose reason
          // is logged.
          const corrupt = world({
            hostedApp: false,
            setupToken: SETUP_TOKEN,
            github: () => answer,
          });
          yield* corrupt
            .run(
              Effect.gen(function* () {
                const vault = yield* Vault;
                yield* vault.set(
                  Scope.instance,
                  GITHUB_APP,
                  JSON.stringify({
                    client_secret: CLIENT_SECRET,
                    webhook_secret: WEBHOOK,
                    pem: Redacted.value(app.pem),
                  }),
                );
                yield* setupSession("setup");
                const a = yield* Auth;
                const r = yield* a.startManifest(withCookies("mp_session=setup"), {
                  owner: "acme",
                  organization: true,
                });
                seen.push(["corrupt app", r]);
                seen.push(["corrupt app, login", yield* a.login(params(""))]);
                seen.push(["corrupt app, unlock", yield* a.unlock({ token: SETUP_TOKEN })]);
              }),
            )
            .pipe(Effect.orDie);
          expect(corrupt.logs.some((l) => l.includes("does not parse"))).toBe(true);
          for (const line of corrupt.logs) sweep("a log", line);
          yield* reply("logout", auth.logout(withCookies(`mp_session=${CODE}`)));

          for (const [what, x] of seen) sweep(what, shown(x));
          for (const line of w.logs) sweep("a log", line);
          expect(seen.length).toBeGreaterThan(15);
          // The failures did reach their ends: GitHub was asked.
          expect(w.calls.length).toBeGreaterThan(3);
        }),
      );
    });
  }

  it.effect("aSessionTokenOrUserTokenNeverPrints", () =>
    world().run(
      Effect.gen(function* () {
        yield* session(SESSION, { github: userToken(ACCESS, T0_SECS + 8 * 3600, REFRESH) });
        const auth = yield* Auth;
        const c = yield* auth.caller(bearer(SESSION));
        sweep("a caller", shown(c));
        sweep("a token", shown(yield* c.githubToken));
      }),
    ),
  );
});
