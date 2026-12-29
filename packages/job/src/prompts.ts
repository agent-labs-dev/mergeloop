// The prompts of a rebase's conflict and of a fix, with the sections they share: `verify_section`,
// `checks_section`, `prompt` and `fix_prompt` of `crates/resolver/src/lib.rs`, word for word. The
// texts are the Rust's; `test/prompts.test.ts` holds every one to what the Rust renders.
import type { CheckFailure } from "@mergeloop/core";
import { Str } from "@mergeloop/core";
import { COMMIT, GIVE_UP, NEW_FILES, RETITLE } from "./markers.ts";
import { listed, type Verify } from "./verify.ts";

/** Where bringing the PR up to date stopped at its conflict. */
export type Stopped =
  /** A rebase, at the PR commit with this message, which did not apply. */
  | { readonly _tag: "Replay"; readonly commitMessage: string }
  /** A merge of the trunk into the PR. */
  | { readonly _tag: "Merge" };

export interface ResolveRequest {
  readonly conflictedFiles: ReadonlyArray<string>;
  readonly prTitle: string;
  readonly prBody: string;
  readonly stopped: Stopped;
  readonly trunk: string;
  readonly verify: Verify;
}

export interface FixRequest {
  readonly failures: ReadonlyArray<CheckFailure>;
  readonly prTitle: string;
  readonly prBody: string;
  readonly trunk: string;
  readonly verify: Verify;
}

/** The `verify` paragraph of a prompt: what a resolution or a fix must pass. */
export const verifySection = (verify: Verify, after: string): string => {
  switch (verify._tag) {
    case "Configured":
      return `After you ${after}, run these commands. They must pass:\n${listed(verify)}`;
    case "Ci":
      return (
        "This repo sets no verify commands, so its own CI is the check. " +
        `After you ${after}, run the command that covers what you changed; it must pass:\n${listed(verify)}`
      );
    case "None":
      return (
        "This repo sets no verify commands, and its CI runs nothing a checkout can run. " +
        `After you ${after}, run what the repo's tools let you, and say what you could not check.`
      );
  }
};

/** How a review learns to run the repo, to build its evidence on. */
export const checksSection = (verify: Verify): string => {
  const setup =
    "The checkout has git and common toolchains (Node with pnpm, Rust, Go, Python, Bun) but none " +
    "of the repo's dependencies. MergeLoop runs each `evidence` command again in a fresh " +
    "checkout, so make it install what it needs first, e.g. `pnpm install --frozen-lockfile && " +
    "pnpm vitest run src/retry.test.ts`.";
  switch (verify._tag) {
    case "None":
      return (
        "This repo declares no verify commands, and its CI runs nothing a checkout can run: " +
        `find how it runs its tests in its docs and its config. ${setup}`
      );
    case "Ci":
      return (
        "This repo declares no verify commands, so these are the checks its own CI runs, from " +
        "`.github/workflows/`. A command that fails on the PR because of what a finding says is " +
        `its \`evidence\`:\n${listed(verify)}\n\n${setup}`
      );
    case "Configured":
      return (
        "The repo declares these verify commands. Do not finish until all of these checks " +
        `pass:\n${listed(verify)}\n\n${setup}`
      );
  }
};

const FAST_CHECKS =
  "Before you finish, read the repository's contributor and agent instructions for fast " +
  "pre-push checks. Run those fast checks as well as the commands above, and run the focused " +
  "unit tests that cover the files you changed. Do not finish until all of these checks pass.";

/** The prompt of a conflict in a rebase or a merge of the trunk. */
export const resolvePrompt = (req: ResolveRequest): string => {
  const files = req.conflictedFiles.map((f) => `- ${f}`).join("\n");
  const verify = verifySection(req.verify, "resolve");
  const trunk = req.trunk;
  const stopped =
    req.stopped._tag === "Replay"
      ? "You are resolving a rebase conflict for a merge queue.\n\n" +
        `A pull request is being rebased onto \`${trunk}\`. One of its commits did not apply cleanly.\n\n` +
        `Pull request: ${req.prTitle}\n\n${req.prBody}\n\n` +
        `The commit that did not apply:\n\n${req.stopped.commitMessage}`
      : "You are resolving a merge conflict for a merge queue.\n\n" +
        `A pull request is being brought up to date by merging \`${trunk}\` into it, and the merge ` +
        `conflicts. \`MERGE_HEAD\` is \`${trunk}\`.\n\n` +
        `Pull request: ${req.prTitle}\n\n${req.prBody}`;
  return (
    `${stopped}\n\n` +
    `These files have conflict markers:\n${files}\n\n` +
    "Resolve the conflicts so that the result keeps the intent of the pull request AND the " +
    `changes that landed on \`${trunk}\`. Use \`git log\`, \`git show\` and \`git diff\` to ` +
    "understand both sides.\n\n" +
    "A generated file, such as a lockfile, a schema or a digest of one, is regenerated, not " +
    "merged: take either side to clear its conflict markers, then run the repo's generator. " +
    "`AGENTS.md`, `CLAUDE.md` and the repo's docs say how. You have a shell, and may install " +
    "what the generator needs.\n\n" +
    "Rules:\n" +
    "- Edit only the files listed above, and other files of the pull request that a generator " +
    "rewrites. MergeLoop rejects a result that changes any other file.\n" +
    "- Remove every conflict marker.\n" +
    "- Do not run git commands that change state (no add, commit, merge, rebase, reset, " +
    "checkout, stash).\n" +
    "- Do not refactor or improve unrelated code.\n\n" +
    `${verify}\n\n${FAST_CHECKS}\n\n` +
    "If you cannot resolve the conflict with confidence, stop and reply with one line: " +
    `\`${GIVE_UP} <the reason>\`. Do not guess.`
  );
};

/** The prompt of a fix for a PR's failed checks. */
export const fixPrompt = (req: FixRequest): string => {
  const failures = req.failures.map((f) => `## ${f.name}\n\n${Str.trim(f.details)}`).join("\n\n");
  const verify = verifySection(req.verify, "fix");
  const trunk = req.trunk;
  return (
    "You are fixing the failed CI checks of a pull request for a merge queue.\n\n" +
    `The pull request sits on top of \`${trunk}\`, and the checks that must pass before it merges failed.\n\n` +
    `Pull request: ${req.prTitle}\n\n${req.prBody}\n\n` +
    `What GitHub shows of the failures:\n\n${failures}\n\n` +
    "Find out why they fail, and change the code so that they pass. Use `git log`, `git show` " +
    `and \`git diff ${trunk}...HEAD\` to see what the pull request changes.\n\n` +
    "A commit cannot change the pull request's title. When all that fails is a check of that " +
    `title, change nothing, and reply with one line: \`${RETITLE} <the new title>\`. Keep what ` +
    "the title says, in the form that the failure and the repo's docs ask for.\n\n" +
    "Rules:\n" +
    "- Make the smallest change that fixes the failure, in the spirit of the pull request.\n" +
    "- Do not delete, skip or weaken tests or checks to make them pass.\n" +
    "- Do not edit `.github/`, `.mergeloop/` or `.mergepatrol/`: MergeLoop rejects the fix if " +
    "you do.\n" +
    "- If you leave new files that git does not ignore, say which ones the fix needs, all in one line of " +
    `your reply: \`${NEW_FILES} ["path/to/file"]\`, a JSON list of paths from the root of the repo, or ` +
    "`[]` for none. MergeLoop deletes the others before the checks run on the fix, and rejects the fix " +
    "without this line. Changes to files git tracks need no line.\n" +
    "- Download tools outside the checkout.\n" +
    "- Do not run git commands that change state (no add, commit, rebase, reset, checkout, " +
    "stash).\n" +
    "- Do not refactor or improve unrelated code.\n\n" +
    `${verify}\n\n${FAST_CHECKS}\n\n` +
    `MergeLoop commits your fix. End your reply with one line: \`${COMMIT} <the commit's ` +
    "subject>`. Write it in the form the repo's commit history and its commit hooks ask for, " +
    "such as a Conventional Commits type and scope when the repo uses them.\n\n" +
    "Give up rather than guess when the failure is not the pull request's to fix: a flaky " +
    "test, an outage, a missing secret, a failure that the logs do not explain, or a fix that " +
    "changes what the pull request means. Then stop and reply with one line: " +
    `\`${GIVE_UP} <the reason>\`.`
  );
};
