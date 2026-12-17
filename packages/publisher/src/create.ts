// A checked result, created on GitHub as immutable objects through the Git Data API: the Rust
// orchestrator's `create_commits` and `create_merge`. No ref moves; the trusted side moves them.
//
// Replayed commits (`commits`): each commit of `base..result` along first parents, oldest first:
// - the blobs any of them adds that GitHub may lack are uploaded (`Upload.missing`);
// - its tree is made from its parent's with its changes applied, and must come out as its own;
// - its commit is the App's, signed by GitHub: only its message is carried, with its author added
//   as a `Co-authored-by:` trailer, on the commit made before it.
// A merge (`merge`): one commit of the result's tree, made from the head's with the merge's
// changes, on the head and the base, with the merge's message; only the blobs the merge made are
// uploaded.
//
// A commit's id cannot be compared with the result's: GitHub makes it the App's, at its own time,
// and signs it, so its bytes are not the job's. What can be compared is: each blob's and tree's id
// exactly, and of each commit the tree and the parents GitHub answers with (`Remote`).
import * as Checks from "./checks.ts";
import * as Git from "./git.ts";
import { type Entry, MESSAGE_MAX, type Remote } from "./remote.ts";
import * as Trees from "./trees.ts";
import * as Upload from "./upload.ts";

/** The most commits a result's replay lists: the checks hold a rebase to the PR's and one more. */
export const COMMITS_MAX = 10_000;
/** An author's `name <email>`, as git prints it: GitHub's limits are far under this. */
const AUTHOR_MAX = 4096;
const GITLINK = "160000";
const LINE = 65;

/** GitHub made a tree under another id than the result's. */
export class Mismatch extends Error {}

/** The entry of GitHub's tree that makes `change`, as the Rust's `tree_entry`. */
export const entryOf = (c: Trees.Change): Entry =>
  c.oid === null
    ? { path: c.path, mode: "100644", type: "blob", sha: null }
    : { path: c.path, mode: c.to, type: c.to === GITLINK ? "commit" : "blob", sha: c.oid };

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** `rev`'s message as `git log --format=%B` prints it, its end trimmed, within `MESSAGE_MAX`. */
const messageOf = async (repo: Git.Repo, rev: string): Promise<string> => {
  let out: Buffer;
  try {
    out = (await Git.run(repo, ["log", "-1", "--format=%B", rev], { bytes: MESSAGE_MAX })).stdout;
  } catch (e) {
    if (e instanceof Git.GitFailed && e.bound === "bytes")
      throw new Checks.Rejected(`the commit ${rev} has a message past ${MESSAGE_MAX} bytes`);
    throw e;
  }
  try {
    return utf8.decode(out).trimEnd();
  } catch {
    throw new Checks.Rejected(`the commit ${rev} has a message that is not UTF-8`);
  }
};

/** `message` with `trailer` added unless it has it, as the Rust's `add_trailer`. */
const withTrailer = async (repo: Git.Repo, message: string, trailer: string) => {
  const out = await Git.run(
    repo,
    ["interpret-trailers", "--if-exists", "addIfDifferent", "--trailer", trailer],
    { input: `${message.trimEnd()}\n`, bytes: MESSAGE_MAX + AUTHOR_MAX },
  );
  return out.stdout.toString("utf8");
};

/** The changes `to` makes of `from`, within the checks' bounds. */
const changesOf = async (objects: Trees.Objects, from: string, to: string) => {
  const out: Array<Trees.Change> = [];
  const budget = Checks.walkBudget(from, to);
  try {
    await Trees.diff(objects, from, to, budget, (c) => out.push(c));
  } catch (e) {
    throw Checks.walkRefusal(e);
  }
  return out;
};

/** The tree of `rev`. */
const treeOf = (repo: Git.Repo, rev: string) => Git.text(repo, ["rev-parse", `${rev}^{tree}`]);

/**
 * Creates the commits of `base..result` along first parents on GitHub, each on the one made
 * before it and the first on `base`, and returns the last. `head` is the PR's head the job started
 * from: its own objects GitHub has.
 */
export const commits = async (
  repo: Git.Repo,
  remote: Remote,
  p: { readonly base: string; readonly head: string; readonly result: string },
  commitsMax: number = COMMITS_MAX,
): Promise<string> => {
  const list: Array<string> = [];
  await Git.stream(
    repo,
    ["rev-list", "--reverse", "--first-parent", `${p.base}..${p.result}`],
    { entries: commitsMax, bytes: (commitsMax + 1) * LINE, sep: "\n" },
    (e) => list.push(e.toString("latin1")),
  );
  if (list.length === 0) throw new Checks.Rejected("the PR has no changes left after the rebase");
  const objects = new Trees.Objects(repo);
  const each: Array<{ readonly sha: string; readonly changes: Array<Trees.Change> }> = [];
  try {
    for (const sha of list) each.push({ sha, changes: await changesOf(objects, `${sha}^`, sha) });
  } finally {
    await objects.close();
  }
  await Upload.upload(
    repo,
    remote,
    await Upload.missing(
      repo,
      each.flatMap((c) => c.changes),
      p.base,
      p.head,
    ),
  );
  let parent = p.base;
  let parentTree = await treeOf(repo, p.base);
  for (const c of each) {
    const tree = await remote.createTree(parentTree, c.changes.map(entryOf));
    const local = await treeOf(repo, c.sha);
    if (tree !== local)
      throw new Mismatch(`the tree of ${c.sha} came out as ${tree} on GitHub, not ${local}`);
    const author = await Git.text(repo, ["log", "-1", "--format=%an <%ae>", c.sha], {
      bytes: AUTHOR_MAX,
    });
    const message = await withTrailer(
      repo,
      await messageOf(repo, c.sha),
      `Co-authored-by: ${author}`,
    );
    parent = await remote.createCommit(message, tree, [parent]);
    parentTree = tree;
  }
  return parent;
};

/**
 * Creates `result`, a merge of `onto` into `head`, on GitHub as one commit on both, with the
 * merge's own message, and returns it.
 */
export const merge = async (
  repo: Git.Repo,
  remote: Remote,
  p: { readonly head: string; readonly onto: string; readonly result: string },
): Promise<string> => {
  const objects = new Trees.Objects(repo);
  let changes: Array<Trees.Change>;
  try {
    changes = await changesOf(objects, p.head, p.result);
  } finally {
    await objects.close();
  }
  await Upload.upload(repo, remote, await Upload.made(repo, changes, p.result, [p.head, p.onto]));
  const tree = await remote.createTree(await treeOf(repo, p.head), changes.map(entryOf));
  const local = await treeOf(repo, p.result);
  if (tree !== local)
    throw new Mismatch(
      `the tree of the merge ${p.result} came out as ${tree} on GitHub, not ${local}`,
    );
  return remote.createCommit(await messageOf(repo, p.result), tree, [p.head, p.onto]);
};
