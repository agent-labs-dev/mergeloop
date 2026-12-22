// The runner's GitHub and its credentials (`JobRunner.ts`'s `GitHub` and `Credentials` ports), over
// the GitHub App (`@mergeloop/github`). Every token is of the job's installation for the job's
// repository alone, named by its numeric id, with the one permission `C.permissionsOf` gives what
// it is for. The ports are made before the object holds a job, so each reads the job from the
// object's own record (`job`).
//
// The ports neither keep nor revoke a token on their own: the runner's custody does (`custody.ts`).
// `mint` answers each token minted, so custody holds it or owes its revoke; the GitHub calls are
// each given the token of the stretch they belong to. No revoke is waited on by a call.
//
// Every token is minted in one request (`scoped`), and taken only if GitHub says it granted what
// was asked: that repository alone, the permission as asked, and nothing else but `metadata: read`,
// with an expiry of GitHub's form. Any other is answered `refused`: custody owes its revoke, and the
// runner does not use it. The mint and that check are one stretch no interrupt splits.
//
// What each answers, and why:
// - `readPr`: GitHub's REST record of the PR (`GET /repositories/{id}/pulls/{n}`), each field the
//   runner reads as GitHub documents it. A failed call, or an answer without them, is `Unknown`. A
//   head branch the runner cannot take is read as it is: the job's `derive` refuses it by name.
// - `branchSha`: a branch's commit (`GET /repositories/{id}/git/ref/heads/…`), only where the
//   answer is that ref and a commit. A ref that is no branch the runner's check takes is `Unknown`,
//   with no call made. A fork's `refs/pull/<n>/head` is not read here: the runner refuses a fork's
//   push.
// - `updateBranch`: the branch moved only from the commit the intent expects (GraphQL's
//   `updateRefs`, as `GitData.forceUpdateBranch` makes it). Any failure is `Unknown`, never
//   `DidNot`: the client's error does not tell GitHub's refusal from an answer lost after the move
//   landed, and the runner reads the branch after either.
// - `mint`: a token for what custody needs. `DidNot` only where nothing was minted: no job, or
//   GitHub's refusal of the one request, as the installation not found or a rate limit; any other
//   failure is `Unknown`, as a mint may have landed.
// - `revoke`: GitHub's `DELETE /installation/token`, one request; a token it no longer takes is
//   revoked (as `revokeToken` reads a 401). A failure is `Unknown`: the revoke stays owed.
import { RepoName } from "@mergeloop/core";
import { Api, type App, GitData, type Granted, revokeToken, Tokens } from "@mergeloop/github";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as C from "./custody.ts";
import * as JR from "./JobRunner.ts";
import * as J from "./job.ts";
import type * as R from "./runner.ts";

export interface Deps {
  /** The App's mint, all the ports ask of it. */
  readonly app: Pick<App["Service"], "mint">;
  readonly http: HttpClient.HttpClient;
  /** The job the object holds, if any: the installation and repository every call is about. */
  readonly job: Effect.Effect<R.Job | undefined>;
}

/** A JSON object's field, if it is an object. */
const field = (u: unknown, key: string): unknown =>
  typeof u === "object" && u !== null && !Array.isArray(u)
    ? (u as Record<string, unknown>)[key]
    : undefined;
/** An id or number GitHub gives: a whole number from 1. */
const isId = (u: unknown): u is number => Number.isSafeInteger(u) && (u as number) >= 1;
const isText = (u: unknown): u is string => typeof u === "string";
const isRepoName = (u: unknown): u is string => isText(u) && Option.isSome(RepoName.parse(u));

/** GitHub's REST record of a PR, as the runner reads it; else undefined. */
export const prOf = (u: unknown): J.Pr | undefined => {
  const base = field(field(u, "base"), "repo");
  const head = field(u, "head");
  const headRepo = field(head, "repo");
  const body = field(u, "body");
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
    // GitHub's `null` is an empty body; a body missing is no answer.
    body: body === null ? "" : body,
  };
  return isId(pr.number) &&
    isId(pr.baseRepoId) &&
    isRepoName(pr.baseFullName) &&
    J.isCommit(pr.headSha) &&
    // A fork gone is both null; else both are a repository's.
    (pr.headRepoId === null
      ? pr.headFullName === null
      : isId(pr.headRepoId) && isRepoName(pr.headFullName)) &&
    isText(pr.headRef) &&
    typeof pr.maintainerCanModify === "boolean" &&
    isText(pr.title) &&
    isText(pr.body)
    ? (pr as J.Pr)
    : undefined;
};

const HEADS = "refs/heads/";

/** A branch's full ref, as an intent names it, to its name, if the runner's check takes it. */
export const branchOf = (ref: string): string | undefined => {
  if (!ref.startsWith(HEADS)) return undefined;
  const branch = ref.slice(HEADS.length);
  // The check refuses an empty segment, and one led by `.`, so `.` and `..`.
  return J.isBranch(branch) ? branch : undefined;
};

/** What every call is about. */
interface About {
  readonly installationId: number;
  readonly repoId: number;
}

/** Whether GitHub granted exactly `permissions` on `repoId` alone, and `metadata: read` at most. */
const asAsked = (granted: Granted, repoId: number, permissions: C.Permissions): boolean => {
  const given = granted.permissions;
  if (granted.repositorySelection !== "selected" || given === undefined) return false;
  const ids = granted.repositoryIds;
  if (ids === undefined || ids.length !== 1 || ids[0] !== repoId) return false;
  const asked = Object.entries(permissions);
  const extra = Object.entries(given).filter(([p]) => !Object.hasOwn(permissions, p));
  return (
    asked.every(([p, level]) => given[p] === level) &&
    extra.every(([p, level]) => p === "metadata" && level === "read")
  );
};

/** The job's GitHub and credentials ports. */
export const make = (deps: Deps): { github: JR.GitHub; credentials: JR.Credentials } => {
  const about: Effect.Effect<About | undefined> = Effect.map(deps.job, (job) =>
    job === undefined
      ? undefined
      : { installationId: job.request.installationId, repoId: job.request.repoId },
  );
  const http = Layer.succeed(HttpClient.HttpClient, deps.http);

  /**
   * A token of `a`'s repository alone with `permissions` alone, in one request. `DidNot` where
   * GitHub refused it before minting; `Unknown` where one may have been minted and is not known.
   * A token GitHub granted other than as asked, or with no expiry of its form, is `refused`: the
   * runner owes its revoke. Uninterruptible: a token minted is answered, so its holder knows of it.
   */
  const scoped = (a: About, permissions: C.Permissions) =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        const minted = yield* Effect.result(
          deps.app.mint(a.installationId, { repository_ids: [a.repoId], permissions }),
        );
        if (minted._tag === "Failure") {
          const e = minted.failure;
          return e._tag === "GitHubNotFound" || e._tag === "GitHubRateLimited"
            ? JR.DidNot()
            : JR.Unknown;
        }
        const m = minted.success;
        const token = Redacted.value(m.token);
        if (!asAsked(m.granted, a.repoId, permissions) || m.expiresAtMs === undefined) {
          const now = yield* Clock.currentTimeMillis;
          const refused: JR.Minted = {
            token,
            // Owed whatever expiry GitHub gave: no earlier than the hour it takes a token for.
            expiresAt: Math.max(m.expiresAtMs ?? 0, now + C.TOKEN_LIFE_MS),
            refused: true,
          };
          return JR.Did(refused);
        }
        const taken: JR.Minted = { token, expiresAt: m.expiresAtMs };
        return JR.Did(taken);
      }),
    );

  /** `use` made with `token`, its stretch's: any failure, as nothing known. */
  const withToken = <A>(
    installationId: number,
    token: string,
    use: Effect.Effect<JR.Answer<A, never>, unknown, Api | GitData>,
  ): Effect.Effect<JR.Answer<A, never>> =>
    Effect.catch(
      Effect.provide(
        use,
        Layer.mergeAll(Api.layer, GitData.layer).pipe(
          Layer.provide(
            Tokens.layerFixed(installationId, Redacted.make(token, { label: "github-token" })),
          ),
          Layer.provide(http),
        ),
      ),
      () => Effect.succeed(JR.Unknown),
    );

  const github: JR.GitHub = {
    readPr: (request, token) =>
      withToken(
        request.installationId,
        token,
        Effect.gen(function* () {
          const api = yield* Api;
          const pr = prOf(
            yield* api.rest("GET", `/repositories/${request.repoId}/pulls/${request.prNumber}`),
          );
          return pr === undefined ? JR.Unknown : JR.Did(pr);
        }),
      ),
    branchSha: (ref, token) =>
      Effect.gen(function* () {
        const a = yield* about;
        const branch = branchOf(ref);
        if (a === undefined || branch === undefined) return JR.Unknown;
        const path = branch.split("/").map(encodeURIComponent).join("/");
        return yield* withToken(
          a.installationId,
          token,
          Effect.gen(function* () {
            const api = yield* Api;
            const read = yield* api.rest("GET", `/repositories/${a.repoId}/git/ref/heads/${path}`);
            const object = field(read, "object");
            const sha = field(object, "sha");
            return field(read, "ref") === ref &&
              field(object, "type") === "commit" &&
              J.isCommit(sha)
              ? JR.Did(sha)
              : JR.Unknown;
          }),
        );
      }),
    updateBranch: (intent, token) =>
      Effect.gen(function* () {
        const a = yield* about;
        const branch = branchOf(intent.ref);
        if (a === undefined || branch === undefined) return JR.Unknown;
        return yield* withToken(
          a.installationId,
          token,
          Effect.gen(function* () {
            const api = yield* Api;
            const repo = yield* api.rest("GET", `/repositories/${a.repoId}`);
            const nodeId = field(repo, "node_id");
            if (field(repo, "id") !== a.repoId || !isText(nodeId) || nodeId === "")
              return JR.Unknown;
            const git = yield* GitData;
            yield* git.forceUpdateBranch(nodeId, branch, intent.expectedOld, intent.newSha);
            return JR.Did();
          }),
        );
      }),
  };

  const credentials: JR.Credentials = {
    mint: (need) =>
      Effect.gen(function* () {
        const job = yield* deps.job;
        if (job === undefined) return JR.DidNot();
        const a = { installationId: job.request.installationId, repoId: job.request.repoId };
        return yield* scoped(a, C.permissionsOf(need, job));
      }),
    // One request: a revoke not answered is owed still, and the runner's alarm asks again.
    revoke: (token) =>
      Effect.catch(
        Effect.as(
          Effect.provide(
            revokeToken(Redacted.make(token, { label: "github-token" }), { retries: false }),
            http,
          ),
          JR.Did(),
        ),
        () => Effect.succeed(JR.Unknown),
      ),
  };
  return { github, credentials };
};
