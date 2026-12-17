// What a job is, as the runner holds it: the request, what GitHub says of the PR, the job derived
// from that, and the runner's key. What is fetched and whether an agent runs come from GitHub's
// record of the PR, never from the request.
import * as Effect from "effect/Effect";

/** A JSON value: all a request's settings can hold. */
export type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

/** How a rebase brings the PR up to date with its trunk: the job spec's `update`. */
export type Update = "rebase" | "merge" | "either";

/**
 * What every request names: who asks, about which PR and head, what it goes onto, and how it
 * publishes. The trunk and the layer below are the queue's job request's (`trunk`, `trunkSha`,
 * and for a stack layer the layer below's branch and its head as it was), one source for the
 * JobBox's spec and the Publisher's.
 */
type Asked = {
  readonly requesterTag: string;
  readonly installationId: number;
  readonly repoId: number;
  readonly requesterId: string;
  readonly prNumber: number;
  readonly expectedHead: string;
  readonly agent: boolean;
  /** `createOnly`: a stack layer, whose refs the adapter moves together. */
  readonly publishMode: "move" | "createOnly";
  /** The branch the PR merges into, and the commit of it the job goes onto. */
  readonly trunk: string;
  readonly trunkSha: string;
  /** A stack layer's: the layer below's branch, where its changes start. `null` for a PR or a stack's bottom. */
  readonly base: string | null;
  /** A stack layer's: the layer below's head as it was, from which the layer's own commits start. */
  readonly upstream: string | null;
  readonly update: Update;
};

/**
 * A branch name as git's `check-ref-format --branch` takes it, and as the Publisher's spec checks
 * one (#615, `isBranch`): printable ASCII, at most 255, none of git's special characters or
 * sequences, no leading `-`, no component that starts with `.` or ends with `.lock`.
 */
export const isBranch = (u: unknown): u is string => {
  if (typeof u !== "string" || u.length === 0 || u.length > 255) return false;
  if (!/^[\x21-\x7e]+$/.test(u) || /[:?*[\\^~]/.test(u)) return false;
  if (
    u === "@" ||
    u === "HEAD" ||
    u.startsWith("-") ||
    u.includes("..") ||
    u.includes("@{") ||
    u.includes("//")
  )
    return false;
  if (u.endsWith("/") || u.endsWith(".")) return false;
  return u.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
};

/** A commit id: 40 or 64 lowercase hex digits, not all zeros. */
export const isCommit = (u: unknown): u is string =>
  typeof u === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(u) && !/^0+$/.test(u);

/**
 * Whether a request held by a record names what it goes onto: one stored before the request had
 * these fields does not, and its job cannot be specified.
 */
export const namesItsBase = (req: Request): boolean =>
  ["trunk", "trunkSha", "base", "upstream", "update"].every((k) => Object.hasOwn(req, k));

/** A review's own: what its spec is made with, past the PR. */
export type ReviewParams = {
  /** Where its changes start: the trunk, or the layer below. */
  readonly base: string;
  /** Review only the commits after this one. */
  readonly since: string | null;
  /** The review's settings, with its model, as the requester encoded them. */
  readonly settings: Json;
};

/** An answer's own: the review it answers about, and the question. */
export type AnswerParams = {
  readonly reviewId: number;
  readonly question: {
    readonly id: string;
    readonly finding: string | null;
    readonly body: string;
  };
  readonly settings: Json;
};

/**
 * A job asked for: one shape per task, a review's and an answer's with their parameters, and every
 * leaf a JSON value. What the record keeps, and what its digest covers, is exactly this.
 */
export type Request =
  | (Asked & { readonly task: "rebase" | "fix" })
  | (Asked & { readonly task: "review"; readonly params: ReviewParams })
  | (Asked & { readonly task: "answer"; readonly params: AnswerParams });

export type Task = Request["task"];

/** The most a request's text may hold, in UTF-16 code units: what is stored, settings and all. */
export const REQUEST_MAX_CHARS = 64 * 1024;
/** The deepest a request's JSON may nest, its settings included. */
export const REQUEST_MAX_DEPTH = 32;

/** How deep JSON `text` nests, read in one pass: no recursion, whatever the text. */
const depthOf = (text: string): number => {
  let depth = 0;
  let most = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (quoted) {
      if (ch === 0x5c) i++;
      else if (ch === 0x22) quoted = false;
    } else if (ch === 0x22) quoted = true;
    else if (ch === 0x5b || ch === 0x7b) most = Math.max(most, ++depth);
    else if (ch === 0x5d || ch === 0x7d) depth--;
  }
  return most;
};

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);
/** Exactly `keys`, every one of them present: no more, no fewer. */
const exactly = (u: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  Object.keys(u).length === keys.length && keys.every((k) => Object.hasOwn(u, k));
const isInt = (u: unknown): u is number => Number.isSafeInteger(u);
const isString = (u: unknown): u is string => typeof u === "string";
const ASKED = [
  "requesterTag",
  "installationId",
  "repoId",
  "requesterId",
  "prNumber",
  "expectedHead",
  "agent",
  "publishMode",
  "trunk",
  "trunkSha",
  "base",
  "upstream",
  "update",
  "task",
] as const;

/**
 * `u` as a request, if it is one, exactly. It is written as JSON once, here; a value that cannot
 * be, as a cycle, a big integer or a getter that throws, is refused, as is a text past
 * `REQUEST_MAX_CHARS` or nesting past `REQUEST_MAX_DEPTH`. From then on the request is that text,
 * read back: what the code holds, stores and digests is what JSON says, never the caller's object.
 * It must have the fields of its task and no others, each of its type, every number a whole one
 * but the settings'. Else why not.
 */
export const decodeRequest = (
  u: unknown,
):
  | { readonly _tag: "Request"; readonly request: Request }
  | { readonly _tag: "Invalid"; readonly reason: string } => {
  const invalid = (reason: string) => ({ _tag: "Invalid", reason }) as const;
  let text: string | undefined;
  try {
    text = JSON.stringify(u);
  } catch {
    return invalid("not JSON");
  }
  if (text === undefined) return invalid("not JSON");
  if (text.length > REQUEST_MAX_CHARS) return invalid("too large");
  if (depthOf(text) > REQUEST_MAX_DEPTH) return invalid("too deep");
  return shaped(JSON.parse(text) as unknown);
};

/** A value read from JSON text, as a request, if it has its task's shape exactly. */
const shaped = (
  u: unknown,
):
  | { readonly _tag: "Request"; readonly request: Request }
  | { readonly _tag: "Invalid"; readonly reason: string } => {
  const invalid = (reason: string) => ({ _tag: "Invalid", reason }) as const;
  if (!isObject(u)) return invalid("not an object");
  const task = u.task;
  if (task !== "rebase" && task !== "fix" && task !== "review" && task !== "answer")
    return invalid("task");
  const withParams = task === "review" || task === "answer";
  if (!exactly(u, withParams ? [...ASKED, "params"] : ASKED)) return invalid("fields");
  if (!isString(u.requesterTag) || !isString(u.requesterId)) return invalid("a text field");
  if (!isCommit(u.expectedHead)) return invalid("expectedHead");
  if (!isInt(u.installationId) || !isInt(u.repoId) || !isInt(u.prNumber))
    return invalid("a number field");
  if (typeof u.agent !== "boolean") return invalid("agent");
  if (u.publishMode !== "move" && u.publishMode !== "createOnly") return invalid("publishMode");
  if (!isBranch(u.trunk)) return invalid("trunk");
  if (!isCommit(u.trunkSha)) return invalid("trunkSha");
  if (u.base !== null && !isBranch(u.base)) return invalid("base");
  // What a stack layer's job names of the layer below, per task, as the Rust's requesters set it:
  // a rebase or a fix replays the layer's own commits, so names the layer below's branch and its
  // head as it was, or neither (`queue.rs:4381-4384`, `4772-4779`); a review or an answer names
  // only the branch, its changes read against it, and no head (`review.rs:540-543`, `1325-1328`).
  if (task === "rebase" || task === "fix") {
    if (u.base === null ? u.upstream !== null : !isCommit(u.upstream)) return invalid("upstream");
  } else if (u.upstream !== null) return invalid("upstream");
  if (u.update !== "rebase" && u.update !== "merge" && u.update !== "either")
    return invalid("update");
  const p = u.params;
  if (task === "review") {
    if (!isObject(p) || !exactly(p, ["base", "since", "settings"])) return invalid("params");
    if (!isString(p.base) || !(p.since === null || isString(p.since))) return invalid("params");
  }
  if (task === "answer") {
    if (!isObject(p) || !exactly(p, ["reviewId", "question", "settings"])) return invalid("params");
    const q = p.question;
    if (!isInt(p.reviewId) || !isObject(q)) return invalid("params");
    if (!exactly(q, ["id", "finding", "body"]) || !isString(q.id) || !isString(q.body))
      return invalid("params");
    if (!(q.finding === null || isString(q.finding))) return invalid("params");
  }
  return { _tag: "Request", request: u as unknown as Request };
};

/** What GitHub says of the PR. */
export interface Pr {
  readonly number: number;
  readonly baseRepoId: number;
  readonly baseFullName: string;
  readonly headSha: string;
  /** `null` when the fork is gone. */
  readonly headRepoId: number | null;
  readonly headFullName: string | null;
  readonly headRef: string;
  readonly maintainerCanModify: boolean;
}

export interface Derived {
  readonly repo: string;
  readonly cloneUrl: string;
  readonly headRef: string;
  readonly fork: boolean;
  readonly agent: boolean;
  readonly head: {
    readonly repoId: number | null;
    readonly fullName: string | null;
    readonly ref: string;
    readonly maintainerCanModify: boolean;
  };
}

/**
 * The runner's key: who asked, the installation, the repo and the requester's own id, each
 * length-prefixed, hashed. Two workspaces' jobs never share a runner.
 */
export const keyOf = (
  who: Pick<Request, "requesterTag" | "installationId" | "repoId" | "requesterId">,
) =>
  Effect.promise(async () => {
    const parts = [
      who.requesterTag,
      String(who.installationId),
      String(who.repoId),
      who.requesterId,
    ];
    const bytes = parts.flatMap((p) => {
      const b = [...new TextEncoder().encode(p)];
      return [
        (b.length >>> 24) & 255,
        (b.length >>> 16) & 255,
        (b.length >>> 8) & 255,
        b.length & 255,
        ...b,
      ];
    });
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });

/** The job from what GitHub says of the PR: what is fetched, and whether an agent runs. */
export const derive = (
  req: Request,
  pr: Pr,
):
  | { readonly _tag: "Job"; readonly job: Derived }
  | { readonly _tag: "Refused"; readonly reason: string } => {
  // A record stored before a request named what it goes onto: no spec could be written for it.
  if (!namesItsBase(req))
    return { _tag: "Refused", reason: "no base: asked before requests named one" };
  if (pr.number !== req.prNumber) return { _tag: "Refused", reason: "number" };
  if (pr.baseRepoId !== req.repoId) return { _tag: "Refused", reason: "repo" };
  // An answer is about the head that was reviewed: the PR may have moved on since, and that head
  // is fetched as it was.
  if (req.task !== "answer" && pr.headSha !== req.expectedHead)
    return { _tag: "Refused", reason: "head moved" };
  const fork = pr.headRepoId === null || pr.headRepoId !== pr.baseRepoId;
  // Only a rebase runs without an agent; a fork's PR gets none.
  if (fork && req.task !== "rebase") return { _tag: "Refused", reason: "fork" };
  // A rebase is pushed to the fork's branch: with the fork gone, nothing could take it.
  if (pr.headRepoId === null) return { _tag: "Refused", reason: "fork gone" };
  const job: Derived = {
    repo: pr.baseFullName,
    cloneUrl: `https://github.com/${pr.baseFullName}.git`,
    headRef: fork ? `refs/pull/${req.prNumber}/head` : `refs/heads/${pr.headRef}`,
    fork,
    agent: !fork && req.agent,
    head: {
      repoId: pr.headRepoId,
      fullName: pr.headFullName,
      ref: pr.headRef,
      maintainerCanModify: pr.maintainerCanModify,
    },
  };
  return { _tag: "Job", job };
};
