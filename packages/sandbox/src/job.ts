// What a job is, as the runner holds it: the request, what GitHub says of the PR, the job derived
// from that, and the runner's key. What is fetched and whether an agent runs come from GitHub's
// record of the PR, never from the request.
import * as Effect from "effect/Effect";

export type Task = "rebase" | "fix" | "review" | "answer";

/**
 * What a review or an answer needs past the PR, kept with the request, so the record holds it
 * whatever is evicted before its container starts, and the request's digest covers it.
 */
export type Params =
  | {
      readonly _tag: "Review";
      /** Where its changes start: the trunk, or the layer below. */
      readonly base: string;
      /** Review only the commits after this one. */
      readonly since: string | null;
      /** The review's settings, with its model, as the requester encoded them. */
      readonly settings: unknown;
    }
  | {
      readonly _tag: "Answer";
      readonly reviewId: number;
      readonly question: {
        readonly id: string;
        readonly finding: string | null;
        readonly body: string;
      };
      readonly settings: unknown;
    };

export interface Request {
  readonly requesterTag: string;
  readonly installationId: number;
  readonly repoId: number;
  readonly requesterId: string;
  readonly prNumber: number;
  readonly expectedHead: string;
  readonly task: Task;
  readonly agent: boolean;
  /** `createOnly`: a stack layer, whose refs the adapter moves together. */
  readonly publishMode: "move" | "createOnly";
  /** A review's or an answer's own: what the job's spec is made with. */
  readonly params?: Params;
}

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
