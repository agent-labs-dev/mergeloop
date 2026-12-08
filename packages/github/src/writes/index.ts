// The writes of `GitHub`, over the same `Api` as the reads. None is ported yet: each fails, so a
// caller that writes finds out at once. The write ticket adds a module per group under
// `writes/` and builds `writes` from them here.
import * as Effect from "effect/Effect";
import { GitHubFailed } from "../errors.ts";
import type { GitHub } from "../GitHub.ts";
import type { Api } from "../http/Api.ts";

/** The methods of `GitHub` that change something on GitHub. */
export const WRITE_METHODS = [
  "rerunFailedJobs",
  "merge",
  "mergeStatus",
  "createBranch",
  "deleteBranch",
  "fastForwardBranch",
  "mergeIntoBranch",
  "openDraftPr",
  "createLabel",
  "addLabel",
  "removeLabel",
  "stickyComment",
  "setBody",
  "dismissReviewsMarked",
  "approve",
] as const;

export type Writes = Pick<GitHub["Service"], (typeof WRITE_METHODS)[number]>;

const pending = (method: string) => () =>
  Effect.fail(new GitHubFailed({ reason: `not implemented: ${method}` }));

export const writes = (_api: Api["Service"]): Writes =>
  Object.fromEntries(WRITE_METHODS.map((m) => [m, pending(m)])) as unknown as Writes;
