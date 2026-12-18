// How the Publisher runs git. Its input is a job's bundle, which anyone who can shape the job's work
// can shape, so every git runs hardened the same way, and every byte it prints is read within a
// bound:
//
// - its environment is built here, whole: `PATH` and `HOME` from the Publisher's own, no system or
//   global configuration (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`), no prompt;
// - before its arguments, an explicit `--git-dir` (git never looks for a repository) and the
//   settings in `SETTINGS`: no hook, no attributes file of the home's, no fsmonitor, no `ext::`
//   or `file://` transport, no submodule recursion, no credential helper, and every object a
//   fetch takes checked by fsck, at the severities `fetch.fsck.*` sets. Git applies those on a
//   fetch over its own transport. Git 2.47 does not apply them to a fetch from a bundle, so a
//   bundle is never fetched: its import runs `index-pack` with them itself (`bundle.ts`, `FSCK`);
// - a repository is bare, made with no template, and its own config is written here, read-only.
//
// Every git runs in a process group of its own, with a budget (`Budget`, from `@mergeloop/job`) of
// time, of bytes read from its output, and, for a listing, of entries; past any of them its group
// is killed and the call fails. A listing is read entry by entry as it comes (`stream`): nothing
// holds a whole listing.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Budget, Child } from "@mergeloop/job";

/** Each `-c` every git runs with, as git reads it. */
export const SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.attributesFile", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["protocol.ext.allow", "never"],
  ["submodule.recurse", "false"],
  ["credential.helper", ""],
  ["transfer.fsckObjects", "true"],
  ["fetch.fsckObjects", "true"],
  ["fetch.fsck.badFilemode", "error"],
  ["protocol.file.allow", "never"],
];

/** The severities `fetch.fsck.*` sets, as `index-pack --strict=` takes them. */
export const FSCK = SETTINGS.filter(([k]) => k.startsWith("fetch.fsck."))
  .map(([k, v]) => `${k.slice("fetch.fsck.".length)}=${v}`)
  .join(",");

/** What every git's environment holds besides `PATH` and `HOME`. */
export const ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

/** The longest a git may take, and the most it may print, unless its call says otherwise. */
export const TIMEOUT_MS = 10 * 60_000;
export const OUTPUT_MAX = 1024 * 1024;
/** How much of what git printed on stderr a failure keeps: its end. */
export const STDERR_KEPT = 4_000;

/** A bare repository, named by its git dir. */
export interface Repo {
  readonly gitDir: string;
}

export interface Call {
  /** What git reads on stdin: nothing, unless given. */
  readonly input?: string | Uint8Array;
  readonly ms?: number;
  readonly bytes?: number;
  /** Its exit status is an answer the caller reads, not a failure. */
  readonly exitIsAnswer?: boolean;
  /** Who a commit it writes is by, and who commits it: the only addition to its environment. */
  readonly identity?: Identity;
}

/** A commit's author, as it was, and its committer. */
export interface Identity {
  readonly author: { readonly name: string; readonly email: string; readonly date: string };
  readonly committer: { readonly name: string; readonly email: string };
}

/** A git that failed: by its exit, or past a bound of its call. */
export class GitFailed extends Error {
  readonly command: string;
  /** The bound it went past, if that is why. */
  readonly bound: Budget.Bound | undefined;
  readonly code: number | null;
  readonly stderr: string;
  constructor(
    command: string,
    message: string,
    o: { bound?: Budget.Bound; code?: number | null; stderr?: string } = {},
  ) {
    super(message);
    this.command = command;
    this.bound = o.bound;
    this.code = o.code ?? null;
    this.stderr = o.stderr ?? "";
  }
}

/** The arguments every git is given before the call's own. */
export const argv = (repo: Repo, args: ReadonlyArray<string>) => [
  `--git-dir=${repo.gitDir}`,
  ...SETTINGS.flatMap(([k, v]) => ["-c", `${k}=${v}`]),
  ...args,
];

/** Its whole environment: nothing else of the Publisher's reaches it. */
export const env = (parent: Readonly<Record<string, string | undefined>> = process.env) => ({
  PATH: parent.PATH ?? "/usr/bin:/bin",
  HOME: parent.HOME ?? "/nonexistent",
  ...ENV,
});

/**
 * Runs git on `repo`, handing each stdout chunk to `take` within `budget`. Fails past the budget, or
 * on an exit other than 0 unless the call reads it.
 */
const spawn = async (
  repo: Repo,
  args: ReadonlyArray<string>,
  call: Call,
  budget: Budget.Budget,
  take: (chunk: Buffer) => void,
): Promise<number> => {
  const command = `git ${args.join(" ")}`;
  const err = Child.held(STDERR_KEPT);
  const ended = await Child.run({
    file: "git",
    args: argv(repo, args),
    // Not the repository: git finds it by `--git-dir` alone.
    cwd: "/",
    env: {
      ...env(),
      ...(call.identity === undefined
        ? {}
        : {
            GIT_AUTHOR_NAME: call.identity.author.name,
            GIT_AUTHOR_EMAIL: call.identity.author.email,
            GIT_AUTHOR_DATE: call.identity.author.date,
            GIT_COMMITTER_NAME: call.identity.committer.name,
            GIT_COMMITTER_EMAIL: call.identity.committer.email,
          }),
    },
    ...(call.input === undefined ? {} : { input: call.input }),
    budget,
    stdout: take,
    stderr: (chunk) => err.add(chunk),
  });
  const stderr = err.text();
  if (ended._tag === "Unstarted")
    throw new GitFailed(command, `${command}: spawn: ${ended.message}`);
  const bound = Budget.past(budget);
  if (ended._tag === "Cut" || bound !== undefined) {
    const b = bound ?? (ended._tag === "Cut" && ended.why === "timeout" ? "time" : "bytes");
    throw new GitFailed(command, new Budget.Spent(budget, b).message, { bound: b, stderr });
  }
  if (ended.signal !== null)
    throw new GitFailed(command, `${command}: killed by ${ended.signal}`, { stderr });
  if (ended.code !== 0 && call.exitIsAnswer !== true)
    throw new GitFailed(command, `${command}: ${stderr.trim()}`, { code: ended.code, stderr });
  return ended.code ?? 0;
};

const budgetOf = (args: ReadonlyArray<string>, call: Call, entries: number) =>
  Budget.of(`git ${args.join(" ")}`, {
    bytes: call.bytes ?? OUTPUT_MAX,
    entries,
    ms: call.ms ?? TIMEOUT_MS,
  });

/** Runs git: its exit status and its stdout, which may be no more than the call's bytes. */
export const run = async (
  repo: Repo,
  args: ReadonlyArray<string>,
  call: Call = {},
): Promise<{ readonly code: number; readonly stdout: Buffer }> => {
  const out: Array<Buffer> = [];
  const code = await spawn(repo, args, call, budgetOf(args, call, 0), (c) => out.push(c));
  return { code, stdout: Buffer.concat(out) };
};

/** Runs git, its stdout as text, trimmed. */
export const text = async (repo: Repo, args: ReadonlyArray<string>, call: Call = {}) =>
  (await run(repo, args, call)).stdout.toString("utf8").trim();

/**
 * Runs a git that lists, handing each entry (its output cut at `sep`) to `each` as it comes. Past
 * `entries` entries, or the call's bytes, its group is killed and the call fails, naming the bound;
 * so does an entry `each` throws on, with what it threw.
 */
export const stream = async (
  repo: Repo,
  args: ReadonlyArray<string>,
  call: Call & { readonly entries: number; readonly sep: "\0" | "\n" },
  each: (entry: Buffer) => void,
): Promise<number> => {
  const budget = budgetOf(args, call, call.entries);
  const sep = call.sep === "\0" ? 0 : 10;
  /** The parts of an entry not yet ended: each a copy, so no chunk is held for it. */
  let held: Array<Buffer> = [];
  let thrown: { readonly e: unknown } | undefined;
  const one = (entry: Buffer) => {
    if (thrown !== undefined || Budget.past(budget) !== undefined) return;
    budget.entries += 1;
    if (Budget.past(budget) !== undefined) return;
    try {
      each(entry);
    } catch (e) {
      thrown = { e };
      // Spent, so the next read cuts it.
      budget.entries = budget.bounds.entries + 1;
    }
  };
  const ended = (last: Buffer) => {
    const entry = held.length === 0 ? last : Buffer.concat([...held, last]);
    held = [];
    one(entry);
  };
  let code: number;
  try {
    code = await spawn(repo, args, call, budget, (chunk) => {
      let from = 0;
      for (let at = chunk.indexOf(sep); at !== -1; at = chunk.indexOf(sep, from)) {
        ended(chunk.subarray(from, at));
        from = at + 1;
        // Past a bound, or refused: the rest of the chunk is not read, and `Child` cuts git now.
        if (thrown !== undefined || Budget.past(budget) !== undefined) return;
      }
      if (from < chunk.length) held.push(Buffer.from(chunk.subarray(from)));
    });
  } catch (e) {
    if (thrown !== undefined) throw thrown.e;
    throw e;
  }
  if (held.length > 0) ended(Buffer.alloc(0));
  if (thrown !== undefined) throw thrown.e;
  const bound = Budget.past(budget);
  if (bound !== undefined)
    throw new GitFailed(`git ${args.join(" ")}`, new Budget.Spent(budget, bound).message, {
      bound,
    });
  return code;
};

/** The config every repository has: written here, read-only to the Publisher. */
const CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n";

/** A fresh bare repository at `gitDir`: no template, so no hook or other file but git's own. */
export const init = async (gitDir: string): Promise<Repo> => {
  mkdirSync(gitDir, { recursive: true });
  const repo = { gitDir };
  await run(repo, ["init", "-q", "--bare", "--template=", gitDir]);
  const config = join(gitDir, "config");
  chmodSync(config, 0o644);
  writeFileSync(config, CONFIG);
  chmodSync(config, 0o444);
  return repo;
};
