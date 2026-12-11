// The owner rule got subtly wrong (`fixtures/ownerPorts.ts`): the owner walk rejects each, for the
// kind of caller its mistake lets through or turns away.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { OWNER_ONLY } from "../src/index.ts";
import {
  alwaysInstallationOne,
  approvalFromARow,
  cachesTheUserId,
  failureIsNotOwner,
  failureIsOwner,
  failureIsUnapproved,
  fromTheSession,
  loginNotId,
  opensTheTokenFirst,
  orgByAnOldName,
  pendingAccepted,
  personalWaitsOnApproval,
  ruleAfterTheWrite,
  ssoAsNotOwner,
} from "./fixtures/ownerPorts.ts";
import { githubAs, OWNER_ROUTES, type OwnerKind, ownerBreaches, ownerStep } from "./ownerWalk.ts";
import {
  type AppOptions,
  app,
  type Call,
  installationJson,
  req,
  type Scripted,
  session,
} from "./support.ts";

const LONG = { timeout: 300_000 };

/** The owner walk's breaches of `route` as each of `kinds`, over `options`. */
const breaches = (endpoint: string, kinds: ReadonlyArray<OwnerKind>, options: AppOptions) =>
  Effect.gen(function* () {
    const route = OWNER_ROUTES.find((r) => r.endpoint === endpoint);
    if (route === undefined) throw new Error(`no route ${endpoint}`);
    const baseline = yield* ownerStep(route, undefined);
    const out: Array<string> = [];
    for (const kind of kinds) {
      const step = yield* ownerStep(route, kind, options);
      out.push(...ownerBreaches(step, baseline).map((b) => `${kind}: ${b}`));
    }
    return out;
  });

const some = (found: ReadonlyArray<string>, prefix: string) =>
  expect(
    found.filter((b) => b.startsWith(prefix)),
    found.join("\n"),
  ).not.toEqual([]);

describe("the owner rule got subtly wrong", () => {
  it.effect(
    "the rule read from the session: a member writes",
    () =>
      Effect.gen(function* () {
        const found = yield* breaches("setApiKey", ["member", "personalOther"], {
          owners: fromTheSession,
        });
        some(found, "member: answered 200");
        some(found, "personalOther: answered 200");
      }),
    LONG,
  );

  it.effect(
    "the rule after the write: a member's key is stored, then refused",
    () =>
      Effect.gen(function* () {
        const found = yield* breaches("setApiKey", ["member"], {
          ports: { settings: ruleAfterTheWrite },
        });
        some(found, "member: changed a row");
        some(found, "member: asked a model provider");
      }),
    LONG,
  );

  it.effect(
    "a personal account's login compared, not its id",
    () =>
      Effect.gen(function* () {
        const found = yield* breaches("setRepoDefaults", ["personalSelf", "personalOther"], {
          owners: loginNotId,
        });
        some(found, 'personalSelf: answered {"status":403');
        some(found, "personalOther: answered 200");
      }),
    LONG,
  );

  it.effect(
    "a pending invitation taken as an owner",
    () =>
      Effect.gen(function* () {
        some(
          yield* breaches("setReviewSettings", ["pending"], { owners: pendingAccepted }),
          "pending: answered 200",
        );
      }),
    LONG,
  );

  it.effect(
    "GitHub failing read as not an owner: 403, where it is 502",
    () =>
      Effect.gen(function* () {
        const found = yield* breaches("deleteApiKey", ["membershipDown", "membershipRateLimited"], {
          owners: failureIsNotOwner,
        });
        some(found, "membershipDown: answered 403");
        some(found, "membershipRateLimited: answered 403");
      }),
    LONG,
  );

  it.effect(
    "GitHub failing read as an owner: the write goes on",
    () =>
      Effect.gen(function* () {
        const found = yield* breaches("checkout", ["membershipDown", "userDown"], {
          owners: failureIsOwner,
        });
        some(found, "membershipDown: answered 200");
        some(found, "userDown: answered 200");
      }),
    LONG,
  );

  it.effect(
    "the installation's read failing taken as not approved",
    () =>
      Effect.gen(function* () {
        const found = yield* breaches(
          "startChatgptLogin",
          ["installationDown", "installationGarbled", "installationRateLimited"],
          { owners: failureIsUnapproved },
        );
        some(found, "installationDown: answered 200");
        some(found, "installationGarbled: answered 200");
        some(found, "installationRateLimited: answered 200");
      }),
    LONG,
  );

  it.effect(
    "approval read from a stored row: a member of an approved installation writes",
    () =>
      Effect.gen(function* () {
        some(
          yield* breaches("freeSeat", ["member"], { owners: approvalFromARow }),
          "member: answered 200",
        );
      }),
    LONG,
  );
  it.effect(
    "a personal account's rule waiting on a permission it can never hold: a collaborator writes",
    () =>
      Effect.gen(function* () {
        some(
          yield* breaches("setApiKey", ["personalOther"], { owners: personalWaitsOnApproval }),
          "personalOther: answered 200",
        );
      }),
    LONG,
  );

  it.effect(
    "the organization asked by an old name: its owner, renamed, is refused",
    () =>
      Effect.gen(function* () {
        some(
          yield* breaches("setRepoDefaults", ["renamedOwner"], { owners: orgByAnOldName }),
          'renamedOwner: answered {"status":403',
        );
      }),
    LONG,
  );

  it.effect(
    "SAML read as not an owner: an owner told they are not one",
    () =>
      Effect.gen(function* () {
        some(
          yield* breaches("deleteApiKey", ["sso"], { owners: ssoAsNotOwner }),
          `sso: answered 403 ${OWNER_ONLY}`,
        );
      }),
    LONG,
  );

  it.effect(
    "the token opened first and /user's 403 a refusal",
    () =>
      Effect.gen(function* () {
        some(
          yield* breaches("deleteApiKey", ["userForbidden"], { owners: opensTheTokenFirst }),
          "userForbidden: answered 403",
        );
        // A session holding no GitHub token, even on an organization not yet approved: the rule
        // asks every question with the caller's own token, so it has none to ask with.
        const write = (owners: AppOptions["owners"]) => {
          const a = app({ github: githubAs("unapprovedMember"), ...(owners ? { owners } : {}) });
          return a.run(
            Effect.gen(function* () {
              yield* session(COOKIE, { github: null });
              const r = yield* a.fetch(remove(1));
              return [r.status, r.text];
            }),
          );
        };
        expect(yield* write(undefined)).toEqual([401, "Sign in again first."]);
      }),
    LONG,
  );

  it.effect(
    "the rule asked of installation 1 whatever the request names: a member of 2 writes",
    () =>
      Effect.gen(function* () {
        const answer = (owners: AppOptions["owners"]) => {
          const a = app({ github: twoWorkspaces, ...(owners ? { owners } : {}) });
          return a.run(
            Effect.gen(function* () {
              yield* session(COOKIE, { installations: [1, 2] });
              const r = yield* a.fetch(remove(2));
              return [r.status, r.text];
            }),
          );
        };
        expect(yield* answer(undefined)).toEqual([403, OWNER_ONLY]);
        expect((yield* answer(alwaysInstallationOne))[0]).toBe(200);
      }),
  );

  it.effect("the caller's id kept across writes: a token GitHub stopped taking still writes", () =>
    Effect.gen(function* () {
      const twice = (owners: AppOptions["owners"]) => {
        let users = 0;
        const a = app({
          github: (call) => {
            if (call.path === "/user") users++;
            return call.path === "/user" && users > 1
              ? [401, "", "{}"]
              : githubAs("personalSelf")(call);
          },
          ...(owners ? { owners } : {}),
        });
        return a.run(
          Effect.gen(function* () {
            yield* session(COOKIE);
            return [(yield* a.fetch(remove(1))).status, (yield* a.fetch(remove(1))).status];
          }),
        );
      };
      expect(yield* twice(undefined)).toEqual([200, 401]);
      expect(yield* twice(cachesTheUserId)).toEqual([200, 200]);
    }),
  );
});

const COOKIE = "PLANTED0fixture0session0token0g7";
const remove = (id: number) =>
  req("DELETE", `/api/w/${id}/settings/api-keys/openai`, {
    headers: { cookie: `mp_session=${COOKIE}`, origin: "http://localhost:8080" },
  });

/** Two organizations that approved: the caller owns `o` (1) and is a member of `o2` (2). */
const twoWorkspaces = (call: Call): Scripted => {
  if (call.method === "GET" && call.path === "/user/installations?per_page=100&page=1") {
    return [
      200,
      "",
      JSON.stringify({
        total_count: 2,
        installations: [
          installationJson(1, { members: "read" }),
          installationJson(2, { members: "read", login: "o2" }),
        ],
      }),
    ];
  }
  if (call.method === "GET" && call.path === "/user/memberships/orgs/o2") {
    return [
      200,
      "",
      JSON.stringify({ state: "active", role: "member", organization: { login: "o2", id: 7002 } }),
    ];
  }
  return githubAs("owner")(call);
};
