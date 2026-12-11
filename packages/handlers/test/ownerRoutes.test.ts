// The owner rule's list stays complete: every route of `RoutesApi` that changes something is
// placed, by its path and what its tool says it does, in exactly one of the lists below, each
// with its reason. A route added that writes across a workspace and is in none fails here; one
// in `WRITES` runs the rule in the owner walk. And GitHub is asked at each write, for that write.
import { describe, expect, it } from "@effect/vitest";
import { routesOf } from "@mergeloop/api";
import { RoutesApi } from "@mergeloop/api/routes";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { workspace } from "../src/common.ts";
import { GROUPS, OWNER_ONLY, Owners, Stripe, WRITES } from "../src/index.ts";
import {
  githubAs,
  isOwnerRead,
  OWNER_ROUTES,
  type OwnerKind,
  ownerStep,
  sameAnswer,
} from "./ownerWalk.ts";
import { app, type Call, req, session } from "./support.ts";

/** Routes that change a workspace as a whole but are not ported here: 501 to everyone. */
const NOT_PORTED: Readonly<Record<string, string>> = {
  "builds.setBuildSettings":
    "turns the build lane on or off for the whole workspace: the owner rule's once the builds group is ported",
};

/** Routes on one repo: their own rule (`repoAdmin`, `repoAdminNow`, push or the PR's author). */
/**
 * Writes on one repo or one PR, by name, each with its own rule: listed one by one, so a route
 * under a repo's path that changes the workspace is not taken for one of them.
 */
const ONE_REPO: Readonly<Record<string, string>> = {
  "repos.setRepo": "the repo's switch: `repoAdminNow`, admin on it as GitHub says now",
  "pulls.queuePull": "one PR into the queue: triage on its repo",
  "pulls.dequeuePull": "one PR out of the queue: triage on its repo",
  "settings.proposeRepoConfig": "a PR on the repo: push on it",
  "settings.updateRepoSkill": "a PR on the repo: push on it",
  "settings.updateRepo": "PRs on the repo: push on it",
  "agentReview.retryAgentReview": "one PR's review again: its author",
};

/** Writes under a workspace left out on purpose, each with why. */
const NEAR_MISSES: Readonly<Record<string, string>> = {
  "builds.claimBuild":
    "a daemon claims one issue's task to build: work on one repo's issue, not the workspace's settings, and not ported",
  "builds.heartbeatBuild": "the daemon holding a build says it still works on it: its own claim",
  "builds.releaseBuild": "the daemon holding a build gives it back: its own claim",
  "builds.mintBuildToken": "a token for the one repo of the build the daemon holds",
  "builds.openBuildPr": "a PR on the one repo of the build the daemon holds",
  "builds.reportBuild": "the daemon's report of its own build",
};

/** Writes that name no workspace: a session, a client, the App's setup, a delivery. */
const NO_WORKSPACE = /^\/(auth|oauth|api\/setup|webhooks|mcp|api\/dev)\b/;

const rows = routesOf(RoutesApi).map((r) => ({
  key: `${r.group}.${r.endpoint.identifier}`,
  path: r.endpoint.path,
  method: r.endpoint.method,
  effect: Option.match(r.agent, {
    onNone: () => "none",
    onSome: (a) => (a._tag === "Tool" ? a.effect : "exempt"),
  }),
}));

type Row = {
  readonly key: string;
  readonly path: string;
  readonly method: string;
  readonly effect: string;
};

/** The routes of `table` that change something and are placed in no list, or in two. */
const unplacedOf = (table: ReadonlyArray<Row>): Array<string> => {
  const unplaced: Array<string> = [];
  for (const r of table) {
    // A method that is no read changes something, whatever its tag says; so does a GET whose
    // tag says it does, anywhere; and a GET under a workspace, unless it says it reads. A GET
    // elsewhere with no tool is a page or a callback of no workspace's.
    const changes =
      r.method !== "GET" ||
      r.effect === "writes" ||
      r.effect === "destroys" ||
      (r.path.startsWith("/api/w/") && r.effect !== "reads");
    if (!changes) continue;
    const placed = [
      r.key in WRITES,
      r.key in NOT_PORTED,
      r.key in NEAR_MISSES,
      r.key in ONE_REPO,
      NO_WORKSPACE.test(r.path),
    ].filter(Boolean).length;
    if (placed !== 1) unplaced.push(`${r.key} ${r.method} ${r.path}: placed ${placed} times`);
  }
  return unplaced;
};

describe("the owner rule's list", () => {
  it("places every route that changes something, once, with its reason", () => {
    expect(unplacedOf(rows)).toEqual([]);
  });

  it("a route under a repo's path, or a GET outside a workspace's, is no exemption", () => {
    const added = [
      {
        key: "settings.setWorkspaceDefaults",
        path: "/api/w/:id/repos/:owner/:name/workspace-defaults",
        method: "PUT",
        effect: "writes",
      },
      { key: "v1.reset", path: "/api/v1/workspaces/:id/reset", method: "GET", effect: "destroys" },
    ];
    expect(unplacedOf(added)).toEqual([
      "settings.setWorkspaceDefaults PUT /api/w/:id/repos/:owner/:name/workspace-defaults: placed 0 times",
      "v1.reset GET /api/v1/workspaces/:id/reset: placed 0 times",
    ]);
  });

  it("a route added that changes a workspace fails, whatever its tag says", () => {
    for (const effect of ["reads", "writes", "destroys"]) {
      const added = {
        key: "settings.setLabels",
        path: "/api/w/:id/settings/labels",
        method: "PUT",
        effect,
      };
      expect(unplacedOf([...rows, added]), effect).toEqual([
        "settings.setLabels PUT /api/w/:id/settings/labels: placed 0 times",
      ]);
    }
    const get = {
      key: "settings.purge",
      path: "/api/w/:id/settings/purge",
      method: "GET",
      effect: "destroys",
    };
    expect(unplacedOf([get])).toEqual([
      "settings.purge GET /api/w/:id/settings/purge: placed 0 times",
    ]);
  });

  it("every route of WRITES is a route, in a group ported here, and walked", () => {
    for (const key of Object.keys(WRITES)) {
      const r = rows.find((x) => x.key === key);
      expect(r, key).toBeDefined();
      expect((GROUPS as ReadonlyArray<string>).includes(key.split(".")[0] ?? ""), key).toBe(true);
    }
    expect(OWNER_ROUTES.length).toBe(Object.keys(WRITES).length);
  });

  it("a route not ported stays out of this package's groups: ported, it joins WRITES", () => {
    for (const key of Object.keys(NOT_PORTED)) {
      expect(
        rows.some((x) => x.key === key),
        key,
      ).toBe(true);
      expect((GROUPS as ReadonlyArray<string>).includes(key.split(".")[0] ?? ""), key).toBe(false);
    }
  });

  it("no GET under a workspace is a write: each says it reads", () => {
    const writingGets = rows.filter(
      (r) => r.method === "GET" && r.path.startsWith("/api/w/") && r.effect !== "reads",
    );
    expect(writingGets).toEqual([]);
  });
});

describe("GitHub decides at each write", () => {
  const COOKIE = "PLANTED0owner0session0token0f6";
  const headers = { cookie: `mp_session=${COOKIE}`, origin: "http://localhost:8080" };
  const remove = req("DELETE", "/api/w/1/settings/api-keys/openai", { headers });

  /** A world whose GitHub answers as `kinds[n]` for its `n`th request. */
  const turning = (kinds: ReadonlyArray<OwnerKind>) => {
    let n = 0;
    const calls: Array<Call> = [];
    const a = app({
      github: (call) => {
        calls.push(call);
        if (call.path === "/user/installations?per_page=100&page=1") n++;
        return githubAs(kinds[Math.min(n, kinds.length) - 1] ?? "owner")(call);
      },
    });
    return { a, calls };
  };

  it.effect("an owner demoted between two writes: the second is refused", () => {
    const { a, calls } = turning(["owner", "member"]);
    return a.run(
      Effect.gen(function* () {
        yield* session(COOKIE);
        expect((yield* a.fetch(remove)).status).toBe(200);
        const second = yield* a.fetch(remove);
        expect([second.status, second.text]).toEqual([403, OWNER_ONLY]);
        // Each write asked both questions: nothing kept from the first.
        expect(calls.filter(isOwnerRead).map((c) => c.path)).toEqual([
          "/user/installations?per_page=100&page=1",
          "/user/memberships/orgs/o",
          "/user/installations?per_page=100&page=1",
          "/user/memberships/orgs/o",
        ]);
      }),
    );
  });

  it.effect("approval given between two writes: the member's second is refused", () => {
    const { a } = turning(["unapprovedMember", "member"]);
    return a.run(
      Effect.gen(function* () {
        yield* session(COOKIE);
        expect((yield* a.fetch(remove)).status).toBe(200);
        expect((yield* a.fetch(remove)).status).toBe(403);
      }),
    );
  });

  it.effect("approval taken away by GitHub: the member writes again, as before the rule", () => {
    const { a } = turning(["member", "unapprovedMember"]);
    return a.run(
      Effect.gen(function* () {
        yield* session(COOKIE);
        expect((yield* a.fetch(remove)).status).toBe(403);
        expect((yield* a.fetch(remove)).status).toBe(200);
      }),
    );
  });

  it.effect("a token GitHub no longer takes, asked for the membership: sign in again", () => {
    const a = app({
      github: (call) =>
        call.path === "/user/memberships/orgs/o" ? [401, "", "{}"] : githubAs("owner")(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* session(COOKIE);
        const r = yield* a.fetch(remove);
        expect([r.status, r.text]).toEqual([401, "Sign in again first."]);
      }),
    );
  });
});

describe("billing off, Stripe's budget, and what a route checks first", () => {
  const route = (endpoint: string) => {
    const r = OWNER_ROUTES.find((x) => x.endpoint === endpoint);
    if (r === undefined) throw new Error(endpoint);
    return r;
  };

  for (const endpoint of ["checkout", "portal", "freeSeat"]) {
    it.effect(`${endpoint}, billing off: 404 billing is off, GitHub not asked`, () =>
      Effect.gen(function* () {
        for (const kind of ["member", "owner", "installationDown"] as const) {
          const step = yield* ownerStep(route(endpoint), kind, { stripe: Stripe.off });
          expect([kind, step.answer.status, step.answer.text]).toEqual([
            kind,
            404,
            "billing is off",
          ]);
          expect(step.github.filter(isOwnerRead)).toEqual([]);
        }
        // One who cannot see the workspace is answered as the workspace check answers them, not
        // told billing is off: each status and sentence as it stands, not as a baseline gives it.
        for (const [as, status, text] of [
          ["none", 401, "sign in first"],
          ["setup", 401, "sign in first"],
          ["other", 404, "no such workspace"],
          ["token", 403, undefined],
        ] as const) {
          const now = yield* ownerStep(route(endpoint), "member", { stripe: Stripe.off }, as);
          expect([as, now.answer.status]).toEqual([as, status]);
          if (text !== undefined) expect(now.answer.text).toBe(text);
          else expect(now.answer.text).toContain("needs a MergeLoop sign-in");
          expect(now.github.filter(isOwnerRead)).toEqual([]);
        }
      }),
    );
  }

  for (const endpoint of ["checkout", "portal"]) {
    it.effect(`${endpoint}: GitHub's time before the rule's answer is not Stripe's`, () =>
      Effect.gen(function* () {
        // The rule answering after 26 seconds, past Stripe's own 25.
        const slow = Layer.succeed(
          Owners,
          Owners.of({
            write: (raw) =>
              Effect.flatMap(workspace(raw), (id) => Effect.as(Effect.sleep("26 seconds"), id)),
          }),
        );
        const before = yield* ownerStep(route(endpoint), undefined);
        const step = yield* ownerStep(route(endpoint), "unapprovedMember", { owners: slow });
        expect(sameAnswer(step.answer, before.answer)).toBeUndefined();
        expect(step.stripe).toBe(before.stripe);
      }),
    );
  }

  it.effect("set_api_key: the rule before the provider's name or the key is read", () =>
    Effect.gen(function* () {
      const bogus = {
        ...route("setApiKey"),
        path: "/api/w/1/settings/api-keys/bogus",
        body: { type: "application/json", text: '{"value":""}' },
      };
      const member = yield* ownerStep(bogus, "member");
      expect([member.answer.status, member.answer.text]).toEqual([403, OWNER_ONLY]);
      const other = yield* ownerStep(bogus, "member", {}, "other");
      expect([other.answer.status, other.answer.text]).toEqual([404, "no such workspace"]);
    }),
  );
});
