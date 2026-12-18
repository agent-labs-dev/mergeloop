// A rebase's replay, as the preparing phase tries it before any agent: the PR's commits put onto
// the commit it goes onto, in the object store alone, with no worktree, no hook and nothing of the
// repository's own configuration (`git.ts`).
//
// What it replays is what `git rebase <onto>` would (the Rust's job, `Git::rebase`): the PR's
// commits not already on `onto` by patch id, oldest first (`rev-list --reverse --cherry-pick
// --right-only --no-merges <onto>...<head>`). Each commit is merged onto the replay so far with
// its parent as the base (`merge-tree --write-tree --merge-base`), with `onto`'s attributes, as a
// rebase reads them (`--attr-source`). A commit that becomes empty is dropped, as a rebase drops
// it; one that was empty to begin with is kept, as a rebase keeps it. Each new commit keeps its
// author, name, mail and date, and its message; MergeLoop commits it, as the Rust's job does; it is
// not signed. Clean, the new head; already on `onto`, the PR's head as it is.
//
// Anything it cannot be sure of is a conflict for the JobBox, never "clean": a stack layer; an
// update that may merge, or must; a merge commit among the PR's; a submodule the PR changes; a
// `.gitattributes` in `onto` or the head that names a merge driver other than git's own three, or
// any filter; and any git that fails. Wrong in the clean direction is the one error it must not
// make.
import * as Git from "./git.ts";

/** Who commits a replay: the Rust's job's committer. */
export const COMMITTER = { name: "MergeLoop", email: "mergeloop@users.noreply.github.com" };

/** The merge drivers a `.gitattributes` may name: git's own, which run no program. */
const DRIVERS = new Set(["text", "binary", "union"]);

export interface Replay {
  readonly head: string;
  readonly onto: string;
  readonly upstream: string | null;
  readonly update: "rebase" | "merge" | "either";
}

export type Replayed =
  | { readonly _tag: "Clean"; readonly head: string; readonly replayed: number }
  | { readonly _tag: "Conflict"; readonly why: string };

const conflict = (why: string): Replayed => ({ _tag: "Conflict", why });

/** The replay of `r` in `repo`, which holds both its commits. */
export const replay = async (repo: Git.Repo, r: Replay): Promise<Replayed> => {
  try {
    return await attempt(repo, r);
  } catch (e) {
    return conflict(`git failed: ${e instanceof Error ? e.message.slice(0, 500) : String(e)}`);
  }
};

const ancestor = async (repo: Git.Repo, a: string, b: string) =>
  (await Git.run(repo, ["merge-base", "--is-ancestor", a, b], { exitIsAnswer: true })).code === 0;

const lines = (t: string) => (t === "" ? [] : t.split("\n"));

const attempt = async (repo: Git.Repo, r: Replay): Promise<Replayed> => {
  if (r.upstream !== null) return conflict("a stack layer");
  if (r.update === "merge") return conflict("an update that merges");
  const base = await Git.text(repo, ["merge-base", r.onto, r.head]);
  if (await ancestor(repo, r.onto, r.head)) {
    // Already on `onto`: a rebase leaves it as it is, merges and all.
    return { _tag: "Clean", head: r.head, replayed: 0 };
  }
  if ((await Git.text(repo, ["rev-list", "--merges", "-n1", `${base}..${r.head}`])) !== "")
    return conflict(r.update === "either" ? "an update that may merge" : "a merge commit");
  const changed = lines(
    await Git.text(repo, ["diff-tree", "-r", "--raw", "--no-renames", base, r.head]),
  ).map((l) => /^:(\d{6}) (\d{6}) \S+ \S+ \S+\t(.*)$/.exec(l));
  if (changed.some((m) => m === null || m[1] === "160000" || m[2] === "160000"))
    return conflict("a submodule");
  const paths = changed.map((m) => m?.[3] ?? "");
  for (const at of [r.onto, r.head]) {
    const why = await attributes(repo, at, paths);
    if (why !== undefined) return conflict(why);
  }
  const commits = lines(
    await Git.text(repo, [
      "rev-list",
      "--reverse",
      "--cherry-pick",
      "--right-only",
      "--no-merges",
      `${r.onto}...${r.head}`,
    ]),
  );
  let current = r.onto;
  let replayed = 0;
  for (const c of commits) {
    const merged = await Git.run(
      repo,
      [
        `--attr-source=${r.onto}`,
        "merge-tree",
        "--write-tree",
        "--no-messages",
        `--merge-base=${c}^`,
        current,
        c,
      ],
      { exitIsAnswer: true },
    );
    if (merged.code === 1) return conflict(`${c} conflicts`);
    if (merged.code !== 0) return conflict(`git merge-tree ended ${merged.code}`);
    const tree = merged.stdout.toString("utf8").split("\n")[0] ?? "";
    const was = await Git.text(repo, ["rev-parse", `${current}^{tree}`]);
    const empty =
      (await Git.text(repo, ["rev-parse", `${c}^{tree}`])) ===
      (await Git.text(repo, ["rev-parse", `${c}^^{tree}`]));
    // Become empty: dropped. Empty to begin with: kept, as a rebase keeps it.
    if (tree === was && !empty) continue;
    current = await commit(repo, c, tree, current);
    replayed++;
  }
  return { _tag: "Clean", head: current, replayed };
};

/** `c` again, as `tree` on `parent`: its author and message, MergeLoop's commit. */
const commit = async (repo: Git.Repo, c: string, tree: string, parent: string) => {
  const [name = "", email = "", date = ""] = (
    await Git.text(repo, ["show", "-s", "--format=%an%x00%ae%x00%aD", c])
  ).split("\0");
  const message = (await Git.run(repo, ["show", "-s", "--format=%B", c])).stdout;
  return Git.text(repo, ["commit-tree", tree, "-p", parent, "-F", "-"], {
    input: message,
    identity: { author: { name, email, date }, committer: COMMITTER },
  });
};

/**
 * Why `at`'s attributes make the replay of `paths` unsure: a merge driver not git's own, or a
 * filter, on any of them, as `at`'s `.gitattributes` say.
 */
const attributes = async (
  repo: Git.Repo,
  at: string,
  paths: ReadonlyArray<string>,
): Promise<string | undefined> => {
  if (paths.length === 0) return undefined;
  const out = (
    await Git.run(repo, [`--attr-source=${at}`, "check-attr", "-z", "--stdin", "merge", "filter"], {
      input: `${paths.join("\0")}\0`,
    })
  ).stdout.toString("utf8");
  const fields = out.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [path, attr, value] = [fields[i], fields[i + 1], fields[i + 2] ?? ""];
    const plain = value === "unspecified" || value === "unset";
    if (attr === "filter" && !plain) return `${path} has a filter`;
    if (attr === "merge" && !plain && value !== "set" && !DRIVERS.has(value))
      return `${path} names the merge driver ${value}`;
  }
  return undefined;
};
