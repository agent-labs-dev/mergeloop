// What the Publisher asks of GitHub: to create blobs, trees and commits in the job's repository,
// through the Git Data API, and nothing else. It holds no token and sends none: the gate injects
// the job's write token on exactly these requests while their phase lasts, and drops any
// `authorization` the Publisher could send. It moves no ref; the trusted side does.
//
// What GitHub answers is read within `ANSWER_MAX` bytes, and only the id it names is kept, as an
// object id: whatever else an answer carries, the job's bytes among it, is read no further.
import { Buffer } from "node:buffer";

/** GitHub's API, which the gate's intercept answers for. */
export const API = "https://api.github.com";
/** The API version every request names, as `packages/github`'s requests do. */
export const API_VERSION = "2022-11-28";
/** The most of one answer read: an object's id and its URL take a few hundred bytes. */
export const ANSWER_MAX = 64 * 1024;
/** How much of a refusal's text a failure keeps. */
const SAID_MAX = 200;

const OID = /^[0-9a-f]{40}$/;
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

/** What the Publisher creates, each answered with the new object's id. */
export interface Remote {
  /** A blob of `content`. */
  readonly createBlob: (content: Uint8Array) => Promise<string>;
}

/** The text of `body`, read within `ANSWER_MAX` bytes. */
const answer = async (res: Response, what: string): Promise<string> => {
  const reader = res.body?.getReader();
  if (reader === undefined) return "";
  const parts: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > ANSWER_MAX) throw new RemoteFailed(`${what}: an answer past ${ANSWER_MAX} bytes`);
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
 * GitHub's Git Data API for `repo`, `owner/name`, through `send` (`fetch` by default). Each
 * creation is one request, never repeated here: a failure fails the phase.
 */
export const remote = (repo: string, send: typeof fetch = fetch): Remote => {
  if (!isRepo(repo)) throw new RemoteFailed(`not a repository's name: ${said(repo)}`);
  const post = async (kind: "blobs" | "trees" | "commits", body: unknown): Promise<string> => {
    const what = `POST /repos/${repo}/git/${kind}`;
    const res = await send(`${API}/repos/${repo}/git/${kind}`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "mergeloop-publisher",
        "x-github-api-version": API_VERSION,
      },
      body: JSON.stringify(body),
      redirect: "manual",
    });
    const text = await answer(res, what);
    if (res.status !== 201) throw new RemoteFailed(`${what}: ${res.status} ${said(text)}`);
    let sha: unknown;
    try {
      sha = (JSON.parse(text) as { sha?: unknown }).sha;
    } catch {
      throw new RemoteFailed(`${what}: an answer that is not JSON`);
    }
    if (typeof sha !== "string" || !OID.test(sha))
      throw new RemoteFailed(`${what}: an answer with no object id`);
    return sha;
  };
  return {
    createBlob: (content) =>
      post("blobs", { content: Buffer.from(content).toString("base64"), encoding: "base64" }),
  };
};
