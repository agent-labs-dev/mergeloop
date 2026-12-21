// How a call to GitHub fails. Every method of `GitHub` and `Reads` fails with `GitHubError`;
// callers catch the tags they act on. The Rust returns `anyhow::Error`: the loop downcasts only
// `RateLimited`, and the read cache treats any failed PR read as a PR gone. Everything else ends
// the tick, which the next one retries.
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * GitHub's rate limit is used up until `until`. A service raises it as soon as a response tells
 * it the limit and its reset, and never waits for it, as the Rust waits up to 10 minutes inside
 * the call: the caller stops calling until then, as a Durable Object by an alarm at `until`.
 * The Rust's loop finds it under the context its callers add (`downcast_ref`); here a caller
 * that adds context keeps this error as it is, so its tag still tells it.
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
 * What the call names is not on GitHub: a repo, a PR, a branch, a commit or a workflow run
 * deleted, expired or never there. A write that finds its target gone does what the Rust does
 * with the 404 where its method says so; otherwise it raises this.
 */
/**
 * `text` with what a URL in it may hold of a secret taken out: its userinfo, query and fragment,
 * whatever its scheme or case. A redirect's URL may be signed, as a log's storage is, and an
 * answer GitHub gives may quote one: every failure's text passes through here, as it is built.
 */
export const scrubUrls = (text: string): string =>
  text.replace(/\b([a-z][a-z0-9+.-]*):\/\/([^\s"'<>\\]*)/gi, (_, scheme: string, rest: string) => {
    const end = rest.search(/[?#]/);
    const main = end >= 0 ? rest.slice(0, end) : rest;
    const slash = main.indexOf("/");
    const authority = slash >= 0 ? main.slice(0, slash) : main;
    const at = authority.lastIndexOf("@");
    const kept = at >= 0 ? `…@${main.slice(at + 1)}` : main;
    return `${scheme}://${kept}${end >= 0 ? "?…" : ""}`;
  });

export class GitHubNotFound extends Schema.TaggedError<GitHubNotFound>()("GitHubNotFound", {
  /** What was not found, as `pull 7` or `ref heads/main`, for the log. */
  what: Schema.String,
  /**
   * The PR GitHub answered it has no such PR of: the repo and the App's installation were
   * reached. Absent when anything else was not found, the repo or the installation too.
   */
  pr: Schema.optional(Schema.Number),
}) {
  constructor(props: { readonly what: string; readonly pr?: number }) {
    super({ what: scrubUrls(props.what), ...(props.pr === undefined ? {} : { pr: props.pr }) });
  }
}

/**
 * Any other failure: a network error, a 5xx after its retries, an answer that does not parse, or
 * one GitHub refuses. Transient as far as the loop knows: it ends the tick, and the next retries.
 */
export class GitHubFailed extends Schema.TaggedError<GitHubFailed>()("GitHubFailed", {
  /** What failed and why, for the log, as the Rust's `anyhow` chain reads. Scrubbed of secrets. */
  reason: Schema.String,
  /**
   * The PR a read of one PR failed for: set by the queue's label view, never by a client, so a
   * step can hold that PR alone out and go on with the rest.
   */
  of: Schema.optional(Schema.Number),
}) {
  constructor(props: { readonly reason: string; readonly of?: number }) {
    super({ reason: scrubUrls(props.reason), ...(props.of === undefined ? {} : { of: props.of }) });
  }
}

/** How any call of `GitHub` or `Reads` fails. */
export type GitHubError = GitHubRateLimited | GitHubNotFound | GitHubFailed;

/** Whether `e` is a call of GitHub's failing. */
export const isGitHubError = (e: unknown): e is GitHubError =>
  e instanceof GitHubFailed || e instanceof GitHubNotFound || e instanceof GitHubRateLimited;

/** A call of GitHub's failure, said by its tag: the Rust's `format!("{e:#}")` of it. */
export const describeGitHub = (e: GitHubError): string => {
  switch (e._tag) {
    case "GitHubFailed":
      return e.reason;
    case "GitHubNotFound":
      return `not found: ${e.what}`;
    case "GitHubRateLimited":
      return "GitHub's API rate limit is used up";
  }
};

/**
 * A call reached the request ceiling its caller set (`countRequests`'s `limit`): it sent nothing
 * more, and is not retried. A `GitHubFailed`, so the three tags callers switch on stay all there
 * is; `isBudgetExceeded` tells it apart.
 */
export class GitHubBudgetExceeded extends GitHubFailed {
  constructor(readonly limit: number) {
    super({ reason: `the call's budget of ${limit} HTTP requests is spent` });
  }
}

export const isBudgetExceeded = (e: unknown): e is GitHubBudgetExceeded =>
  e instanceof GitHubBudgetExceeded;

/**
 * A write GitHub refused for what it asked (422): sent again, it is refused again. A
 * `GitHubFailed`, as `GitHubBudgetExceeded` is; `isRefused` tells it apart.
 */
export class GitHubRefused extends GitHubFailed {}

export const isRefused = (e: unknown): e is GitHubRefused => e instanceof GitHubRefused;

/**
 * A request not sent: its caller asked for the floor (`AllowanceFloor`), and GitHub's last word on
 * its pool left less than `ALLOWANCE_FLOOR` of the installation's allowance, until `reset` (ms). A
 * `GitHubFailed`, as `GitHubBudgetExceeded` is; `isFloored` tells it apart, and it is neither
 * GitHub's limit nor the call's budget.
 */
export class GitHubFloored extends GitHubFailed {
  readonly pool: string;
  readonly remaining: number;
  readonly limit: number;
  readonly reset: number;
  constructor(r: { pool: string; remaining: number; limit: number; reset: number }) {
    super({
      reason: `the installation's ${r.pool} allowance is down to ${r.remaining} of ${r.limit}`,
    });
    this.pool = r.pool;
    this.remaining = r.remaining;
    this.limit = r.limit;
    this.reset = r.reset;
  }
}

export const isFloored = (e: unknown): e is GitHubFloored => e instanceof GitHubFloored;

/**
 * Handles a call's own failure, `GitHubFailed` or `GitHubNotFound`, with `f`, and passes on
 * everything else as it is: a rate limit, and a spent budget, which has `GitHubFailed`'s tag but
 * is the caller's limit, and a floored request, never an answer to fold into another. Every handler of a `GitHubFailed`
 * in this package goes through it.
 */
export const catchFailure =
  <B, E2, R2>(f: (e: GitHubFailed | GitHubNotFound) => Effect.Effect<B, E2, R2>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, E | E2, R | R2> =>
    Effect.catch(
      self,
      (e: E): Effect.Effect<B, E | E2, R2> =>
        (e instanceof GitHubFailed && !isBudgetExceeded(e) && !isFloored(e)) ||
        e instanceof GitHubNotFound
          ? f(e)
          : Effect.fail(e),
    );
