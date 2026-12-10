// The repos of an installation a user can read, as GitHub lists them to the user, each with its
// id and whether it is private: `GET /user/installations/{id}/repositories` with the user's own
// token. GitHub shows the user only what they can read, so nothing of the rest, not even how many,
// reaches the caller. A list of more than `MAX_REST_PAGES` pages fails, never cut short.
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type * as Redacted from "effect/Redacted";
import { GitHubFailed } from "../errors.ts";
import { MAX_REST_PAGES } from "../http/paging.ts";
import * as J from "../wire/json.ts";
import { pages } from "./asUser.ts";
import type { UserError } from "./errors.ts";

/** A repo as the user's listing names it. */
export interface ReadableRepo {
  readonly repoId: number;
  /** `owner/name`, as GitHub writes it now. */
  readonly fullName: string;
  readonly private: boolean;
}

/** What the user's listing holds: every repo they can read, or more than one read lists. */
export type Readable =
  | { readonly _tag: "Listed"; readonly repos: ReadonlyArray<ReadableRepo> }
  /** More than `MAX_REST_PAGES` pages: nothing of it is shown, not even how many. */
  | { readonly _tag: "TooMany" };

/**
 * The repos of installation `id` the user can read, as GitHub lists them to them.
 *
 * Requests: 1 a page of 100, at most `MAX_REST_PAGES`.
 */
export const readableRepos = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  id: number,
): Effect.Effect<Readable, UserError> => {
  const path = `/user/installations/${id}/repositories`;
  const tooMany = `GET ${path}: more than ${MAX_REST_PAGES} pages of repositories`;
  return pages(client, token, path, "repositories").pipe(
    Effect.flatMap((items) =>
      Effect.forEach(items, (r) => {
        const repoId = J.u64(J.at(r, "id"));
        const fullName = J.str(J.at(r, "full_name"));
        const isPrivate = J.bool(J.at(r, "private"));
        return repoId === undefined || fullName === undefined || isPrivate === undefined
          ? Effect.fail(
              new GitHubFailed({ reason: "a listed repo without its id, name or privacy" }),
            )
          : Effect.succeed({ repoId, fullName, private: isPrivate });
      }),
    ),
    Effect.map((repos): Readable => ({ _tag: "Listed", repos })),
    Effect.catchTag("GitHubFailed", (e) =>
      e.reason === tooMany ? Effect.succeed<Readable>({ _tag: "TooMany" }) : Effect.fail(e),
    ),
  );
};
