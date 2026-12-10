// The fields of a delivery the event table reads, and nothing else: the layout `scan` fills.
//
// Each kept string has a cap on its bytes as written, escapes and all, set from what GitHub
// allows the field, with room for every character escaped (`\uXXXX\uXXXX`, 12 bytes, for one
// outside the BMP). Over its cap a value reads as `OTHER`: there, but not a string the table
// reads, as a number past 2^53 does. Per field, why that is safe, is beside its cap.
import { CONFIG_PATHS } from "./config.ts";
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
   * mark, no trunk mark; a push whose ref is unreadable asks for a re-read, as it cannot show
   * the config file untouched.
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
// A push's own word on what it did: booleans, kept as they are.
const FORCED = num();
const CREATED = num();
const DELETED = num();
const PR_NUMBER = num();
const PR_STATE = scalar(CAPS.state);
const HEAD_SHA = scalar(CAPS.sha);
const HEAD_REPO = scalar(CAPS.fullName);
const LABEL = scalar(CAPS.label);
const CHECK_RUN_SHA = scalar(CAPS.sha);
const SUITE_SHA = scalar(CAPS.sha);
const WORKFLOW_SHA = scalar(CAPS.sha);

// A push's commits, folded: whether `commits` was a list, and each config path's last touch,
// `true` (added or modified), `false` (removed), `null` (untouched).
const COMMITS_LISTED = L.slot();
const COMMIT_COUNT = L.slot();
const TOUCH = CONFIG_PATHS.map(() => L.slot());
const ADDED = L.among(CONFIG_PATHS);
const REMOVED = L.among(CONFIG_PATHS);
const MODIFIED = L.among(CONFIG_PATHS);
/** An `among` slot's mask: none when the list was not there, or no list. */
const mask = (v: Slot | undefined): number => (typeof v === "number" ? v : 0);
const commits = L.fold(
  L.object({ added: ADDED, removed: REMOVED, modified: MODIFIED }),
  [COMMITS_LISTED, COMMIT_COUNT, ...TOUCH],
  {
    // A list begins with its touches empty: the key's slots are cleared before its value.
    begin: (s) => {
      s[COMMITS_LISTED] = true;
      s[COMMIT_COUNT] = 0;
    },
    // No allocation: it runs once a commit.
    step: (s) => {
      s[COMMIT_COUNT] = (s[COMMIT_COUNT] as number) + 1;
      const touched = mask(s[ADDED.slot]) | mask(s[MODIFIED.slot]);
      const removed = mask(s[REMOVED.slot]);
      for (let k = 0; k < TOUCH.length; k++) {
        const t = TOUCH[k] as number;
        if (touched & (1 << k)) s[t] = true;
        else if (removed & (1 << k)) s[t] = false;
      }
    },
  },
);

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
  forced: FORCED,
  created: CREATED,
  deleted: DELETED,
  installation: L.object({ id: INSTALLATION }),
  repository: L.object({ id: REPO_ID, full_name: FULL_NAME, default_branch: DEFAULT_BRANCH }),
  commits,
  pull_request: L.object({
    number: PR_NUMBER,
    state: PR_STATE,
    head: L.object({ sha: HEAD_SHA, repo: L.object({ full_name: HEAD_REPO }) }),
  }),
  label: L.object({ name: LABEL }),
  check_run: L.object({ head_sha: CHECK_RUN_SHA }),
  check_suite: L.object({ head_sha: SUITE_SHA, pull_requests: suitePrs }),
  workflow_run: L.object({ head_sha: WORKFLOW_SHA }),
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
  /** A push's `forced`, `created`, `deleted`: booleans when GitHub says. */
  readonly forced: Slot;
  readonly created: Slot;
  readonly deleted: Slot;
  /** How many commits a push lists; `undefined` when `commits` is no list. */
  readonly commitCount: number | undefined;
  /** `None` when `commits` is no list; else each config path's last touch, in `CONFIG_PATHS`'s order. */
  readonly configTouches: ReadonlyArray<boolean | null> | undefined;
  readonly prNumber: Slot;
  readonly prState: Slot;
  readonly headSha: Slot;
  readonly headRepo: Slot;
  readonly label: Slot;
  readonly checkRunSha: Slot;
  readonly suiteSha: Slot;
  /** The suite's PR numbers, in order, at most `MAX_SUITE_PRS`. */
  readonly suitePrs: ReadonlyArray<number>;
  readonly workflowSha: Slot;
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
    forced: at(s, FORCED),
    created: at(s, CREATED),
    deleted: at(s, DELETED),
    commitCount: s[COMMITS_LISTED] === true ? (s[COMMIT_COUNT] as number) : undefined,
    configTouches:
      s[COMMITS_LISTED] === true
        ? TOUCH.map((t) => {
            const v = s[t];
            return typeof v === "boolean" ? v : null;
          })
        : undefined,
    prNumber: at(s, PR_NUMBER),
    prState: at(s, PR_STATE),
    headSha: at(s, HEAD_SHA),
    headRepo: at(s, HEAD_REPO),
    label: at(s, LABEL),
    checkRunSha: at(s, CHECK_RUN_SHA),
    suiteSha: at(s, SUITE_SHA),
    suitePrs: SUITE_PRS.slice(0, typeof count === "number" ? count : 0).map((p) => s[p] as number),
    workflowSha: at(s, WORKFLOW_SHA),
  };
};
