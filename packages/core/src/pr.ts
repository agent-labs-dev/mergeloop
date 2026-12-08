import * as Schema from "effect/Schema";

/**
 * A pull request's number. Rust's `u64`; here a non-negative safe integer, so a number above
 * 2^53 − 1, which GitHub never issues, fails to decode.
 */
export const PrNumber = Schema.Natural;
export type PrNumber = typeof PrNumber.Type;

/**
 * Whether a PR has been told to merge, the only state in which the queue acts on it: it is
 * open, it or a layer of its stack carries the repo's trigger label, and its lane holds a place
 * for it. Autonomous work never starts on a PR being opened, pushed to, labeled otherwise,
 * reviewed or checked.
 */
export const mergeRequested = (open: boolean, labeled: boolean, inLane: boolean): boolean =>
  open && labeled && inLane;
