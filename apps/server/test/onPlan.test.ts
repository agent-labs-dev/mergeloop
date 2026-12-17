// Whether a job's agent runs on the workspace's ChatGPT login (`onPlanOf`), as the vault keeps
// the workspace's credentials: the queue's adapter asks it as a job starts.
import { describe, expect, it } from "@effect/vitest";
import { apiKeySecret, CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { onPlanOf } from "../src/QueueEnv.ts";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const vault = Vault.layerFromKeys(Redacted.make(KEY)).pipe(Layer.provide(SecretRows.memory()));

describe("the adapter's onPlan, from the vault", () => {
  it.effect("is the workspace's ChatGPT login for OpenAI's models, its own, never an API key", () =>
    Effect.gen(function* () {
      const v = yield* Vault;
      const plan = onPlanOf(v, 1);
      expect(yield* plan("openai")).toBe(false);
      yield* v.set(Scope.installation(1), apiKeySecret("openai"), "sk-openai");
      expect(yield* plan("openai")).toBe(false);
      yield* v.set(Scope.installation(1), CHATGPT_LOGIN, "{}");
      expect(yield* plan("openai")).toBe(true);
      // Another workspace's login is not this one's.
      expect(yield* onPlanOf(v, 2)("openai")).toBe(false);
    }).pipe(Effect.provide(vault)),
  );

  it.effect("is never a plan for another provider's models, a ChatGPT login stored or not", () =>
    Effect.gen(function* () {
      const v = yield* Vault;
      yield* v.set(Scope.installation(1), CHATGPT_LOGIN, "{}");
      const plan = onPlanOf(v, 1);
      expect([yield* plan("anthropic"), yield* plan("openrouter")]).toEqual([false, false]);
    }).pipe(Effect.provide(vault)),
  );
});
