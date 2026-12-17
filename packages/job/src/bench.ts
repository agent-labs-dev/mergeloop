// Where a panel's agents and a deep review's reviewers sit: `job.rs`'s `Bench`. Each seat is a
// worktree of the PR's head of its own, beside the job's checkout, made before any of the bench's
// agents starts and removed once all of them are done: no seat sees another's work, nor what an
// earlier agent left in the checkout.
//
// The seats of one bench, and benches that sit at once (a review's panels), share one repository:
// the job's checkout, whose administrative files under `.git/worktrees/` every `git worktree add`
// and `remove` writes. Here no two of those run at once on one checkout: each
// waits its turn in that checkout's one queue (`inTurn`), and the agents run at once only between
// the last add and the first remove. A seat's directory is `<checkout>.<label>-seat<n>`, and each
// bench at once has a label of its own (`review`, `verify<i>`), so no two seats share a directory
// or an entry under `.git/worktrees/`. The Rust runs every panel's adds and removes at once, on the
// one checkout.
//
// Differs from the Rust on purpose: every worktree a bench added is removed however it ends, a
// later add failing or an agent's run throwing among them, where the Rust leaves those it added when
// a later add fails.
import { resolve } from "node:path";
import * as Git from "./git/git.ts";

/** A checkout's seats: off `dir`, the job's checkout, each a worktree of `head`. */
export interface Bench {
  readonly dir: string;
  readonly head: string;
}

/** How a seat's worktree is made and removed: git's, but in a test. */
export interface Trees {
  readonly add: (repo: string, dir: string, rev: string) => Promise<void>;
  readonly remove: (repo: string, dir: string) => Promise<void>;
}

const GIT: Trees = { add: Git.addWorktree, remove: Git.removeWorktree };

/** The last call each checkout's queue holds, settled either way: what the next one waits for. */
const queues = new Map<string, Promise<void>>();

/**
 * Runs `f` once every call queued before it on `repo` has ended, however it ended. One queue per
 * checkout however its path is spelled: keyed by the path resolved.
 */
export const inTurn = <A>(repo: string, f: () => Promise<A>): Promise<A> => {
  const key = resolve(repo);
  const next = (queues.get(key) ?? Promise.resolve()).then(f);
  const tail = next.then(
    () => {},
    () => {},
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
};

/**
 * Runs `run` once per seat, all at once, each in a worktree of its own, and gives each run's answer
 * in seat order once all have ended. `label` names the seats' worktrees, so benches sitting at once
 * never share one. A failed add, or a run that throws, fails the bench, once every run has ended
 * and every worktree added is removed.
 */
export const seat = async <T>(
  bench: Bench,
  label: string,
  seats: number,
  run: (seat: number, workdir: string) => Promise<T>,
  trees: Trees = GIT,
): Promise<Array<T>> => {
  // Resolved once: a trailing slash would put the seats inside the checkout, not beside it.
  const dir = resolve(bench.dir);
  const added: Array<string> = [];
  let failed: { readonly e: unknown } | undefined;
  let ran: Array<T> = [];
  try {
    for (let s = 1; s <= seats; s++) {
      const tree = `${dir}.${label}-seat${s}`;
      await inTurn(dir, () => trees.add(dir, tree, bench.head));
      added.push(tree);
    }
    // Each run as a promise, one that throws before its first await among them: every run started
    // ends before any seat is removed.
    const settled = await Promise.allSettled(added.map(async (tree, i) => run(i + 1, tree)));
    for (const r of settled) if (r.status === "rejected") failed ??= { e: r.reason };
    ran = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  } catch (e) {
    failed ??= { e };
  }
  for (const tree of added) {
    try {
      await inTurn(dir, () => trees.remove(dir, tree));
    } catch (e) {
      failed ??= { e };
    }
  }
  if (failed !== undefined) throw failed.e;
  return ran;
};

/** Runs `n` reviewers: one in the job's own checkout, or each fresh in a seat of its own. */
export const reviewers = async <T>(
  bench: Bench,
  n: number,
  run: (workdir: string, name: string) => Promise<T>,
  trees: Trees = GIT,
): Promise<Array<T>> =>
  n === 1
    ? [await run(bench.dir, "review")]
    : seat(bench, "review", n, (s, tree) => run(tree, `review-${s}`), trees);
