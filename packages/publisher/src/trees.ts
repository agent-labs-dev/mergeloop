// The paths one commit's tree changes of another's, as `git diff-tree -r --raw --no-renames` lists
// them, found by reading the trees here, one object at a time, from one `git cat-file --batch`.
//
// Not `diff-tree` itself: it queues every changed path before it prints the first, so a tree of
// shared subtrees, a few objects that make millions of paths, has it walk them all, holding each,
// before a bound here could stop it. Read here, the walk goes down only into subtrees that differ,
// and each tree read and each path found is counted as it is: past `entries` (trees read and paths
// found together) or `bytes` (tree bytes read and path bytes found together), or its time, the
// walk stops, its git is killed, and it fails.
//
// What it reads has been through fsck (the job's bundle as it was fetched, the trunk and the PR as
// they were), so every tree is sorted, with no entry twice, and no entry's name is empty, `.`, `..`
// or holds a `/`: a path found is one only one tree entry's name can make.
//
// A path is the bytes git stores, decoded one to one: UTF-8, fatal (a name that is not UTF-8 is
// refused, `NotUtf8`), and keeping a leading U+FEFF, which a default decoder drops. Nothing
// normalises, folds case or rewrites a separator, so two paths are one string only when they are
// one in bytes, and a check can compare them as strings.
//
// A walk that fails, at any bound or for any error, stops its reader (`Objects.stop`), which no
// read takes after; the reader's owner closes it whatever the walk did.
import type { ChildProcess } from "node:child_process";
import { Budget, Group } from "@mergeloop/job";
import * as Option from "effect/Option";
import * as Git from "./git.ts";

/**
 * One path changed: its mode before and after, six digits each, `000000` for none, and the object
 * it holds after, `null` when the change deletes it.
 */
export interface Change {
  readonly path: string;
  readonly from: string;
  readonly to: string;
  readonly oid: string | null;
}

export const NONE = "000000";
/**
 * The longest path a walk goes down to, in bytes: Linux's `PATH_MAX`, so no checkout of a real
 * repository writes a longer one. A directory's level costs at least two bytes (a name and `/`),
 * so no walk goes deeper than half of it.
 */
export const PATH_MAX = 4096;
const TREE = "040000";

/** A walk past one of its bounds. */
export class Past extends Error {
  readonly bound: Budget.Bound;
  constructor(spent: Budget.Spent) {
    super(spent.message);
    this.bound = spent.bound;
  }
}

/** One `git cat-file --batch` on a repository, read one object at a time. */
export class Objects {
  readonly #child: ChildProcess;
  readonly #group: Option.Option<Group.Group>;
  #held: Array<Buffer> = [];
  #size = 0;
  #waiting: (() => void) | undefined;
  #ended = false;
  #failed: Error | undefined;

  constructor(repo: Git.Repo) {
    const { child, group } = Group.spawn("git", Git.argv(repo, ["cat-file", "--batch"]), {
      cwd: "/",
      env: Git.env(),
      stdin: "pipe",
    });
    this.#child = child;
    this.#group = group;
    if (Option.isSome(group)) Group.track(group.value);
    const wake = () => {
      const w = this.#waiting;
      this.#waiting = undefined;
      w?.();
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      this.#held.push(chunk);
      this.#size += chunk.length;
      wake();
    });
    child.stdout?.on("close", () => {
      this.#ended = true;
      wake();
    });
    child.stdin?.on("error", () => {});
    // What git says on stderr is not read: drained, so it never fills its pipe.
    child.stderr?.resume();
    child.on("error", (e) => {
      this.#failed = e;
      wake();
    });
  }

  /** Waits for git to print more, failing once it cannot, or once `budget`'s time is up. */
  async #more(budget: Budget.Budget): Promise<void> {
    if (this.#failed !== undefined) throw this.#failed;
    if (this.#ended) throw new Error("git cat-file ended before its answer");
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((done) => {
      this.#waiting = done;
      timer = setTimeout(done, Budget.msLeft(budget));
    });
    clearTimeout(timer);
    Budget.check(budget);
  }

  /** What git has printed, as one buffer. */
  #all(): Buffer {
    const all = this.#held.length === 1 ? (this.#held[0] as Buffer) : Buffer.concat(this.#held);
    this.#held = all.length === 0 ? [] : [all];
    return all;
  }

  /** Drops the first `n` bytes git printed, handing them over. */
  #drop(all: Buffer, n: number): Buffer {
    this.#held = n < all.length ? [Buffer.from(all.subarray(n))] : [];
    this.#size = all.length - n;
    return all.subarray(0, n);
  }

  /** The next `n` bytes git prints. */
  async #take(n: number, budget: Budget.Budget): Promise<Buffer> {
    while (this.#size < n) await this.#more(budget);
    return this.#drop(this.#all(), n);
  }

  /** The line git prints next, its newline dropped: at most `max` bytes of it. */
  async #line(max: number, budget: Budget.Budget): Promise<string> {
    for (;;) {
      const all = this.#all();
      const at = all.indexOf(10);
      if (at !== -1)
        return this.#drop(all, at + 1)
          .subarray(0, at)
          .toString("latin1");
      if (all.length > max) throw new Error("git cat-file printed a header past its length");
      await this.#more(budget);
    }
  }

  /**
   * The object `rev`: its id as git answered it, its type and its bytes, each spent from `budget`
   * before it is read. A read that fails, past a bound or not, stops it (`stop`).
   */
  async read(
    rev: string,
    budget: Budget.Budget,
  ): Promise<{ oid: string; type: string; data: Buffer }> {
    if (this.#failed !== undefined) throw this.#failed;
    try {
      Budget.check(budget);
      this.#child.stdin?.write(`${rev}\n`);
      const header = await this.#line(200, budget);
      const [oid = "", type = "", size = ""] = header.split(" ");
      if (type === "missing" || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(oid) || !/^\d+$/.test(size))
        throw new Error(`git cat-file: no object ${rev}: ${header}`);
      Budget.read(budget, Number(size));
      const data = await this.#take(Number(size) + 1, budget);
      return { oid, type, data: data.subarray(0, Number(size)) };
    } catch (e) {
      this.stop(e);
      throw e;
    }
  }

  /** Stops git after a failure: nothing more is read or held, and every later read fails. */
  stop(why: unknown) {
    const message = why instanceof Error ? why.message : String(why);
    this.#failed ??= new Error(`git cat-file was stopped after a failure: ${message}`);
    this.#held = [];
    this.#size = 0;
    this.#child.stdout?.destroy();
    this.#child.stdin?.destroy();
    if (Option.isSome(this.#group)) void Group.stop(this.#group.value);
  }

  /** Ends it, its group stopped. */
  async close(): Promise<void> {
    this.#child.stdin?.end();
    if (Option.isSome(this.#group)) {
      await Group.stop(this.#group.value);
      Group.untrack(this.#group.value);
    }
  }
}

interface Entry {
  readonly mode: string;
  readonly name: Buffer;
  readonly oid: string;
  /** How git orders it among its tree's entries: a tree's name as if it ended in `/`. */
  readonly key: Buffer;
}

const SLASH = Buffer.from("/");

const entriesOf = (tree: Buffer, oidBytes: number): Array<Entry> => {
  const out: Array<Entry> = [];
  let at = 0;
  while (at < tree.length) {
    const space = tree.indexOf(32, at);
    const nul = tree.indexOf(0, space);
    if (space === -1 || nul === -1 || nul + 1 + oidBytes > tree.length)
      throw new Error("a tree git could not have written");
    const mode = tree.subarray(at, space).toString("latin1").padStart(6, "0");
    const name = tree.subarray(space + 1, nul);
    const oid = tree.subarray(nul + 1, nul + 1 + oidBytes).toString("hex");
    out.push({ mode, name, oid, key: mode === TREE ? Buffer.concat([name, SLASH]) : name });
    at = nul + 1 + oidBytes;
  }
  return out;
};

/** One to one: refusing what is not UTF-8, and keeping a leading U+FEFF. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The tree of `rev`, a commit or a tree: its id as git answered it. */
const treeOf = async (objects: Objects, rev: string, budget: Budget.Budget) => {
  const o = await objects.read(rev, budget);
  if (o.type === "tree") return o.oid;
  const tree = /^tree ([0-9a-f]+)\n/.exec(o.data.toString("latin1"))?.[1];
  if (o.type !== "commit" || tree === undefined) throw new Error(`${rev} is no commit or tree`);
  return tree;
};

/**
 * Hands each path `to` changes of `from` (each a commit or a tree) to `each`, in git's order: a
 * submodule as one path; a path that turns from a file into a directory, or back, as the one
 * deleted and each of the other's added. Throws `Past` at the first bound passed, and whatever
 * `each` throws, having stopped `objects`.
 */
export const diff = async (
  objects: Objects,
  from: string,
  to: string,
  budget: Budget.Budget,
  each: (c: Change) => void,
): Promise<void> => {
  // The width of an id in a tree, from the id git answered with.
  let oidBytes = 0;
  // Each tree read once: a visit again counts as an entry, its bytes only the first time, so what
  // is kept is within the walk's bytes.
  const trees = new Map<string, Array<Entry>>();
  const read = async (oid: string | undefined) => {
    if (oid === undefined) return [];
    Budget.entry(budget);
    const known = trees.get(oid);
    if (known !== undefined) return known;
    const o = await objects.read(oid, budget);
    if (o.type !== "tree") throw new Error(`${oid} is no tree`);
    const entries = entriesOf(o.data, oidBytes);
    trees.set(oid, entries);
    return entries;
  };
  // The directories walked into, outermost first: one stack, its names each kept once, and a path
  // made only when one is found. Each step down is charged for the name it keeps.
  const dirs: Array<Buffer> = [];
  let held = 0;
  const found = (name: Buffer, before: string, after: string, oid: string | null) => {
    Budget.entry(budget);
    if (held + name.length > PATH_MAX) throw new TooLong();
    const path = Buffer.concat([...dirs, name]);
    Budget.read(budget, path.length);
    let text: string;
    try {
      text = utf8.decode(path);
    } catch {
      throw new NotUtf8();
    }
    each({ path: text, from: before, to: after, oid });
  };
  const walk = async (a: string | undefined, b: string | undefined) => {
    const [as, bs] = [await read(a), await read(b)];
    let i = 0;
    let j = 0;
    while (i < as.length || j < bs.length) {
      // Every entry is under the walk's time, the unchanged ones too.
      Budget.check(budget);
      const x = as[i];
      const y = bs[j];
      const order = x === undefined ? 1 : y === undefined ? -1 : Buffer.compare(x.key, y.key);
      const one = order <= 0 ? x : undefined;
      const two = order >= 0 ? y : undefined;
      if (one !== undefined) i++;
      if (two !== undefined) j++;
      if (one !== undefined && two !== undefined && one.mode === two.mode && one.oid === two.oid)
        continue;
      const entry = (one ?? two) as Entry;
      // Both are trees, or neither: a tree's key ends in `/`, so it never meets a file's.
      const down = (e: Entry | undefined) => (e?.mode === TREE ? e.oid : undefined);
      if (down(one) === undefined && down(two) === undefined) {
        found(entry.name, one?.mode ?? NONE, two?.mode ?? NONE, two?.oid ?? null);
        continue;
      }
      // Its name and `/`, as every path under it starts.
      const dir = entry.key;
      if (held + dir.length > PATH_MAX) throw new TooLong();
      Budget.read(budget, dir.length);
      dirs.push(dir);
      held += dir.length;
      try {
        await walk(down(one), down(two));
      } finally {
        dirs.pop();
        held -= dir.length;
      }
    }
  };
  try {
    const [a, b] = [await treeOf(objects, from, budget), await treeOf(objects, to, budget)];
    oidBytes = a.length / 2;
    await walk(a, b);
    Budget.check(budget);
  } catch (e) {
    objects.stop(e);
    if (e instanceof Budget.Spent) throw new Past(e);
    throw e;
  }
};

/** A path longer than `PATH_MAX` bytes, which no checkout could write. */
export class TooLong extends Error {
  constructor() {
    super(`the job's result has a path longer than ${PATH_MAX} bytes`);
  }
}

/** A path that is not UTF-8, which no check can name. */
export class NotUtf8 extends Error {
  constructor() {
    super("the job's result has a path that is not UTF-8");
  }
}
