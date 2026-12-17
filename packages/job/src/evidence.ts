// A change's evidence, as the review job takes and runs it: `job.rs`'s `take_patches`,
// `runs_evidence`, `check_evidence` and `unsafe_file`. What the agent wrote to show a change (its
// test, most often) is taken from the checkout it reviewed in as a patch, and what it said the
// command did is dropped: its word counts for nothing. Then each change's command is run on the
// head alone, with only its patch applied, and what it printed is kept.
//
// Everything here comes from the agent's reply or the repository, both hostile. A file outside the
// repository, or one a fix may not change, is never written. Differs from the Rust on purpose: a
// patch past what a git may print (16 MiB) is not taken, and its evidence not run, where the Rust
// takes it whole.
import { type Review, Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Command from "./command.ts";
import * as Git from "./git/git.ts";
import { GitFailed } from "./git/run.ts";

/** The directories a fix may not change, as a path's first part. */
const PROTECTED = [".github", ".mergeloop", ".mergepatrol"];

/**
 * A file evidence may not write: one outside the repo, or one a fix may not change, which the fix
 * would have to commit. A path's parts are as Rust's `Path::components` reads them: a `.` is one
 * only at the start, and every `..` is one.
 */
export const unsafeFile = (files: ReadonlyArray<string>): string | undefined =>
  files.find((f) => {
    if (f.startsWith("/")) return true;
    const parts = f.split("/");
    if (parts[0] === ".") return true;
    const normal = parts.filter((p) => p !== "" && p !== ".");
    return normal.includes("..") || PROTECTED.includes(normal[0] ?? "");
  });

const runs = (f: Review.Finding) => f.lean === "change";

/**
 * Whether the job runs a finding's evidence: only a change's, with a command, none that writes a
 * file it may not, and none `takePatches` refused. It clears what the agent said the command
 * printed, so an output it leaves is its refusal.
 */
export const runsEvidence = (f: Review.Finding): boolean =>
  Option.match(f.evidence, {
    onNone: () => false,
    onSome: (e) =>
      runs(f) && Str.trim(e.command) !== "" && unsafeFile(e.files) === undefined && e.output === "",
  });

const withEvidence = (f: Review.Finding, e: Review.Evidence): Review.Finding => ({
  ...f,
  evidence: Option.some(e),
});

/**
 * Takes onto each change's evidence what the agent wrote for it in `tree`, the checkout it
 * reviewed in, and drops what the agent said the command did.
 */
export const takePatches = async (
  head: string,
  tree: string,
  findings: ReadonlyArray<Review.Finding>,
): Promise<Array<Review.Finding>> => {
  const out: Array<Review.Finding> = [];
  for (const f of findings) {
    if (Option.isNone(f.evidence)) {
      out.push(f);
      continue;
    }
    const e: Review.Evidence = { ...f.evidence.value, patch: "", output: "", failed: false };
    if (!runs(f) || Str.trim(e.command) === "") {
      out.push(withEvidence(f, e));
      continue;
    }
    const file = unsafeFile(e.files);
    if (file !== undefined) {
      out.push(
        withEvidence(f, { ...e, output: `MergeLoop does not run evidence that writes ${file}.` }),
      );
      continue;
    }
    try {
      out.push(withEvidence(f, { ...e, patch: await Git.patchOf(tree, head, e.files) }));
    } catch (err) {
      if (!(err instanceof GitFailed && err.reason === "output")) throw err;
      // Past what a git may print: not taken, and so not run.
      out.push(
        withEvidence(f, {
          ...e,
          output: "MergeLoop does not run evidence whose patch is past 16 MiB.",
        }),
      );
    }
  }
  return out;
};

/**
 * Runs each change's evidence on the head alone, with only the files `takePatches` took for it,
 * and keeps what that showed. The tree is left at the head.
 */
export const checkEvidence = async (
  head: string,
  dir: string,
  findings: ReadonlyArray<Review.Finding>,
  event: (kind: string, message: string) => void,
  timeoutMs = Command.VERIFY_TIMEOUT_MS,
): Promise<Array<Review.Finding>> => {
  const out: Array<Review.Finding> = [];
  for (const f of findings) {
    if (!runsEvidence(f) || Option.isNone(f.evidence)) {
      out.push(f);
      continue;
    }
    const e = f.evidence.value;
    await Git.resetTo(dir, head);
    if (e.patch !== "") {
      try {
        await Git.apply(dir, e.patch);
      } catch (err) {
        out.push(withEvidence(f, { ...e, output: (err as Error).message, patch: "" }));
        continue;
      }
    }
    event("evidence", `${f.id}: ${e.command}`);
    const ran = await Command.run(dir, e.command, timeoutMs);
    // A command that never ends may be stuck on the machine, not on the PR. One the shell could
    // not find or start never ran: the checkout lacks a tool, the PR is not to blame.
    out.push(
      withEvidence(f, {
        ...e,
        failed: !ran.passed && !ran.timedOut && !ran.notRun,
        output: ran.tail,
      }),
    );
  }
  await Git.resetTo(dir, head);
  return out;
};
