// What the Publisher asks of GitHub: to create blobs, trees and commits in the job's repository,
// through the Git Data API, and nothing else. It holds no token and sends none: the gate injects
// the job's write token on exactly these requests while their phase lasts, and drops any
// `authorization` the Publisher could send. It moves no ref; the trusted side does.
//
// What GitHub answers is read within `ANSWER_MAX` bytes, and only the id it names is kept, as an
// object id: whatever else an answer carries, the job's bytes among it, is read no further.
//
// A transient failure is sent again, as the Rust's client sends it (`crates/github/src/app.rs`,
// `send` and `retry_after`): at most `ATTEMPTS` times in all; a network error or a 5xx after a
// backoff from a second, doubling; a rate limit (429, or a 403 that says so) after the wait GitHub
// names, a minute when it names none, never more than `MAX_WAIT_MS`. Never past the phase's
// deadline: a wait that would pass it fails at once. Repeating a creation is harmless: a blob or a
// tree is its content's, and a repeated commit is one no ref points at, whose answer is checked
// as any.
import { Buffer } from "node:buffer";

/** GitHub's API, which the gate's intercept answers for. */
export const API = "https://api.github.com";
/** The API version every request names, as `packages/github`'s requests do. */
export const API_VERSION = "2022-11-28";
/** The most of one answer read: an object's id and its URL take a few hundred bytes. */
export const ANSWER_MAX = 64 * 1024;
/** How many times a request is sent before its transient failure counts: the Rust's. */
export const ATTEMPTS = 5;
/** The first backoff after a network error or a 5xx, doubling after each: the Rust's. */
export const BACKOFF_MS = 1000;
/** The longest a rate limit is waited for: the Rust's. */
export const MAX_WAIT_MS = 10 * 60_000;
/** How much of a refusal's text a failure keeps. */
const SAID_MAX = 200;

const OID = /^[0-9a-f]{40}$/;
/** An object's id as GitHub names one: 40 hex digits, and not all zeros, which git reads as none. */
const isOid = (u: unknown): u is string => typeof u === "string" && OID.test(u) && !/^0+$/.test(u);
/** An owner and a name as the gate checks them: GitHub's alphabets, and no `.` or `..` name. */
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const isRepo = (repo: string) => {
  const [owner = "", name = "", more] = repo.split("/");
  return (
    more === undefined && OWNER.test(owner) && NAME.test(name) && name !== "." && name !== ".."
  );
};

/** A request GitHub did not answer with the object asked for. */
export class RemoteFailed extends Error {}

/** GitHub made an object other than the one asked for: never transient. */
export class Mismatch extends Error {}

/** What the Publisher creates, each answered with the new object's id. */
export interface Remote {
  /** A blob of `content`. */
  readonly createBlob: (content: Uint8Array) => Promise<string>;
}

/** The clock a client waits by, and the phase's deadline on it. */
export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** When the phase must be over: no wait goes past it. */
  readonly deadline: number;
}

export const realClock = (deadline = Number.POSITIVE_INFINITY): Clock => ({
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  deadline,
});

/** The text of `body`, read within `max` bytes. */
const answer = async (res: Response, what: string, max: number): Promise<string> => {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const parts: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new RemoteFailed(`${what}: an answer past ${max} bytes`);
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(parts).toString("utf8");
};

/** The printable start of what GitHub said, for a failure to name. */
const said = (text: string) =>
  text
    .slice(0, SAID_MAX)
    .replace(/[^\x20-\x7e]/g, "?")
    .trim();

/**
 * How long to wait before sending again, as the Rust's `retry_after`: a 5xx after `backoff`; a
 * rate limit as long as GitHub says (`retry-after`, or its reset once none is left), a minute when
 * it does not say; `undefined` for any other answer, which is GitHub's last word.
 */
export const retryAfter = (
  res: Response,
  text: string,
  backoff: number,
  now: number,
): { readonly ms: number; readonly limited: boolean } | undefined => {
  const header = (name: string) => {
    const v = res.headers.get(name)?.trim();
    return v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined;
  };
  const exhausted = header("x-ratelimit-remaining") === 0;
  const limited =
    res.status === 429 ||
    (res.status === 403 &&
      (exhausted || header("retry-after") !== undefined || text.includes("secondary rate limit")));
  if (!limited) return res.status >= 500 ? { ms: backoff, limited: false } : undefined;
  const reset = header("x-ratelimit-reset");
  const secs =
    header("retry-after") ??
    (exhausted && reset !== undefined ? Math.max(1, reset - Math.floor(now / 1000)) : 60);
  return { ms: secs * 1000, limited: true };
};

/**
 * GitHub's Git Data API for `repo`, `owner/name`, through `send` (`fetch` by default), waiting by
 * `clock` between the attempts of a transient failure.
 */
export const remote = (
  repo: string,
  send: typeof fetch = fetch,
  clock: Clock = realClock(),
): Remote => {
  if (!isRepo(repo)) throw new RemoteFailed(`not a repository's name: ${said(repo)}`);
  const post = async (
    kind: "blobs" | "trees" | "commits",
    body: unknown,
    max: number,
  ): Promise<Record<string, unknown>> => {
    const what = `POST /repos/${repo}/git/${kind}`;
    const text = JSON.stringify(body);
    let backoff = BACKOFF_MS;
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      let answered = "";
      let lost: unknown;
      try {
        res = await send(`${API}/repos/${repo}/git/${kind}`, {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            "content-type": "application/json",
            "user-agent": "mergeloop-publisher",
            "x-github-api-version": API_VERSION,
          },
          body: text,
          redirect: "manual",
        });
        answered = await answer(res, what, max);
      } catch (e) {
        if (e instanceof RemoteFailed) throw e;
        res = undefined;
        lost = e;
      }
      const wait =
        res === undefined
          ? { ms: backoff, limited: false }
          : retryAfter(res, answered, backoff, clock.now());
      if (wait !== undefined) {
        const why = res === undefined ? String(lost) : `${res.status} ${said(answered)}`;
        if (attempt >= ATTEMPTS) throw new RemoteFailed(`${what}: ${why}, ${attempt} times`);
        if (wait.ms > MAX_WAIT_MS)
          throw new RemoteFailed(`${what}: rate limited for ${wait.ms / 1000}s`);
        if (clock.now() + wait.ms > clock.deadline)
          throw new RemoteFailed(`${what}: ${why}, and no time is left to try again`);
        await clock.sleep(wait.ms);
        backoff *= 2;
        continue;
      }
      const got = res as Response;
      if (got.status !== 201) throw new RemoteFailed(`${what}: ${got.status} ${said(answered)}`);
      let json: unknown;
      try {
        json = JSON.parse(answered);
      } catch {
        throw new RemoteFailed(`${what}: an answer that is not JSON`);
      }
      if (!isOid((json as { sha?: unknown } | null)?.sha))
        throw new RemoteFailed(`${what}: an answer with no object id`);
      return json as Record<string, unknown>;
    }
  };
  const shaOf = (json: Record<string, unknown>) => json.sha as string;
  return {
    createBlob: async (content) =>
      shaOf(
        await post(
          "blobs",
          {
            content: Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString(
              "base64",
            ),
            encoding: "base64",
          },
          ANSWER_MAX,
        ),
      ),
  };
};
