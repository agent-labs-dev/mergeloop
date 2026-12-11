// The one way the job program runs git, as `crates/git`'s `Git::command` does: every git is given
// `-c core.hooksPath=/dev/null` before its arguments, so nothing a repository's writer left runs as
// MergeLoop; MergeLoop as its committer; and no prompt. Its arguments go to it as they are, never
// through a shell.
//
// It inherits only the job program's allowlisted environment (`agent/cli.ts`): never a
// `GIT_CONFIG_*` setting, an askpass program or a token. Nothing here takes a credential either:
// the gate adds the fetch's own on the way out.
//
// As the Rust's, git reads its configuration where git does: HOME's (empty in the JobBox) and the
// repository's, which a step that runs the repository's own code may have changed.
//
// Differs from the Rust on purpose: every git has a timeout and a bound on what it prints, which
// hold whatever it starts (`child.ts`); and a failure keeps the end of git's message, at most
// `STDERR_KEPT` bytes of whole characters with NUL as U+FFFD, where the Rust keeps all of it.
import { inherited } from "../agent/cli.ts";
import * as Child from "../child.ts";

/** MergeLoop, as the committer of every commit the job makes. */
export const COMMITTER = {
  name: "MergeLoop",
  email: "mergeloop@users.noreply.github.com",
} as const;

/** The longest a git other than a fetch may take: none of the job's should come near it. */
export const TIMEOUT_MS = 10 * 60_000;
/** The most a git may print: past it, it is cut off. */
export const OUTPUT_MAX = 16 * 1024 * 1024;
/** How much of what git printed on stderr a failure keeps: its end. */
export const STDERR_KEPT = 4_000;

export interface Run {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  /** What git reads on stdin: nothing, unless given. */
  readonly input?: string | Uint8Array;
  /** Added to its environment, after the rest. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly outputMax?: number;
  /** Its exit status is an answer the caller reads, not a failure. */
  readonly exitIsAnswer?: boolean;
}

export interface Ran {
  readonly code: number;
  readonly stdout: Buffer;
  /** Its end, made keepable. */
  readonly stderr: string;
}

export type Reason = "exit" | "timeout" | "output" | "spawn" | "signal";

/** A git that failed: why, and git's own message, cut and keepable. */
export class GitFailed extends Error {
  readonly command: string;
  readonly reason: Reason;
  readonly code: number | null;
  readonly stderr: string;
  /** What it left running once it was cut off or ended. */
  readonly left: Child.Left;
  constructor(
    command: string,
    reason: Reason,
    code: number | null,
    stderr: string,
    said: string,
    left: Child.Left = "none",
  ) {
    super(`${command}: ${said}${Child.leftSaid(left)}`);
    this.command = command;
    this.reason = reason;
    this.code = code;
    this.stderr = stderr;
    this.left = left;
  }
}

/** Runs `git` as the job program runs every git. */
export const run = async (
  r: Run,
  parent: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Ran> => {
  const command = `git ${r.args.join(" ")}`;
  const timeoutMs = r.timeoutMs ?? TIMEOUT_MS;
  const outputMax = r.outputMax ?? OUTPUT_MAX;
  const out: Array<Buffer> = [];
  let outBytes = 0;
  const err = Child.held(STDERR_KEPT);
  const ended = await Child.run({
    file: "git",
    args: ["-c", "core.hooksPath=/dev/null", ...r.args],
    cwd: r.cwd,
    env: {
      ...inherited(parent),
      GIT_COMMITTER_NAME: COMMITTER.name,
      GIT_COMMITTER_EMAIL: COMMITTER.email,
      GIT_TERMINAL_PROMPT: "0",
      ...r.env,
    },
    ...(r.input === undefined ? {} : { input: r.input }),
    timeoutMs,
    stdout: (chunk) => {
      outBytes += chunk.length;
      if (outBytes > outputMax) return false;
      out.push(chunk);
      return true;
    },
    stderr: err.add,
  });
  if (ended._tag === "Unstarted") throw new GitFailed(command, "spawn", null, "", ended.message);
  const stderr = err.text();
  if (ended._tag === "Cut")
    throw ended.why === "timeout"
      ? new GitFailed(
          command,
          "timeout",
          null,
          stderr,
          `no result after ${timeoutMs / 1_000}s`,
          ended.left,
        )
      : new GitFailed(
          command,
          "output",
          null,
          stderr,
          `said more than ${outputMax} bytes`,
          ended.left,
        );
  if (ended.signal !== null)
    throw new GitFailed(command, "signal", null, stderr, `killed by ${ended.signal}`, ended.left);
  if (ended.code !== 0 && r.exitIsAnswer !== true)
    throw new GitFailed(command, "exit", ended.code, stderr, stderr.trim(), ended.left);
  return { code: ended.code ?? 0, stdout: Buffer.concat(out), stderr };
};
