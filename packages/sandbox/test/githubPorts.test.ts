// The runner's GitHub and credential ports over the GitHub App, against a fake GitHub: each call
// made as the job's installation about its repository by id, what each answers, and that a
// failure is never read as a refusal where GitHub may still have acted.
import { describe, expect, it } from "@effect/vitest";
import type { App } from "@mergeloop/github";
import { GitHubFailed, GitHubNotFound } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as GP from "../src/githubPorts.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import { PR, requestOf } from "../src/testing.ts";

const INSTALLATION_TOKEN = "fake-installation-token";
const NEW = "c".repeat(40);

/** A fake GitHub: each request recorded, each answered by `answer` from its method and path. */
const fakeGitHub = (answer: (method: string, path: string) => readonly [number, unknown]) => {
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
      const [status, json] = answer(request.method, url.pathname);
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

/** A fake App: each scoped mint recorded; `minting` answers each. */
const fakeApp = (minting: () => Effect.Effect<{ token: string; expiresAt: string }, unknown>) => {
  const scoped: Array<unknown> = [];
  const app = {
    appId: 1,
    jwt: Effect.succeed(Redacted.make("fake-jwt")),
    // The installation's own token, for its calls; a scoped one, recorded, for a credential.
    mint: (_installationId: number, scope?: unknown) =>
      scope === undefined
        ? Effect.succeed({
            token: Redacted.make(INSTALLATION_TOKEN),
            expiresAt: "2026-12-18T12:00:00Z",
          })
        : Effect.andThen(
            Effect.sync(() => scoped.push(scope)),
            Effect.map(minting(), (m) => ({
              token: Redacted.make(m.token),
              expiresAt: m.expiresAt,
            })),
          ),
    get: () => Effect.die("not asked"),
    botLogin: Effect.die("not asked"),
  } as unknown as App["Service"];
  return { app, scoped };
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
  base: { repo: { id: 42, full_name: "o/r" } },
  head: { sha: PR.headSha, ref: "feat", repo: { id: 42, full_name: "o/r" } },
};

const portsOf = (
  answer: (method: string, path: string) => readonly [number, unknown],
  /** The job the object holds; `null`, none. */
  job: R.Job | null = jobOf(),
  minting: () => Effect.Effect<{ token: string; expiresAt: string }, unknown> = () =>
    Effect.succeed({ token: "fake-scoped-token", expiresAt: "2026-12-18T12:00:00Z" }),
) => {
  const gh = fakeGitHub(answer);
  const a = fakeApp(minting);
  return {
    ...GP.make({ app: a.app, http: gh.http, job: Effect.succeed(job ?? undefined) }),
    gh,
    app: a,
  };
};

describe("the runner's GitHub", () => {
  it.effect(
    "reads the PR by its repository's id, as the installation, into what the runner reads",
    () =>
      Effect.gen(function* () {
        const p = portsOf(() => [200, REST_PR]);
        expect(yield* p.github.readPr(requestOf("rebase"))).toEqual(
          JR.Did({
            number: 5,
            baseRepoId: 42,
            baseFullName: "o/r",
            headSha: PR.headSha,
            headRepoId: 42,
            headFullName: "o/r",
            headRef: "feat",
            maintainerCanModify: true,
            title: "t",
            body: "",
          }),
        );
        expect(p.gh.calls.map((c) => `${c.method} ${c.path} ${c.token}`)).toEqual([
          `GET /repositories/42/pulls/5 ${INSTALLATION_TOKEN}`,
        ]);
      }),
  );

  it.effect(
    "reads a fork's PR whose fork is gone, and knows nothing of an answer it cannot read",
    () =>
      Effect.gen(function* () {
        const gone = portsOf(() => [200, { ...REST_PR, head: { ...REST_PR.head, repo: null } }]);
        expect(yield* gone.github.readPr(requestOf("rebase"))).toMatchObject({
          _tag: "Did",
          value: { headRepoId: null, headFullName: null },
        });
        for (const answer of [
          [200, { ...REST_PR, base: {} }],
          [200, { ...REST_PR, maintainer_can_modify: "yes" }],
          [404, { message: "Not Found" }],
        ] as const) {
          const p = portsOf(() => answer);
          expect(yield* p.github.readPr(requestOf("rebase")), JSON.stringify(answer)).toEqual(
            JR.Unknown,
          );
        }
      }),
  );

  it.effect("reads a ref's commit, and nothing without a job", () =>
    Effect.gen(function* () {
      const p = portsOf(() => [200, { ref: "refs/heads/feat", object: { sha: NEW } }]);
      expect(yield* p.github.branchSha("refs/heads/feat")).toEqual(JR.Did(NEW));
      expect(p.gh.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "GET /repositories/42/git/ref/heads/feat",
      ]);
      const none = portsOf(() => [200, {}], null);
      expect(yield* none.github.branchSha("refs/heads/feat")).toEqual(JR.Unknown);
      expect(none.gh.calls).toEqual([]);
    }),
  );

  it.effect(
    "moves the branch only from the commit it expects, and reads a failure as unknown",
    () =>
      Effect.gen(function* () {
        const intent = { ref: "refs/heads/feat", expectedOld: PR.headSha, newSha: NEW };
        const moved = portsOf((method, path) =>
          method === "GET" && path === "/repositories/42"
            ? [200, { id: 42, node_id: "R_fake" }]
            : [200, { data: { updateRefs: { clientMutationId: null } } }],
        );
        expect(yield* moved.github.updateBranch(intent)).toEqual(JR.Did());
        const move = moved.gh.calls.find((c) => c.path === "/graphql");
        expect(JSON.parse(move?.body ?? "{}").variables).toEqual({
          repo: "R_fake",
          updates: [{ name: "refs/heads/feat", beforeOid: PR.headSha, afterOid: NEW, force: true }],
        });
        // GitHub's refusal and a lost answer read alike: the runner reads the branch after either.
        const refused = portsOf((method, path) =>
          method === "GET" && path === "/repositories/42"
            ? [200, { id: 42, node_id: "R_fake" }]
            : [200, { errors: [{ message: "Expected branch to point to another commit" }] }],
        );
        expect(yield* refused.github.updateBranch(intent)).toEqual(JR.Unknown);
        const notABranch = portsOf(() => [200, {}]);
        expect(yield* notABranch.github.updateBranch({ ...intent, ref: "refs/tags/v1" })).toEqual(
          JR.Unknown,
        );
        expect(notABranch.gh.calls).toEqual([]);
      }),
  );
});

describe("the runner's credentials", () => {
  it.effect("mint a token of the job's repository alone, with contents read or write alone", () =>
    Effect.gen(function* () {
      const p = portsOf(() => [200, {}]);
      expect(yield* p.credentials.mint("read")).toEqual(
        JR.Did({ token: "fake-scoped-token", expiresAt: Date.parse("2026-12-18T12:00:00Z") }),
      );
      yield* p.credentials.mint("write");
      expect(p.app.scoped).toEqual([
        { repositories: ["r"], permissions: { contents: "read" } },
        { repositories: ["r"], permissions: { contents: "write" } },
      ]);
    }),
  );

  it.effect("did not mint only where nothing was: no job, no installation; else unknown", () =>
    Effect.gen(function* () {
      const none = portsOf(() => [200, {}], null);
      expect(yield* none.credentials.mint("read")).toEqual(JR.DidNot());
      expect(none.app.scoped).toEqual([]);
      const notFound = portsOf(
        () => [200, {}],
        jobOf(),
        () => Effect.fail(new GitHubNotFound({ what: "installation 7" })),
      );
      expect(yield* notFound.credentials.mint("read")).toEqual(JR.DidNot());
      const failed = portsOf(
        () => [200, {}],
        jobOf(),
        () => Effect.fail(new GitHubFailed({ reason: "the answer was lost" })),
      );
      expect(yield* failed.credentials.mint("read")).toEqual(JR.Unknown);
    }),
  );

  it.effect("revoke a token: did once GitHub no longer takes it; a failure is unknown", () =>
    Effect.gen(function* () {
      const ok = portsOf(() => [204, null]);
      expect(yield* ok.credentials.revoke("fake-scoped-token")).toEqual(JR.Did());
      expect(ok.gh.calls.map((c) => `${c.method} ${c.path} ${c.token}`)).toEqual([
        "DELETE /installation/token fake-scoped-token",
      ]);
      const gone = portsOf(() => [401, { message: "Bad credentials" }]);
      expect(yield* gone.credentials.revoke("fake-scoped-token")).toEqual(JR.Did());
      const refused = portsOf(() => [422, { message: "Unprocessable" }]);
      expect(yield* refused.credentials.revoke("fake-scoped-token")).toEqual(JR.Unknown);
    }),
  );
});
