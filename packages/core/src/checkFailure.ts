import * as Schema from "effect/Schema";

/**
 * A required check that failed, with what GitHub shows of why: the check's output, its
 * annotations, and the end of its log. The fix agent reads it.
 */
export const CheckFailure = Schema.Struct({
  name: Schema.String,
  details: Schema.String,
});
export type CheckFailure = typeof CheckFailure.Type;
