// How a call to GitHub fails, as far as the queue tells failures apart. The Rust returns
// `anyhow::Error` and the loop downcasts only `RateLimited`; the read cache treats any failed PR
// read as a PR gone. Everything else ends the tick, which the next one retries.
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

/**
 * GitHub's rate limit is used up, past the longest wait for it. The caller should stop calling
 * until `until`: the loop sleeps until then instead of ticking.
 */
export class GitHubRateLimited extends Schema.TaggedError<GitHubRateLimited>()(
  "GitHubRateLimited",
  { until: Schema.DateTimeUtc },
) {}

/** How long from `now` until the limit lifts: zero once it has. */
export const remaining = (limited: GitHubRateLimited, now: DateTime.Utc): number =>
  Math.max(0, DateTime.toEpochMillis(limited.until) - DateTime.toEpochMillis(now));

/** Rust's `Display`, as of `now`: when the limit resets, as UTC time of day, and in how many minutes. */
export const describeRateLimited = (limited: GitHubRateLimited, now: DateTime.Utc): string => {
  const secs = Math.floor(remaining(limited, now) / 1000);
  const mins = Math.max(1, Math.ceil(secs / 60));
  const at = Math.floor(Math.max(0, DateTime.toEpochMillis(limited.until)) / 1000) % 86_400;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `GitHub's API rate limit is used up: it resets at ${pad(Math.floor(at / 3600))}:${pad(Math.floor(at / 60) % 60)}:${pad(at % 60)}Z, in ${mins} min`;
};

/**
 * What the call reads is not on GitHub: a PR, a branch, a commit or a file deleted or never
 * there. Raised only by reads; a write that finds its target gone does what the Rust does with
 * the 404, as its method says.
 */
export class GitHubNotFound extends Schema.TaggedError<GitHubNotFound>()("GitHubNotFound", {
  /** What was not found, as `pull 7` or `ref heads/main`, for the log. */
  what: Schema.String,
}) {}

/**
 * Any other failure: a network error, a 5xx after its retries, an answer that does not parse, or
 * one GitHub refuses. Transient as far as the loop knows: it ends the tick, and the next retries.
 */
export class GitHubFailed extends Schema.TaggedError<GitHubFailed>()("GitHubFailed", {
  /** What failed and why, for the log, as the Rust's `anyhow` chain reads. */
  reason: Schema.String,
}) {}

/** How a write, or a read of what is always there, fails. */
export type GitHubError = GitHubRateLimited | GitHubFailed;

/** How a read of what may be gone fails. */
export type GitHubReadError = GitHubRateLimited | GitHubNotFound | GitHubFailed;
