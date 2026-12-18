// The open PRs, queued or not, and where the queue has each: `open_pulls` of
// `crates/web/src/api.rs` (`list_open_pulls`). Read from GitHub as the caller, with their own
// token, so each caller spends their own rate limit; where the queue has each, from `PullStatus`
// by the repo's id.
//
// `repo` as `owner/name`, else 400; with one, `caller.repo` and the id it judged (`repoIdIn`);
// without, `caller.workspace_repos`: the repos GitHub lists to the user, by the ids it listed them
// with, that we keep live with their queue running, in name order. Then, per repo, at most
// `OPEN_PULLS` open PRs updated last first (`User.openPullRequests`), those of `author` alone if
// asked (a login, whatever its ASCII case), each with its state as `pull_status` reads it.
//
// Unlike the Rust, which reads our rows by the name: the repos are GitHub's by id, each named as
// it was asked or listed, as every other read of the queue's group.

import type { OutOfRange } from "@mergeloop/api";
import { type ApiError, Forbidden } from "@mergeloop/api/errors";
import type { ApiViews } from "@mergeloop/api/routes";
import { CurrentCaller, readableId } from "@mergeloop/auth";
import { type PrNumber, RepoName, Str } from "@mergeloop/core";
import { PullRequest, User } from "@mergeloop/github";
import type { History } from "@mergeloop/workspace";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { authError, internal } from "./common.ts";
import { pullView } from "./laneViews.ts";
import type { PullStatus } from "./pullStatus.ts";
import { queryRepo, storeFailed, workspaceRepos } from "./queue.ts";
import { asUser, type GitHubAccessShape } from "./repoGitHub.ts";
import { githubToken } from "./repoSettings.ts";

/** The most open PRs `list_open_pulls` reads of each repo: GitHub's page, the Rust's. */
export const OPEN_PULLS = 100;

export interface OpenPullsDeps {
  readonly history: Context.Service.Shape<typeof History>;
  readonly status: Context.Service.Shape<typeof PullStatus>;
  readonly access: GitHubAccessShape;
}

/** The repos a request reads, by the id GitHub names each with and the name the request uses. */
const reposOf = (
  d: OpenPullsDeps,
  params: { readonly id: number | OutOfRange },
  repo: Option.Option<RepoName>,
): Effect.Effect<
  readonly [number, ReadonlyArray<{ readonly repoId: number; readonly name: RepoName }>],
  ApiError,
  CurrentCaller
> =>
  Effect.gen(function* () {
    const caller = yield* CurrentCaller;
    if (Option.isSome(repo)) {
      const id = yield* Effect.catch(
        caller.repo(typeof params.id === "number" ? params.id : -1, repo.value),
        authError,
      );
      const repoId = yield* Effect.catch(caller.repoIdIn(id, repo.value), authError);
      return [id, [{ repoId, name: repo.value }]] as const;
    }
    const [id, readable] = yield* workspaceRepos(params.id);
    const listed = readable.names.flatMap((n) =>
      Option.toArray(
        Option.zipWith(readableId(readable, n), RepoName.parse(n), (repoId, name) => ({
          repoId,
          name,
        })),
      ),
    );
    const live = yield* d.history
      .repos(
        id,
        listed.map((r) => r.repoId),
      )
      .pipe(Effect.mapError(storeFailed));
    const running = new Set(live.filter((r) => r.on).map((r) => r.repoId));
    // By name, case and all, as the Rust's `sort_by_key(ToString::to_string)`.
    const repos = listed
      .filter((r) => running.has(r.repoId))
      .sort((a, b) => {
        const [x, y] = [a.name.toString(), b.name.toString()];
        return x < y ? -1 : x > y ? 1 : 0;
      });
    return [id, repos] as const;
  });

export const openPulls =
  (d: OpenPullsDeps) =>
  ({
    params,
    query,
  }: {
    readonly params: { readonly id: number | OutOfRange };
    readonly query: { readonly repo?: string | undefined; readonly author?: string | undefined };
  }) =>
    Effect.gen(function* () {
      const asked = yield* queryRepo(query);
      const [id, repos] = yield* reposOf(d, params, asked);
      const token = yield* githubToken;
      const author = Option.map(Option.fromNullishOr(query.author), Str.asciiLowercase);
      const views: Array<ApiViews.OpenPullView> = [];
      for (const repo of repos) {
        const open = yield* Effect.catch(
          User.openPullRequests(d.access.http, token, repo.name, OPEN_PULLS),
          (e) =>
            // A read GitHub forbids on this read-only route is no want of triage access: an
            // organization that wants SSO, most often. The Rust's is a 500 here.
            e._tag === "GitHubForbidden"
              ? Effect.fail(
                  new Forbidden({
                    message: `GitHub would not list ${repo.name.toString()}'s open PRs to you: if its organization wants SSO, authorize your token for it.`,
                  }),
                )
              : asUser(repo.name)(Effect.fail(e)),
        );
        // GitHub answered for another repo than the one judged: the name moved since it was listed.
        if (open.repoId !== repo.repoId) continue;
        const pulls = open.pulls.filter((pr) =>
          Option.match(author, {
            onNone: () => true,
            onSome: (login) =>
              Option.exists(
                PullRequest.summary(pr).author,
                (a) => Str.asciiLowercase(a.login) === login,
              ),
          }),
        );
        // No open PR: nothing to ask of the repo's object.
        if (pulls.length === 0) continue;
        const states = yield* d.status
          .of(
            repo,
            Option.some(id),
            pulls.map((pr) => pr.number as PrNumber),
          )
          .pipe(Effect.mapError(internal("the open PRs' states")));
        pulls.forEach((pr, k) => {
          const state = states[k];
          if (state === undefined) return;
          views.push({
            repo: state.repo,
            number: state.number,
            draft: pr.isDraft,
            base_ref: pr.baseRefName,
            labels: [...pr.labels],
            ...pullView(PullRequest.summary(pr)),
            dashboard_url: state.url,
            queue: state.queue,
            ejected: state.ejected,
          });
        });
      }
      return views;
    });
