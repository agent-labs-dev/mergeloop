// The queue's loop as steps: `tick`, `read_repo`, `tick_lane`, `sync_lane` and `run_job` of
// `crates/mergepatrol/src/queue.rs`, one pass of `run_job`'s loop a step. Where the Rust sleeps,
// a step saves what it waits for in the lane's run and sets a wakeup. Its writes go through a
// `Pending`, committed at the step's end; its comments go out after the commit, in order.
//
// The lanes are independent: each trunk runs one job of its own, whatever the others do, and in a
// tick each trunk commits apart, so one trunk's failure keeps no other back. The Rust ran one job
// a repo because its lanes shared a git cache on disk, which a Durable Object has not.
//
// Who is in the queue is the Rust's to say: GitHub's labels, read fresh at each read of the repo.
// Every open PR with the trigger label is in, whatever else it carries, but one the queue saw
// merged within `MERGED_FOR`, as a read may lag a merge: nothing reads that PR's labels. The queue
// writes its labels where the Rust does, before the step commits as the Rust's before it saves: an
// ejection's, a merge's clean-up, a cancel's, a re-queue's. A write GitHub refuses fails the step,
// which commits nothing, and its lane tries the step again at its next poll from what the last
// step committed (`LabelsRefused`): what the job found is kept, and the step decides again from
// GitHub as it is then. A re-queue's read or write GitHub fails skips its PR for that tick. A head
// a decision is made on is read as Rust's `pr_head` reads it. GitHub's rate limit is the repo's.
//
// Until rewrite/ts-queue-13-stacks, a stack fails its trunk's tick at its join (`NotPorted`),
// and so does a PR from a fork until rewrite/ts-queue-15-forks: neither is queued nor merged.
//
// Where it differs from the Rust otherwise: comments go out after the commit, a merge's after its
// labels; the body names the closed issues before the merge as the Rust's, and a merged PR loses
// its failed label too; an ejection's failed label goes on before any trigger label comes off; an
// ejection decided without a read of the PR reads it first; a cancel writes no label a PR lacks; a
// re-queue judges the branch's head; the re-queue reads `REQUEUE_CHUNK` failed PRs a tick. Differs
// from the Rust on purpose: a merge asked again after a refused method is screened again; a trigger
// named as a retry mark is a config error, and a retry mark's name is refused in any case. And: one
// screening for every ask of a merge; a merge only into the trunk it was queued for, the review
// gate asked again before an ask again; the screening's read of the PRs the last request before the
// merge.
import { Hold, type RepoName } from "@mergeloop/core";
import type { GitHub, GitHubError } from "@mergeloop/github";
import { QueueStore, type RepoStore, type StoreError } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { META, metaNumber } from "./Meta.ts";
import type { LaneRun } from "./Run.ts";
import type { Sandbox, SandboxError } from "./Sandbox.ts";
import {
  type Analytics,
  type Billing,
  type Builders,
  type Flakes,
  NotPorted,
  type Prep,
  type QueueConfig,
  type RepoStatus,
  type ReviewGate,
  type Workspace,
} from "./Seams.ts";
import type { Pending } from "./Step.ts";

export const CHECKS_POLL = Duration.seconds(15);
/** With no required checks, how long after a publish its checks may first count as green. */
export const NO_CHECKS_GRACE = Duration.seconds(120);
/** How long a PR's job may keep failing on errors outside it before the PR is ejected. */
export const JOB_ERRORS_FOR = Duration.minutes(30);
/**
 * What a fork PR may spend of the queue for one labelling: its jobs started and its rebases, one
 * each, however each job ended (a refused push, a draft, edits switched off, a retarget, a close
 * and reopen each run it again). The start or rebase that would pass it ejects the fork instead.
 * A job that fails outside it, on the trunk's clock, gives its spend back. A clean run spends 2.
 */
export const FORK_SPEND = 16;
/** How often to ask GitHub how a pending merge went: the Rust's poll inside `merge`. */
export const MERGE_STATUS_POLL = Duration.seconds(2);
/**
 * How long GitHub's asynchronous merge may stay pending: then the job fails. Differs from the Rust
 * on purpose: the wait is bounded.
 */
export const MERGE_PENDING_FOR = Duration.minutes(30);
/** The least time between two ticks a webhook starts: Rust's `TICK_GAP`. */
export const TICK_GAP = Duration.seconds(10);
/** What a tick keeps of finished jobs and of failures: a day. */
export const KEEP_FOR = Duration.days(1);
/** How long a PR's status comment id is kept after it left the queue: a week. */
export const KEEP_STATUS_FOR = Duration.days(7);
/** How many failed PRs with new heads a tick reads, at most: the rest wait for the next. */
export const REQUEUE_CHUNK = 10;
/**
 * How long the queue remembers a PR it saw merged: a read that still shows it open meanwhile takes
 * it in no lane. GitHub's replicas lag a merge by seconds, longer in an incident; a merged PR
 * never reopens, so a long memory costs nothing.
 */
export const MERGED_FOR = Duration.days(1);
/**
 * How long a fork PR may wait for its pin, the labeled webhook's head, or for its pull ref to show
 * it: Rust's `PIN_WAIT`. The wait's start is stored, so an eviction does not restart it.
 */
export const PIN_WAIT = Duration.minutes(5);
/** How long a fork's pull ref may take to show the queue's push to the fork: Rust's `PULL_REF_WAIT`. */
export const PULL_REF_WAIT = Duration.seconds(30);
/** How many PRs a sync lets leave the queue, at most: each costs reads of GitHub. */
export const DEQUEUE_CHUNK = 10;

const ms = Duration.toMillis;

/** A failure the Rust raises with `context` or `bail!`: it ends the step, as it ends the tick. */
export class QueueFailed extends Schema.TaggedError<QueueFailed>()("QueueFailed", {
  reason: Schema.String,
}) {}

/** A sandbox job failed, as the Rust's `Sandbox` methods fail with an error. */
export class JobFailed extends Schema.TaggedError<JobFailed>()("JobFailed", {
  reason: Schema.String,
  /** The model provider would not run the agent: Rust's `AgentUnavailable`. */
  agentUnavailable: Schema.NullOr(Schema.String),
}) {}

/**
 * GitHub's merge was still pending at `MERGE_PENDING_FOR`, and `mergedAs` answered that it had
 * not landed: the one failure that lets a merge's intent go.
 */
export class MergeTimedOut extends Schema.TaggedError<MergeTimedOut>()("MergeTimedOut", {
  top: Schema.Number,
}) {}

/**
 * GitHub refused a membership label a step writes before it commits. The step commits nothing,
 * and its lane tries it again at its next poll from what the last step committed, as the Rust's
 * tick that failed is tried again at the next: see `laneFailed`.
 */
export class LabelsRefused extends Schema.TaggedError<LabelsRefused>()("LabelsRefused", {
  reason: Schema.String,
}) {}

export type LoopError =
  | GitHubError
  | LabelsRefused
  | StoreError
  | NotPorted
  | QueueFailed
  | MergeTimedOut
  | JobFailed
  | SandboxError;

export type LoopEnv =
  | GitHub
  | RepoStore
  | QueueStore
  | Workspace
  | RepoStatus
  | Billing
  | ReviewGate
  | Prep
  | Flakes
  | Builders
  | QueueConfig
  | Sandbox
  | Analytics;

/** Why a failure ends a job: Rust's `format!("{e:#}")`. */
export const describe = (e: LoopError): string => {
  switch (e._tag) {
    case "GitHubFailed":
      return e.reason;
    case "GitHubNotFound":
      return `not found: ${e.what}`;
    case "GitHubRateLimited":
      return "GitHub's API rate limit is used up";
    case "StoreError":
      return e.message;
    case "NotPorted":
      return e.message;
    case "QueueFailed":
      return e.reason;
    case "LabelsRefused":
      return `GitHub refused a label: ${e.reason}`;
    case "MergeTimedOut":
      return `GitHub's merge of #${e.top} was still pending after ${Duration.toMinutes(MERGE_PENDING_FOR)} minutes`;
    case "JobFailed":
      return e.reason;
    case "SandboxError":
      return e.reason;
  }
};

// Texts the PRs' comments say, as the Rust has them.

export const ENQUEUED = "Added to the queue. Waiting in its place.";
export const GETTING_READY =
  "Getting ready to merge: MergeLoop settles any conflict and sees its checks pass, fixing them if it can. It keeps its place in the queue.";
export const onHold = (reason: Hold.Hold): string =>
  `On hold: ${Hold.display(reason)}. It keeps its place in the queue, and goes on once GitHub would merge it.`;

export const laneKey = (trunk: string): string => `lane:${trunk}`;
export const TICK = "tick";

export { META, metaNumber } from "./Meta.ts";

/** A unit with a PR from a fork, which the sync refuses until forks are ported. */
// The tick: Rust's `tick` and `tick_lane`, up to the start of a job.

/** What a step did, for the scheduler and its tests. */
export type StepResult =
  /** Nothing to do. */
  | "idle"
  /** A job goes on, at its next wakeup. */
  | "continue"
  /** A lane's job ended: Rust's `Ran::Job`. */
  | "finished";

export const tickStep = (
  _repo: RepoName,
  _due: readonly [string, number],
  _seq: number,
  _now: number,
): Effect.Effect<ReadonlyArray<readonly [string, LoopError]>, LoopError, LoopEnv> =>
  // rewrite/ts-queue-06-read-and-tick replaces this.
  Effect.fail(new NotPorted({ feature: "the tick", where: "tick" }));

export const laneStep = (
  _repo: RepoName,
  _trunk: string,
  _p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  // rewrite/ts-queue-07-jobs replaces this.
  Effect.fail(new NotPorted({ feature: "jobs", where: "a lane's step" }));

export const laneFailed = (
  _trunk: string,
  error: LoopError,
  _p: Pending,
): Effect.Effect<boolean, StoreError, QueueStore | RepoStore | QueueConfig> =>
  // rewrite/ts-queue-07-jobs replaces this.
  Effect.die(new Error(`not ported yet: a lane step's failure (${describe(error)})`));

/**
 * What an entry point's wakeup does: a webhook's runs the tick, no sooner than `TICK_GAP` after
 * the last began, and has a job waiting on a poll read now, as the Rust's `Wakers` cut both waits
 * short; a job result's wakes the lane that waits for it.
 */
export const wakeStep = (
  p: Pending,
  webhook: boolean,
): Effect.Effect<StepResult, StoreError, QueueStore | RepoStore> =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    if (webhook) {
      const last = yield* metaNumber(META.tickAt);
      p.arm(TICK, Math.max(p.now, last + ms(TICK_GAP)));
    }
    for (const trunk of yield* q.runs) {
      const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
      if (run?.kind !== "job") continue;
      const w = run.waiting;
      if (webhook && w.kind === "poll") p.arm(laneKey(trunk), p.now);
      if (w.kind === "sandbox" && w.started) {
        if (Option.exists(yield* q.job(w.id), (j) => Option.isSome(j.result))) {
          p.arm(laneKey(trunk), p.now);
        }
      }
    }
    return "idle" as const;
  });
