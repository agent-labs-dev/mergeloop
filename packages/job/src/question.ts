// The prompts that ask about one finding: `question_prompt` of `crates/resolver/src/lib.rs` and
// `verify_prompt` of `crates/resolver/src/vote.rs`, word for word. `test/prompts.test.ts` holds
// each to what the Rust renders.
import type { Review } from "@mergeloop/core";
import { whereIs } from "./review.ts";
import { DOES_NOT_HOLD, HOLDS, INTENDED, STANDS, WITHDRAWN } from "./verdicts.ts";

export interface QuestionRequest {
  readonly base: string;
  readonly prTitle: string;
  readonly finding: Review.Finding;
  readonly question: string;
  /** The author replies to a finding sent back to them, rather than a human asking about it. */
  readonly sentBack: boolean;
}

export interface VerifyRequest {
  readonly base: string;
  readonly prTitle: string;
  /** What the finding claims, as `claim` writes it. */
  readonly claim: string;
}

export const questionPrompt = (req: QuestionRequest): string => {
  const f = req.finding;
  const read = (what: string) =>
    `The PR's changes are \`git diff ${req.base}..HEAD\`. Read whatever code helps you ${what}: ` +
    "use `git log`, `git show`, `git diff`, and read files. Change nothing.\n\n";
  if (req.sentBack) {
    return (
      `You reviewed a pull request, ${req.prTitle}, and sent one finding back to its author to ` +
      "change. The author, or the agent that wrote the PR, replies instead of changing it.\n\n" +
      `Your finding, about ${whereIs(f)}: ${f.title}\n${f.finding}\n` +
      `The change you asked for: ${f.suggestion}\n\nTheir reply: ${req.question}\n\n` +
      read("judge the reply") +
      "Stay adversarial: the reply wants the finding gone, and you hold it to the code, not to " +
      "how sure it sounds. Answer in a short paragraph of plain text: what you found. Then end " +
      `with one line, alone: \`${WITHDRAWN}\` if the reply shows the finding was wrong or does ` +
      `not apply, \`${INTENDED}\` if it shows the code does what its author means it to and that ` +
      `does no harm, so either way it no longer holds the PR, else \`${STANDS}\`.`
    );
  }
  return (
    `You reviewed a pull request, ${req.prTitle}, and were not sure enough about one finding to ` +
    "decide it alone. A human reviewing it has a question for you.\n\n" +
    `Your finding, about ${whereIs(f)}: ${f.title}\n${f.finding}\n` +
    `What you could not tell: ${f.unsure}\n\nTheir question: ${req.question}\n\n` +
    read("answer") +
    "Answer in a short paragraph of plain text: what you found, and how sure you are. Say so if " +
    "the code cannot tell."
  );
};

export const verifyPrompt = (req: VerifyRequest): string =>
  `You are checking one finding of a code review of a pull request, ${req.prTitle}, before a ` +
  "merge queue merges it. You did not write the pull request or the review, and you do not see " +
  "how the reviewer got there: only what the finding claims.\n\n" +
  `The claim:\n${req.claim}\n\n` +
  `The pull request's changes are \`git diff ${req.base}..HEAD\`. Read the code the claim is ` +
  "about and what it rests on: the callers, how input reaches it, what checks or guards it, the " +
  "config it runs under. Use `git log`, `git show` and `git diff`, and read files. Change " +
  "nothing.\n\n" +
  "Hold the claim to the code, not to how sure it sounds. It holds only when the code as it is " +
  "lets what it describes happen: you can name the path. It does not hold when something the " +
  "claim missed stops it, such as a check, a caller that never passes such input, or a setting. " +
  "When the code cannot tell, it does not hold.\n\n" +
  "Answer in a short paragraph of plain text: what you found. Then end with one line, alone: " +
  `\`${HOLDS}\` or \`${DOES_NOT_HOLD}\`.`;
