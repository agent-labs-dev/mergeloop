// The runner's GitHub and credential ports over the GitHub App, against a fake GitHub: each call
// made with a token of the job's installation for its repository by id alone, with only the
// permission it needs, taken only as GitHub says it granted it and revoked once the call ends;
// what each answers; and that a failure is never read as a refusal where GitHub may have acted.
import { describe, expect, it } from "@effect/vitest";
import type { App, Granted, Scope } from "@mergeloop/github";
import { GitHubFailed, GitHubNotFound, GitHubRateLimited } from "@mergeloop/github";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import * as GP from "../src/githubPorts.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import { PR, requestOf } from "../src/testing.ts";

const NEW = "c".repeat(40);
const INTENT = { ref: "refs/heads/feat", expectedOld: "", newSha: NEW };
const INSTALLATION = 7;
const REPO = 42;

type Answer = readonly [number, unknown];

/** A fake GitHub: each request recorded, each answered by `answer`; a revoke, 204 by default. */
const fakeGitHub = (answer: (method: string, path: string) => Answer | undefined) => {
  const calls: Array<{ method: string; path: string; body: string; token: string }> = [];
  const http = HttpClient.make((request, url) =>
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
        answer(request.method, url.pathname) ??
        (request.method === "DELETE" ? [204, null] : [404, { message: "Not Found" }]);
      return HttpClientResponse.fromWeb(
        request,
        new Response(json === null ? null : JSON.stringify(json), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  return { http, calls };
};

/** What the fake App's mint answers for `scope`: by default, all of it granted as asked. */
type Minting = (
  scope: Scope,
) => Effect.Effect<{ expiresAt?: string; granted?: Partial<Granted> }, unknown>;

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
        expiresAt: m.expiresAt ?? "2026-12-18T12:00:00Z",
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
  answer: (method: string, path: string) => Answer | undefined,
  /** The job the object holds; `null`, none. */
  job: R.Job | null = jobOf(),
  minting: Minting = () => Effect.succeed({}),
) => {
  const gh = fakeGitHub(answer);
  const a = fakeApp(minting);
  return {
    ...GP.make({ app: a.app, http: gh.http, job: Effect.succeed(job ?? undefined) }),
    gh,
    mints: a.mints,
    lines: () => gh.calls.map((c) => `${c.method} ${c.path} ${c.token}`),
  };
};

const scope = (permissions: Scope["permissions"]) =>
  [INSTALLATION, { repository_ids: [REPO], permissions }] as const;

describe("the runner's GitHub", () => {
  it.effect(
    "reads the PR by its repository's id, with a token of it for pull requests alone, revoked once read",
    () =>
      Effect.gen(function* () {
        const p = portsOf(() => [200, REST_PR]);
        expect(yield* p.github.readPr(requestOf("rebase"))).toEqual(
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
        expect(p.mints).toEqual([scope({ pull_requests: "read" })]);
        expect(p.lines()).toEqual([
          `GET /repositories/${REPO}/pulls/5 fake-scoped-token-1`,
          "DELETE /installation/token fake-scoped-token-1",
        ]);
      }),
  );

  it.effect(
    "reads a fork's PR whose fork is gone; a field not as GitHub documents it is unknown",
    () =>
      Effect.gen(function* () {
        const gone = portsOf(() => [200, { ...REST_PR, head: { ...REST_PR.head, repo: null } }]);
        expect(yield* gone.github.readPr(requestOf("rebase"))).toMatchObject({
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
          [200, head({ ref: "" })],
          [200, head({ ref: "../x" })],
          [200, head({ ref: "a b" })],
          [200, head({ repo: { id: 0, full_name: "o/r" } })],
          [200, head({ repo: { id: REPO, full_name: null } })],
          [200, head({ repo: { id: null, full_name: "o/r" } })],
          [200, head({ repo: { id: REPO, full_name: "or" } })],
          [200, head({ repo: undefined })],
          [404, { message: "Not Found" }],
        ] as const) {
          const p = portsOf(() => answer);
          expect(yield* p.github.readPr(requestOf("rebase")), JSON.stringify(answer)).toEqual(
            JR.Unknown,
          );
          expect(p.lines().at(-1)).toBe("DELETE /installation/token fake-scoped-token-1");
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
          expect(yield* p.github.branchSha(ref), branch).toEqual(JR.Did(NEW));
          expect(p.mints).toEqual([scope({ contents: "read" })]);
          expect(p.lines()).toEqual([
            `GET /repositories/${REPO}/git/ref/${path} fake-scoped-token-1`,
            "DELETE /installation/token fake-scoped-token-1",
          ]);
        }
        for (const read of [
          { ref: "refs/heads/main", object: { type: "commit", sha: NEW } },
          { ref: "refs/heads/feat", object: { type: "tag", sha: NEW } },
          { ref: "refs/heads/feat", object: { type: "commit", sha: "abc" } },
          { ref: "refs/heads/feat", object: { type: "commit" } },
          [{ ref: "refs/heads/feat", object: { type: "commit", sha: NEW } }],
        ]) {
          const p = portsOf((method) => (method === "GET" ? [200, read] : undefined));
          expect(yield* p.github.branchSha("refs/heads/feat"), JSON.stringify(read)).toEqual(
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
        expect(yield* p.github.branchSha(ref), ref).toEqual(JR.Unknown);
        const intent = { ref, expectedOld: PR.headSha, newSha: NEW };
        expect(yield* p.github.updateBranch(intent), ref).toEqual(JR.Unknown);
        expect([p.gh.calls, p.mints]).toEqual([[], []]);
      }
      const none = portsOf(() => [200, {}], null);
      expect(yield* none.github.branchSha("refs/heads/feat")).toEqual(JR.Unknown);
      expect([none.gh.calls, none.mints]).toEqual([[], []]);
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

  it.effect(
    "moves the branch only from the commit it expects, with a token of it for contents write alone",
    () =>
      Effect.gen(function* () {
        const p = portsOf(moving({ id: REPO, node_id: "R_fake" }, MOVED));
        expect(yield* p.github.updateBranch(intent)).toEqual(JR.Did());
        expect(p.mints).toEqual([scope({ contents: "write" })]);
        expect(p.lines()).toEqual([
          `GET /repositories/${REPO} fake-scoped-token-1`,
          "POST /graphql fake-scoped-token-1",
          "DELETE /installation/token fake-scoped-token-1",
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
          expect(yield* p.github.updateBranch(intent), what).toEqual(JR.Unknown);
          expect(p.lines().at(-1)).toBe("DELETE /installation/token fake-scoped-token-1");
        }
        for (const read of [
          { id: REPO + 1, node_id: "R_fake" },
          { id: REPO, node_id: "" },
          { id: REPO },
        ]) {
          const p = portsOf(moving(read, MOVED));
          expect(yield* p.github.updateBranch(intent), JSON.stringify(read)).toEqual(JR.Unknown);
          expect(p.gh.calls.map((c) => c.path)).not.toContain("/graphql");
        }
      }),
  );

  it.effect("takes a token only as GitHub granted it: else revokes it and reads nothing", () =>
    Effect.gen(function* () {
      for (const granted of [
        { repositorySelection: "all" },
        { repositorySelection: undefined },
        { repositoryIds: [REPO, REPO + 1] },
        { repositoryIds: [REPO + 1] },
        { repositoryIds: [] },
        { repositoryIds: undefined },
        { permissions: { pull_requests: "write", metadata: "read" } },
        { permissions: { pull_requests: "read", issues: "read" } },
        { permissions: { pull_requests: "read", metadata: "write" } },
        { permissions: { metadata: "read" } },
        { permissions: undefined },
      ] as ReadonlyArray<Partial<Granted>>) {
        const p = portsOf(
          () => [200, REST_PR],
          jobOf(),
          () => Effect.succeed({ granted }),
        );
        expect(yield* p.github.readPr(requestOf("rebase")), JSON.stringify(granted)).toEqual(
          JR.Unknown,
        );
        expect(p.lines()).toEqual(["DELETE /installation/token fake-scoped-token-1"]);
      }
      const noMetadata = portsOf(
        () => [200, REST_PR],
        jobOf(),
        () => Effect.succeed({ granted: { permissions: { pull_requests: "read" } } }),
      );
      expect((yield* noMetadata.github.readPr(requestOf("rebase")))._tag).toBe("Did");
    }),
  );

  it.effect("reads nothing where no token was minted", () =>
    Effect.gen(function* () {
      for (const e of [
        new GitHubNotFound({ what: "installation 7" }),
        new GitHubFailed({ reason: "the answer was lost" }),
      ]) {
        const p = portsOf(
          () => [200, REST_PR],
          jobOf(),
          () => Effect.fail(e),
        );
        expect(yield* p.github.readPr(requestOf("rebase"))).toEqual(JR.Unknown);
        expect(p.gh.calls).toEqual([]);
      }
    }),
  );
});

describe("the runner's credentials", () => {
  it.effect("mint a token of the job's repository by its id alone, with contents alone", () =>
    Effect.gen(function* () {
      const p = portsOf(() => undefined);
      expect(yield* p.credentials.mint("read")).toEqual(
        JR.Did({ token: "fake-scoped-token-1", expiresAt: Date.parse("2026-12-18T12:00:00Z") }),
      );
      expect((yield* p.credentials.mint("write"))._tag).toBe("Did");
      expect(p.mints).toEqual([scope({ contents: "read" }), scope({ contents: "write" })]);
      expect(p.gh.calls).toEqual([]);
    }),
  );

  it.effect("take a token only as GitHub granted it with an expiry: else revoke it", () =>
    Effect.gen(function* () {
      for (const answer of [
        { granted: { permissions: { contents: "read", metadata: "read" } } },
        { granted: { permissions: { contents: "write", pull_requests: "read" } } },
        { granted: { repositorySelection: "all" } },
        { granted: { repositoryIds: [REPO + 1] } },
        { expiresAt: "" },
        { expiresAt: "not a time" },
      ] as ReadonlyArray<{ expiresAt?: string; granted?: Partial<Granted> }>) {
        const p = portsOf(
          () => undefined,
          jobOf(),
          () => Effect.succeed(answer),
        );
        expect(yield* p.credentials.mint("write"), JSON.stringify(answer)).toEqual(JR.Unknown);
        expect(p.lines()).toEqual(["DELETE /installation/token fake-scoped-token-1"]);
      }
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

  it.effect("revoke a token: did once GitHub no longer takes it; a failure is unknown", () =>
    Effect.gen(function* () {
      const ok = portsOf(() => undefined);
      expect(yield* ok.credentials.revoke("fake-scoped-token")).toEqual(JR.Did());
      expect(ok.lines()).toEqual(["DELETE /installation/token fake-scoped-token"]);
      const gone = portsOf(() => [401, { message: "Bad credentials" }]);
      expect(yield* gone.credentials.revoke("fake-scoped-token")).toEqual(JR.Did());
      const refused = portsOf(() => [422, { message: "Unprocessable" }]);
      expect(yield* refused.credentials.revoke("fake-scoped-token")).toEqual(JR.Unknown);
      const redirected = portsOf(() => [307, null]);
      expect(yield* redirected.credentials.revoke("fake-scoped-token")).toEqual(JR.Unknown);
    }),
  );
});

describe("the runner's credentials, as GitHub fails", () => {
  it.effect("revoke a token GitHub answers only with 5xx: unknown", () =>
    Effect.gen(function* () {
      const p = portsOf(() => [502, {}]);
      const fiber = yield* Effect.forkChild(p.credentials.revoke("fake-scoped-token"));
      for (let i = 0; i < 80; i++) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
        yield* TestClock.adjust("1 second");
      }
      expect(yield* Fiber.join(fiber)).toEqual(JR.Unknown);
      expect(p.gh.calls.length).toBeGreaterThan(1);
    }),
  );
});

describe("the ports' tokens", () => {
  it.effect("reach no log and no answer but the mint's own", () => {
    const logs: Array<string> = [];
    const capture = Logger.make((o) => {
      logs.push(Logger.formatLogFmt.log(o));
    });
    return Effect.gen(function* () {
      yield* Effect.logInfo("the ports' calls");
      const answers: Array<unknown> = [];
      for (const [status, body] of [
        [200, REST_PR],
        [422, { message: "fake-scoped-token-1" }],
        [404, { message: "Not Found" }],
      ] as const) {
        for (const minting of [
          () => Effect.succeed({}),
          () => Effect.succeed({ granted: { repositorySelection: "all" } }),
          () => Effect.succeed({ expiresAt: "no" }),
        ] as ReadonlyArray<Minting>) {
          const p = portsOf(() => [status, body], jobOf(), minting);
          answers.push(yield* p.github.readPr(requestOf("rebase")));
          answers.push(yield* p.github.branchSha("refs/heads/feat"));
          answers.push(yield* p.github.updateBranch({ ...INTENT, expectedOld: PR.headSha }));
          answers.push(yield* p.credentials.revoke("fake-scoped-token-0"));
          const minted = yield* p.credentials.mint("write");
          if (minted._tag !== "Did") answers.push(minted);
        }
      }
      // The fake GitHub echoes a token in one answer's message, as no answer the ports keep.
      expect(JSON.stringify(answers)).not.toContain("fake-scoped-token");
    }).pipe(
      Effect.provide(Logger.layer([capture])),
      Effect.andThen(
        Effect.sync(() => {
          expect(logs.join("\n")).toContain("the ports' calls");
          expect(logs.join("\n")).not.toContain("fake-scoped-token");
        }),
      ),
    );
  });
});
