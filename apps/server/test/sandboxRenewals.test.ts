// The Sandbox's model credentials never renew a ChatGPT login: every isolate reads the same vault,
// and a refresh token works once, so no isolate may spend it. A login is used while its access
// token is valid, however near its expiry; an expired one fails, and the provider is never asked.
//
// Each test builds the credentials the Sandbox binds (`modelCredentials`, which `Sandbox.ts` gives
// its model proxy), never a copy, over a fake provider that would renew the login if asked.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { ModelCredentials } from "@mergeloop/handlers";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { FakeProviders } from "../../../packages/handlers/test/fakeProviders.ts";
import { jwt } from "../../../packages/handlers/test/fixtures/providers/cases.ts";
import { modelCredentials } from "../src/SandboxServices.ts";

const KEYS = Vault.layerFromKeys(
  Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
).pipe(Layer.provide(SecretRows.memory()));

const SCOPE = Scope.installation(7);

/** A login whose access token expires at `exp`, renewable with `refresh`. */
const loginUntil = (exp: number, refresh: string) => {
  const accessToken = jwt({ exp, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } });
  return {
    accessToken,
    json: JSON.stringify({
      access_token: accessToken,
      refresh_token: refresh,
      account_id: "acct",
      email: null,
      expires_at: exp,
    }),
  };
};

/** One isolate of the Sandbox: its own build of the credentials it binds, over the shared vault. */
const isolateOf = (vault: Vault["Service"], fake: FakeProviders) =>
  Layer.build(
    modelCredentials.pipe(
      Layer.provide(Layer.succeed(Vault, vault)),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
    ),
  );

const askIn = (context: Effect.Success<ReturnType<typeof isolateOf>>) =>
  Effect.exit(
    Effect.gen(function* () {
      return yield* (yield* ModelCredentials).credential(SCOPE, "openai");
    }).pipe(Effect.provide(context)),
  );

const tokenRequests = (fake: FakeProviders) =>
  fake.sent.filter((s) => s.url.endsWith("/oauth/token"));

/** The access token a credential call handed out, if it handed out a login. */
const handedOut = (exit: Exit.Exit<Option.Option<unknown>, unknown>) =>
  Exit.isSuccess(exit) && Option.isSome(exit.value)
    ? Redacted.value((exit.value.value as { accessToken: Redacted.Redacted<string> }).accessToken)
    : undefined;

describe("the Sandbox's ChatGPT logins", () => {
  it.live("uses a login a minute from its expiry as it is in two isolates, asking nothing", () => {
    // The review's scenario: two isolates at once, one login a minute from its expiry.
    const fake = new FakeProviders({ exchange: "slow" });
    fake.refreshable.add("rt_shared");
    return Effect.gen(function* () {
      const vault = yield* Vault;
      const login = loginUntil(Math.floor(Date.now() / 1000) + 60, "rt_shared");
      yield* vault.setWithHint(SCOPE, CHATGPT_LOGIN, login.json, "acct");
      const first = yield* isolateOf(vault, fake);
      const second = yield* isolateOf(vault, fake);
      const results = yield* Effect.all([askIn(first), askIn(second)], {
        concurrency: "unbounded",
      });
      expect(results.map(handedOut)).toEqual([login.accessToken, login.accessToken]);
      expect(tokenRequests(fake)).toEqual([]);
      expect(fake.renewed).toBe(0);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.effect("fails an expired login in every isolate, asking nothing, and keeps it stored", () => {
    const fake = new FakeProviders();
    fake.refreshable.add("rt_expired");
    return Effect.gen(function* () {
      yield* TestClock.setTime(120_000);
      const vault = yield* Vault;
      const login = loginUntil(60, "rt_expired");
      yield* vault.setWithHint(SCOPE, CHATGPT_LOGIN, login.json, "acct");
      const results = yield* Effect.all(
        [askIn(yield* isolateOf(vault, fake)), askIn(yield* isolateOf(vault, fake))],
        { concurrency: "unbounded" },
      );
      for (const exit of results) {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(JSON.stringify(exit)).toContain("has expired and has to be renewed");
      }
      expect(tokenRequests(fake)).toEqual([]);
      // The login stays as the user left it: its refresh token unspent.
      const stored = Option.getOrThrow(yield* vault.get(SCOPE, CHATGPT_LOGIN));
      expect(Redacted.value(stored.value)).toBe(login.json);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.effect(
    "asks nothing of a short-lived login at any time: valid, it is used; expired, fails",
    () => {
      // The review's cooldown scenario: a login whose tokens live five minutes, asked across its
      // expiry and past where a renewal's cooldown would have ended.
      const fake = new FakeProviders();
      fake.refreshable.add("rt_short");
      fake.renewedExp = 300;
      return Effect.gen(function* () {
        yield* TestClock.setTime(0);
        const vault = yield* Vault;
        const login = loginUntil(60, "rt_short");
        yield* vault.setWithHint(SCOPE, CHATGPT_LOGIN, login.json, "acct");
        const context = yield* isolateOf(vault, fake);
        expect(handedOut(yield* askIn(context))).toBe(login.accessToken);
        for (const at of [59_000, 60_000, 301_000, 601_000]) {
          yield* TestClock.setTime(at);
          const exit = yield* askIn(context);
          expect(Exit.isSuccess(exit)).toBe(at < 60_000);
        }
        expect(tokenRequests(fake)).toEqual([]);
        expect(fake.renewed).toBe(0);
      }).pipe(Effect.provide(KEYS), Effect.scoped);
    },
  );

  it("are what the Sandbox binds for its model proxy", () => {
    const sandbox = readFileSync(new URL("../src/Sandbox.ts", import.meta.url), "utf8");
    expect(sandbox).toContain("proxyCredential(runners, yield* overVault(modelCredentials))");
    expect(sandbox).toMatch(
      /import \{[^}]*\bmodelCredentials\b[^}]*\} from "\.\/SandboxServices\.ts"/,
    );
    expect(sandbox).not.toContain("Renewals");
  });
});
