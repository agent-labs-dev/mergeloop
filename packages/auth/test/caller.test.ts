// The `Caller` and session tests of `crates/web/src/lib.rs`, by name in camelCase. The Rust primed
// `Seen` with what GitHub "said" (`assume`); here GitHub is faked at the HTTP layer instead, so
// each check runs its real request. And the hourly recheck, its outage bound and its refresh.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { CHECK_HOLD, MAX_STALE, NOT_INSTALLED_FOR, RECHECK, SEEN_FOR } from "../src/constants.ts";
import { hash } from "../src/crypto.ts";
import type { Headers } from "../src/http.ts";
import { Seen } from "../src/Seen.ts";
import {
  asRepo,
  bearer,
  bodyOf,
  type Call,
  HOUR,
  MIN,
  type Scripted,
  session,
  setupSession,
  statusOf,
  stored,
  T0,
  T0_SECS,
  userToken,
  withCookies,
  world,
} from "./support.ts";

const repo = (s: string) => Option.getOrThrow(RepoName.parse(s));

/** The repos of installation 1 that the GitHub tokens of the test sessions read. */
const READABLE = ["o/r", "o/y", "acme/app"];

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

/**
 * GitHub, as the Rust's `v1_router` assumed it: `ghp_y` and the sessions' `ghu_` tokens read
 * `o/r` (installation 1) and `o/off` (none), and `ghp_y`'s user administers `o/r`; `ghp_z` reads
 * `o/r` too, without admin. Every `ghu_` token reads `READABLE` of installation 1.
 */
const github = (call: Call): Scripted => {
  const live = ["ghp_y", "ghp_z", "ghs_bot"].includes(call.token) || call.token.startsWith("ghu_");
  if (call.path === "/rate_limit") return live ? ok({}) : [401, "", "{}"];
  if (call.path === "/repos/o/r/installation") return ok({ id: 1 });
  if (call.path.endsWith("/installation")) return [404, "", "{}"];
  if (!live) return [401, "", '{"message":"Bad credentials"}'];
  if (call.path.startsWith("/user/installations/1/repositories")) {
    return ok({
      repositories: READABLE.map((full_name) => ({ ...asRepo(`/repos/${full_name}`), full_name })),
    });
  }
  if (call.path === "/user" && call.token === "ghs_bot") {
    return [403, "", "Resource not accessible by integration"];
  }
  if (call.path === "/user") return ok({ login: call.token.slice(4), avatar_url: "" });
  if (call.path === "/repos/o/r" || call.path === "/repos/o/off") {
    if (call.token === "ghs_bot" && call.path === "/repos/o/off") return [404, "", "{}"];
    return ok({ ...asRepo(call.path), permissions: { push: true, admin: call.token === "ghp_y" } });
  }
  return [404, "", "{}"];
};

const caller = (headers: Headers) => Effect.flatMap(Auth, (a) => a.caller(headers));

/** What a call refused with: its status and text. */
const refusal = <A, E extends { readonly _tag: string }>(self: Effect.Effect<A, E, Auth>) =>
  Effect.map(Effect.flip(self), (e) =>
    e._tag === "AuthRefused"
      ? {
          status: (e as unknown as { status: number }).status,
          message: (e as unknown as { message: string }).message,
        }
      : { status: e._tag === "AuthLimited" ? 503 : 500, message: e._tag },
  );

const live = () => userToken("ghu_x", T0_SECS + 3600);
const expired = () => userToken("ghu_x", T0_SECS - 10);

describe("lib.rs sessions", () => {
  it.effect("aSessionEndsWhenItsGitHubTokenDoes", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        // Due a check, with an expired token and no refresh token: GitHub would refuse it, so
        // the session ends without asking.
        yield* session("old", { checkedAt: T0 - 2 * HOUR, github: expired() });
        expect(yield* refusal(caller(withCookies("mp_session=old")))).toEqual({
          status: 401,
          message: "sign in first",
        });
        expect(yield* stored("old")).toEqual(Option.none());
        expect(w.calls.length).toBe(0);
      }),
    );
  });

  it.effect("aSessionCheckedLatelyOrFromBeforeIsNotChecked", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        // An hour has not passed: the session is not checked, though GitHub would refuse its
        // token. The token does not read the repos.
        yield* session("old", { checkedAt: T0 - MIN, github: expired() });
        const c = yield* caller(withCookies("mp_session=old"));
        expect(yield* c.workspace(1)).toBe(1);
        expect(yield* refusal(c.workspaceRepos(1))).toEqual({
          status: 401,
          message: "Sign in again first.",
        });
        // A session from before sessions kept the token lasts out its time as it is, but signs
        // in again to see which repos it can read.
        const sessions = yield* Sessions;
        yield* sessions.delete(yield* hash("old"));
        yield* session("old", { checkedAt: 0, github: null });
        const bare = yield* caller(withCookies("mp_session=old"));
        expect(yield* bare.workspace(1)).toBe(1);
        expect(yield* refusal(bare.workspaceRepos(1))).toEqual({
          status: 401,
          message: "Sign in again first.",
        });
        expect(yield* refusal(bare.repo(1, repo("o/r")))).toMatchObject({ status: 401 });
        expect(w.calls.length).toBe(0);
      }),
    );
  });

  it.effect("theQueueChangesOnlyAsTheUser", () =>
    world({ github, hostedApp: false }).run(
      Effect.gen(function* () {
        yield* session("tok");
        expect(yield* refusal((yield* caller(withCookies("mp_session=tok"))).workspace(2))).toEqual(
          {
            status: 404,
            message: "no such workspace",
          },
        );
        // Without the user's GitHub token, nothing can act as them: not the App in their stead.
        yield* session("old", { checkedAt: T0 - MIN, github: null });
        const bare = yield* caller(withCookies("mp_session=old"));
        expect(yield* refusal(bare.githubToken)).toEqual({
          status: 401,
          message: "Sign in again first.",
        });
        const sessions = yield* Sessions;
        yield* sessions.delete(yield* hash("old"));
        yield* session("old", { checkedAt: T0 - MIN, github: expired() });
        expect(
          yield* refusal((yield* caller(withCookies("mp_session=old"))).githubToken),
        ).toMatchObject({
          status: 401,
        });
        // With a live token, the change goes on to GitHub: here, to the App there is none of yet.
        yield* sessions.delete(yield* hash("old"));
        yield* session("old", { checkedAt: T0 - MIN, github: live() });
        const c = yield* caller(withCookies("mp_session=old"));
        expect(Redacted.value(yield* c.githubToken)).toBe("ghu_x");
        expect(yield* refusal(c.workspaceOf(repo("o/r")))).toEqual({
          status: 409,
          message: "No GitHub App yet.",
        });
      }),
    ),
  );

  it.effect("aSessionReadsTheApiAsABearerToken", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("tok");
        expect((yield* caller(bearer("tok")))._tag).toBe("User");
        expect(yield* refusal(caller(bearer("nope")))).toEqual({
          status: 401,
          message: "sign in first",
        });
      }),
    ),
  );

  it.effect("mcpTakesAGitHubTokenOrASessionThatHoldsOne", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: live() });
        yield* session("bare", { github: null });
        const auth = yield* Auth;
        const of = (t: string) =>
          Effect.map(
            auth.bearerCaller(Redacted.make(t)),
            Option.map((c) => c._tag),
          );
        // A session without a GitHub token cannot act: the client signs in again.
        expect(yield* of("bare")).toEqual(Option.none());
        expect(yield* of("old")).toEqual(Option.some("User"));
        expect(yield* of("ghp_y")).toEqual(Option.some("Token"));
        expect(yield* of("ghp_dead")).toEqual(Option.none());
        expect(yield* of("nope")).toEqual(Option.none());
        // A session whose token expired signs in again too.
        yield* session("stale", { checkedAt: T0 - MIN, github: expired() });
        expect(yield* of("stale")).toEqual(Option.none());
      }),
    ),
  );

  it.effect("everyToolRouteNeedsACaller", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("tok");
        for (const h of [{}, bearer("nope"), withCookies("mp_session=nope")]) {
          expect(yield* refusal(caller(h))).toEqual({ status: 401, message: "sign in first" });
        }
        // A GitHub token GitHub refuses says so.
        expect(yield* refusal(caller(bearer("ghp_dead")))).toEqual({
          status: 401,
          message: "GitHub does not take this token.",
        });
        // A no is not kept as a yes.
        expect(yield* refusal(caller(bearer("ghp_dead")))).toMatchObject({ status: 401 });
      }),
    ),
  );

  it.effect("signedOutGetsNothing", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("tok");
        expect(yield* refusal(caller({}))).toMatchObject({ status: 401 });
        expect(yield* refusal(caller(withCookies("mp_session=forged")))).toMatchObject({
          status: 401,
        });
        expect(statusOf(yield* Effect.flatMap(Auth, (a) => a.session({})))).toBe(200);
        // A setup session, live, is no user: not signed in, no caller, nobody's bearer.
        yield* setupSession("setup");
        const auth = yield* Auth;
        const firstSignIn = { status: 401, message: "sign in first" };
        for (const h of [withCookies("mp_session=setup"), bearer("setup")]) {
          expect(yield* refusal(auth.signedIn(h))).toEqual(firstSignIn);
          expect(yield* refusal(auth.caller(h))).toEqual(firstSignIn);
        }
        expect(yield* auth.bearerCaller(Redacted.make("setup"))).toEqual(Option.none());
      }),
    ),
  );
});

describe("lib.rs workspaces and repos", () => {
  it.effect("aUserReachesOnlyTheReposTheyCanRead", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok");
        const c = yield* caller(withCookies("mp_session=tok"));
        const [, readable] = yield* c.workspaceRepos(1);
        expect(readable.names).toEqual(READABLE);
        expect(yield* c.repo(1, repo("o/r"))).toBe(1);
        // GitHub's repo names ignore case.
        expect(yield* c.repo(1, repo("O/R"))).toBe(1);
        expect(yield* refusal(c.repo(1, repo("o/secret")))).toEqual({
          status: 404,
          message: "No repo o/secret.",
        });
        expect(yield* refusal(c.repo(1, repo("O/Secret")))).toEqual({
          status: 404,
          message: "No repo O/Secret.",
        });
        // What GitHub said holds 5 minutes: one read for all of these.
        expect(w.calls.filter((x) => x.path.includes("/repositories")).length).toBe(1);
        yield* TestClock.adjust(5 * MIN);
        expect(yield* c.repo(1, repo("o/r"))).toBe(1);
        expect(w.calls.filter((x) => x.path.includes("/repositories")).length).toBe(2);
      }),
    );
  });

  it.effect("aUserReachesOnlyTheirWorkspaces", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok");
        const c = yield* caller(withCookies("mp_session=tok"));
        expect(yield* c.workspace(1)).toBe(1);
        const no = { status: 404, message: "no such workspace" };
        expect(yield* refusal(c.workspace(2))).toEqual(no);
        expect(yield* refusal(c.workspaceRepos(2))).toEqual(no);
        expect(yield* refusal(c.repo(2, repo("o/r")))).toEqual(no);
        expect(yield* refusal(c.repoAdmin(2, repo("o/r")))).toEqual(no);
        // GitHub is never asked about a workspace the user is not in.
        expect(w.calls.length).toBe(0);
      }),
    );
  });

  it.effect("v1TakesAGitHubTokenOrASession", () =>
    world({ github }).run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: live() });
        expect(yield* refusal(caller({}))).toMatchObject({ status: 401 });
        // The session's own GitHub token reads it, by header or by the dashboard's cookie.
        for (const h of [bearer("old"), withCookies("mp_session=old"), bearer("ghp_y")]) {
          const c = yield* caller(h);
          expect(yield* c.installationOn(repo("o/off"))).toEqual(Option.none());
          expect(yield* c.workspaceOf(repo("o/r"))).toBe(1);
        }
        expect(yield* refusal((yield* caller(bearer("ghp_y"))).workspaceOf(repo("o/off")))).toEqual(
          {
            status: 404,
            message: "MergeLoop is not installed on o/off.",
          },
        );
      }),
    ),
  );

  it.effect("aGitHubTokenWithAdminTurnsARepoOn", () =>
    world({ github }).run(
      Effect.gen(function* () {
        // Reads the repo, but does not administer it.
        const z = yield* caller(bearer("ghp_z"));
        expect(yield* refusal(z.repoAdmin(1, repo("o/r")))).toEqual({
          status: 403,
          message: "You need admin access to o/r for this.",
        });
        // Administers it, but names another workspace.
        const y = yield* caller(bearer("ghp_y"));
        expect(yield* refusal(y.repoAdmin(2, repo("o/r")))).toEqual({
          status: 404,
          message: "No repo o/r.",
        });
        expect(yield* y.repoAdmin(1, repo("o/r"))).toBe(1);
        // A call across the workspace still needs a sign-in, and says so.
        const spans = yield* refusal(y.workspace(1));
        expect(spans.status).toBe(403);
        expect(spans.message).toContain("spans a workspace");
        expect(yield* refusal(y.workspaceRepos(1))).toMatchObject({ status: 403 });
        expect(yield* refusal(y.user)).toMatchObject({ status: 403 });
      }),
    ),
  );

  // Not in the Rust: its `repo_admin` asks nothing of a user, and keeps a token's yes.
  const OR = { installationId: 1, repoId: 501, name: repo("o/r") };

  it.effect(
    "an admin check for a write names GitHub's repository now, in the installation holding it now",
    () => {
      // What GitHub says of `o/r` now: which repository, under what name, in which installation.
      let now = { id: 1501, name: "o/r", installation: 1 };
      const w = world({
        github: (call) => {
          if (call.path === "/repos/o/r") {
            return now.id === 0
              ? ok({ full_name: now.name, permissions: { admin: true } })
              : ok({ id: now.id, full_name: now.name, permissions: { admin: true } });
          }
          if (call.path === `/repos/${now.name}/installation`) return ok({ id: now.installation });
          return github(call);
        },
      });
      return w.run(
        Effect.gen(function* () {
          yield* session("tok");
          const user = yield* caller(withCookies("mp_session=tok"));
          // The name's repository today, whatever MergeLoop knew under it.
          expect(yield* user.repoAdminNow(1, repo("o/r"))).toEqual({ ...OR, repoId: 1501 });
          // Renamed: the old name redirects; the write goes under the name GitHub gives it now.
          now = { id: 501, name: "o/r2", installation: 1 };
          expect(yield* user.repoAdminNow(1, repo("o/r"))).toEqual({ ...OR, name: repo("o/r2") });
          // Held by another installation now, under the same name: an answer of a minute ago,
          // that installation 1 held it, is not now.
          now = { id: 1501, name: "o/r", installation: 2 };
          expect(yield* refusal(user.repoAdminNow(1, repo("o/r")))).toEqual({
            status: 404,
            message: "No repo o/r.",
          });
          // Transferred, its old name redirecting: not this workspace's, though the user's reads
          // of installation 1 still name it.
          now = { id: 501, name: "o2/r", installation: 2 };
          expect(yield* refusal(user.repoAdminNow(1, repo("o/r")))).toEqual({
            status: 404,
            message: "No repo o/r.",
          });
          // An answer that does not say which repository it is: no write can go to it.
          now = { id: 0, name: "o/r", installation: 1 };
          expect(yield* refusal(user.repoAdminNow(1, repo("o/r")))).toMatchObject({
            status: 500,
          });
          // Each check asked the App which installation holds it, never from a cache.
          expect(
            w.calls.filter((c) => c.path.endsWith("/installation")).map((c) => c.path),
          ).toEqual([
            "/repos/o/r/installation",
            "/repos/o/r2/installation",
            "/repos/o/r/installation",
            "/repos/o2/r/installation",
          ]);
        }),
      );
    },
  );

  it.effect("an admin check for a write asks GitHub now, with the caller's own token", () => {
    let admin = true;
    const w = world({
      github: (call) =>
        call.path === "/repos/o/r"
          ? ok({
              id: 501,
              full_name: "o/r",
              permissions: { push: true, admin: admin && call.token !== "ghu_ro" },
            })
          : github(call),
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* session("ro", { github: userToken("ghu_ro", T0_SECS + 3600) });
        const user = yield* caller(withCookies("mp_session=tok"));
        expect(yield* user.repoAdminNow(1, repo("o/r"))).toEqual(OR);
        // A user who reads the repo, but does not administer it.
        const ro = yield* caller(withCookies("mp_session=ro"));
        expect(yield* refusal(ro.repoAdminNow(1, repo("o/r")))).toEqual({
          status: 403,
          message: "You need admin access to o/r for this.",
        });
        // A token's yes is not kept: demoted on GitHub, it is refused at once.
        const y = yield* caller(bearer("ghp_y"));
        expect(yield* y.repoAdminNow(1, repo("o/r"))).toEqual(OR);
        admin = false;
        expect(yield* refusal(y.repoAdminNow(1, repo("o/r")))).toMatchObject({ status: 403 });
        expect(yield* refusal(user.repoAdminNow(1, repo("o/r")))).toMatchObject({ status: 403 });
        const asked = w.calls.filter((c) => c.path === "/repos/o/r");
        // Each check asked: a token's read of the repo is kept, its admin never.
        expect(asked.map((c) => c.token)).toEqual([
          "ghu_tok",
          "ghu_ro",
          "ghp_y",
          "ghp_y",
          "ghp_y",
          "ghu_tok",
        ]);
        // Another workspace's: refused before GitHub hears of it.
        expect(yield* refusal(user.repoAdminNow(2, repo("o/r")))).toMatchObject({ status: 404 });
      }),
    );
  });

  it.effect("an admin check for a write: a token GitHub no longer takes is 401", () => {
    const w = world({
      github: (call) =>
        call.path === "/repos/o/r" && call.token === "ghu_gone" ? [401, "", "{}"] : github(call),
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("gone", { github: userToken("ghu_gone", T0_SECS + 3600) });
        const c = yield* caller(withCookies("mp_session=gone"));
        expect(yield* refusal(c.repoAdminNow(1, repo("o/r")))).toEqual({
          status: 401,
          message: "Sign in again first.",
        });
      }),
    );
  });

  it.effect(
    "an admin check for a write: a token GitHub stops taking, or forbids the question",
    () => {
      let answer: "revoked" | "forbidden" = "revoked";
      const w = world({
        github: (call) =>
          call.path === "/repos/o/r" && call.token === "ghp_y"
            ? answer === "revoked"
              ? [401, "", "{}"]
              : [403, "", '{"message":"Resource protected by organization SAML enforcement"}']
            : github(call),
      });
      return w.run(
        Effect.gen(function* () {
          const y = yield* caller(bearer("ghp_y"));
          // `ghp_y` reads the repo, and its installation, from the cache; the admin question is
          // asked now.
          yield* Effect.flatMap(Seen, (seen) =>
            Effect.flatMap(hash("ghp_y"), (h) =>
              Effect.andThen(
                seen.reads.put(`${h} o/r`, { repoId: asRepo("/repos/o/r").id, name: repo("o/r") }),
                seen.installations.put(String(asRepo("/repos/o/r").id), 1),
              ),
            ),
          );
          expect(yield* refusal(y.repoAdminNow(1, repo("o/r")))).toEqual({
            status: 401,
            message: "GitHub does not take this token.",
          });
          answer = "forbidden";
          expect(yield* refusal(y.repoAdminNow(1, repo("o/r")))).toEqual({
            status: 403,
            message: "You need admin access to o/r for this.",
          });
        }),
      );
    },
  );

  it.effect("aTokenIsCheckedAgainstAFakedGitHub", () => {
    const w = world({
      github: (call) => {
        if (call.path === "/rate_limit") return ok({});
        if (call.path === "/repos/o/r/installation") return ok({ id: 1 });
        if (call.path === "/repos/o/r")
          return ok({
            ...asRepo(call.path),
            permissions: { push: true, admin: call.token === "ghp_admin" },
          });
        return [404, "", "{}"];
      },
    });
    return w.run(
      Effect.gen(function* () {
        const set = (t: string) =>
          Effect.flatMap(caller(bearer(t)), (c) => c.repoAdmin(1, repo("o/r")));
        expect(yield* refusal(set("ghp_dev"))).toEqual({
          status: 403,
          message: "You need admin access to o/r for this.",
        });
        expect(yield* set("ghp_admin")).toBe(1);
        expect(w.calls.some((c) => c.token === "ghp_admin" && c.path === "/repos/o/r")).toBe(true);
        // Only a yes is kept: no is asked again, yes is not.
        const before = w.calls.length;
        expect(yield* set("ghp_admin")).toBe(1);
        expect(w.calls.length).toBe(before);
        yield* Effect.flip(set("ghp_dev"));
        expect(w.calls.filter((c) => c.token === "ghp_dev" && c.path === "/repos/o/r").length).toBe(
          3,
        );
      }),
    );
  });

  it.effect("oneTokenAskingInEveryCaseMakesOneCallAndOneEntry", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const y = yield* caller(bearer("ghp_y"));
        for (const name of ["o/r", "O/R", "o/R", "O/r"]) {
          expect(yield* y.workspaceOf(repo(name))).toBe(1);
          expect(yield* y.repoAdmin(1, repo(name))).toBe(1);
        }
        // GitHub's names ignore case, and so do the keys of what it said.
        const asked = w.calls.filter((c) => c.path.toLowerCase().startsWith("/repos/o/r"));
        expect(asked.map((c) => c.path)).toEqual([
          "/repos/o/r",
          "/repos/o/r/installation",
          "/repos/o/r",
        ]);
        const seen = yield* Seen;
        expect(seen.reads.size()).toBe(1);
        expect(seen.installations.size()).toBe(1);
        expect(seen.admins.size()).toBe(1);
      }),
    );
  });

  it.effect(
    "aRepoJustInstalledIsReachedWithinAMinute (differs from the Rust on purpose, whose is 5 minutes)",
    () => {
      // The Rust keeps "not installed" for 5 minutes: whoever asked just before the install is
      // refused that long after it. Here, `NOT_INSTALLED_FOR`, a minute.
      let installed = false;
      const w = world({
        github: (call) =>
          call.path === "/repos/o/new/installation"
            ? installed
              ? ok({ id: 1 })
              : [404, "", "{}"]
            : call.path === "/repos/o/new"
              ? ok({ ...asRepo(call.path), permissions: {} })
              : github(call),
      });
      return w.run(
        Effect.gen(function* () {
          const y = yield* caller(bearer("ghp_y"));
          expect(yield* refusal(y.workspaceOf(repo("o/new")))).toEqual({
            status: 404,
            message: "MergeLoop is not installed on o/new.",
          });
          installed = true;
          // Kept a minute: asked again at once, still not installed, and the App not asked.
          expect((yield* refusal(y.workspaceOf(repo("o/new")))).status).toBe(404);
          yield* TestClock.adjust(NOT_INSTALLED_FOR);
          expect(yield* y.workspaceOf(repo("o/new"))).toBe(1);
        }),
      );
    },
  );

  it.effect("aGitHubTokenThatCannotSeeTheRepoItNamesReachesNothing", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const bot = yield* caller(bearer("ghs_bot"));
        expect(yield* refusal(bot.repo(1, repo("o/off")))).toEqual({
          status: 404,
          message: "No repo o/off.",
        });
        expect(yield* refusal(bot.installationOn(repo("o/off")))).toEqual({
          status: 404,
          message: "No repo o/off.",
        });
        // Before the App is asked: whether MergeLoop is on a repo is for those who read it.
        expect(w.calls.some((c) => c.path === "/repos/o/off/installation")).toBe(false);
        // A user's session reaches no repo outside what GitHub lists for it either.
        yield* session("tok");
        const user = yield* caller(withCookies("mp_session=tok"));
        expect(yield* refusal(user.repo(1, repo("o/off")))).toEqual({
          status: 404,
          message: "No repo o/off.",
        });
      }),
    );
  });

  it.effect("aReviewRetryWhoseCallerNamesNoUserSaysWhy", () =>
    world({ github }).run(
      Effect.gen(function* () {
        const bot = yield* caller(bearer("ghs_bot"));
        const e = yield* refusal(bot.login);
        expect(e.status).toBe(403);
        expect(e.message).toContain("names no GitHub user");
        expect(yield* (yield* caller(bearer("ghp_y"))).login).toBe("y");
        yield* session("tok", { login: "ada" });
        expect(yield* (yield* caller(withCookies("mp_session=tok"))).login).toBe("ada");
      }),
    ),
  );

  it.effect("mcpSaysTheCallersGitHubRateLimitIsUsedUpAndWhenToAskAgain", () =>
    world({
      github: (call) =>
        call.path === "/rate_limit"
          ? ok({})
          : // GitHub's JSON for it: the Rust's test sends the words bare, which the client
            // reads only as GitHub's `message`.
            [403, "", '{"message":"You have exceeded a secondary rate limit."}'],
    }).run(
      Effect.gen(function* () {
        const c = yield* caller(bearer("ghp_dev"));
        const e = yield* Effect.flip(c.workspaceOf(repo("o/r")));
        expect(e._tag).toBe("AuthLimited");
        const { refusalReply } = yield* Effect.promise(() => import("../src/http.ts"));
        const reply = yield* refusalReply(e, T0);
        expect(statusOf(reply)).toBe(503);
        expect(bodyOf(reply)).toContain("rate limit is used up");
        expect(bodyOf(reply)).toContain("resets at");
        expect(reply._tag === "Text" && reply.headers["retry-after"]).toBe("60");
      }),
    ),
  );

  it.effect("aUserMayPushWhereGitHubSays", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok");
        const user = yield* Effect.flatMap(Auth, (a) => a.signedIn(withCookies("mp_session=tok")));
        expect(yield* user.mayPush(repo("o/r"))).toBe(true);
        expect(yield* user.mayPush(repo("o/private"))).toBe(false);
        // Only a yes is kept: a no is asked again, and is still no.
        expect(yield* user.mayPush(repo("o/private"))).toBe(false);
        // A yes is kept under the name's key, whatever its case.
        const asked = w.calls.length;
        expect(yield* user.mayPush(repo("O/R"))).toBe(true);
        expect(w.calls.length).toBe(asked);
      }),
    );
  });
});

describe("the hourly check", () => {
  /** A token that outlives the next check: an 8-hour one, as GitHub gives. */
  const live = () => userToken("ghu_x", T0_SECS + 8 * 3600);
  const installations = (ids: ReadonlyArray<number>): Scripted =>
    ok({
      installations: ids.map((id) => ({
        id,
        account: { login: `a${id}`, type: "User", avatar_url: "" },
      })),
    });

  it.effect("aDueSessionReadsItsInstallationsAgainAndSlides", () => {
    const w = world({
      github: (call) =>
        call.path.startsWith("/user/installations?") ? installations([2]) : [404, "", "{}"],
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 - RECHECK, github: live(), userId: 4200 });
        const c = yield* caller(withCookies("mp_session=tok"));
        // GitHub says 2 now, not 1.
        expect(yield* c.workspace(2)).toBe(2);
        expect(yield* refusal(c.workspace(1))).toMatchObject({ status: 404 });
        const s = Option.getOrThrow(yield* stored("tok"));
        expect(s.checkedAt).toBe(T0);
        expect(s.expiresAt).toBe(T0 + 30 * 24 * HOUR);
        // Checked now: not again within the hour.
        yield* caller(withCookies("mp_session=tok"));
        expect(w.calls.length).toBe(1);
      }),
    );
  });

  it.effect("aRevokedTokenEndsTheSession", () =>
    world({ github: () => [401, "", '{"message":"Bad credentials"}'] }).run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 - RECHECK, github: live() });
        expect(yield* refusal(caller(withCookies("mp_session=tok")))).toMatchObject({
          status: 401,
        });
        expect(yield* stored("tok")).toEqual(Option.none());
      }),
    ),
  );

  it.effect("anOutageIsToleratedForEightHoursAndNoLonger", () => {
    const w = world({ github: () => [502, "", "bad gateway"] });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 - MAX_STALE + 1, github: live() });
        // GitHub fails the check: the session goes on with what it has.
        expect((yield* caller(withCookies("mp_session=tok")))._tag).toBe("User");
        expect(w.calls.length).toBe(1);
        // The hold stands: no other request asks GitHub meanwhile.
        expect((yield* caller(withCookies("mp_session=tok")))._tag).toBe("User");
        expect(w.calls.length).toBe(1);
        // Past 8 hours unchecked, it no longer counts: signed out, though kept. Differs on
        // purpose: the Rust answers 500.
        yield* TestClock.adjust(CHECK_HOLD);
        expect(yield* refusal(caller(withCookies("mp_session=tok")))).toEqual({
          status: 401,
          message: "sign in first",
        });
        expect(Option.isSome(yield* stored("tok", T0 + CHECK_HOLD))).toBe(true);
        expect(w.calls.length).toBe(2);
        expect(
          JSON.parse(
            bodyOf(yield* Effect.flatMap(Auth, (a) => a.session(withCookies("mp_session=tok")))),
          ).status,
        ).toBe("signed_out");
      }),
    );
  });

  it.effect("aRateLimitedCheckIsAnOutageToo", () =>
    world({ github: () => [429, "retry-after: 30\r\n", ""] }).run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 - RECHECK, github: live() });
        expect((yield* caller(withCookies("mp_session=tok")))._tag).toBe("User");
        expect(Option.getOrThrow(yield* stored("tok")).checkedAt).toBe(T0 - RECHECK);
      }),
    ),
  );

  it.effect("aCheckAnotherRequestHoldsIsNotRunTwice", () => {
    const w = world({ github: () => installations([1]) });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 - RECHECK, github: live(), userId: 4200 });
        const sessions = yield* Sessions;
        expect(yield* sessions.claimCheck(yield* hash("tok"), T0, T0 + MIN)).toBe(true);
        expect((yield* caller(withCookies("mp_session=tok")))._tag).toBe("User");
        expect(w.calls.length).toBe(0);
        // Once the hold runs out, the next request checks.
        yield* TestClock.adjust(MIN);
        yield* caller(withCookies("mp_session=tok"));
        expect(w.calls.length).toBe(1);
      }),
    );
  });

  it.effect("aTokenAboutToExpireIsRefreshedFirstAndKept", () => {
    const w = world({
      github: (call) => {
        if (call.path === "/login/oauth/access_token") {
          return ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" });
        }
        if (call.path.startsWith("/user/installations?")) {
          return call.token === "ghu_new" ? installations([1]) : [401, "", "{}"];
        }
        return [404, "", "{}"];
      },
    });
    return w.run(
      Effect.gen(function* () {
        // It expires within the next hour: before the next check.
        yield* session("tok", {
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_old", T0_SECS + 1800, "ghr_old"),
          userId: 4200,
        });
        const c = yield* caller(withCookies("mp_session=tok"));
        expect(Redacted.value(yield* c.githubToken)).toBe("ghu_new");
        const form = new URLSearchParams(w.calls[0]?.body);
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("ghr_old");
        // Kept: the next request reads the new token, without asking GitHub.
        const again = yield* caller(withCookies("mp_session=tok"));
        expect(Redacted.value(yield* again.githubToken)).toBe("ghu_new");
        expect(w.calls.length).toBe(2);
      }),
    );
  });

  it.effect("aRefreshGitHubRefusesEndsTheSession", () =>
    world({ github: () => ok({ error: "bad_refresh_token", error_description: "x" }) }).run(
      Effect.gen(function* () {
        yield* session("tok", {
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_old", T0_SECS + 1800, "ghr_old"),
        });
        expect(yield* refusal(caller(withCookies("mp_session=tok")))).toMatchObject({
          status: 401,
        });
        expect(yield* stored("tok")).toEqual(Option.none());
      }),
    ),
  );
});

/** A repo as GitHub answers `GET /repos/{owner}/{name}`: its id and its name today. */
const repoAs = (id: number, fullName: string): Scripted =>
  ok({ id, full_name: fullName, permissions: { push: true, admin: false } });

describe("what is kept of a repo, by id (differs from the Rust on purpose, which keeps it by name)", () => {
  it.effect(
    "the App's installation: each caller gets the one of the repo GitHub named to them",
    () => {
      // `o/r` is 501 to `ghp_a`, in installation 1; then it is 1501, in installation 2, to `ghp_b`.
      let holder = 1;
      const w = world({
        github: (call) =>
          call.path === "/rate_limit"
            ? ok({})
            : call.path === "/repos/o/r/installation"
              ? ok({ id: holder })
              : call.path === "/repos/o/r"
                ? repoAs(call.token === "ghp_a" ? 501 : 1501, "o/r")
                : [404, "", "{}"],
      });
      return w.run(
        Effect.gen(function* () {
          const a = yield* caller(bearer("ghp_a"));
          const b = yield* caller(bearer("ghp_b"));
          expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.some(1));
          holder = 2;
          expect(yield* b.installationOn(repo("o/r"))).toEqual(Option.some(2));
          // A's repo is still the one A was told of, kept by its id.
          expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.some(1));
          expect(w.calls.filter((c) => c.path === "/repos/o/r/installation").length).toBe(2);
        }),
      );
    },
  );

  it.effect("the App's absence: another caller's repo at the name is asked of the App", () => {
    let installed = false;
    const w = world({
      github: (call) =>
        call.path === "/rate_limit"
          ? ok({})
          : call.path === "/repos/o/r/installation"
            ? installed
              ? ok({ id: 1 })
              : [404, "", "{}"]
            : call.path === "/repos/o/r"
              ? repoAs(call.token === "ghp_a" ? 501 : 1501, "o/r")
              : [404, "", "{}"],
    });
    return w.run(
      Effect.gen(function* () {
        const a = yield* caller(bearer("ghp_a"));
        const b = yield* caller(bearer("ghp_b"));
        expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.none());
        installed = true;
        // Within the minute A's "not installed" is kept, but it is of 501, not of B's 1501.
        expect(yield* b.installationOn(repo("o/r"))).toEqual(Option.some(1));
        expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.none());
      }),
    );
  });

  it.effect("a read: two tokens never share what GitHub told either", () => {
    const w = world({
      github: (call) =>
        call.path === "/rate_limit"
          ? ok({})
          : call.path === "/repos/o/r/installation"
            ? ok({ id: 1 })
            : call.path === "/repos/o/r" && call.token === "ghp_a"
              ? repoAs(501, "o/r")
              : [404, "", "{}"],
    });
    return w.run(
      Effect.gen(function* () {
        const a = yield* caller(bearer("ghp_a"));
        const b = yield* caller(bearer("ghp_b"));
        expect(yield* a.workspaceOf(repo("o/r"))).toBe(1);
        expect(yield* refusal(b.workspaceOf(repo("o/r")))).toEqual({
          status: 404,
          message: "No repo o/r.",
        });
        const seen = yield* Seen;
        expect(seen.reads.size()).toBe(1);
      }),
    );
  });

  it.effect(
    "a renamed repo asked by its old name is the same repo to a user and to a token",
    () => {
      const w = world({
        github: (call) => {
          if (call.path === "/rate_limit") return ok({});
          if (call.path.startsWith("/user/installations/1/repositories"))
            return ok({ repositories: [{ id: 1501, full_name: "o/new" }] });
          // GitHub follows the old name to the repo.
          if (call.path === "/repos/o/old") return repoAs(1501, "o/new");
          // The App is asked under the name GitHub gives it today.
          if (call.path === "/repos/o/new/installation") return ok({ id: 1 });
          return [404, "", "{}"];
        },
      });
      return w.run(
        Effect.gen(function* () {
          yield* session("ses");
          const user = yield* caller(withCookies("mp_session=ses"));
          const token = yield* caller(bearer("ghp_a"));
          // Every route behind the rule reads our rows by the id it judged (`repoIdIn`).
          expect([yield* user.repo(1, repo("o/old")), yield* token.repo(1, repo("o/old"))]).toEqual(
            [1, 1],
          );
          expect([
            yield* user.repoIdIn(1, repo("o/old")),
            yield* token.repoIdIn(1, repo("o/old")),
          ]).toEqual([1501, 1501]);
          expect(w.calls.some((c) => c.path === "/repos/o/old/installation")).toBe(false);
        }),
      );
    },
  );

  it.effect(
    "a signed-in user whose GitHub token is refused signs in again; a token is refused",
    () => {
      const w = world({
        github: (call) =>
          call.path === "/rate_limit"
            ? ok({})
            : call.path.startsWith("/user/installations/1/repositories")
              ? ok({ repositories: [] })
              : call.path === "/repos/o/r"
                ? [401, "", "{}"]
                : [404, "", "{}"],
      });
      return w.run(
        Effect.gen(function* () {
          yield* session("ses");
          const user = yield* caller(withCookies("mp_session=ses"));
          expect(yield* refusal(user.repoOn(repo("o/r")))).toEqual({
            status: 401,
            message: "Sign in again first.",
          });
          const token = yield* caller(bearer("ghp_a"));
          expect(yield* refusal(token.repoOn(repo("o/r")))).toEqual({
            status: 401,
            message: "GitHub does not take this token.",
          });
        }),
      );
    },
  );
});

describe("the App is asked under a name only when GitHub gave it for that id in the same call", () => {
  it.effect(
    "a remembered read whose name moved to another repo is read again before the App is asked",
    () => {
      // A user reads `o/old`, which GitHub follows to repo 501 at `o/r`; a route that only reads the
      // repo remembers that. Then 501 is renamed `o/moved`, and `o/r` is another repo, 1501, in
      // installation 2.
      let moved = false;
      const w = world({
        github: (call) => {
          if (call.path === "/rate_limit") return ok({});
          if (call.path.startsWith("/user/installations/1/repositories"))
            return ok({ repositories: [{ id: 501, full_name: moved ? "o/moved" : "o/r" }] });
          if (call.path === "/repos/o/old") return repoAs(501, moved ? "o/moved" : "o/r");
          if (call.path === "/repos/o/moved") return repoAs(501, "o/moved");
          if (call.path === "/repos/o/r") return repoAs(moved ? 1501 : 501, "o/r");
          if (call.path === "/repos/o/r/installation") return ok({ id: moved ? 2 : 1 });
          if (call.path === "/repos/o/moved/installation") return ok({ id: 1 });
          return [404, "", "{}"];
        },
      });
      return w.run(
        Effect.gen(function* () {
          yield* session("ses");
          const user = yield* caller(withCookies("mp_session=ses"));
          // A read of `o/old` the user's token made and remembered, with no answer of the App kept.
          yield* Effect.flatMap(Seen, (seen) =>
            Effect.flatMap(hash(`ghu_ses`), (h) =>
              seen.reads.put(`${h} o/old`, { repoId: 501, name: repo("o/r") }),
            ),
          );
          moved = true;
          // `/api/v1`'s call: the read again, and the App asked under the name GitHub gives now.
          expect(yield* user.repoOn(repo("o/old"))).toEqual({
            repoId: 501,
            name: repo("o/moved"),
            installation: Option.some(1),
          });
          expect(w.calls.some((c) => c.path === "/repos/o/r/installation")).toBe(false);
          // Another caller asking of the first repo by its new name reads its real installation.
          const other = yield* caller(bearer("ghp_b"));
          expect(yield* other.installationOn(repo("o/moved"))).toEqual(Option.some(1));
        }),
      );
    },
  );

  it.effect(
    "a remembered read outliving the App's absence is read again: the answer goes to the id GitHub gives now",
    () => {
      let moved = false;
      const w = world({
        github: (call) => {
          if (call.path === "/rate_limit") return ok({});
          if (call.path === "/repos/o/r") return repoAs(moved ? 1501 : 501, "o/r");
          if (call.path === "/repos/o/r/installation")
            return moved ? ok({ id: 2 }) : [404, "", "{}"];
          if (call.path === "/repos/o/moved") return repoAs(501, "o/moved");
          return [404, "", "{}"];
        },
      });
      return w.run(
        Effect.gen(function* () {
          const a = yield* caller(bearer("ghp_a"));
          expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.none());
          moved = true;
          // 61 seconds: the App's absence ran out, A's read of `o/r` (5 minutes) still stands.
          yield* TestClock.adjust(NOT_INSTALLED_FOR + 1000);
          expect(yield* a.repoOn(repo("o/r"))).toEqual({
            repoId: 1501,
            name: repo("o/r"),
            installation: Option.some(2),
          });
          // Repo 501, now `o/moved`, is still not installed to anyone who asks of it.
          const other = yield* caller(bearer("ghp_b"));
          expect(yield* other.installationOn(repo("o/moved"))).toEqual(Option.none());
        }),
      );
    },
  );

  it.effect(
    "a read again that names another id takes that id's shared answer, the App not asked",
    () => {
      let moved = false;
      const w = world({
        github: (call) => {
          if (call.path === "/rate_limit") return ok({});
          if (call.path === "/repos/o/r") return repoAs(moved ? 1501 : 501, "o/r");
          if (call.path === "/repos/o/r/installation")
            return moved ? ok({ id: 2 }) : [404, "", "{}"];
          return [404, "", "{}"];
        },
      });
      return w.run(
        Effect.gen(function* () {
          const a = yield* caller(bearer("ghp_a"));
          const b = yield* caller(bearer("ghp_b"));
          expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.none());
          moved = true;
          // B is told of 1501, and its installation is kept for everyone by that id.
          expect(yield* b.installationOn(repo("o/r"))).toEqual(Option.some(2));
          yield* TestClock.adjust(NOT_INSTALLED_FOR + 1000);
          expect(yield* a.installationOn(repo("o/r"))).toEqual(Option.some(2));
          expect(w.calls.filter((c) => c.path === "/repos/o/r/installation").length).toBe(2);
        }),
      );
    },
  );

  it.effect(
    "a cold call reads the repo and asks the App once each; a warm one asks neither",
    () => {
      const w = world({
        github: (call) =>
          call.path === "/rate_limit"
            ? ok({})
            : call.path === "/repos/o/r"
              ? repoAs(501, "o/r")
              : call.path === "/repos/o/r/installation"
                ? ok({ id: 1 })
                : [404, "", "{}"],
      });
      return w.run(
        Effect.gen(function* () {
          const a = yield* caller(bearer("ghp_a"));
          const count = () =>
            ["/repos/o/r", "/repos/o/r/installation"].map(
              (p) => w.calls.filter((c) => c.path === p).length,
            );
          yield* a.repoOn(repo("o/r"));
          expect(count()).toEqual([1, 1]);
          yield* a.repoOn(repo("o/r"));
          expect(count()).toEqual([1, 1]);
        }),
      );
    },
  );

  it.effect("without the App, refuses before GitHub reads the repo with the caller's token", () => {
    const w = world({ github, hostedApp: false });
    return w.run(
      Effect.gen(function* () {
        const a = yield* caller(bearer("ghp_y"));
        expect(yield* refusal(a.repoOn(repo("o/r")))).toEqual({
          status: 409,
          message: "No GitHub App yet.",
        });
        expect(w.calls.filter((c) => c.path.startsWith("/repos/"))).toEqual([]);
      }),
    );
  });
});

describe("a read GitHub forbids (an organization that wants SSO), as the Rust answers it", () => {
  const w = () =>
    world({
      github: (call) =>
        call.path === "/rate_limit"
          ? ok({})
          : call.path.startsWith("/user/installations/1/repositories")
            ? ok({ repositories: [] })
            : call.path === "/repos/o/sso"
              ? [403, "", '{"message":"Resource protected by organization SAML enforcement"}']
              : [404, "", "{}"],
    });

  it.effect(
    "a signed-in user's call on the repo is no repo, 404: the Rust reads no repo there",
    () => {
      const world_ = w();
      return world_.run(
        Effect.gen(function* () {
          yield* session("ses");
          const user = yield* caller(withCookies("mp_session=ses"));
          expect(yield* refusal(user.repo(1, repo("o/sso")))).toEqual({
            status: 404,
            message: "No repo o/sso.",
          });
        }),
      );
    },
  );

  it.effect("a token's read of it fails, 500, as the Rust's `can_read` does", () => {
    const world_ = w();
    return world_.run(
      Effect.gen(function* () {
        const a = yield* caller(bearer("ghp_a"));
        expect((yield* refusal(a.repo(1, repo("o/sso")))).status).toBe(500);
      }),
    );
  });
});

describe("repoIdIn", () => {
  it.effect("a user's: the id GitHub listed the repo with, GitHub not asked again", () => {
    const w = world({
      github: (call) =>
        call.path === "/rate_limit"
          ? ok({})
          : call.path.startsWith("/user/installations/1/repositories")
            ? ok({ repositories: [{ id: 501, full_name: "o/r" }] })
            : [404, "", "{}"],
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("ses");
        const user = yield* caller(withCookies("mp_session=ses"));
        expect(yield* user.repo(1, repo("o/r"))).toBe(1);
        const before = w.calls.length;
        // As GitHub's names are, whatever the ASCII case.
        expect(yield* user.repoIdIn(1, repo("O/R"))).toBe(501);
        expect(w.calls.slice(before)).toEqual([]);
      }),
    );
  });
});

describe("caller.repo and repoIdIn, in one call", () => {
  it.effect("give the id the rule judged, whatever GitHub answers after it", () => {
    let id = 501;
    const w = world({
      github: (call) =>
        call.path === "/rate_limit"
          ? ok({})
          : call.path.startsWith("/user/installations/1/repositories")
            ? ok({ repositories: [{ id: 501, full_name: "o/new" }] })
            : call.path === "/repos/o/old"
              ? repoAs(id, "o/new")
              : call.path === "/repos/o/new/installation"
                ? ok({ id: 1 })
                : [404, "", "{}"],
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("ses");
        for (const c of [
          yield* caller(withCookies("mp_session=ses")),
          yield* caller(bearer("ghp_a")),
        ]) {
          id = 501;
          expect(yield* c.repo(1, repo("o/old"))).toBe(1);
          // GitHub names another repo there now, and the read it remembered has run out.
          id = 777;
          yield* TestClock.adjust(SEEN_FOR + 1000);
          expect(yield* c.repoIdIn(1, repo("o/old"))).toBe(501);
        }
      }),
    );
  });
});
