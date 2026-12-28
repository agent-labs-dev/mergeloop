// Every method of the queue's `GitHub`, named: what a GitHub made here must give, each as its own
// property, since the queue copies them one by one to count its calls (`Queue.layer`).
import { GitHub, type GitHubError, GitHubFailed } from "@mergeloop/github";
import * as Effect from "effect/Effect";

export const GITHUB_METHODS = [
  "configFile",
  "snapshot",
  "pullRequest",
  "labelHistory",
  "stackLayers",
  "branchSha",
  "pullHead",
  "behind",
  "diffId",
  "commits",
  "awaitingApproval",
  "changesMatching",
  "branchRules",
  "checks",
  "workflowsRunning",
  "checkListing",
  "fixesUsed",
  "checkFailures",
  "failedJobs",
  "rerunFailedJobs",
  "merge",
  "mergeStatus",
  "mergedAs",
  "mergeState",
  "createBranch",
  "deleteBranch",
  "fastForwardBranch",
  "mergeIntoBranch",
  "openDraftPr",
  "commitTree",
  "commit",
  "createLabel",
  "addLabel",
  "removeLabel",
  "stickyComment",
  "commitMessages",
  "prBody",
  "unresolvedThreads",
  "setBody",
  "dismissReviewsMarked",
  "approve",
] as const satisfies ReadonlyArray<keyof GitHub["Service"]>;

type Unnamed = Exclude<keyof GitHub["Service"], "installationId" | (typeof GITHUB_METHODS)[number]>;
/** A method `GitHub` gains fails to compile here until it is named. */
export const EVERY_METHOD_NAMED: [Unnamed] extends [never] ? true : Unnamed = true;

/** A GitHub whose every call fails, saying `reason`: for a queue that must make none. */
export const failingGitHub = (installationId: number, reason: string): GitHub["Service"] => {
  const service: Record<string, unknown> = { installationId };
  for (const method of GITHUB_METHODS) {
    service[method] = (): Effect.Effect<never, GitHubError> =>
      Effect.fail(new GitHubFailed({ reason }));
  }
  return GitHub.of(service as unknown as GitHub["Service"]);
};
