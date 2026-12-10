// The writes of `GitHub`, over the same `Api` as the reads, one module per group.
//
// Differs on purpose from the Rust, which retried every request: a write is retried only when
// repeating it is harmless by construction, as a PUT, PATCH or DELETE that sets a state, or a POST
// whose repeat GitHub answers the same. One that creates something is sent once; a 5xx or a lost
// reply then fails it, saying GitHub may have done it, and the caller, which delivers writes at
// least once with its own guards, decides. Each method says which it is.
import type { App } from "../auth/Tokens.ts";
import type { GitHub } from "../GitHub.ts";
import type { Api } from "../http/Api.ts";
import { createBranch, deleteBranch, fastForwardBranch, mergeIntoBranch } from "./branches.ts";
import { stickyComment } from "./comments.ts";
import { addLabel, createLabel, removeLabel } from "./labels.ts";
import { merge, mergeStatus } from "./merge.ts";
import { approve, dismissReviewsMarked, openDraftPr, setBody } from "./pulls.ts";
import { rerunFailedJobs } from "./reruns.ts";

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

export const writes = (api: Api["Service"], app: App["Service"]): Writes => ({
  rerunFailedJobs: (repo, _sha, runId) => rerunFailedJobs(api, app, repo, runId),
  merge: (repo, number, sha, method) => merge(api, repo, number, sha, method),
  mergeStatus: (repo, number, sha, uuid) => mergeStatus(api, repo, number, sha, uuid),
  createBranch: (repo, branch, sha) => createBranch(api, repo, branch, sha),
  deleteBranch: (repo, branch) => deleteBranch(api, repo, branch),
  fastForwardBranch: (repo, branch, sha) => fastForwardBranch(api, repo, branch, sha),
  mergeIntoBranch: (repo, branch, head, message) =>
    mergeIntoBranch(api, repo, branch, head, message),
  openDraftPr: (repo, head, base, title, body) =>
    openDraftPr(api, app, repo, head, base, title, body),
  createLabel: (repo, label) => createLabel(api, repo, label),
  addLabel: (repo, number, label) => addLabel(api, repo, number, label),
  removeLabel: (repo, number, label) => removeLabel(api, repo, number, label),
  stickyComment: (repo, number, body, known) => stickyComment(api, repo, number, body, known),
  setBody: (repo, number, body) => setBody(api, repo, number, body),
  dismissReviewsMarked: (repo, number, marks, message) =>
    dismissReviewsMarked(api, app, repo, number, marks, message),
  approve: (repo, number, head, body) => approve(api, repo, number, head, body),
});
