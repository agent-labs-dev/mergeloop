// The fields of a delivery the event table reads, and nothing else: the layout `scan` fills.
//
// Each kept string has a cap on its bytes as written, escapes and all, set from what GitHub
// allows the field, with room for every character escaped (`\uXXXX\uXXXX`, 12 bytes, for one
// outside the BMP). Over its cap a value reads as `OTHER`: there, but not a string the table
// reads, as a number past 2^53 does. Per field, why that is safe, is beside its cap.
import { Layout, type ScalarNode, type Slot, scan } from "./json.ts";

/** The caps, in bytes as written. */
export const CAPS = {
  /**
   * GitHub's actions are short words (`new_permissions_accepted`, 24 bytes). Over: no action the
   * table names, so no row acts on it.
   */
  action: 256,
  /**
   * A ref, or a branch name. Git sets no length on a ref, only (on most filesystems) 255 bytes on
   * each of its path segments; GitHub's own limit on a whole ref is not documented. 4096 is the
   * longest path most systems keep a ref file at, with room left for escapes. Over: no `ref:`
   * mark, no trunk mark; a push whose ref is unreadable asks for a re-read, as any push to the
   * default branch does.
   */
  ref: 4096,
  /**
   * A commit's SHA. Assumes GitHub writes it as plain hex, 40 digits for SHA-1 and 64 for
   * SHA-256, never escaped: 256 leaves room past both. Over: no `checks:` or `approval:` mark, no
   * `pushed`: the queue's full read covers them.
   */
  sha: 256,
  /**
   * `owner/name`: an owner is at most 39 characters, a name 100, both ASCII. Over, as the
   * repository's: no queue hears it. As a fork's head repo: the PR reads as a fork's, so its head
   * is pinned, which only ever refuses a push after the label.
   */
  fullName: 1024,
  /** A label: at most 50 characters. Over: no `labeled`, no `forkLabeled`: no label is that long. */
  label: 1024,
  /** `open` or `closed`. Over: not open, so no `labeled`. */
  state: 64,
  /**
   * A review's or a comment's body: GitHub keeps at most 65,536 characters, each at most 12 bytes
   * written. Over: no reply is read of it, as one past what GitHub takes is none of a person's.
   */
  body: 65_536 * 12,
  /**
   * A user's login: at most 39 characters. Over: no reply is read of it. Its type (`User`, `Bot`,
   * `Organization`) and a review's state (`approved`, `changes_requested`, `commented`, ...) are
   * short words: over `state`'s cap, neither a bot nor a verdict.
   */
  login: 256,
  /**
   * A time as GitHub writes it, ISO 8601 (`2026-12-02T15:49:56Z`, 20 bytes). Over: no time, so a
   * fork's labelling pins nothing and an unlabelling clears nothing by time.
   */
  time: 64,
} as const;

/**
 * The most PRs of one check suite marked. Past it, a suite's further PRs are not marked: their
 * checks on the dashboard wait for the queue's next full read.
 */
export const MAX_SUITE_PRS = 100;

const L = new Layout();
const scalar = (cap: number) => L.scalar(cap);
const num = () => L.scalar(0);

const ACTION = scalar(CAPS.action);
const REF = scalar(CAPS.ref);
const SHA = scalar(CAPS.sha);
const INSTALLATION = num();
const REPO_ID = num();
const FULL_NAME = scalar(CAPS.fullName);
const DEFAULT_BRANCH = scalar(CAPS.ref);
const PR_NUMBER = num();
const PR_STATE = scalar(CAPS.state);
const HEAD_SHA = scalar(CAPS.sha);
const HEAD_REPO = scalar(CAPS.fullName);
const LABEL = scalar(CAPS.label);
const PR_UPDATED_AT = scalar(CAPS.time);
const LABEL_FROM = scalar(CAPS.label);
const CHECK_RUN_SHA = scalar(CAPS.sha);
const SUITE_SHA = scalar(CAPS.sha);
const WORKFLOW_SHA = scalar(CAPS.sha);
const REVIEW_STATE = scalar(CAPS.state);
const REVIEW_COMMIT = scalar(CAPS.sha);
const REVIEW_BODY = scalar(CAPS.body);
const REVIEW_LOGIN = scalar(CAPS.login);
const REVIEW_USER_TYPE = scalar(CAPS.state);
const COMMENT_BODY = scalar(CAPS.body);
const COMMENT_LOGIN = scalar(CAPS.login);
const COMMENT_USER_TYPE = scalar(CAPS.state);
const ISSUE_NUMBER = num();
// Only whether it is there: an object, or anything but `null`, is `OTHER`.
const ISSUE_PR = num();
const SENDER_LOGIN = scalar(CAPS.login);
const SENDER_TYPE = scalar(CAPS.state);

// A check suite's PRs, folded: how many, and the first `MAX_SUITE_PRS` numbers.
const SUITE_PR = num();
const SUITE_PR_COUNT = L.slot();
const SUITE_PRS = Array.from({ length: MAX_SUITE_PRS }, () => L.slot());
const suitePrs = L.fold(L.object({ number: SUITE_PR }), [SUITE_PR_COUNT, ...SUITE_PRS], {
  begin: (s) => {
    s[SUITE_PR_COUNT] = 0;
  },
  step: (s) => {
    const n = s[SUITE_PR.slot];
    const count = s[SUITE_PR_COUNT];
    if (typeof n !== "number" || typeof count !== "number" || count >= MAX_SUITE_PRS) return;
    s[SUITE_PRS[count] as number] = n;
    s[SUITE_PR_COUNT] = count + 1;
  },
});

const ROOT = L.object({
  action: ACTION,
  ref: REF,
  sha: SHA,
  installation: L.object({ id: INSTALLATION }),
  repository: L.object({ id: REPO_ID, full_name: FULL_NAME, default_branch: DEFAULT_BRANCH }),
  pull_request: L.object({
    number: PR_NUMBER,
    state: PR_STATE,
    updated_at: PR_UPDATED_AT,
    head: L.object({ sha: HEAD_SHA, repo: L.object({ full_name: HEAD_REPO }) }),
  }),
  label: L.object({ name: LABEL }),
  changes: L.object({ name: L.object({ from: LABEL_FROM }) }),
  check_run: L.object({ head_sha: CHECK_RUN_SHA }),
  check_suite: L.object({ head_sha: SUITE_SHA, pull_requests: suitePrs }),
  workflow_run: L.object({ head_sha: WORKFLOW_SHA }),
  review: L.object({
    state: REVIEW_STATE,
    commit_id: REVIEW_COMMIT,
    body: REVIEW_BODY,
    user: L.object({ login: REVIEW_LOGIN, type: REVIEW_USER_TYPE }),
  }),
  comment: L.object({
    body: COMMENT_BODY,
    user: L.object({ login: COMMENT_LOGIN, type: COMMENT_USER_TYPE }),
  }),
  issue: L.object({ number: ISSUE_NUMBER, pull_request: ISSUE_PR }),
  sender: L.object({ login: SENDER_LOGIN, type: SENDER_TYPE }),
});

/** How many slots a scan holds: fixed, whatever the body. */
export const SLOTS = L.size;

/** What the table reads of a delivery. `null`: missing, or JSON `null`; `OTHER`: another type. */
export interface Payload {
  readonly action: Slot;
  readonly ref: Slot;
  readonly sha: Slot;
  readonly installationId: Slot;
  readonly repoId: Slot;
  readonly fullName: Slot;
  readonly defaultBranch: Slot;
  readonly prNumber: Slot;
  readonly prState: Slot;
  readonly headSha: Slot;
  readonly headRepo: Slot;
  readonly label: Slot;
  /** `pull_request.updated_at`: when GitHub wrote the PR last, which a labelling does. */
  readonly prUpdatedAt: Slot;
  /** A `label` event's `changes.name.from`: the name a renamed label had. */
  readonly labelFrom: Slot;
  readonly checkRunSha: Slot;
  readonly suiteSha: Slot;
  /** The suite's PR numbers, in order, at most `MAX_SUITE_PRS`. */
  readonly suitePrs: ReadonlyArray<number>;
  readonly workflowSha: Slot;
  /** A review's: its state, the commit it reviewed, its body, and who wrote it. */
  readonly reviewState: Slot;
  readonly reviewCommit: Slot;
  readonly reviewBody: Slot;
  readonly reviewLogin: Slot;
  readonly reviewUserType: Slot;
  /** A comment's, in a review thread or on the PR: its body and who wrote it. */
  readonly commentBody: Slot;
  readonly commentLogin: Slot;
  readonly commentUserType: Slot;
  /**
   * An `issue_comment`'s issue, and whether it is a PR: its `pull_request` there and not `null`,
   * whatever it holds, as the Rust tells it.
   */
  readonly issueNumber: Slot;
  readonly issuePr: Slot;
  /** Who did what the delivery tells, as a thread resolved. */
  readonly senderLogin: Slot;
  readonly senderType: Slot;
}

const at = (s: ReadonlyArray<Slot>, n: ScalarNode): Slot => s[n.slot] ?? null;

/** The payload of `body`, or `undefined` when it is not JSON. */
export const readPayload = (body: Uint8Array): Payload | undefined => {
  const s = scan(body, ROOT, SLOTS);
  if (s === undefined) return undefined;
  const count = s[SUITE_PR_COUNT];
  return {
    action: at(s, ACTION),
    ref: at(s, REF),
    sha: at(s, SHA),
    installationId: at(s, INSTALLATION),
    repoId: at(s, REPO_ID),
    fullName: at(s, FULL_NAME),
    defaultBranch: at(s, DEFAULT_BRANCH),
    prNumber: at(s, PR_NUMBER),
    prState: at(s, PR_STATE),
    headSha: at(s, HEAD_SHA),
    headRepo: at(s, HEAD_REPO),
    label: at(s, LABEL),
    prUpdatedAt: at(s, PR_UPDATED_AT),
    labelFrom: at(s, LABEL_FROM),
    checkRunSha: at(s, CHECK_RUN_SHA),
    suiteSha: at(s, SUITE_SHA),
    suitePrs: SUITE_PRS.slice(0, typeof count === "number" ? count : 0).map((p) => s[p] as number),
    workflowSha: at(s, WORKFLOW_SHA),
    reviewState: at(s, REVIEW_STATE),
    reviewCommit: at(s, REVIEW_COMMIT),
    reviewBody: at(s, REVIEW_BODY),
    reviewLogin: at(s, REVIEW_LOGIN),
    reviewUserType: at(s, REVIEW_USER_TYPE),
    commentBody: at(s, COMMENT_BODY),
    commentLogin: at(s, COMMENT_LOGIN),
    commentUserType: at(s, COMMENT_USER_TYPE),
    issueNumber: at(s, ISSUE_NUMBER),
    issuePr: at(s, ISSUE_PR),
    senderLogin: at(s, SENDER_LOGIN),
    senderType: at(s, SENDER_TYPE),
  };
};
