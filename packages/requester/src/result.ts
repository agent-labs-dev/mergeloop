// What a delivered attempt means to the queue: the Rust's `rebase_and_publish`, `fix_and_publish`
// and `run_sandboxed`, from how the runner ended the job and what its program reported, in the
// queue's own terms (`JobResult`).
//
// On purpose unlike the Rust: an attempt the platform ended (not started, its container lost, a
// branch move whose outcome could not be told, the runner refusing for a reason not the PR's) is
// an error the queue runs again, as any failure outside the PR, never the PR's own failure. The
// Rust's executor failed such a job, which then failed its rebase or fix.
import { type Job as Events, Provider as Providers } from "@mergeloop/core";
import type { JobResult } from "@mergeloop/queue";
import type { Delivered } from "./contract.ts";
import type { Variant } from "./request.ts";

/** How a job's program says a conflict was left for off the lane: the Rust's `LEFT_CONFLICT`. */
export const LEFT_CONFLICT = "it conflicts";
/** How it says the agent gave up: the Rust's `GAVE_UP`. */
export const GAVE_UP = "the agent gave up";
/** How a fix proposes the PR's title instead: the Rust's `RETITLED`. */
export const RETITLED = "the agent proposes the title: ";

/** What the adapter does with a delivered attempt. */
export type Next =
  /** The queue job's result. */
  | { readonly kind: "result"; readonly result: JobResult }
  /**
   * The queue job asks again, as `variant`: a rebase that may merge ran out of time, and is
   * asked as a merge. `why` is told as the Rust's `merging-base` event.
   */
  | {
      readonly kind: "again";
      readonly variant: Variant;
      /** What ended the attempt, and the history's line for the merge asked in its place. */
      readonly reason: string;
      readonly why: string;
    }
  /** A fix proposes the PR's title: set, it is `Retitled`. */
  | { readonly kind: "retitle"; readonly title: string };

const event = (e: Events.Event): Next => ({ kind: "result", result: { kind: "event", event: e } });
const error = (reason: string, agentUnavailable: string | null = null): Next => ({
  kind: "result",
  result: { kind: "error", reason, agentUnavailable },
});

/** Ended by the platform, not by anything of the PR's: run again. */
const PLATFORM: ReadonlySet<string> = new Set([
  "NotStarted",
  "BootFailed",
  "Lost",
  "MoveFailed",
  "MoveUnknown",
  "Cancelled",
]);

/** How the attempt ended, as the Rust's job's `Result`: done, or why not, and whose fault. */
type Ended =
  | { readonly kind: "done"; readonly head: string }
  | { readonly kind: "moved" }
  | { readonly kind: "conflict" }
  /** Not the PR's: run again. */
  | { readonly kind: "again"; readonly reason: string; readonly agentUnavailable: string | null }
  /** The executor's deadline: the Rust's `TimedOut`. */
  | { readonly kind: "timedOut"; readonly reason: string }
  /** The PR's: the job failed with `reason`. */
  | { readonly kind: "failed"; readonly reason: string };

const ended = (d: Delivered): Ended => {
  const outcome = d.ran?.outcome;
  if (outcome !== undefined && outcome.type !== "done") {
    switch (outcome.type) {
      case "unavailable":
        return { kind: "again", reason: outcome.reason, agentUnavailable: outcome.reason };
      case "timed_out":
        return { kind: "again", reason: outcome.reason, agentUnavailable: null };
      case "failed":
      case "over_turns":
        return { kind: "failed", reason: outcome.reason };
    }
  }
  const e = d.ending;
  if (e._tag === "Output") return { kind: "done", head: e.output };
  if (e.failure === "HeadMoved" || (e.failure === "Refused" && e.reason === "head moved"))
    return { kind: "moved" };
  if (e.failure === "Conflict") return { kind: "conflict" };
  if (e.failure === "DeadlineExceeded") return { kind: "timedOut", reason: e.reason };
  if (PLATFORM.has(e.failure) || e.failure === "Refused")
    return { kind: "again", reason: `the job did not run: ${e.reason}`, agentUnavailable: null };
  // Rejected by the Publisher's checks, refused at done, or unfinished: the PR's.
  return { kind: "failed", reason: e.reason };
};

/** Whether the provider would not run the delivered attempt's agent: its run is taken back. */
export const notRun = (d: Delivered): boolean => d.ran?.outcome?.type === "unavailable";

/** What a delivered attempt of a rebase means: `rebase_and_publish`'s. */
const rebase = (d: Delivered, variant: Variant, trunk: string): Next => {
  const e = ended(d);
  const failed = (why: string): Next =>
    event(
      variant.beforeFix
        ? {
            kind: "RestackFailed",
            reason: `rebasing onto \`${trunk}\` before the fix: ${why}`,
            heads: [d.request.expectedHead],
          }
        : { kind: "RebaseFailed", reason: why, heads: [d.request.expectedHead] },
    );
  switch (e.kind) {
    case "done":
      return event({ kind: "Rebased", head: e.head, base: d.request.trunkSha });
    case "moved":
      return event({ kind: "HeadMoved" });
    case "conflict":
      // No agent was asked for: the conflict is left for off the lane.
      return d.request.agent
        ? failed(LEFT_CONFLICT)
        : event({ kind: "RebaseConflict", heads: [d.request.expectedHead] });
    case "again":
      return error(e.reason, e.agentUnavailable);
    case "timedOut":
      // A replay of a long history can outlast the job: a merge does not replay it.
      return d.request.update === "either"
        ? {
            kind: "again",
            variant: { ...variant, merge: true },
            reason: e.reason,
            why: `${e.reason}: merging \`${trunk}\` in instead`,
          }
        : error(e.reason);
    case "failed":
      return !d.request.agent && e.reason.startsWith(LEFT_CONFLICT)
        ? event({ kind: "RebaseConflict", heads: [d.request.expectedHead] })
        : failed(e.reason);
  }
};

/** What a delivered attempt of a fix means: `fix_and_publish`'s. */
const fix = (d: Delivered): Next => {
  const e = ended(d);
  switch (e.kind) {
    case "done":
      return event({ kind: "Fixed", head: e.head });
    case "moved":
      return event({ kind: "HeadMoved" });
    case "again":
      return error(e.reason, e.agentUnavailable);
    case "conflict":
      return event({ kind: "FixFailed", reason: LEFT_CONFLICT });
    // Only the agent's own time out runs a fix again, as the Rust's: the job's is its failure.
    case "timedOut":
    case "failed": {
      const reason = e.reason;
      if (reason.startsWith(RETITLED))
        return { kind: "retitle", title: reason.slice(RETITLED.length) };
      return event(
        reason.startsWith(GAVE_UP) ? { kind: "FixGaveUp", reason } : { kind: "FixFailed", reason },
      );
    }
  }
};

/**
 * A rebase of `variant` on `trunk` that could not be finished, for `why`: what its attempt `d` means
 * when what would come next (a merge of the trunk in) is a job that may not start.
 */
export const unfinished = (
  d: Delivered,
  variant: Variant,
  trunk: string,
  why: string,
): JobResult =>
  variant.beforeFix
    ? {
        kind: "event",
        event: {
          kind: "RestackFailed",
          reason: `rebasing onto \`${trunk}\` before the fix: ${why}`,
          heads: [d.request.expectedHead],
        },
      }
    : {
        kind: "event",
        event: { kind: "RebaseFailed", reason: why, heads: [d.request.expectedHead] },
      };

/** What `d`, an attempt of `variant` of a job on `trunk`, means to the queue. */
export const nextOf = (d: Delivered, variant: Variant, trunk: string): Next =>
  d.request.task === "fix" ? fix(d) : rebase(d, variant, trunk);

/** The longest title GitHub takes: the Rust's `MAX_TITLE`. */
export const MAX_TITLE = 256;

/** Whether a title from a job, which is not to be trusted, can go on a PR: `valid_title`. */
export const validTitle = (title: string): boolean =>
  title.trim() !== "" && [...title].length <= MAX_TITLE && !/\p{Cc}/u.test(title);

/** The Rust's sentence for a fix whose workspace has no key for its agent. */
export const noKey = (provider: Providers.Provider, settingsUrl: string | null): string => {
  const why = `the workspace has no ${Providers.name(provider)} API key for the agent`;
  return settingsUrl === null ? why : `${why}: add one in the dashboard's settings, ${settingsUrl}`;
};
