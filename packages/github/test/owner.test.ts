// The owner rule's reads (`user/owner.ts`): each takes only an answer GitHub could have sent, and
// fails on anything else, which the rule answers as GitHub failing to say.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { part, refPath, segment } from "../src/http/paths.ts";
import { User } from "../src/index.ts";
import { answeredBy, type Scripted } from "./support/fake.ts";

const JWT = Effect.succeed(Redacted.make("jwt"));
const TOKEN = Redacted.make("ghu_x");

const installation = (over: Record<string, unknown> = {}) => ({
  id: 1,
  account: { login: "o", id: 7001, type: "Organization" },
  permissions: { contents: "write", metadata: "read" },
  ...over,
});

/** `f` over a client that answers every request with `answer`. */
const over = <A, E>(answer: Scripted, f: (client: HttpClient.HttpClient) => Effect.Effect<A, E>) =>
  Effect.flatMap(Effect.provide(HttpClient.HttpClient, answeredBy(() => answer).http), (client) =>
    Effect.result(f(client)),
  );

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

/** The installation's organization, as the membership names it. */
const ORG = { login: "o", id: 7001 } as const;
const ofOrg = { organization: { login: "o", id: 7001 } };

describe("the installation, as the App reads it", () => {
  it.effect("members read or write is approved; none listed is not", () =>
    Effect.gen(function* () {
      for (const [permissions, members] of [
        [{ metadata: "read" }, false],
        [{ metadata: "read", members: "read" }, true],
        [{ metadata: "read", members: "write" }, true],
        [{}, false],
      ] as const) {
        const r = yield* over(ok(installation({ permissions })), (c) =>
          User.installationAccess(c, JWT, 1),
        );
        expect(Result.isSuccess(r) && r.success.members).toBe(members);
      }
    }),
  );

  it.effect("an answer GitHub would not send fails: another id, a members value, a type", () =>
    Effect.gen(function* () {
      for (const body of [
        installation({ id: 2 }),
        installation({ permissions: { members: "admin" } }),
        installation({ permissions: { members: true } }),
        // Listed, but as nothing: not "none listed", which it would read as if `null` were absent.
        installation({ permissions: { metadata: "read", members: null } }),
        installation({ permissions: { members: "" } }),
        installation({ permissions: { members: "READ" } }),
        installation({ permissions: [] }),
        installation({ permissions: "members" }),
        installation({ account: { login: "o", id: 7001, type: "Bot" } }),
        installation({ account: { login: "", id: 7001, type: "Organization" } }),
        installation({ account: { login: "o", id: 0, type: "Organization" } }),
        installation({ permissions: null }),
      ]) {
        const r = yield* over(ok(body), (c) => User.installationAccess(c, JWT, 1));
        expect(Result.isFailure(r), JSON.stringify(body)).toBe(true);
      }
    }),
  );

  it.effect("GitHub silent past 30 seconds: it fails, and is sent once", () =>
    Effect.gen(function* () {
      let sent = 0;
      const never = HttpClient.make(() =>
        Effect.suspend(() => {
          sent++;
          return Effect.never;
        }),
      );
      const fiber = yield* Effect.forkChild(Effect.result(User.installationAccess(never, JWT, 1)));
      yield* TestClock.adjust("31 seconds");
      const r = yield* Fiber.join(fiber);
      expect([Result.isFailure(r), sent]).toEqual([true, 1]);
    }),
  );
});

describe("the caller, as their own token reads them", () => {
  it.effect("their id, only from a 2xx", () =>
    Effect.gen(function* () {
      const good = yield* over(ok({ login: "ada", id: 7001 }), (c) => User.userId(c, TOKEN));
      expect(good).toEqual(Result.succeed(7001));
      const failing = yield* over([500, "", JSON.stringify({ id: 7001 })], (c) =>
        User.userId(c, TOKEN),
      );
      expect(Result.isFailure(failing)).toBe(true);
    }),
  );

  it.effect("a membership: active or pending, with its role; 404 none; any other state fails", () =>
    Effect.gen(function* () {
      const said = (state: string, role = "admin") =>
        over(ok({ state, role, ...ofOrg }), (c) => User.orgMembership(c, TOKEN, ORG));
      expect(yield* said("active")).toEqual(
        Result.succeed({ _tag: "Member", state: "active", role: "admin" }),
      );
      expect(yield* said("pending")).toEqual(
        Result.succeed({ _tag: "Member", state: "pending", role: "admin" }),
      );
      expect(Result.isFailure(yield* said("invited"))).toBe(true);
      // Another organization's membership at this login, or none named: not this one's.
      for (const organization of [
        { login: "o", id: 7999 },
        { login: "o" },
        { login: "o", id: null },
        { login: "o", id: "7001" },
        { login: "o", id: 7001.5 },
        { login: "o", id: [7001] },
        null,
        "o",
      ]) {
        const r = yield* over(ok({ state: "active", role: "admin", organization }), (c) =>
          User.orgMembership(c, TOKEN, ORG),
        );
        expect(Result.isFailure(r), JSON.stringify(organization)).toBe(true);
      }
      const bare = yield* over(ok({ state: "active", role: "admin" }), (c) =>
        User.orgMembership(c, TOKEN, ORG),
      );
      expect(Result.isFailure(bare)).toBe(true);
      for (const role of ["member", "billing_manager"]) {
        expect(yield* said("active", role)).toEqual(
          Result.succeed({ _tag: "Member", state: "active", role }),
        );
      }
      const none = yield* over([404, "", "{}"], (c) => User.orgMembership(c, TOKEN, ORG));
      expect(none).toEqual(Result.succeed({ _tag: "None" }));
      for (const answer of [
        [500, "", JSON.stringify({ state: "active", role: "admin" })],
        ok({ state: "active" }),
        ok({ state: "active", role: 1 }),
        ok({ state: "active", role: null }),
        ok({ state: null, role: "admin" }),
        ok({ state: "active", role: "owner" }),
        ok({ state: "active", role: "" }),
        [200, "", "not json"],
      ] as const) {
        const failing = yield* over(answer as Scripted, (c) => User.orgMembership(c, TOKEN, ORG));
        expect(Result.isFailure(failing), JSON.stringify(answer)).toBe(true);
      }
    }),
  );
});

describe("each read is GitHub's own answer, one request, of a bounded size", () => {
  type Read = (c: HttpClient.HttpClient) => Effect.Effect<unknown, unknown>;
  const reads: ReadonlyArray<readonly [string, Read]> = [
    ["installationAccess", (c) => User.installationAccess(c, JWT, 1)],
    ["userId", (c) => User.userId(c, TOKEN)],
    ["orgMembership", (c) => User.orgMembership(c, TOKEN, ORG)],
  ];

  it.effect("a redirect, on GitHub's host or off it, fails: not followed", () =>
    Effect.gen(function* () {
      for (const location of [
        "https://untrusted.example/answer.json",
        "https://api.github.com/user",
        "/user",
      ]) {
        for (const [name, read] of reads) {
          const fake = answeredBy((call) =>
            call.url.startsWith("https://api.github.com/")
              ? [302, `location: ${location}\r\n`, null]
              : ok(installation()),
          );
          const r = yield* Effect.flatMap(Effect.provide(HttpClient.HttpClient, fake.http), (c) =>
            Effect.result(read(c)),
          );
          expect([name, location, Result.isFailure(r), fake.calls.length]).toEqual([
            name,
            location,
            true,
            1,
          ]);
        }
      }
    }),
  );

  it.effect("an answer past OWNER_BYTES fails, as it streams: never held whole", () =>
    Effect.gen(function* () {
      const huge = ok({
        ...installation(),
        state: "active",
        role: "admin",
        id: 1,
        padding: "x".repeat(User.OWNER_BYTES),
      });
      for (const [name, read] of reads) {
        const r = yield* over(huge, read);
        expect([name, Result.isFailure(r)]).toEqual([name, true]);
      }
      // Just under it, read.
      const fits = yield* over(
        ok({ ...installation(), padding: "x".repeat(User.OWNER_BYTES - 1000) }),
        (c) => User.installationAccess(c, JWT, 1),
      );
      expect(Result.isSuccess(fits)).toBe(true);
    }),
  );

  it.effect("/user: a 401 is the token gone, a 403 GitHub refusing, an id of 0 none", () =>
    Effect.gen(function* () {
      const tag = (answer: Scripted) =>
        Effect.map(
          over(answer, (c) => User.userId(c, TOKEN)),
          (r) => (Result.isFailure(r) ? r.failure._tag : "success"),
        );
      expect(yield* tag([401, "", "{}"])).toBe("GitHubRevoked");
      expect(yield* tag([403, "", '{"message":"Forbidden"}'])).toBe("GitHubForbidden");
      expect(yield* tag(ok({ id: 0 }))).toBe("GitHubFailed");
    }),
  );

  it.effect("the membership: SAML's 403 told apart; another 403 GitHub refusing", () =>
    Effect.gen(function* () {
      const sso = yield* over(
        [
          403,
          "x-github-sso: required; url=https://github.com/orgs/o/sso\r\n",
          '{"message":"SAML"}',
        ],
        (c) => User.orgMembership(c, TOKEN, ORG),
      );
      expect(sso).toEqual(Result.succeed({ _tag: "SsoRequired" }));
      const other = yield* over([403, "", '{"message":"Forbidden"}'], (c) =>
        User.orgMembership(c, TOKEN, ORG),
      );
      expect(Result.isFailure(other) && other.failure._tag).toBe("GitHubForbidden");
    }),
  );

  it.effect("a login is one encoded segment: an underscore taken, no name can move the path", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const fake = answeredBy((call) => {
        asked.push(call.path);
        return ok({ state: "active", role: "admin", ...ofOrg });
      });
      const client = yield* Effect.provide(HttpClient.HttpClient, fake.http);
      for (const org of ["acme_corp", "a.b", "o/../x", "o?x=1", "o#x"]) {
        yield* User.orgMembership(client, TOKEN, { login: org, id: 7001 });
      }
      expect(asked).toEqual([
        "/user/memberships/orgs/acme_corp",
        "/user/memberships/orgs/a.b",
        "/user/memberships/orgs/o%2F..%2Fx",
        "/user/memberships/orgs/o%3Fx%3D1",
        "/user/memberships/orgs/o%23x",
      ]);
      for (const org of ["", ".", ".."]) {
        const r = yield* Effect.result(User.orgMembership(client, TOKEN, { login: org, id: 7001 }));
        expect([org, Result.isFailure(r)]).toEqual([org, true]);
      }
      expect(asked.length).toBe(5);
      // The installation's account: an underscore read; a name no segment holds, not.
      const emu = yield* over(
        ok(installation({ account: { login: "acme_corp", id: 7001, type: "Organization" } })),
        (c) => User.installationAccess(c, JWT, 1),
      );
      expect(Result.isSuccess(emu) && emu.success.accountLogin).toBe("acme_corp");
      const dots = yield* over(
        ok(installation({ account: { login: "..", id: 7001, type: "Organization" } })),
        (c) => User.installationAccess(c, JWT, 1),
      );
      expect(Result.isFailure(dots)).toBe(true);
    }),
  );

  it.effect(
    "the installation: a failure with an installation's body, a members value of none",
    () =>
      Effect.gen(function* () {
        for (const answer of [
          [500, "", JSON.stringify(installation({ permissions: { members: "read" } }))],
          ok(installation({ permissions: { members: "" } })),
        ] as const) {
          const r = yield* over(answer as Scripted, (c) => User.installationAccess(c, JWT, 1));
          expect(Result.isFailure(r), JSON.stringify(answer)).toBe(true);
        }
      }),
  );
});

describe("the round's re-check", () => {
  it.effect("SAML told apart only on a 403 that says it requires it, in any case", () =>
    Effect.gen(function* () {
      const ask = (answer: Scripted) =>
        Effect.map(
          over(answer, (c) => User.orgMembership(c, TOKEN, ORG)),
          (r) => (Result.isSuccess(r) ? r.success._tag : r.failure._tag),
        );
      expect(yield* ask([403, "x-github-sso: Required; url=https://x\r\n", "{}"])).toBe(
        "SsoRequired",
      );
      expect(yield* ask([403, "x-github-sso: partial-results; organizations=99\r\n", "{}"])).toBe(
        "GitHubForbidden",
      );
      expect(
        yield* ask([
          200,
          "x-github-sso: required; url=https://x\r\n",
          JSON.stringify({ state: "active", role: "admin", ...ofOrg }),
        ]),
      ).toBe("Member");
    }),
  );

  it.effect("a name with a lone surrogate is GitHub failing, never a thrown defect", () =>
    Effect.gen(function* () {
      const lone = "o\ud800";
      const membership = yield* over(ok({ state: "active", role: "admin" }), (c) =>
        User.orgMembership(c, TOKEN, { login: lone, id: 7001 }),
      );
      expect(Result.isFailure(membership) && membership.failure._tag).toBe("GitHubFailed");
      const installed = yield* over(
        [
          200,
          "",
          '{"id":1,"account":{"login":"\\ud800","id":7001,"type":"Organization"},"permissions":{}}',
        ],
        (c) => User.installationAccess(c, JWT, 1),
      );
      expect(Result.isFailure(installed) && installed.failure._tag).toBe("GitHubFailed");
    }),
  );
});

describe("every name the client puts in a URL", () => {
  it.effect("a lone surrogate fails typed: a ref, a part, a segment", () =>
    Effect.gen(function* () {
      const lone = "topic\ud800";
      const ref = yield* Effect.result(refPath(lone));
      expect(Result.isFailure(ref) && ref.failure._tag).toBe("GitHubFailed");
      const one = yield* Effect.result(part(lone));
      expect(Result.isFailure(one) && one.failure._tag).toBe("GitHubFailed");
      expect(segment(lone)).toBeUndefined();
      expect(yield* refPath("mergeloop/config#2")).toBe("mergeloop/config%232");
      expect(yield* part("a/b")).toBe("a%2Fb");
    }),
  );
});

describe("the installation, as the user's own token lists it", () => {
  /** A listing of `total` installations, ids from 1, served 100 a page as GitHub pages them. */
  const listing = (total: number, members = true, headers = "") => {
    const fake = answeredBy((call) => {
      const page = Number(new URL(call.url).searchParams.get("page"));
      const from = (page - 1) * 100 + 1;
      const rows = [];
      for (let id = from; id < from + 100 && id <= total; id++) {
        rows.push(installation({ id, permissions: members ? { members: "read" } : {} }));
      }
      return [200, headers, JSON.stringify({ total_count: total, installations: rows })];
    });
    return fake;
  };
  /** One page, answered as `answer`. */
  const one = (answer: Scripted) => answeredBy(() => answer);
  const find = (fake: ReturnType<typeof listing>, id: number) =>
    Effect.flatMap(Effect.provide(HttpClient.HttpClient, fake.http), (c) =>
      Effect.result(User.installationOfUser(c, TOKEN, id)),
    );
  const failedAs = (r: Result.Result<User.Listed, unknown>) =>
    Result.isFailure(r) ? (r.failure as { _tag: string })._tag : r.success._tag;

  it.effect("found on a later page: each page read until it is, and no further", () =>
    Effect.gen(function* () {
      const fake = listing(250);
      const r = yield* find(fake, 201);
      expect(Result.isSuccess(r) && r.success._tag === "Found" && r.success.access.id).toBe(201);
      expect(fake.calls.map((c) => c.path)).toEqual([
        "/user/installations?per_page=100&page=1",
        "/user/installations?per_page=100&page=2",
        "/user/installations?per_page=100&page=3",
      ]);
      expect(fake.calls.every((c) => c.headers.authorization === "Bearer ghu_x")).toBe(true);
    }),
  );

  it.effect("listed nowhere: NotListed once every page counted is read; never another", () =>
    Effect.gen(function* () {
      const fake = listing(150);
      expect(failedAs(yield* find(fake, 9999))).toBe("NotListed");
      expect(fake.calls.length).toBe(2);
      const r1 = yield* find(listing(3, false), 2);
      expect(
        Result.isSuccess(r1) && r1.success._tag === "Found" && r1.success.access,
      ).toMatchObject({ id: 2, members: false });
    }),
  );

  it.effect(
    "past MAX_INSTALLATION_PAGES pages, as the first page counts: one request, no more",
    () =>
      Effect.gen(function* () {
        const fake = listing(100 * User.MAX_INSTALLATION_PAGES + 1);
        expect(failedAs(yield* find(fake, 5))).toBe("TooManyInstallations");
        expect(fake.calls.length).toBe(1);
        // At the bound exactly, read to its end.
        const full = listing(100 * User.MAX_INSTALLATION_PAGES);
        expect(failedAs(yield* find(full, 9999))).toBe("NotListed");
        expect(full.calls.length).toBe(User.MAX_INSTALLATION_PAGES);
      }),
  );

  it.effect("a list without its count, or short of it, fails: never read as not listed", () =>
    Effect.gen(function* () {
      expect(failedAs(yield* find(one(ok({ installations: [] })), 1))).toBe("GitHubFailed");
      expect(failedAs(yield* find(one(ok({ total_count: 0 })), 1))).toBe("GitHubFailed");
      // GitHub counts 150, and its first page holds 3.
      const short = one(
        ok({ total_count: 150, installations: [2, 3, 4].map((id) => installation({ id })) }),
      );
      expect(failedAs(yield* find(short, 1))).toBe("GitHubFailed");
    }),
  );

  it.effect("SAML's partial results, and it not listed: SsoPartial, never not listed", () =>
    Effect.gen(function* () {
      const partial = listing(2, true, "x-github-sso: partial-results; organizations=99\r\n");
      expect(failedAs(yield* find(partial, 9999))).toBe("SsoPartial");
      // Listed despite them: found.
      expect(failedAs(yield* find(partial, 2))).toBe("Found");
    }),
  );

  it.effect("a row GitHub would not send fails: another id, a members value, an account", () =>
    Effect.gen(function* () {
      for (const row of [
        installation({ permissions: { members: "admin" } }),
        installation({ permissions: { members: true } }),
        installation({ account: { login: "o", id: 7001, type: "Bot" } }),
        installation({ account: { login: "", id: 7001, type: "Organization" } }),
        // A login no path segment can hold.
        installation({ account: { login: "o\ud800", id: 7001, type: "Organization" } }),
        installation({ account: { login: "o", id: 0, type: "Organization" } }),
        installation({ permissions: null }),
      ]) {
        const r = yield* find(one(ok({ total_count: 1, installations: [row] })), 1);
        expect([JSON.stringify(row), failedAs(r)]).toEqual([JSON.stringify(row), "GitHubFailed"]);
      }
    }),
  );

  it.effect("a 401 is the token gone; a plain 403 GitHub refusing, never not listed", () =>
    Effect.gen(function* () {
      expect(failedAs(yield* find(one([401, "", "{}"]), 1))).toBe("GitHubRevoked");
      expect(failedAs(yield* find(one([403, "", '{"message":"Forbidden"}']), 1))).toBe(
        "GitHubForbidden",
      );
    }),
  );
});
