// What a job's agent calls its model with: the workspace's ChatGPT login for OpenAI's models when
// it has one, renewed by one writer when it would expire within two hours, else its API key.
// Against the fake OpenAI sign-in, whose refresh tokens work once.
import { describe, expect, it } from "@effect/vitest";
import {
  apiKeySecret,
  CHATGPT_LOGIN,
  Scope,
  SecretRows,
  SecretRowsError,
  Vault,
  type VaultShape,
} from "@mergeloop/vault";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  FRESH_FOR_SECS,
  type ModelCredential,
  ModelCredentials,
  RENEWAL_COOLDOWN_SECS,
  Renewals,
  WRITE_RETRIES,
  WRITE_RETRY_BASE,
} from "../src/ModelCredentials.ts";
import { ModelProviders, type StoredLogin } from "../src/Providers.ts";
import { FakeProviders } from "./fakeProviders.ts";
import { jwt } from "./fixtures/providers/cases.ts";

const W = Scope.installation(7);
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const AUTH = "https://api.openai.com/auth";
// The renewal reads the real clock (`it.live`), as the tokens' expiry is a real time.
const now = () => Math.floor(Date.now() / 1000);

/**
 * The world: the vault in memory (as `wrap` makes it, for a vault that fails or is slow), the fake
 * sign-in, one writer per scope in this isolate.
 */
const world = (fake: FakeProviders, wrap: (v: VaultShape) => VaultShape = (v) => v) =>
  ModelCredentials.layer.pipe(
    Layer.provideMerge(Renewals.memory),
    Layer.provideMerge(
      ModelProviders.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client))),
    ),
    Layer.provideMerge(
      Layer.effect(
        Vault,
        Effect.gen(function* () {
          return wrap(yield* Vault);
        }),
      ).pipe(Layer.provide(Vault.layerFromKeys(Redacted.make(KEY)))),
    ),
    Layer.provide(SecretRows.memory()),
  );

/** A stored login whose access token expires at `exp`, with a refresh token the fake will take. */
const login = (fake: FakeProviders, exp: number, n = 1): StoredLogin => {
  const refresh = `rt_PLANTED0stored${n}`;
  fake.refreshable.add(refresh);
  return {
    access_token: jwt({ exp, [AUTH]: { chatgpt_account_id: "acct" }, mark: `PLANTED0stored${n}` }),
    refresh_token: refresh,
    account_id: "acct",
    email: "me@example.com",
    expires_at: exp,
  };
};

const store = (l: StoredLogin) =>
  Effect.gen(function* () {
    const vault = yield* Vault;
    yield* vault.setWithHint(W, CHATGPT_LOGIN, JSON.stringify(l), l.email ?? l.account_id);
  });

const stored = Effect.gen(function* () {
  const vault = yield* Vault;
  const read = yield* vault.get(W, CHATGPT_LOGIN);
  return Option.map(read, (r) => JSON.parse(Redacted.value(r.value)) as StoredLogin);
});

const credential = (provider: "anthropic" | "openai" | "openrouter") =>
  Effect.gen(function* () {
    const c = yield* ModelCredentials;
    return yield* c.credential(W, provider);
  });

const keyOf = (c: Option.Option<ModelCredential>) =>
  Option.getOrUndefined(c)?.kind === "apiKey"
    ? Redacted.value((Option.getOrThrow(c) as { key: Redacted.Redacted<string> }).key)
    : undefined;

/** The access token, if the credential is the ChatGPT login. */
const accessOf = (c: Option.Option<ModelCredential>) => {
  const v = Option.getOrUndefined(c);
  if (v?.kind !== "chatgpt") return undefined;
  expect(v.accountId).toMatch(/^acct/);
  return Redacted.value(v.accessToken);
};

describe("the Rust's credentials, ported by name", () => {
  it.live("a_chatgpt_login_beats_the_openai_key_and_is_renewed", () => {
    const fake = new FakeProviders();
    return Effect.gen(function* () {
      const vault = yield* Vault;
      expect(Option.isNone(yield* credential("openai"))).toBe(true);
      yield* vault.set(W, apiKeySecret("openai"), "sk-openai");
      yield* vault.set(W, apiKeySecret("anthropic"), "sk-ant");
      expect(keyOf(yield* credential("openai"))).toBe("sk-openai");

      // Signed in, with a token that expires in a minute: too soon for a job.
      const soon = login(fake, now() + 60);
      yield* store(soon);
      expect(Option.getOrThrow(yield* vault.status(W, CHATGPT_LOGIN)).hint).toBe("me@example.com");

      const renewed = accessOf(yield* credential("openai"));
      expect(renewed).toBeDefined();
      expect(renewed).not.toBe(soon.access_token);
      // Stored, so the next job neither renews it again nor spends the used refresh token.
      expect(accessOf(yield* credential("openai"))).toBe(renewed);
      expect(fake.renewed).toBe(1);
      // The renewal kept what its answer left out: the account and the email.
      const after = Option.getOrThrow(yield* stored);
      expect([after.account_id, after.email]).toEqual(["acct_fake", "me@example.com"]);
      expect(Option.getOrThrow(yield* vault.status(W, CHATGPT_LOGIN)).hint).toBe("me@example.com");

      // Only OpenAI's models run on the plan.
      expect(keyOf(yield* credential("anthropic"))).toBe("sk-ant");
      expect(Option.isNone(yield* credential("openrouter"))).toBe(true);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });
});

describe("a ChatGPT login", () => {
  it.live("fresh for longer than FRESH_FOR is used as stored; within it, renewed", () => {
    const fake = new FakeProviders();
    return Effect.gen(function* () {
      const fresh = login(fake, now() + FRESH_FOR_SECS + 60);
      yield* store(fresh);
      expect(accessOf(yield* credential("openai"))).toBe(fresh.access_token);
      expect(fake.renewed).toBe(0);
      const due = login(fake, now() + FRESH_FOR_SECS - 60, 2);
      yield* store(due);
      expect(accessOf(yield* credential("openai"))).not.toBe(due.access_token);
      expect(fake.renewed).toBe(1);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });

  it.live("asked for by many jobs at once is renewed once, and each gets the renewed token", () => {
    const fake = new FakeProviders();
    // The renewal's own endpoint answers after a second: every job asks while it is on its way.
    fake.exchange = "slow";
    return Effect.gen(function* () {
      yield* store(login(fake, now() + 60));
      const got = yield* Effect.all(
        Array.from({ length: 6 }, () => credential("openai")),
        { concurrency: "unbounded" },
      );
      expect(fake.renewed).toBe(1);
      expect(new Set(got.map(accessOf)).size).toBe(1);
      // Without the one writer, the second renewal would have spent a used refresh token.
      expect(fake.sent.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(1);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });

  it.live("a renewal that leaves out the refresh token keeps the one it renewed", () => {
    const fake = new FakeProviders();
    fake.renewsRefresh = false;
    return Effect.gen(function* () {
      const providers = yield* ModelProviders;
      const l = login(fake, now() + 60);
      const renewed = yield* providers.refreshChatGpt(l);
      const json = JSON.parse(Redacted.value(renewed.json)) as StoredLogin;
      expect(json.refresh_token).toBe(l.refresh_token);
      expect(json.access_token).not.toBe(l.access_token);
      expect(renewed.hint).toBe("me@example.com");
    }).pipe(Effect.provide(world(fake), { local: true }));
  });
});

describe("a renewal's answer", () => {
  it.live("that names no account keeps the account of the login it renewed", () => {
    const fake = new FakeProviders();
    fake.renewsAccount = false;
    return Effect.gen(function* () {
      const providers = yield* ModelProviders;
      const renewed = yield* providers.refreshChatGpt(login(fake, now() + 60));
      expect((JSON.parse(Redacted.value(renewed.json)) as StoredLogin).account_id).toBe("acct");
    }).pipe(Effect.provide(world(fake), { local: true }));
  });
});

describe("the one writer", () => {
  it.live("finishes a renewal the provider answered, though the job asking for it is gone", () => {
    const fake = new FakeProviders();
    fake.exchange = "slow";
    return Effect.gen(function* () {
      yield* store(login(fake, now() + 60));
      const asking = yield* Effect.forkChild(credential("openai"));
      yield* Effect.sleep("200 millis");
      yield* Fiber.interrupt(asking);
      // The used refresh token was replaced by the renewed one in the vault: the next job gets it.
      fake.exchange = "up";
      expect(accessOf(yield* credential("openai"))).toBeDefined();
      expect(fake.renewed).toBe(1);
      expect(fake.sent.filter((x) => x.url.endsWith("/oauth/token"))).toHaveLength(1);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });

  it.live("tries the write again when the vault fails it at first", () => {
    const fake = new FakeProviders();
    let failures = 2;
    const flaky = (v: VaultShape): VaultShape => ({
      ...v,
      setWithHintReplacing: (...a) =>
        Effect.suspend(() =>
          failures-- > 0
            ? Effect.fail(new SecretRowsError({ message: "the database was busy" }))
            : v.setWithHintReplacing(...a),
        ),
    });
    return Effect.gen(function* () {
      yield* store(login(fake, now() + 60));
      const renewed = accessOf(yield* credential("openai"));
      expect(renewed).toBeDefined();
      expect(Option.getOrThrow(yield* stored).access_token).toBe(renewed);
      expect(fake.renewed).toBe(1);
    }).pipe(Effect.provide(world(fake, flaky), { local: true }));
  });

  it.live("tries the write again a bounded number of times, each farther apart", () => {
    const fake = new FakeProviders();
    const at: Array<number> = [];
    const failing = (v: VaultShape): VaultShape => ({
      ...v,
      setWithHintReplacing: () =>
        Effect.suspend(() => {
          at.push(Date.now());
          return Effect.fail(new SecretRowsError({ message: "the database was busy" }));
        }),
    });
    return Effect.gen(function* () {
      // Expired: with no write, nothing valid is left to hand out.
      yield* store(login(fake, now() - 10));
      expect((yield* Effect.exit(credential("openai")))._tag).toBe("Failure");
      // The first try and its retries, no more; each waits longer than the one before.
      expect(at).toHaveLength(WRITE_RETRIES + 1);
      const gaps = at.slice(1).map((t, i) => t - (at[i] as number));
      for (const [i, gap] of gaps.entries()) {
        expect(gap).toBeGreaterThanOrEqual(Duration.toMillis(WRITE_RETRY_BASE) * 2 ** i - 5);
        if (i > 0) expect(gap).toBeGreaterThan(gaps[i - 1] as number);
      }
    }).pipe(Effect.provide(world(fake, failing), { local: true }));
  });

  it.live("a vault that cannot be read is an error, never the API key in the login's place", () => {
    const fake = new FakeProviders();
    const broken = (v: VaultShape): VaultShape => ({
      ...v,
      get: (scope, name) =>
        name === CHATGPT_LOGIN
          ? Effect.fail(new SecretRowsError({ message: "the database was busy" }))
          : v.get(scope, name),
    });
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.set(W, apiKeySecret("openai"), "sk-openai");
      const failed = yield* Effect.flip(credential("openai"));
      expect(failed._tag).toBe("CredentialsFailed");
      // Anthropic's key is still read.
      yield* vault.set(W, apiKeySecret("anthropic"), "sk-ant");
      expect(keyOf(yield* credential("anthropic"))).toBe("sk-ant");
    }).pipe(Effect.provide(world(fake, broken), { local: true }));
  });
});

describe("one rule for the plan's token (review 2, N9)", () => {
  /** The stored login as the vault keeps it now. */
  const rewrite = (change: (l: StoredLogin & { renewed_at?: number }) => object) =>
    Effect.gen(function* () {
      const l = Option.getOrThrow(yield* stored);
      yield* store(change(l) as StoredLogin);
    });

  it.live(
    "a provider whose tokens live less than FRESH_FOR: renewed at most once a cooldown, handed out each time",
    () => {
      const fake = new FakeProviders();
      fake.renewedExp = now() + 3_600;
      return Effect.gen(function* () {
        // A ChatGPT-only workspace: no key to fall back to, and none wanted.
        yield* store(login(fake, now() + 60));
        const tokens: Array<string | undefined> = [];
        for (let i = 0; i < 3; i++) tokens.push(accessOf(yield* credential("openai")));
        expect(tokens.every((t) => t !== undefined && t === tokens[0])).toBe(true);
        expect(fake.renewed).toBe(1);
        // Once the cooldown is past, it is renewed again, once.
        yield* rewrite((l) => ({ ...l, renewed_at: now() - RENEWAL_COOLDOWN_SECS - 1 }));
        expect(accessOf(yield* credential("openai"))).not.toBe(tokens[0]);
        expect(fake.renewed).toBe(2);
      }).pipe(Effect.provide(world(fake), { local: true }));
    },
  );

  it.live("a token with no issue time is held to the cooldown all the same", () => {
    const fake = new FakeProviders();
    fake.renewedExp = now() + 3_600;
    fake.renewsIat = false;
    return Effect.gen(function* () {
      yield* store(login(fake, now() + 60));
      for (let i = 0; i < 3; i++) expect(accessOf(yield* credential("openai"))).toBeDefined();
      expect(fake.renewed).toBe(1);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });

  it.live("never runs a job on the API key in place of the login the workspace chose", () => {
    const fake = new FakeProviders();
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.set(W, apiKeySecret("openai"), "sk-openai");
      // The renewal is refused: an error that says to sign in again, never the key.
      const l = login(fake, now() + 60);
      fake.refreshable.delete(l.refresh_token);
      yield* store(l);
      const failed = yield* Effect.flip(credential("openai"));
      expect(failed.message).toBe(
        "the workspace's ChatGPT login could not be renewed: sign in again in the dashboard settings",
      );
      expect(failed.message).not.toContain("PLANTED");
      // An expired login within its cooldown: the same.
      yield* store({ ...login(fake, now() - 10, 3), renewed_at: now() } as StoredLogin);
      expect((yield* Effect.flip(credential("openai")))._tag).toBe("CredentialsFailed");
    }).pipe(Effect.provide(world(fake), { local: true }));
  });

  it.live(
    "a login just signed in with less than FRESH_FOR left is renewed once and handed out",
    () => {
      const fake = new FakeProviders();
      return Effect.gen(function* () {
        yield* store(login(fake, now() + FRESH_FOR_SECS - 120));
        const first = accessOf(yield* credential("openai"));
        expect(first).toBeDefined();
        expect(accessOf(yield* credential("openai"))).toBe(first);
        expect(fake.renewed).toBe(1);
      }).pipe(Effect.provide(world(fake), { local: true }));
    },
  );

  it.live(
    "a login signed in again during a renewal, about to expire, is renewed in its turn",
    () => {
      const fake = new FakeProviders();
      return Effect.gen(function* () {
        const vault = yield* Vault;
        yield* store(login(fake, now() + 60));
        const soon = login(fake, now() + 120, 9);
        let once = true;
        fake.beforeAnswer = () => {
          if (!once) return Effect.void;
          once = false;
          return Effect.orDie(store(soon)).pipe(Effect.provideService(Vault, vault));
        };
        const got = accessOf(yield* credential("openai"));
        expect(got).toBeDefined();
        expect(got).not.toBe(soon.access_token);
        expect(fake.renewed).toBe(2);
      }).pipe(Effect.provide(world(fake), { local: true }));
    },
  );
});

describe("differs from the Rust on purpose", () => {
  it.live("a login signed in again while it renewed is kept, not written over", () => {
    const fake = new FakeProviders();
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* store(login(fake, now() + 60));
      const again = login(fake, now() + FRESH_FOR_SECS + 3_600, 9);
      // The user signs in again as the renewal is on its way.
      fake.beforeAnswer = () =>
        Effect.orDie(store(again)).pipe(Effect.provideService(Vault, vault));
      expect(accessOf(yield* credential("openai"))).toBe(again.access_token);
      expect(Option.getOrThrow(yield* stored).access_token).toBe(again.access_token);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });

  it.live("a login removed while it renewed stays removed: the key is used", () => {
    const fake = new FakeProviders();
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.set(W, apiKeySecret("openai"), "sk-openai");
      yield* store(login(fake, now() + 60));
      fake.beforeAnswer = () => Effect.orDie(vault.delete(W, CHATGPT_LOGIN));
      expect(keyOf(yield* credential("openai"))).toBe("sk-openai");
      expect(Option.isNone(yield* stored)).toBe(true);
    }).pipe(Effect.provide(world(fake), { local: true }));
  });
});
