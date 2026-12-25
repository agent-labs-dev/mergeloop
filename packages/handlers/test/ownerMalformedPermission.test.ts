import { describe, expect, it } from "@effect/vitest";
import { apiKeySecret, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { githubAs } from "./ownerWalk.ts";
import { app, installationJson, req, session } from "./support.ts";

describe("unreadable installation permissions", () => {
  it.effect("an explicit null members permission fails closed before a workspace write", () => {
    // Planted wherever the rule reads the installation: as the App, and in the caller's listing.
    const planted = { ...installationJson(1), permissions: { metadata: "read", members: null } };
    const a = app({
      github: (call) =>
        call.path === "/app/installations/1"
          ? [200, "", JSON.stringify(planted)]
          : call.path.startsWith("/user/installations?")
            ? [200, "", JSON.stringify({ total_count: 1, installations: [planted] })]
            : githubAs("member")(call),
    });
    return a.run(
      Effect.gen(function* () {
        const cookie = "PLANTED0null0permission0session0f6";
        yield* session(cookie);
        const vault = yield* Vault;
        const scope = Scope.installation(1);
        const key = apiKeySecret("openai");
        yield* vault.set(scope, key, Redacted.make("PLANTED0model0key"));
        const response = yield* a.fetch(
          req("DELETE", "/api/w/1/settings/api-keys/openai", {
            headers: { cookie: `mp_session=${cookie}`, origin: "http://localhost:8080" },
          }),
        );
        expect([response.status, Option.isSome(yield* vault.get(scope, key))]).toEqual([502, true]);
        expect(response.text).toBe(
          "GitHub failed while MergeLoop checked who may change this workspace.",
        );
      }),
    );
  });
});
