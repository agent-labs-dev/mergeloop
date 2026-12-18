// The workspace's repos, and turning one's queue on or off: `repos` and `set_repo` of
// `crates/web/src/api.rs`. `pull_status` reads a repo's queue, not ported here: it runs the
// check the Rust's runs first, `caller.repo`, then answers 501.
//
// `repos`: the repos the caller can read, as GitHub lists them to the caller, with their own
// token (`GET /user/installations/{id}/repositories`), each with what the store says of it, by
// GitHub's id. The Rust lists every repo of the installation, as the installation, and keeps
// those the caller reads; GitHub's listing to the caller is that set, and shows nothing of the
// rest. So no answer says anything of a repo the caller cannot read, not even how many there
// are. Past 5,000 (`MAX_LISTING_PAGES` pages of 100) the list is refused, 409, without a count;
// the Rust reads every page. Worst case: 50 requests to GitHub, within `REPOS_BUDGET`; no token
// is minted. The store's rows come `REPO_PAGE` a page, by name: at most `REPO_PAGES` pages, past
// which the read fails rather than show a repo's queue off that is on.
//
// `set_repo`: `repo_name`; then GitHub asked now, with the caller's own token, which repository
// the name is and whether they administer it (`GET /repos/{name}`: its id, its name today); then,
// as the App, which installation holds that repository now (`GET /repos/{its name}/installation`):
// another than the path's is 404, nothing written (`caller.repoAdminNow`). The one store write goes
// to that id, under that name: never to a row the store has of the name, nor to what an
// installation's token can read under it, which a public repo of another installation is. The
// Rust asks a signed-in user nothing, keeps a token's yes 5 minutes, and keys by name. A cut
// before the write leaves nothing; the write is one batch.
//
// D1: `repos` at most `REPO_PAGES`; `set_repo` 1, and 1 more for a self-hosted App's credentials.
import { BadRequest, Conflict, Internal, Unauthorized } from "@mergeloop/api/errors";
import { ReposHandlers } from "@mergeloop/api/handlers";
import type { ApiViews } from "@mergeloop/api/routes";
import { CurrentCaller } from "@mergeloop/auth";
import { RepoName, Str } from "@mergeloop/core";
import { MAX_LISTING_PAGES, User } from "@mergeloop/github";
import { isOn, type RepoState, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { authError, internal, repo, workspace } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { PullStatus } from "./pullStatus.ts";
import { GitHubAccess, type GitHubAccessShape, githubError } from "./repoGitHub.ts";
import { withBudget } from "./repoSettings.ts";
import { prNumberOf } from "./v1Routes.ts";

/** How many of a PR's events its status has: the Rust's `STATUS_EVENTS`. */
export const STATUS_EVENTS = 10;

/** Rows of the store's repos a read takes at once. */
export const REPO_PAGE = 1000;
/** The most pages of them `repos` reads: 10,000 rows, twice GitHub's listing at its most. */
export const REPO_PAGES = 10;
/** The most requests `repos` sends past the caller's checks: 50 pages, with retries. */
export const REPOS_BUDGET = 2 * MAX_LISTING_PAGES;

const storeFailed = internal("the store");

const logged = (message: string, annotations: Record<string, unknown>) =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(annotations));

/** Every live row of the installation's repos, by id. */
const storedRepos = (workspaces: Context.Service.Shape<typeof Workspaces>, id: number) =>
  Effect.gen(function* () {
    const byId = new Map<number, RepoState>();
    let after = Option.none<{ readonly installationId: number; readonly name: string }>();
    for (let page = 1; ; page++) {
      if (page > REPO_PAGES) {
        return yield* storeFailed({
          _tag: "TooManyRepos",
          message: `more than ${REPO_PAGE * REPO_PAGES} repos stored for installation ${id}`,
        });
      }
      const read = yield* workspaces
        .reposOf(id, REPO_PAGE, after)
        .pipe(Effect.mapError(storeFailed));
      for (const r of read.rows) byId.set(r.repoId, r);
      if (Option.isNone(read.next)) return byId;
      after = read.next;
    }
  });

export const make = (d: {
  readonly access: GitHubAccessShape;
  readonly workspaces: Context.Service.Shape<typeof Workspaces>;
  readonly status: Context.Service.Shape<typeof PullStatus>;
}) =>
  onOneClock(
    ReposHandlers.of({
      repos: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* workspace(params.id);
          const caller = yield* CurrentCaller;
          const token = yield* Effect.catch(caller.githubToken, authError);
          const listing = yield* User.readableRepos(d.access.http, token, id).pipe(
            Effect.catch((e) =>
              e._tag === "GitHubRevoked"
                ? Effect.fail(new Unauthorized({ message: "Sign in again first." }))
                : e._tag === "GitHubForbidden"
                  ? Effect.fail(new Internal({ message: "GitHub refused the user's listing" }))
                  : Effect.flatMap(githubError(e), Effect.fail),
            ),
            withBudget(REPOS_BUDGET),
          );
          if (listing._tag === "TooMany") {
            return yield* new Conflict({
              message: `You can read more than ${MAX_LISTING_PAGES * 100} repos in this workspace: MergeLoop lists at most that many.`,
            });
          }
          const known = yield* storedRepos(d.workspaces, id);
          const views: Array<ApiViews.RepoView> = listing.repos.map((r) => {
            const state = Option.fromUndefinedOr(known.get(r.repoId));
            return {
              on: Option.exists(state, isOn),
              enabled: Option.getOrNull(Option.flatMap(state, (s) => s.enabled)),
              has_config: Option.exists(state, (s) => s.hasConfig),
              config_error: Option.getOrNull(Option.flatMap(state, (s) => s.configError)),
              repo: r.fullName,
              private: r.private,
            };
          });
          return views.sort((a, b) => Str.compareCodePoints(a.repo, b.repo));
        }),

      setRepo: ({ params, payload }) =>
        Effect.gen(function* () {
          const caller = yield* CurrentCaller;
          const name = yield* Option.match(RepoName.parse(`${params.owner}/${params.name}`), {
            onNone: () => Effect.fail(new BadRequest({ message: "not a repo" })),
            onSome: Effect.succeed,
          });
          // GitHub's identity of the repo now, and its installation now: the write goes to that.
          const admin = yield* Effect.catch(
            caller.repoAdminNow(typeof params.id === "number" ? params.id : -1, name),
            authError,
          );
          const id = admin.installationId;
          const ref = { repoId: admin.repoId, name: admin.name };
          const enabled = Option.fromNullishOr(payload.enabled);
          const now = yield* Clock.currentTimeMillis;
          yield* d.workspaces.setEnabled(id, ref, enabled, now).pipe(Effect.mapError(storeFailed));
          yield* logged("repo setting changed", {
            installation: id,
            repo: admin.name.toString(),
            repo_id: admin.repoId,
            enabled: Option.getOrNull(enabled),
          });
        }),

      // `pull_status`: `caller.repo`, then the PR's state as `/api/v1` says it, and its latest
      // events, newest first.
      pullStatus: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* repo(params.id, params.owner, params.name);
          const number = yield* prNumberOf(params.number);
          // `repo` refused a name that is none.
          const name = Option.getOrThrow(RepoName.parse(`${params.owner}/${params.name}`));
          // The repo GitHub names to the caller there, by its id.
          const seen = yield* Effect.flatMap(CurrentCaller, (c) =>
            Effect.catch(c.repoSeen(name), authError),
          );
          const asked = { repoId: seen.repoId, name };
          const failed = internal("a PR's status");
          const [state] = yield* d.status
            .of(asked, Option.some(id), [number])
            .pipe(Effect.mapError(failed));
          if (state === undefined) return yield* Effect.die("a read of one PR answered none");
          const events = yield* d.status
            .events(asked, id, Option.some(number), STATUS_EVENTS)
            .pipe(Effect.mapError(failed));
          return { ...state, events };
        }),
    }),
  );

export const ReposLive: Layer.Layer<ReposHandlers, never, GitHubAccess | Workspaces | PullStatus> =
  Layer.effect(
    ReposHandlers,
    Effect.gen(function* () {
      return make({
        access: yield* GitHubAccess,
        workspaces: yield* Workspaces,
        status: yield* PullStatus,
      });
    }),
  );
