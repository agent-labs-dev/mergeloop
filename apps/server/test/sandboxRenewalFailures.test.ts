// What the writer of a workspace's login renewals remembers of a failed renewal: only the
// provider's refusal of the login's refresh token itself (`REFRESH_REFUSALS`), until the login is
// signed in again. Every other failure (an outage, a rate limit, a timeout, a lost connection, an
// answer that does not read, a vault that does not read) fails that call alone: the writer backs
// off (`RENEWAL_BACKOFF_SECS`), and the first call past it asks the provider again.
import { describe, expect, it } from "@effect/vitest";
import { ModelCredentials, REFRESH_REFUSALS, RENEWAL_BACKOFF_SECS } from "@mergeloop/handlers";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { jwt } from "../../../packages/handlers/test/fixtures/providers/cases.ts";
import { LoginWriter, modelCredentials, writerCredentials } from "../src/SandboxServices.ts";
import { writersOver } from "./loginWriters.ts";

const KEYS = Vault.layerFromKeys(
  Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
).pipe(Layer.provide(SecretRows.memory()));
const SCOPE = Scope.installation(7);

/** How the provider's token endpoint answers one refresh. */
type Answer =
  | { readonly status: number; readonly body: string }
  | { readonly _tag: "lost" }
  | { readonly _tag: "hang" };

const json = (status: number, body: unknown): Answer => ({ status, body: JSON.stringify(body) });

/** A renewal the provider grants: a token good for an hour from the clock's start. */
const GRANTED = json(200, {
  access_token: jwt({ exp: 3_600, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
  refresh_token: "rt_next",
});

/** The provider, answering each refresh with the next of `answers`; and the refreshes it was sent. */
const providerOf = (answers: Array<Answer>) => {
  const sent: Array<string> = [];
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      sent.push(request.url);
      const a = answers.shift() ?? GRANTED;
      if ("_tag" in a && a._tag === "hang") return yield* Effect.never;
      if ("_tag" in a)
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request, description: "lost" }),
        });
      return HttpClientResponse.fromWeb(
        request,
        new Response(a.body, { status: a.status, headers: { "content-type": "application/json" } }),
      );
    }),
  );
  return { client, sent };
};

/** A login past its expiry, renewable with `refresh`, at the clock's start. */
const expired = (refresh: string) =>
  JSON.stringify({
    access_token: jwt({ exp: 1, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
    refresh_token: refresh,
    account_id: "acct",
    email: null,
    expires_at: 1,
  });

/** One isolate over the vault, its renewals by one writer over `client`; its credential call. */
const worldOf = (vault: Vault["Service"], client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const writer = writersOver(
      yield* Layer.build(
        writerCredentials.pipe(
          Layer.provideMerge(Layer.succeed(Vault, vault)),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        ),
      ),
    );
    const context = yield* Layer.build(
      modelCredentials.pipe(
        Layer.provide(Layer.succeed(Vault, vault)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(Layer.succeed(LoginWriter, writer)),
      ),
    );
    return Effect.exit(
      Effect.gen(function* () {
        return yield* (yield* ModelCredentials).credential(SCOPE, "openai");
      }).pipe(Effect.provide(context)),
    );
  });

const started = (refresh: string) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(10_000);
    const vault = yield* Vault;
    yield* vault.setWithHint(SCOPE, CHATGPT_LOGIN, expired(refresh), "acct");
    return vault;
  });

/**
 * The writer's backoff after a failure: within it, the login (expired here) fails at once, the
 * provider not asked; past it, the provider is asked again.
 */
const pastTheBackoff = (sent: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const before = sent.length;
    yield* TestClock.adjust(`${RENEWAL_BACKOFF_SECS - 1} seconds`);
    expect(sent).toHaveLength(before);
    yield* TestClock.adjust("1 second");
  });

describe("a renewal that fails for now", () => {
  const cases: ReadonlyArray<[string, Answer]> = [
    ["an outage (500)", json(500, { error: "server_error" })],
    ["a gateway's failure (503)", json(503, {})],
    ["a rate limit (429)", json(429, { error: "rate_limited" })],
    ["a lost connection", { _tag: "lost" }],
    ["an answer that does not read", { status: 200, body: "{not json" }],
    ["an answer without tokens", json(200, { access_token: 7 })],
    ["another 400 (invalid_request)", json(400, { error: "invalid_request" })],
    ["another refusal (invalid_client)", json(401, { error: "invalid_client" })],
  ];
  for (const [name, first] of cases)
    it.effect(`is not remembered: ${name}; the next call asks again`, () =>
      Effect.gen(function* () {
        const vault = yield* started("rt_now");
        const provider = providerOf([first]);
        const ask = yield* worldOf(vault, provider.client);
        expect((yield* ask)._tag).toBe("Failure");
        yield* pastTheBackoff(provider.sent);
        expect((yield* ask)._tag).toBe("Success");
        expect(provider.sent).toHaveLength(2);
      }).pipe(Effect.provide(KEYS), Effect.scoped),
    );

  it.effect("is not remembered: a provider that never answers; the next call asks again", () =>
    Effect.gen(function* () {
      const vault = yield* started("rt_now");
      const provider = providerOf([{ _tag: "hang" }]);
      const ask = yield* worldOf(vault, provider.client);
      const hung = yield* Effect.forkChild(ask);
      // Past the request's own timeout, a second at a time, so the request is asleep on it first.
      for (let s = 0; s < 20; s++) yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(hung))._tag).toBe("Failure");
      yield* pastTheBackoff(provider.sent);
      expect((yield* ask)._tag).toBe("Success");
      expect(provider.sent).toHaveLength(2);
    }).pipe(Effect.provide(KEYS), Effect.scoped),
  );

  it.effect("is not remembered: a vault that does not read; the next call asks again", () =>
    Effect.gen(function* () {
      const vault = yield* started("rt_now");
      let failing = true;
      const flaky = Vault.of({
        ...vault,
        get: (scope, name) =>
          failing ? Effect.fail({ _tag: "SecretRowsError" } as never) : vault.get(scope, name),
      });
      const provider = providerOf([]);
      const ask = yield* worldOf(flaky, provider.client);
      expect((yield* ask)._tag).toBe("Failure");
      failing = false;
      expect((yield* ask)._tag).toBe("Success");
      expect(provider.sent).toHaveLength(1);
    }).pipe(Effect.provide(KEYS), Effect.scoped),
  );
});

describe("a renewal that fails for now, its login still valid", () => {
  /** The token handed out by a call that succeeded. */
  const tokenOf = (exit: Exit.Exit<Option.Option<unknown>, unknown>) =>
    Exit.isSuccess(exit) && Option.isSome(exit.value)
      ? Redacted.value((exit.value.value as { accessToken: Redacted.Redacted<string> }).accessToken)
      : undefined;

  it.effect("hands out the token still valid, and backs off before asking again", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000);
      const vault = yield* Vault;
      // Valid for an hour: due for renewal, but usable meanwhile.
      const valid = jwt({
        exp: 3_610,
        "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
      });
      yield* vault.setWithHint(
        SCOPE,
        CHATGPT_LOGIN,
        JSON.stringify({
          access_token: valid,
          refresh_token: "rt_valid",
          account_id: "acct",
          email: null,
          expires_at: 3_610,
        }),
        "acct",
      );
      const provider = providerOf([json(503, {})]);
      const ask = yield* worldOf(vault, provider.client);
      expect(tokenOf(yield* ask)).toBe(valid);
      expect(provider.sent).toHaveLength(1);
      // Backing off: the same token, the provider not asked.
      yield* TestClock.adjust(`${RENEWAL_BACKOFF_SECS - 1} seconds`);
      expect(tokenOf(yield* ask)).toBe(valid);
      expect(provider.sent).toHaveLength(1);
      // Past it, asked again: renewed.
      yield* TestClock.adjust("1 second");
      const renewed = tokenOf(yield* ask);
      expect(renewed).toBeDefined();
      expect(renewed).not.toBe(valid);
      expect(provider.sent).toHaveLength(2);
    }).pipe(Effect.provide(KEYS), Effect.scoped),
  );

  it.effect("is no such failure when the provider refuses the refresh token: it fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000);
      const vault = yield* Vault;
      yield* vault.setWithHint(
        SCOPE,
        CHATGPT_LOGIN,
        JSON.stringify({
          access_token: jwt({
            exp: 3_610,
            "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
          }),
          refresh_token: "rt_refused",
          account_id: "acct",
          email: null,
          expires_at: 3_610,
        }),
        "acct",
      );
      const provider = providerOf([json(400, { error: "invalid_grant" })]);
      const ask = yield* worldOf(vault, provider.client);
      const exit = yield* ask;
      expect(exit._tag).toBe("Failure");
      expect(JSON.stringify(exit)).toContain("sign in again");
    }).pipe(Effect.provide(KEYS), Effect.scoped),
  );
});

describe("the provider's refusal of a refresh token", () => {
  it("is a closed list: invalid_grant, with a 400 or a 401", () => {
    expect(REFRESH_REFUSALS).toEqual([
      { status: 400, code: "invalid_grant" },
      { status: 401, code: "invalid_grant" },
    ]);
  });

  for (const { status, code } of REFRESH_REFUSALS)
    it.effect(
      `is remembered (${status} ${code}), the provider not asked again, until signed in again`,
      () =>
        Effect.gen(function* () {
          const vault = yield* started("rt_refused");
          const provider = providerOf([json(status, { error: code })]);
          const ask = yield* worldOf(vault, provider.client);
          const first = yield* ask;
          expect(first._tag).toBe("Failure");
          const again = yield* ask;
          expect(again).toEqual(first);
          expect(provider.sent).toHaveLength(1);
          // Signed in again: the new login is renewed.
          yield* vault.setWithHint(SCOPE, CHATGPT_LOGIN, expired("rt_signed_in"), "acct");
          expect((yield* ask)._tag).toBe("Success");
          expect(provider.sent).toHaveLength(2);
        }).pipe(Effect.provide(KEYS), Effect.scoped),
    );
});
