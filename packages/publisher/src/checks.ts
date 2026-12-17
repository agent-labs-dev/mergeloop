// The checks on a job's imported result, on every commit of it, not only its tip: ported from the
// Rust orchestrator's `check_fix_output` and `check_job_output`, and tightened.
//
// A fix is exactly one commit on top of the PR's head (the Rust takes any number on top). It changes
// no path under `PROTECTED` (as the Rust), and adds no submodule and no symlink that the head did
// not already have at that path (the Rust does not look).
//
// A rebase's result, unless it is a merge, is walked along its first parents back to `onto`:
// - every commit on that walk has exactly one parent, and the walk ends at `onto`, so nothing
//   reaches `onto` but by first parents (the Rust asks only that `onto` is an ancestor);
// - each commit changes only the PR's own files, those it changes from where it starts (its
//   upstream, for a stack's layer; otherwise its merge base with `onto`) to its head (the Rust
//   compares the tip with `onto` alone, so a commit that changes another file and a later one that
//   changes it back pass it). This holds protected paths too: one the PR does not touch is not the
//   PR's;
// - there are at most as many commits as the PR has, and one more.
//
// A merge, where the job may merge: the tip's parents are exactly the head and `onto`, and it
// changes, against `onto`, only the PR's files (as the Rust).
//
// Every tree walk reads the trees itself (`Trees.diff`), within `PATHS_MAX` trees read and paths
// found, and `WALK_BYTES` of them, each.
import { Budget, Child } from "@mergeloop/job";
import type { Update } from "@mergeloop/protocol";
import * as Git from "./git.ts";
import * as Trees from "./trees.ts";

/**
 * Matched as a prefix of a path's bytes exactly, as the Rust's: a path is the bytes git stores,
 * decoded one to one (`Trees`), so a lookalike such as one led by U+FEFF is not under these, and
 * the PR's own paths, compared as strings, are compared as bytes.
 */
export const PROTECTED = [".github/", ".mergeloop/", ".mergepatrol/"] as const;
export const PATHS_MAX = 100_000;
export const WALK_BYTES = 64 * 1024 * 1024;

const GITLINK = "160000";
const SYMLINK = "120000";

export type Task =
  | { readonly type: "fix"; readonly head: string }
  | {
      readonly type: "rebase";
      readonly head: string;
      readonly onto: string;
      /** For a stack's layer: the layer below as it was, where the PR's own changes start. */
      readonly upstream?: string;
      readonly update: Update;
    };

/** The paths a refusal names: the first `NAMED`, and how many more. */
export const NAMED = 10;
export const named = (paths: ReadonlyArray<string>) =>
  paths.length <= NAMED
    ? paths.join(", ")
    : `${paths.slice(0, NAMED).join(", ")} and ${paths.length - NAMED} more`;

/** A result the checks refuse: why, in words a job's failure can carry. */
export class Rejected extends Error {}

/**
 * Each path `to`'s tree changes of `from`'s, handed to `each` (`Trees.diff`): within `PATHS_MAX`
 * trees read and paths found, and `WALK_BYTES` of them.
 */
/** One tree walk's budget: `PATHS_MAX` trees read and paths found, and `WALK_BYTES` of them. */
export const walkBudget = (from: string, to: string) =>
  Budget.of(`the tree walk from ${from} to ${to}`, {
    bytes: WALK_BYTES,
    entries: PATHS_MAX,
    ms: Git.TIMEOUT_MS,
  });

/** What a failed walk fails with: a result past a bound, or with a path no check takes, `Rejected`. */
export const walkRefusal = (e: unknown): unknown => {
  if (e instanceof Trees.Past && e.bound === "entries")
    return new Rejected(`the job's result's tree walk passes ${PATHS_MAX} paths and trees`);
  if (e instanceof Trees.Past && e.bound === "bytes")
    return new Rejected(`the job's result's tree walk passes ${WALK_BYTES} bytes`);
  if (e instanceof Trees.NotUtf8 || e instanceof Trees.TooLong) return new Rejected(e.message);
  return e;
};

const changes = async (
  objects: Trees.Objects,
  from: string,
  to: string,
  each: (c: Trees.Change) => void,
) => {
  try {
    await Trees.diff(objects, from, to, walkBudget(from, to), each);
  } catch (e) {
    throw walkRefusal(e);
  }
};

const paths = async (objects: Trees.Objects, from: string, to: string) => {
  const found = new Set<string>();
  await changes(objects, from, to, (c) => found.add(c.path));
  return found;
};

/**
 * The most a line of `rev-list --parents` takes for a commit of two parents, ids of SHA-256 or
 * shorter: what a line past it holds is a commit no check takes.
 */
const LINE_MAX = 3 * 65;

const MANY_PARENTS = "the job's result has a commit of more than two parents";

/** The parents of `rev`, the first first: a commit of more than two is `Rejected`, on a small read. */
export const parents = async (repo: Git.Repo, rev: string) => {
  let line: string;
  try {
    line = await Git.text(repo, ["rev-list", "--parents", "-n1", rev], { bytes: LINE_MAX });
  } catch (e) {
    if (e instanceof Git.GitFailed && e.bound === "bytes") throw new Rejected(MANY_PARENTS);
    throw e;
  }
  const ps = line.split(" ").slice(1);
  if (ps.length > 2) throw new Rejected(`the job's result has a commit of ${ps.length} parents`);
  return ps;
};

/** Fails with `Rejected` unless `result` is what `task` may hand back. Whether it is a merge. */
export const check = async (repo: Git.Repo, task: Task, result: string): Promise<boolean> => {
  const objects = new Trees.Objects(repo);
  try {
    if (task.type === "fix") {
      await checkFix(repo, objects, task.head, result);
      return false;
    }
    return await checkRebase(repo, objects, task, result);
  } finally {
    await objects.close();
  }
};

const checkFix = async (repo: Git.Repo, objects: Trees.Objects, head: string, result: string) => {
  const ps = await parents(repo, result);
  if (ps.length !== 1 || ps[0] !== head)
    throw new Rejected("the fix is not one commit on top of the PR");
  const protectedPaths: Array<string> = [];
  const links: Array<string> = [];
  await changes(objects, head, result, (c) => {
    if (PROTECTED.some((p) => c.path.startsWith(p))) protectedPaths.push(c.path);
    if ((c.to === GITLINK || c.to === SYMLINK) && c.from !== c.to) links.push(c.path);
  });
  if (protectedPaths.length > 0)
    throw new Rejected(`the fix changed files it may not: ${named(protectedPaths)}`);
  if (links.length > 0)
    throw new Rejected(`the fix adds a submodule or a symlink: ${named(links)}`);
};

const outside = (changed: Set<string>, pr: Set<string>) => [...changed].filter((f) => !pr.has(f));

const checkRebase = async (
  repo: Git.Repo,
  objects: Trees.Objects,
  task: Extract<Task, { type: "rebase" }>,
  result: string,
): Promise<boolean> => {
  const { head, onto } = task;
  const start = task.upstream ?? (await Git.text(repo, ["merge-base", onto, head]));
  const pr = await paths(objects, start, head);
  const tip = await parents(repo, result);
  if (tip.length > 1) {
    if (task.update === "rebase") throw new Rejected("the job merged where it was to rebase");
    if (tip.length !== 2 || tip[0] !== head || tip[1] !== onto)
      throw new Rejected("the job's merge is not of the base branch into the PR");
    const out = outside(await paths(objects, onto, result), pr);
    if (out.length > 0)
      throw new Rejected(`the rebase changed files outside the PR: ${named(out)}`);
    return true;
  }
  const most = Number(await Git.text(repo, ["rev-list", "--count", `${start}..${head}`])) + 1;
  // The result's commits along first parents, newest first, each with its parents.
  const walk: Array<ReadonlyArray<string>> = [];
  await Git.stream(
    repo,
    ["rev-list", "--first-parent", "--parents", result, "--not", onto],
    // Room for one read of git's output past the commits allowed, so a run of plain commits is
    // counted, and refused, for its number; a line past one of two parents is refused for that.
    { entries: most, bytes: most * LINE_MAX + Child.READ_MAX, sep: "\n" },
    (e) => {
      if (e.length > LINE_MAX) throw new Rejected(MANY_PARENTS);
      walk.push(e.toString("latin1").split(" "));
    },
  ).catch((e: unknown) => {
    if (e instanceof Git.GitFailed && e.bound === "entries")
      throw new Rejected(`the rebase made more than ${most} commits, the PR's and one more`);
    if (e instanceof Git.GitFailed && e.bound === "bytes") throw new Rejected(MANY_PARENTS);
    throw e;
  });
  for (const [c, ...ps] of walk)
    if (ps.length !== 1) throw new Rejected(`the rebase's commit ${c} is not of one parent`);
  const last = walk.at(-1);
  if ((last === undefined ? result : last[1]) !== onto)
    throw new Rejected("the job's result does not sit on the base branch");
  // Oldest first: the first commit that strays is the one named.
  for (const [c = "", p = ""] of walk.toReversed()) {
    const out = outside(await paths(objects, p, c), pr);
    if (out.length > 0)
      throw new Rejected(`the rebase's commit ${c} changed files outside the PR: ${named(out)}`);
  }
  return false;
};
