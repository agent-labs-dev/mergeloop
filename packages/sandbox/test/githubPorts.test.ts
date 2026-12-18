// The runner's GitHub and credential ports over the GitHub App, against a fake GitHub: each token
// of the job's installation for its repository by id alone, with the one permission its need asks;
// taken only as GitHub says it granted it, else answered refused for custody to owe; each call made
// with the token it is given, never minting nor revoking one; what each answers; and that a
// failure is never read as a refusal where GitHub may have acted.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import type { App, Granted, Scope } from "@mergeloop/github";
import {
  App as AppService,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
} from "@mergeloop/github";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import { TestClock } from "effect/testing";
import * as C from "../src/custody.ts";
import * as GP from "../src/githubPorts.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import { harness, PR, requestOf, settle } from "../src/testing.ts";

/** The token a stretch's call is given. */
const TOKEN = "fake-stretch-token";

const NEW = "c".repeat(40);
const INTENT = { ref: "refs/heads/feat", expectedOld: "", newSha: NEW };
const INSTALLATION = 7;
const REPO = 42;

type Answer = readonly [number, unknown];

type Answering = (method: string, path: string, body: string) => Answer | undefined;

/**
 * A fake GitHub: each request recorded, each answered by `answer`; a revoke, 204 by default. A
 * request `gate` names waits on what it gives before it is answered.
 */
const fakeGitHub = (
  answer: Answering,
  gate: (method: string, path: string) => Effect.Effect<void> | undefined = () => undefined,
) => {
  const calls: Array<{ method: string; path: string; body: string; token: string }> = [];
  const http = HttpClient.make((request, url) =>
    Effect.andThen(
      gate(request.method, url.pathname) ?? Effect.void,
      Effect.sync(() => {
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const auth = request.headers.authorization ?? "";
        calls.push({
          method: request.method,
          path: url.pathname,
          body,
          token: auth.replace(/^(Bearer|token) /, ""),
        });
        const [status, json] =
          answer(request.method, url.pathname, body) ??
          (request.method === "DELETE" ? [204, null] : [404, { message: "Not Found" }]);
        return HttpClientResponse.fromWeb(
          request,
          new Response(json === null ? null : JSON.stringify(json), {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  );
  return { http, calls };
};

/** What the fake App's mint answers for `scope`: by default, all of it granted as asked. */
type Minting = (
  scope: Scope,
) => Effect.Effect<{ expiresAtMs?: number | null; granted?: Partial<Granted> }, unknown>;

const EXPIRES = "2026-12-18T12:00:00Z";

const asAsked = (scope: Scope): Granted => ({
  repositorySelection: "selected",
  repositoryIds: scope.repository_ids,
  permissions: { ...scope.permissions, metadata: "read" },
});

/**
 * A fake App of installation 7 alone: each mint recorded, each token `fake-scoped-token-<n>`.
 * Another installation is not found; an installation-wide token is never asked for.
 */
const fakeApp = (minting: Minting) => {
  const mints: Array<readonly [number, Scope]> = [];
  const app = {
    appId: 1,
    jwt: Effect.succeed(Redacted.make("fake-jwt")),
    mint: (installationId: number, scope?: Scope) => {
      if (scope === undefined) return Effect.die("an installation-wide token");
      mints.push([installationId, scope]);
      if (installationId !== INSTALLATION)
        return Effect.fail(new GitHubNotFound({ what: `installation ${installationId}` }));
      const n = mints.length;
      return Effect.map(minting(scope), (m) => ({
        token: Redacted.make(`fake-scoped-token-${n}`),
        expiresAt: EXPIRES,
        expiresAtMs: m.expiresAtMs === null ? undefined : (m.expiresAtMs ?? Date.parse(EXPIRES)),
        granted: { ...asAsked(scope), ...m.granted },
      }));
    },
    get: () => Effect.die("not asked"),
    botLogin: Effect.die("not asked"),
  } as unknown as App["Service"];
  return { app, mints };
};

/** A job the object holds: its request and what was derived of its PR. */
const jobOf = (): R.Job => {
  const request = requestOf("rebase");
  const d = J.derive(request, PR);
  if (d._tag !== "Job") throw new Error(d.reason);
  return { request, digest: "d", attempt: 1, acceptedAt: 0, derived: d.job } as unknown as R.Job;
};

const REST_PR = {
  number: 5,
  title: "t",
  body: null,
  maintainer_can_modify: true,
  base: { repo: { id: REPO, full_name: "o/r" } },
  head: { sha: PR.headSha, ref: "feat", repo: { id: REPO, full_name: "o/r" } },
};

const portsOf = (
  answer: Answering,
  /** The job the object holds; `null`, none. */
  job: R.Job | null = jobOf(),
  minting: Minting = () => Effect.succeed({}),
  gate?: Parameters<typeof fakeGitHub>[1],
) => {
  const gh = fakeGitHub(answer, gate);
  const a = fakeApp(minting);
  return {
    ...GP.make({ app: a.app, http: gh.http, job: Effect.succeed(job ?? undefined) }),
    gh,
    mints: a.mints,
    /** The requests sent, once every fiber a call started has run. */
    lines: Effect.andThen(
      settled,
      Effect.sync(() => gh.calls.map((c) => `${c.method} ${c.path} ${c.token}`)),
    ),
  };
};

/** Lets every fiber a call started run to its end. */
const settled = Effect.gen(function* () {
  for (let i = 0; i < 200; i++) yield* Effect.yieldNow;
});

const scope = (permissions: Scope["permissions"]) =>
  [INSTALLATION, { repository_ids: [REPO], permissions }] as const;

describe("the runner's GitHub", () => {
  it.effect(
    "reads the PR by its repository's id with the token it is given, minting and revoking none",
    () =>
      Effect.gen(function* () {
        const p = portsOf(() => [200, REST_PR]);
        expect(yield* p.github.readPr(requestOf("rebase"), TOKEN)).toEqual(
          JR.Did({
            number: 5,
            baseRepoId: REPO,
            baseFullName: "o/r",
            headSha: PR.headSha,
            headRepoId: REPO,
            headFullName: "o/r",
            headRef: "feat",
            maintainerCanModify: true,
            title: "t",
            body: "",
          }),
        );
        expect(p.mints).toEqual([]);
        expect(yield* p.lines).toEqual([`GET /repositories/${REPO}/pulls/5 ${TOKEN}`]);
      }),
  );

  it.effect(
    "reads a fork's PR whose fork is gone; a field not as GitHub documents it is unknown",
    () =>
      Effect.gen(function* () {
        const gone = portsOf(() => [200, { ...REST_PR, head: { ...REST_PR.head, repo: null } }]);
        expect(yield* gone.github.readPr(requestOf("rebase"), TOKEN)).toMatchObject({
          _tag: "Did",
          value: { headRepoId: null, headFullName: null },
        });
        const { body: _, ...noBody } = REST_PR;
        const head = (h: object) => ({ ...REST_PR, head: { ...REST_PR.head, ...h } });
        for (const answer of [
          [200, { ...REST_PR, base: {} }],
          [200, { ...REST_PR, maintainer_can_modify: "yes" }],
          [200, { ...REST_PR, number: 0 }],
          [200, { ...REST_PR, number: -5 }],
          [200, { ...REST_PR, base: { repo: { id: 0, full_name: "o/r" } } }],
          [200, { ...REST_PR, base: { repo: { id: REPO, full_name: "o" } } }],
          [200, { ...REST_PR, title: 5 }],
          [200, noBody],
          [200, { ...REST_PR, body: 5 }],
          [200, head({ sha: "abc" })],
          [200, head({ ref: 5 })],
          [200, head({ repo: { id: 0, full_name: "o/r" } })],
          [200, head({ repo: { id: REPO, full_name: null } })],
          [200, head({ repo: { id: null, full_name: "o/r" } })],
          [200, head({ repo: { id: REPO, full_name: "or" } })],
          [200, head({ repo: undefined })],
          [404, { message: "Not Found" }],
        ] as const) {
          const p = portsOf(() => answer);
          expect(
            yield* p.github.readPr(requestOf("rebase"), TOKEN),
            JSON.stringify(answer),
          ).toEqual(JR.Unknown);
        }
      }),
  );

  it.effect(
    "reads a branch by its ref, each segment encoded, only where the answer is that ref and a commit",
    () =>
      Effect.gen(function* () {
        for (const [branch, path] of [
          ["feat", "heads/feat"],
          ["main#feat", "heads/main%23feat"],
          ["100%", "heads/100%25"],
          ["a%23b/c", "heads/a%2523b/c"],
        ] as const) {
          const ref = `refs/heads/${branch}`;
          const p = portsOf((method) =>
            method === "GET" ? [200, { ref, object: { type: "commit", sha: NEW } }] : undefined,
          );
          expect(yield* p.github.branchSha(ref, TOKEN), branch).toEqual(JR.Did(NEW));
          expect(yield* p.lines).toEqual([`GET /repositories/${REPO}/git/ref/${path} ${TOKEN}`]);
        }
        for (const read of [
          { ref: "refs/heads/main", object: { type: "commit", sha: NEW } },
          { ref: "refs/heads/feat", object: { type: "tag", sha: NEW } },
          { ref: "refs/heads/feat", object: { type: "commit", sha: "abc" } },
          { ref: "refs/heads/feat", object: { type: "commit" } },
          [{ ref: "refs/heads/feat", object: { type: "commit", sha: NEW } }],
        ]) {
          const p = portsOf((method) => (method === "GET" ? [200, read] : undefined));
          expect(yield* p.github.branchSha("refs/heads/feat", TOKEN), JSON.stringify(read)).toEqual(
            JR.Unknown,
          );
        }
      }),
  );

  it.effect("makes no call for a ref the runner's branch check refuses, nor without a job", () =>
    Effect.gen(function* () {
      for (const ref of [
        "refs/tags/v1",
        "refs/pull/5/head",
        "refs/heads/",
        "refs/heads/a/../b",
        "refs/heads/./a",
        "refs/heads/a//b",
        "refs/heads/a?b",
        "refs/heads/a b",
        "heads/a",
      ]) {
        const p = portsOf(() => [200, {}]);
        expect(yield* p.github.branchSha(ref, TOKEN), ref).toEqual(JR.Unknown);
        const intent = { ref, expectedOld: PR.headSha, newSha: NEW };
        expect(yield* p.github.updateBranch(intent, TOKEN), ref).toEqual(JR.Unknown);
        expect(p.gh.calls).toEqual([]);
      }
      const none = portsOf(() => [200, {}], null);
      expect(yield* none.github.branchSha("refs/heads/feat", TOKEN)).toEqual(JR.Unknown);
      expect(none.gh.calls).toEqual([]);
    }),
  );

  const intent = { ...INTENT, expectedOld: PR.headSha };
  const moving =
    (repo: unknown, move: unknown) =>
    (method: string, path: string): Answer | undefined =>
      method === "GET" && path === `/repositories/${REPO}`
        ? [200, repo]
        : path === "/graphql"
          ? [200, move]
          : undefined;
  const MOVED = { data: { updateRefs: { clientMutationId: null } } };

  it.effect("moves the branch only from the commit it expects, with the token it is given", () =>
    Effect.gen(function* () {
      const p = portsOf(moving({ id: REPO, node_id: "R_fake" }, MOVED));
      expect(yield* p.github.updateBranch(intent, TOKEN)).toEqual(JR.Did());
      expect(yield* p.lines).toEqual([
        `GET /repositories/${REPO} ${TOKEN}`,
        `POST /graphql ${TOKEN}`,
      ]);
      const move = p.gh.calls.find((c) => c.path === "/graphql");
      expect(JSON.parse(move?.body ?? "{}").variables).toEqual({
        repo: "R_fake",
        updates: [{ name: "refs/heads/feat", beforeOid: PR.headSha, afterOid: NEW, force: true }],
      });
    }),
  );

  it.effect(
    "reads a refusal, an answer with errors, or another repository's answer as unknown",
    () =>
      Effect.gen(function* () {
        const repo = { id: REPO, node_id: "R_fake" };
        const errors = [{ message: "Expected branch to point to another commit" }];
        for (const [what, answer] of [
          ["refused", moving(repo, { errors })],
          ["errors beside its object", moving(repo, { ...MOVED, errors })],
          ["no object", moving(repo, { data: { updateRefs: null } })],
        ] as const) {
          const p = portsOf(answer);
          expect(yield* p.github.updateBranch(intent, TOKEN), what).toEqual(JR.Unknown);
        }
        for (const read of [
          { id: REPO + 1, node_id: "R_fake" },
          { id: REPO, node_id: "" },
          { id: REPO },
        ]) {
          const p = portsOf(moving(read, MOVED));
          expect(yield* p.github.updateBranch(intent, TOKEN), JSON.stringify(read)).toEqual(
            JR.Unknown,
          );
          expect(p.gh.calls.map((c) => c.path)).not.toContain("/graphql");
        }
      }),
  );

  it.effect("sends nothing but the call: no revoke, whatever the call answers or dies of", () =>
    Effect.gen(function* () {
      for (const answer of [
        [200, REST_PR],
        [422, { message: "no" }],
        [401, { message: "Bad credentials" }],
      ] as const) {
        const p = portsOf(() => answer);
        yield* p.github.readPr(requestOf("rebase"), TOKEN);
        expect((yield* p.lines).filter((l) => l.startsWith("DELETE"))).toEqual([]);
      }
      const dying = portsOf(
        () => [200, REST_PR],
        jobOf(),
        undefined,
        (method) => (method === "GET" ? Effect.die("the client broke") : undefined),
      );
      const exit = yield* Effect.exit(dying.github.readPr(requestOf("rebase"), TOKEN));
      expect(exit._tag).toBe("Failure");
      expect(dying.gh.calls).toEqual([]);
    }),
  );
});

describe("the runner's credentials", () => {
  it.effect(
    "mint a token of the job's repository by its id alone, with the one permission its need asks",
    () =>
      Effect.gen(function* () {
        const p = portsOf(() => undefined);
        expect(yield* p.credentials.mint("read")).toEqual(
          JR.Did({ token: "fake-scoped-token-1", expiresAt: Date.parse(EXPIRES) }),
        );
        for (const need of ["write", "pr", "branch", "move"] as const)
          expect((yield* p.credentials.mint(need))._tag, need).toBe("Did");
        expect(p.mints).toEqual([
          scope({ contents: "read" }),
          scope({ contents: "write" }),
          scope({ pull_requests: "read" }),
          scope({ contents: "read" }),
          scope({ contents: "write" }),
        ]);
        expect(p.gh.calls).toEqual([]);
      }),
  );

  it.effect(
    "answer a token not granted as asked, or with no expiry, refused for custody to owe, sending nothing",
    () =>
      Effect.gen(function* () {
        for (const answer of [
          { granted: { repositorySelection: "all" } },
          { granted: { repositorySelection: undefined } },
          { granted: { repositoryIds: [REPO, REPO + 1] } },
          { granted: { repositoryIds: [REPO, REPO] } },
          { granted: { repositoryIds: [REPO + 1] } },
          { granted: { repositoryIds: [] } },
          { granted: { repositoryIds: undefined } },
          { granted: { permissions: { pull_requests: "write", metadata: "read" } } },
          { granted: { permissions: { pull_requests: "read", issues: "read" } } },
          { granted: { permissions: { pull_requests: "read", metadata: "write" } } },
          { granted: { permissions: { metadata: "read" } } },
          { granted: { permissions: undefined } },
          { expiresAtMs: null },
          // An expiry GitHub gave that is already past, on a grant not as asked: owed all the same.
          { expiresAtMs: 0, granted: { repositorySelection: "all" } },
        ] as ReadonlyArray<{ expiresAtMs?: number | null; granted?: Partial<Granted> }>) {
          const p = portsOf(
            () => undefined,
            jobOf(),
            () => Effect.succeed(answer),
          );
          const minted = yield* p.credentials.mint("pr");
          expect(minted, JSON.stringify(answer)).toMatchObject({
            _tag: "Did",
            value: { token: "fake-scoped-token-1", refused: true },
          });
          // One with no expiry is owed for the hour GitHub takes a token.
          if (minted._tag === "Did")
            expect(minted.value.expiresAt).toBe(
              answer.expiresAtMs === undefined ? Date.parse(EXPIRES) : C.TOKEN_LIFE_MS,
            );
          expect(p.gh.calls).toEqual([]);
        }
        const noMetadata = portsOf(
          () => undefined,
          jobOf(),
          () => Effect.succeed({ granted: { permissions: { pull_requests: "read" } } }),
        );
        expect(yield* noMetadata.credentials.mint("pr")).toEqual(
          JR.Did({ token: "fake-scoped-token-1", expiresAt: Date.parse(EXPIRES) }),
        );
      }),
  );

  it.effect("did not mint only where nothing was: no job, or GitHub refused the one request", () =>
    Effect.gen(function* () {
      const none = portsOf(() => undefined, null);
      expect(yield* none.credentials.mint("read")).toEqual(JR.DidNot());
      expect(none.mints).toEqual([]);
      for (const [e, answer] of [
        [new GitHubNotFound({ what: "installation 7" }), JR.DidNot()],
        [new GitHubRateLimited({ until: DateTime.makeUnsafe(0) }), JR.DidNot()],
        [new GitHubFailed({ reason: "the answer was lost" }), JR.Unknown],
      ] as const) {
        const p = portsOf(
          () => undefined,
          jobOf(),
          () => Effect.fail(e),
        );
        expect(yield* p.credentials.mint("read"), e._tag).toEqual(answer);
        expect(p.gh.calls).toEqual([]);
      }
    }),
  );

  it.effect("mint whole once begun: an interrupt lands only after the mint is answered", () =>
    Effect.gen(function* () {
      const minting = yield* Deferred.make<void>();
      const p = portsOf(
        () => undefined,
        jobOf(),
        () => Effect.andThen(Deferred.await(minting), Effect.succeed({})),
      );
      const fiber = yield* Effect.forkChild(p.credentials.mint("move"));
      yield* settle;
      const stopping = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* settle;
      expect(stopping.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(minting, undefined);
      yield* Fiber.join(stopping);
      expect(p.mints).toEqual([scope({ contents: "write" })]);
    }),
  );

  it.effect("revoke a token in one request: did once GitHub no longer takes it; else unknown", () =>
    Effect.gen(function* () {
      const ok = portsOf(() => undefined);
      expect(yield* ok.credentials.revoke("fake-scoped-token")).toEqual(JR.Did());
      expect(yield* ok.lines).toEqual(["DELETE /installation/token fake-scoped-token"]);
      const gone = portsOf(() => [401, { message: "Bad credentials" }]);
      expect(yield* gone.credentials.revoke("fake-scoped-token")).toEqual(JR.Did());
      for (const answer of [
        [422, { message: "Unprocessable" }],
        [307, null],
        [502, {}],
      ] as const) {
        const p = portsOf(() => answer);
        expect(yield* p.credentials.revoke("fake-scoped-token"), `${answer[0]}`).toEqual(
          JR.Unknown,
        );
        expect(p.gh.calls.length).toBe(1);
      }
    }),
  );
});

describe("the permission each need asks", () => {
  it("is the one its stretch or window needs: a read never on a write's token", () => {
    const job = jobOf();
    expect(
      (["read", "write", "pr", "branch", "move"] as const).map((n) => C.permissionsOf(n, job)),
    ).toEqual([
      { contents: "read" },
      { contents: "write" },
      { pull_requests: "read" },
      { contents: "read" },
      { contents: "write" },
    ]);
  });
});

describe("a PR whose head branch the runner cannot take", () => {
  it.effect(
    "is read as GitHub gives it, and the job refused by name, once, nothing asked again",
    () =>
      Effect.gen(function* () {
        const named = { ...REST_PR, head: { ...REST_PR.head, ref: "feat/café" } };
        const p = portsOf(() => [200, named]);
        expect(yield* p.github.readPr(requestOf("rebase"), TOKEN)).toMatchObject({
          _tag: "Did",
          value: { headRef: "feat/café" },
        });
        for (const ref of ["feat/café", "", "../x", "a b"])
          expect(J.derive(requestOf("rebase"), { ...PR, headRef: ref }), ref).toEqual({
            _tag: "Refused",
            reason: "head branch",
          });
        // The runner reads the PR once, starts nothing, and ends the job refused, saying why.
        const h = harness();
        let reads = 0;
        const runner = yield* JR.make(h.storage, h.alarm, {
          ...h.ports,
          github: {
            ...h.ports.github,
            readPr: () =>
              Effect.sync(() => {
                reads++;
                return JR.Did({ ...PR, headRef: "feat/café" });
              }),
          },
        });
        expect(yield* runner.start(requestOf("rebase"))).toMatchObject({ _tag: "Accepted" });
        yield* runner.settled;
        expect(h.s.job?.phase).toMatchObject({
          result: { _tag: "Failure", failure: "Refused", reason: "head branch" },
        });
        expect([reads, h.started]).toEqual([1, []]);
      }),
  );
});

describe("the ports' tokens", () => {
  it.effect(
    "reach no log at any level, and no answer but the mint's own, through the App itself",
    () => {
      const logs: Array<string> = [];
      const capture = Logger.make((o) => {
        logs.push(Logger.formatLogFmt.log(o));
      });
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const secrets = new Set<string>();
      const answers: Array<unknown> = [];
      const repo = { id: REPO, node_id: "R_fake" };
      const ref = { ref: "refs/heads/feat", object: { type: "commit", sha: NEW } };
      const moved = {
        data: {
          updateRefs: { clientMutationId: null },
          rateLimit: { cost: 1, remaining: 4999, resetAt: EXPIRES },
        },
      };
      /** GitHub as each scenario answers it, the mint aside. */
      const scenarios: ReadonlyArray<() => Answering> = [
        () => (_method, path) =>
          path === `/repositories/${REPO}/pulls/5`
            ? [200, REST_PR]
            : path.startsWith(`/repositories/${REPO}/git/ref/`)
              ? [200, ref]
              : path === `/repositories/${REPO}`
                ? [200, repo]
                : path === "/graphql"
                  ? [200, moved]
                  : undefined,
        // Every answer a refusal that echoes the token it came with, the revoke's too.
        () => () => [422, { message: [...secrets].join(" ") }],
        // A 5xx first, and the request sent again.
        () => {
          let first = true;
          return (method) => {
            // The revoke answered a 5xx that echoes the token: sent once, and dropped.
            if (method === "DELETE") return [502, { message: [...secrets].join(" ") }];
            if (first) {
              first = false;
              return [502, {}];
            }
            return [200, REST_PR];
          };
        },
      ];
      const work = Effect.gen(function* () {
        yield* Effect.logTrace("the ports' calls");
        for (const scenario of scenarios) {
          const answer = scenario();
          let n = 0;
          const gh = fakeGitHub((method, path, body) => {
            if (method === "POST" && path === `/app/installations/${INSTALLATION}/access_tokens`) {
              const asked = JSON.parse(body) as Scope;
              n++;
              return [
                201,
                {
                  token: `fake-scoped-token-${n}`,
                  expires_at: EXPIRES,
                  repository_selection: "selected",
                  repositories: asked.repository_ids.map((id) => ({ id })),
                  permissions: { ...asked.permissions, metadata: "read" },
                },
              ];
            }
            return answer(method, path, body);
          });
          for (let i = 1; i <= 8; i++) secrets.add(`fake-scoped-token-${i}`);
          const app = yield* Effect.provide(
            AppService.use((a) => Effect.succeed(a)),
            AppService.layer({ appId: 1, privateKey: Redacted.make(pem) }).pipe(
              Layer.provide(Layer.succeed(HttpClient.HttpClient, gh.http)),
            ),
          );
          const p = GP.make({ app, http: gh.http, job: Effect.succeed(jobOf()) });
          for (const need of ["pr", "branch", "move"] as const) {
            const minted = yield* p.credentials.mint(need);
            if (minted._tag !== "Did") {
              answers.push(minted);
              continue;
            }
            const token = minted.value.token;
            if (need === "pr") answers.push(yield* p.github.readPr(requestOf("rebase"), token));
            if (need === "branch")
              answers.push(yield* p.github.branchSha("refs/heads/feat", token));
            if (need === "move")
              answers.push(
                yield* p.github.updateBranch({ ...INTENT, expectedOld: PR.headSha }, token),
              );
            answers.push(yield* p.credentials.revoke(token));
          }
          for (const c of gh.calls) if (c.token !== "") secrets.add(c.token);
        }
      });
      return Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(work);
        for (let i = 0; i < 200 && fiber.pollUnsafe() === undefined; i++) {
          yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
          yield* TestClock.adjust("1 second");
        }
        yield* Fiber.join(fiber);
        const text = logs.join("\n");
        // Each kind of line a token could ride on was written.
        expect(text).toContain("the ports' calls");
        expect(text).toContain("GitHub request failed, retrying");
        expect(text).toContain("GraphQL cost");
        expect(answers.some((a) => (a as JR.Answer)._tag === "Did")).toBe(true);
        for (const secret of secrets) {
          expect(text, "a log").not.toContain(secret);
          expect(JSON.stringify(answers), "an answer").not.toContain(secret);
        }
      }).pipe(
        Effect.provideService(References.MinimumLogLevel, "All"),
        Effect.provide(Logger.layer([capture])),
      );
    },
    60_000,
  );
});
