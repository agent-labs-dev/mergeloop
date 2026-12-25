// What each event, and each action of it, does: the one table. Ported from `changed`,
// `fork_labeled`, `labeled` and `pushed` in `crates/web/src/webhook.rs`,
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
import type { ForkLabeled, Labeled, Pushed, Unlabeled } from "./QueueDoor.ts";
import type { Reread } from "./Rereads.ts";
import { type Reply, replyOf } from "./reply.ts";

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
    readonly unlabeled: Option.Option<Unlabeled>;
    readonly labelChanged: ReadonlyArray<string>;
    /** A person's word on a PR, for the agent's review to take (`replyOf`). */
    readonly replied: Option.Option<Reply>;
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
  readonly unlabeled?: (p: Payload) => Unlabeled | undefined;
  readonly labelChanged?: (p: Payload) => ReadonlyArray<string>;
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
    : { number, label, head, at: time(p.prUpdatedAt) };
};

/** A time GitHub wrote, in ms since 1970; none when it is not one, or is before. */
const time = (slot: Slot): Option.Option<number> => {
  const s = str(slot);
  const ms = s === undefined ? Number.NaN : Date.parse(s);
  return Number.isSafeInteger(ms) && ms >= 0 ? Option.some(ms) : Option.none();
};

/** A label came off a PR, of any PR, with when. Not the Rust's: it kept a pin past its label. */
const unlabeled = (p: Payload): Unlabeled | undefined => {
  if (str(p.action) !== "unlabeled") return undefined;
  const number = u64(p.prNumber);
  const label = str(p.label);
  return number === undefined || label === undefined
    ? undefined
    : { number, label, at: time(p.prUpdatedAt) };
};

/**
 * A repo's label renamed or deleted: every name it had. Not the Rust's, which did not subscribe.
 * An edit names whichever of its old and new names can be read.
 */
const labelChanged = (p: Payload): ReadonlyArray<string> => {
  const action = str(p.action);
  const name = str(p.label);
  if (action === "deleted") return name === undefined ? [] : [name];
  if (action !== "edited" || p.labelFrom === null) return [];
  const from = str(p.labelFrom);
  return [from, name].filter((n) => n !== undefined);
};

/** The repository events the queue reads its settings again for. */
const SETTINGS_ACTIONS = new Set(["edited", "privatized", "publicized"]);

/**
 * The repository events that ask for the repository's record to be read again: its name, its
 * installation, whether it is there, its default branch and its visibility are all stored. A
 * repository made in an installation of all the account's repositories is said by `created`
 * alone.
 */
const REPOSITORY_REREADS = new Set([
  "created",
  "renamed",
  "transferred",
  "deleted",
  "edited",
  "privatized",
  "publicized",
]);

/**
 * The push rule: a push asks for its repository to be read again unless both names are readable
 * and it is to a branch other than the default. A payload cannot show the config file untouched
 * (a commit's lists may be absent; a merge made with `-s ours` removes the file with no commit
 * touching it), and a re-read is a set, so it does not try.
 */
const pushToAnotherBranch = (p: Payload): boolean => {
  const def = str(p.defaultBranch);
  const ref = str(p.ref);
  return def !== undefined && ref !== undefined && ref !== `refs/heads/${def}`;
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
    // Whether the repo has the config file, its default branch: by the push rule.
    rereads: (p, installationId, repoId) =>
      pushToAnotherBranch(p) ? [] : repository(installationId, repoId),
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
    unlabeled,
  },
  label: { labelChanged },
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
  // What a person says in them is the agent's review's (`replyOf`), as `pr_reply` hears it.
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
      unlabeled: opt(row.unlabeled?.(payload)),
      labelChanged: row.labelChanged?.(payload) ?? [],
      replied: opt(replyOf(event, payload)),
    }),
    rereads,
  };
};
