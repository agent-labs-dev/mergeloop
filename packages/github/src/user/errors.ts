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
