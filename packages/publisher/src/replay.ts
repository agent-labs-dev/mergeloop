// A rebase's replay, as the preparing phase tries it before any agent: the PR's commits put onto
// the commit it goes onto, in the object store alone, with no worktree, no hook and nothing of the
// repository's own configuration (`git.ts`).
//
// What it replays is what `git rebase <onto>` would (the Rust's job, `Git::rebase`): the PR's
// commits that are not merges (`<onto>...<head>`, the head's side), oldest first, less those with
// content that are patch-equivalent to one on the trunk's side; a commit empty to begin with is
// kept, as a rebase keeps it. For a stack layer, `git rebase --onto <onto> <upstream>` on a layer
// that sits on the layer below as it was (`upstream` an ancestor of the head): its own commits,
// `<upstream>..<head>`, all of them, onto that layer as its rebase left it (`onto`); there is no
// other side to compare patches with. Each is merged onto the replay so far with its parent as the
// base (`merge-tree --write-tree --merge-base`), by the attributes at `onto` (`--attr-source`). A
// commit that becomes empty is dropped, as a rebase drops it: so is a layer's commit whose change
// `onto` already holds.
//
// Already up to date is the Rust's rule (`queue.rs`, `is_ancestor(onto, head)`), merges and all:
// the head is kept as it is when `onto` is an ancestor of it, and for a layer `upstream` is `onto`
// too. It differs from `git rebase`, which keeps only a linear head, and flattens or conflicts on a
// merge above `onto`; and from the Rust, which keeps a layer's head where `upstream`, `onto` and
// the head are in a line (here it is rewritten, the same tree on new commits), and keeps a head
// equal to `onto` (here nothing is left).
//
// The replay refuses what it has not looked at: anything it cannot be sure of is a conflict for
// the JobBox, never "clean". It looks with the Publisher's bounded tree walk (`Trees.diff`), whose
// paths are the bytes git stores, at every commit it replays (`c^..c`) and at what each step wrote
// (the replay so far to the step's tree, where a rename's destination shows):
// - a PR's attributes do not hold still: any change to a `.gitattributes`, at any depth, in any of
//   the PR's commits. With none, the attributes at `onto` are the only ones there are, and
//   reading them from `onto` is right by construction;
// - a submodule on either side of any step;
// - a path whose attributes at `onto` name a filter, or a merge driver other than git's own three;
// - an update that merges, or a branch that holds merges where it may;
// - a shallow repository, whose history would quietly change the range;
// - a message, or an author's name or mail, that is not UTF-8, or a commit that names its encoding:
//   what is created from them could not carry them as they are;
// - more commits than `COMMITS_MAX`, or a walk or a git past its bounds, or past the replay's
//   deadline; and any git that fails.
//
// A stack layer whose `upstream` is not an ancestor of its head is `Unstacked`, and ends the job,
// for the PR's author to restack, with no agent. That covers a layer below that was pushed again
// (amended, squashed) without the layer above being put back on it: its range would take in the
// layer below's old commits, or drop one of its own, and `git rebase --onto`, the JobBox's, would do
// the same with nothing downstream to tell. It also covers a layer below that only gained commits
// (a fixup, its branch updated, or MergeLoop's own fix on it) when `upstream` names its new head:
// the commits are the same shape as an amended one, so the replay cannot tell them apart, and the
// Rust rebases that case cleanly. The remedy there is in what the request names as `upstream` (the
// commit the layer sits on), not in the replay.
//
// A PR with nothing left once rebased (no commit beyond the trunk, or every one become empty) is
// not clean either: moving its branch to the trunk would close it. It is `Empty`, which ends the
// job as the Rust's creation ends it (`publish.rs`), with no agent: one would rebase to the same.
//
// The new commits are scaffolding for the next step's merge, and for creation to walk: each holds
// its tree on the one before. Their message, identity and date are the replay's own and matter to
// nothing; what creation carries of each commit is in `Carried`, read from the original's bytes.
import { Budget } from "@mergeloop/job";
import * as Git from "./git.ts";
import * as Trees from "./trees.ts";

/** Who commits the scaffolding: the Rust's job's committer. */
export const COMMITTER = { name: "MergeLoop", email: "mergeloop@users.noreply.github.com" };
/**
 * The most commits a replay takes: under creation's `COMMITS_MAX`, as each step is a git spawned
 * and a walk, and every one of them must fit the replay's deadline.
 */
export const COMMITS_MAX = 1_000;
/** The replay's whole time, every git and walk in it: well inside the preparing phase's. */
export const REPLAY_MS = 5 * 60_000;
/** What its object reads may take, together. */
export const READ_BYTES = 256 * 1024 * 1024;
/** Each walk's bounds, as the checks bound theirs. */
const WALK_ENTRIES = 100_000;
const WALK_BYTES = 64 * 1024 * 1024;

/** The merge drivers a `.gitattributes` may name: git's own, which run no program. */
const DRIVERS = new Set(["text", "binary", "union"]);
const GITLINK = "160000";
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface Replay {
  readonly head: string;
  readonly onto: string;
  readonly upstream: string | null;
  readonly update: "rebase" | "merge" | "either";
}

/**
 * What creation makes of one kept commit: its tree, and its message and author as the original
 * commit's bytes hold them, never as a scaffold commit has them.
 */
export interface Carried {
  readonly tree: string;
  readonly message: string;
  readonly author: { readonly name: string; readonly email: string };
}

export type Replayed =
  | {
      readonly _tag: "Clean";
      readonly head: string;
      readonly replayed: number;
      /** Oldest first; none when the PR is already on its trunk, which creates nothing. */
      readonly commits: ReadonlyArray<Carried>;
    }
  | { readonly _tag: "Conflict"; readonly why: string }
  /** A stack layer not on the layer below as it was. */
  | { readonly _tag: "Unstacked" }
  /** Nothing left once rebased. */
  | { readonly _tag: "Empty" };

/** Why the replay is not sure: it ends there, a conflict for the JobBox. */
class Unsure extends Error {}
const unsure = (why: string): never => {
  throw new Unsure(why);
};

/** The replay's bounds: its commits, and its whole time. */
export interface Bounds {
  readonly commits: number;
  readonly ms: number;
}

/** The replay of `r` in `repo`, which holds both its commits. */
export const replay = async (
  repo: Git.Repo,
  r: Replay,
  bounds: Bounds = { commits: COMMITS_MAX, ms: REPLAY_MS },
): Promise<Replayed> => {
  const budget = Budget.of("the replay", { ms: bounds.ms, bytes: READ_BYTES, entries: 1e9 });
  const objects = new Trees.Objects(repo);
  try {
    return await attempt(repo, objects, budget, r, bounds.commits);
  } catch (e) {
    if (e instanceof Unsure) return { _tag: "Conflict", why: e.message };
    const why = e instanceof Error ? e.message.slice(0, 500) : String(e);
    return { _tag: "Conflict", why: `not sure: ${why}` };
  } finally {
    await objects.close();
  }
};

const attempt = async (
  repo: Git.Repo,
  objects: Trees.Objects,
  budget: Budget.Budget,
  r: Replay,
  most: number,
): Promise<Replayed> => {
  if (!OID.test(r.head) || !OID.test(r.onto)) unsure("not an object id");
  if (r.upstream !== null && !OID.test(r.upstream)) unsure("not an object id");
  if (r.update === "merge") unsure("an update that merges");
  /** A git of the replay's: within what is left of its time. */
  const git = (args: ReadonlyArray<string>, call: Git.Call = {}) => {
    // Past its time, no git is started at all.
    Budget.check(budget);
    return Git.run(repo, args, { ...call, ms: Budget.msLeft(budget) });
  };
  const text = async (args: ReadonlyArray<string>) =>
    (await git(args)).stdout.toString("utf8").trim();
  const lines = async (args: ReadonlyArray<string>) => {
    const t = await text(args);
    return t === "" ? [] : t.split("\n");
  };
  /** Whether `a` is an ancestor of `b`, as git answers it. */
  const ancestor = async (a: string, b: string) => {
    const out = await git(["merge-base", "--is-ancestor", a, b], { exitIsAnswer: true });
    if (out.code !== 0 && out.code !== 1) unsure(`git merge-base ended ${out.code}`);
    return out.code === 0;
  };
  if ((await text(["rev-parse", "--is-shallow-repository"])) !== "false")
    unsure("a shallow repository");
  if (r.upstream !== null && !(await ancestor(r.upstream, r.head))) return { _tag: "Unstacked" };
  // Already on `onto`, merges and all (a branch updated by a merge): kept, as the Rust keeps it.
  if (r.head !== r.onto && (r.upstream ?? r.onto) === r.onto && (await ancestor(r.onto, r.head)))
    return { _tag: "Clean", head: r.head, replayed: 0, commits: [] };
  // A PR's commits are the head's side of the trunk; a layer's, its own range, all of them.
  const own =
    r.upstream === null ? ["--right-only", `${r.onto}...${r.head}`] : [`${r.upstream}..${r.head}`];
  if ((await lines(["rev-list", "--merges", "-n1", ...own])).length > 0)
    unsure(r.update === "either" ? "an update that may merge" : "a merge commit");
  const all = await lines(["rev-list", "--reverse", "--no-merges", ...own]);
  if (all.length > most) unsure(`more than ${most} commits`);
  const kept = new Set(
    r.upstream === null
      ? await lines(["rev-list", "--right-only", "--cherry-pick", "--no-merges", own[1] as string])
      : all,
  );
  const commits: Array<{ oid: string; parent: string; empty: boolean }> = [];
  for (const c of all) {
    const o = await commitOf(objects, budget, c);
    const empty = o.tree === (await commitOf(objects, budget, o.parent)).tree;
    // Patch-equivalent to the trunk's: dropped; but one empty to begin with is kept.
    if (kept.has(c) || empty) commits.push({ oid: c, parent: o.parent, empty });
  }
  /** Every path `to` changes of `from`, looked at: no submodule, attributes holding still. */
  const look = async (from: string, to: string) => {
    const changes: Array<Trees.Change> = [];
    await walk(objects, budget, from, to, (ch) => {
      if (ch.from === GITLINK || ch.to === GITLINK) unsure(`a submodule at ${ch.path}`);
      if (ch.path === ".gitattributes" || ch.path.endsWith("/.gitattributes"))
        unsure(`the PR changes ${ch.path}`);
      changes.push(ch);
    });
    await attributes(
      git,
      r.onto,
      changes.map((ch) => ch.path),
    );
    return changes;
  };
  let current = r.onto;
  const carried: Array<Carried> = [];
  for (const c of commits) {
    const own = await look(c.parent, c.oid);
    // A path the commit changes, deletes or renames away must be at that name where it lands:
    // so no merge follows the trunk's rename onto a name the walk has not judged.
    const gone = new Set<string>();
    await walk(objects, budget, c.parent, current, (ch) => {
      if (ch.to === Trees.NONE) gone.add(ch.path);
    });
    for (const ch of own)
      if (ch.from !== Trees.NONE && gone.has(ch.path)) unsure(`the trunk moved ${ch.path}`);
    const merged = await git(
      [
        `--attr-source=${r.onto}`,
        "merge-tree",
        "--write-tree",
        "--no-messages",
        `--merge-base=${c.parent}`,
        current,
        c.oid,
      ],
      { exitIsAnswer: true },
    );
    if (merged.code === 1) unsure(`${c.oid} conflicts`);
    if (merged.code !== 0) unsure(`git merge-tree ended ${merged.code}`);
    const tree = merged.stdout.toString("utf8");
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?\n$/.test(tree)) unsure("git merge-tree's answer is no tree");
    const was = (await commitOf(objects, budget, current)).tree;
    // What the step wrote, where a rename's destination shows.
    await look(was, tree.trim());
    // Become empty: dropped. Empty to begin with: kept, as a rebase keeps it.
    if (tree.trim() === was && !c.empty) continue;
    carried.push({ tree: tree.trim(), ...(await original(objects, budget, c.oid)) });
    current = await scaffold(git, tree.trim(), current);
  }
  if (carried.length === 0) return { _tag: "Empty" };
  return { _tag: "Clean", head: current, replayed: carried.length, commits: carried };
};

/** A commit's tree, first parent, and its raw headers and message. */
const commitOf = async (objects: Trees.Objects, budget: Budget.Budget, rev: string) => {
  const o = await objects.read(rev, budget);
  if (o.type !== "commit") unsure(`${rev} is no commit`);
  const end = o.data.indexOf("\n\n");
  const head = (end < 0 ? o.data : o.data.subarray(0, end)).toString("latin1");
  const tree = /^tree ([0-9a-f]+)$/m.exec(head)?.[1] ?? unsure(`${rev} has no tree`);
  const parent = /^parent ([0-9a-f]+)$/m.exec(head)?.[1] ?? "";
  return { tree, parent, data: o.data, end };
};

/** The message and author of `c`, as its object's bytes hold them, each UTF-8; else not sure. */
const original = async (objects: Trees.Objects, budget: Budget.Budget, c: string) => {
  const o = await commitOf(objects, budget, c);
  const headers = o.data.subarray(0, o.end < 0 ? o.data.length : o.end);
  const message = o.end < 0 ? Buffer.alloc(0) : o.data.subarray(o.end + 2);
  if (/^encoding /m.test(headers.toString("latin1"))) unsure(`${c} names its encoding`);
  const author = /^author (.*) <(.*)> \d+ [+-]\d{4}$/m.exec(headers.toString("latin1"));
  if (author === null) return unsure(`${c} has no author git would print`);
  const text = (bytes: Buffer, what: string) => {
    try {
      return utf8.decode(bytes);
    } catch {
      return unsure(`${c} has ${what} that is not UTF-8`);
    }
  };
  return {
    message: text(message, "a message"),
    author: {
      name: text(Buffer.from(author[1] ?? "", "latin1"), "an author"),
      email: text(Buffer.from(author[2] ?? "", "latin1"), "an author's email"),
    },
  };
};

/**
 * A scaffold commit of `tree` on `parent`, for the next step to merge onto: one fixed identity of
 * the replay's own, its date fixed too, so nothing downstream can take it for any commit's author.
 */
const scaffold = async (
  git: (args: ReadonlyArray<string>, call?: Git.Call) => Promise<{ stdout: Buffer }>,
  tree: string,
  parent: string,
) => {
  const out = await git(["commit-tree", tree, "-p", parent, "-m", "replay"], {
    identity: { author: { ...COMMITTER, date: "@0 +0000" }, committer: COMMITTER },
  });
  return out.stdout.toString("utf8").trim();
};

/** Hands each change `to` makes of `from` to `each`, within one walk's bounds and the replay's time. */
const walk = async (
  objects: Trees.Objects,
  budget: Budget.Budget,
  from: string,
  to: string,
  each: (c: Trees.Change) => void,
) => {
  Budget.check(budget);
  const bounds = {
    entries: WALK_ENTRIES,
    bytes: WALK_BYTES,
    ms: Math.max(1, Budget.msLeft(budget)),
  };
  try {
    await Trees.diff(objects, from, to, Budget.of(`the walk from ${from} to ${to}`, bounds), each);
  } catch (e) {
    if (e instanceof Unsure) throw e;
    unsure(`the walk from ${from} to ${to}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/** Refuses `paths` if the trunk's attributes give any a filter, or a merge driver not git's own. */
const attributes = async (
  git: (args: ReadonlyArray<string>, call?: Git.Call) => Promise<{ stdout: Buffer }>,
  onto: string,
  paths: ReadonlyArray<string>,
) => {
  if (paths.length === 0) return;
  const out = (
    await git([`--attr-source=${onto}`, "check-attr", "-z", "--stdin", "merge", "filter"], {
      input: Buffer.from(`${paths.join("\0")}\0`, "utf8"),
      bytes: WALK_BYTES,
    })
  ).stdout;
  const fields = utf8.decode(out).split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [path, attr, value] = [fields[i], fields[i + 1], fields[i + 2] ?? ""];
    const plain = value === "unspecified" || value === "unset";
    if (attr === "filter" && !plain) unsure(`${path} has a filter`);
    if (attr === "merge" && !plain && value !== "set" && !DRIVERS.has(value))
      unsure(`${path} names the merge driver ${value}`);
  }
};
