// How a call with a user's token fails, beside `GitHubError`: `Revoked` and `Forbidden` in
// `crates/github/src/setup.rs`. A user call fails with `UserError`.
import * as Schema from "effect/Schema";
import { type GitHubError, scrubUrls } from "../errors.ts";

/**
 * GitHub no longer takes the user's token: a 401. They revoked it, or the refresh token expired.
 * Their session is over.
 */
export class GitHubRevoked extends Schema.TaggedError<GitHubRevoked>()("GitHubRevoked", {}) {}

/** The most of a refusal's body an error keeps: enough to say why, never a whole page. */
const BODY_CAP = 500;

/**
 * GitHub will not let the token do this, for a reason other than its rate limit: a 403 that is
 * no rate limit, as an App's installation token reading `/user` gets.
 */
export class GitHubForbidden extends Schema.TaggedError<GitHubForbidden>()("GitHubForbidden", {
  status: Schema.Number,
  /** GitHub's words, scrubbed of URLs' secrets and cut to `BODY_CAP` characters. */
  body: Schema.String,
}) {
  constructor(props: { readonly status: number; readonly body: string }) {
    super({ status: props.status, body: scrubUrls(props.body).slice(0, BODY_CAP) });
  }
}

/** How a call with a user's token fails. */
export type UserError = GitHubError | GitHubRevoked | GitHubForbidden;

/**
 * The most pages of the user's installations (`GET /user/installations`, 100 a page) any read of
 * them takes: sign-in, the hourly check, and the owner rule alike, so a user one can read the
 * others can. 1,000 installations of this App within one user's reach.
 */
export const MAX_INSTALLATION_PAGES = 10;

/**
 * GitHub lists more of the App's installations to the user than `MAX_INSTALLATION_PAGES` pages
 * hold: said as soon as a page's `total_count` shows it, and never read further.
 */
export class TooManyInstallations extends Schema.TaggedError<TooManyInstallations>()(
  "TooManyInstallations",
  {},
) {}
