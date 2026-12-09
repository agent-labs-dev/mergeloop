// What each event, and each action of it, does: the one table. Ported from `changed`,
// `config_after_push`, `fork_labeled`, `labeled` and `pushed` in `crates/web/src/webhook.rs`,
// and, not in the Rust, which events ask for an installation or a repository to be read again.
//
// A delivery that names an installation and a repository reaches that repository's queue, with
// the changes and facts its row gives: every event does, as the Rust wakes on any, but `issues`,
// the build lane's. A row's asks go to `Rereads`: a delivery writes no record itself.
import { RepoName } from "@mergeloop/core";
import { BRANCH_RULES, type Change } from "@mergeloop/store";
import * as Option from "effect/Option";
import { type Slot, str, u64 } from "./json.ts";
import type { Payload } from "./payload.ts";
import type { ForkLabeled, Labeled, Pushed } from "./QueueDoor.ts";
import type { Reread } from "./Rereads.ts";

/** The repository a delivery names, under the installation it names. */
export interface Target {
  readonly installationId: number;
  readonly repoId: number;
  readonly repo: RepoName;
}

/** What one delivery does. */
export interface Plan {
  /** The repository whose queue hears it, and what it hears. `None`: no queue does. */
  readonly door: Option.Option<{
    readonly target: Target;
    readonly changes: ReadonlyArray<Change>;
    readonly pushed: Option.Option<Pushed>;
    readonly labeled: Option.Option<Labeled>;
    readonly forkLabeled: Option.Option<ForkLabeled>;
  }>;
  /** What it asks to be read again from GitHub. */
  readonly rereads: ReadonlyArray<Reread>;
}

/** A row: what an event does, by the delivery's payload. */
interface Row {
  readonly changes?: (p: Payload) => ReadonlyArray<Change | undefined>;
  readonly pushed?: (p: Payload) => Pushed | undefined;
  readonly labeled?: (p: Payload) => Labeled | undefined;
  readonly forkLabeled?: (p: Payload) => ForkLabeled | undefined;
  /** What it asks to be read again, of its installation, and the repository it names by id. */
  readonly rereads?: (p: Payload, installationId: number, repoId?: number) => ReadonlyArray<Reread>;
  /** It names a repository, yet no queue hears it. */
  readonly noQueue?: true;
}

const value = (kind: string, of: Slot): Change | undefined => {
  const v = str(of);
  return v === undefined ? undefined : { kind: "value", key: `${kind}:${v}` };
};

const pr = (number: number | undefined): Change | undefined =>
  number === undefined ? undefined : { kind: "pr", number };

/** A push to the default branch: `config_after_push`'s first test. */
const toDefaultBranch = (p: Payload): boolean => {
  const def = str(p.defaultBranch);
  const ref = str(p.ref);
  return def !== undefined && ref !== undefined && ref === `refs/heads/${def}`;
};

/**
 * Whether a push to the default branch leaves it with the config file, if the push says. It has
 * one when the last touch of either path left a file there, and none when the last touch of each
 * removed it. `config_after_push`: the Rust wrote it; here it only says when to read again.
 */
export const configAfterPush = (p: Payload): boolean | undefined => {
  if (!toDefaultBranch(p) || p.configTouches === undefined) return undefined;
  if (p.configTouches.includes(true)) return true;
  return p.configTouches.every((t) => t === false) ? false : undefined;
};

/** The PR and its new head, of a push to it. `pushed`. */
const pushed = (p: Payload): Pushed | undefined => {
  if (str(p.action) !== "synchronize") return undefined;
  const number = u64(p.prNumber);
  const head = str(p.headSha);
  return number === undefined || head === undefined ? undefined : { number, head };
};

/** An open PR a label was just put on. `labeled`. */
const labeled = (p: Payload): Labeled | undefined => {
  if (str(p.action) !== "labeled" || str(p.prState) !== "open") return undefined;
  const number = u64(p.prNumber);
  const label = str(p.label);
  return number === undefined || label === undefined ? undefined : { number, label };
};

/**
 * A label went on a fork PR: the PR, the label, and the head it had then. `fork_labeled`. A PR is
 * a fork's when its head repo is not the repository by name, as `Value` equality reads: a head
 * repo gone (`null`) is a fork's.
 */
const forkLabeled = (p: Payload): ForkLabeled | undefined => {
  if (str(p.action) !== "labeled") return undefined;
  if (p.headRepo === p.fullName) return undefined;
  const number = u64(p.prNumber);
  const label = str(p.label);
  const head = str(p.headSha);
  return number === undefined || label === undefined || head === undefined
    ? undefined
    : { number, label, head };
};

/** The repository events the queue reads its settings again for. */
const SETTINGS_ACTIONS = new Set(["edited", "privatized", "publicized"]);

/**
 * The repository events that ask for the repository's record to be read again: its name, its
 * installation, whether it is there, its default branch and its visibility are all stored.
 */
const REPOSITORY_REREADS = new Set([
  "renamed",
  "transferred",
  "deleted",
  "edited",
  "privatized",
  "publicized",
]);

/** GitHub's cap on a push's `commits`: a list this long may not hold every commit pushed. */
export const PUSH_COMMITS_CAP = 2048;

/**
 * The push rule, in one place: a push asks for its repository to be read again unless the payload
 * itself shows the config file untouched. It shows that for a push to another branch than the
 * default, both names readable; or for a push to the default branch that says it was not forced
 * and neither created nor deleted the branch, and lists 1 to `PUSH_COMMITS_CAP` - 1 commits,
 * none touching a config path. Anything it cannot tell asks: asking is a set, and cheap.
 */
export const pushLeavesConfig = (p: Payload): boolean => {
  const def = str(p.defaultBranch);
  const ref = str(p.ref);
  if (def === undefined || ref === undefined) return false;
  if (ref !== `refs/heads/${def}`) return true;
  return (
    p.forced === false &&
    p.created === false &&
    p.deleted === false &&
    p.commitCount !== undefined &&
    p.commitCount > 0 &&
    p.commitCount < PUSH_COMMITS_CAP &&
    p.configTouches !== undefined &&
    p.configTouches.every((t) => t === null)
  );
};

/** The installation events that ask for the installation to be read again: all GitHub sends. */
const INSTALLATION_REREADS = new Set([
  "created",
  "deleted",
  "suspend",
  "unsuspend",
  "new_permissions_accepted",
]);

const repository = (installationId: number, repoId: number | undefined): ReadonlyArray<Reread> =>
  repoId === undefined ? [] : [{ kind: "repository", installationId, repoId }];

/**
 * The table. An event not in it reaches the queue of the repository it names, with nothing
 * changed: it wakes, as in the Rust.
 */
export const TABLE: { readonly [event: string]: Row } = {
  push: {
    changes: (p) => {
      const ref = str(p.ref);
      const branch = ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
      const trunk = branch !== undefined && branch === str(p.defaultBranch);
      return [
        branch === undefined ? undefined : { kind: "value", key: `ref:${branch}` },
        trunk ? { kind: "repo" } : undefined,
      ];
    },
    // Whether the repo has the config file: unless the push shows it untouched.
    rereads: (p, installationId, repoId) =>
      pushLeavesConfig(p) ? [] : repository(installationId, repoId),
  },
  // A PR that joins or leaves a stack changes the stack, of whichever PR.
  pull_request: {
    changes: (p) => {
      const number = u64(p.prNumber);
      return [
        pr(number),
        number === undefined ? undefined : { kind: "value", key: `pull:${number}` },
        { kind: "values_under", prefix: "stack:" },
      ];
    },
    pushed,
    labeled,
    forkLabeled,
  },
  pull_request_review: { changes: (p) => [pr(u64(p.prNumber))] },
  pull_request_review_thread: { changes: (p) => [pr(u64(p.prNumber))] },
  check_run: { changes: (p) => [value("checks", p.checkRunSha)] },
  status: { changes: (p) => [value("checks", p.sha)] },
  check_suite: {
    changes: (p) => [
      value("checks", p.suiteSha),
      value("approval", p.suiteSha),
      // The checks of a PR, for the dashboard, once a suite of them completes.
      ...(str(p.action) === "completed" ? p.suitePrs.map(pr) : []),
    ],
  },
  workflow_run: { changes: (p) => [value("approval", p.workflowSha)] },
  // The repo's settings, as which merge methods it allows, and whether it is private. Its name,
  // its installation and whether it is there: read again.
  repository: {
    changes: (p) => [SETTINGS_ACTIONS.has(str(p.action) ?? "") ? { kind: "repo" } : undefined],
    rereads: (p, installationId, repoId) =>
      REPOSITORY_REREADS.has(str(p.action) ?? "") ? repository(installationId, repoId) : [],
  },
  // The checks a branch requires, and the reviews.
  branch_protection_rule: {
    changes: () => [{ kind: "values_under", prefix: BRANCH_RULES }, { kind: "repo" }],
  },
  repository_ruleset: {
    changes: () => [{ kind: "values_under", prefix: BRANCH_RULES }, { kind: "repo" }],
  },
  // The App installed, uninstalled, suspended, given permissions: the installation, read again.
  installation: {
    rereads: (p, installationId) =>
      INSTALLATION_REREADS.has(str(p.action) ?? "")
        ? [{ kind: "installation", installationId }]
        : [],
  },
  // The account renamed: its name is in every repository's name, read again.
  installation_target: {
    rereads: (p, installationId) =>
      str(p.action) === "renamed" ? [{ kind: "installation", installationId }] : [],
  },
  // Repositories added to or taken out of the installation: which it has, read again. One
  // request, however many the delivery lists.
  installation_repositories: {
    rereads: (p, installationId) =>
      str(p.action) === "added" || str(p.action) === "removed"
        ? [{ kind: "installation", installationId }]
        : [],
  },
  // The build lane's, and nothing the queue reads: not in this slice.
  issues: { noQueue: true },
  // Subscribed, and nothing the queue reads: they wake it, with nothing changed, as in the Rust.
  // `pr_reply` hears these for the agent's review, which is not in this slice.
  pull_request_review_comment: {},
  issue_comment: {},
};

const ROW_NONE: Row = {};

const opt = <A>(a: A | undefined): Option.Option<A> =>
  a === undefined ? Option.none() : Option.some(a);

/**
 * What a delivery of `event` with `payload` does. Its installation and repository are the
 * payload's own: a delivery acts on nothing else.
 */
export const plan = (event: string | undefined, payload: Payload): Plan => {
  const row =
    (event !== undefined && Object.hasOwn(TABLE, event) ? TABLE[event] : undefined) ?? ROW_NONE;
  const installationId = u64(payload.installationId);
  if (installationId === undefined || installationId === 0) {
    return { door: Option.none(), rereads: [] };
  }
  const name = str(payload.fullName);
  const repo = name === undefined ? Option.none<RepoName>() : RepoName.parse(name);
  const repoId = u64(payload.repoId);
  const target: Target | undefined =
    Option.isSome(repo) && repoId !== undefined && repoId > 0
      ? { installationId, repoId, repo: repo.value }
      : undefined;
  const rereads =
    row.rereads?.(
      payload,
      installationId,
      repoId !== undefined && repoId > 0 ? repoId : undefined,
    ) ?? [];
  if (target === undefined || row.noQueue === true) {
    return { door: Option.none(), rereads };
  }
  return {
    door: Option.some({
      target,
      changes: (row.changes?.(payload) ?? []).filter((c): c is Change => c !== undefined),
      pushed: opt(row.pushed?.(payload)),
      labeled: opt(row.labeled?.(payload)),
      forkLabeled: opt(row.forkLabeled?.(payload)),
    }),
    rereads,
  };
};
