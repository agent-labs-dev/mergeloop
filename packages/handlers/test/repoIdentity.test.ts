import { it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { headersOf } from "./routes.ts";
import { app, req, T0 } from "./support.ts";
import { seed } from "./walk.ts";

it.effect(
  "setRepo binds the admin check to GitHub's current repository id after name reuse",
  () => {
    // Discovery still knows the former o/r as 501. GitHub now uses o/r for repo 1501,
    // and this caller administers only that replacement repository.
    const a = app({ seed: { listing: [{ id: 1501, full_name: "o/r", private: false }] } });
    a.repo.fault = (call) =>
      call.method === "GET" && call.path === "/repos/o/r"
        ? [
            200,
            "",
            JSON.stringify({
              id: 1501,
              node_id: "R_1501",
              full_name: "o/r",
              private: false,
              permissions: { pull: true, push: true, admin: true },
            }),
          ]
        : undefined;
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const w = yield* Workspaces;
        const before = yield* w.repoState(1, 501);
        expect(Option.isSome(before) && Option.isNone(before.value.enabled)).toBe(true);
        const response = yield* a.fetch(
          req("PUT", "/api/w/1/repos/o/r", {
            headers: { ...headersOf("user"), "content-type": "application/json" },
            body: JSON.stringify({ enabled: false }),
          }),
        );
        expect(response.status).toBe(204);
        const original = yield* w.repoState(1, 501);
        const replacement = yield* w.repoState(1, 1501);
        expect({
          originalEnabled: Option.getOrNull(Option.flatMap(original, (r) => r.enabled)),
          replacementEnabled: Option.getOrNull(Option.flatMap(replacement, (r) => r.enabled)),
        }).toEqual({ originalEnabled: null, replacementEnabled: false });
      }),
    );
  },
);

it.effect(
  "setRepo does not reclaim a public repository transferred to another installation",
  () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        // Cache the user's access to o/r while it is still in installation 1.
        const read = yield* a.fetch(
          req("GET", "/api/w/1/repos/o/r/config", {
            headers: headersOf("user"),
          }),
        );
        expect(read.status).toBe(200);
        const w = yield* Workspaces;
        yield* w.setHasConfig(
          2,
          {
            repoId: 501,
            name: Option.getOrThrow(RepoName.parse("o2/r")),
          },
          true,
          T0,
        );
        // GitHub redirects the old name to the public transferred repository. An unrelated
        // installation's token can read a public repository, but cannot claim it for its tenant.
        a.repo.fault = (call) => {
          if (call.method !== "GET") return undefined;
          if (call.path === "/repos/o/r")
            return [
              200,
              "",
              JSON.stringify({
                id: 501,
                node_id: "R_501",
                full_name: "o2/r",
                private: false,
                permissions: { pull: true, push: true, admin: true },
              }),
            ];
          if (call.path === "/repos/o/r/installation")
            return [
              200,
              "",
              JSON.stringify({
                id: 2,
                account: { login: "o2", type: "Organization", avatar_url: "" },
              }),
            ];
          if (call.path.startsWith("/user/installations/1/repositories")) {
            return [200, "", JSON.stringify({ total_count: 0, repositories: [] })];
          }
          return undefined;
        };
        yield* a.fetch(
          req("PUT", "/api/w/1/repos/o/r", {
            headers: { ...headersOf("user"), "content-type": "application/json" },
            body: JSON.stringify({ enabled: false }),
          }),
        );
        const current = yield* w.repoState(2, 501);
        const previous = yield* w.repoState(1, 501);
        expect({
          currentTenantHasRepo: Option.isSome(current),
          oldTenantHasRepo: Option.isSome(previous),
        }).toEqual({ currentTenantHasRepo: true, oldTenantHasRepo: false });
      }),
    );
  },
);
