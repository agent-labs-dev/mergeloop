// What the agent's review reads of a PR on GitHub, as one installation: `threads_marked`,
// `files_changed` and `can_write` of `crates/github/src/repo.rs`, and the code owners as the
// Rust's `codeowners` (`crates/mergepatrol/src/review.rs`) finds them.
//
// Its own service, not more methods of `GitHub`: the queue's interface stays as it is, and what
// reviews asks for this alone.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as CodeOwners from "./codeOwners.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "./errors.ts";
import { defaultBranchFile } from "./files.ts";
import { Api, statusError } from "./http/Api.ts";
import { part, refPath } from "./http/paths.ts";
import { arr, at, bool, obj, str, u64, WireError } from "./wire/json.ts";

type Api_ = Api["Service"];

/** A review thread of the PR, as `threadsMarked` finds it. */
export interface ReviewThread {
  /** Its GraphQL id, to resolve it by. */
  readonly id: string;
  readonly resolved: boolean;
  /** Who resolved it, while it is resolved. */
  readonly resolvedBy: Option.Option<string>;
  /** The comment that starts it, to reply to. */
  readonly commentId: number;
  readonly body: string;
  /** The last reply, if any: who wrote it, and what. */
  readonly reply: Option.Option<{ readonly login: string; readonly body: string }>;
}

/** A PR's review threads, each with its first comment and its last: the Rust's `THREADS`. */
export const THREADS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100) { nodes { id isResolved resolvedBy { login }
      first: comments(first: 1) { nodes { databaseId body author { login } } }
      last: comments(last: 1) { nodes { databaseId body author { login } } } } } } }
}`;

/** Where a repo keeps its code owners, in the order GitHub looks. */
export const CODEOWNERS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

const failed = (what: string, why: string) => new GitHubFailed({ reason: `${what}: ${why}` });

/** The first comment of a thread's `key` connection, read strictly as the Rust's serde does. */
const comment = (t: unknown, key: "first" | "last") => {
  const nodes = arr(at(t, key, "nodes"));
  if (nodes === undefined) throw new WireError(`missing field \`${key}\``);
  const c = nodes[0];
  if (c === undefined) return undefined;
  const id = u64(at(c, "databaseId"));
  const body = str(at(c, "body"));
  if (id === undefined || body === undefined) throw new WireError("invalid comment");
  return { id, body, login: str(at(c, "author", "login")) };
};

/**
 * The PR's review threads that start with a comment holding one of `marks`, of its first 100, as
 * the Rust reads them: MergeLoop's own, as its reviews post them. A thread whose first comment is
 * gone is none; a last reply is none when it is the first comment itself.
 *
 * Requests: 1.
 */
export const threadsMarked = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  marks: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<ReviewThread>, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphqlMissingOk("review threads", THREADS, {
      owner: repo.owner,
      name: repo.name,
      number,
    });
    const r = at(data, "repository");
    if (obj(r) === undefined) return yield* new GitHubNotFound({ what: `repo ${repo.toString()}` });
    if (obj(at(r, "pullRequest")) === undefined)
      return yield* new GitHubNotFound({
        what: `no PR #${number} in ${repo.toString()}`,
        pr: number,
      });
    return yield* Effect.try({
      try: () => {
        const nodes = arr(at(r, "pullRequest", "reviewThreads", "nodes"));
        if (nodes === undefined) throw new WireError("missing field `reviewThreads`");
        return nodes.flatMap((t): Array<ReviewThread> => {
          const id = str(at(t, "id"));
          const resolved = bool(at(t, "isResolved"));
          if (id === undefined || resolved === undefined) throw new WireError("invalid thread");
          const first = comment(t, "first");
          if (first === undefined || !marks.some((m) => first.body.includes(m))) return [];
          const last = comment(t, "last");
          return [
            {
              id,
              resolved,
              resolvedBy: Option.fromUndefinedOr(str(at(t, "resolvedBy", "login"))),
              commentId: first.id,
              body: first.body,
              reply:
                last === undefined || last.id === first.id
                  ? Option.none()
                  : Option.some({ login: last.login ?? "", body: last.body }),
            },
          ];
        });
      },
      catch: (e) => failed("review threads", e instanceof WireError ? e.message : String(e)),
    });
  });

/**
 * How many files `head` changes since it left `base`: at most the 300 GitHub's compare lists.
 *
 * Requests: 1.
 */
export const filesChanged = (
  api: Api_,
  repo: RepoName,
  base: string,
  head: string,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    const [b, h] = yield* Effect.all([refPath(base), refPath(head)]);
    const r = yield* api.rest("GET", `/repos/${repo.toString()}/compare/${b}...${h}`);
    const files = arr(at(r, "files"));
    if (files === undefined) return yield* failed("files changed", "missing field `files`");
    return files.length;
  });

/**
 * Whether `login` may push to the repo: GitHub's `write` or `admin`, which `maintain` reads as.
 * Someone who is no collaborator (a 404) may not.
 *
 * Requests: 1.
 */
export const canWrite = (
  api: Api_,
  repo: RepoName,
  login: string,
): Effect.Effect<boolean, GitHubError> =>
  Effect.gen(function* () {
    const who = yield* part(login, "a login");
    const path = `/repos/${repo.toString()}/collaborators/${who}/permission`;
    const res = yield* api.request("GET", path);
    if (res.status === 404) return false;
    if (res.status < 200 || res.status > 299) return yield* statusError(`GET ${path}`, res);
    const permission = str(at(res.body, "permission"));
    return permission === "write" || permission === "admin";
  });

/**
 * The repo's code owners on its default branch, from the first of `CODEOWNERS` that has a file
 * there, empty or not; none when none does. A path GitHub cannot read is passed over, as the
 * Rust's; its rate limit is not: the read fails at once with `GitHubRateLimited`, for the caller.
 *
 * Requests: 1 to 3.
 */
export const codeOwners = (
  api: Api_,
  repo: RepoName,
): Effect.Effect<Option.Option<CodeOwners.CodeOwners>, GitHubError> =>
  Effect.gen(function* () {
    for (const path of CODEOWNERS) {
      const file = yield* defaultBranchFile(api, repo, path).pipe(
        Effect.map(Option.some),
        Effect.catch((e) =>
          e._tag === "GitHubRateLimited" ? Effect.fail(e) : Effect.succeed(Option.none()),
        ),
      );
      if (Option.isSome(file) && Option.isSome(file.value.text))
        return Option.some(CodeOwners.parse(file.value.branch, file.value.text.value));
    }
    return Option.none();
  });

export class Reviewing extends Context.Service<
  Reviewing,
  {
    readonly threadsMarked: (
      repo: RepoName,
      number: PrNumber,
      marks: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ReviewThread>, GitHubError>;
    readonly filesChanged: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<number, GitHubError>;
    readonly canWrite: (repo: RepoName, login: string) => Effect.Effect<boolean, GitHubError>;
    readonly codeOwners: (
      repo: RepoName,
    ) => Effect.Effect<Option.Option<CodeOwners.CodeOwners>, GitHubError>;
  }
>()("@mergeloop/github/Reviewing") {
  /** As the installation `Tokens` acts for. */
  static readonly layer = Layer.effect(
    Reviewing,
    Api.useSync((api) =>
      Reviewing.of({
        threadsMarked: (repo, number, marks) => threadsMarked(api, repo, number, marks),
        filesChanged: (repo, base, head) => filesChanged(api, repo, base, head),
        canWrite: (repo, login) => canWrite(api, repo, login),
        codeOwners: (repo) => codeOwners(api, repo),
      }),
    ),
  ).pipe(Layer.provide(Api.layer));
}
