// What the Publisher asks of GitHub: to create blobs, trees and commits in the job's repository,
// through the Git Data API, and nothing else. It holds no token and sends none: the gate injects
// the job's write token on exactly these requests while their phase lasts, and drops any
// `authorization` the Publisher could send. It moves no ref; the trusted side does.
//
// What GitHub answers is read within a bound for its route, and only the ids it names are kept:
// whatever else an answer carries, the job's bytes among it, is read no further. A blob's answer
// is a few hundred bytes (`ANSWER_MAX`); a tree's lists its root's entries, whose names are the
// job's (`TREE_ANSWER_MAX`); a commit's echoes its message, which is the job's too, so a message
// is held to `MESSAGE_MAX` bytes and the answer to that, escaped, and more (`commitAnswerMax`).
//
// A tree is made as the Rust's `create_tree` makes it (`crates/github/src/repo.rs`): no entries is
// the base tree, as GitHub refuses a tree with none; when GitHub answers that it timed out on many
// entries, each half goes on the tree the half before made, at most 2 × entries - 1 requests.
//
// A transient failure is sent again, as the Rust's client sends it (`crates/github/src/app.rs`,
// `send` and `retry_after`): at most `ATTEMPTS` times in all; a network error or a 5xx after a
// backoff from a second, doubling; a rate limit (429, or a 403 that says so) after the wait GitHub
// names, a minute when it names none, never more than `MAX_WAIT_MS`. Never past the phase's
// deadline: a wait that would pass it fails at once. Repeating a creation is harmless: a blob or a
// tree is its content's, and a repeated commit is one no ref points at, whose answer is checked
// as any.
//
// A refusal GitHub will repeat is `Refused`, with what it said: a 422 (its validation failure)
// that is not its time-out. Any other failure (a network error, a 5xx, a rate limit, past the
// deadline, any other status) is `RemoteFailed`, which may not happen again.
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
/** A tree's answer: its root's entries, at most `Checks.PATHS_MAX` of them, each a name and two ids. */
export const TREE_ANSWER_MAX = 32 * 1024 * 1024;
/** The longest commit message created, in UTF-8 bytes. */
export const MESSAGE_MAX = 64 * 1024;
/** A commit's answer: its message, each byte escaped at worst into six, and the rest. */
export const commitAnswerMax = (message: string) =>
  ANSWER_MAX + 6 * new TextEncoder().encode(message).length;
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

/** GitHub refused the request as it would refuse it again: a 422 that is not its time-out. */
export class Refused extends Error {}

/** GitHub made an object other than the one asked for: never transient. */
export class Mismatch extends Error {}

/**
 * One entry of a tree to make, as GitHub takes it: a blob's id (a file or a symlink), a commit's
 * for a submodule (mode `160000`, type `commit`), or `null` to delete the path.
 */
export interface Entry {
  readonly path: string;
  readonly mode: string;
  readonly type: "blob" | "commit";
  readonly sha: string | null;
}

/** What the Publisher creates, each answered with the new object's id. */
export interface Remote {
  /** A blob of `content`. */
  readonly createBlob: (content: Uint8Array) => Promise<string>;
  /** `baseTree` with `entries` applied; none is `baseTree`. */
  readonly createTree: (baseTree: string, entries: ReadonlyArray<Entry>) => Promise<string>;
  /**
   * A commit of `tree` on `parents`, with no author or committer: GitHub makes it the App's, and
   * signs it. Its answer must name the tree and the parents asked for, or it is a `Mismatch`.
   */
  readonly createCommit: (
    message: string,
    tree: string,
    parents: ReadonlyArray<string>,
  ) => Promise<string>;
}

/** Whether GitHub gave up on a tree for taking too long: a 422 that says so (the Rust's `timed_out`). */
const timedOut = (status: number, text: string) => {
  if (status !== 422) return false;
  try {
    const message = (JSON.parse(text) as { message?: unknown } | null)?.message;
    return typeof message === "string" && message.includes("timed out");
  } catch {
    return false;
  }
};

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
  bounds: { readonly treeAnswerMax: number } = { treeAnswerMax: TREE_ANSWER_MAX },
): Remote => {
  if (!isRepo(repo)) throw new RemoteFailed(`not a repository's name: ${said(repo)}`);
  /** The answer to one creation, once it is no transient failure: its status and its text. */
  const request = async (
    kind: "blobs" | "trees" | "commits",
    body: unknown,
    max: number,
  ): Promise<{ readonly status: number; readonly text: string }> => {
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
      return { status: (res as Response).status, text: answered };
    }
  };
  /** A creation GitHub must answer 201 with an object's id: its answer. */
  const made = (kind: string, a: { readonly status: number; readonly text: string }) => {
    const what = `POST /repos/${repo}/git/${kind}`;
    if (a.status === 422 && !timedOut(a.status, a.text))
      throw new Refused(`${what}: 422 ${a.text.replace(/[^\x20-\x7e]/g, "?").trim()}`);
    if (a.status !== 201) throw new RemoteFailed(`${what}: ${a.status} ${said(a.text)}`);
    let json: unknown;
    try {
      json = JSON.parse(a.text);
    } catch {
      throw new RemoteFailed(`${what}: an answer that is not JSON`);
    }
    if (!isOid((json as { sha?: unknown } | null)?.sha))
      throw new RemoteFailed(`${what}: an answer with no object id`);
    return json as Record<string, unknown>;
  };
  const post = async (kind: "blobs" | "trees" | "commits", body: unknown, max: number) =>
    made(kind, await request(kind, body, max));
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
    createTree: async (baseTree, entries) => {
      let tree = baseTree;
      const chunks: Array<ReadonlyArray<Entry>> = [entries];
      for (let chunk = chunks.pop(); chunk !== undefined; chunk = chunks.pop()) {
        if (chunk.length === 0) continue;
        const a = await request("trees", { base_tree: tree, tree: chunk }, bounds.treeAnswerMax);
        if (timedOut(a.status, a.text) && chunk.length > 1) {
          const half = Math.floor(chunk.length / 2);
          chunks.push(chunk.slice(half), chunk.slice(0, half));
        } else tree = shaOf(made("trees", a));
      }
      return tree;
    },
    createCommit: async (message, tree, parents) => {
      if (new TextEncoder().encode(message).length > MESSAGE_MAX)
        throw new RemoteFailed(`a commit message past ${MESSAGE_MAX} bytes`);
      const json = await post(
        "commits",
        { message, tree, parents: [...parents] },
        commitAnswerMax(message),
      );
      const madeTree = (json.tree as { sha?: unknown } | undefined)?.sha;
      const madeParents = Array.isArray(json.parents)
        ? json.parents.map((p) => (p as { sha?: unknown } | null)?.sha)
        : undefined;
      if (madeTree !== tree)
        throw new Mismatch(`GitHub made the commit of another tree than ${tree}`);
      if (
        madeParents === undefined ||
        madeParents.length !== parents.length ||
        madeParents.some((p, i) => p !== parents[i])
      )
        throw new Mismatch(`GitHub made the commit on other parents than ${parents.join(" ")}`);
      return shaOf(json);
    },
  };
};
