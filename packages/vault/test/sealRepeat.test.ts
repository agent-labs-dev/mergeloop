import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeInMemorySecretRows, Vault } from "../src/index.ts";

it.effect("draws a fresh nonce each time a Vault.seal effect executes", () =>
  Effect.gen(function* () {
    const vault = yield* Vault;
    const sealToken = vault.seal("session/repeated", "ghu_token");
    const first = yield* sealToken;
    const second = yield* sealToken;
    expect(second.nonce).not.toEqual(first.nonce);
  }).pipe(
    Effect.provide(
      Vault.layerFromKeys("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=").pipe(
        Layer.provide(makeInMemorySecretRows().layer),
      ),
    ),
  ),
);
