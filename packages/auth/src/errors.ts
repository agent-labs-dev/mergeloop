// How a flow or a check refuses: `ApiError` in `crates/web/src/lib.rs`, as far as auth raises it.
// A refusal's text is the response's body; nothing in any of these holds a secret.

import type { GitHubError, User } from "@mergeloop/github";
import { describeRateLimited, GitHubRateLimited, remaining } from "@mergeloop/github";
import type { StoreError } from "@mergeloop/store/errors";
import type { VaultError } from "@mergeloop/vault";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

/**
 * `ApiError::Status`: a status and a message for the user, the body as plain text; for a 429 or a
 * 503, how long until the caller may ask again, in `Retry-After`.
 */
export class AuthRefused extends Schema.TaggedError<AuthRefused>()("AuthRefused", {
  status: Schema.Number,
  message: Schema.String,
  retryAfterSecs: Schema.optional(Schema.Number),
}) {}

/** `ApiError::GitHubLimited`: GitHub's rate limit is used up until `until`. A 503. */
export class AuthLimited extends Schema.TaggedError<AuthLimited>()("AuthLimited", {
  until: Schema.DateTimeUtc,
}) {}

/** `ApiError::Internal`: a 500 that says `internal error`; `reason` is for the log alone. */
export class AuthInternal extends Schema.TaggedError<AuthInternal>()("AuthInternal", {
  reason: Schema.String,
}) {}

export type AuthError = AuthRefused | AuthLimited | AuthInternal;

export const refused = (status: number, message: string, retryAfterSecs?: number): AuthRefused =>
  new AuthRefused(
    retryAfterSecs === undefined ? { status, message } : { status, message, retryAfterSecs },
  );

/** What a store, the vault or GitHub failing is to a request: `From<anyhow::Error> for ApiError`. */
export const internal = (
  e: StoreError | VaultError | GitHubError | User.UserError | AuthInternal,
): AuthInternal | AuthLimited => {
  switch (e._tag) {
    case "GitHubRateLimited":
      return new AuthLimited({ until: e.until });
    case "AuthInternal":
      return e;
    case "GitHubFailed":
      return new AuthInternal({ reason: e.reason });
    case "GitHubNotFound":
      return new AuthInternal({ reason: `not found: ${e.what}` });
    case "GitHubRevoked":
      return new AuthInternal({ reason: "GitHub revoked the user's token" });
    // Its body is GitHub's to word: a failure that may reach a redirect quotes none of it.
    case "GitHubForbidden":
      return new AuthInternal({ reason: `GitHub answered ${e.status}` });
    default:
      return new AuthInternal({ reason: e.message });
  }
};

/** The text of a failure, as the Rust's `{e:#}` shows a user: where it goes into a redirect. */
export const describe = (e: AuthError, now: DateTime.Utc): string => {
  switch (e._tag) {
    case "AuthRefused":
      return e.message;
    case "AuthLimited":
      return describeRateLimited(limitedOf(e), now);
    case "AuthInternal":
      return e.reason;
  }
};

/**
 * What a client is told of `e`, in a redirect: `describe`'s words, but an internal error's
 * reason stays in the log and the client reads `internal error`. The Rust redirects with the
 * reason; this differs on purpose.
 */
export const shown = (e: AuthError, now: DateTime.Utc): string =>
  e._tag === "AuthInternal" ? "internal error" : describe(e, now);

/** The limit as `@mergeloop/github` describes it. */
const limitedOf = (e: AuthLimited): GitHubRateLimited => new GitHubRateLimited({ until: e.until });

/** Whole seconds until a limit lifts, at least 1: `Retry-After`. */
export const retryAfterSecs = (e: AuthLimited, now: DateTime.Utc): number =>
  Math.max(1, Math.floor(remaining(limitedOf(e), now) / 1000));

export const utcOf = (nowMs: number): DateTime.Utc => DateTime.makeUnsafe(nowMs);
