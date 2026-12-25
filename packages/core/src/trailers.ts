// The trailers of the agent's commits, and the fix budget counted from them. Ported from
// `crates/core/src/lib.rs`. Lines split as Rust's `str::lines` does, so CRLF messages read alike.
import { lines } from "./str.ts";

/** The trailer on every commit the fix agent makes, before the agent's name. */
export const FIXED_BY = "Fixed-by: mergeloop";
/** The trailer of a commit whose conflict the agent resolved in a rebase. */
export const RESOLVED_BY = "Resolved-by: mergeloop";
/** The trailer of the merge commit that brought a PR up to date with its base. */
export const UPDATED_BY = "Updated-by: mergeloop";
/**
 * Every trailer of the agent's commits, with those it wrote as Mergepatrol, which a PR's older
 * commits still carry.
 */
export const AGENT_TRAILERS: readonly [string, string, string, string] = [
  FIXED_BY,
  RESOLVED_BY,
  "Fixed-by: mergepatrol",
  "Resolved-by: mergepatrol",
];

/** Whether `message` is of a commit the fix agent made. */
export const fixedByAgent = (message: string): boolean =>
  lines(message).some((l) => l.startsWith(FIXED_BY) || l.startsWith("Fixed-by: mergepatrol"));

/** The empty commit that runs a PR's checks again. */
export const RECHECK_MESSAGE =
  "Run the checks again\n\nThe agent found nothing to fix in the code.";

/**
 * How many of a PR's fix budget its commits have used, from `messages`, newest first: the
 * agent's fixes on top of the PR. The author's next commit ends the count, so new code earns new
 * fixes, and the commits themselves survive a restart, a rebase, or a merge of the base.
 */
export const fixesUsed = (messages: Iterable<string>): number => {
  let used = 0;
  for (const message of messages) {
    if (fixedByAgent(message)) {
      used += 1;
      // A rebase's rewrite adds trailers after it.
    } else if (
      !message.startsWith(RECHECK_MESSAGE) &&
      !lines(message).some((l) => l === UPDATED_BY)
    ) {
      break;
    }
  }
  return used;
};
