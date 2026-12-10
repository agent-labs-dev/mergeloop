// What each event, and each action of it, does: the one table. Ported from `changed`,
// `config_after_push`, `fork_labeled`, `labeled` and `pushed` in `crates/web/src/webhook.rs`,
// and, not in the Rust, what installation and repository events do to the workspace's records.
//
// A delivery that names an installation and a repository reaches that repository's queue, with
// the changes and facts its row gives: every event does, as the Rust wakes on any, but `issues`,
// the build lane's. A row's records are written to the workspace database before the answer.
import { RepoName } from "@mergeloop/core";
import { BRANCH_RULES, type Change } from "@mergeloop/store";
import type { RepoRef } from "@mergeloop/workspace";
import * as Option from "effect/Option";
import { CONFIG_PATHS } from "./config.ts";
import { at, held, items, type Picked, type PickedObject, str, u64 } from "./json.ts";
import type { ForkLabeled, Labeled, Pushed } from "./QueueDoor.ts";

/** A write to the workspace's records, each through its store's contract. */
export type Record =
  /** `Workspaces.setHasConfig`: a push left the default branch with or without the file. */
  | {
      readonly kind: "hasConfig";
      readonly installationId: number;
      readonly repo: RepoRef;
      readonly has: boolean;
    }
  /** `Workspaces.rename`: renamed, or transferred into this installation under a new name. */
  | { readonly kind: "rename"; readonly installationId: number; readonly repo: RepoRef }
  /** `Workspaces.forget`: deleted, or taken out of the installation. */
  | { readonly kind: "forget"; readonly installationId: number; readonly repoId: number }
  /** `Retention.forgetInstallation`: the App was uninstalled. */
  | { readonly kind: "forgetInstallation"; readonly installationId: number };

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
  readonly records: ReadonlyArray<Record>;
}

/** A row: what an event does, by the delivery's payload, under the repository it names if any. */
interface Row {
  readonly changes?: (p: PickedObject) => ReadonlyArray<Change | undefined>;
  readonly pushed?: (p: PickedObject) => Pushed | undefined;
  readonly labeled?: (p: PickedObject) => Labeled | undefined;
  readonly forkLabeled?: (p: PickedObject) => ForkLabeled | undefined;
  /** The workspace's records it writes. `target` is the repository it names, if any. */
  readonly records?: (
    p: PickedObject,
    installationId: number,
    target?: Target,
  ) => ReadonlyArray<Record>;
  /** It names a repository, yet no queue hears it. */
  readonly noQueue?: true;
}

const value = (kind: string, of: Picked): Change | undefined => {
  const v = str(of);
  return v === undefined ? undefined : { kind: "value", key: `${kind}:${v}` };
};

const pr = (number: number | undefined): Change | undefined =>
  number === undefined ? undefined : { kind: "pr", number };

const action = (p: PickedObject) => str(at(p, "action"));

/**
 * Whether a push to the default branch leaves it with the config file, if the push says. It has
 * one when the last touch of either path left a file there, and none when the last touch of each
 * removed it. `config_after_push`.
 */
export const configAfterPush = (p: PickedObject): boolean | undefined => {
  const def = str(at(p, "repository", "default_branch"));
  const ref = str(at(p, "ref"));
  if (def === undefined || ref === undefined || ref !== `refs/heads/${def}`) return undefined;
  const commits = items(at(p, "commits"));
  if (commits === undefined) return undefined;
  const has = (commit: Picked, list: string, path: string) =>
    held(at(commit, list))?.has(path) ?? false;
  const after = CONFIG_PATHS.map((path) => {
    for (let i = commits.length - 1; i >= 0; i--) {
      const c = commits[i] as Picked;
      if (has(c, "added", path) || has(c, "modified", path)) return true;
      if (has(c, "removed", path)) return false;
    }
    return undefined;
  });
  if (after.includes(true)) return true;
  return after.every((a) => a === false) ? false : undefined;
};

/** The PR and its new head, of a push to it. `pushed`. */
const pushed = (p: PickedObject): Pushed | undefined => {
  if (action(p) !== "synchronize") return undefined;
  const number = u64(at(p, "pull_request", "number"));
  const head = str(at(p, "pull_request", "head", "sha"));
  return number === undefined || head === undefined ? undefined : { number, head };
};

/** An open PR a label was just put on. `labeled`. */
const labeled = (p: PickedObject): Labeled | undefined => {
  if (action(p) !== "labeled" || str(at(p, "pull_request", "state")) !== "open") return undefined;
  const number = u64(at(p, "pull_request", "number"));
  const label = str(at(p, "label", "name"));
  return number === undefined || label === undefined ? undefined : { number, label };
};

/**
 * A label went on a fork PR: the PR, the label, and the head it had then. `fork_labeled`. A PR is
 * a fork's when its head repo is not the repository by name, as `Value` equality reads: a head
 * repo gone (`null`) is a fork's.
 */
const forkLabeled = (p: PickedObject): ForkLabeled | undefined => {
  if (action(p) !== "labeled") return undefined;
  if (at(p, "pull_request", "head", "repo", "full_name") === at(p, "repository", "full_name")) {
    return undefined;
  }
  const number = u64(at(p, "pull_request", "number"));
  const label = str(at(p, "label", "name"));
  const head = str(at(p, "pull_request", "head", "sha"));
  return number === undefined || label === undefined || head === undefined
    ? undefined
    : { number, label, head };
};

/** The checks a PR's suite ran, for the dashboard: once it completes. */
const suitePrs = (p: PickedObject): ReadonlyArray<Change | undefined> =>
  action(p) === "completed"
    ? (items(at(p, "check_suite", "pull_requests")) ?? []).map((x) => pr(u64(at(x, "number"))))
    : [];

/** The repository events the queue reads its settings again for. */
const SETTINGS_ACTIONS = new Set(["edited", "privatized", "publicized"]);

/** The most repositories one `installation_repositories` delivery takes out of the records. */
export const MAX_REMOVED = 500;

/**
 * The table. An event not in it reaches the queue of the repository it names, with nothing
 * changed: it wakes, as in the Rust.
 */
export const TABLE: { readonly [event: string]: Row } = {
  push: {
    changes: (p) => {
      const ref = str(at(p, "ref"));
      const branch = ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
      const def = str(at(p, "repository", "default_branch"));
      const trunk = branch !== undefined && branch === def;
      return [
        branch === undefined ? undefined : { kind: "value", key: `ref:${branch}` },
        trunk ? { kind: "repo" } : undefined,
      ];
    },
    records: (p, installationId, target) => {
      const has = configAfterPush(p);
      return has === undefined || target === undefined
        ? []
        : [
            {
              kind: "hasConfig",
              installationId,
              repo: { repoId: target.repoId, name: target.repo },
              has,
            },
          ];
    },
  },
  // A PR that joins or leaves a stack changes the stack, of whichever PR.
  pull_request: {
    changes: (p) => {
      const number = u64(at(p, "pull_request", "number"));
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
  pull_request_review: { changes: (p) => [pr(u64(at(p, "pull_request", "number")))] },
  pull_request_review_thread: { changes: (p) => [pr(u64(at(p, "pull_request", "number")))] },
  check_run: { changes: (p) => [value("checks", at(p, "check_run", "head_sha"))] },
  status: { changes: (p) => [value("checks", at(p, "sha"))] },
  check_suite: {
    changes: (p) => [
      value("checks", at(p, "check_suite", "head_sha")),
      value("approval", at(p, "check_suite", "head_sha")),
      ...suitePrs(p),
    ],
  },
  workflow_run: { changes: (p) => [value("approval", at(p, "workflow_run", "head_sha"))] },
  // The repo's settings, as which merge methods it allows, and whether it is private. Its name
  // and its installation, in the records: a rename, a transfer in, a deletion.
  repository: {
    changes: (p) => [SETTINGS_ACTIONS.has(action(p) ?? "") ? { kind: "repo" } : undefined],
    records: (p, installationId, target) => {
      if (target === undefined) return [];
      switch (action(p)) {
        case "renamed":
        case "transferred":
          return [
            {
              kind: "rename",
              installationId,
              repo: { repoId: target.repoId, name: target.repo },
            },
          ];
        case "deleted":
          return [{ kind: "forget", installationId, repoId: target.repoId }];
        default:
          return [];
      }
    },
  },
  // The checks a branch requires, and the reviews.
  branch_protection_rule: {
    changes: () => [{ kind: "values_under", prefix: BRANCH_RULES }, { kind: "repo" }],
  },
  repository_ruleset: {
    changes: () => [{ kind: "values_under", prefix: BRANCH_RULES }, { kind: "repo" }],
  },
  // The App uninstalled: its records go, as `Retention.forgetInstallation` says. Created,
  // suspended, unsuspended and new permissions accepted write nothing: an account is saved at a
  // sign-in, a repository when the queue first finds its config file, and no record says an
  // installation is suspended.
  installation: {
    records: (p, installationId) =>
      action(p) === "deleted" ? [{ kind: "forgetInstallation", installationId }] : [],
  },
  // Repositories taken out of the installation are former ones. Those added are recorded when the
  // queue finds their config file, as any repository is.
  installation_repositories: {
    records: (p, installationId) => {
      if (action(p) !== "removed") return [];
      const out: Array<Record> = [];
      for (const r of items(at(p, "repositories_removed")) ?? []) {
        const repoId = u64(at(r, "id"));
        if (repoId === undefined || repoId === 0) continue;
        if (out.length === MAX_REMOVED) break;
        out.push({ kind: "forget", installationId, repoId });
      }
      return out;
    },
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
export const plan = (event: string | undefined, payload: PickedObject): Plan => {
  const row =
    (event !== undefined && Object.hasOwn(TABLE, event) ? TABLE[event] : undefined) ?? ROW_NONE;
  const installationId = u64(at(payload, "installation", "id"));
  if (installationId === undefined || installationId === 0) {
    return { door: Option.none(), records: [] };
  }
  const name = str(at(payload, "repository", "full_name"));
  const repo = name === undefined ? Option.none<RepoName>() : RepoName.parse(name);
  const repoId = u64(at(payload, "repository", "id"));
  const target: Target | undefined =
    Option.isSome(repo) && repoId !== undefined && repoId > 0
      ? { installationId, repoId, repo: repo.value }
      : undefined;
  const records = row.records?.(payload, installationId, target) ?? [];
  if (target === undefined || row.noQueue === true) {
    return { door: Option.none(), records };
  }
  return {
    door: Option.some({
      target,
      changes: (row.changes?.(payload) ?? []).filter((c): c is Change => c !== undefined),
      pushed: opt(row.pushed?.(payload)),
      labeled: opt(row.labeled?.(payload)),
      forkLabeled: opt(row.forkLabeled?.(payload)),
    }),
    records,
  };
};
