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

/** What every request names: who asks, about which PR and head, and how it publishes. */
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
};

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

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" &&
  u !== null &&
  !Array.isArray(u) &&
  (Object.getPrototypeOf(u) === Object.prototype || Object.getPrototypeOf(u) === null);
/** Exactly `keys`, every one of them present: no more, no fewer. */
const exactly = (u: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  Object.keys(u).length === keys.length && keys.every((k) => Object.hasOwn(u, k));
const isJson = (u: unknown): u is Json =>
  u === null ||
  typeof u === "boolean" ||
  typeof u === "string" ||
  (typeof u === "number" && Number.isFinite(u)) ||
  (Array.isArray(u) && u.every(isJson)) ||
  (isObject(u) && Object.values(u).every(isJson));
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
  "task",
] as const;

/**
 * `u` as a request, if it is one, exactly: the fields of its task and no others, each of its type,
 * every number a whole one but the settings' JSON. Else why not.
 */
export const decodeRequest = (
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
  if (!isString(u.requesterTag) || !isString(u.requesterId) || !isString(u.expectedHead))
    return invalid("a text field");
  if (!isInt(u.installationId) || !isInt(u.repoId) || !isInt(u.prNumber))
    return invalid("a number field");
  if (typeof u.agent !== "boolean") return invalid("agent");
  if (u.publishMode !== "move" && u.publishMode !== "createOnly") return invalid("publishMode");
  const p = u.params;
  if (task === "review") {
    if (!isObject(p) || !exactly(p, ["base", "since", "settings"])) return invalid("params");
    if (!isString(p.base) || !(p.since === null || isString(p.since)) || !isJson(p.settings))
      return invalid("params");
  }
  if (task === "answer") {
    if (!isObject(p) || !exactly(p, ["reviewId", "question", "settings"])) return invalid("params");
    const q = p.question;
    if (!isInt(p.reviewId) || !isJson(p.settings) || !isObject(q)) return invalid("params");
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
