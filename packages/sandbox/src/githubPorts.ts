// The runner's GitHub and its credentials (`JobRunner.ts`'s `GitHub` and `Credentials` ports), over
// the GitHub App (`@mergeloop/github`): each call made with a token of the job's installation for
// the job's repository alone, named by its numeric id, with only the permission the call needs.
// The ports are made before the object holds a job, so each call reads the job from the object's
// own record (`job`).
//
// Every token is minted in one request (`scoped`), and taken only if GitHub says it granted what
// was asked: that repository alone, the permission as asked, and nothing else but `metadata: read`,
// with an expiry of GitHub's form. Any other grant is revoked, best effort, and nothing is known.
// The mint and that check are one stretch no interrupt splits, so a token that reached the ports is
// either taken or handed to its revoke, whatever ends the call. A revoke, of a refused grant or at
// a call's end, is handed off as it is owed: started on a fiber of its own that outlives the call,
// one request with a bound of its own, and never waited on. A revoke's failure, defect or slowness
// changes no answer and holds no command: the token expires within the hour.
//
// What each answers, and why:
// - `readPr`: GitHub's REST record of the PR (`GET /repositories/{id}/pulls/{n}`), with a
//   `pull_requests: read` token, each field the runner reads as GitHub documents it. A failed
//   call, or an answer without them, is `Unknown`. A head branch the runner cannot take is read
//   as it is: the job's `derive` refuses it by name.
// - `branchSha`: a branch's commit (`GET /repositories/{id}/git/ref/heads/…`), with a
//   `contents: read` token, only where the answer is that ref and a commit. A ref that is no branch
//   the runner's check takes is `Unknown`, with no call made. A fork's `refs/pull/<n>/head` is not
//   read here: the runner refuses a fork's push.
// - `updateBranch`: the branch moved only from the commit the intent expects (GraphQL's
//   `updateRefs`, as `GitData.forceUpdateBranch` makes it), with a `contents: write` token. Any
//   failure is `Unknown`, never `DidNot`: the client's error does not tell GitHub's refusal from an
//   answer lost after the move landed, and the runner reads the branch after either.
// - Each of the three mints its token for its call alone and hands it to its revoke when the call
//   ends: the ports are told of no step's or job's end to hold one longer.
// - `mint`: a token with `contents` read or write, as the Rust's read token. `DidNot` only where
//   nothing was minted: no job, or GitHub's refusal of the one request, as the installation not
//   found or a rate limit; any other failure is `Unknown`, as a mint may have landed.
// - `revoke`: GitHub's `DELETE /installation/token`; a token it no longer takes is revoked (as
//   `revokeToken` reads a 401). A failure is `Unknown`.
import { RepoName } from "@mergeloop/core";
import type { Custody } from "@mergeloop/gate";
import {
  Api,
  type App,
  GitData,
  type Granted,
  revokeToken,
  type Token,
  Tokens,
} from "@mergeloop/github";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as JR from "./JobRunner.ts";
import * as J from "./job.ts";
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

/** How long a handed-off revoke waits on its one request. */
export const REVOKE_WITHIN_MS = 10_000;

/** What every call is about. */
interface About {
  readonly installationId: number;
  readonly repoId: number;
}

type Permissions = { readonly [permission: string]: "read" | "write" };

/** A token GitHub granted as asked. */
interface Taken {
  readonly token: Token;
  readonly expiresAt: number;
}

/** Whether GitHub granted exactly `permissions` on `repoId` alone, and `metadata: read` at most. */
const asAsked = (granted: Granted, repoId: number, permissions: Permissions): boolean => {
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
  const revoke = (token: Token) => Effect.provide(revokeToken(token), http);

  /**
   * `token`'s revoke, handed off: started detached, so neither the call's end, its interrupt nor
   * its timeout waits for it or stops it; one request, no retries, within `REVOKE_WITHIN_MS`.
   * Best effort: a revoke lost here leaves the token to its expiry.
   */
  const handOff = (token: Token) =>
    Effect.asVoid(
      Effect.forkDetach(
        Effect.catchCause(
          Effect.timeout(
            Effect.provide(revokeToken(token, { retries: false }), http),
            REVOKE_WITHIN_MS,
          ),
          () => Effect.void,
        ),
      ),
    );

  /**
   * A token of `a`'s repository alone with `permissions` alone, in one request. `DidNot` where
   * GitHub refused it before minting; `Unknown` where one may have been minted and is not taken.
   * Uninterruptible: a token minted is taken, or handed to its revoke, before it ends.
   */
  const scoped = (a: About, permissions: Permissions) =>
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
        const expiresAt = m.expiresAtMs;
        if (!asAsked(m.granted, a.repoId, permissions) || expiresAt === undefined) {
          yield* handOff(m.token);
          return JR.Unknown;
        }
        const taken: Taken = { token: m.token, expiresAt };
        return JR.Did(taken);
      }),
    );

  /**
   * `use` made with a token of `permissions` minted for this call alone, handed to its revoke as
   * the call ends however it ends: answered, failed, a defect, or interrupted. The mint is the
   * acquire, so no interrupt lands between it and the hand-off being armed.
   */
  const withToken = <A>(
    a: About,
    permissions: Permissions,
    use: Effect.Effect<JR.Answer<A, never>, unknown, Api | GitData>,
  ): Effect.Effect<JR.Answer<A, never>> =>
    Effect.catch(
      Effect.acquireUseRelease(
        scoped(a, permissions),
        (got) =>
          got._tag !== "Did"
            ? Effect.succeed(JR.Unknown)
            : Effect.provide(
                use,
                Layer.mergeAll(Api.layer, GitData.layer).pipe(
                  Layer.provide(Tokens.layerFixed(a.installationId, got.value.token)),
                  Layer.provide(http),
                ),
              ),
        (got) => (got._tag === "Did" ? handOff(got.value.token) : Effect.void),
      ),
      () => Effect.succeed(JR.Unknown),
    );

  const github: JR.GitHub = {
    readPr: (request) =>
      withToken(
        { installationId: request.installationId, repoId: request.repoId },
        { pull_requests: "read" },
        Effect.gen(function* () {
          const api = yield* Api;
          const pr = prOf(
            yield* api.rest("GET", `/repositories/${request.repoId}/pulls/${request.prNumber}`),
          );
          return pr === undefined ? JR.Unknown : JR.Did(pr);
        }),
      ),
    branchSha: (ref) =>
      Effect.gen(function* () {
        const a = yield* about;
        const branch = branchOf(ref);
        if (a === undefined || branch === undefined) return JR.Unknown;
        const path = branch.split("/").map(encodeURIComponent).join("/");
        return yield* withToken(
          a,
          { contents: "read" },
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
    updateBranch: (intent) =>
      Effect.gen(function* () {
        const a = yield* about;
        const branch = branchOf(intent.ref);
        if (a === undefined || branch === undefined) return JR.Unknown;
        return yield* withToken(
          a,
          { contents: "write" },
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
    mint: (credential) =>
      Effect.gen(function* () {
        const a = yield* about;
        if (a === undefined) return JR.DidNot();
        const got = yield* scoped(a, { contents: credential });
        if (got._tag !== "Did") return got;
        const token: Custody.Token = {
          token: Redacted.value(got.value.token),
          expiresAt: got.value.expiresAt,
        };
        return JR.Did(token);
      }),
    revoke: (token) =>
      Effect.catch(
        Effect.as(revoke(Redacted.make(token, { label: "github-token" })), JR.Did()),
        () => Effect.succeed(JR.Unknown),
      ),
  };
  return { github, credentials };
};
