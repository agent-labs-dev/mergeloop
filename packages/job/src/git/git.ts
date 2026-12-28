// The git a rebase job runs: the functions of `crates/git` it calls, each with the Rust's
// arguments, run by `run.ts`. What comes from the spec or the repository reaches git only through
// a guard of `arg.ts`, which the runner's type requires: as an operand git cannot read as an
// option, an exclusion or a negative refspec; as the value of an option the code names (an
// author, a message); or as data on stdin (`-F -`). What git prints is read as the Rust reads it:
// strict UTF-8, failing with the Rust's own words where it is not.
//
// Differs from the Rust on purpose: an argument it would pass on and git would misread is refused
// with an `argument` failure before any git runs.

import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Str } from "@mergeloop/core";
import {
  type Arg,
  exclusion,
  fixed,
  operand,
  option,
  path,
  type Refspec,
  range,
  refspec,
} from "./arg.ts";
import { COMMITTER, GitFailed, type Run, run } from "./run.ts";

export { refspec };

/** The longest a fetch may take: a first fetch of a large repository is slow; a dead connection is
 * dropped sooner, by TCP keepalive. */
export const FETCH_TIMEOUT_MS = 20 * 60_000;

export type RebaseStep =
  | { readonly _tag: "Done" }
  /** The rebase stopped: `commit` is the original commit that did not apply. */
  | { readonly _tag: "Conflict"; readonly commit: string; readonly files: ReadonlyArray<string> };

/**
 * `bytes` as UTF-8, as the Rust's `String::from_utf8` reads them: where they are not, an error
 * with its `Utf8Error`'s words.
 */
export const utf8 = (bytes: Uint8Array): string => {
  const at = (i: number) => bytes[i] as number;
  for (let i = 0; i < bytes.length; ) {
    const b = at(i);
    if (b < 0x80) {
      i++;
      continue;
    }
    // How long the character is, and the range its second byte must be in.
    const [width, lo, hi] =
      b >= 0xc2 && b <= 0xdf
        ? [2, 0x80, 0xbf]
        : b === 0xe0
          ? [3, 0xa0, 0xbf]
          : b === 0xed
            ? [3, 0x80, 0x9f]
            : b >= 0xe1 && b <= 0xef
              ? [3, 0x80, 0xbf]
              : b === 0xf0
                ? [4, 0x90, 0xbf]
                : b === 0xf4
                  ? [4, 0x80, 0x8f]
                  : b >= 0xf1 && b <= 0xf3
                    ? [4, 0x80, 0xbf]
                    : [1, 0, -1];
    for (let k = 1; k < width || width === 1; k++) {
      if (width === 1) throw new Error(`invalid utf-8 sequence of 1 bytes from index ${i}`);
      if (i + k >= bytes.length) throw new Error(`incomplete utf-8 byte sequence from index ${i}`);
      const c = at(i + k);
      if (k === 1 ? c < lo || c > hi : (c & 0xc0) !== 0x80)
        throw new Error(`invalid utf-8 sequence of ${k} bytes from index ${i}`);
    }
    i += width;
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
};

const git = (cwd: string, args: ReadonlyArray<Arg>, more: Partial<Run> = {}) =>
  run({ cwd, args, ...more });
const text = async (cwd: string, args: ReadonlyArray<Arg>, more: Partial<Run> = {}) =>
  utf8((await git(cwd, args, more)).stdout);
const ok = async (cwd: string, args: ReadonlyArray<Arg>, more: Partial<Run> = {}) =>
  (await git(cwd, args, { ...more, exitIsAnswer: true })).code === 0;

/** The paths a listing prints, read with `-z`: as they are, where git would quote a name. */
const paths = async (cwd: string, args: ReadonlyArray<Arg>) => {
  const out = (await git(cwd, [...args, ...fixed("-z")])).stdout;
  const all: Array<string> = [];
  for (let from = 0; from < out.length; ) {
    const end = out.indexOf(0, from);
    const to = end < 0 ? out.length : end;
    if (to > from) {
      try {
        all.push(utf8(out.subarray(from, to)));
      } catch (e) {
        throw new Error(`non-UTF-8 path: ${(e as Error).message}`);
      }
    }
    from = to + 1;
  }
  return all;
};

/** Makes MergeLoop the author of the commit, as it is the committer. */
const AS_MERGELOOP = { GIT_AUTHOR_NAME: COMMITTER.name, GIT_AUTHOR_EMAIL: COMMITTER.email };

/** A fresh repository at `dir` with `url` as `origin`. */
export const init = async (dir: string, url: string) => {
  const remote = operand(url);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  await git(dir, fixed("init", "-q"));
  await git(dir, [...fixed("remote", "add", "origin"), remote]);
};

/**
 * Fetches `refspecs` (each made by `refspec`) from `origin`. No token: the gate adds the fetch's
 * own on the way out. No `http.lowSpeedLimit`: while the server prepares a large pack, a quiet
 * fetch gets only its keepalive, 5 bytes every 5 seconds (`uploadpack.keepAlive`), which curl
 * rounds down to 0 bytes a second, so any limit cuts off a server still working. Git keeps TCP
 * keepalive on, which drops a dead connection in about 10 minutes; `timeoutMs` caps the rest.
 */
export const fetch = async (
  repo: string,
  refspecs: ReadonlyArray<Refspec>,
  timeoutMs = FETCH_TIMEOUT_MS,
) => {
  await git(repo, [...fixed("fetch", "-q", "--no-tags", "--force", "origin"), ...refspecs], {
    timeoutMs,
    what: "git fetch",
  });
};

export const revParse = async (wt: string, rev: string) =>
  Str.trim(await text(wt, [...fixed("rev-parse", "--verify"), operand(rev)]));

/**
 * A named limit, not a bound this program sets: what git reads of the objects and writes of the
 * working tree, here and in a fetch or a rebase, counts against no budget of the job's. One blob
 * at many paths makes a bundle of 2 KiB check out 500 MiB in under a second, and one more level of
 * trees makes it 10 GiB and past. What stops it is the container's disk, 20 GB, which fills in
 * under a minute at that rate and fails the git that writes past it, and the run's `TIMEOUT_MS`.
 */
export const checkoutDetached = async (repo: string, rev: string) => {
  await git(repo, [...fixed("checkout", "-q", "--detach"), operand(rev)]);
};

export const isAncestor = (wt: string, ancestor: string, of: string) =>
  ok(wt, [...fixed("merge-base", "--is-ancestor"), operand(ancestor), operand(of)]);

export const mergeBase = async (wt: string, a: string, b: string) =>
  Str.trim(await text(wt, [...fixed("merge-base"), operand(a), operand(b)]));

export const changedFiles = (wt: string, from: string, to: string) =>
  paths(wt, [...fixed("diff", "--name-only", "--no-renames"), operand(from), operand(to)]);

export const unmergedFiles = (wt: string) =>
  paths(wt, fixed("diff", "--name-only", "--diff-filter=U"));

/** Whether the worktree has changes to commit, untracked files included. */
export const isDirty = async (wt: string) =>
  Str.trim(await text(wt, fixed("status", "--porcelain"))) !== "";

/** The untracked files in the worktree that `.gitignore` does not ignore. */
export const untrackedFiles = (wt: string) =>
  paths(wt, fixed("ls-files", "--others", "--exclude-standard"));

/** Stages the untracked files `added`: NUL-separated on stdin and literal, never as arguments. */
const add = async (wt: string, added: ReadonlyArray<string>) => {
  if (added.length === 0) return;
  await git(wt, fixed("add", "--pathspec-from-file=-", "--pathspec-file-nul"), {
    input: added.join("\0"),
    ...LITERAL,
    what: "git add",
  });
};

/**
 * Deletes the new files a fix leaves but does not name, and tells the ones it names, where
 * `undefined` is an agent that does not say: `crates/git`'s `keep_fix`.
 */
export const keepFix = async (wt: string, answer: ReadonlyArray<string> | undefined) => {
  await git(wt, fixed("reset", "-q"));
  const left = await untrackedFiles(wt);
  if (answer === undefined) {
    if (left.length === 0) return left;
    const some = left.slice(0, 5).join(", ");
    throw new Error(`the agent left new files without saying which its fix needs: ${some}`);
  }
  const named = answer.map((f) => (f.startsWith("./") ? f.slice(2) : f));
  // A path ending in `/` is a repository the agent cloned.
  const isNew = (f: string) => left.includes(f) && !f.endsWith("/");
  const added = named.filter(isNew);
  if (added.length < named.length) {
    const tracked = await paths(wt, fixed("ls-files"));
    const deleted = await paths(wt, fixed("ls-files", "--deleted"));
    const lost = named.find((f) => !isNew(f) && (!tracked.includes(f) || deleted.includes(f)));
    if (lost !== undefined)
      throw new Error(`the agent names a new file that is not there to commit: ${lost}`);
  }
  await add(wt, added);
  await git(wt, fixed("clean", "-ffdq"));
  await git(wt, fixed("reset", "-q"));
  const after = await untrackedFiles(wt);
  // A deleted `.gitignore` may have been what kept git from ignoring it.
  const ignored = added.find((f) => !after.includes(f));
  if (ignored !== undefined)
    throw new Error(
      `git ignores a new file the agent names, once the files it does not name are gone: ${ignored}`,
    );
  // Git keeps a directory in place of a tracked file, and what a deleted `.gitignore` ignored.
  const kept = after.filter((f) => !added.includes(f));
  if (kept.length > 0)
    throw new Error(
      `the agent left new files its fix does not name: ${kept.slice(0, 5).join(", ")}`,
    );
  return added;
};

/**
 * Commits the changes to tracked files, and the untracked files in `added` still there, as
 * MergeLoop, with `message`: `crates/git`'s `commit`.
 */
export const commit = async (wt: string, added: ReadonlyArray<string>, message: string) => {
  await git(wt, fixed("reset", "-q"));
  const left = await untrackedFiles(wt);
  await add(
    wt,
    left.filter((f) => added.includes(f)),
  );
  await git(wt, fixed("add", "-u"));
  await git(
    wt,
    [
      ...fixed("commit", "-q"),
      ...option("--author", `${COMMITTER.name} <${COMMITTER.email}>`),
      ...fixed("-F", "-"),
    ],
    { input: message, what: "git commit" },
  );
};

export const commitMessage = async (wt: string, rev: string) =>
  Str.trimEnd(await text(wt, [...fixed("log", "-1", "--format=%B"), operand(rev)]));

/** `message` with `trailer`, as `git interpret-trailers` adds it, unless it is there already. */
export const addTrailer = async (wt: string, message: string, trailer: string) =>
  withTrailer(wt, message, option("--trailer", trailer));

const withTrailer = async (wt: string, message: string, trailer: readonly [Arg, Arg]) =>
  text(wt, [...fixed("interpret-trailers", "--if-exists", "addIfDifferent"), ...trailer], {
    // Without the newline, older git puts the trailer right under the subject.
    input: `${Str.trimEnd(message)}\n`,
    what: "git interpret-trailers",
  });

/** A list of strings as Rust's `{:?}` prints it. */
const debug = (xs: ReadonlyArray<string>) => `[${xs.map((x) => JSON.stringify(x)).join(", ")}]`;

const step = async (wt: string, succeeded: boolean): Promise<RebaseStep> => {
  const files = await unmergedFiles(wt);
  if (succeeded && files.length === 0) return { _tag: "Done" };
  if (!succeeded && files.length > 0)
    return { _tag: "Conflict", commit: await revParse(wt, "REBASE_HEAD"), files };
  throw new GitFailed(
    "git rebase",
    "exit",
    null,
    "",
    `git rebase stopped without a conflict (exit ok: ${succeeded}, unmerged: ${debug(files)})`,
  );
};

/** Rebases HEAD onto `onto`: the commits from `upstream`, or those not on `onto` without one. */
export const rebase = async (wt: string, onto: string, upstream?: string): Promise<RebaseStep> => {
  const args =
    upstream === undefined
      ? [...fixed("rebase", "-q"), operand(onto)]
      : [...fixed("rebase", "-q", "--onto"), operand(onto), operand(upstream)];
  return step(wt, await ok(wt, args));
};

export const rebaseAbort = async (wt: string) => {
  await git(wt, fixed("rebase", "--abort"));
};

/**
 * Commits the resolved conflict as the commit that did not apply, with its author and message,
 * plus `trailer`, and goes on with the next commit. A resolution that leaves nothing to commit
 * drops the commit, as git does one that applies empty. Only tracked files are staged.
 */
export const continueResolution = async (wt: string, trailer: string): Promise<RebaseStep> => {
  const added = option("--trailer", trailer);
  await git(wt, fixed("add", "-u"));
  const staged = !(await ok(wt, fixed("diff", "--cached", "--quiet", "HEAD")));
  if (staged) {
    const author = Str.trim(
      await text(wt, fixed("log", "-1", "--format=%an <%ae>", "REBASE_HEAD")),
    );
    const message = await withTrailer(
      wt,
      await text(wt, fixed("log", "-1", "--format=%B", "REBASE_HEAD")),
      added,
    );
    await git(wt, [...fixed("commit", "-q"), ...option("--author", author), ...fixed("-F", "-")], {
      input: message,
      what: "git commit",
    });
  }
  return step(
    wt,
    await ok(wt, staged ? fixed("rebase", "--continue") : fixed("rebase", "--skip"), {
      env: { GIT_EDITOR: "true" },
    }),
  );
};

/** Whether `base..head` holds a merge commit: the branch keeps up with its base by merging. */
export const hasMerges = async (wt: string, base: string, head: string) =>
  Str.trim(
    await text(wt, [...fixed("rev-list", "--merges", "-n1"), range(operand(base), operand(head))]),
  ) !== "";

/** Whether `a` and `b` merge with no conflict. Writes objects, and touches no worktree. */
export const mergesCleanly = async (wt: string, a: string, b: string) => {
  const r = await git(
    wt,
    [...fixed("merge-tree", "--write-tree", "--no-messages"), operand(a), operand(b)],
    {
      exitIsAnswer: true,
    },
  );
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new GitFailed(
    "git merge-tree",
    "exit",
    r.code,
    r.stderr,
    `git merge-tree: ${Str.trim(r.stderr)}`,
  );
};

/**
 * Merges `rev` into HEAD as a merge commit with `message`, by MergeLoop. The files it conflicts
 * in, left for `commitMerge`: none once it is committed.
 */
export const merge = async (wt: string, rev: string, message: string) => {
  const merged = await ok(
    wt,
    [...fixed("merge", "-q", "--no-ff", "--no-edit"), ...option("-m", message), operand(rev)],
    {
      env: AS_MERGELOOP,
    },
  );
  const files = await unmergedFiles(wt);
  if (merged === (files.length === 0)) return files;
  throw new GitFailed(
    "git merge",
    "exit",
    null,
    "",
    `git merge stopped without a conflict (exit ok: ${merged}, unmerged: ${debug(files)})`,
  );
};

/** Commits the resolved conflict of a stopped `merge`, with its message and `trailer`. */
export const commitMerge = async (wt: string, message: string, trailer: string) => {
  const added = option("--trailer", trailer);
  await git(wt, fixed("add", "-u"));
  await git(wt, fixed("commit", "-q", "--no-verify", "-F", "-"), {
    input: await withTrailer(wt, message, added),
    env: AS_MERGELOOP,
    what: "git commit",
  });
};

/** Writes the commits `exclude..rev` to `bundle`, under `refs/heads/result`. */
export const createBundle = async (repo: string, bundle: string, rev: string, exclude: string) => {
  const args = [
    ...fixed("bundle", "create", "-q"),
    operand(bundle),
    ...fixed("refs/heads/result"),
    exclusion(operand(exclude)),
  ];
  await git(repo, [...fixed("update-ref", "refs/heads/result"), operand(rev)]);
  await git(repo, args);
};

/** What git printed, as the Rust's `from_utf8_lossy` reads it, a NUL as U+FFFD. */
const lossy = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString("utf8")
    .replaceAll("\0", "\uFFFD");

/** Paths as they are: no character of a path from the repository or a reply is magic. */
const LITERAL = { env: { GIT_LITERAL_PATHSPECS: "1" } };

/** A text's lines that are not empty: the Rust's `lines`. */
const lines = (text: string) => text.split(/\r?\n/).filter((l) => l !== "");

/**
 * The commits `base..head`, each as `<short id> <subject>`, those of a message with a line that
 * starts with one of `trailers` alone when it names any.
 */
export const commitsWith = async (
  wt: string,
  base: string,
  head: string,
  trailers: ReadonlyArray<string>,
) =>
  lines(
    await text(wt, [
      ...fixed("log", "--format=%h %s"),
      ...trailers.flatMap((t) => option("--grep", `^${t}`)),
      range(operand(base), operand(head)),
    ]),
  );

/**
 * `file`'s changes from `from` to `to`, with three lines of context, as the Rust reads them: NUL
 * as U+FFFD, bytes not UTF-8 replaced. Its path is literal.
 */
export const diffFile = async (wt: string, from: string, to: string, file: string) =>
  lossy(
    (
      await git(
        wt,
        [
          ...fixed("diff", "--no-renames", "-U3"),
          operand(from),
          operand(to),
          ...fixed("--"),
          path(file),
        ],
        LITERAL,
      )
    ).stdout,
  );

/**
 * A file's text at `rev`, or `undefined` when it has no such file, or is binary: holds a NUL byte,
 * as git itself tells binary from text.
 */
export const showFile = async (wt: string, rev: string, file: string) => {
  let out: Uint8Array;
  try {
    out = (await git(wt, [...fixed("show"), operand(`${rev}:${file}`)])).stdout;
  } catch {
    return undefined;
  }
  return out.includes(0) ? undefined : lossy(out);
};

/**
 * What the worktree changed in `files` since `rev`, new files included, as a patch `apply` takes,
 * with no context lines. A file that is not there is left out; none there, no patch. Where it is
 * looked for is the Rust's `Path::join`: an absolute path is itself, which git then refuses as
 * outside the repository. Differs from the Rust on purpose: a path with a NUL is refused, where the
 * Rust finds no such file and leaves it out.
 */
export const patchOf = async (wt: string, rev: string, files: ReadonlyArray<string>) => {
  const paths = files.map((f) => ({ f, arg: path(f) }));
  const there = paths.filter(({ f }) => existsSync(isAbsolute(f) ? f : join(wt, f)));
  if (there.length === 0) return "";
  const named = [...fixed("--"), ...there.map(({ arg }) => arg)];
  await git(wt, [...fixed("add", "-A"), ...named], LITERAL);
  return text(
    wt,
    [...fixed("diff", "--cached", "--binary", "--no-renames", "-U0"), operand(rev), ...named],
    LITERAL,
  );
};

/**
 * The worktree back at `rev` as a fresh checkout has it, for whatever ran in it: every tracked file
 * as at `rev`; every submodule uninitialised, as a fresh clone leaves it, and the repository a
 * command cloned for it (`.git/modules`) gone; and nothing untracked, ignored files and a
 * repository a command made among them. What it does not put back is the repository's own git
 * directory (its config, hooks, refs) and anything outside the worktree. Differs from the Rust on
 * purpose: its `reset --hard` and `clean -fdx` leave an untracked repository and a submodule as a
 * command left them.
 */
export const resetTo = async (wt: string, rev: string) => {
  await git(wt, [...fixed("reset", "-q", "--hard"), operand(rev)]);
  await git(wt, fixed("submodule", "deinit", "-q", "-f", "--all"));
  const modules = Str.trim(await text(wt, fixed("rev-parse", "--git-path", "modules")));
  await rm(resolve(wt, modules), { recursive: true, force: true });
  await git(wt, fixed("clean", "-q", "-ffdx"));
};

/** Applies a patch from `patchOf` to the worktree. */
export const apply = async (wt: string, patch: string) => {
  await git(wt, fixed("apply", "--unidiff-zero", "--whitespace=nowarn", "-"), {
    input: patch,
    what: "git apply",
  });
};

/**
 * A worktree of `repo` at `dir`, detached at `rev`, any left at `dir` removed first: `crates/git`'s
 * `add_worktree`. It writes `repo`'s administrative files (`.git/worktrees/`): see `bench.ts` for
 * how calls on one repository are kept from running at once.
 */
export const addWorktree = async (repo: string, dir: string, rev: string) => {
  await removeWorktree(repo, dir).catch(() => {});
  await git(repo, [...fixed("worktree", "add", "-q", "--detach"), operand(dir), operand(rev)]);
};

/** Removes the worktree at `dir`, changes and all, and its entry in `repo`'s administrative files. */
export const removeWorktree = async (repo: string, dir: string) => {
  await git(repo, [...fixed("worktree", "remove", "--force"), operand(dir)]);
};
