// Two production Worker isolates share the vault, so they must also share the renewal writer.
//
// The first test is the review's, as it found the fault, with one change: each isolate is given the
// same writer of the workspace's renewals (`LoginWriter`), as every isolate reaches the same
// durable object per installation (`LoginRenewals.ts`). The rest hold the writer to its rules: a
// caller that hangs up mid-renewal still leaves the vault renewed; a refusal is every waiting
// caller's, written nowhere, and not asked again of the provider for the same login; an isolate
// arriving after the write reads the new token and asks nothing; two workspaces renew side by side.
import { describe, expect, it } from "@effect/vitest";
import { ModelCredentials } from "@mergeloop/handlers";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { vi } from "vitest";
import { FakeProviders } from "../../../packages/handlers/test/fakeProviders.ts";
import { jwt } from "../../../packages/handlers/test/fixtures/providers/cases.ts";
import {
  LoginWriter,
  modelCredentials,
  writerCredentials,
  writerOver,
} from "../src/SandboxServices.ts";
import { held, writersOver } from "./loginWriters.ts";

const KEYS = Vault.layerFromKeys(
  Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
).pipe(Layer.provide(SecretRows.memory()));

/** A login a minute from its expiry, renewable with `refresh`. */
const dueLogin = (refresh: string) =>
  JSON.stringify({
    access_token: jwt({
      exp: Math.floor(Date.now() / 1000) + 60,
      "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
    }),
    refresh_token: refresh,
    account_id: "acct",
    email: null,
    expires_at: Math.floor(Date.now() / 1000) + 60,
  });

/**
 * The one writer, as the object runs it, over the vault and the fake provider: how often it was
 * asked, and how many asks it ran at once at most.
 */
const writerOf = (vault: Vault["Service"], fake: FakeProviders) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      writerCredentials.pipe(
        Layer.provideMerge(Layer.succeed(Vault, vault)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
      ),
    );
    const write = writersOver(context);
    const seen = { asked: 0, now: 0, most: 0 };
    const writer = LoginWriter.of({
      renew: (scope) =>
        Effect.suspend(() => {
          seen.asked++;
          seen.now++;
          seen.most = Math.max(seen.most, seen.now);
          return write.renew(scope);
        }).pipe(Effect.ensuring(Effect.sync(() => void seen.now--))),
    });
    return { writer, seen };
  });

/** One isolate's model credentials, over the vault and the shared writer. */
const isolateOf = (vault: Vault["Service"], fake: FakeProviders, writer: LoginWriter["Service"]) =>
  Layer.build(
    modelCredentials.pipe(
      Layer.provide(Layer.succeed(Vault, vault)),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
      Layer.provide(Layer.succeed(LoginWriter, writer)),
    ),
  );

const tokenRequests = (fake: FakeProviders) =>
  fake.sent.filter((s) => s.url.endsWith("/oauth/token"));

const storedRefresh = (vault: Vault["Service"], scope: Scope) =>
  Effect.map(vault.get(scope, CHATGPT_LOGIN), (row) =>
    Option.map(
      row,
      (r) => (JSON.parse(Redacted.value(r.value)) as { refresh_token: string }).refresh_token,
    ),
  );

describe("the Sandbox's production renewal wiring", () => {
  it.live("renews a workspace's single-use refresh token once across two isolates", () => {
    const fake = new FakeProviders({ exchange: "slow" });
    const scope = Scope.installation(7);
    const refresh = "rt_sandbox_shared_login";
    fake.refreshable.add(refresh);
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(
        scope,
        CHATGPT_LOGIN,
        JSON.stringify({
          access_token: jwt({
            exp: Math.floor(Date.now() / 1000) + 60,
            "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
          }),
          refresh_token: refresh,
          account_id: "acct",
          email: null,
          expires_at: Math.floor(Date.now() / 1000) + 60,
        }),
        "acct",
      );
      // The one change to the review's test: both isolates reach the same writer.
      const { writer } = yield* writerOf(vault, fake);
      const isolate = modelCredentials.pipe(
        Layer.provide(Layer.succeed(Vault, vault)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
        Layer.provide(Layer.succeed(LoginWriter, writer)),
      );
      // Separate builds create independent isolate state over the same durable vault.
      const first = yield* Layer.build(isolate);
      const second = yield* Layer.build(isolate);
      const results = yield* Effect.all(
        [first, second].map((context) =>
          Effect.gen(function* () {
            return yield* (yield* ModelCredentials).credential(scope, "openai");
          }).pipe(Effect.provide(context), Effect.exit),
        ),
        { concurrency: "unbounded" },
      );
      expect.soft(fake.sent.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(1);
      expect.soft(results.map((result) => result._tag)).toEqual(["Success", "Success"]);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.live("leaves the vault renewed when the caller hangs up mid-renewal", () => {
    const fake = new FakeProviders({ exchange: "slow" });
    const scope = Scope.installation(7);
    fake.refreshable.add("rt_hung_up");
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(scope, CHATGPT_LOGIN, dueLogin("rt_hung_up"), "acct");
      const { writer } = yield* writerOf(vault, fake);
      const context = yield* isolateOf(vault, fake, writer);
      const call = yield* Effect.forkChild(
        Effect.gen(function* () {
          return yield* (yield* ModelCredentials).credential(scope, "openai");
        }).pipe(Effect.provide(context)),
      );
      // The provider is asked, and the caller hangs up before it answers.
      while (tokenRequests(fake).length === 0) yield* Effect.sleep("5 millis");
      yield* Fiber.interrupt(call);
      // The refresh and the write run to their end, the object's own work: the vault comes to
      // hold the renewed login, with no caller left.
      while (Option.getOrThrow(yield* storedRefresh(vault, scope)) === "rt_hung_up")
        yield* Effect.sleep("5 millis");
      expect(tokenRequests(fake)).toHaveLength(1);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.live(
    "gives every waiting caller the provider's refusal, writes nothing, and asks it no more",
    () => {
      const fake = new FakeProviders({ exchange: "slow" });
      const scope = Scope.installation(7);
      // Not renewable: the provider refuses the refresh token.
      return Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.setWithHint(scope, CHATGPT_LOGIN, dueLogin("rt_refused"), "acct");
        const { writer, seen } = yield* writerOf(vault, fake);
        const contexts = [
          yield* isolateOf(vault, fake, writer),
          yield* isolateOf(vault, fake, writer),
        ];
        const ask = (context: (typeof contexts)[number]) =>
          Effect.gen(function* () {
            return yield* (yield* ModelCredentials).credential(scope, "openai");
          }).pipe(Effect.provide(context), Effect.flip);
        const refusals = yield* Effect.all(contexts.map(ask), { concurrency: "unbounded" });
        expect(refusals.map((e) => e.message)).toEqual([
          refusals[0]?.message,
          refusals[0]?.message,
        ]);
        expect(refusals[0]?.message).toContain("sign in again");
        expect(tokenRequests(fake)).toHaveLength(1);
        expect(Option.getOrThrow(yield* storedRefresh(vault, scope))).toBe("rt_refused");
        // Asked again later, for the same login: the refusal stands, the provider not asked again.
        const again = yield* ask(contexts[0] as (typeof contexts)[number]);
        expect(again.message).toBe(refusals[0]?.message);
        expect(tokenRequests(fake)).toHaveLength(1);
        expect(seen.asked).toBe(3);
        // Signed in again: the new login is the writer's to renew.
        fake.refreshable.add("rt_signed_in_again");
        yield* vault.setWithHint(scope, CHATGPT_LOGIN, dueLogin("rt_signed_in_again"), "acct");
        const renewed = yield* Effect.gen(function* () {
          return yield* (yield* ModelCredentials).credential(scope, "openai");
        }).pipe(Effect.provide(contexts[1] as (typeof contexts)[number]));
        expect(Option.map(renewed, (c) => c.kind)).toEqual(Option.some("chatgpt"));
        expect(tokenRequests(fake)).toHaveLength(2);
      }).pipe(Effect.provide(KEYS), Effect.scoped);
    },
  );

  it.live("lets an isolate arriving after the write read the new token, asking nothing", () => {
    const fake = new FakeProviders();
    const scope = Scope.installation(7);
    fake.refreshable.add("rt_once");
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(scope, CHATGPT_LOGIN, dueLogin("rt_once"), "acct");
      const { writer, seen } = yield* writerOf(vault, fake);
      const credential = (context: Effect.Success<ReturnType<typeof isolateOf>>) =>
        Effect.gen(function* () {
          return yield* (yield* ModelCredentials).credential(scope, "openai");
        }).pipe(Effect.provide(context));
      const first = yield* credential(yield* isolateOf(vault, fake, writer));
      const later = yield* credential(yield* isolateOf(vault, fake, writer));
      expect(Option.map(later, (c) => c.kind)).toEqual(Option.map(first, (c) => c.kind));
      expect([seen.asked, tokenRequests(fake).length]).toEqual([1, 1]);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.live("renews two workspaces' logins side by side, neither waiting on the other", () => {
    const fake = new FakeProviders({ exchange: "slow" });
    fake.refreshable.add("rt_seven");
    fake.refreshable.add("rt_eight");
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(Scope.installation(7), CHATGPT_LOGIN, dueLogin("rt_seven"), "acct");
      yield* vault.setWithHint(Scope.installation(8), CHATGPT_LOGIN, dueLogin("rt_eight"), "acct");
      const { writer, seen } = yield* writerOf(vault, fake);
      const context = yield* isolateOf(vault, fake, writer);
      const started = Date.now();
      yield* Effect.all(
        [7, 8].map((id) =>
          Effect.gen(function* () {
            return yield* (yield* ModelCredentials).credential(Scope.installation(id), "openai");
          }).pipe(Effect.provide(context)),
        ),
        { concurrency: "unbounded" },
      );
      // Each refresh takes the provider a second: both in one second, side by side.
      expect(seen.most).toBe(2);
      expect(Date.now() - started).toBeLessThan(1_900);
      expect(tokenRequests(fake)).toHaveLength(2);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.live(
    "asks the writer once for the callers of one isolate that find the login due together",
    () => {
      const fake = new FakeProviders({ exchange: "slow" });
      const scope = Scope.installation(7);
      fake.refreshable.add("rt_together");
      return Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.setWithHint(scope, CHATGPT_LOGIN, dueLogin("rt_together"), "acct");
        const { writer, seen } = yield* writerOf(vault, fake);
        const context = yield* isolateOf(vault, fake, writer);
        yield* Effect.all(
          [1, 2, 3].map(() =>
            Effect.gen(function* () {
              return yield* (yield* ModelCredentials).credential(scope, "openai");
            }).pipe(Effect.provide(context)),
          ),
          { concurrency: "unbounded" },
        );
        expect([seen.asked, tokenRequests(fake).length]).toEqual([1, 1]);
      }).pipe(Effect.provide(KEYS), Effect.scoped);
    },
  );
});

describe("the writer's own work", () => {
  /** The writer's credentials over the vault and `fake`. */
  const credentialsOf = (vault: Vault["Service"], fake: FakeProviders) =>
    Layer.build(
      writerCredentials.pipe(
        Layer.provideMerge(Layer.succeed(Vault, vault)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
      ),
    );

  it.live("is not left marked running when its hand-over fails: the next call renews", () => {
    const fake = new FakeProviders();
    fake.refreshable.add("rt_launch");
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(Scope.installation(7), CHATGPT_LOGIN, dueLogin("rt_launch"), "acct");
      let failing = true;
      const write = writerOver(7, yield* credentialsOf(vault, fake), (work) =>
        failing ? Effect.die(new Error("the platform would not keep it")) : held(work),
      );
      // The hand-over fails: the caller is answered, the provider never asked.
      expect((yield* write(7))._tag).toBe("Failed");
      expect(tokenRequests(fake)).toHaveLength(0);
      // Not wedged: the next call runs its own renewal.
      failing = false;
      expect((yield* write(7))._tag).toBe("Login");
      expect(tokenRequests(fake)).toHaveLength(1);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.live("is launched though its only caller is interrupted while handing it over", () => {
    const fake = new FakeProviders();
    fake.refreshable.add("rt_cut");
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(Scope.installation(7), CHATGPT_LOGIN, dueLogin("rt_cut"), "acct");
      // A hand-over that takes a moment, during which the caller is interrupted.
      const write = writerOver(7, yield* credentialsOf(vault, fake), (work) =>
        Effect.andThen(Effect.sleep("20 millis"), held(work)),
      );
      const first = yield* Effect.forkChild(write(7));
      yield* Effect.sleep("5 millis");
      yield* Fiber.interrupt(first);
      // Not wedged: the work was launched, and the next call is answered.
      const next = yield* write(7).pipe(Effect.timeout("2 seconds"));
      expect(next._tag).toBe("Login");
      expect(tokenRequests(fake)).toHaveLength(1);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });

  it.live("keeps a refused refresh token by its digest, taken of the very login it sent", () => {
    const fake = new FakeProviders();
    // Not refreshable: the provider refuses it.
    const digested: Array<string> = [];
    const real = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
      digested.push(new TextDecoder().decode(data as Uint8Array));
      return real(algorithm, data);
    });
    return Effect.gen(function* () {
      const vault = yield* Vault;
      yield* vault.setWithHint(
        Scope.installation(7),
        CHATGPT_LOGIN,
        dueLogin("rt_refused"),
        "acct",
      );
      const write = writerOver(7, yield* credentialsOf(vault, fake), held);
      expect((yield* write(7))._tag).toBe("Refused");
      expect((yield* write(7))._tag).toBe("Refused");
      // The provider asked once; what is kept to know it again is the token's digest.
      expect(tokenRequests(fake)).toHaveLength(1);
      expect(digested).toContain("rt_refused");
    }).pipe(
      Effect.provide(KEYS),
      Effect.scoped,
      Effect.ensuring(Effect.sync(() => spy.mockRestore())),
    );
  });
});
