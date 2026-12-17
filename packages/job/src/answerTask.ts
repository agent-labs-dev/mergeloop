// An answer to a question about one finding of the PR's review: `job.rs`'s `answer`. The agent
// reads the PR's head in the job's checkout, only reading where its CLI can be held to that (Claude
// Code's read-only tools; Codex runs as for any task, as the Rust's does), and its answer is
// written as `answer.md`: what it found, and for a reply to a finding sent back, the verdict its
// last line gives, which the review's requester reads. Nothing it leaves in the checkout reaches
// the result: an answer returns no code.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Review, Spend, Str } from "@mergeloop/core";
import { ANSWER_FILE, type JobSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import type { Resolution } from "./agent/claude.ts";
import { agentOf } from "./agent/resolver.ts";
import { AgentUnavailable } from "./errors.ts";
import * as Git from "./git/git.ts";
import { ANSWER_MAX } from "./handed.ts";
import { questionPrompt } from "./question.ts";

export interface AnswerJob {
  readonly spec: JobSpec;
  readonly dir: string;
  readonly out: string;
  readonly event: (kind: string, message: string) => void;
}

export interface Question {
  readonly finding: Review.Finding;
  readonly question: string;
  /** The finding went back to the author, and this is their reply, which it may withdraw on. */
  readonly sent_back: boolean;
}

/** Why a run ended in no answer, as the Rust's `answer` says it, or none for one that answered. */
const failure = (run: Resolution, done: boolean): Error | undefined => {
  const o = run.outcome;
  switch (o._tag) {
    case "Unavailable":
      return new AgentUnavailable(o.why);
    // All three are the job's failure, as the Rust's: an answer past its time is not run again.
    case "Failed":
    case "OverTurns":
    case "TimedOut":
      return new Error(`the agent failed: ${o.why}`);
    case "GaveUp":
      return new Error(`the agent gave up: ${o.why}`);
    case "Resolved":
      return done ? undefined : new Error("the agent answered nothing");
  }
};

/** What a cut answer ends with: a last line that is no verdict, so the cut cannot leave one. */
export const CUT = "\n\n(This answer was cut here: it was longer than its reader takes.)";

/**
 * The answer as its reader takes it, made so where it is made: no more than `ANSWER_MAX`
 * characters, and one that was longer ends with `CUT` inside that bound. Differs from the Rust on
 * purpose: it wrote the answer whole, which its reader then refused. A reply's verdict is its last
 * line, so a cut answer has none, whatever line the cut fell after: the finding stands.
 * (A NUL never reaches here: each agent's driver makes its text keepable.)
 */
export const kept = (text: string): string => {
  const chars = [...text];
  if (chars.length <= ANSWER_MAX) return text;
  return chars.slice(0, ANSWER_MAX - [...CUT].length).join("") + CUT;
};

/**
 * Whether `text` says nothing: Unicode white space, as the Rust trims it, and byte order marks,
 * which its reader counts as nothing too. Differs from the Rust on purpose, which wrote an answer
 * of BOMs as an answer, and its reader refused.
 */
const nothing = (text: string): boolean => Str.trim(text.replaceAll("\ufeff", "")) === "";

/** Has the agent answer the question about its finding, and writes the answer. */
export const answer = async (job: AnswerJob, q: Question): Promise<void> => {
  const { spec, dir, out } = job;
  const base = await Git.mergeBase(dir, spec.trunk_sha, spec.head_sha);
  const transcript = join(out, "transcripts", `question-${spec.head_sha.slice(0, 12)}.jsonl`);
  const prompt = questionPrompt({
    base,
    prTitle: spec.pr_title,
    finding: q.finding,
    question: q.question,
    sentBack: q.sent_back,
  });
  const run = await agentOf(spec.resolver)
    .question(dir, prompt, transcript)
    .catch((e: unknown) => {
      throw new Error(`the agent failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  const text = Str.trim(run.text);
  const done = run.outcome._tag === "Resolved" && !nothing(text);
  const spend: Spend.Spend = {
    task: "review",
    done,
    files: "",
    turns: run.turns,
    costUsd: run.costUsd,
    model: Option.some(spec.resolver.model),
    effort: Option.some(spec.resolver.effort),
  };
  job.event(Spend.kind(spend), Spend.message(spend));
  const failed = failure(run, done);
  if (failed !== undefined) throw failed;
  await writeFile(join(out, ANSWER_FILE), kept(text));
};
