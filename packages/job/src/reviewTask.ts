// A review by one reviewer: `job.rs`'s `review`, `reviewed_by`, `merged`, `check_findings` and what
// they call, for the depths that seat one reviewer in the job's own checkout. The agent reads the PR
// and answers with its findings; the job backs them with what it saw itself (each finding's code,
// each change's evidence run on the head) and writes `review.json`. It returns no code.
//
// Not yet here: the depth that seats three reviewers, and the panel of fresh agents that votes on a
// change only the reviewer's word shows. A review that needs either fails with a reason that says
// so, rather than writing a review without what the Rust's would hold.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Review, ReviewSettings, Spend, Trailers } from "@mergeloop/core";
import { type JobSpec, REVIEW_FILE, ReviewOutput, type Task } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { agentOf } from "./agent/resolver.ts";
import { AgentOverTurns, AgentTimedOut, AgentUnavailable } from "./errors.ts";
import * as Evidence from "./evidence.ts";
import * as Excerpts from "./excerpts.ts";
import * as Git from "./git/git.ts";
import * as Reply from "./reply.ts";
import { reviewPrompt, scopeOf } from "./review.ts";
import type { Verify } from "./verify.ts";

export interface ReviewJob {
  readonly spec: JobSpec;
  /** Its turns, from `reviewTurns`. */
  readonly maxTurns: number;
  readonly dir: string;
  readonly out: string;
  readonly checks: Verify;
  readonly event: (kind: string, message: string) => void;
}

type ReviewTask = Extract<Task, { readonly type: "review" }>;

/** What the review reads, and how hard it looks: `abc..def at deep: 3 reviewers`. */
export const reviewing = (base: string, head: string, depth: ReviewSettings.Depth): string => {
  const n = ReviewSettings.reviewers(depth);
  const looks = n === 1 ? "1 reviewer" : `${n} reviewers`;
  return `${base.slice(0, 12)}..${head.slice(0, 12)} at ${ReviewSettings.depthAsStr(depth)}: ${looks}`;
};

/** `at`, while `head` descends from it: a rebase replays the PR, and leaves it behind. */
const onHead = async (dir: string, head: string, at: Option.Option<string>) =>
  Option.isSome(at) && (await Git.isAncestor(dir, at.value, head)) ? at : Option.none<string>();

/**
 * `at`, while the PR's head descends from it on the same base: a rebase leaves it behind, and a
 * merge of the trunk moves the PR's base.
 */
const onBase = async (
  dir: string,
  trunk: string,
  head: string,
  base: string,
  at: Option.Option<string>,
) => {
  const on = await onHead(dir, head, at);
  if (Option.isNone(on)) return on;
  return (await Git.mergeBase(dir, trunk, on.value)) === base ? on : Option.none<string>();
};

/** `since`, the approved commit, once the author pushed on it: not every commit after it is the queue's. */
const pushedOn = async (
  dir: string,
  trunk: string,
  head: string,
  base: string,
  since: Option.Option<string>,
) => {
  const at = await onBase(dir, trunk, head, base, since);
  if (Option.isNone(at)) return at;
  const after = await Git.commitsWith(dir, at.value, head, []);
  const queue = await Git.commitsWith(dir, at.value, head, Trailers.AGENT_TRAILERS);
  return after.length > queue.length ? at : Option.none<string>();
};

/**
 * What the queue's agent committed since the approved head `since`: since the PR's `base` when a
 * rebase replayed the PR and left that head behind.
 */
const queueCommits = async (
  dir: string,
  head: string,
  base: string,
  since: Option.Option<string>,
) => {
  if (Option.isNone(since)) return [];
  const from = Option.getOrElse(await onHead(dir, head, since), () => base);
  return Git.commitsWith(dir, from, head, Trailers.AGENT_TRAILERS);
};

/**
 * The turns a review gets beyond `max_turns`: one for each file the PR changes, which it may
 * read. A fixed budget cannot cover a diff of a thousand files.
 */
export const reviewReads = async (dir: string, spec: JobSpec) => {
  const base = await Git.mergeBase(dir, spec.trunk_sha, spec.head_sha);
  return (await Git.changedFiles(dir, base, spec.head_sha)).length;
};

/**
 * A review's turns: the task's, or the agent's and one for each file the PR changes. Read before
 * anything else the review does, as the Rust reads them. The Rust's sum saturates at a `u32`; this
 * one cannot overflow, and no run's turns come near either.
 */
export const reviewTurns = async (dir: string, spec: JobSpec, task: ReviewTask) =>
  Option.isSome(task.max_turns)
    ? task.max_turns.value
    : spec.resolver.max_turns + (await reviewReads(dir, spec));

const failure = (e: Reply.ReviewError): Error => {
  switch (e._tag) {
    case "Unavailable":
      return new AgentUnavailable(e.why);
    case "TimedOut":
      return new AgentTimedOut(e.why);
    case "OverTurns":
      return new AgentOverTurns(e.why);
    case "Failed":
      return new Error(e.message);
  }
};

/** Has the agent review the PR, and writes what it found, each finding with its code. */
export const review = async (job: ReviewJob, task: ReviewTask): Promise<void> => {
  const { spec, dir, out, event } = job;
  const resolver = { ...spec.resolver, max_turns: job.maxTurns };
  const [trunk, head] = [spec.trunk_sha, spec.head_sha];
  const base = await Git.mergeBase(dir, trunk, head);
  const approved = await pushedOn(dir, trunk, head, base, task.since);
  const queue = await queueCommits(dir, head, base, task.since);
  const reviewed = await onBase(dir, trunk, head, base, task.reviewed);
  event("reviewing", reviewing(base, head, task.depth));
  if (ReviewSettings.reviewers(task.depth) !== 1)
    throw new Error(
      `a review of ${ReviewSettings.reviewers(task.depth)} reviewers is not part of this job program yet`,
    );
  const transcript = join(out, "transcripts", `review-${head.slice(0, 12)}.jsonl`);
  await mkdir(join(transcript, ".."), { recursive: true });
  const prompt = reviewPrompt({
    base,
    prTitle: spec.pr_title,
    prBody: spec.pr_body,
    trunk: spec.trunk,
    below: spec.base_ref,
    answered: task.answered,
    sentBack: task.sent_back,
    scope: scopeOf(approved, queue, reviewed),
    depth: task.depth,
    verify: job.checks,
  });
  const run = await agentOf(resolver)
    .resolve(dir, prompt, transcript)
    .catch((e: unknown) => {
      throw new Error(`the agent failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  const parsed = Reply.parseReview(run.outcome, run.text);
  let found: ReviewOutput | undefined;
  let failed: Error | undefined;
  if (Result.isSuccess(parsed)) {
    // A patch it cannot take fails the review as no review does: its run is spent all the same.
    try {
      const findings = await Evidence.takePatches(head, dir, parsed.success.findings);
      found = { ...parsed.success, findings };
    } catch (e) {
      failed = e instanceof Error ? e : new Error(String(e));
    }
  } else failed = failure(parsed.failure);
  // `merged`: what the run spent, however it ended.
  const spend: Spend.Spend = {
    task: "review",
    done: found !== undefined,
    files: "",
    turns: run.turns,
    costUsd: run.costUsd,
    model: Option.some(spec.resolver.model),
    effort: Option.some(spec.resolver.effort),
  };
  event(Spend.kind(spend), Spend.message(spend));
  if (found === undefined) throw failed ?? new Error("no reviewer ran");
  const merged = Review.mostFirst(Review.mergeReviews([found.findings]), Reply.FINDINGS_MAX).map(
    (f, i) => ({ ...f, id: `f${i + 1}` }),
  );
  // `check_findings`: the code at each place, then each change's evidence run on the head.
  let findings = await Excerpts.withCode(dir, base, head, merged);
  findings = await Evidence.checkEvidence(head, dir, findings, event);
  // `verify_findings`: what the reviewer wrote of votes counts for nothing.
  findings = findings.map((f) => ({ ...f, verified: Option.none() }));
  const wanted = findings.filter((f) => Review.wantsVotes(f, task.depth));
  if (wanted.length > 0)
    throw new Error(
      `${wanted.map((f) => f.id).join(", ")} want a panel's votes, which are not part of this job program yet`,
    );
  const output = Schema.encodeSync(ReviewOutput)({ summary: found.summary, findings });
  // As serde_json writes it, pretty.
  await writeFile(join(out, REVIEW_FILE), JSON.stringify(output, null, 2));
};
