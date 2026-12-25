// A checked result, created on GitHub as immutable objects through the Git Data API: the Rust
// orchestrator's `create_commits` and `create_merge`. No ref moves; the trusted side moves them.
//
// Replayed commits (`commits`): each commit of `base..result` along first parents, oldest first:
// - the blobs any of them adds that GitHub may lack are uploaded (`Upload.missing`);
// - its tree is made from its parent's with its changes applied, and must come out as its own
//   (an empty commit's is its parent's);
// - its commit is the App's, signed by GitHub: only its message is carried, with its author added
//   as a `Co-authored-by:` trailer, on the commit made before it. Each message and author is read
//   from the commit, or, for a preparing run's replay, taken from what it carried (`Carried`): its
//   commits are scaffolds, whose own are the replay's.
// A merge (`merge`): one commit of the result's tree, made from the head's with the merge's
// changes, on the head and the base, with the merge's message; only the blobs the merge made are
// uploaded.
//
// Everything that can refuse the result is checked before the first request, as the Rust reads
// every commit's message and author before it uploads a blob: each message and author is UTF-8,
// each within its bound, and each message, with its trailer added, within `MESSAGE_MAX`. Nothing
// is replaced: what does not hold is `Rejected`, saying why.
//
// One commit's changes are held at a time: the first pass walks each to find the blobs it names,
// keeping only their ids, and the second walks each again as its tree is made.
//
// A commit's id cannot be compared with the result's: GitHub makes it the App's, at its own time,
// and signs it, so its bytes are not the job's. What can be compared is: each blob's and tree's id
// exactly, and of each commit the tree and the parents GitHub answers with (`Remote`).
import * as Checks from "./checks.ts";
import * as Git from "./git.ts";
import { type Entry, MESSAGE_MAX, Mismatch, type Remote } from "./remote.ts";
import type { Carried } from "./replay.ts";
import * as Trees from "./trees.ts";
import * as Upload from "./upload.ts";

export { Mismatch };

/** The most commits a result's replay lists: the checks hold a rebase to the PR's and one more. */
export const COMMITS_MAX = 10_000;
/** An author's `name <email>`, as git prints it: GitHub's limits are far under this. */
export const AUTHOR_MAX = 4096;
/** Why a result with no commit to create is refused: the Rust's words. */
export const NOTHING_LEFT = "the PR has no changes left after the rebase";
const GITLINK = "160000";
const LINE = 65;

/** The entry of GitHub's tree that makes `change`, as the Rust's `tree_entry`. */
export const entryOf = (c: Trees.Change): Entry =>
  c.oid === null
    ? { path: c.path, mode: "100644", type: "blob", sha: null }
    : { path: c.path, mode: c.to, type: c.to === GITLINK ? "commit" : "blob", sha: c.oid };

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const bytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * What `git log -1 --format=<format>` prints of `rev`, its end trimmed: UTF-8, within `max` bytes
 * (git ends it with a newline, which is not counted); else `Rejected`, saying what of `rev`.
 */
const logged = async (repo: Git.Repo, rev: string, format: string, max: number, what: string) => {
  let out: Buffer;
  try {
    out = (await Git.run(repo, ["log", "-1", `--format=${format}`, rev], { bytes: max + 1 }))
      .stdout;
  } catch (e) {
    if (e instanceof Git.GitFailed && e.bound === "bytes")
      throw new Checks.Rejected(`the commit ${rev} has ${what} past ${max} bytes`);
    throw e;
  }
  let text: string;
  try {
    text = utf8.decode(out);
  } catch {
    throw new Checks.Rejected(`the commit ${rev} has ${what} that is not UTF-8`);
  }
  text = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (bytes(text) > max)
    throw new Checks.Rejected(`the commit ${rev} has ${what} past ${max} bytes`);
  return text.trimEnd();
};

const messageOf = (repo: Git.Repo, rev: string) =>
  logged(repo, rev, "%B", MESSAGE_MAX, "a message");

/** `message` with `trailer` added unless it has it, as the Rust's `add_trailer`. */
const withTrailer = async (repo: Git.Repo, message: string, trailer: string) => {
  const out = await Git.run(
    repo,
    ["interpret-trailers", "--if-exists", "addIfDifferent", "--trailer", trailer],
    { input: `${message.trimEnd()}\n`, bytes: MESSAGE_MAX + AUTHOR_MAX + 64 },
  );
  return utf8.decode(out.stdout);
};

/** `rev`'s message and author, as its replay carried them: within the bounds `logged` holds. */
const carriedOf = (rev: string, c: Carried) => {
  const author = `${c.author.name} <${c.author.email}>`;
  if (bytes(author) > AUTHOR_MAX)
    throw new Checks.Rejected(`the commit ${rev} has an author past ${AUTHOR_MAX} bytes`);
  if (bytes(c.message) > MESSAGE_MAX)
    throw new Checks.Rejected(`the commit ${rev} has a message past ${MESSAGE_MAX} bytes`);
  return { author, message: c.message.trimEnd() };
};

/**
 * The message a replayed commit is created with: its own, its author as a trailer, checked. Both
 * are `carried`'s when given, else read from `rev`.
 */
const replayed = async (repo: Git.Repo, rev: string, carried?: Carried) => {
  const own =
    carried === undefined
      ? {
          author: await logged(repo, rev, "%an <%ae>", AUTHOR_MAX, "an author"),
          message: await messageOf(repo, rev),
        }
      : carriedOf(rev, carried);
  const message = await withTrailer(repo, own.message, `Co-authored-by: ${own.author}`);
  if (bytes(message) > MESSAGE_MAX)
    throw new Checks.Rejected(
      `the commit ${rev} has a message past ${MESSAGE_MAX} bytes once its author is added`,
    );
  return message;
};

/** Hands each change `to` makes of `from` to `each`, within the checks' bounds. */
const walk = async (
  objects: Trees.Objects,
  from: string,
  to: string,
  each: (c: Trees.Change) => void,
) => {
  try {
    await Trees.diff(objects, from, to, Checks.walkBudget(from, to), each);
  } catch (e) {
    throw Checks.walkRefusal(e);
  }
};

/** The changes `to` makes of `from`. */
const changesOf = async (objects: Trees.Objects, from: string, to: string) => {
  const out: Array<Trees.Change> = [];
  await walk(objects, from, to, (c) => out.push(c));
  return out;
};

/** The tree of `rev`. */
const treeOf = (repo: Git.Repo, rev: string) => Git.text(repo, ["rev-parse", `${rev}^{tree}`]);

/** One `Trees.Objects` for `body`, closed after it whatever it did. */
const withObjects = async <A>(repo: Git.Repo, body: (o: Trees.Objects) => Promise<A>) => {
  const objects = new Trees.Objects(repo);
  try {
    return await body(objects);
  } finally {
    await objects.close();
  }
};

/**
 * Creates the commits of `base..result` along first parents on GitHub, each on the one made
 * before it and the first on `base`, and returns the last. `head` is the PR's head the job started
 * from: its own objects GitHub has. `carried`, a replay's, holds each commit's tree, message and
 * author, in order: one for each commit, each commit's tree its own.
 */
export const commits = async (
  repo: Git.Repo,
  remote: Remote,
  p: {
    readonly base: string;
    readonly head: string;
    readonly result: string;
    readonly carried?: ReadonlyArray<Carried>;
  },
  commitsMax: number = COMMITS_MAX,
): Promise<string> => {
  const list: Array<string> = [];
  await Git.stream(
    repo,
    ["rev-list", "--reverse", "--first-parent", `${p.base}..${p.result}`],
    { entries: commitsMax, bytes: (commitsMax + 1) * LINE, sep: "\n" },
    (e) => list.push(e.toString("latin1")),
  ).catch((e: unknown) => {
    if (e instanceof Git.GitFailed && (e.bound === "entries" || e.bound === "bytes"))
      throw new Checks.Rejected(`the result has more than ${commitsMax} commits to create`);
    throw e;
  });
  if (list.length === 0) throw new Checks.Rejected(NOTHING_LEFT);
  if (p.carried !== undefined && p.carried.length !== list.length)
    throw new Error(`the replay carried ${p.carried.length} commits for ${list.length}`);
  const carried = (i: number) => p.carried?.[i];
  // Before any request: every message checked, and the blobs every commit names.
  for (const [i, sha] of list.entries()) await replayed(repo, sha, carried(i));
  const named = new Set<string>();
  await withObjects(repo, async (objects) => {
    for (const sha of list)
      await walk(objects, `${sha}^`, sha, (c) => {
        for (const oid of Upload.blobsOf([c])) named.add(oid);
      });
  });
  await Upload.upload(repo, remote, await Upload.missing(repo, named, p.base, p.head));
  let parent = p.base;
  let parentTree = await treeOf(repo, p.base);
  await withObjects(repo, async (objects) => {
    for (const [i, sha] of list.entries()) {
      const local = await treeOf(repo, sha);
      const own = carried(i);
      if (own !== undefined && own.tree !== local)
        throw new Error(`the replay carried the tree ${own.tree} for ${sha}, of ${local}`);
      const entries = (await changesOf(objects, `${sha}^`, sha)).map(entryOf);
      const tree = await remote.createTree(parentTree, entries);
      if (tree !== local)
        throw new Mismatch(`the tree of ${sha} came out as ${tree} on GitHub, not ${local}`);
      parent = await remote.createCommit(await replayed(repo, sha, own), tree, [parent]);
      parentTree = tree;
    }
  });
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
  const message = await messageOf(repo, p.result);
  const changes = await withObjects(repo, (objects) => changesOf(objects, p.head, p.result));
  await Upload.upload(
    repo,
    remote,
    await Upload.made(repo, Upload.blobsOf(changes), p.result, [p.head, p.onto]),
  );
  const tree = await remote.createTree(await treeOf(repo, p.head), changes.map(entryOf));
  const local = await treeOf(repo, p.result);
  if (tree !== local)
    throw new Mismatch(
      `the tree of the merge ${p.result} came out as ${tree} on GitHub, not ${local}`,
    );
  return remote.createCommit(message, tree, [p.head, p.onto]);
};
