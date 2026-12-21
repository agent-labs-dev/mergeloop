// A review: `job.rs`'s `review`, `reviewed_by`, `merged`, `check_findings` and what they call. A
// quick or standard review seats one reviewer, in the job's own checkout. The agent reads the PR
// and answers with its findings; the job backs them with what it saw itself (each finding's code,
// each change's evidence run on the head, a panel's votes on a change only the reviewer's word
// shows: `panel.ts`) and writes `review.json`. It returns no code.
//
// A deep review seats three reviewers, each fresh in a worktree of the head of its own (`bench.ts`),
// and merges what they found: one finding per issue, the first reviewer's summary.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Review, ReviewSettings, Spend, Trailers } from "@mergeloop/core";
import {
  type JobSpec,
  REVIEW_FILE,
  type ResolverSpec,
  ReviewOutput,
  type Task,
} from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { Resolution } from "./agent/claude.ts";
import { type Agent, agentOf } from "./agent/resolver.ts";
import * as Bench from "./bench.ts";
import { AgentOverTurns, AgentTimedOut, AgentUnavailable } from "./errors.ts";
import * as Evidence from "./evidence.ts";
import * as Excerpts from "./excerpts.ts";
import * as Git from "./git/git.ts";
import { verifyFindings } from "./panel.ts";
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

/** Extra turns per changed file when a review task carries no explicit `max_turns`. */
export const REVIEW_TURNS_PER_FILE = 3;

/**
 * How many files the PR changes, used to scale a review's turn budget when the caller did not pass
 * an explicit `max_turns`. A fixed budget cannot cover a diff of a thousand files.
 */
export const reviewReads = async (dir: string, spec: JobSpec) => {
  const base = await Git.mergeBase(dir, spec.trunk_sha, spec.head_sha);
  return (await Git.changedFiles(dir, base, spec.head_sha)).length;
};

/**
 * A review's turns: the task's, or the agent's and three for each file the PR changes. Read before
 * anything else the review does, as the Rust reads them. The Rust's sum saturates at a `u32`; this
 * one cannot overflow, and no run's turns come near either.
 */
export const reviewTurns = async (dir: string, spec: JobSpec, task: ReviewTask) =>
  Option.isSome(task.max_turns)
    ? task.max_turns.value
    : spec.resolver.max_turns + (await reviewReads(dir, spec)) * REVIEW_TURNS_PER_FILE;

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

/** One reviewer's run, and what it found or why not: no run for one that never ended in an answer. */
interface Reviewed {
  readonly run: Option.Option<Resolution>;
  readonly found: Result.Result<ReviewOutput, Error>;
}

/**
 * One reviewer's run in `workdir`, and what it found, with what it wrote for each change's evidence
 * taken from that checkout.
 */
const reviewedBy = async (
  agent: Agent,
  prompt: string,
  workdir: string,
  transcript: string,
  head: string,
): Promise<Reviewed> => {
  let run: Resolution;
  try {
    run = await agent.resolve(workdir, prompt, transcript);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return { run: Option.none(), found: Result.fail(new Error(`the agent failed: ${why}`)) };
  }
  const parsed = Reply.parseReview(run.outcome, run.text);
  if (Result.isFailure(parsed))
    return { run: Option.some(run), found: Result.fail(failure(parsed.failure)) };
  // A patch it cannot take fails the review as no review does: its run is spent all the same.
  try {
    const findings = await Evidence.takePatches(head, workdir, parsed.success.findings);
    return { run: Option.some(run), found: Result.succeed({ ...parsed.success, findings }) };
  } catch (e) {
    const why = e instanceof Error ? e : new Error(String(e));
    return { run: Option.some(run), found: Result.fail(why) };
  }
};

/**
 * The reviewers' findings, merged, most worth acting on first and numbered, with what each run
 * spent: the first reviewer's summary, and an error only when none found any.
 */
const merged = (
  resolver: ResolverSpec,
  ran: ReadonlyArray<Reviewed>,
  event: (kind: string, message: string) => void,
): ReviewOutput => {
  const reviews: Array<ReviewOutput> = [];
  let failed: Error | undefined;
  for (const { run, found } of ran) {
    if (Option.isSome(run)) {
      const spend: Spend.Spend = {
        task: "review",
        done: Result.isSuccess(found),
        files: "",
        turns: run.value.turns,
        costUsd: run.value.costUsd,
        model: Option.some(resolver.model),
        effort: Option.some(resolver.effort),
      };
      event(Spend.kind(spend), Spend.message(spend));
    }
    if (Result.isSuccess(found)) reviews.push(found.success);
    else failed ??= found.failure;
  }
  const first = reviews[0];
  if (first === undefined) throw failed ?? new Error("no reviewer ran");
  // One finding per issue gathers each reviewer's other places: held to the bound one reviewer's
  // reply is, where the Rust keeps them all.
  const findings = Review.mostFirst(
    Review.mergeReviews(reviews.map((r) => r.findings)),
    Reply.FINDINGS_MAX,
  ).map((f, i) => ({ ...f, id: `f${i + 1}`, also_at: f.also_at.slice(0, Reply.PLACES_MAX) }));
  return { summary: first.summary, findings };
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
  await mkdir(join(out, "transcripts"), { recursive: true });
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
  const agent = agentOf(resolver);
  const bench = { dir, head };
  const ran = await Bench.reviewers(bench, ReviewSettings.reviewers(task.depth), (workdir, name) =>
    reviewedBy(
      agent,
      prompt,
      workdir,
      join(out, "transcripts", `${name}-${head.slice(0, 12)}.jsonl`),
      head,
    ),
  );
  const found = merged(spec.resolver, ran, event);
  // `check_findings`: the code at each place, then each change's evidence run on the head.
  let findings = await Excerpts.withCode(dir, base, head, found.findings);
  findings = await Evidence.checkEvidence(head, dir, findings, event);
  findings = await verifyFindings(
    {
      bench,
      base,
      prTitle: spec.pr_title,
      depth: task.depth,
      agent,
      resolver: spec.resolver,
      transcripts: join(out, "transcripts"),
      event,
    },
    findings,
  );
  const output = Schema.encodeSync(ReviewOutput)({ summary: found.summary, findings });
  // As serde_json writes it, pretty.
  await writeFile(join(out, REVIEW_FILE), JSON.stringify(output, null, 2));
};
