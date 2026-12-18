// The runner's GitHub and its credentials (`JobRunner.ts`'s `GitHub` and `Credentials` ports), over
// the GitHub App (`@mergeloop/github`): each call made as the job's installation, about the job's
// repository, named by its numeric id. The ports are made before the object holds a job, so each
// call reads the job from the object's own record (`job`).
//
// What each answers, and why:
// - `readPr`: GitHub's REST record of the PR (`GET /repositories/{id}/pulls/{n}`), the fields the
//   runner reads of it. A failed call, or an answer without them, is `Unknown`.
// - `branchSha`: the ref's commit (`GET /repositories/{id}/git/ref/…`); else `Unknown`.
// - `updateBranch`: the branch moved only from the commit the intent expects (GraphQL's
//   `updateRefs`, the same move `GitData.forceUpdateBranch` makes). Any failure is `Unknown`, never
//   `DidNot`: the client's error does not tell GitHub's refusal from an answer lost after the move
//   landed, and the runner reads the branch after either.
// - `mint`: an installation token for the job's repository alone, with `contents` read or write
//   alone, as the Rust's read token. `DidNot` only where nothing was minted: the installation not
//   found, or a rate limit; any other failure is `Unknown`, as a mint may have landed.
// - `revoke`: GitHub's `DELETE /installation/token`; a token it no longer takes is revoked (as
//   `revokeToken` reads a 401). A failure is `Unknown`.
import type { Custody } from "@mergeloop/gate";
import { Api, type App, GitData, memoryTokens, revokeToken, Tokens } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as C from "./custody.ts";
import * as JR from "./JobRunner.ts";
import type * as J from "./job.ts";
import type * as R from "./runner.ts";

export interface Deps {
  readonly app: App["Service"];
  readonly http: HttpClient.HttpClient;
  /** The job the object holds, if any: the installation and repository every call is about. */
  readonly job: Effect.Effect<R.Job | undefined>;
}

/** A JSON object's field, if it is an object. */
const field = (u: unknown, key: string): unknown =>
  typeof u === "object" && u !== null && !Array.isArray(u)
    ? (u as Record<string, unknown>)[key]
    : undefined;
const isInt = (u: unknown): u is number => Number.isSafeInteger(u);
const isText = (u: unknown): u is string => typeof u === "string";

/** GitHub's REST record of a PR, as the runner reads it; else undefined. */
export const prOf = (u: unknown): J.Pr | undefined => {
  const base = field(field(u, "base"), "repo");
  const head = field(u, "head");
  const headRepo = field(head, "repo");
  const pr = {
    number: field(u, "number"),
    baseRepoId: field(base, "id"),
    baseFullName: field(base, "full_name"),
    headSha: field(head, "sha"),
    headRepoId: headRepo === null ? null : field(headRepo, "id"),
    headFullName: headRepo === null ? null : field(headRepo, "full_name"),
    headRef: field(head, "ref"),
    maintainerCanModify: field(u, "maintainer_can_modify"),
    title: field(u, "title"),
    body: field(u, "body") ?? "",
  };
  return isInt(pr.number) &&
    isInt(pr.baseRepoId) &&
    isText(pr.baseFullName) &&
    isText(pr.headSha) &&
    (pr.headRepoId === null || isInt(pr.headRepoId)) &&
    (pr.headFullName === null || isText(pr.headFullName)) &&
    isText(pr.headRef) &&
    typeof pr.maintainerCanModify === "boolean" &&
    isText(pr.title) &&
    isText(pr.body)
    ? (pr as J.Pr)
    : undefined;
};

/** A branch's full ref, as an intent names it, to its name: `refs/heads/<name>`. */
const branchOf = (ref: string) =>
  ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;

/** The job's GitHub and credentials ports. */
export const make = (deps: Deps): { github: JR.GitHub; credentials: JR.Credentials } => {
  /** What every call is about, from the job the object holds; none before it holds one. */
  const about = Effect.map(deps.job, (job) =>
    job === undefined
      ? undefined
      : {
          installationId: job.request.installationId,
          repoId: job.request.repoId,
          repo: job.derived?.repo,
        },
  );
  /** `use` made as the installation, through the App's tokens and the client given. */
  const asInstallation = <A, E>(
    installationId: number,
    use: Effect.Effect<A, E, Api | GitData>,
  ): Effect.Effect<A, E> =>
    Effect.provide(
      use,
      Layer.mergeAll(Api.layer, GitData.layer).pipe(
        Layer.provide(Layer.succeed(Tokens, memoryTokens(deps.app, installationId))),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, deps.http)),
      ),
    );
  /** Any failure, or no job, as nothing known. */
  const known = <A>(e: Effect.Effect<JR.Answer<A, never>, unknown>) =>
    Effect.catch(e, () => Effect.succeed(JR.Unknown));

  const github: JR.GitHub = {
    readPr: (request) =>
      known(
        asInstallation(
          request.installationId,
          Effect.gen(function* () {
            const api = yield* Api;
            const pr = prOf(
              yield* api.rest("GET", `/repositories/${request.repoId}/pulls/${request.prNumber}`),
            );
            return pr === undefined ? JR.Unknown : JR.Did(pr);
          }),
        ),
      ),
    branchSha: (ref) =>
      known(
        Effect.gen(function* () {
          const a = yield* about;
          if (a === undefined || !ref.startsWith("refs/")) return JR.Unknown;
          return yield* asInstallation(
            a.installationId,
            Effect.gen(function* () {
              const api = yield* Api;
              const read = yield* api.rest(
                "GET",
                `/repositories/${a.repoId}/git/ref/${ref.slice("refs/".length)}`,
              );
              const sha = field(field(read, "object"), "sha");
              return isText(sha) ? JR.Did(sha) : JR.Unknown;
            }),
          );
        }),
      ),
    updateBranch: (intent) =>
      known(
        Effect.gen(function* () {
          const a = yield* about;
          const branch = branchOf(intent.ref);
          if (a === undefined || branch === undefined) return JR.Unknown;
          return yield* asInstallation(
            a.installationId,
            Effect.gen(function* () {
              const api = yield* Api;
              const nodeId = field(yield* api.rest("GET", `/repositories/${a.repoId}`), "node_id");
              if (!isText(nodeId)) return JR.Unknown;
              const git = yield* GitData;
              yield* git.forceUpdateBranch(nodeId, branch, intent.expectedOld, intent.newSha);
              return JR.Did();
            }),
          );
        }),
      ),
  };

  const credentials: JR.Credentials = {
    mint: (credential: C.Credential) =>
      Effect.gen(function* () {
        const a = yield* about;
        const name = a?.repo?.split("/")[1];
        if (a === undefined || name === undefined) return JR.DidNot();
        const minted = yield* Effect.result(
          deps.app.mint(a.installationId, {
            repositories: [name],
            permissions: { contents: credential },
          }),
        );
        if (minted._tag === "Failure") {
          const e = minted.failure;
          // Refused before anything was minted; any other failure may have minted one.
          return e._tag === "GitHubNotFound" || e._tag === "GitHubRateLimited"
            ? JR.DidNot()
            : JR.Unknown;
        }
        const expiresAt = Date.parse(minted.success.expiresAt);
        if (!Number.isFinite(expiresAt)) return JR.Unknown;
        const token: Custody.Token = { token: Redacted.value(minted.success.token), expiresAt };
        return JR.Did(token);
      }),
    revoke: (token) =>
      known(
        Effect.as(
          Effect.provideService(
            revokeToken(Redacted.make(token, { label: "github-token" })),
            HttpClient.HttpClient,
            deps.http,
          ),
          JR.Did(),
        ),
      ),
  };
  return { github, credentials };
};
