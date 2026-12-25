import { describe, expect, it } from "@effect/vitest";
import { ModelCredentials } from "@mergeloop/handlers";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { FakeProviders } from "../../../packages/handlers/test/fakeProviders.ts";
import { jwt } from "../../../packages/handlers/test/fixtures/providers/cases.ts";
import { LoginWriter, modelCredentials, writerCredentials } from "../src/SandboxServices.ts";
import { writersOver } from "./loginWriters.ts";

const KEYS = Vault.layerFromKeys(
  Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
).pipe(Layer.provide(SecretRows.memory()));

describe("the renewal writer's cooldown", () => {
  it.effect("retries an expired short-lived login once the cooldown ends", () => {
    const fake = new FakeProviders();
    fake.refreshable.add("rt_short");
    fake.renewedExp = 300;
    const scope = Scope.installation(7);
    return Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const vault = yield* Vault;
      yield* vault.setWithHint(
        scope,
        CHATGPT_LOGIN,
        JSON.stringify({
          access_token: jwt({
            exp: 60,
            "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
          }),
          refresh_token: "rt_short",
          account_id: "acct",
          email: null,
          expires_at: 60,
        }),
        "acct",
      );
      const writerContext = yield* Layer.build(
        writerCredentials.pipe(
          Layer.provideMerge(Layer.succeed(Vault, vault)),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
        ),
      );
      const context = yield* Layer.build(
        modelCredentials.pipe(
          Layer.provide(Layer.succeed(Vault, vault)),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client)),
          Layer.provide(Layer.succeed(LoginWriter, writersOver(writerContext))),
        ),
      );
      const ask = Effect.gen(function* () {
        return yield* (yield* ModelCredentials).credential(scope, "openai");
      }).pipe(Effect.provide(context));
      yield* ask;
      expect(fake.renewed).toBe(1);
      yield* TestClock.setTime(301_000);
      expect((yield* Effect.exit(ask))._tag).toBe("Failure");
      // The refresh token is still usable; only the temporary cooldown prevented renewal.
      yield* TestClock.setTime(601_000);
      fake.renewedExp = 3_600;
      const afterCooldown = yield* Effect.exit(ask);
      expect(afterCooldown._tag).toBe("Success");
      expect(fake.renewed).toBe(2);
    }).pipe(Effect.provide(KEYS), Effect.scoped);
  });
});
