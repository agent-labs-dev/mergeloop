import { describe, expect, it } from "@effect/vitest";
import { apiKeySecret, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { githubAs } from "./ownerWalk.ts";
import { app, installationJson, req, session } from "./support.ts";

describe("the membership belongs to the installation's organization", () => {
  it.effect(
    "a reused organization login cannot authorize its new owner on the old workspace",
    () => {
      const calls: Array<string> = [];
      const a = app({
        github: (call) => {
          calls.push(call.path);
          // The installation, wherever the rule reads it: as the App, and in the caller's listing.
          const installation = installationJson(1, { members: "read", accountId: 7001 });
          if (call.path === "/app/installations/1") {
            return [200, "", JSON.stringify(installation)];
          }
          if (call.path.startsWith("/user/installations?")) {
            return [200, "", JSON.stringify({ total_count: 1, installations: [installation] })];
          }
          if (call.path === "/user/memberships/orgs/o") {
            // Between the two reads, organization 7001 renamed and a different organization
            // took its old login. This user owns 7999, and can still see workspace 1.
            return [
              200,
              "",
              JSON.stringify({
                state: "active",
                role: "admin",
                organization: { login: "o", id: 7999 },
              }),
            ];
          }
          return githubAs("member")(call);
        },
      });
      return a.run(
        Effect.gen(function* () {
          const cookie = "PLANTED0organization0identity0session";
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
          // From the listing on, the rule reads the installation there, not as the App.
          expect(calls.some((c) => c.startsWith("/user/installations?"))).toBe(true);
          expect(calls).toContain("/user/memberships/orgs/o");
          expect([response.status, Option.isSome(yield* vault.get(scope, key))]).toEqual([
            502,
            true,
          ]);
        }),
      );
    },
  );
});
