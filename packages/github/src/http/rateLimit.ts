// Whether a response is a transient failure, and of what kind: `retry_after` and
// `graphql_rate_limited` in `crates/github/src/app.rs`, as pure functions of the response.

/** What to do about a response. */
export type Retry =
  /** A 5xx or a network error: send it again after `waitMs`. */
  | { readonly kind: "backoff"; readonly waitMs: number }
  /** A rate limit, which lifts in `waitSecs`. Never waited for here: the call fails at once. */
  | { readonly kind: "rateLimit"; readonly waitSecs: number };

/** Header values as GitHub sends them, names lowercased. */
export type HeaderValues = { readonly [name: string]: string | undefined };

/** Rust's `trim().parse::<u64>()`: an unsigned decimal, nothing else. */
const header = (headers: HeaderValues, name: string): number | undefined => {
  const v = headers[name]?.trim();
  if (v === undefined || !/^\+?[0-9]+$/.test(v)) return undefined;
  const n = Number(v.replace(/^\+/, ""));
  return Number.isSafeInteger(n) ? n : undefined;
};

/**
 * `retry-after` in seconds from `nowSecs`, as RFC 9110 allows it: delta-seconds, or an HTTP-date.
 * Present but neither, or past what a number holds, it still says "rate limited": a minute, or
 * the longest the caller allows. Absent or empty: `undefined`.
 */
const retryAfterSecs = (headers: HeaderValues, nowSecs: number): number | undefined => {
  const v = headers["retry-after"]?.trim();
  if (v === undefined || v === "") return undefined;
  if (/^\+?[0-9]+$/.test(v)) {
    const n = Number(v.replace(/^\+/, ""));
    return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
  }
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(Math.ceil(at / 1000) - nowSecs, 1) : LIMIT_UNTOLD_SECS;
};

/**
 * How GitHub's own message for a rate limit begins, in any case: its primary limit ("API rate
 * limit exceeded for ..."), its secondary ("You have exceeded a secondary rate limit ...", also
 * met as "Secondary rate limit ...") and the older "You have triggered an abuse detection
 * mechanism ...". Matched at the start of the top-level `message` of a JSON body alone: text a
 * refusal quotes from elsewhere (a ruleset's name, a policy's) sits later in it, or in another
 * field, and is never read as a limit.
 */
const LIMIT_MESSAGE =
  /^(?:API rate limit exceeded|(?:You have exceeded a )?secondary rate limit|You have triggered an abuse detection mechanism)/i;

/** Whether `body` is GitHub's JSON for a rate limit: its `message` begins as one does. */
const saysLimited = (body: string): boolean => {
  if (!body.trimStart().startsWith("{")) return false;
  try {
    const message = (JSON.parse(body) as { message?: unknown } | null)?.message;
    return typeof message === "string" && LIMIT_MESSAGE.test(message.trim());
  } catch {
    return false;
  }
};

/** How long a rate limit GitHub gives no time for lasts, as taken here: a minute. */
export const LIMIT_UNTOLD_SECS = 60;

/**
 * Whether the response is a transient failure. A primary or secondary rate limit: 429; a 403 with
 * `x-ratelimit-remaining: 0`, any `retry-after`, or GitHub's message for a rate limit
 * (`saysLimited`); a GraphQL 200 whose errors say so. It lifts after `retry-after`, at
 * `x-ratelimit-reset` when used up, or else in a minute. A 5xx is retried after `backoffMs`.
 */
export const retryAfter = (
  status: number,
  headers: HeaderValues,
  body: string,
  backoffMs: number,
  nowSecs: number,
): Retry | undefined => {
  const exhausted = header(headers, "x-ratelimit-remaining") === 0;
  const told = retryAfterSecs(headers, nowSecs);
  const limited =
    status === 429 ||
    (status === 403 && (exhausted || told !== undefined || saysLimited(body))) ||
    (status >= 200 && status < 300 && graphqlRateLimited(body));
  if (!limited) {
    return status >= 500 && status < 600 ? { kind: "backoff", waitMs: backoffMs } : undefined;
  }
  const reset = header(headers, "x-ratelimit-reset");
  const waitSecs =
    told !== undefined
      ? told
      : reset !== undefined && exhausted
        ? Math.max(Math.max(0, reset - nowSecs), 1)
        : LIMIT_UNTOLD_SECS;
  return { kind: "rateLimit", waitSecs };
};

/** GraphQL answers its rate limit with a 200 whose errors say `RATE_LIMITED`, or `RATE_LIMIT`. */
export const graphqlRateLimited = (body: string): boolean => {
  if (!body.includes("RATE_LIMIT")) return false;
  let res: unknown;
  try {
    res = JSON.parse(body);
  } catch {
    return false;
  }
  const errors = (res as { errors?: unknown } | null)?.errors;
  return (
    Array.isArray(errors) &&
    errors.some((e) => {
      const t = (e as { type?: unknown } | null)?.type;
      return t === "RATE_LIMITED" || t === "RATE_LIMIT";
    })
  );
};

/** The `rel="next"` URL of a `Link` header: `next_link` in `app.rs`. */
export const nextLink = (link: string): string | undefined => {
  const next = link.split(",").find((l) => l.includes('rel="next"'));
  if (next === undefined) return undefined;
  const url = (next.split(";")[0] ?? "").trim();
  return url.startsWith("<") && url.endsWith(">") && url.length >= 2 ? url.slice(1, -1) : undefined;
};
