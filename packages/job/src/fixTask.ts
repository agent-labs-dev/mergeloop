// A fix for a PR's failed checks: `job.rs`'s `fix` and `commit_fix`. The agent edits the PR's head
// in the job's checkout; the job checks what it left (HEAD where it was, something changed), runs
// the repo's verify commands, and commits the fix on top of the head as MergeLoop, with the subject
// the agent wrote, or one that names the checks, and a trailer naming the agent.
//
// The job does not judge which files a fix may change: the Publisher refuses a fix that changes
// CI's or the queue's config, and takes one that changes files outside the PR's, as the Rust's
// orchestrator does.
import { join } from "node:path";
import { type CheckFailure, Spend, Trailers } from "@mergeloop/core";
import type { JobSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import type { Resolution } from "./agent/claude.ts";
import { type Agent, agentOf } from "./agent/resolver.ts";
import { AgentTimedOut, AgentUnavailable } from "./errors.ts";
import * as Git from "./git/git.ts";
import { commitSubject, newFiles, newTitle } from "./markers.ts";
import { fixPrompt } from "./prompts.ts";
import type { Verify } from "./verify.ts";

/** The reason a fix fails when the agent gave up: then its own. */
export const GAVE_UP = "the agent gave up";
/** A fix whose agent proposes a new title for the PR fails with this, and the title, for the runner to set. */
export const RETITLED = "the agent proposes the title: ";

export interface FixJob {
  readonly spec: JobSpec;
  readonly dir: string;
  readonly out: string;
  readonly checks: Verify;
  readonly event: (kind: string, message: string) => void;
  /** Runs the repo's verify commands, which must pass after `what` the agent did. */
  readonly verify: (what: string) => Promise<void>;
}

/** Checks the agent's fix, and commits it with `subject`. */
const commitFix = async (job: FixJob, agent: Agent, run: Resolution, subject: string) => {
  const { spec, dir } = job;
  const o = run.outcome;
  switch (o._tag) {
    case "Resolved":
      break;
    case "GaveUp":
      throw new Error(`${GAVE_UP}: ${o.why}`);
    case "Failed":
    case "OverTurns":
      throw new Error(`the agent failed: ${o.why}`);
    case "TimedOut":
      throw new AgentTimedOut(o.why);
    case "Unavailable":
      throw new AgentUnavailable(o.why);
  }
  if ((await Git.revParse(dir, "HEAD")) !== spec.head_sha) throw new Error("the agent moved HEAD");
  // The checks run on what is committed, so a new file the agent forgot to name fails them.
  const added = newFiles(run.text);
  await Git.keepFix(dir, added);
  if (!(await Git.isDirty(dir))) throw new Error("the agent changed nothing");
  await job.verify("the fix");
  await Git.commit(dir, added, `${subject}\n\n${Trailers.FIXED_BY}, ${agent.name}`);
};

/** Has the agent fix the failed checks, and commits its fix on top of the PR head. */
export const fix = async (job: FixJob, failures: ReadonlyArray<CheckFailure>): Promise<void> => {
  const { spec, dir, out } = job;
  const transcript = join(out, "transcripts", `fix-${spec.head_sha.slice(0, 12)}.jsonl`);
  const agent = agentOf(spec.resolver);
  const prompt = fixPrompt({
    failures,
    prTitle: spec.pr_title,
    prBody: spec.pr_body,
    trunk: spec.trunk,
    verify: job.checks,
  });
  const run = await agent.resolve(dir, prompt, transcript).catch((e: unknown) => {
    throw new Error(`the agent failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  const title = run.outcome._tag === "Resolved" ? newTitle(run.text) : Option.none<string>();
  // A fix is done once it is committed: until then, any failure leaves it unfixed.
  let fixed: unknown;
  if (Option.isSome(title)) fixed = new Error(`${RETITLED}${title.value}`);
  else {
    const subject = Option.getOrElse(
      commitSubject(run.text),
      () => `Fix ${failures.map((f) => f.name).join(", ")}`,
    );
    try {
      await commitFix(job, agent, run, subject);
    } catch (e) {
      fixed = e;
    }
  }
  const spend: Spend.Spend = {
    task: "fix",
    done: fixed === undefined || Option.isSome(title),
    files: "",
    turns: run.turns,
    costUsd: run.costUsd,
    model: Option.some(spec.resolver.model),
    effort: Option.some(spec.resolver.effort),
  };
  job.event(Spend.kind(spend), Spend.message(spend));
  if (fixed !== undefined) throw fixed;
};
