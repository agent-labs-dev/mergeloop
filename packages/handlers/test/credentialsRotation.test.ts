// Rotating the vault's encryption must not discard a spent refresh token's replacement.
import { expect, it } from "@effect/vitest";
import { CHATGPT_LOGIN, makeInMemorySecretRows, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ModelCredentials, Renewals } from "../src/ModelCredentials.ts";
import { ModelProviders, type StoredLogin } from "../src/Providers.ts";
import { FakeProviders } from "./fakeProviders.ts";
import { jwt } from "./fixtures/providers/cases.ts";

const W = Scope.installation(7);
const OLD = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const NEW = "HwECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

it.live("a vault rotation during renewal keeps the renewed login usable", () => {
  const rows = makeInMemorySecretRows();
  const fake = new FakeProviders();
  const vaultLayer = (keys: string) =>
    Vault.layerFromKeys(Redacted.make(keys)).pipe(Layer.provide(rows.layer));
  const world = ModelCredentials.layer.pipe(
    Layer.provideMerge(vaultLayer(`${NEW}, ${OLD}`)),
    Layer.provide(Renewals.memory),
    Layer.provide(
      ModelProviders.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client))),
    ),
  );
  return Effect.gen(function* () {
    const expires = Math.floor(Date.now() / 1000) + 60;
    const login: StoredLogin = {
      access_token: jwt({ exp: expires }),
      refresh_token: "rt_rotation_test",
      account_id: "acct",
      email: null,
      expires_at: expires,
    };
    fake.refreshable.add(login.refresh_token);
    yield* Effect.flatMap(Vault, (v) =>
      v.setWithHint(W, CHATGPT_LOGIN, JSON.stringify(login), login.account_id),
    ).pipe(Effect.provide(vaultLayer(OLD)));

    yield* Effect.gen(function* () {
      const vault = yield* Vault;
      let rotate = true;
      fake.beforeAnswer = () => {
        if (!rotate) return Effect.void;
        rotate = false;
        // This changes only the encryption and CAS version, not the login's contents.
        return vault.rotateSweep(10).pipe(
          Effect.tap((result) => Effect.sync(() => expect(result.rotated).toBe(1))),
          Effect.asVoid,
          Effect.orDie,
        );
      };
      const credentials = yield* ModelCredentials;
      const got = Option.getOrThrow(yield* credentials.credential(W, "openai"));
      expect(got.kind).toBe("chatgpt");
      expect(fake.renewed).toBe(1);
      const again = Option.getOrThrow(yield* credentials.credential(W, "openai"));
      expect(again).toEqual(got);
      const stored = Option.getOrThrow(yield* vault.get(W, CHATGPT_LOGIN));
      const after = JSON.parse(Redacted.value(stored.value)) as StoredLogin;
      expect(after.refresh_token).not.toBe(login.refresh_token);
      expect(fake.refreshable.has(after.refresh_token)).toBe(true);
    }).pipe(Effect.provide(world, { local: true }));
  });
});

// The other side of the same rule: a row sealed again and then signed in over is the user's.
it.live("a login signed in again after a rotation during renewal is kept, not written over", () => {
  const rows = makeInMemorySecretRows();
  const fake = new FakeProviders();
  const vaultLayer = (keys: string) =>
    Vault.layerFromKeys(Redacted.make(keys)).pipe(Layer.provide(rows.layer));
  const world = ModelCredentials.layer.pipe(
    Layer.provideMerge(vaultLayer(`${NEW}, ${OLD}`)),
    Layer.provide(Renewals.memory),
    Layer.provide(
      ModelProviders.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client))),
    ),
  );
  return Effect.gen(function* () {
    const now = Math.floor(Date.now() / 1000);
    const login: StoredLogin = {
      access_token: jwt({ exp: now + 60 }),
      refresh_token: "rt_rotation_test",
      account_id: "acct",
      email: null,
      expires_at: now + 60,
    };
    const again: StoredLogin = {
      access_token: jwt({ exp: now + 4 * 60 * 60 }),
      refresh_token: "rt_signed_in_again",
      account_id: "acct",
      email: null,
      expires_at: now + 4 * 60 * 60,
    };
    fake.refreshable.add(login.refresh_token);
    yield* Effect.flatMap(Vault, (v) =>
      v.setWithHint(W, CHATGPT_LOGIN, JSON.stringify(login), login.account_id),
    ).pipe(Effect.provide(vaultLayer(OLD)));

    yield* Effect.gen(function* () {
      const vault = yield* Vault;
      let once = true;
      fake.beforeAnswer = () => {
        if (!once) return Effect.void;
        once = false;
        return vault
          .rotateSweep(10)
          .pipe(
            Effect.andThen(
              vault.setWithHint(W, CHATGPT_LOGIN, JSON.stringify(again), again.account_id),
            ),
            Effect.asVoid,
            Effect.orDie,
          );
      };
      const credentials = yield* ModelCredentials;
      const got = Option.getOrThrow(yield* credentials.credential(W, "openai"));
      expect(got.kind === "chatgpt" && Redacted.value(got.accessToken)).toBe(again.access_token);
      expect(fake.renewed).toBe(1);
      const stored = Option.getOrThrow(yield* vault.get(W, CHATGPT_LOGIN));
      expect((JSON.parse(Redacted.value(stored.value)) as StoredLogin).refresh_token).toBe(
        again.refresh_token,
      );
    }).pipe(Effect.provide(world, { local: true }));
  });
});
