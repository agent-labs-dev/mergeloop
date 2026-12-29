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
// A stack is one unit, as the Rust's: the label on any layer queues it, and a tick puts the label
// on every layer (`labelLayers`); the label off a layer its entry saved as labeled takes it out,
// and the tick takes the label off the rest. The step that writes a stack's labels syncs its
// lane from the same read, as the Rust's `read_repo` and `sync_lane` do: the tick syncs every
// trunk, a running one's entries but the job's too. A read while a job runs writes nothing: a
// stack that needs a write is left to the tick. So is a stack whose write GitHub refuses, and a
// queued stack a lagging read lists with a layer seen merged. A unit left out of a read keeps its
// entry as it was, or does not join, and every pick of a lane's entries passes it over for that
// tick (`setAside`); nothing is stored, and the next tick decides again from what GitHub shows.
//
// A fork PR merges only at a head a maintainer labeled, or one the queue published from it, and
// only while that labelling still stands on GitHub. How:
// - The pin: the `labeled` webhook records the head and the time of the labelling
//   (`Queue.labeled`); a fork's head is its pull ref. Without webhooks no fork is queued, runs or
//   merges, and the PR is told webhooks are needed. Every decision about a fork reads its pin
//   through `forkLabelling`: its join, each step of its job, and the screening of its merge.
// - Whether the pin stands is asked of the PR's timeline, read with the PR (`pinStanding`): the
//   trigger's last event is a labelling from `LABEL_TIME_LATE` before to `LABEL_TIME_EARLY` after
//   the pin's time, no other event of the trigger falls in that window, after it, or in the
//   `LABEL_QUIET` before it, and the read did not cut its history off (`TIMELINE_EVENTS`).
// - A read that finds no pin waits `PIN_WAIT` from the first read that waited (`fork_waits`, the
//   one thing forks store), and a read behind the labelling (`lags`) is waited for the same way; a
//   queued fork keeps its place meanwhile. A fork pushed to is dropped, its labels off as an
//   ejection's. It is never batched, fixed, run with an agent, or queued again by a push.
// - A label renamed or deleted leaves no pin of its names standing (`Queue.labelChanged`), and a
//   `labeled` delivery of those names from before the change pins nothing: each name keeps the
//   change's time, `LABEL_QUIET` on, in the repo's meta (`labelChangedKey`). Deliveries are
//   ordered by their labelling's time: an older one never replaces a newer pin, nor clears one.
//   Clearing rows is housekeeping; a row nobody cleared merges nothing.
// - Every ask of a merge goes through `askMerge`, which asks `mayMerge` first: each PR open,
//   labeled and on no hold; the unit the shape it was; merging into the trunk it was queued,
//   rebased and checked for; its top at the head; no review holding it; a fork's head one its
//   entry holds and its pin standing. The read of the PRs that says all this is the last request
//   before the ask. There is no other call to merge.
// - A fork's cost to the queue is counted: each job it starts and each rebase, 1 each, at most
//   `FORK_SPEND` (16) a labelling, in `job_errors` under `FORK_FAILURES` (`since` the labelling's
//   time, `spent` the count). A new labelling or a merge clears it, and so does a day after the
//   labelling once the PR is unlabeled. Nothing counted happens past the bound: the start, or the
//   rebase, that would pass it ejects the fork. A failure on the trunk's clock gives back what its
//   run spent, once, and an ejection GitHub fails is tried again as one. A healthy run spends 2,
//   or 3 when the trunk moves once.
//
// Assumed of GitHub, with the constants they set: a `labeled` delivery's `pull_request.updated_at`
// is within `LABEL_TIME_LATE` (2s) after and `LABEL_TIME_EARLY` (1s) before its labelling's
// `createdAt`, and never more than `LABEL_QUIET` (30s) after it; GraphQL's `timelineItems(last:
// 20, itemTypes: [LABELED_EVENT, UNLABELED_EVENT])` lists the label events in order, read with the
// PR as freshly as its labels; a rename or a delete of a label sends a `label` delivery; a fork's
// pull ref shows a push within `PULL_REF_WAIT` (30s); the host's clock keeps GitHub's time. A
// checklist kept with the operators verifies these before forks are switched on.
//
// What fails closed, and what the PR is told:
// - A pin that does not stand, or a read that has not caught up by `PIN_WAIT`: the fork is dropped
//   as unpinned, its labels off, with a comment saying what MergeLoop could not tell.
// - A labelling inside the quiet after its label came off, or a timeline it cannot tell apart
//   (`ambiguous`): dropped at once, told to wait 30 seconds and add the label again.
// - A queued fork whose labelling no longer stands, or whose head is not one its entry holds:
//   leaves as unpinned, its job stops, and a resumed merge is not asked.
// - A fork past `FORK_SPEND`: ejected, `failed` on it, with a comment saying its jobs and rebases
//   reached the bound for its labelling.
// - Webhooks off: no fork joins, and the PR is told webhooks are needed.
// - At cutover, forks queued by the Rust are not carried, as its pins have no time of labelling: a
//   fork still labeled is dropped after `PIN_WAIT` with a comment asking for the label again, and
//   joins as usual once webhooks are live. A lane entry carried with no heads leaves the same way.
//
// The server keeps `Queue.labeled`'s contract: every fork PR's `labeled` and `unlabeled` delivery,
// each with its payload's `pull_request.updated_at`; every `label` delivery that renames or deletes
// a label to `Queue.labelChanged` (`edited`: `changes.name.from` and `label.name`; `deleted`:
// `label.name`); the table never written otherwise.
//
// A unit whose label write GitHub refuses in a sync is set aside for the tick, as one the read
// left. A stack with a PR from a fork reaching a job, a job's step or a merge's screening is a
// defect that fails the step: the sync ejects such a stack or sets it aside, and no guard acts on
// one quietly. A running PR that becomes a stack's layer restarts.
//
// Not ported yet, with what the Rust does. A job that comes to one ejects its PR at once, with a
// comment saying what MergeLoop cannot yet do, and is never run again as if GitHub had failed
// (`laneFailed`):
// - Fixes: a PR whose required checks failed, with fixes left (`fix_ci`), gets a sandbox job whose
//   agent commits a fix on its head; then its checks are waited for again.
// - Reruns: GitHub Actions runs a failure's failed jobs once more before any fix.
// - Rechecks: checks the agent judged not the PR's to fix run again, on a new commit of the same
//   files.
// - A sandbox, where a deployment has none: its `Sandbox.start` refuses each job (`NotPorted`,
//   feature `sandbox`). The Rust always had its executor. A start refused for now (`SandboxError`:
//   down, at capacity, not started by the platform, a timeout) is transient, and runs again.
// - Gates, where a deployment cannot check one that the repo's settings or its own ask for: the
//   agent's review (`ReviewGate.hold`), the hosted plan (`Billing.gate`) refuse (`NotPorted`). The
//   unit leaves once, saying so, wherever it is: the sync ejects a waiting one, the screening
//   before a merge (`holdsBeforeMerge`, `mayMerge`) one a job runs, and a merge resumed drops its
//   intent for the sync to eject it. The Rust always had both. Never a pass.
// - Batches: a lane takes one PR at a time, whatever `batch_size` says, as the Rust does at 1.
//
// Known gaps, as the Rust's, each shown by a test:
// - An ejection whose labels GitHub keeps refusing holds its lane on that PR, tried again each
//   poll for as long as it refuses (`labels.test.ts`, gap 1). The Rust ran the job again each tick.
// - So does a merge whose clean-up GitHub keeps refusing (`labels.test.ts`, gap 2).
// - A re-queue GitHub keeps refusing is tried at every tick for as long as it refuses, and nobody
//   is told (`labels.test.ts`, gap 3). The Rust failed the tick for every trunk.
// - A re-queue half written, the trigger label on and the failed one not off, is queued with both
//   until it merges (`labels.test.ts`).
// - An eviction between an ejection's labels and its commit: the step's replay finds the trigger
//   label off and takes it for a person's, so the PR leaves cancelled, saying its label was
//   removed. The Rust's crash there leaves it dequeued, saying the same. Its retry mark is kept
//   (`crashSafety.test.ts`, `ejectedReadAsCancelled`).
// - An eviction between a re-queue's labels and the tick's commit: queued without the comment
//   that says why (`crashSafety.test.ts`, `requeuedUnsaid`).
// - A rejected merge whose ejection labels GitHub refuses polls the ended merge until the pending
//   bound, then runs the job again, half an hour on; the Rust ran it again at the next tick
//   (`loopEdgeCases.test.ts`).
// - A merge resumed on a read that still shows its PR open is asked for again, as the Rust's
//   `resume_merge` asks; GitHub answers it merged or refuses it.
// - A stack merge GitHub lands in part, and a cut right after it: the replay reads the landed
//   layer as left, and the open ones leave and join again, where the run not cut keeps their
//   place. Both paths are the Rust's (`crashSafety.test.ts`, `prefixReplayedAsLeft`).
// - A resumed stack merge where only a lower layer landed records that layer as merged
//   outside, with a comment saying so, and leaves its trigger label on it; the upper layers run
//   again and merge (`stacksEdgeCases.test.ts`).
// - A layer unstacked while it keeps its label leaves the stack's entry as dequeued after it
//   joined on its own, so when it merges no merged exit is recorded (`stacksEdgeCases.test.ts`).
// - A stack half labeled, then a person takes the label off the layer they labeled, is
//   labeled again whole and merges: its entry never saved which layers were labeled.
// - A fork layer stacked on a queued stack leaves twice in its history, ejected and
//   dequeued (`stacksEdgeCases.test.ts`).
// - A stack's ejection GitHub refuses after one layer lost the trigger reads, on the step tried
//   again, as a person taking the stack out: it leaves cancelled, `failed` on every layer and its
//   retry mark kept, as the Rust's does (`stacks.test.ts`, a `fails` test). So does an eviction
//   there (`crashSafety.test.ts`, `ejectedReadAsCancelled`).
// - An ejection tried again does not see a push since its first try: the Rust's next tick ran the
//   job again on the new head (`loopEdgeCases.test.ts`, a `fails` test). Its first try may not see one,
//   as the Rust's `pushDuringInitialRebaseDoesNotBlameTheUnjudgedFix` holds, and a try cannot
//   tell itself from the first without state.
// - An eviction between a fork drop's labels and its job step's commit reads as a person's
//   removal, as an ejection's. The Rust's crash there leaves the drop recorded
//   (`crashSafety.test.ts`, `pushedReadAsCancelled`). A sync's drop or ejection cut before its
//   commit is finished by the next tick as decided, from the mark it committed before its labels
//   (`ENDING`).
//
// Where it differs from the Rust otherwise: comments go out after the commit, a merge's after its
// labels; the body names the closed issues before the merge as the Rust's, and a merged PR loses
// its failed label too; an ejection's failed label goes on before any trigger label comes off; an
// ejection decided without a read of the PR reads it first; a cancel writes no label a PR lacks; a
// re-queue judges the branch's head; the re-queue reads `REQUEUE_CHUNK` failed PRs a tick; a stack
// gets the trigger on every layer before any loses a stale `failed`; a stack layer's exit keeps the
// summary its entry saved, where the Rust's kept the tick's read. For a fork: the wait for its pin
// is stored, where the Rust's restarted with the process; a drop GitHub refuses records nothing and
// its wait goes on, where the Rust's recorded the drop and waited afresh; a fork's drop or ejection
// is a tick's to write, never the read while a job runs; a label named as a retry mark is no pin; a
// fork drop takes its priority label off before the trigger. Differs from the Rust on purpose: a
// pin stands only while the PR's timeline shows its labelling last, asked at the join, each sync,
// each job step and every ask of a merge; deliveries are ordered by their labelling's time; a
// queued fork whose pin no longer stands leaves, its job stops, and a resumed merge is not asked; a
// merge asked again after a refused method is screened again; a fork's checks are its published
// head's, its pull ref given `PULL_REF_WAIT`; a fork's jobs and rebases bounded by `FORK_SPEND` a
// labelling, however they end; a refused label write in a sync sets the unit aside; a running PR
// that becomes a stack's layer restarts; only the trigger's pins are kept, and a trigger named as a
// retry mark is a config error. And: one screening for every ask of a merge; the tie's window and
// its fail-closed ambiguity; an outage on the trunk's clock, spending nothing of a fork's; a pull
// ref not showing the queue's push, or a head put back, fails the job; a fork's spend kept across
// trunks; a retry mark's name refused in any case. And: a merge only into the trunk it was queued
// for, the review gate asked again before an ask again; no fork without webhooks; an entry with no
// head leaves; a fork's spend keyed by its PR and its labelling; a lagging read waited for in the
// job, never by an ejection's read; a renamed or deleted label's pins cleared, and its old
// deliveries refused; the quiet before a labelling, and a labelling inside it dropped at once with
// what to do; the screening's read of the PRs the last request before the merge.
import { Closing, Hold, Job, Lane, PrNumber, RepoConfig, type RepoName } from "@mergeloop/core";
import {
  Checks,
  GitHub,
  type GitHubError,
  type GitHubFailed,
  type GitHubNotFound,
  type GitHubRateLimited,
  isBudgetExceeded,
  PullRequest,
} from "@mergeloop/github";
import { FORK_FAILURES, QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Flakes from "./Flakes.ts";
import { RERUN_POLL, RERUN_STARTS_WITHIN } from "./Flakes.ts";
import { META, metaNumber } from "./Meta.ts";
import { askedOf, type Beside, PREP_KEY, type Queued, type RerunTick } from "./Prep.ts";
import {
  decodeJob,
  decodeMerge,
  decodeReason,
  decodeSettings,
  encodeJob,
  encodeMerge,
  encodeReason,
  encodeSettings,
  enqueuesOf,
  type JobRun,
  type LaneRun,
  type ResumeRun,
  type UnitRef,
} from "./Run.ts";
import {
  type JobResult,
  Sandbox,
  type SandboxError,
  type SandboxJob,
  type SandboxNotYet,
  type Task,
} from "./Sandbox.ts";
import {
  type Analytics,
  Billing,
  type BillingUnavailable,
  Builders,
  isBillingUnavailable,
  NotPorted,
  Prep,
  QueueConfig,
  RepoStatus,
  ReviewGate,
  type ReviewUnavailable,
  Workspace,
} from "./Seams.ts";
import { Pending, sameLane } from "./Step.ts";

export const CHECKS_POLL = Duration.seconds(15);
/**
 * How many times one job asks again for a merge GitHub refused while behind its own state: for a
 * required check that reads passed, or a base or head it says was modified.
 */
export const CHECK_REFUSALS = 3;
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
export { RERUN_POLL, RERUN_STARTS_WITHIN };
/**
 * How long a read's record of what it saw may take (`RepoStatus.setRepoRead`): a few statements on
 * the workspace's database, milliseconds each when it answers. Past it, the record is a warning
 * and the tick goes on; it is well within `TICK_GAP`, so a store that hangs never holds a tick past
 * the next one's turn.
 */
export const RECORD_READ_WITHIN = Duration.seconds(5);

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

/**
 * A merge the step failed before GitHub was asked for it: its intent goes with the failure,
 * which counts toward the PR's ejection as any other, so no step is left to clear it.
 */
export class MergeNotAsked extends Schema.TaggedError<MergeNotAsked>()("MergeNotAsked", {
  reason: Schema.String,
}) {}

/**
 * A fork's job failed on the fork's side: the push to its fork refused, its pull ref
 * not showing the queue's push, a head the queue rebased put back, the PR retargeted or restacked
 * while it ran. Its job runs again at the next poll, and what it spent stays spent (`FORK_SPEND`).
 * A sandbox's own failure inside a fork's job cannot be told from a refused push by what the job
 * reports: it is one too.
 */
export class ForkRefused extends Schema.TaggedError<ForkRefused>()("ForkRefused", {
  reason: Schema.String,
}) {}

/** A sandbox job failed, as the Rust's `Sandbox` methods fail with an error. */
export class JobFailed extends Schema.TaggedError<JobFailed>()("JobFailed", {
  reason: Schema.String,
  /** The model provider would not run the agent: Rust's `AgentUnavailable`. */
  agentUnavailable: Schema.NullOr(Schema.String),
  /** A time-out's: the job's deadline the step found past. */
  deadline: Schema.optionalKey(Schema.Number),
  /**
   * A time-out of a job whose start the sandbox answered "not yet" to the end, never saying it took
   * it: the PR is ejected at once, never run again for a second deadline. A job whose start never
   * reached the sandbox (its step failing first) is not one.
   */
  neverStarted: Schema.optionalKey(Schema.Boolean),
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
  | MergeNotAsked
  | MergeTimedOut
  | JobFailed
  | ForkRefused
  | SandboxError
  | SandboxNotYet
  | BillingUnavailable
  | ReviewUnavailable;

export type LoopEnv =
  | GitHub
  | RepoStore
  | QueueStore
  | Workspace
  | RepoStatus
  | Billing
  | ReviewGate
  | Prep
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
    case "MergeNotAsked":
      return e.reason;
    case "LabelsRefused":
      return `GitHub refused a label: ${e.reason}`;
    case "MergeTimedOut":
      return `GitHub's merge of #${e.top} was still pending after ${Duration.toMinutes(MERGE_PENDING_FOR)} minutes`;
    case "JobFailed":
      return e.reason;
    case "ForkRefused":
      return e.reason;
    case "BillingUnavailable":
      return e.message;
    case "ReviewUnavailable":
      return e.message;
    case "SandboxError":
      return e.reason;
    case "SandboxNotYet":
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

// The unit: Rust's `Unit`.

export interface Unit {
  readonly number: PrNumber;
  readonly base: string;
  readonly layers: ReadonlyArray<PullRequest.PullRequest>;
  readonly stacked: boolean;
}

const top = (u: Unit): PullRequest.PullRequest => {
  const pr = u.layers[u.layers.length - 1];
  if (pr === undefined) throw new Error("a unit has a PR");
  return pr;
};
const unitPrs = (u: Unit): Array<PrNumber> => u.layers.map((pr) => pr.number);
const isFork = (u: Unit): boolean => !u.stacked && top(u).isCrossRepository;
/** A unit with a PR from a fork: a fork, or a stack with a fork layer, which the sync ejects. */
const hasFork = (u: Unit): boolean => u.layers.some((pr) => pr.isCrossRepository);
const unitHasLabel = (u: Unit, label: string): boolean =>
  u.layers.every((pr) => PullRequest.hasLabel(pr, label));
const unitHold = (u: Unit): Option.Option<Hold.Hold> => {
  for (const pr of u.layers) {
    const reason = PullRequest.holdReason(pr);
    if (Option.isSome(reason)) {
      return u.stacked
        ? Option.some({ kind: "layer", number: pr.number, hold: reason.value })
        : reason;
    }
  }
  return Option.none();
};
const refs = (u: Unit): string => u.layers.map((pr) => `#${pr.number}`).join(", ");

const unitRef = (u: Unit): UnitRef => ({
  number: u.number,
  base: u.base,
  stacked: u.stacked,
  layers: u.layers.map((pr) => ({
    number: pr.number,
    head: pr.headRefOid,
    headRefName: pr.headRefName,
    isCrossRepository: pr.isCrossRepository,
  })),
});

/**
 * Rust's `units`: each labeled PR, and each stack with a labeled layer, with all its open layers,
 * bottom to top. In the order of `labeled`, a stack where its first labeled layer is. Apart
 * (`behind`), each labeled PR that says it is in a stack but is a layer of no unit read: the read
 * is behind for it, as a unit of its own on the stack's trunk. So no PR is both in a unit and
 * behind, whichever of its stack and the stacks' listings the read has older.
 *
 * A stack is read once, though a PR of its number is a unit too: `readRepo` fails such a read.
 */
const units = (
  repo: RepoName,
  labeled: ReadonlyArray<PullRequest.PullRequest>,
): Effect.Effect<
  { readonly all: Array<Unit>; readonly behind: Array<Unit> },
  GitHubError,
  GitHub
> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const out: Array<Unit> = [];
    for (const pr of labeled) {
      if (Option.isNone(pr.stack)) {
        out.push({ number: pr.number, base: pr.baseRefName, layers: [pr], stacked: false });
        continue;
      }
      const stack = pr.stack.value;
      if (out.some((u) => u.stacked && u.number === stack.number)) continue;
      const layers: Array<PullRequest.PullRequest> = [];
      for (const n of yield* gh.stackLayers(repo, stack.number)) {
        layers.push(labeled.find((l) => l.number === n) ?? (yield* gh.pullRequest(repo, n)));
      }
      if (layers.length === 0) continue;
      out.push({ number: stack.number, base: stack.baseRefName, layers, stacked: true });
    }
    const behind = labeled.flatMap((pr): Array<Unit> => {
      if (Option.isNone(pr.stack)) return [];
      const listed = out.some((u) => u.layers.some((l) => l.number === pr.number));
      return listed
        ? []
        : [{ number: pr.number, base: pr.stack.value.baseRefName, layers: [pr], stacked: false }];
    });
    return { all: out, behind };
  });

/**
 * Rust's `label_layers`: the trigger label on every layer of each stack in `us`, so a workflow
 * that runs its checks only on a labeled PR runs them on each layer the stack merges, and a stale
 * failed label off. A layer the stack's entry saved as labeled, now without the label, had it
 * taken off by a person: the stack leaves the queue, and its other layers lose the label too. A
 * stack with a PR from a fork is left as it is: its sync ejects it.
 *
 * A layer another lane holds is that lane's: no label of it is written, put on or taken off, and
 * it counts as labeled before. So a person taking its label off takes this stack out, and the
 * other lane reads that removal for itself. A label taken off another layer leaves its label on,
 * and the removal half done: the stack is left, its entry kept, until that lane lets it go and a
 * tick takes its label off too. Nothing a person took off is put back.
 *
 * Its writes are a tick's (`write`): a read while a job runs makes none, and a stack it would write
 * to is left for the tick, as one whose write GitHub refuses is left for the next tick. A stack left
 * is no unit of this read, and the lane keeps its entry as it was, if it has one: nothing is
 * stored, and the next tick decides again from what GitHub shows. The Rust fails the tick there.
 *
 * The order of the writes leaves nothing a read misreads if they stop half-way: on taking the stack
 * out, its entry stays in its lane until every layer's label is off, so a layer still labeled is
 * read as the removal it is, never as a new stack to label; on labeling, every layer gets the
 * trigger before any loses a stale failed label, so the stack is wholly in before it is clean.
 */
const labelLayers = (
  repo: RepoName,
  labels: RepoConfig.Labels,
  us: ReadonlyArray<Unit>,
  lanes: ReadonlyArray<readonly [string, Lane.Lane]>,
  write: boolean,
  trunkOf: (base: string) => string,
): Effect.Effect<
  {
    readonly kept: ReadonlyArray<Unit>;
    readonly left: ReadonlyArray<PrNumber>;
    readonly removing: ReadonlyArray<PrNumber>;
  },
  GitHubRateLimited,
  GitHub
> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const kept: Array<Unit> = [];
    const left: Array<PrNumber> = [];
    // Those left with their label's removal under way: on their way out of the queue.
    const removing: Array<PrNumber> = [];
    for (const unit of us) {
      if (!unit.stacked || unit.layers.some((pr) => pr.isCrossRepository)) {
        kept.push(unit);
        continue;
      }
      const trunk = trunkOf(unit.base);
      const elsewhere = new Set(
        lanes.flatMap(([t, lane]) => (t === trunk ? [] : lane.entries.flatMap((e) => Lane.prs(e)))),
      );
      const ours = (pr: PullRequest.PullRequest) => !elsewhere.has(pr.number);
      const queued = [
        ...lanes.flatMap(([, lane]) =>
          lane.entries.filter((e) => e.number === unit.number).flatMap((e) => e.labeled),
        ),
        ...unit.layers.filter((pr) => !ours(pr)).map((pr) => pr.number),
      ];
      const on = (pr: PullRequest.PullRequest) => PullRequest.hasLabel(pr, labels.trigger);
      const removed = unit.layers.some((pr) => !on(pr) && queued.includes(pr.number));
      const unlabeled = unit.layers.filter((pr) => !on(pr) && ours(pr));
      const stale = unit.layers.filter((pr) => PullRequest.hasLabel(pr, labels.failed) && ours(pr));
      if (!removed && unlabeled.length === 0 && stale.length === 0) {
        kept.push(unit);
        continue;
      }
      if (!write) {
        left.push(unit.number);
        continue;
      }
      const written = yield* Effect.result(
        removed
          ? Effect.forEach(
              unit.layers.filter((pr) => on(pr) && ours(pr)),
              (pr) => gh.removeLabel(repo, pr.number, labels.trigger),
            )
          : Effect.andThen(
              Effect.forEach(unlabeled, (pr) => gh.addLabel(repo, pr.number, labels.trigger)),
              Effect.forEach(stale, (pr) => gh.removeLabel(repo, pr.number, labels.failed)),
            ),
      );
      if (Result.isFailure(written)) {
        if (written.failure._tag === "GitHubRateLimited") return yield* written.failure;
        yield* Effect.logWarning("could not label a stack's layers", unit.number, written.failure);
        left.push(unit.number);
        if (removed) removing.push(unit.number);
        continue;
      }
      // Taken out once no layer of it keeps the label; one another lane holds keeps it for now.
      if (removed && unit.layers.some((pr) => on(pr) && !ours(pr))) {
        left.push(unit.number);
        removing.push(unit.number);
      }
      if (removed) continue;
      const layers = unit.layers.map((pr) =>
        !ours(pr)
          ? pr
          : {
              ...pr,
              labels: [
                ...pr.labels.filter((l) => l !== labels.failed && l !== labels.trigger),
                labels.trigger,
              ],
            },
      );
      kept.push({ ...unit, layers });
    }
    return { kept, left, removing };
  });

/** The people whose PRs the unit has: no App, nor a deleted account. Rust's `Unit::authors`. */
const authors = (u: Unit, summaries: ReadonlyMap<PrNumber, Lane.PrSummary>): Array<string> => {
  const logins = new Set<string>();
  for (const pr of u.layers) {
    const author = Option.flatMap(Option.fromNullishOr(summaries.get(pr.number)), (s) => s.author);
    if (Option.isSome(author) && !author.value.bot) logins.add(author.value.login);
  }
  return [...logins].sort();
};

// The repo as a tick reads it: Rust's `RepoRead`.

export interface RepoRead {
  readonly settings: RepoConfig.RepoSettings;
  readonly snap: PullRequest.RepoSnapshot;
  /** The labeled PRs, as units. */
  readonly units: ReadonlyArray<Unit>;
  /** The stacks whose labels this read left to a tick: each lane keeps their entries as they are. */
  readonly left: ReadonlyArray<PrNumber>;
  /**
   * Of those, the stacks left with their label's removal under way (a refused removal, a layer
   * another lane holds): on their way out of the queue, not staying.
   */
  readonly removing: ReadonlyArray<PrNumber>;
  /** Those stacks, as the read listed them: still queued, read again at a later tick. */
  readonly leftUnits: ReadonlyArray<Unit>;
  /**
   * The labeled PRs in a stack, by their own read, that no unit read has as a layer (`units`):
   * neither queued nor gone by this read: a rerun's row of one waits, asking nothing. The lanes
   * read each as not queued. No PR here is a layer of `units` or `leftUnits`, both of the units
   * read.
   */
  readonly behind: ReadonlyArray<Unit>;
  lanes: ReadonlyArray<readonly [string, Lane.Lane]>;
  readonly gate: Option.Option<{ readonly reason: Hold.Hold; readonly comment: string }>;
  /** The billing gate this deployment cannot check: every unit leaves, saying so. */
  readonly refused: Option.Option<NotPorted>;
  /** The billing gate could not read the plan: each trunk's tick fails for now. */
  readonly planUnread: Option.Option<BillingUnavailable>;
  /** What each PR the read saw looks like: Rust's `ctx.prs`, which exits keep. */
  readonly summaries: Map<PrNumber, Lane.PrSummary>;
  /** Failed PRs with new heads are left to read: the tick runs again soon. */
  readonly moreToRequeue: boolean;
}

const laneOf = (read: RepoRead, base: string): string =>
  RepoConfig.queues(read.settings, base, read.snap.defaultBranch) ? base : read.snap.defaultBranch;

/**
 * The trunks a tick visits, the default branch first: each with a lane, and each a unit of the
 * read is queued into, kept, left or behind. So a rerun's row, worked in the pass of the trunk the
 * read gives its PR, is worked each tick, or the read holds its PR in no unit at all.
 */
const trunks = (read: RepoRead): Array<string> => {
  const others = new Set<string>();
  for (const u of [...read.units, ...read.leftUnits, ...read.behind])
    others.add(laneOf(read, u.base));
  for (const [trunk] of read.lanes) others.add(trunk);
  others.delete(read.snap.defaultBranch);
  return [read.snap.defaultBranch, ...[...others].sort()];
};

/**
 * Each PR of a unit the read queues into a trunk with a queue, with every such unit: taken in, then
 * left, then behind (`Prep.Beside`). Read once for the tick: which lane holds which unit is for
 * each pass to read from its lane as committed.
 */
const queuedOf = (read: RepoRead): Map<PrNumber, Array<Queued>> => {
  const queued = new Map<PrNumber, Array<Queued>>();
  const add = (unit: Unit, behind: boolean) => {
    if (laneOf(read, unit.base) !== unit.base) return;
    for (const l of unit.layers)
      queued.set(l.number, [...(queued.get(l.number) ?? []), { unit, trunk: unit.base, behind }]);
  };
  for (const unit of read.units) add(unit, false);
  for (const unit of read.leftUnits) add(unit, false);
  for (const unit of read.behind) add(unit, true);
  return queued;
};

/**
 * What each PR of an entry in `state` was told of it, as a state. A wait for another lane tells
 * nothing: its PRs were told of the hold of its own it outranked (`Hold.over`), or that they wait.
 */
const told = (state: Lane.EntryState): Lane.EntryState =>
  state.kind !== "held" || state.hold.kind !== "other_queue"
    ? state
    : state.hold.over === undefined
      ? { kind: "waiting" }
      : { kind: "held", hold: state.hold.over };

/** The review holds a PR is told of, unlike the rest, which its review's own post says. */
const SAID_OF_REVIEW: ReadonlyArray<Hold.Hold["kind"]> = [
  "unresolved_threads",
  "review_failed",
  "review_unposted",
  "review_retargeted",
];

/**
 * Whether a PR was told, of `state`, that its review's post was given up, or that its review was
 * made for another branch.
 */
const unpostedIn = (state: Lane.EntryState): boolean =>
  state.kind === "held" &&
  (Hold.innermost(state.hold).kind === "review_unposted" ||
    Hold.innermost(state.hold).kind === "review_retargeted");

/** Whether a PR told `a` is told nothing new by `b`: the same hold, getting ready again, waiting. */
const toldAlready = (a: Lane.EntryState, b: Lane.EntryState): boolean =>
  a.kind === "held" && b.kind === "held"
    ? Hold.equals(a.hold, b.hold) || (Hold.ofPrep(a.hold) && Hold.ofPrep(b.hold))
    : a.kind === "waiting" && b.kind === "waiting";

/** The hold of its own an entry had, that one held for another lane keeps (`Hold.over`). */
const overOf = (e: Lane.Entry): { readonly over?: Hold.Hold } => {
  if (e.state.kind !== "held") return {};
  const hold = e.state.hold;
  if (hold.kind !== "other_queue") return { over: hold };
  return hold.over === undefined ? {} : { over: hold.over };
};

/** Each PR another lane than `trunk`'s holds, with that lane's trunk. */
const elsewhereOf = (read: RepoRead, trunk: string): Map<PrNumber, string> =>
  new Map(
    read.lanes.flatMap(([t, lane]) =>
      t === trunk ? [] : lane.entries.flatMap((e) => Lane.prs(e).map((n) => [n, t] as const)),
    ),
  );

/**
 * The units the read gives `trunk`'s lane: none of whose PRs another lane holds, as an entry or a
 * layer of one. A PR is in one lane at a time. A unit another lane holds a PR of waits for that lane
 * to let it go, as its next sync does, or the end of its running job (`contestedInto`). The Rust's
 * `units_into` asks only of the PR itself: its lanes ran one job at a time and read the repo again
 * after each. A layer still settling is in no unit at all (`readRepo`).
 */
const unitsInto = (read: RepoRead, trunk: string): Array<Unit> => {
  const elsewhere = elsewhereOf(read, trunk);
  return read.units.filter(
    (u) => laneOf(read, u.base) === trunk && !unitPrs(u).some((n) => elsewhere.has(n)),
  );
};

/**
 * The stacks of `trunk`'s lane another lane holds a PR of, each with that PR and its lane's trunk;
 * a lone PR another lane holds is that lane's. One this lane has an entry of keeps it, held, until
 * that lane lets the PR go: it keeps its place,
 * and is not queued again. It holds only the layers no other lane holds, so a PR is in one lane's
 * entries at a time, and the lanes sync one after another, each reading the lanes as the one before
 * committed them: of two waiting stacks that want each other's PR, the earlier lane's is held, and
 * the later one, its PR given up, goes on.
 */
const contestedInto = (read: RepoRead, trunk: string): Array<readonly [Unit, PrNumber, string]> => {
  const elsewhere = elsewhereOf(read, trunk);
  return read.units.flatMap((u) => {
    if (!u.stacked || laneOf(read, u.base) !== trunk) return [];
    const n = unitPrs(u).find((n) => elsewhere.has(n));
    const there = n === undefined ? undefined : elsewhere.get(n);
    return n === undefined || there === undefined ? [] : [[u, n, there] as const];
  });
};

/**
 * The lane without the entries of the units this read left out (`left`): whatever picks, counts,
 * batches or looks up a lane's entries goes through it, so an entry kept as it was is passed over
 * for this tick, never looked up and found missing.
 */
const setAside = (
  read: RepoRead,
  lane: Lane.Lane,
  aside: ReadonlyArray<PrNumber> = [],
): Lane.Lane => ({
  ...lane,
  entries: lane.entries.filter((e) => !read.left.includes(e.number) && !aside.includes(e.number)),
});

const laneFor = (read: RepoRead, trunk: string): Lane.Lane =>
  read.lanes.find(([t]) => t === trunk)?.[1] ?? Lane.emptyLane;

const noQueue = (
  base: string,
  defaultBranch: string,
  settings: RepoConfig.RepoSettings,
): Hold.Hold => ({
  kind: "no_queue",
  base,
  queues: [defaultBranch, ...settings.branches],
});

const retryKey = (labels: RepoConfig.Labels): string =>
  `${RepoConfig.RETRY_MARK_PREFIX}${labels.failed}`;

/**
 * An ending a sync decided, kept under each PR's name with the retry marks, before its labels go
 * out: the queue's decision to end the enqueue, for its reason, at its heads. Only the commit that
 * records it clears it (`finishEnding`); a step cut before then leaves it for the next tick to
 * finish. The retry marks' prefix is one the read never sweeps as a pin, and no label can have.
 */
const ENDING = `${RepoConfig.RETRY_MARK_PREFIX}ending`;

/**
 * The enqueue of unit `n` billing is told of: one more than its enqueues committed, counted in the
 * repo's meta (`enqueues:<n>`) by the commit that records it (`p`). A retry or a replay before that
 * commit tells the same key, whatever the unit's layers or heads are by then; the next enqueue of
 * the unit, another. Limit: a unit read under another number on the retry (a PR stacked meanwhile)
 * counts anew, and is counted once more.
 */
const nextEnqueue = (p: Pending, n: PrNumber): Effect.Effect<string, StoreError, LoopEnv> =>
  Effect.gen(function* () {
    const next = String((yield* metaNumber(`enqueues:${n}`)) + 1);
    p.setMeta(`enqueues:${n}`, next);
    return next;
  });

/**
 * The lane change a sync's ending makes, as main's `Lane.sync` makes it in the step that decides
 * it: the entry numbered as the ending's unit, on that sync's trunk, gone with its failures, and
 * each PR of the unit as read (`prsOf`, in its order) exited (`exitLeft`). None when no entry
 * holds the unit.
 */
const Stored = Schema.Struct({
  trunk: Schema.String,
  number: Schema.Number,
  prs: Schema.Array(Schema.Number),
});
type Stored = typeof Stored.Type;

/** The lane change of ending `unit` on `trunk`, whose lane the sync read as `lane`. */
const storedOf = (trunk: string, lane: Lane.Lane, unit: Unit): Stored | null =>
  lane.entries.some((x) => x.number === unit.number)
    ? { trunk, number: unit.number, prs: unitPrs(unit) }
    : null;

/** The labels an ending writes, as the repo's config named them when it was decided. */
const EndingLabels = Schema.Struct({
  trigger: Schema.String,
  priority: Schema.String,
  failed: Schema.String,
});

const Ending = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("eject"),
    labels: EndingLabels,
    trunk: Schema.String,
    why: Schema.String,
    reason: Schema.String,
    forked: Schema.Boolean,
    /** Every PR the ejection takes out, the head it judged, and whether it carried the trigger. */
    prs: Schema.Array(Schema.Tuple([Schema.Number, Schema.NullOr(Schema.String), Schema.Boolean])),
    entry: Schema.NullOr(Stored),
  }),
  Schema.Struct({
    kind: Schema.Literal("drop"),
    labels: EndingLabels,
    why: Schema.String,
    drop: Schema.String,
    entry: Schema.NullOr(Stored),
  }),
]);
type Ending = typeof Ending.Type;
const EndingJson = Schema.fromJsonString(Ending);
const encodeEnding = Schema.encodeSync(EndingJson);
const decodeEnding = Schema.decodeUnknownSync(EndingJson);

/**
 * A unit is known by its number alone, in the lanes, the rows beside them and everywhere after.
 * That holds while no PR has a stack's number: MergeLoop assumes GitHub numbers a stack among the
 * repo's PRs and issues, as it has every stack seen on a repo so far, which GitHub does not
 * promise. So the read fails (`QueueFailed`) when a number it holds as a stack's is one it holds
 * as a PR's, this tick or from an earlier one, and no unit is acted on as the other.
 */
const oneKindEach = (
  snap: {
    readonly labeled: ReadonlyArray<PullRequest.PullRequest>;
    readonly failed: ReadonlyArray<PullRequest.PullRequest>;
  },
  merged: ReadonlyArray<number>,
  all: ReadonlyArray<Unit>,
  lanes: ReadonlyArray<readonly [string, Lane.Lane]>,
): Effect.Effect<void, QueueFailed | StoreError, QueueStore> =>
  Effect.gen(function* () {
    const entries = lanes.flatMap(([, lane]) => lane.entries);
    const merges = lanes.flatMap(([, lane]) => Option.toArray(lane.merging));
    const rows = (yield* (yield* QueueStore).jobsUnder(PREP_KEY)).flatMap((row) => {
      // A row whose record does not say which it is for is of neither kind.
      const asked = askedOf(row.spec);
      return typeof asked?.stacked === "boolean" ? [{ pr: row.pr, asked }] : [];
    });
    // A stack's: a stacked unit of this read, or the stack a failed PR of it says it is in; a lane's
    // entry with layers; a stacked row's own; a pending merge's of layers.
    const stacks = [
      ...all.filter((u) => u.stacked).map((u) => u.number),
      ...snap.failed.flatMap((pr) => Option.toArray(pr.stack).map((stack) => stack.number)),
      ...entries.filter((e) => e.layers.length > 0).map((e) => e.number),
      ...rows.filter((r) => r.asked.stacked).map((r) => r.pr),
      ...merges.filter((m) => m.prs.join() !== String(m.number)).map((m) => m.number),
    ];
    // A PR's: GitHub's PRs of the read, the merges remembered, and every unit's, entry's or row's.
    const prs = new Set<number>([
      ...snap.labeled.map((pr) => pr.number),
      ...snap.failed.map((pr) => pr.number),
      ...merged,
      ...all.flatMap((u) => u.layers.map((l) => l.number)),
      ...entries.flatMap(Lane.prs),
      ...rows.flatMap((r) => (r.asked.stacked ? r.asked.layers : [r.pr])),
      ...merges.flatMap((m) => m.prs),
    ]);
    const clash = stacks.find((n) => prs.has(n));
    if (clash !== undefined)
      return yield* new QueueFailed({
        reason: `stack #${clash} has the number of a PR: MergeLoop assumes GitHub numbers a stack among the repo's PRs and issues, and acts on none of the repo's PRs while that does not hold`,
      });
  });

/**
 * Rust's `read_repo`. `None` while the config file does not parse: the queue is paused. GitHub's
 * labels, read fresh, say who is in the queue: every open PR with the trigger label, whatever else
 * it carries, but one seen merged within `MERGED_FOR`, which a lagging read may still show open:
 * nothing reads such a PR's labels, here or in the re-queue. As a tick reads it (`tick`), it also
 * queues again the failed PRs whose new head passed its checks, then reads GitHub again, as the
 * Rust does, and creates the labels the repo lacks.
 */
export const readRepo = (
  repo: RepoName,
  p: Pending,
  tick: boolean,
): Effect.Effect<Option.Option<RepoRead>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const file = yield* gh.configFile(repo);
    const inherited = yield* (yield* Workspace).inherited;
    const parsed = RepoConfig.configTextSettings(file, inherited);
    const status = yield* RepoStatus;
    if (Result.isFailure(parsed)) {
      yield* Effect.logWarning("the config file does not parse", parsed.failure);
      yield* status.setConfigError(Option.some(parsed.failure));
      return Option.none();
    }
    // Cleared at once, as the Rust does, so a snapshot that fails after leaves no stale error: see
    // `RepoStatus` for why it is not part of the commit.
    yield* status.setConfigError(Option.none());
    const settings = parsed.success;
    const labels = RepoConfig.labels(settings);
    let snap = yield* gh.snapshot(repo, labels);
    const merged = [
      ...(yield* (yield* QueueStore).mergedRecently(p.now)),
      ...(yield* settlingLayers),
    ];
    const lanes = yield* p.allLanes;
    // The repo's units, checked one of a kind each before the tick writes anything on GitHub. A
    // stack whose read still lists a layer seen merged waits for the read to catch up: one queued
    // keeps its entry as it was.
    const unitsOf = (read: typeof snap) =>
      Effect.tap(
        units(
          repo,
          read.labeled.filter((pr) => !merged.includes(pr.number)),
        ),
        ({ all }) => oneKindEach(read, merged, all, lanes),
      );
    let { all, behind } = yield* unitsOf(snap);
    let moreToRequeue = false;
    if (tick) {
      const failed = snap.failed.filter((pr) => !merged.includes(pr.number));
      const pass = yield* requeue(repo, failed, labels, p);
      moreToRequeue = pass.more;
      // So a PR queued again joins on this tick, read with its new labels, and not on the next.
      if (pass.requeued) {
        snap = yield* gh.snapshot(repo, labels);
        ({ all, behind } = yield* unitsOf(snap));
      }
      // So people find the labels in GitHub's picker, not only in the docs.
      for (const spec of RepoConfig.labelSpecs(labels)) {
        if (snap.missingLabels.includes(spec.name)) yield* gh.createLabel(repo, spec);
      }
      p.forgetMerged(p.now);
    }
    const labeled = snap.labeled.filter((pr) => !merged.includes(pr.number));
    // A fork PR labeled again waits afresh for its pin.
    p.keepForkWaits(labeled.map((pr) => pr.number));
    // Housekeeping only: whether a pin stands is asked of the PR's timeline. The table holds the
    // trigger's pins, and a pin of a PR not labeled goes a day after its labelling.
    const store = yield* RepoStore;
    if (!Option.contains(yield* store.meta(META.trigger), labels.trigger)) {
      p.setMeta(META.trigger, labels.trigger);
    }
    const shown = snap.labeled.map((pr) => pr.number);
    for (const pin of yield* store.labelRows) {
      // Retry marks share the table under their own names: never swept as pins.
      if (RepoConfig.isRetryMark(pin.label)) continue;
      // A head saved without its labelling's time is no pin: it goes once its PR is unlabeled.
      const old =
        !shown.includes(pin.pr) &&
        Option.match(pin.at, { onNone: () => true, onSome: (at) => p.now - at >= ms(KEEP_FOR) });
      if (pin.label !== labels.trigger || old) p.clearLabelHead(pin.pr, pin.label);
    }
    // So is a fork's count of failures: kept while it is labeled, its count for good.
    for (const failing of yield* (yield* QueueStore).failingUnder(FORK_FAILURES)) {
      const old = !shown.includes(failing.pr) && p.now - failing.since >= ms(KEEP_FOR);
      if (old) p.clearFailing(FORK_FAILURES, failing.pr);
    }
    // So are getting ready's marks: kept while their PR, or stack, is queued, whatever their age;
    // one of a PR no longer queued goes a day after it was set.
    const queued = new Set<number>([...shown, ...all.map((u) => u.number)]);
    for (const mark of yield* (yield* QueueStore).prepMarks) {
      if (!queued.has(mark.pr) && p.now - mark.at >= ms(KEEP_FOR))
        p.dropPrepMark(mark.pr as PrNumber, mark.kind);
    }
    // And the flakes, a refusal among them, as getting ready's marks; but kept by a layer's PR, so
    // kept while any layer of a unit read, of a lane's entry, or of a merge still settling is.
    const layered = new Set<number>([
      ...shown,
      ...all.flatMap((u) => u.layers.map((pr) => pr.number)),
      ...lanes.flatMap(([, l]) => l.entries.flatMap((e) => Lane.prs(e))),
      ...(yield* settlingLayers),
    ]);
    for (const flake of yield* (yield* QueueStore).flakes) {
      if (!layered.has(flake.pr) && p.now - flake.at >= ms(KEEP_FOR))
        p.dropFlake(flake.pr as PrNumber, flake.head, flake.kind);
    }
    const lagging = all.filter((u) => u.layers.some((pr) => merged.includes(pr.number)));
    const read = all.filter((u) => !lagging.includes(u));
    const labelled = yield* labelLayers(repo, labels, read, lanes, tick, (base) =>
      RepoConfig.queues(settings, base, snap.defaultBranch) ? base : snap.defaultBranch,
    );
    const us = labelled.kept;
    const left = [...labelled.left, ...lagging.map((u) => u.number)];
    const leftUnits = all.filter((u) => left.includes(u.number));
    const builders = yield* Builders;
    const summaries = new Map<PrNumber, Lane.PrSummary>();
    for (const [, lane] of lanes) yield* entrySummaries(lane.entries, summaries);
    for (const u of us) {
      for (const pr of u.layers) {
        summaries.set(pr.number, yield* builders.summary(pr.number, PullRequest.summary(pr)));
      }
    }
    const gated = yield* Effect.result((yield* Billing).gate(snap.private));
    const gate = Result.isSuccess(gated) ? gated.success : Option.none();
    const failed = Result.isFailure(gated) ? Option.some(gated.failure) : Option.none();
    const refused = Option.filter(failed, (e): e is NotPorted => e._tag === "NotPorted");
    const planUnread = Option.filter(
      failed,
      (e): e is BillingUnavailable => e._tag === "BillingUnavailable",
    );
    // What this read saw, recorded where the Rust records it: last, after the gate. Its failing,
    // however (a defect too), or taking past `RECORD_READ_WITHIN`, is said with the repo and its
    // cause, and the read goes on: the row is the dashboard's and the review's, not the queue's.
    // Only an interruption, as the alarm's wall time, stops the read.
    yield* status.setRepoRead(snap.private, settings).pipe(
      Effect.timeout(RECORD_READ_WITHIN),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("what the repo's read saw could not be recorded").pipe(
              Effect.annotateLogs({ repo: repo.toString(), why: Cause.pretty(cause) }),
            ),
      ),
    );
    return Option.some({
      settings,
      snap,
      units: us,
      left,
      removing: labelled.removing,
      leftUnits,
      behind,
      lanes,
      gate,
      refused,
      planUnread,
      summaries,
      moreToRequeue,
    });
  });

/**
 * The Rust's re-queue in `read_repo`: a failed PR ejected for its checks, whose head moved since,
 * and on whose new head CI finished with no required check failed, gets the trigger label back and
 * loses the failed one. Its head is the git ref's, read now, not the snapshot's, which may lag
 * behind a push: a re-queue on an older head's green checks would queue what was not checked. The
 * Rust reads every failed PR each tick; a Worker's calls are counted, so a tick reads at most
 * `REQUEUE_CHUNK`, in number order from the one after the last read, and goes on at once with the
 * rest. A read or a write GitHub fails skips its PR for this tick, and nothing remembers it: the
 * next tick decides again from what GitHub shows. The Rust fails the tick there. GitHub's rate
 * limit fails it here too.
 */
const requeue = (
  repo: RepoName,
  failed: ReadonlyArray<PullRequest.PullRequest>,
  labels: RepoConfig.Labels,
  p: Pending,
): Effect.Effect<{ readonly requeued: boolean; readonly more: boolean }, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const after = yield* metaNumber(META.requeueAfter);
    let read = 0;
    let last = after;
    let more = false;
    let requeued = false;
    for (const pr of [...failed].sort((a, b) => a.number - b.number)) {
      if (pr.number <= after) continue;
      const trigger = PullRequest.hasLabel(pr, labels.trigger);
      if (trigger || pr.isCrossRepository || Option.isSome(PullRequest.holdReason(pr))) continue;
      const ejected = Option.getOrElse(yield* p.labelHead(pr.number, retryKey(labels)), () => "");
      if (ejected === "" || ejected === pr.headRefOid) continue;
      if (read >= REQUEUE_CHUNK) {
        more = true;
        break;
      }
      read += 1;
      last = pr.number;
      const done = yield* Effect.result(
        Effect.gen(function* () {
          const head = yield* prHead(repo, pr);
          // What it needs is the rules of the branch it merges into: a stacked layer's own base is
          // the branch of the layer below, which has none of its own. Differs from the Rust on
          // purpose, which read the rules of the PR's own base.
          const into = PullRequest.mergesInto(pr);
          if (head === ejected || !(yield* passed(repo, into, head))) return false;
          yield* gh.addLabel(repo, pr.number, labels.trigger);
          yield* gh.removeLabel(repo, pr.number, labels.failed);
          return true;
        }),
      );
      if (Result.isFailure(done)) {
        if (done.failure._tag === "GitHubRateLimited") return yield* done.failure;
        yield* Effect.logWarning("could not queue a failed PR again", pr.number, done.failure);
        continue;
      }
      if (!done.success) continue;
      requeued = true;
      p.record(pr.number, "requeued", "its new head passed its checks");
      p.write({
        op: "comment",
        pr: pr.number,
        body: "CI on the new head finished with no required check failed. Queued again after the check failure.",
      });
    }
    const next = more ? last : 0;
    if (next !== after) p.setMeta(META.requeueAfter, String(next));
    return { requeued, more };
  });

/** Rust's check of a failed PR's new head: whether CI on it finished with no required check failed. */
const passed = (
  repo: RepoName,
  base: string,
  head: string,
): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const rules = yield* gh.branchRules(repo, base);
    const checks = yield* gh.checks(repo, head);
    // An optional status still pending, as a deploy preview, does not hold it.
    const requiredRunning =
      rules.checks.length === 0
        ? [...checks.byName.values()].some((s) => s === "Pending")
        : rules.checks.some((n) => checks.byName.get(n) === "Pending");
    if (checks.byName.size === 0 || requiredRunning) return false;
    if (Checks.verdict(checks, rules.checks)[0] === "Failed") return false;
    const running = Option.isSome(checks.workflowsRunning)
      ? checks.workflowsRunning.value
      : yield* gh.workflowsRunning(repo, head);
    return !running;
  });

/**
 * The membership labels a step writes before it commits, as the Rust writes them before it saves:
 * GitHub refusing one fails the step (`LabelsRefused`); its rate limit is the repo's, as ever.
 */
const labelWrites = <R>(
  writes: Effect.Effect<void, GitHubError, R>,
): Effect.Effect<void, LabelsRefused | GitHubRateLimited, R> =>
  Effect.catch(
    writes,
    (e): Effect.Effect<never, LabelsRefused | GitHubRateLimited> =>
      e._tag === "GitHubRateLimited"
        ? Effect.fail(e)
        : Effect.fail(new LabelsRefused({ reason: describe(e) })),
  );

/**
 * What may fail without failing its step, as the Rust's warnings do: `fallback`, and a warning.
 * Never a rate limit, which holds every call of the repo: that fails the step, always.
 */
const bestEffort = <A, E extends { readonly _tag: string }, R>(
  self: Effect.Effect<A, E, R>,
  fallback: A,
  what: string,
): Effect.Effect<A, GitHubRateLimited, R> =>
  Effect.catch(self, (e) =>
    e._tag === "GitHubRateLimited"
      ? Effect.fail(e as unknown as GitHubRateLimited)
      : Effect.as(Effect.logWarning(what, e), fallback),
  );

// Records and exits: Rust's `record`, `exit`, `exit_left`, `comment_left`.

/** What the step knows of each PR, for the exits it records. */
type Summaries = ReadonlyMap<PrNumber, Lane.PrSummary>;

const recordAll = (p: Pending, prs: ReadonlyArray<PrNumber>, kind: string, message: string) => {
  for (const n of prs) p.record(n, kind, message);
};

const exit = (
  p: Pending,
  summaries: Summaries,
  trunk: string,
  pr: PrNumber,
  outcome: string,
  detail: string,
  reason: Option.Option<string>,
  head: Option.Option<string>,
) => {
  p.record(pr, outcome, detail);
  p.exit({
    trunk,
    pr,
    outcome,
    detail,
    head,
    summary: summaries.get(pr) ?? Lane.emptyPrSummary,
    reason,
  });
};

/** The status comment of `pr`, after its earlier writes. */
const comment = (p: Pending, pr: PrNumber, body: string) => p.write({ op: "comment", pr, body });

/**
 * An entry leaves its trunk's lane, and with it all the lane keeps of it: the entry, as a suspect
 * of the bisect too (`Lane.remove`; `Lane.eject` ends the bisect it was the suspect of), a merge
 * intent naming it, and the trunk's count of its failures. A run is not the lane's: a lane step
 * ends its own.
 */
const leaveLane = (
  p: Pending,
  trunk: string,
  lane: Lane.Lane,
  number: PrNumber,
  how: "removed" | "ejected" = "removed",
): Lane.Lane => {
  p.clearFailing(trunk, number);
  const rest = { ...lane, merging: Option.filter(lane.merging, (m) => m.number !== number) };
  return how === "ejected" ? Lane.eject(rest, number) : Lane.remove(rest, number);
};

/**
 * Rust's `exit_left`: the PRs that left the queue without MergeLoop merging them. The `has_left`
 * guard is for a lane whose PR left while its entry stayed: the Rust's lanes can hold one, as a
 * tick cut short after an exit and before its lane was saved left it, and a lane carried over from
 * the Rust keeps it. A step here commits an exit with its lane, so it makes none of its own.
 */
const exitLeft = (
  repo: RepoName,
  p: Pending,
  summaries: Summaries,
  trunk: string,
  prs: ReadonlyArray<PrNumber>,
): Effect.Effect<Array<PrNumber>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const fresh: Array<PrNumber> = [];
    for (const n of prs) {
      if (yield* p.hasLeft(n)) continue;
      const pr = yield* gh.pullRequest(repo, n);
      if (pr.state === "MERGED") {
        p.rememberMerged(n, p.now + ms(MERGED_FOR));
        const sha = yield* gh.mergedAs(repo, n, pr.headRefOid);
        exit(
          p,
          summaries,
          trunk,
          n,
          "merged-outside",
          Option.getOrElse(sha, () => ""),
          Option.none(),
          Option.none(),
        );
      } else {
        exit(p, summaries, trunk, n, "dequeued", "left the queue", Option.none(), Option.none());
      }
      fresh.push(n);
    }
    return fresh;
  });

/**
 * Rust's `comment_left`: what each PR that left says, as GitHub shows it. `unlabeled` are PRs
 * whose label this step takes off: the Rust reads them after it did.
 */
const commentLeft = (
  repo: RepoName,
  p: Pending,
  label: string,
  prs: ReadonlyArray<PrNumber>,
  unlabeled: ReadonlyArray<PrNumber> = [],
): Effect.Effect<void, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    for (const n of prs) {
      const said = yield* Effect.gen(function* () {
        const pr = yield* gh.pullRequest(repo, n);
        if (pr.state === "MERGED") {
          const sha = yield* gh.mergedAs(repo, n, pr.headRefOid);
          return Option.some(
            Option.match(sha, {
              onSome: (sha) => `Merged outside MergeLoop as ${sha}.`,
              onNone: () => "Merged outside MergeLoop.",
            }),
          );
        }
        if (pr.state === "CLOSED") return Option.some("Left the queue: it was closed.");
        if (unlabeled.includes(n) || !PullRequest.hasLabel(pr, label)) {
          return Option.some(
            `Left the queue: the \`${label}\` label was removed. Add it again to queue it.`,
          );
        }
        return Option.none<string>();
      }).pipe((said) =>
        bestEffort(said, Option.none<string>(), "could not say that the PR left the queue"),
      );
      if (Option.isSome(said)) comment(p, n, said.value);
    }
  });

/**
 * Rust's `eject`: each PR's retry mark, its labels, then its comment and exit. The marks commit
 * first, on their own, as the Rust saves them before it writes the labels: an eviction after the
 * labels keeps them. A sync's ejection is marked with them (`ENDING`), for the next tick to finish
 * if its step is cut before its commit; a job's has its run's `ejecting`. The failed label goes on
 * every PR before the trigger label comes off any, where the Rust takes it off first: no read
 * between shows a PR with neither, nor a stack with a layer unlabeled, which would read as a
 * person taking it out of the queue.
 */
const eject = (
  repo: RepoName,
  p: Pending,
  summaries: Summaries,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  prs: ReadonlyArray<readonly [PrNumber, Option.Option<string>, boolean]>,
  why: string,
  reason: string,
  forked = false,
  /** A sync's: its ending is marked with the retry marks, with the entry holding its unit. */
  inSync?: { readonly entry: Stored | null },
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const labels = RepoConfig.labels(settings);
    // An ejection for its checks is queued again once a newer head passes them.
    const marks = new Pending(`${p.key}/marks`, p.now);
    const ending: Ending | undefined = inSync
      ? {
          entry: inSync.entry,
          kind: "eject",
          labels,
          trunk,
          why,
          reason,
          forked,
          prs: prs.map(([n, h, c]) => [n, Option.getOrNull(h), c] as const),
        }
      : undefined;
    for (const [n, head] of prs) {
      const judged = reason === "checks-failed" ? Option.getOrElse(head, () => "") : "";
      marks.setLabelHead(n, retryKey(labels), judged);
      if (ending !== undefined) marks.setLabelHead(n, ENDING, encodeEnding(ending));
    }
    yield* marks.commit(Option.none());
    if (ending !== undefined) return yield* finishEnding(repo, p, summaries, labels, ending);
    yield* ejectionLabels(repo, labels, prs);
    for (const [n, head] of prs) {
      p.clearLabelHead(n, labels.trigger);
      sayEjected(p, summaries, trunk, labels, n, head, why, reason, forked);
    }
  });

/**
 * An ejection's labels: the failed label on every PR, then the trigger off each that carries it.
 * Each write is as it was if made again.
 */
const ejectionLabels = (
  repo: RepoName,
  labels: RepoConfig.Labels,
  prs: ReadonlyArray<readonly [number, unknown, boolean, ...Array<unknown>]>,
): Effect.Effect<void, LoopError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    for (const [n] of prs) yield* labelWrites(gh.addLabel(repo, n as PrNumber, labels.failed));
    // Only off a layer that carries it: one asked of a layer without it could only be refused, and
    // leave the PRs carrying `failed` with nothing said.
    for (const [n, , carrying] of prs) {
      if (carrying) yield* labelWrites(gh.removeLabel(repo, n as PrNumber, labels.trigger));
    }
  });

/** What an ejection of `n` records once its labels are written: its comment and its exit. */
const sayEjected = (
  p: Pending,
  summaries: Summaries,
  trunk: string,
  labels: RepoConfig.Labels,
  n: PrNumber,
  head: Option.Option<string>,
  why: string,
  reason: string,
  forked: boolean,
) => {
  const again = forked
    ? forkAgain(labels.trigger, "to retry")
    : `Add \`${labels.trigger}\` again to retry.`;
  comment(p, n, `${why}\n\n${again}`);
  exit(p, summaries, trunk, n, "ejected", why, Option.some(reason), head);
};

// Fork PRs: Rust's `fork_pin`, `drop_fork` and `fork_block`.

/** Rust's `Pin`: what the queue does with a fork PR's head, as its pull ref shows it. */
type Pin =
  /** In the lane, at a head it may merge. */
  | { readonly kind: "keep" }
  /** Joins the lane at `head`, the one its label went on at. */
  | { readonly kind: "join"; readonly head: string }
  /** Not yet in the lane: its pin has not come, or the pull ref does not show it yet. */
  | { readonly kind: "wait" }
  /** Leaves the queue. */
  | { readonly kind: "drop"; readonly drop: string; readonly why: string };

/**
 * Rust's `fork_pin`: what a fork PR's author pushed after a maintainer queued it, nobody queued.
 * The queue merges only the head the label went on at, and the heads it published itself. The pin
 * comes from the `labeled` webhook; without webhooks no fork is queued. Rust's
 * `Unpinned` is the stored wait: it starts at the first read that waits, and ends when the PR joins
 * or is dropped, or a read finds the PR no longer labeled (`readRepo`).
 */
const forkPin = (
  lane: Lane.Lane,
  pr: PullRequest.PullRequest,
  trigger: string,
  p: Pending,
): Effect.Effect<Pin, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const head = pr.headRefOid;
    const entry = lane.entries.find((e) => e.number === pr.number);
    const row = yield* forkLabelling(pr.number, trigger, p);
    if (row === "no-webhooks") return unpinned("no-webhooks");
    const standing = pinStanding(row, pr, trigger);
    if (entry !== undefined) {
      // An entry with no head was queued before forks were pinned: no head of it is known queued.
      if (entry.heads.length === 0) return unpinned("none");
      // A read that has yet to show the labelling keeps the entry; the job asks again.
      if (!pinnedAt(row, entry)) return unpinned("gone");
      if (standing === "gone" || standing === "ambiguous" || standing === "unreadable") {
        return unpinned(standing);
      }
      if (entry.heads.includes(head)) return { kind: "keep" } as const;
      return {
        kind: "drop",
        drop: "pushed",
        why: "new commits were pushed to it after it was queued",
      } as const;
    }
    const pin =
      standing === "stands" && Option.isSome(row) ? Option.some(row.value.head) : Option.none();
    if (Option.contains(pin, head)) {
      p.endForkWait(pr.number);
      return { kind: "join", head } as const;
    }
    // A labelling the timeline shows too close after another, or past what it lists, or among
    // items it cannot tell, stays so: no later read mends it, so nothing is waited for.
    if (standing === "ambiguous" || standing === "unreadable") return unpinned(standing);
    // The webhook may come after the poll, the timeline lag the label, and the pull ref the push.
    const since = yield* p.forkWait(pr.number);
    if (Option.isNone(since)) p.startForkWait(pr.number, p.now);
    const waited = Option.match(since, { onNone: () => 0, onSome: (t) => p.now - t });
    if (waited < ms(PIN_WAIT)) return { kind: "wait" } as const;
    // The wait ends with the drop, once GitHub took its labels: it says what was wrong.
    if (Option.isSome(pin)) {
      return {
        kind: "drop",
        drop: "pushed",
        why: "new commits were pushed to it after its label went on",
      } as const;
    }
    return unpinned(Option.isNone(row) ? "none" : standing === "stands" ? "gone" : standing);
  });

/**
 * How far apart a `labeled` delivery's time, its payload's `pull_request.updated_at`, and its
 * labelling's `createdAt` on the PR's timeline may be. Assumed of GitHub, to be set by the live
 * checks under "at cutover": `updated_at` is written in the same request as the label, so at most
 * `LABEL_TIME_LATE` after the event (two writes across a second's boundary, another change to the
 * PR before the payload is built), and at most `LABEL_TIME_EARLY` before it (the two writes in the
 * other order across a boundary). A delivery outside them is never matched to its labelling: the
 * fork fails closed.
 */
export const LABEL_TIME_LATE = Duration.seconds(2);
export const LABEL_TIME_EARLY = Duration.seconds(1);
/**
 * How long before a pin's labelling the trigger must have had no other event on the PR. A pin
 * stands only then: so a delivery whose time runs up to this late, past `LABEL_TIME_LATE`, is never
 * matched to a later labelling, as a relabel's unlabelling falls inside it. Only liveness rests on
 * `LABEL_TIME_LATE`; safety rests on no delivery running later than this. A maintainer who puts
 * the label back within it of taking it off, or of MergeLoop taking it off, is told to wait.
 */
export const LABEL_QUIET = Duration.seconds(30);
/**
 * How many label events the read of a PR returns, of every label, newest last: GraphQL's
 * `timelineItems(last: 20, itemTypes: [LABELED_EVENT, UNLABELED_EVENT])`. A read with this many
 * may have lost older ones: what it no longer shows is never taken for absent.
 */
export const TIMELINE_EVENTS = 20;

/** Whether the read's timeline may have cut off events of any label at or after `since`. */
const cutOff = (pr: PullRequest.PullRequest, since: number): boolean => {
  const [oldest] = pr.labelEvents;
  return (
    pr.labelEvents.length >= TIMELINE_EVENTS &&
    oldest !== undefined &&
    (oldest.kind === "unreadable" || oldest.at >= since)
  );
};

/** A label event the read could tell: of a named label, at a time. */
type Told = Exclude<PullRequest.LabelEvent, { readonly kind: "unreadable" }>;

/**
 * Whether a pin stands, asked of the PR's timeline as read. GitHub cannot put on a label that is
 * on, so a second labelling always follows an unlabelling: a pin stands when the label's last
 * event is a labelling within the window of the pin's time (`LABEL_TIME_LATE` before it to
 * `LABEL_TIME_EARLY` after), no other event of the label falls in that window or after, and the
 * read has not cut off events from the window's start.
 * - `stands`: so.
 * - `lags`: the read shows nothing of the label from the window's start on, as a read behind the
 *   delivery does: a fork waits for it, a queued one keeps its place, and no merge is asked.
 * - `gone`: no pin, or the label taken off, or put on again, after the window.
 * - `ambiguous`: another event of the label inside the window, two deliveries of one time at two
 *   heads, or a read cut off inside it: it cannot tell which labelling the pin is of.
 * - `unreadable`: the timeline as read has an item it cannot tell (`LabelEvent`'s `unreadable`),
 *   which may be any label's event at any time: no pin stands while it shows.
 */
const pinStanding = (
  row: Option.Option<{ readonly head: string; readonly at: number }>,
  pr: PullRequest.PullRequest,
  label: string,
): Standing => {
  if (Option.isNone(row)) return "gone";
  if (row.value.head === "") return "ambiguous";
  if (pr.labelEvents.some((e) => e.kind === "unreadable")) return "unreadable";
  const at = row.value.at;
  const from = at - ms(LABEL_TIME_LATE);
  const until = at + ms(LABEL_TIME_EARLY);
  const events = pr.labelEvents.filter(
    (e): e is Told => e.kind !== "unreadable" && e.label === label,
  );
  const last = events.at(-1);
  if (last === undefined || last.at < from) return cutOff(pr, from) ? "ambiguous" : "lags";
  if (last.at > until || last.kind !== "labeled") return "gone";
  const prev = events.at(-2);
  const lo = Math.min(last.at, at) - ms(LABEL_QUIET);
  if (prev !== undefined && prev.at >= lo) return "ambiguous";
  if (cutOff(pr, lo)) return "ambiguous";
  return "stands";
};

type Standing = "stands" | "lags" | "gone" | "ambiguous" | "unreadable";

/** Whether the pin is the head the entry joined at. */
const pinnedAt = (
  row: Option.Option<{ readonly head: string; readonly at: number }>,
  entry: Lane.Entry,
): boolean => {
  const [joined] = entry.heads;
  return joined !== undefined && Option.exists(row, (r) => r.head === joined);
};

/**
 * Whether a queued fork may merge now: its pin is the head it joined at, and the timeline of
 * `pr` as just read says that labelling is the last thing that happened to the label. `None`
 * when it may; else why not, for its drop.
 */
const pinRefusal = (
  entry: Lane.Entry,
  pr: PullRequest.PullRequest,
  trigger: string,
  p: Pending,
): Effect.Effect<Option.Option<Unpinned>, LoopError, LoopEnv> =>
  Effect.map(forkLabelling(entry.number, trigger, p), (row) => {
    if (row === "no-webhooks") return Option.some<Unpinned>("no-webhooks");
    if (Option.isNone(row)) return Option.some<Unpinned>("none");
    if (!pinnedAt(row, entry)) return Option.some<Unpinned>("gone");
    const standing = pinStanding(row, pr, trigger);
    return standing === "stands" ? Option.none() : Option.some(standing);
  });

/** Why a fork has no pin that stands. */
type Unpinned = Standing | "none" | "no-webhooks";

/**
 * A fork PR's pin, as every decision about a fork reads it: its join, each step of its job, and
 * the screening of its merge. Only a delivery says which head a maintainer labeled, so without
 * webhooks there is none, and no fork is queued, runs or merges.
 */
const forkLabelling = (
  pr: PrNumber,
  trigger: string,
  p: Pending,
): Effect.Effect<
  Option.Option<{ readonly head: string; readonly at: number }> | "no-webhooks",
  LoopError,
  LoopEnv
> =>
  Effect.gen(function* () {
    if (!(yield* QueueConfig).webhooks) return "no-webhooks" as const;
    // A head saved without its labelling's time, as a server that does not keep it saves one, is
    // no pin: the fork waits for a delivery that says when, as for none.
    return Option.flatMap(yield* p.labelling(pr, trigger), (r) =>
      Option.map(r.at, (at) => ({ head: r.head, at })),
    );
  });

/** Why a fork without a pin that stands leaves, as what MergeLoop found. */
const unpinnedWhy = (why: Unpinned): string => {
  switch (why) {
    case "no-webhooks":
      return "MergeLoop queues a PR from a fork only when GitHub sends it webhooks, which say which commits its label went on at; this MergeLoop receives none";
    case "none":
      return "GitHub sent no webhook for its label, so MergeLoop cannot tell which commits were queued";
    case "ambiguous":
      return `GitHub's record of its label shows another change to the label within ${Duration.toSeconds(LABEL_QUIET)} seconds before it went on, or more label changes than MergeLoop reads, so MergeLoop cannot tell which commits were queued`;
    case "unreadable":
      return "GitHub's record of its labels has an entry MergeLoop cannot read, as a deleted label may leave, so MergeLoop cannot tell which commits were queued";
    case "lags":
      return "GitHub has not yet shown the labelling MergeLoop recorded for it, so MergeLoop cannot tell which commits were queued";
    case "gone":
    case "stands":
      return "its label was taken off, or put on again, since the head MergeLoop recorded for it, so MergeLoop cannot tell which commits were queued";
  }
};

const unpinned = (why: Unpinned) =>
  ({ kind: "drop", drop: "unpinned", why: unpinnedWhy(why) }) as const;

/**
 * Rust's `drop_fork`: takes a fork PR out of the queue, for a maintainer to queue it as it is now.
 * The labels are written first, before the step commits: a refusal fails it (`LabelsRefused`)
 * with nothing recorded, and the PR's wait for its pin, if it had one, goes on. The Rust recorded
 * the drop before its labels, and had forgotten the wait: a refusal there recorded a drop that
 * did not happen, and the PR waited `PIN_WAIT` afresh. A sync's drop is marked before its labels
 * (`ENDING`), for the next tick to finish if its step is cut before its commit.
 */
const dropFork = (
  repo: RepoName,
  p: Pending,
  settings: RepoConfig.RepoSettings,
  n: PrNumber,
  kind: string,
  why: string,
  /** A sync's: its ending is marked before its labels, with the entry holding its unit. */
  inSync?: { readonly summaries: Summaries; readonly entry: Stored | null },
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const labels = RepoConfig.labels(settings);
    if (inSync !== undefined) {
      const ending: Ending = { kind: "drop", labels, why, drop: kind, entry: inSync.entry };
      const mark = new Pending(`${p.key}/marks`, p.now);
      mark.setLabelHead(n, ENDING, encodeEnding(ending));
      yield* mark.commit(Option.none());
      return yield* finishEnding(repo, p, inSync.summaries, labels, ending, n);
    }
    // The priority label first: a stop between the two leaves the PR queued, for the next tick to
    // drop again, never out of the queue still carrying it. The Rust's took the trigger off first.
    yield* labelWrites(gh.removeLabel(repo, n, labels.priority));
    yield* labelWrites(gh.removeLabel(repo, n, labels.trigger));
    sayDropped(p, labels, n, kind, why);
  });

/** What a fork's drop records once its labels are written: its event and its comment. */
const sayDropped = (
  p: Pending,
  labels: RepoConfig.Labels,
  n: PrNumber,
  kind: string,
  why: string,
) => {
  p.record(n, kind, why);
  p.endForkWait(n);
  p.clearLabelHead(n, labels.trigger);
  comment(
    p,
    n,
    `Dequeued: ${why}. MergeLoop merges a PR from a fork only as it was when its label went on. ${forkAgain(labels.trigger, "to queue it as it is now")}`,
  );
};

/**
 * Finishes an ending a sync decided and marked (`ENDING`), as the step that decided it does right
 * after its mark commits: its labels, each as it was if made again, then its records and the mark
 * cleared (`endingRecords`). It changes no lane: that step's own `Lane.sync` takes the ending's
 * entry out, with its PRs dropped. A refused label write fails it (`LabelsRefused`): the sync sets
 * the unit aside, as main's does, and the mark stays, as some of its labels may be written, for
 * the next tick to finish (`finishMarks`).
 */
const finishEnding = (
  repo: RepoName,
  p: Pending,
  summaries: Summaries,
  labels: RepoConfig.Labels,
  ending: Ending,
  dropped: PrNumber = 0 as PrNumber,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    yield* endingLabels(repo, labels, ending, dropped, new Set());
    endingRecords(p, summaries, labels, ending, dropped, new Set());
  });

/** An ending's own PRs: an ejection's, or the dropped PR. */
const endingPrs = (ending: Ending, dropped: PrNumber): ReadonlyArray<PrNumber> =>
  ending.kind === "eject" ? ending.prs.map(([n]) => n as PrNumber) : [dropped];

/** An ending's labels, each as it was if made again: none on a PR that left (`left`). */
const endingLabels = (
  repo: RepoName,
  labels: RepoConfig.Labels,
  ending: Ending,
  dropped: PrNumber,
  left: ReadonlySet<PrNumber>,
): Effect.Effect<void, LoopError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    if (ending.kind === "eject") {
      yield* ejectionLabels(
        repo,
        labels,
        ending.prs.filter(([n]) => !left.has(n as PrNumber)),
      );
    } else if (!left.has(dropped)) {
      // The priority label first: a stop between the two leaves the PR queued, for the next tick to
      // drop again, never out of the queue still carrying it.
      yield* labelWrites(gh.removeLabel(repo, dropped, labels.priority));
      yield* labelWrites(gh.removeLabel(repo, dropped, labels.trigger));
    }
  });

/**
 * What an ending's mark records, as the step that decided it commits it: each PR's exit or event,
 * comment and pin, and the mark cleared; nothing of a PR that left (`left`), which leaves as any
 * PR that left does.
 */
const endingRecords = (
  p: Pending,
  summaries: Summaries,
  labels: RepoConfig.Labels,
  ending: Ending,
  dropped: PrNumber,
  left: ReadonlySet<PrNumber>,
) => {
  for (const n of endingPrs(ending, dropped)) {
    p.clearLabelHead(n, ENDING);
    if (left.has(n)) continue;
    if (ending.kind === "drop") {
      sayDropped(p, labels, n, ending.drop, ending.why);
      continue;
    }
    const head = ending.prs.find(([m]) => m === n)?.[1] ?? null;
    p.clearLabelHead(n, labels.trigger);
    const { trunk, why, reason, forked } = ending;
    sayEjected(p, summaries, trunk, labels, n, Option.fromNullishOr(head), why, reason, forked);
  }
};

/** Whether a cut step left an ending marked: then the repo syncs nothing until it is finished. */
const endingsMarked: Effect.Effect<boolean, StoreError, RepoStore> = Effect.map(
  Effect.flatMap(RepoStore, (store) => store.labelRows),
  (rows) => rows.some((r) => r.label === ENDING),
);

/**
 * Finishes every ending a cut step left marked (`ENDING`), and nothing else: a tick that finds one
 * does this alone, and the next tick reads the repo afresh, with no mark, on main's path. Each
 * ending as its record says: its labels and records (`finishEnding`), and its lane change as the
 * deciding sync's `Lane.sync` made it: the recorded entry leaves the stored lane of its trunk
 * (`leaveLane`) and each of the unit's PRs is exited (`exitLeft`), every other entry left as it
 * is. GitHub is read for each PR's own state alone: one merged, closed or gone gets no label, and
 * an exit and its word of leaving only with an enqueue open; one gone is never read again. A
 * refused label write fails the tick and the marks stay, cut or not: the repo's queue waits until
 * the ending's labels can be written. Main's sync sets only the refused unit aside and syncs on,
 * and its next tick decides the unit again from what GitHub shows (`sameAsMain`, named there).
 */
const finishMarks = (repo: RepoName, p: Pending): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const store = yield* RepoStore;
    const builders = yield* Builders;
    const rows = (yield* store.labelRows).filter((r) => r.label === ENDING);
    // The repo read as every tick reads it, and nothing decided of it: after a cut, the queue never
    // acts on the read nearest the interrupted writes, but on the next tick's. A snapshot that still
    // lags them one tick later is acted on, as on main, where the same lag makes an uncut ejection
    // record twice (`syncEndingLagAsMain`).
    const [first] = rows;
    if (first !== undefined) yield* gh.snapshot(repo, decodeEnding(first.head).labels);
    const seen = new Set<PrNumber>();
    for (const row of rows) {
      if (seen.has(row.pr)) continue;
      const ending = decodeEnding(row.head);
      const { labels } = ending;
      const prs = endingPrs(ending, row.pr);
      for (const n of prs) seen.add(n);
      const summaries = new Map<PrNumber, Lane.PrSummary>();
      const left = new Set<PrNumber>();
      const gone = new Set<PrNumber>();
      for (const n of ending.entry?.prs ?? prs) {
        const read = yield* Effect.result(gh.pullRequest(repo, n as PrNumber));
        if (Result.isSuccess(read)) {
          const pr = read.success;
          summaries.set(pr.number, yield* builders.summary(pr.number, PullRequest.summary(pr)));
          if (pr.state !== "OPEN") left.add(pr.number);
        } else if (read.failure._tag === "GitHubNotFound" && read.failure.pr === n) {
          left.add(n as PrNumber);
          gone.add(n as PrNumber);
        } else return yield* read.failure;
      }
      yield* endingLabels(repo, labels, ending, row.pr, left);
      endingRecords(p, summaries, labels, ending, row.pr, left);
      if (ending.entry === null) continue;
      const { trunk, number } = ending.entry;
      const lane = yield* p.loadLane(trunk);
      if (!lane.entries.some((e) => e.number === number)) continue;
      p.saveLane(trunk, leaveLane(p, trunk, lane, number as PrNumber));
      // Each of the unit's PRs exits as main's `Lane.sync` exits it (`exitLeft`). One that left,
      // which main's sync never reads, exits and says how it left only with an enqueue open: one
      // GitHub no longer has is not read again.
      const exiting: Array<PrNumber> = [];
      for (const n of ending.entry.prs.map((m) => m as PrNumber)) {
        if (!left.has(n)) exiting.push(n);
        else if (Option.isNone(yield* store.lastEnqueued(n)) || (yield* p.hasLeft(n))) continue;
        else if (gone.has(n))
          exit(p, summaries, trunk, n, "dequeued", "left the queue", Option.none(), Option.none());
        else exiting.push(n);
      }
      const fresh = yield* exitLeft(repo, p, summaries, trunk, exiting);
      // The ending's own PRs say why in their comment; one that left since says how it left.
      yield* commentLeft(
        repo,
        p,
        labels.trigger,
        fresh.filter((m) => left.has(m)),
      );
    }
  });

/**
 * What a fork's comment asks of a maintainer: the label again, no sooner than `LABEL_QUIET` after
 * it came off, as one sooner is a labelling MergeLoop cannot tell from the one before.
 */
const forkAgain = (trigger: string, what: string): string =>
  `Wait ${Duration.toSeconds(LABEL_QUIET)} seconds after its label came off, then add \`${trigger}\` again ${what}: MergeLoop cannot tell a labelling sooner than that from the one before.`;

/** Rust's `Block`: what stops the queue from taking a fork PR on. */
type Block =
  /** A maintainer, or the author, can lift it without a push. */
  | { readonly kind: "hold"; readonly hold: Hold.Hold }
  /** Only the author's push can mend it, which drops the PR from the queue anyway. */
  | { readonly kind: "eject"; readonly why: string };

/**
 * Rust's `fork_block`: why the queue cannot take fork PR `pr` on now, onto `trunk` at `trunkSha`.
 * A PR already on the trunk, or that merges as it is, needs nothing pushed to its fork.
 */
const forkBlock = (
  repo: RepoName,
  trunk: string,
  trunkSha: string,
  pr: PullRequest.PullRequest,
  settings: RepoConfig.RepoSettings,
): Effect.Effect<Option.Option<Block>, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    if (yield* gh.awaitingApproval(repo, pr.headRefOid)) {
      return Option.some<Block>({ kind: "hold", hold: { kind: "workflow_approval" } });
    }
    if (!(yield* gh.behind(repo, trunkSha, pr.headRefOid))) return Option.none();
    if (yield* greenAndClean(repo, trunk, pr, settings)) return Option.none();
    const rebaseIt = `rebase it onto \`${trunk}\` yourself`;
    const eject = (why: string) => Option.some<Block>({ kind: "eject", why });
    if (Option.isNone(pr.headRepository)) {
      return eject(
        `it is behind \`${trunk}\`, and its fork is gone, so MergeLoop cannot push a rebase`,
      );
    }
    if (pr.headRepository.value.owner.kind === "Organization") {
      return eject(
        `it is behind \`${trunk}\`, and MergeLoop cannot push to a fork that an organization owns: ${rebaseIt}`,
      );
    }
    if (yield* gh.changesMatching(repo, pr.number, [".github/workflows/"], false)) {
      return eject(
        `it is behind \`${trunk}\`, and it changes workflow files, which GitHub does not let MergeLoop push to a fork: ${rebaseIt}`,
      );
    }
    if (!pr.maintainerCanModify) {
      return Option.some<Block>({ kind: "hold", hold: { kind: "fork_edits_off", trunk } });
    }
    return Option.none();
  });

/** What GitHub's one authority on a layer's merge says of it, with the head it merged at. */
type Confirmed =
  | { readonly kind: "merged"; readonly head: string }
  | { readonly kind: "notMerged" }
  | { readonly kind: "unconfirmed" };

/**
 * A layer of a merged stack, as REST's pull says it: merged or not merged by GitHub's `merged`
 * alone, never by a head or by another read agreeing. The head it merged at is recorded, never a
 * condition. A read that fails confirms neither; GitHub's rate limit fails the step, as ever.
 */
const confirmLayer = (
  repo: RepoName,
  n: PrNumber,
): Effect.Effect<Confirmed, GitHubRateLimited, GitHub> =>
  bestEffort(
    Effect.map(
      Effect.flatMap(GitHub, (gh) => gh.mergeState(repo, n)),
      (state): Confirmed =>
        state.merged ? { kind: "merged", head: state.head } : { kind: "notMerged" },
    ),
    { kind: "unconfirmed" } as Confirmed,
    "could not read whether a stack's layer merged",
  );

/**
 * The merges of stacks with layers no step could yet confirm merged or not: kept until each is
 * one or the other, and asked of again by each tick.
 */
const Settling = Schema.Array(
  Schema.Struct({
    trunk: Schema.String,
    top: PrNumber,
    sha: Schema.String,
    prs: Schema.Array(PrNumber),
    summaries: Schema.Array(Schema.Tuple([PrNumber, Lane.PrSummary])),
  }),
);
type Settling = typeof Settling.Type;
const SettlingJson = Schema.fromJsonString(Settling);
const encodeSettling = Schema.encodeSync(SettlingJson);
const decodeSettling = Schema.decodeUnknownSync(SettlingJson);

const settlingMerges: Effect.Effect<Settling, StoreError, RepoStore> = Effect.map(
  Effect.flatMap(RepoStore, (s) => s.meta(META.settling)),
  (v) => (Option.isSome(v) && v.value !== "" ? decodeSettling(v.value) : []),
);

/** The layers of stacks whose merges are still settling: no read queues them meanwhile. */
const settlingLayers: Effect.Effect<ReadonlyArray<PrNumber>, StoreError, RepoStore> = Effect.map(
  settlingMerges,
  (merges) => merges.flatMap((m) => m.prs),
);

/**
 * Rust's `merged`, with `exit_once`, for the merge of `top` as `sha`. A merge of a stack's top
 * proves nothing of a layer that left it meanwhile: each other PR of `recorded` is confirmed
 * merged first, and one confirmed not merged stays as it is, labelled. One confirmed neither way
 * is kept with the merge in `META.settling`, for the tick to ask of again: never dropped.
 */
/**
 * A fork's job starts: it spends one, counted for the labelling its pin is of. Whether it has spent
 * `FORK_SPEND` already, so is ejected rather than run. Only a new labelling, or a merge, starts the
 * count again.
 */
const spendForkStart = (
  p: Pending,
  pr: PrNumber,
  trigger: string,
): Effect.Effect<boolean, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const labelled = Option.flatMap(yield* p.labelling(pr, trigger), (r) => r.at);
    const known = yield* (yield* QueueStore).forkSpent(pr);
    const spent = Option.match(known, {
      onNone: () => 0,
      onSome: (k) => (Option.contains(labelled, k.labelled) ? k.spent : 0),
    });
    if (spent >= FORK_SPEND) return true;
    p.spendFork(
      pr,
      Option.orElse(labelled, () => Option.some(0)),
      1,
    );
    return false;
  });

const overspentWhy = `its jobs and rebases since its label went on reached ${FORK_SPEND}`;

/** What a fork's job waits on once its spend reached `FORK_SPEND`: its ejection. */
const overspent = {
  kind: "eject",
  reason: encodeReason({ kind: "Fork", reason: overspentWhy }),
} as const;

const merged = (
  repo: RepoName,
  p: Pending,
  summaries: Summaries,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  recorded: ReadonlyArray<PrNumber>,
  top: PrNumber,
  sha: string,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const prs: Array<readonly [PrNumber, Option.Option<string>]> = [];
    const unconfirmed: Array<PrNumber> = [];
    for (const n of recorded) {
      if (n === top) {
        prs.push([n, Option.none()]);
        continue;
      }
      const confirmed = yield* confirmLayer(repo, n);
      if (confirmed.kind === "merged") prs.push([n, Option.some(confirmed.head)]);
      if (confirmed.kind === "unconfirmed") unconfirmed.push(n);
      // Let go, not merged: its notes were for a merge comment it will not get, as `settle`'s.
      if (confirmed.kind === "notMerged") p.forgetFlakes(n);
    }
    yield* finalize(repo, p, summaries, trunk, settings, prs, sha);
    if (unconfirmed.length > 0) {
      const settling = yield* settlingMerges;
      const record = {
        trunk,
        top,
        sha,
        prs: unconfirmed,
        summaries: unconfirmed.map((n) => [n, summaries.get(n) ?? Lane.emptyPrSummary] as const),
      };
      p.setMeta(META.settling, encodeSettling([...settling, record]));
    }
  });

/**
 * The tick's part of `merged`: each layer still settling is asked of again, finalized once
 * confirmed merged, let go once confirmed not merged, and kept while neither.
 */
const settle = (
  repo: RepoName,
  p: Pending,
  settings: RepoConfig.RepoSettings,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const settling = yield* settlingMerges;
    if (settling.length === 0) return;
    const kept: Array<Settling[number]> = [];
    for (const m of settling) {
      const prs: Array<readonly [PrNumber, Option.Option<string>]> = [];
      const unconfirmed: Array<PrNumber> = [];
      for (const n of m.prs) {
        const confirmed = yield* confirmLayer(repo, n);
        if (confirmed.kind === "merged") prs.push([n, Option.some(confirmed.head)]);
        if (confirmed.kind === "unconfirmed") unconfirmed.push(n);
        // Let go, not merged: its notes were for a merge comment it will not get.
        if (confirmed.kind === "notMerged") p.forgetFlakes(n);
      }
      yield* finalize(repo, p, new Map(m.summaries), m.trunk, settings, prs, m.sha);
      if (unconfirmed.length > 0) {
        kept.push({
          ...m,
          prs: unconfirmed,
          summaries: m.summaries.filter(([n]) => unconfirmed.includes(n)),
        });
      }
    }
    p.setMeta(META.settling, kept.length === 0 ? "" : encodeSettling(kept));
  });

/**
 * The exits of `merges`, confirmed merged in the merge `sha`, each with the head GitHub says it
 * merged at, if it said one. Their labels come off before the step
 * commits, as the Rust's before it saves, the failed label too, which an ejection half written and
 * overtaken may have left: a merged PR carries none. Their comments go after the commit. The queue
 * remembers each merge for `MERGED_FOR`, for the reads that still show it open.
 */
const finalize = (
  repo: RepoName,
  p: Pending,
  summaries: Summaries,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  merges: ReadonlyArray<readonly [PrNumber, Option.Option<string>]>,
  sha: string,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = merges.map(([n]) => n);
    for (const [n, head] of merges) {
      p.rememberMerged(n, p.now + ms(MERGED_FOR));
      if (yield* p.hasLeft(n)) {
        yield* Effect.logInfo("already left the queue", n);
        continue;
      }
      exit(p, summaries, trunk, n, "merged", sha, Option.none(), head);
    }
    for (const n of prs) {
      const note = yield* Flakes.notes(p, n);
      comment(
        p,
        n,
        Option.match(note, {
          onSome: (note) => `Merged as ${sha}.\n\n${note}`,
          onNone: () => `Merged as ${sha}.`,
        }),
      );
    }
    // Forgotten with the exit, as its step commits (`Pending`): one cut short says them again.
    const labels = RepoConfig.labels(settings);
    for (const n of prs) {
      for (const label of [labels.trigger, labels.priority, labels.failed]) {
        yield* labelWrites(gh.removeLabel(repo, n, label));
      }
      p.clearLabelHead(n, labels.trigger);
      p.clearFailing(FORK_FAILURES, n);
    }
  });

// The tick: Rust's `tick` and `tick_lane`, up to the start of a job.

/** What a step did, for the scheduler and its tests. */
export type StepResult =
  /** Nothing to do. */
  | "idle"
  /** A job goes on, at its next wakeup. */
  | "continue"
  /** A lane's job ended: Rust's `Ran::Job`. */
  | "finished";

/**
 * Rust's `tick`. The repo's part commits first: what it read, and the failed PRs it queued again.
 * Then each idle trunk syncs and may start its job, and commits on its own, so a trunk that fails
 * takes none of the others' work with it. A trunk that runs a job is its run's to sync. The tick's
 * wakeup is taken only once every trunk had its turn: a tick cut short runs again. GitHub's rate
 * limit ends the tick, and commits with its end. Returns each trunk that failed, with why.
 */
export const tickStep = (
  repo: RepoName,
  due: readonly [string, number],
  seq: number,
  now: number,
): Effect.Effect<ReadonlyArray<readonly [string, LoopError]>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const poll = ms((yield* QueueConfig).poll);
    const key = `${due[0]}@${seq}`;
    const repoPart = new Pending(key, now);
    repoPart.setMeta(META.steps, String(seq + 1));
    // A cut step left an ending marked: this tick finishes it and does nothing else (`finishMarks`),
    // and the next, at once, reads the repo afresh. After a cut, one tick syncs nothing.
    if (yield* endingsMarked) {
      yield* finishMarks(repo, repoPart);
      repoPart.arm(TICK, now);
      yield* repoPart.commit(Option.some(due));
      return [];
    }
    repoPart.setMeta(META.ticks, String((yield* metaNumber(META.ticks)) + 1));
    repoPart.setMeta(META.tickAt, String(now));
    repoPart.prune(now - ms(KEEP_FOR));
    repoPart.pruneStickyComments(now - ms(KEEP_STATUS_FOR));
    const found = yield* readRepo(repo, repoPart, true);
    const ticksDone = (yield* metaNumber(META.ticksDone)) + 1;
    const end = new Pending(key, now);
    end.setMeta(META.ticksDone, String(ticksDone));
    if (Option.isNone(found)) {
      repoPart.absorb(end);
      repoPart.arm(TICK, now + poll);
      yield* repoPart.commit(Option.some(due));
      return [];
    }
    yield* settle(repo, repoPart, found.value.settings);
    yield* repoPart.commit(Option.none());
    const read = found.value;
    const failures: Array<readonly [string, LoopError]> = [];
    // When the tick runs next: a poll on, or at once for the failed PRs it left to read.
    let next = read.moreToRequeue ? now : now + poll;
    const visited = new Set<string>();
    const q = yield* QueueStore;
    // Each rerun row's PR, read once for the tick, and the rows its passes worked.
    const queued = queuedOf(read);
    const tick: RerunTick = { worked: new Set(), synced: new Set() };
    let all = true;
    const beside = (b: Omit<Beside, "queued" | "tick">) =>
      Effect.flatMap(Prep, (prep) => prep.beside({ ...b, queued, tick }));
    for (;;) {
      const trunk = trunks(read).find((t) => !visited.has(t));
      if (trunk === undefined) break;
      visited.add(trunk);
      const p = new Pending(`${key}/${trunk}`, now);
      // A trunk that runs a job syncs its other entries, from the read that wrote their labels,
      // as the Rust's `sync_lane` does: the run's own entries are its run's.
      const running = Option.isSome(yield* q.run(trunk));
      // The entries its sync set aside: let go of past its share, or their labels refused.
      const aside: Array<PrNumber> = [];
      const ran = yield* Effect.result(
        running ? syncRunning(repo, read, trunk, p, aside) : tickLane(repo, read, trunk, p, aside),
      );
      if (Result.isSuccess(ran)) {
        const limited = yield* p.commit(Option.none());
        // PRs left to let go: the tick goes on with them at once. Armed by the tick's end, after
        // it takes the wakeup it ran for, which one armed now would be taken with.
        const [more, synced] = ran.success;
        if (more) next = now;
        // GitHub's limit, met by what the step said after its commit, holds every trunk too.
        if (Option.isSome(limited)) {
          next = Math.max(now, limited.value);
          all = false;
          break;
        }
        // Then the jobs beside the trunk's lane, as the Rust's `prep::drain` runs them: what the
        // tick asked starts, and what ended is taken, for the next tick to read at once.
        const jobs = yield* Effect.result(
          Effect.gen(function* () {
            // The units the sync kept in the lane: one it ejected or let go has left, its job too.
            const lane = yield* p.loadLane(trunk);
            // Less those it set aside: on their way out, no job of theirs starts or goes on.
            const us = unitsInto(read, trunk).filter(
              (u) => lane.entries.some((e) => e.number === u.number) && !aside.includes(u.number),
            );
            return yield* beside({
              repo,
              trunk,
              synced,
              units: us,
              // Less the entries on their way out of the lane this tick: set aside by the sync (let
              // go of past its share, or its labels refused), or left by the read with their
              // label's removal under way. They hold no rerun's PR.
              entries: new Map(
                lane.entries
                  .filter((e) => !aside.includes(e.number) && !read.removing.includes(e.number))
                  .map((e) => [e.number, new Set(Lane.prs(e))]),
              ),
              gettingReady: new Set(
                lane.entries
                  .filter((e) => e.state.kind === "held" && Hold.ofPrep(e.state.hold))
                  .map((e) => e.number),
              ),
              settings: read.settings,
              // Billing's gate holding the workspace, or not to be checked: nothing new starts.
              gated: Option.isSome(read.gate) || Option.isSome(read.refused),
              deferred: new Set(read.left),
              context: {
                repo: repo.toString(),
                private: read.snap.private,
                trunk,
                settings: encodeSettings(read.settings),
                mergeMethod: read.snap.mergeMethod,
                mergeMethods: read.snap.mergeMethods,
              },
              trunkSha: laneTrunkSha(repo, read, trunk, us),
              repoId: read.snap.id,
              key: `${key}/${trunk}`,
              now,
              trunks: trunks(read),
            });
          }),
        );
        if (Result.isSuccess(jobs)) {
          if (jobs.success) next = now;
        } else {
          failures.push([trunk, jobs.failure]);
          if (jobs.failure._tag === "GitHubRateLimited") {
            const until = DateTime.toEpochMillis(jobs.failure.until);
            end.limitUntil(until);
            next = Math.max(now, until);
            all = false;
            break;
          }
        }
      } else {
        failures.push([trunk, ran.failure]);
        // GitHub's limit holds every trunk: the ones not yet visited go on once it lifts, and
        // the limit commits with the tick's end, so no restart forgets it.
        if (ran.failure._tag === "GitHubRateLimited") {
          const until = DateTime.toEpochMillis(ran.failure.until);
          end.limitUntil(until);
          next = Math.max(now, until);
          all = false;
          break;
        }
      }
      // The lane may have let a retargeted PR go, for the next lane to take.
      read.lanes = yield* new Pending(key, now).allLanes;
    }
    // The rerun rows no lane held, each in its pass no more: worked once every trunk's pass ran.
    if (all) {
      const trunk = read.snap.defaultBranch;
      const rest = yield* Effect.result(
        beside({
          repo,
          trunk,
          synced: true,
          units: [],
          entries: new Map(),
          gettingReady: new Set(),
          settings: read.settings,
          gated: Option.isSome(read.gate) || Option.isSome(read.refused),
          deferred: new Set(read.left),
          context: {
            repo: repo.toString(),
            private: read.snap.private,
            trunk,
            settings: encodeSettings(read.settings),
            mergeMethod: read.snap.mergeMethod,
            mergeMethods: read.snap.mergeMethods,
          },
          trunkSha: Effect.succeed(read.snap.trunkSha),
          repoId: read.snap.id,
          key: `${key}/rest`,
          now,
          trunks: trunks(read),
          rest: true,
        }),
      );
      if (Result.isSuccess(rest)) {
        if (rest.success) next = now;
      } else {
        failures.push([trunk, rest.failure]);
        if (rest.failure._tag === "GitHubRateLimited") {
          const until = DateTime.toEpochMillis(rest.failure.until);
          end.limitUntil(until);
          next = Math.max(now, until);
        }
      }
    }
    end.arm(TICK, next);
    yield* end.commit(Option.some(due));
    return failures;
  });

/** Rust's `lane_snapshot`: the snapshot with the lane's trunk head. */
const laneTrunkSha = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  us: ReadonlyArray<Unit>,
): Effect.Effect<string, GitHubError, GitHub> =>
  trunk === read.snap.defaultBranch
    ? Effect.succeed(read.snap.trunkSha)
    : us.length === 0
      ? Effect.succeed("")
      : Effect.flatMap(GitHub, (gh) => gh.branchSha(repo, trunk));

/** A running trunk's sync in the tick: its entries but the job's, as the read shows them. */
const syncRunning = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
  asideOut: Array<PrNumber>,
): Effect.Effect<readonly [boolean, boolean], LoopError, LoopEnv> =>
  Effect.gen(function* () {
    if (Option.isSome(read.planUnread)) return yield* read.planUnread.value;
    const lane = laneFor(read, trunk);
    const [, more, aside] = yield* syncLane(
      repo,
      read,
      trunk,
      lane,
      unitsInto(read, trunk),
      Lane.active(lane),
      p,
      true,
    );
    asideOut.push(...aside);
    yield* tellPushed(read, trunk, p);
    return [more, true] as const;
  });

/**
 * The Rust's tick telling its job slots each layer's head as it read it (`JobSlots::saw`): a lane's
 * job running on heads the read no longer shows is woken, to read its branches and stop if they
 * moved. A head the read shows is the PR's own, never a webhook's word for it.
 */
const tellPushed = (read: RepoRead, trunk: string, p: Pending) =>
  Effect.gen(function* () {
    const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
    if (run === undefined || run.kind === "resume") return;
    const w = run.waiting;
    if (w.kind !== "sandbox" || !w.started || w.stopping !== undefined) return;
    const record = Option.getOrUndefined(yield* p.job(w.id));
    if (record === undefined || Option.isSome(record.result)) return;
    const spec = record.spec as SandboxJob;
    const unit = unitsInto(read, trunk).find(
      (u) => u.number === spec.number && u.stacked === spec.stacked,
    );
    if (unit === undefined) return;
    const now = new Map(unit.layers.map((l) => [l.number as number, l.headRefOid]));
    if (spec.layers.some((l) => (now.get(l.number) ?? l.headRefOid) !== l.headRefOid))
      p.arm(laneKey(trunk), p.now);
  });

/**
 * Rust's `tick_lane`, up to the start of a job. Whether PRs are left to let go, and whether it synced
 * the lane: a merge it is still resuming ends its tick before the sync.
 */
const tickLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
  asideOut: Array<PrNumber>,
): Effect.Effect<readonly [boolean, boolean], LoopError, LoopEnv> =>
  Effect.gen(function* () {
    // A plan that could not be read holds nothing and merges nothing: the trunk tries again.
    if (Option.isSome(read.planUnread)) return yield* read.planUnread.value;
    let us = unitsInto(read, trunk);
    const trunkSha = yield* laneTrunkSha(repo, read, trunk, us);
    let lane = laneFor(read, trunk);
    // A unit whose merge a newer read than the tick's refused: the sync leaves it as it is, for
    // the next tick's read, rather than act on the older.
    const kept: Array<PrNumber> = [];
    // Whether a resumed merge landed in this tick.
    let landed = false;
    if (Option.isSome(lane.merging)) {
      const merge = lane.merging.value;
      const resumed = yield* resumeMerge(repo, read, trunk, lane, us, merge, p);
      if (resumed === "pending") return [false, false] as const;
      // A refusal learned here ends the lane's tick: the next, at once, reads it and ejects the
      // unit; nothing starts on this tick's older read.
      if (resumed === "refused") return [true, false] as const;
      // The review's rows commit with this step, and the next tick merges from them, at once.
      if (resumed === "committing") return [true, false] as const;
      lane = yield* p.loadLane(trunk);
      if (resumed === true) {
        us = us.filter((u) => u.number !== merge.number);
        landed = true;
      }
      if (resumed === "screened") kept.push(merge.number);
    }
    const [synced, more, aside] = yield* syncLane(repo, read, trunk, lane, us, kept, p, true);
    lane = synced;
    asideOut.push(...aside);
    // Its entry is still the lane's active one, of a read the refusal was newer than: no job is
    // chosen from it. The next tick, at once, reads the PR again.
    // What a resumed merge landed may be the config file: no job starts on the settings read before
    // it. The next tick, at once, reads them again.
    if (kept.length > 0 || landed) return [true, true] as const;
    if (Option.isSome(lane.batchBranch)) {
      return yield* new NotPorted({ feature: "batches", where: "a batch a restart cut short" });
    }
    const pickable = setAside(read, lane, aside);
    // An active entry set aside for this tick keeps its place: nothing else starts, as the Rust's
    // picks from the whole lane.
    if (Lane.active(lane).some((n) => !Lane.isActive(pickable, n))) return [more, true] as const;
    let next = Lane.active(pickable);
    // Batches are not ported: one PR at a time, whatever `batch_size` says.
    if (next.length === 0) next = Lane.next(pickable, 1);
    const number = next[0];
    if (number === undefined) {
      // The default branch's lane stays, empty, on the dashboard. Another goes once drained.
      if (trunk !== read.snap.defaultBranch && sameLane(lane, Lane.emptyLane)) p.deleteLane(trunk);
      return [more, true] as const;
    }
    const unit = us.find((u) => u.number === number);
    if (unit === undefined) {
      return yield* new QueueFailed({ reason: "the lane's next entry is not on GitHub" });
    }
    const gh = yield* GitHub;
    const rules = yield* gh.branchRules(repo, trunk);
    if (next.length > 1 && !rules.strict) {
      return yield* new NotPorted({ feature: "batches", where: `tick_lane: ${next.join(", ")}` });
    }
    if (!Lane.isActive(lane, number)) {
      lane = Lane.activate(lane, number);
      p.saveLane(trunk, lane);
    }

    // `run_job`'s setup: the locals its loop keeps. The fixes used are read by the job's first
    // step, where a failure counts against the job, as in the Rust.
    // A stack with a PR from a fork never gets here: the sync ejects it, or sets it aside.
    if (unit.stacked && hasFork(unit)) return yield* forkStackReached("a job's start");
    // No agent fixes a fork PR: its job is told it is one (`LayerSpec.isCrossRepository`), and
    // has no fixes. `agent` is whether this job, not the prep, works on the PR's checks.
    const fixAttempts = isFork(unit) ? 0 : RepoConfig.fixCiAllowed(read.settings.fix_ci);
    const agent = !(yield* (yield* Prep).takesAgentWork(
      p,
      number,
      top(unit).headRefOid,
      isFork(unit),
    ));
    const started = (yield* metaNumber(META.runs)) + 1;
    p.setMeta(META.runs, String(started));
    const atBound = isFork(unit) ? yield* spendForkStart(p, number, read.settings.label) : false;
    const run: JobRun = {
      kind: "job",
      // The repo's node id first: a job's id names one job in the whole deployment.
      id: `${read.snap.id}/${trunk}/${number}/${started}`,
      unit: unitRef(unit),
      enqueues: enqueuesOf(unitPrs(unit)),
      settings: encodeSettings(read.settings),
      snap: {
        trunkSha,
        defaultBranch: read.snap.defaultBranch,
        mergeMethod: read.snap.mergeMethod,
        mergeMethods: read.snap.mergeMethods,
        private: read.snap.private,
      },
      job: encodeJob(Job.start(number, fixAttempts)),
      heads: [],
      failing: 0,
      unreported: [],
      publishedAt: p.now,
      maySkipRebase: true,
      asIs: false,
      agent,
      jobs: 0,
      fixesCounted: fixAttempts === 0,
      syncedAt: p.now,
      waiting: atBound ? overspent : { kind: "none" },
    };
    p.saveRun(trunk, run);
    p.arm(laneKey(trunk), p.now);
    return [more, true] as const;
  });

/**
 * Rust's `sync_lane`: the lane made to match `us`, each PR or stack joining, waiting, held or
 * leaving with an event and a comment, and each layer that joins or leaves a stack that stays. The
 * entries of `running`, and of the stacks the read left to a tick, stay as they are. At most
 * `DEQUEUE_CHUNK` PRs leave in one sync; the rest stay a sync longer. Labels are written by a
 * tick's sync only (`write`): a stack with a PR from a fork, which the Rust's sync ejects, is
 * left as it is while a job runs, for the tick. Returns the lane, saved only if it changed.
 */
const syncLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  laneIn: Lane.Lane,
  us0: ReadonlyArray<Unit>,
  running: ReadonlyArray<PrNumber>,
  p: Pending,
  write: boolean,
): Effect.Effect<readonly [Lane.Lane, boolean, ReadonlyArray<PrNumber>], LoopError, LoopEnv> =>
  Effect.gen(function* () {
    // A fork's entry from before the queue pinned forks takes the head it has: `forkPin`.
    const lane0 = laneIn;
    const settings = read.settings;
    const labels = RepoConfig.labels(settings);
    const gate = read.gate;
    const us = us0.filter((u) => !running.includes(u.number));
    const prep = yield* Prep;
    // Once for the sync, not once for each unit.
    const prepRead = yield* prep.read(p);
    const review = yield* ReviewGate;
    const builders = yield* Builders;

    const candidates: Array<Lane.Candidate> = [];
    // The units this sync takes in, as it read them.
    const admitted = new Set<PrNumber>();
    // A running job's entries stay as they are; so do the stacks left to a tick, and the PRs past
    // this sync's share of leavers.
    const stay = (e: Lane.Entry): Lane.Candidate => ({
      number: e.number,
      priority: e.priority,
      hold: e.state.kind === "held" ? Option.some(e.state.hold) : Option.none(),
      summary: e.summary,
      layers: e.layers,
      pin: Option.none(),
      labeled: e.labeled,
    });
    const kept = (n: PrNumber) => {
      const e = lane0.entries.find((e) => e.number === n);
      if (e !== undefined && !candidates.some((c) => c.number === n)) candidates.push(stay(e));
    };
    for (const n of read.left) kept(n);
    // A unit whose label write GitHub refused, or that waits for a tick to write it, keeps its
    // entry and is set aside for this tick, as a stack the read left is: no pick takes it.
    const aside: Array<PrNumber> = [];
    const leave = (n: PrNumber) => {
      kept(n);
      aside.push(n);
    };
    // The PRs this sync took out of the queue with a comment that says why.
    const dropped = new Set<PrNumber>();
    // A fork's head as the sync acts on it: its pull ref's, not the lagging listing's.
    const acting = new Map<PrNumber, string>();
    // A unit a gate this deployment cannot check refuses: it leaves once, saying what MergeLoop
    // cannot yet do. A tick's to write; a refusal of its labels leaves it for the next.
    const refuse = (unit: Unit, refusal: NotPorted) =>
      Effect.gen(function* () {
        if (!write) return leave(unit.number);
        // A fork's head as the sync judged it: its pull ref's, not the lagging listing's.
        const judged = unit.layers.map(
          (pr) =>
            [
              pr.number,
              Option.some(acting.get(pr.number) ?? pr.headRefOid),
              PullRequest.hasLabel(pr, labels.trigger),
            ] as const,
        );
        const reason: Job.EjectReason = { kind: "NotPorted", what: cannotYet(refusal.feature) };
        const why = `Ejected: ${Job.display(reason)}.`;
        const ejected = yield* Effect.result(
          eject(
            repo,
            p,
            read.summaries,
            trunk,
            settings,
            judged,
            why,
            Job.reasonKind(reason),
            isFork(unit),
            { entry: storedOf(trunk, lane0, unit) },
          ),
        );
        // Its exits are written: no word of leaving follows (`commentLeft`).
        if (Result.isFailure(ejected)) {
          if (ejected.failure._tag !== "LabelsRefused") return yield* ejected.failure;
          leave(unit.number);
          return;
        }
        for (const n of unitPrs(unit)) dropped.add(n);
      });
    for (const unit of us) {
      if (unit.stacked && unit.layers.some((pr) => pr.isCrossRepository)) {
        if (!write) {
          leave(unit.number);
          continue;
        }
        const summaries = read.summaries;
        const judged = unit.layers.map(
          (pr) =>
            [
              pr.number,
              Option.some(pr.headRefOid),
              PullRequest.hasLabel(pr, labels.trigger),
            ] as const,
        );
        const why = "Stacks with a PR from a fork are not supported yet.";
        // A refusal leaves this stack for the next tick, as a stack's label write does: the trunk
        // syncs on. The ejection's own writes were buffered after its labels, so none is kept: its
        // mark stays, for the next tick to finish (`finishMarks`).
        const ejected = yield* Effect.result(
          eject(repo, p, summaries, trunk, settings, judged, why, "fork", true, {
            entry: storedOf(trunk, lane0, unit),
          }),
        );
        if (Result.isFailure(ejected)) {
          if (ejected.failure._tag !== "LabelsRefused") return yield* ejected.failure;
          leave(unit.number);
          continue;
        }
        for (const n of unitPrs(unit)) dropped.add(n);
        continue;
      }
      // A fork PR's head from its pull ref, which the PR's GraphQL lags behind; and its pin.
      let t = top(unit);
      let pin = Option.none<string>();
      if (isFork(unit)) {
        t = { ...t, headRefOid: yield* (yield* GitHub).pullHead(repo, t.number) };
        acting.set(unit.number, t.headRefOid);
        const pinned = yield* forkPin(lane0, t, labels.trigger, p);
        if (pinned.kind === "wait") continue;
        if (pinned.kind === "join") pin = Option.some(pinned.head);
        if (pinned.kind === "drop") {
          // A tick's to write; a refusal leaves it for the next.
          if (!write) {
            leave(unit.number);
            continue;
          }
          const gone = yield* Effect.result(
            dropFork(repo, p, settings, unit.number, pinned.drop, pinned.why, {
              summaries: read.summaries,
              entry: storedOf(trunk, lane0, unit),
            }),
          );
          if (Result.isFailure(gone)) {
            if (gone.failure._tag !== "LabelsRefused") return yield* gone.failure;
            leave(unit.number);
            continue;
          }
          dropped.add(unit.number);
          continue;
        }
      }
      if (Option.isSome(read.refused)) {
        yield* refuse(unit, read.refused.value);
        continue;
      }
      const draft = Option.filter(unitHold(unit), (h) => Hold.innermost(h).kind === "draft");
      let hold: Option.Option<Hold.Hold>;
      if (Option.isSome(gate)) hold = Option.some(gate.value.reason);
      else if (unit.base !== trunk) {
        hold = Option.some(noQueue(unit.base, read.snap.defaultBranch, settings));
      } else if (Option.isSome(draft)) hold = draft;
      else {
        if (Lane.isActive(lane0, unit.number)) hold = Option.none();
        else {
          const prepared = yield* Effect.result(
            prep.hold({
              repo,
              trunk,
              unit,
              settings,
              p,
              read: prepRead,
              gaveUp: Lane.gaveUp(lane0, unit.number),
            }),
          );
          if (Result.isFailure(prepared)) {
            if (prepared.failure._tag !== "NotPorted") return yield* prepared.failure;
            yield* refuse(unit, prepared.failure);
            continue;
          }
          hold = prepared.success;
        }
        if (Option.isNone(hold)) {
          const heads = unit.layers.map((pr) =>
            pr.number === t.number
              ? ([pr.number, t.headRefOid, t.unresolvedThreads] as const)
              : ([pr.number, pr.headRefOid, pr.unresolvedThreads] as const),
          );
          const reviewed = yield* Effect.result(
            review.hold(settings, unit.stacked, heads, trunk, p.gate, unit.layers),
          );
          if (Result.isFailure(reviewed)) {
            if (reviewed.failure._tag !== "NotPorted") return yield* reviewed.failure;
            yield* refuse(unit, reviewed.failure);
            continue;
          }
          hold = reviewed.success;
        }
        if (Option.isNone(hold)) hold = unitHold(unit);
        if (Option.isNone(hold) && isFork(unit)) {
          const trunkSha = yield* laneTrunkSha(repo, read, trunk, us0);
          const block = yield* forkBlock(repo, trunk, trunkSha, t, settings);
          if (Option.isSome(block) && block.value.kind === "hold")
            hold = Option.some(block.value.hold);
          if (Option.isSome(block) && block.value.kind === "eject") {
            if (!write) {
              leave(unit.number);
              continue;
            }
            const why = `Ejected: ${block.value.why}.`;
            const judged = [[t.number, Option.some(t.headRefOid), true] as const];
            const ejected = yield* Effect.result(
              eject(repo, p, read.summaries, trunk, settings, judged, why, "fork", true, {
                entry: storedOf(trunk, lane0, unit),
              }),
            );
            if (Result.isFailure(ejected)) {
              if (ejected.failure._tag !== "LabelsRefused") return yield* ejected.failure;
              leave(unit.number);
              continue;
            }
            dropped.add(unit.number);
            continue;
          }
        }
      }
      const first = unit.layers[0] ?? t;
      const summary = yield* builders.summary(first.number, PullRequest.summary(first));
      const stack: Array<Lane.LayerSummary> = [];
      if (unit.stacked) {
        for (const pr of unit.layers) {
          const layer = yield* builders.summary(pr.number, PullRequest.summary(pr));
          stack.push(Lane.layerSummary(pr.number, layer));
        }
      }
      admitted.add(unit.number);
      candidates.push({
        number: unit.number,
        priority: unit.layers.some((pr) => PullRequest.hasLabel(pr, labels.priority)),
        hold,
        summary: {
          ...summary,
          fixes: unit.layers.reduce((n, pr) => n + pr.fixCommits, 0),
          // No agent fixes a fork PR.
          fixBudget: isFork(unit) ? 0 : RepoConfig.fixCiAllowed(settings.fix_ci),
          stack,
        },
        layers: unit.stacked ? unitPrs(unit) : [],
        pin,
        labeled: unit.stacked
          ? unit.layers
              .filter((pr) => PullRequest.hasLabel(pr, labels.trigger))
              .map((pr) => pr.number)
          : [],
      });
    }
    for (const e of lane0.entries.filter((e) => running.includes(e.number))) {
      candidates.push({ ...stay(e), hold: Option.none() });
    }
    const held: Array<readonly [PrNumber, Array<PrNumber>]> = [];
    const elsewhere = elsewhereOf(read, trunk);
    for (const [unit, n, there] of contestedInto(read, trunk)) {
      // The stack's own entry: one of no layers is a lone PR's.
      const e = lane0.entries.find((e) => e.number === unit.number && e.layers.length > 0);
      if (e === undefined || candidates.some((c) => c.number === e.number)) continue;
      // Held as the read shows the stack, less a layer another lane holds. An entry left with none
      // of its layers is the stack no more, and leaves.
      const layers = unit.layers.filter((l) => !elsewhere.has(l.number));
      if (layers.length === 0) continue;
      const stack: Array<Lane.LayerSummary> = [];
      for (const pr of layers) {
        const layer = yield* builders.summary(pr.number, PullRequest.summary(pr));
        stack.push(Lane.layerSummary(pr.number, layer));
      }
      candidates.push({
        ...stay(e),
        hold: Option.some({ kind: "other_queue", trunk: there, number: n, ...overOf(e) }),
        summary: { ...e.summary, stack },
        layers: layers.map((l) => l.number),
        // Each layer labeled, another lane's too: its label taken off is a removal (`labelLayers`).
        labeled: unit.layers
          .filter((pr) => PullRequest.hasLabel(pr, labels.trigger))
          .map((pr) => pr.number),
      });
      held.push([unit.number, layers.map((l) => l.number)]);
    }
    const leaving = lane0.entries.filter(
      (e) => !running.includes(e.number) && !candidates.some((c) => c.number === e.number),
    );
    // A leaver past this sync's share keeps its entry a sync longer, set aside: no pick takes it.
    for (const e of leaving.slice(DEQUEUE_CHUNK)) {
      candidates.push(stay(e));
      aside.push(e.number);
    }
    const more = leaving.length > DEQUEUE_CHUNK;

    const prsOf0 = new Map<PrNumber, Array<PrNumber>>(
      lane0.entries.map((e) => [e.number, Lane.prs(e)]),
    );
    for (const u of us) prsOf0.set(u.number, unitPrs(u));
    for (const [n, prs] of held) prsOf0.set(n, prs);
    const prsOf = (n: PrNumber): Array<PrNumber> => prsOf0.get(n) ?? [n];
    // A unit this sync did not take in as it read it (leaving, left to the tick, its labels
    // refused, set aside) is shown nothing of its review in this step: `GateStep.afterCommit`.
    for (const u of us) if (!admitted.has(u.number)) p.drop(unitPrs(u));
    const queued = new Set(candidates.flatMap((c) => prsOf(c.number)));
    const billing = yield* Billing;
    // What each PR is to be told: the last word of this sync on it that it was not told already.
    const say = new Map<PrNumber, string>();
    // An entry no run holds waits, whatever its stored state says (a run dropped, a merge given
    // up): held for another lane, it is held as any other entry is.
    const heldHere = new Set(held.map(([n]) => n));
    const [lane, changes] = Lane.sync(
      {
        ...lane0,
        entries: lane0.entries.map((e) =>
          heldHere.has(e.number) && e.state.kind === "active"
            ? { ...e, state: { kind: "waiting" } }
            : e,
        ),
      },
      candidates,
    );
    // Told once: a PR is told a word of an entry only if it differs from what it was last told of
    // that entry; one new to the entry (a new entry's PRs among them: a sync keeps each number's
    // entry) was told nothing of it. A word it was told already replaces no other. Of two entries'
    // words, the later in this sync wins: the changes as the sync makes them, then the layers
    // joined, each entry in the lane's order.
    const tell = (n: PrNumber, number: PrNumber, body: string) => {
      const before = lane0.entries.find((e) => e.number === number);
      const after = lane.entries.find((e) => e.number === number);
      if (
        before !== undefined &&
        after !== undefined &&
        Lane.prs(before).includes(n) &&
        toldAlready(told(before.state), told(after.state))
      )
        return;
      say.set(n, body);
    };
    // The layers that joined a stack that stays, each enqueued once, before the stack's hold is
    // recorded on it. A layer joining brings no note of another queueing, as one enqueued.
    const joinedOf = new Map<PrNumber, Array<PrNumber>>();
    for (const e of lane.entries) {
      const before = lane0.entries.find((b) => b.number === e.number);
      if (before === undefined) continue;
      joinedOf.set(
        e.number,
        Lane.prs(e).filter((n) => !Lane.prs(before).includes(n)),
      );
    }
    const enqueueJoined = (number: PrNumber) => {
      const joined = joinedOf.get(number) ?? [];
      joinedOf.delete(number);
      recordAll(p, joined, "enqueued", "added to the queue");
      for (const n of joined) p.forgetFlakes(n);
    };
    for (const change of changes) {
      let number: PrNumber;
      let kind: string;
      let message: string;
      let said: Option.Option<string>;
      let on: ReadonlyArray<PrNumber> | undefined;
      switch (change.kind) {
        case "enqueued": {
          const unit = us.find((u) => u.number === change.number);
          const by = unit === undefined ? [] : authors(unit, read.summaries);
          yield* billing.queued(read.snap.private, by, {
            repo: `${repo.owner}/${repo.name}`,
            pr: change.number,
            enqueue: `enqueue ${yield* nextEnqueue(p, change.number)}`,
          });
          number = change.number;
          kind = "enqueued";
          message = "added to the queue";
          said = Option.some(ENQUEUED);
          // A note is of one queueing, on one trunk: one from before, or from another lane's, is
          // not this merge's. A refusal is of a head, and stays.
          for (const n of prsOf(number)) p.forgetFlakes(n);
          break;
        }
        case "dequeued": {
          // A fork's spend stays: only a labelling or a merge starts it again.
          p.clearFailing(trunk, change.number);
          const left = yield* exitLeft(repo, p, read.summaries, trunk, prsOf(change.number));
          yield* commentLeft(
            repo,
            p,
            labels.trigger,
            left.filter((n) => !queued.has(n) && !dropped.has(n)),
          );
          continue;
        }
        case "held": {
          const reason = change.reason;
          number = change.number;
          kind = "held";
          message = Hold.display(reason);
          // What it was told before: a post given up or a review for another branch, which a
          // review hold it moves to unsaid would leave standing in its comment.
          const was = lane0.entries.find((e) => e.number === number);
          const toldUnposted = was !== undefined && unpostedIn(told(was.state));
          // The queue's own move: nothing for its author to do, and nothing said.
          if (reason.kind === "other_queue") {
            said = Option.none();
          } else if (Option.isSome(gate) && Hold.equals(gate.value.reason, reason)) {
            said = Option.some(gate.value.comment);
          } else if (
            Hold.ofReview(reason) &&
            !SAID_OF_REVIEW.includes(Hold.innermost(reason).kind) &&
            !toldUnposted
          ) {
            said = Option.none();
          } else if (Hold.ofPrep(reason)) {
            said = Option.some(GETTING_READY);
          } else {
            said = Option.some(onHold(reason));
          }
          break;
        }
        case "released": {
          number = change.number;
          kind = "released";
          message = "can merge again";
          const was = lane0.entries.find((e) => e.number === number);
          said = Option.some("No longer on hold. Waiting in its place in the queue.");
          // Of the PRs it held: one let in only now joins it (below), never held.
          if (was !== undefined) on = Lane.prs(was).filter((n) => prsOf(number).includes(n));
          break;
        }
      }
      if (kind === "held") enqueueJoined(number);
      recordAll(p, on ?? prsOf(number), kind, message);
      if (Option.isSome(said)) for (const n of prsOf(number)) tell(n, number, said.value);
    }
    // The layers that joined or left a stack that stays, which its own changes do not cover.
    for (const e of lane.entries) {
      const before = lane0.entries.find((b) => b.number === e.number);
      if (before === undefined) continue;
      const old = Lane.prs(before);
      const now = Lane.prs(e);
      const gone = old.filter((n) => !now.includes(n));
      const joined = now.filter((n) => !old.includes(n));
      if (gone.length > 0) {
        const left = yield* exitLeft(repo, p, read.summaries, trunk, gone);
        yield* commentLeft(
          repo,
          p,
          labels.trigger,
          left.filter((n) => !queued.has(n) && !dropped.has(n)),
        );
      }
      enqueueJoined(e.number);
      // A layer new to the stack was told nothing of it yet: told where the stack stands.
      for (const n of joined) {
        const said = standing(told(e.state), gate);
        if (Option.isSome(said)) tell(n, e.number, said.value);
      }
    }
    for (const [n, body] of say) comment(p, n, body);
    // Saved when it changed, or has no row yet: the default branch's shows, empty, on the dashboard.
    if (!sameLane(laneIn, lane) || !read.lanes.some(([t]) => t === trunk)) p.saveLane(trunk, lane);
    return [lane, more, aside] as const;
  });

/** Rust's `standing`: what an entry's comment says, as it stands. */
const standing = (state: Lane.EntryState, gate: RepoRead["gate"]): Option.Option<string> => {
  switch (state.kind) {
    case "waiting":
      return Option.some(ENQUEUED);
    case "held":
      if (Option.isSome(gate) && Hold.equals(gate.value.reason, state.hold)) {
        return Option.some(gate.value.comment);
      }
      return Option.some(Hold.ofPrep(state.hold) ? GETTING_READY : onHold(state.hold));
    case "active":
      return Option.none();
  }
};

// Merging: Rust's `merge_method`, `merge_allowed`, `resume_merge`.

const refusesMethod = (rejection: string): boolean =>
  rejection.endsWith("not allowed on this repository");

const mergeMethod = (
  repo: RepoName,
  trunk: string,
  method: string,
  methods: ReadonlyArray<string>,
): Effect.Effect<string, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const rules = yield* (yield* GitHub).branchRules(repo, trunk);
    return Checks.mergeMethod(
      { ...rules, mergeMethods: rules.mergeMethods.filter((m) => methods.includes(m)) },
      method,
    );
  });

/**
 * One answer of `merge_allowed`: a method GitHub refuses is chosen again from the repo as it is
 * now, and the merge asked for once more with it. `pending` waits for `mergeStatus`.
 */
type Merging =
  | { readonly kind: "merged"; readonly sha: string }
  | { readonly kind: "rejected"; readonly reason: string }
  /** `mayMerge` refused the ask: GitHub was not asked. */
  | { readonly kind: "screened"; readonly why: string }
  /** The trunk passed a unit that changes an `up_to_date_paths` file: GitHub was not asked. */
  | { readonly kind: "behind" }
  /** The review's rows commit first, at `heads`: GitHub was not asked, and the intent stands. */
  | { readonly kind: "committing"; readonly heads: string }
  | {
      readonly kind: "pending";
      readonly uuid: string;
      readonly method: string;
      readonly retried: boolean;
    };

const mergeAnswered = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  lane: Lane.Lane,
  merge: Lane.PendingMerge,
  outcome: Asked,
  method: string,
  retried: boolean,
  p: Pending,
): Effect.Effect<Merging, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    switch (outcome.kind) {
      case "merged":
      case "screened":
      case "behind":
      case "committing":
        return outcome;
      case "pending":
        return { kind: "pending", uuid: outcome.uuid, method, retried };
      case "rejected": {
        if (retried || !refusesMethod(outcome.reason)) return outcome;
        const gh = yield* GitHub;
        // The merge marked the repo changed, so this reads its settings again.
        const now = yield* gh.snapshot(repo, RepoConfig.labels(settings));
        const again = yield* mergeMethod(repo, trunk, now.mergeMethod, now.mergeMethods);
        if (again === method) return outcome;
        // The first ask reached GitHub: whatever wait it was in is over.
        // GitHub refused the first, so it has accepted no ask of this merge.
        const second = yield* askMerge(
          repo,
          trunk,
          settings,
          lane,
          merge,
          again,
          Option.none(),
          p,
          true,
        );
        return yield* mergeAnswered(repo, trunk, settings, lane, merge, second, again, true, p);
      }
    }
  });

/**
 * The one screening of a merge: whether the unit of `merge` may be merged now at `merge.head`, as
 * GitHub shows its PRs this moment. Each PR open, labeled and on no hold; the unit the shape it was
 * (a PR not a stack's layer since, a stack's layers as recorded); its top at the head; and a
 * fork's pin standing. `None` when it may; else why not. A stack with a PR from a fork reaching it
 * is a defect: the sync ejects such a stack or sets it aside, and no merge of it is ever asked.
 */
/** What the merge's screening came to: refused, why; or passed, at every layer's head. */
type Screening =
  | { readonly kind: "refused"; readonly why: string }
  | { readonly kind: "passed"; readonly heads: string };

const refuse = (why: string): Screening => ({ kind: "refused", why });

const mayMerge = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  lane: Lane.Lane,
  merge: Lane.PendingMerge,
  p: Pending,
): Effect.Effect<Screening, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    // What takes more than the PRs' read goes first: the read that says each is open, labeled and
    // on no hold, where it merges, and that a fork's pin stands is the last before the ask.
    // A stack's entry keeps its layers; a PR's keeps none.
    const entry = lane.entries.find((e) => e.number === merge.number);
    const stacked = (entry?.layers.length ?? 0) > 0;
    if (stacked) {
      const now = yield* gh.stackLayers(repo, merge.number);
      if (now.join() !== merge.prs.join()) return refuse("its stack changed");
    }
    const first = yield* Effect.forEach(merge.prs, (n) => gh.pullRequest(repo, n));
    const firstTop = first.find((l) => l.number === merge.top);
    if (firstTop === undefined) return refuse("its top is not among its PRs");
    const head = yield* prHead(repo, firstTop);
    if (head !== merge.head) return refuse("its head moved");
    // All that can refuse the merge but the approval the review gate gives: before the gate is
    // asked, which writes on GitHub for a PR it lets through.
    const before = yield* screenLayers(trunk, settings, entry, stacked, merge, first, p, false);
    if (Option.isSome(before)) return refuse(before.value);
    // Billing's refusal stops every merge; what it holds is for the waiting units, as the Rust's.
    // Whether the repo is private is read here, for each screening: never a run's older read.
    const repoNow = yield* gh.snapshot(repo, RepoConfig.labels(settings));
    yield* (yield* Billing).gate(repoNow.private);
    // The review gate, as the Rust's asks it before the merge: before the last read.
    const reviewed = first.map(
      (l) => [l.number, l.number === merge.top ? head : l.headRefOid, l.unresolvedThreads] as const,
    );
    const review = yield* (yield* ReviewGate).hold(
      settings,
      stacked,
      reviewed,
      trunk,
      p.gate,
      first,
    );
    if (Option.isSome(review)) return refuse(`a review holds it: ${Hold.display(review.value)}`);
    // The one exception to the gate's rule that GitHub is shown nothing before the commit: a merge
    // whose PRs have no rows to commit shows GitHub now what the gate filed of them, from rows
    // already committed, so the last read sees it. If that read then refuses the merge, what was
    // shown stays, as the Rust's approval did.
    if (!p.rowsPending(merge.prs)) yield* p.showNow(merge.prs);
    // The last read, the last call before the merge: all of it again.
    const layers = yield* Effect.forEach(merge.prs, (n) => gh.pullRequest(repo, n));
    // What the review was asked of is what the last read shows: each layer's head and its review
    // threads. A change between the reads withholds the merge, and the next screening asks again.
    const asRead = layers.map(
      (l) => [l.number, l.number === merge.top ? head : l.headRefOid, l.unresolvedThreads] as const,
    );
    if (asRead.join("\n") !== reviewed.join("\n")) {
      return refuse("its review threads or heads changed as it was read");
    }
    // With the review's rows yet to commit, no merge is asked, and the approval they lift a review
    // GitHub requires with is shown after the commit: the next step's last read requires it.
    const last = yield* screenLayers(
      trunk,
      settings,
      entry,
      stacked,
      merge,
      layers,
      p,
      !p.rowsPending(merge.prs),
    );
    if (Option.isSome(last)) return refuse(last.value);
    // The last call before the ask: a stack's every layer at the head it was tested at.
    if (merge.heads !== undefined) {
      const branches = yield* branchHeads(repo, layers);
      if (branches.join("\n") !== merge.heads.join("\n")) return refuse("a layer's head moved");
    }
    return { kind: "passed", heads: reviewed.map(([n, h]) => `${n}@${h}`).join(" ") } as const;
  });

/**
 * What of the PRs `layers`, as just read, refuses the merge of `merge`: each open, labeled and on
 * no hold; the unit the shape it was (a PR not a stack's layer since, a stack's layers as
 * recorded); into the trunk it was queued for; and a fork's pin standing. Before the review gate
 * is asked (`approved` false), a PR waiting for a review GitHub requires is not refused: the
 * gate's approval may be what it waits for.
 */
const screenLayers = (
  trunk: string,
  settings: RepoConfig.RepoSettings,
  entry: Lane.Entry | undefined,
  stacked: boolean,
  merge: Lane.PendingMerge,
  layers: ReadonlyArray<PullRequest.PullRequest>,
  p: Pending,
  approved: boolean,
): Effect.Effect<Option.Option<string>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    for (const pr of layers) {
      if (!PullRequest.isOpen(pr)) return Option.some(`#${pr.number} is not open`);
      if (!PullRequest.hasLabel(pr, settings.label))
        return Option.some(`#${pr.number} is unlabeled`);
      const held = PullRequest.holdReason(pr);
      if (Option.isSome(held) && (approved || held.value.kind !== "review_required")) {
        return Option.some(`#${pr.number} is on hold`);
      }
    }
    if (!stacked) {
      const [only] = layers;
      if (layers.length !== 1 || only === undefined) return Option.some("it is not one PR now");
      if (Option.isSome(only.stack))
        return Option.some(`#${only.number} is a layer of a stack now`);
    }
    // Into the trunk it was queued, rebased and checked for.
    const [bottom] = layers;
    const into = bottom === undefined ? "" : PullRequest.mergesInto(bottom);
    if (into !== trunk) return Option.some(`it merges into \`${into}\` now, not \`${trunk}\``);
    const pr = layers.find((l) => l.number === merge.top);
    if (pr === undefined) return Option.some("its top is not among its PRs");
    if (!layers.some((l) => l.isCrossRepository)) return Option.none();
    if (stacked) return yield* forkStackReached("a merge's screening");
    // A fork merging is running, so its entry is in its lane: one that is not is a defect.
    if (entry === undefined) {
      return yield* new QueueFailed({ reason: `fork #${pr.number} reached a merge with no entry` });
    }
    if (!entry.heads.includes(merge.head)) return Option.some("its head is none it was queued at");
    const refused = yield* pinRefusal(entry, pr, settings.label, p);
    return Option.map(refused, unpinnedWhy);
  });

/**
 * What an ask of a merge came to: GitHub's answer; `screened`, `mayMerge` refusing it; `behind`, a
 * unit that changes an `up_to_date_paths` file and that the trunk has passed; or `committing`, a
 * review the step decided on rows yet to commit, which the next step merges from.
 */
type Asked =
  | PullRequest.MergeOutcome
  | { readonly kind: "behind" }
  | { readonly kind: "screened"; readonly why: string }
  | { readonly kind: "committing"; readonly heads: string };

/** Recorded when a merge is held back because the trunk passed the head that was checked. */
const TRUNK_MOVED = "the trunk moved outside the queue";

/**
 * Rust's `trunk_passed`: whether the trunk has passed a unit that changes an `up_to_date_paths`
 * file, since its checks passed or a restart cut its merge short. A failed read before any ask
 * GitHub may have accepted drops the intent, so the job runs again and the failure counts; after
 * one, the intent stands, for the merge it may yet see land.
 */
const trunkPassed = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  merge: Lane.PendingMerge,
  unasked: boolean,
): Effect.Effect<boolean, GitHubError | MergeNotAsked, GitHub> => {
  if (settings.up_to_date_paths.length === 0) return Effect.succeed(false);
  const read = Effect.gen(function* () {
    const gh = yield* GitHub;
    const trunkSha = yield* gh.branchSha(repo, trunk);
    return (
      (yield* gh.behind(repo, trunkSha, merge.head)) &&
      (yield* changesUpToDate(repo, settings, merge.prs))
    );
  });
  if (!unasked) return read;
  const notAsked = (e: GitHubError) => Effect.fail(new MergeNotAsked({ reason: describe(e) }));
  return read.pipe(Effect.catchTags({ GitHubFailed: notAsked, GitHubNotFound: notAsked }));
};

/**
 * Every ask of a merge: `up_to_date_paths`, `mayMerge`, then GitHub. Every way it ends without GitHub asked, but a wait
 * for the gate's rows, says nothing of its PRs that the step held for after its commit: refused
 * by the screening, by a gate (`NotPorted`), failed before the ask (`MergeNotAsked`), or failed.
 */
const askMerge = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  lane: Lane.Lane,
  merge: Lane.PendingMerge,
  method: string,
  /** The heads the merge already waited at for the gate's rows, in the wait it is in: none outside one. */
  waited: Option.Option<string>,
  p: Pending,
  /** Whether GitHub is sure to have accepted no earlier ask of this merge. */
  unasked: boolean,
): Effect.Effect<Asked, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    if (yield* trunkPassed(repo, trunk, settings, merge, unasked)) {
      return { kind: "behind" } as const;
    }
    const screened = yield* mayMerge(repo, trunk, settings, lane, merge, p);
    if (screened.kind === "refused") return { kind: "screened", why: screened.why } as const;
    // A review decided on rows yet to commit: the merge waits for them, and for what GitHub is
    // shown of them, to the next step, which reads only what is committed. The wait's heads are
    // kept by the wait itself (the caller's), so leaving it, by any way, forgets them. Rows still
    // to commit at the heads the wait waited at are the gate's fault, which fails the merge
    // before GitHub is asked.
    if (p.rowsPending(merge.prs)) {
      if (Option.contains(waited, screened.heads)) {
        return yield* new MergeNotAsked({
          reason: `the review gate still had rows to commit for #${merge.top} at ${screened.heads} after its step committed them`,
        });
      }
      return { kind: "committing", heads: screened.heads } as const;
    }
    return yield* (yield* GitHub).merge(repo, merge.top, merge.head, method);
  }).pipe(
    Effect.tap((asked) =>
      Effect.sync(
        () => (asked.kind === "screened" || asked.kind === "behind") && p.drop(merge.prs),
      ),
    ),
    Effect.tapError(() => Effect.sync(() => p.drop(merge.prs))),
  );

/**
 * A stack with a PR from a fork where none can be: the sync ejects such a stack, or sets it aside
 * when GitHub refuses the ejection. Reaching here is a defect, which fails the step loudly rather
 * than act on it quietly.
 */
const forkStackReached = (where: string): Effect.Effect<never, QueueFailed> =>
  Effect.fail(
    new QueueFailed({ reason: `a stack with a PR from a fork reached ${where}: a defect` }),
  );

/**
 * A resumed merge failed before GitHub was asked: screened, so its intent goes, and the unit's
 * job runs again, whose failure counts toward its ejection.
 */
const notAsked = (e: MergeNotAsked) =>
  Effect.as(Effect.logWarning("a merge failed before GitHub was asked", e.reason), {
    kind: "screened",
    why: e.reason,
  } as const);

/**
 * Rust's `resume_merge`: the merge a failed job left in `lane.merging`. Whether it merged;
 * `pending` while GitHub has yet to finish it, which a `resume` run waits for. `us` are this
 * tick's read, made just before: the re-validation before the merge.
 */
const resumeMerge = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  lane0: Lane.Lane,
  us: ReadonlyArray<Unit>,
  merge: Lane.PendingMerge,
  p: Pending,
): Effect.Effect<boolean | "pending" | "refused" | "committing" | "screened", LoopError, LoopEnv> =>
  Effect.suspend(() => {
    // A gate refusing the merge drops its intent, and ends the lane's tick (`tickLane`), whatever
    // the resume then finds: the refusal is told here, at the resume's one exit.
    let refused = false;
    const refuse = () => {
      refused = true;
      return Effect.succeed({ kind: "screened", why: "a gate refuses it" } as const);
    };
    return Effect.map(resumeAsked(repo, read, trunk, lane0, us, merge, p, refuse), (resumed) =>
      refused ? ("refused" as const) : resumed,
    );
  });

/** The resume's own course, as main's: `refuse` answers a gate's refusal at either ask. */
const resumeAsked = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  lane0: Lane.Lane,
  us: ReadonlyArray<Unit>,
  merge: Lane.PendingMerge,
  p: Pending,
  refuse: () => Effect.Effect<{ readonly kind: "screened"; readonly why: string }>,
): Effect.Effect<boolean | "pending" | "committing" | "screened", LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    let lane = lane0;
    const open = us.some(
      (u) =>
        u.number === merge.number &&
        top(u).number === merge.top &&
        top(u).headRefOid === merge.head &&
        unitPrs(u).join() === merge.prs.join() &&
        Option.isNone(unitHold(u)),
    );
    let sha: Option.Option<string> = Option.none();
    const method = open
      ? yield* mergeMethod(repo, trunk, read.snap.mergeMethod, read.snap.mergeMethods)
      : "";
    const first = open
      ? yield* askMerge(
          repo,
          trunk,
          read.settings,
          lane0,
          merge,
          method,
          Option.fromUndefinedOr(merge.waited),
          p,
          false,
        ).pipe(
          // A gate refusing drops the intent: the sync after it ejects the unit, saying why.
          Effect.catchTag("NotPorted", refuse),
          // A merge failed before GitHub was asked: the intent goes, the failure counts.
          Effect.catchTag("MergeNotAsked", notAsked),
        )
      : ({ kind: "screened", why: "the read shows it otherwise" } as const);
    // The review's rows commit first: the intent stands, waiting at these heads, for the next tick.
    if (first.kind === "committing") {
      p.saveLane(trunk, { ...lane0, merging: Option.some({ ...merge, waited: first.heads }) });
      return "committing";
    }
    // What the screening read is newer than the tick's read: the sync leaves the unit as it is.
    let screened = open && first.kind === "screened";
    if (first.kind !== "screened") {
      const outcome = yield* mergeAnswered(
        repo,
        trunk,
        read.settings,
        lane0,
        merge,
        first,
        method,
        false,
        p,
      ).pipe(
        // Refused at the method's retry too: the intent goes, for the next tick's sync to eject
        // the unit. The retry asks in no wait (GitHub was asked since): it waits, if it must,
        // never fails one.
        Effect.catchTag("NotPorted", refuse),
        Effect.catchTag("MergeNotAsked", notAsked),
      );
      if (outcome.kind === "committing") {
        p.saveLane(trunk, { ...lane0, merging: Option.some({ ...merge, waited: outcome.heads }) });
        return "committing";
      }
      if (outcome.kind === "screened") screened = true;
      if (outcome.kind === "behind") {
        // Its own merge commit passes the head, if it landed and the read still shows it open.
        sha = yield* gh.mergedAs(repo, merge.top, merge.head);
        // Else its job runs again, and rebases it.
        if (Option.isNone(sha)) recordAll(p, merge.prs, "base-moved", TRUNK_MOVED);
      }
      if (outcome.kind === "pending") {
        // GitHub was asked: the intent waits on GitHub now, and no more on the gate's rows.
        const { waited: _, ...asked } = merge;
        p.saveLane(trunk, { ...lane0, merging: Option.some(asked) });
        const run: ResumeRun = {
          kind: "resume",
          merge: encodeMerge(asked),
          uuid: outcome.uuid,
          method: outcome.method,
          retried: outcome.retried,
          since: p.now,
          settings: encodeSettings(read.settings),
        };
        p.saveRun(trunk, run);
        p.arm(laneKey(trunk), p.now + ms(MERGE_STATUS_POLL));
        return "pending";
      }
      if (outcome.kind === "merged") sha = Option.some(outcome.sha);
    } else {
      // A stack can change while the job is down: its top is confirmed here, its other layers
      // by `merged`.
      const current = yield* gh.pullRequest(repo, merge.top);
      const topSha = yield* gh.mergedAs(repo, merge.top, current.headRefOid);
      if (Option.isSome(topSha)) {
        lane = leaveLane(p, trunk, lane, merge.number);
        yield* merged(
          repo,
          p,
          read.summaries,
          trunk,
          read.settings,
          merge.prs,
          merge.top,
          topSha.value,
        );
        p.saveLane(trunk, lane);
        return true;
      }
    }
    lane = { ...lane, merging: Option.none() };
    if (Option.isSome(sha)) {
      lane = leaveLane(p, trunk, lane, merge.number);
      yield* merged(repo, p, read.summaries, trunk, read.settings, merge.prs, merge.top, sha.value);
    }
    p.saveLane(trunk, lane);
    return Option.isSome(sha) || (screened ? "screened" : false);
  });

// A lane's step: one pass of Rust's `run_job` loop.

type Outcome =
  | { readonly kind: "merged"; readonly sha: string }
  | {
      readonly kind: "ejected";
      readonly reason: Job.EjectReason;
      readonly heads: ReadonlyArray<string>;
    }
  | { readonly kind: "held"; readonly hold: Hold.Hold }
  | { readonly kind: "cancelled" }
  | { readonly kind: "left" }
  | { readonly kind: "restarted"; readonly why: string }
  /** A fork PR's author pushed to it after it was queued, or its labelling no longer stands. */
  | { readonly kind: "pushed"; readonly drop: string; readonly why: string };

/** What a step of a job works with: the run, decoded, and where it writes. */
interface Ctx {
  readonly repo: RepoName;
  readonly trunk: string;
  readonly p: Pending;
  readonly settings: RepoConfig.RepoSettings;
  run: JobRun;
  job: Job.Job;
  lane: Lane.Lane;
}

/** Where a PR's head is read: its branch, or a fork's pull ref. */
interface Headed {
  readonly number: PrNumber;
  readonly headRefName: string;
  readonly isCrossRepository: boolean;
}

/**
 * Rust's `pr_head`: a PR's head as its branch has it now. A fork's branch is not in the repo: its
 * pull ref is read, which GitHub updates up to half a minute after a push.
 */
const prHead = (repo: RepoName, pr: Headed): Effect.Effect<string, GitHubError, GitHub> =>
  Effect.flatMap(GitHub, (gh) =>
    pr.isCrossRepository ? gh.pullHead(repo, pr.number) : gh.branchSha(repo, pr.headRefName),
  );

/** Each layer's head, bottom to top: Rust's `Unit::branch_heads`. */
const branchHeads = (
  repo: RepoName,
  layers: ReadonlyArray<Headed>,
): Effect.Effect<Array<string>, GitHubError, GitHub> =>
  Effect.forEach(layers, (l) => prHead(repo, l));

/**
 * What the lane's entries keep of their PRs, into `out`: each entry's, and each stack layer's from
 * the entry's stack, as the tick read them. The Rust's tick kept every layer's from its own read.
 */
const entrySummaries = (
  entries: ReadonlyArray<Lane.Entry>,
  out: Map<PrNumber, Lane.PrSummary>,
): Effect.Effect<void, never, Builders> =>
  Effect.gen(function* () {
    const builders = yield* Builders;
    for (const e of entries) {
      out.set(e.number, yield* builders.summary(e.number, e.summary));
      for (const { number, ...layer } of e.summary.stack) {
        const kept: Lane.PrSummary = { ...Lane.emptyPrSummary, ...layer };
        out.set(number, yield* builders.summary(number, kept));
      }
    }
  });

/** The summaries a job's exits keep: its lane's entries, and the PRs as last read. */
const runSummaries = (
  c: Ctx,
  now: Option.Option<Unit>,
): Effect.Effect<Map<PrNumber, Lane.PrSummary>, never, Builders> =>
  Effect.gen(function* () {
    const builders = yield* Builders;
    const out = new Map<PrNumber, Lane.PrSummary>();
    yield* entrySummaries(c.lane.entries, out);
    if (Option.isSome(now)) {
      for (const pr of now.value.layers) {
        if (PullRequest.hasLabel(pr, c.settings.label)) {
          out.set(pr.number, yield* builders.summary(pr.number, PullRequest.summary(pr)));
        }
      }
    }
    return out;
  });

/** Whether something other than the run ended an enqueue it acts for (`Enqueues`). */
const retired = (run: JobRun): Effect.Effect<boolean, StoreError, RepoStore> =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    for (const [pr, seq] of run.enqueues) {
      if (seq !== null && (yield* store.enqueueEnded(pr, seq))) return true;
    }
    return false;
  });

/**
 * A run whose enqueue another step ended goes before any new effect, up to and with the step that
 * would ask for its merge: its entry leaves the lane, with a merge intent naming it (`leaveLane`),
 * and it records and says nothing, as the ending said it all. A sandbox job it waits for ends with
 * it. The tick goes on at once.
 */
const retire = (
  trunk: string,
  run: JobRun,
  p: Pending,
): Effect.Effect<StepResult, StoreError, RepoStore | QueueStore> =>
  Effect.gen(function* () {
    const number = run.unit.number;
    if (run.waiting.kind === "sandbox") {
      yield* p.endJob(run.waiting.id, {
        kind: "error",
        reason: "its enqueue ended",
        agentUnavailable: null,
      } satisfies JobResult);
    }
    p.saveLane(trunk, leaveLane(p, trunk, yield* p.loadLane(trunk), number));
    // The ending logged one layer's exit; every layer leaves with the unit, its notes too.
    for (const l of run.unit.layers) p.forgetFlakes(l.number);
    p.deleteRun(trunk);
    p.arm(TICK, p.now);
    return "finished" as const;
  });

const HEAD_MOVED: JobResult = { kind: "event", event: { kind: "HeadMoved" } };

/** Whether `result` moved the PR's branch: a rebase or fix that published. */
const published = (result: JobResult): boolean =>
  result.kind === "event" && (result.event.kind === "Rebased" || result.event.kind === "Fixed");

/**
 * The PR was pushed past the heads its job ran on, as the Rust's `Outdated` ends a job: what the
 * job did is for heads gone, and the unit starts over, rebasing the new ones in its place. As the
 * Rust's, nothing is recorded of it, nor read: the rebase that follows reads the PR.
 */
const pushedAsItRan = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  step(c, Option.none(), { kind: "HeadMoved" });

export const laneStep = (
  repo: RepoName,
  trunk: string,
  p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const found = yield* p.run(trunk);
    if (Option.isNone(found)) return "idle" as const;
    const run = found.value as LaneRun;
    if (run.kind === "resume") return yield* resumeStep(repo, trunk, run, p);
    // A merge asked is seen through, as main's run sees it: retiring would leave it to land unsaid.
    if (run.waiting.kind !== "mergeStatus" && (yield* retired(run))) {
      return yield* retire(trunk, run, p);
    }
    const c: Ctx = {
      repo,
      trunk,
      p,
      settings: decodeSettings(run.settings),
      run,
      job: decodeJob(run.job),
      lane: yield* p.loadLane(trunk),
    };
    const w = c.run.waiting;
    // Rust's `run_job` counts the fixes its PRs used before anything else. An ejection needs no
    // count, and does not wait for one: the read that failed the job past its bound may fail on.
    if (w.kind !== "eject" && !c.run.fixesCounted) {
      const gh = yield* GitHub;
      let used = 0;
      for (const l of c.run.unit.layers) used += yield* gh.fixesUsed(repo, l.number);
      c.job = { ...c.job, fixes: c.job.fixes + used };
      c.run = { ...c.run, fixesCounted: true };
    }
    switch (w.kind) {
      case "eject": {
        // Not the PR's fault, so its ejection says what was. The heads as GitHub has them, or
        // the job's own when they cannot be read.
        const heads = yield* bestEffort(
          branchHeads(repo, run.unit.layers),
          run.unit.layers.map((l) => l.head),
          "could not read the heads of an ejected PR",
        );
        return yield* finish(c, Option.none(), {
          kind: "ejected",
          reason: decodeReason(w.reason),
          heads,
        });
      }
      case "sandbox": {
        const record = Option.getOrUndefined(yield* p.job(w.id));
        if (record === undefined) {
          return yield* new QueueFailed({ reason: `the sandbox job ${w.id} was never recorded` });
        }
        if (Option.isSome(record.result)) {
          const result = record.result.value as JobResult;
          // Asked to stop as its PR was pushed past it, the run the stop ended starts over on the
          // new heads. One that ended otherwise, its own publish among them, says what it did.
          if (w.stopping !== undefined && !published(result)) return yield* pushedAsItRan(c);
          const at = Option.getOrElse(record.finishedAt, () => p.now);
          // The head the rebase judged: the job's own, which a push since may have left behind.
          const judged = (record.spec as SandboxJob).layers.at(-1)?.headRefOid ?? "";
          return yield* afterSandbox(c, result, at, judged);
        }
        if (p.now >= record.deadline) {
          // By its deadline the sandbox has ended a job asked to stop: the unit starts over.
          if (w.stopping !== undefined) {
            // Only while the job is as read: one that reported, or was given more time, meanwhile
            // stands, for the next step to take.
            p.whileDue(w.id, record.deadline);
            yield* p.endJob(w.id, HEAD_MOVED);
            return yield* pushedAsItRan(c);
          }
          return yield* new JobFailed({
            reason: w.started ? "the job timed out" : "the job could not start before its deadline",
            ...(!w.started && w.notYet === true ? { neverStarted: true } : {}),
            agentUnavailable: null,
            deadline: record.deadline,
          });
        }
        if (w.started) {
          const spec = record.spec as SandboxJob;
          // Its stop asked, once that decision committed, and again each poll until taken; its
          // result, or its deadline, then ends it.
          if (w.stopping === "asking") {
            const sandbox = yield* Sandbox;
            const taken =
              sandbox.stop === undefined
                ? yield* Effect.as(sandbox.cancel(w.id), true)
                : yield* sandbox.stop(w.id);
            // A stack's run, stopped, tells the queue nothing, and moved no branch: it starts over
            // at once. One PR's job tells its end, its result or its deadline then ending it.
            if (taken && spec.stacked) {
              // Only while it has no result: one its run told meanwhile stands, for the next step.
              p.whileUnfinished(w.id);
              p.finishJob(w.id, HEAD_MOVED, false);
              return yield* pushedAsItRan(c);
            }
            const next = taken
              ? record.deadline
              : Math.min(record.deadline, p.now + ms(CHECKS_POLL));
            return save(c, { waiting: { ...w, stopping: taken ? "taken" : "asking" } }, next);
          }
          // Told the PR moved: its branches, read now, not the heads the job runs on, as the Rust's
          // slot reads them. One that cannot be read leaves the job running, as the Rust's.
          if (w.stopping === undefined) {
            const live = yield* bestEffort(
              branchHeads(repo, spec.layers),
              spec.layers.map((l) => l.headRefOid),
              "could not read the branches of a running job's PR",
            );
            const sandbox = yield* Sandbox;
            if (
              live.join("\n") !== spec.layers.map((l) => l.headRefOid).join("\n") &&
              sandbox.stoppable !== undefined &&
              (yield* sandbox.stoppable(w.id))
            )
              return save(c, { waiting: { ...w, stopping: "asking" } }, p.now);
          }
          p.arm(laneKey(trunk), record.deadline);
          return "continue" as const;
        }
        // Starting is a step of its own, after the decision committed. What waited is checked
        // again first: a PR that left meanwhile gets no job.
        const screened = yield* screen(c);
        if (Result.isFailure(screened)) return screened.failure;
        // The sandbox counts each run it asks of its runner, and a count it could not make
        // fails the job, as the Rust's `counted` does.
        const answered = yield* counting((yield* Sandbox).start(record.spec as SandboxJob));
        p.jobStarted(w.id);
        // Answered at its start: its result, read by the next step, as any job's.
        if (answered !== undefined) {
          p.finishJob(w.id, answered, false);
          return save(c, { waiting: { ...w, started: true } }, p.now);
        }
        return save(c, { waiting: { ...w, started: true } }, record.deadline);
      }
      case "mergeAsk":
        return yield* mergeAsk(c);
      case "mergeStatus": {
        const phase = c.job.phase;
        const merge = Option.getOrUndefined(c.lane.merging);
        if (phase.kind !== "Merging" || merge === undefined) {
          return yield* new QueueFailed({ reason: "a merge without its intent" });
        }
        if (p.now - w.since >= ms(MERGE_PENDING_FOR)) {
          // It may have landed as the bound passed: that is a merge, not a failure.
          const landed = yield* (yield* GitHub).mergedAs(repo, merge.top, merge.head);
          if (Option.isSome(landed)) {
            return yield* finish(c, Option.none(), { kind: "merged", sha: landed.value });
          }
          return yield* new MergeTimedOut({ top: merge.top });
        }
        const gh = yield* GitHub;
        const outcome = yield* gh.mergeStatus(repo, merge.top, phase.head, w.uuid);
        // A merge asked again, up to `MERGE_PENDING_FOR` after the first, is screened again.
        const answered = yield* mergeAnswered(
          repo,
          trunk,
          c.settings,
          c.lane,
          { ...merge, head: phase.head },
          outcome,
          w.method,
          w.retried,
          c.p,
        );
        return yield* mergeOutcome(c, answered, w.since);
      }
      case "none":
      case "poll":
        return yield* iterate(c);
    }
  });

/** Saves the run with `changes`, and wakes the lane at `at`. */
const save = (c: Ctx, changes: Partial<JobRun>, at: number): StepResult => {
  const { ejecting: _, ...run } = c.run;
  c.run = { ...run, ...changes, job: encodeJob(c.job) };
  c.p.saveRun(c.trunk, c.run);
  c.p.arm(laneKey(c.trunk), at);
  return "continue";
};

/**
 * The top of Rust's `run_job` loop: the unit as GitHub shows it now, and what ends the job before
 * its phase. Every step that resumes after a wait and then acts goes through it: the unit, or the
 * job ended. With a merge in `lane.merging`, a PR found merged at its head is that merge.
 */
const screen = (c: Ctx): Effect.Effect<Result.Result<Unit, StepResult>, LoopError, LoopEnv> =>
  Effect.flatMap(readUnit(c), (now) => judge(c, now));

/** The job's unit as GitHub shows it now. */
const readUnit = (c: Ctx): Effect.Effect<Unit, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const layers = yield* Effect.forEach(c.run.unit.layers, (l) =>
      gh.pullRequest(c.repo, l.number),
    );
    return {
      number: c.run.unit.number,
      base: c.run.unit.base,
      stacked: c.run.unit.stacked,
      layers,
    };
  });

/** What ends the job before its phase, of the unit as read: `screen`'s judgement. */
const judge = (
  c: Ctx,
  now: Unit,
  ejecting = false,
  /** Set once it decides the job ends: what fails after is the ending's, not a read's. */
  deciding?: { value: boolean },
): Effect.Effect<Result.Result<Unit, StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const ended = (outcome: Outcome, unit: Unit = now) => {
      if (deciding !== undefined) deciding.value = true;
      return Effect.map(finish(c, Option.some(unit), outcome), (r) => Result.fail(r));
    };
    // The merge whose intent is recorded may have landed, its answer lost: it is that merge, and
    // is never asked for again. GitHub may still show the PR open for a moment.
    const merge = Option.getOrUndefined(c.lane.merging);
    if (merge !== undefined) {
      const sha = yield* gh.mergedAs(c.repo, merge.top, merge.head);
      if (Option.isSome(sha)) return yield* ended({ kind: "merged", sha: sha.value });
    }
    // The stack as GitHub lists it now, read once: a layer it lists no more is no layer of it, and
    // its label says nothing of the stack (another lane's stack may hold it now); that it left is
    // the reshape below. An ejection whose read of the stack fails goes ahead on the stack the run
    // holds, as its own read of the PRs does.
    const listed = now.stacked
      ? ejecting
        ? yield* bestEffort(
            gh.stackLayers(c.repo, now.number),
            unitPrs(now),
            "could not read an ejected stack's layers",
          )
        : yield* gh.stackLayers(c.repo, now.number)
      : unitPrs(now);
    const still = { ...now, layers: now.layers.filter((l) => listed.includes(l.number)) };
    if (!unitHasLabel(still, c.settings.label)) {
      // The trigger an ejection was taking off when its step was cut, or GitHub refused the
      // rest, is no person's doing: the job ends as that ejection, for its reason and at the
      // heads it judged, differing from the Rust on purpose, whose next tick reads a
      // cancellation. It takes the trigger off only once each PR carries the failed label; short
      // of that, a person did.
      const cut = c.run.ejecting;
      const failed = RepoConfig.labels(c.settings).failed;
      if (cut !== undefined && now.layers.every((pr) => PullRequest.hasLabel(pr, failed))) {
        return yield* ended({
          kind: "ejected",
          reason: decodeReason(cut.reason),
          heads: cut.heads,
        });
      }
      // Of the layers the stack still lists: one gone to another stack keeps its label.
      return yield* ended({ kind: "cancelled" }, still);
    }
    if (!now.layers.every(PullRequest.isOpen)) return yield* ended({ kind: "left" });
    // Rust's `reshaped`: a PR joined or left the stack since the job read it. A PR that was not
    // stacked when its job began and is a layer now restarts too, differing from the Rust on
    // purpose: the tick reads its stack whole, a fork layer included.
    if (now.stacked && listed.join() !== unitPrs(now).join()) {
      return yield* ended({ kind: "restarted", why: `the stack of ${refs(now)} changed` });
    }
    if (!now.stacked && Option.isSome(top(now).stack)) {
      return yield* ended({ kind: "restarted", why: `${refs(now)} is now a layer of a stack` });
    }
    // A stack with a fork layer never runs: the sync ejects it, or sets it aside.
    if (now.stacked && hasFork(now)) return yield* forkStackReached("a job's step");
    const base = PullRequest.mergesInto(now.layers[0] ?? top(now));
    if (base !== c.trunk) {
      return yield* ended({ kind: "restarted", why: `${refs(now)} now targets \`${base}\`` });
    }
    if (isFork(now)) {
      const head = yield* prHead(c.repo, top(now));
      const queued = c.lane.entries.find((e) => e.number === now.number);
      // At each step: a queued fork whose pin no longer stands leaves.
      if (queued === undefined) {
        return yield* ended({ kind: "pushed", drop: "unpinned", why: unpinnedWhy("none") });
      }
      const refused = yield* pinRefusal(queued, top(now), c.settings.label, c.p);
      // A read behind the pin's labelling waits for one that shows it, up to `PIN_WAIT` from the
      // first that did not: the fork keeps its place, and no merge is asked meanwhile.
      if (Option.contains(refused, "lags")) {
        // An ejection's read goes on to eject: a lagging read keeps no PR in the queue.
        if (ejecting) return Result.succeed(now);
        const since = yield* c.p.forkWait(now.number);
        if (Option.isNone(since)) c.p.startForkWait(now.number, c.p.now);
        const waited = Option.match(since, { onNone: () => 0, onSome: (t) => c.p.now - t });
        if (waited < ms(PIN_WAIT)) {
          return Result.fail(save(c, { waiting: { kind: "poll" } }, c.p.now + ms(CHECKS_POLL)));
        }
      }
      if (Option.isSome(refused)) {
        return yield* ended({ kind: "pushed", drop: "unpinned", why: unpinnedWhy(refused.value) });
      }
      c.p.endForkWait(now.number);
      if (!queued.heads.includes(head)) {
        const why = "new commits were pushed to it after it was queued";
        return yield* ended({ kind: "pushed", drop: "pushed", why });
      }
      // The head the job may work on: the sandbox's rebase refuses any other.
      return Result.succeed({ ...now, layers: [{ ...top(now), headRefOid: head }] });
    }
    return Result.succeed(now);
  });

/**
 * The screen of a step that waits on a rerun GitHub was asked for. A read of it that fails as
 * `GitHubFailed` (the alarm's budget spent included) decides nothing: the step polls again in place,
 * within the wait from the ask, and a read that fails past it ends the wait as a rerun that never
 * started. Only what the screen decides from a read (the PR gone, retargeted, reshaped or pushed
 * to) ends the job; a rate limit, or a PR not found, goes on as from any step.
 */
const screenAwaitingRerun = (
  c: Ctx,
  asked: { readonly head: string; readonly at: number },
): Effect.Effect<Result.Result<Unit, StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const deciding = { value: false };
    const read = yield* Effect.result(
      Effect.flatMap(readUnit(c), (now) => judge(c, now, false, deciding)),
    );
    if (Result.isSuccess(read)) return read.success;
    const e = read.failure;
    if (deciding.value || e._tag !== "GitHubFailed") return yield* Effect.fail(e);
    return Result.fail(yield* rerunRetry(c, Option.none(), asked.head, asked.at, e));
  });

const iterate = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    // Every way out of the wait forgets its ask: one recorded is the wait's.
    const awaited = c.job.phase.kind === "Rerunning" ? c.run.rerunAsked : undefined;
    const screened =
      awaited === undefined ? yield* screen(c) : yield* screenAwaitingRerun(c, awaited);
    if (Result.isFailure(screened)) return screened.failure;
    const now = screened.success;
    const phase = c.job.phase;
    switch (phase.kind) {
      case "Rebasing":
        return yield* rebasing(c, now);
      case "AwaitingChecks":
        return yield* awaitingChecks(c, now, phase.base);
      case "Merging":
        return yield* merging(c, now, phase.head);
      case "Fixing":
        return yield* fixing(c, now, phase);
      case "Rechecking":
        return yield* rechecking(c, now, phase);
      case "Rerunning":
        return yield* rerunning(c, now, phase);
    }
  });

/**
 * Rust's `green_and_clean`: whether a PR behind `trunk` merges as it is: no conflict, a trunk that
 * is not strict, its checks passed, and no change to an `up_to_date_paths` file.
 */
const greenAndClean = (
  repo: RepoName,
  trunk: string,
  pr: PullRequest.PullRequest,
  settings: RepoConfig.RepoSettings,
): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    if (pr.conflicting) return false;
    const gh = yield* GitHub;
    const rules = yield* gh.branchRules(repo, trunk);
    if (rules.strict) return false;
    // With none required, an empty list of checks would pass: CI may not have started.
    const checks = yield* gh.checks(repo, pr.headRefOid);
    if (checks.byName.size === 0 || Checks.verdict(checks, rules.checks)[0] !== "Passed") {
      return false;
    }
    return !(yield* changesUpToDate(repo, settings, [pr.number]));
  });

/**
 * Rust's `changes_up_to_date`: whether one of `prs` changes an `up_to_date_paths` file: it then
 * merges only on checks that ran on the trunk as it is.
 */
const changesUpToDate = (
  repo: RepoName,
  settings: RepoConfig.RepoSettings,
  prs: ReadonlyArray<PrNumber>,
): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const paths = settings.up_to_date_paths;
    if (paths.length === 0) return false;
    const gh = yield* GitHub;
    for (const number of prs) {
      // A list GitHub cut may hide a match.
      if (yield* gh.changesMatching(repo, number, paths, true)) return true;
    }
    return false;
  });

/** Rust's `merges_as_is`. */
const mergesAsIs = (c: Ctx, unit: Unit): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const pr = top(unit);
    const suspect = Option.exists(c.lane.bisect, (b) => b.suspects.includes(unit.number));
    if (unit.stacked || suspect) return false;
    const gh = yield* GitHub;
    const trunk = yield* gh.branchSha(c.repo, c.trunk);
    if (!(yield* gh.behind(c.repo, trunk, pr.headRefOid))) return false;
    return yield* greenAndClean(c.repo, c.trunk, pr, c.settings);
  });

const rebasing = (c: Ctx, now: Unit): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = unitPrs(now);
    const asIs = c.run.maySkipRebase && (yield* mergesAsIs(c, now));
    c.run = { ...c.run, maySkipRebase: false, asIs };
    if (asIs) {
      const base = yield* gh.branchSha(c.repo, c.trunk);
      const heads = yield* branchHeads(c.repo, now.layers);
      c.run = { ...c.run, heads };
      recordAll(c.p, prs, "rebase-skipped", c.trunk);
      for (const n of prs) {
        comment(
          c.p,
          n,
          `Skipping the rebase: this merges cleanly into \`${c.trunk}\`, and its checks passed.`,
        );
      }
      return yield* step(c, Option.some(now), {
        kind: "Rebased",
        head: top(now).headRefOid,
        base,
      });
    }
    if (isFork(now)) {
      const trunk = yield* gh.branchSha(c.repo, c.trunk);
      const block = yield* forkBlock(c.repo, c.trunk, trunk, top(now), c.settings);
      if (Option.isSome(block) && block.value.kind === "eject") {
        const reason: Job.EjectReason = { kind: "Fork", reason: block.value.why };
        return yield* finish(c, Option.some(now), {
          kind: "ejected",
          reason,
          heads: [top(now).headRefOid],
        });
      }
      if (Option.isSome(block) && block.value.kind === "hold") {
        return yield* step(c, Option.some(now), { kind: "OnHold", hold: block.value.hold });
      }
    }
    recordAll(c.p, prs, "rebasing", `onto ${c.trunk}`);
    // Said once while the lane is on this rebase: a start that found the branch pushed to begins
    // it again with nothing new to say.
    if (c.run.rebaseSaid !== true)
      for (const n of prs) comment(c.p, n, `Rebasing onto \`${c.trunk}\`.`);
    c.run = { ...c.run, rebaseSaid: true };
    return yield* addJob(c, now, {
      task: "rebase",
      conflicts: c.run.agent ? "resolve" : "leave",
    });
  });

/**
 * Rust's `run_job` for `Phase::Fixing`: the failing layer's fix, its checks' failures read from
 * GitHub, on the head the checks ran on, onto the trunk's head for the bottom layer or the layer
 * below's head above it.
 */
const fixing = (
  c: Ctx,
  now: Unit,
  phase: Extract<Job.Phase, { readonly kind: "Fixing" }>,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = unitPrs(now);
    const failing = c.run.failing;
    const attempt = `attempt ${c.job.fixes} of ${c.job.fixAttempts}`;
    const on = now.stacked ? ` on #${now.layers[failing]?.number ?? top(now).number}` : "";
    const failed = phase.failed.join(", ");
    recordAll(c.p, prs, "fixing", `${failed}${on}, ${attempt}`);
    for (const n of prs)
      comment(c.p, n, `Required checks failed${on}: ${failed}. Fixing them, ${attempt}.`);
    const head = c.run.heads[failing] ?? phase.head;
    const below = failing === 0 ? phase.base : (c.run.heads[failing - 1] ?? phase.base);
    const failures = yield* gh.checkFailures(c.repo, head, phase.failed);
    return yield* addJob(c, now, { task: "fix", layer: failing, head, base: below, failures });
  });

/**
 * Rust's `run_job` for `Phase::Rechecking`: the agent found nothing to fix, so the failing layer's
 * checks run again on a new commit of its head's files.
 */
const rechecking = (
  c: Ctx,
  now: Unit,
  phase: Extract<Job.Phase, { readonly kind: "Rechecking" }>,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const prs = unitPrs(now);
    const failed = phase.failed.join(", ");
    recordAll(c.p, prs, "rechecking", failed);
    for (const n of prs)
      comment(
        c.p,
        n,
        `The agent found nothing to fix in the code for ${failed}. Running the checks again.`,
      );
    const failing = c.run.failing;
    return yield* addJob(c, now, {
      task: "recheck",
      layer: failing,
      head: c.run.heads[failing] ?? phase.head,
    });
  });

/**
 * Rust's `run_job` for `Phase::Rerunning` and its `rerun_failed`: GitHub Actions runs the failed
 * jobs of the workflow runs `runs` again, on the failing layer's head as the checks were judged on
 * it, once; the job waits, at most `RERUN_STARTS_WITHIN` from the ask, for its checks to show none
 * of the runs still to run again, and reads them again from then. A rerun asks GitHub, not the
 * runner: nothing counts toward fair use.
 *
 * Where it differs from the Rust, on purpose:
 * - The wait is the job's, polled, where the Rust slept inside one pass.
 * - The ask is committed before GitHub hears it (`JobRun.rerunAsked`). A step that finds it with
 *   no answer asks again only the runs still listed to run again, and an answer that may be to a
 *   rerun GitHub already took is no refusal: the wait from the ask decides.
 * - A GitHub failure other than a rate limit, in the ask or a read of the wait, is tried again in
 *   place until the wait from the ask is past, where the Rust took the ask's as a failed rerun.
 * - The branch is read again before the ask is recorded: a push since is judged afresh.
 */
const rerunning = (
  c: Ctx,
  now: Unit,
  phase: Extract<Job.Phase, { readonly kind: "Rerunning" }>,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    // The head the runs were read on: a push since leaves them the old head's.
    const head = c.run.heads[c.run.failing] ?? phase.head;
    const recorded = c.run.rerunAsked;
    if (recorded?.head === head) {
      return yield* recorded.answered
        ? rerunWait(c, now, phase, head, recorded.at)
        : rerunAsk(c, now, phase, head, recorded.at, false);
    }
    const prs = unitPrs(now);
    // The branch read again: a push since is judged afresh, and the old head's runs not asked. A
    // branch gone is no head to run again: polled, the next step reads the PR as it is. A read
    // that fails otherwise leaves the ask as the Rust's, which read nothing.
    if (!isFork(now)) {
      const branch = yield* rerunCall(branchHeads(c.repo, now.layers));
      if (Result.isFailure(branch)) {
        if (branch.failure._tag === "GitHubNotFound")
          return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(RERUN_POLL));
        yield* Effect.logWarning(
          "asking for a rerun on the head read: its branch read failed",
          branch.failure,
        );
      } else if (branch.success.join("\n") !== c.run.heads.join("\n")) {
        recordAll(c.p, prs, "head-moved", "the PR branch was pushed to");
        c.run = { ...c.run, heads: branch.success };
        return yield* step(c, Option.some(now), { kind: "HeadMoved" });
      }
    }
    const asked = { at: c.p.now, head, answered: false };
    const writing = new Pending(`${c.p.key}/rerun`, c.p.now);
    const what = phase.failed.join(", ");
    recordAll(writing, prs, "rerunning", what);
    for (const n of prs)
      comment(
        writing,
        n,
        `Required checks failed: ${what}. Running the failed jobs again once, as a failure may not be the code's.`,
      );
    // On the run as stored, as an ejection's intent is (`JobRun.ejecting`): a step cut short after
    // it commits nothing else of its own, and its replay finds the ask.
    const stored = Option.getOrUndefined(yield* c.p.run(c.trunk)) as LaneRun | undefined;
    writing.saveRun(c.trunk, {
      ...(stored?.kind === "job" ? stored : c.run),
      rerunAsked: asked,
    } satisfies JobRun);
    // Guards no job's row, so it stands, or fails the step, which asks nothing.
    yield* writing.commit(Option.none());
    c.run = { ...c.run, rerunAsked: asked };
    return yield* rerunAsk(c, now, phase, head, asked.at, true);
  });

/**
 * A GitHub call of the rerun: its failure, rate limits aside, is the rerun's to try again in place
 * (`rerunRetry`), never the lane's, which would delete the run and rebase it again.
 */
const rerunCall = <A>(
  e: Effect.Effect<A, GitHubError, GitHub>,
): Effect.Effect<Result.Result<A, GitHubFailed | GitHubNotFound>, GitHubRateLimited, GitHub> =>
  Effect.catch(Effect.map(e, Result.succeed), (err) =>
    err._tag === "GitHubRateLimited" ? Effect.fail(err) : Effect.succeed(Result.fail(err)),
  );

const rerunNeverStarted = () =>
  `GitHub did not start the failed jobs again within ${Duration.toMinutes(RERUN_STARTS_WITHIN)} minutes`;

/** A failed GitHub call of the rerun: polled again, until the wait from the ask is past. */
const rerunRetry = (
  c: Ctx,
  now: Option.Option<Unit>,
  head: string,
  at: number,
  e: GitHubFailed | GitHubNotFound,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    if (c.p.now - at >= ms(RERUN_STARTS_WITHIN)) {
      // A wait the alarm's spent budget ended: the step after it runs in another alarm.
      const after = isBudgetExceeded(e) ? ms((yield* QueueConfig).poll) : 0;
      return yield* rerunFailed(c, now, head, rerunNeverStarted(), after);
    }
    yield* Effect.logWarning("running the failed jobs again", e);
    return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(RERUN_POLL));
  });

/**
 * Asks GitHub to run the failed jobs again: `first`, every run judged; otherwise only those still
 * listed to run again, as GitHub may have taken an ask whose answer was lost.
 */
const rerunAsk = (
  c: Ctx,
  now: Unit,
  phase: Extract<Job.Phase, { readonly kind: "Rerunning" }>,
  head: string,
  at: number,
  first: boolean,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = unitPrs(now);
    let runs = phase.runs;
    if (!first) {
      const listed = yield* rerunCall(gh.checks(c.repo, head));
      if (Result.isFailure(listed))
        return yield* rerunRetry(c, Option.some(now), head, at, listed.failure);
      const still = new Set(listed.success.reruns.values());
      runs = runs.filter((run) => still.has(run));
    }
    const jobs: Array<Checks.FailedJob> = [];
    for (const run of runs) {
      // What failed, read before the run's latest attempt is the next one: a report only, so a
      // failed read leaves it out and the jobs still run again.
      const failed = yield* bestEffort(
        gh.failedJobs(c.repo, run, phase.failed),
        [],
        "reading failed jobs",
      );
      const outcome = yield* rerunCall(gh.rerunFailedJobs(c.repo, head, run));
      if (Result.isFailure(outcome)) {
        // The runs already started are recorded: the replay asks only those still listed.
        if (jobs.length > 0) yield* Flakes.ranAgain(c.p, prs, head, jobs);
        return yield* rerunRetry(c, Option.some(now), head, at, outcome.failure);
      }
      const answer = outcome.success;
      // Only a first ask knows no rerun of its own is going: a later one's doubt is the wait's.
      if (answer.kind === "refused" || (answer.kind === "inDoubt" && first)) {
        return yield* rerunFailed(c, Option.some(now), head, answer.reason);
      }
      // Started, or a later ask's doubt, which the wait reads as running: its jobs ran again.
      jobs.push(...failed);
    }
    if (jobs.length > 0) yield* Flakes.ranAgain(c.p, prs, head, jobs);
    c.run = { ...c.run, rerunAsked: { at, head, answered: true } };
    return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(RERUN_POLL));
  });

/** Waits for GitHub to show the runs running again, at most `RERUN_STARTS_WITHIN` from the ask. */
const rerunWait = (
  c: Ctx,
  now: Unit,
  phase: Extract<Job.Phase, { readonly kind: "Rerunning" }>,
  head: string,
  at: number,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const checks = yield* rerunCall((yield* GitHub).checks(c.repo, head));
    if (Result.isFailure(checks))
      return yield* rerunRetry(c, Option.some(now), head, at, checks.failure);
    if (![...checks.success.reruns.values()].some((run) => phase.runs.includes(run))) {
      c.run = { ...c.run, publishedAt: c.p.now, rerunAsked: undefined };
      return yield* step(c, Option.some(now), { kind: "ChecksRerun" });
    }
    if (c.p.now - at >= ms(RERUN_STARTS_WITHIN)) {
      return yield* rerunFailed(c, Option.some(now), head, rerunNeverStarted());
    }
    return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(RERUN_POLL));
  });

/**
 * GitHub ran no failed job again on `head`: kept in the store, by the failing layer's PR, so it
 * is not asked again there; and the fix follows.
 */
const rerunFailed = (
  c: Ctx,
  now: Option.Option<Unit>,
  head: string,
  why: string,
  after = 0,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    // With no read of the unit, as the job holds it: the same PRs, which a read that showed them
    // changed would have ended the job for.
    const layers = Option.match(now, {
      onNone: () => c.run.unit.layers.map((l) => l.number),
      onSome: unitPrs,
    });
    Flakes.refusedRerun(c.p, layers[c.run.failing] ?? c.run.unit.number, head);
    recordAll(c.p, layers, "rerun-failed", why);
    c.run = { ...c.run, rerunAsked: undefined };
    return yield* step(c, now, { kind: "RerunFailed", reason: why }, after);
  });

/**
 * Whether a stack's layer is not at the head its publish names, read as `branches`: pushed to since
 * the queue published it. A stack's tested heads are the heads it published, so a layer elsewhere
 * is a push. A publish that names no heads (one PR's, or one told before a stack's named them) is
 * taken as the branches show it.
 */
const pushedSincePublish = (
  unit: UnitRef,
  event: { readonly heads?: ReadonlyArray<string> },
  branches: ReadonlyArray<string>,
): boolean =>
  unit.stacked && event.heads !== undefined && event.heads.join("\n") !== branches.join("\n");

/** A stack pushed to since its publish: started over on the branches, as a push anywhere. */
const pushedAfterPublish = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> => {
  const prs = c.run.unit.layers.map((l) => l.number);
  recordAll(c.p, prs, "head-moved", "the PR branch was pushed to");
  return step(c, Option.none(), { kind: "HeadMoved" });
};

/**
 * What the Rust's `run_job` does with a fix's or a re-check's event: the heads the restack judged,
 * or the branches as they are once published, said on every PR; a re-check's head kept, for its
 * checks to count only if what failed ran again.
 */
const afterFix = (
  c: Ctx,
  phase: Extract<Job.Phase, { readonly kind: "Fixing" | "Rechecking" }>,
  event: Job.Event,
  at: number,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    c.run = { ...c.run, publishedAt: at };
    if (event.kind === "RestackFailed") c.run = { ...c.run, heads: event.heads };
    const layers = c.run.unit.layers;
    const prs = layers.map((l) => l.number);
    const said =
      event.kind === "Fixed"
        ? phase.kind === "Fixing"
          ? `Pushed a fix as ${event.head}. Waiting for checks.`
          : `Pushed ${event.head}. Waiting for checks.`
        : event.kind === "Rebased" && phase.kind === "Fixing"
          ? `Rebased to ${event.head}, as the fix needs what \`${c.trunk}\` has. Waiting for checks.`
          : undefined;
    if (said !== undefined && (event.kind === "Fixed" || event.kind === "Rebased")) {
      const heads = yield* branchHeads(c.repo, layers);
      c.run = { ...c.run, heads };
      if (pushedSincePublish(c.run.unit, event, heads)) {
        recordAll(c.p, prs, "published", event.head);
        return yield* pushedAfterPublish(c);
      }
      if (phase.kind === "Rechecking") {
        const rechecked = heads[c.run.failing] ?? event.head;
        c.lane = Lane.setRecheck(c.lane, c.run.unit.number, rechecked, phase.failed);
        c.p.saveLane(c.trunk, c.lane);
      }
      recordAll(c.p, prs, "published", event.head);
      for (const n of prs) comment(c.p, n, said);
    }
    // Unlike the Rust, whose give-up lived only in its job: kept with the lane, in the step that
    // decides the re-check, so a run that fails before the re-check is recorded cannot earn a
    // second fix on the same heads.
    if ((event.kind === "FixGaveUp" || event.kind === "Retitled") && phase.kind === "Fixing") {
      c.lane = Lane.setGaveUp(c.lane, c.run.unit.number, c.run.heads, c.run.failing, phase.failed);
      c.p.saveLane(c.trunk, c.lane);
    }
    return yield* step(c, Option.none(), event);
  });

/**
 * A job's count told to billing: the plan unread fails the job, as the Rust's `counted` fails it,
 * on the PR's clock of failures (`JOB_ERRORS_FOR`).
 */
const counting = <A, E, R>(told: Effect.Effect<A, E | BillingUnavailable, R>) =>
  Effect.mapError(told, (e) =>
    isBillingUnavailable(e)
      ? new JobFailed({ reason: `the plan could not be read: ${e.reason}`, agentUnavailable: null })
      : (e as Exclude<E, BillingUnavailable>),
  );

/** Records a sandbox job under an id fixed now, committed with the step; the next step starts it. */
const addJob = (c: Ctx, now: Unit, task: Task): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    // A fork's rebase spends one more of the queue: past the bound, it ends as a start would.
    if (isFork(now)) {
      const known = yield* (yield* QueueStore).forkSpent(now.number);
      if (Option.exists(known, (k) => k.spent >= FORK_SPEND)) {
        return save(c, { waiting: overspent }, c.p.now);
      }
      c.p.spendFork(now.number, Option.none(), 1);
    }
    // Never less than the sandbox's own allowance for a job: one the queue gives up on first is
    // cancelled while it still runs.
    const timeout = Math.max(ms((yield* QueueConfig).jobTimeout), (yield* Sandbox).waitsMs ?? 0);
    // The heads the job is to judge, as the branches have them now, as the Rust's `fetch_layers`
    // reads them: the PR's own read lags a push by seconds, and a sandbox that read the branch
    // would find the job's head already moved. A fork's is the head the queue pinned.
    const heads = isFork(now)
      ? now.layers.map((pr) => pr.headRefOid)
      : yield* branchHeads(c.repo, now.layers);
    const id = `${c.run.id}/${c.run.jobs}`;
    const job: SandboxJob = {
      id,
      repo: c.repo.toString(),
      private: c.run.snap.private,
      trunk: c.trunk,
      trunkSha: c.run.snap.trunkSha,
      settings: c.run.settings,
      mergeMethod: c.run.snap.mergeMethod,
      mergeMethods: c.run.snap.mergeMethods,
      number: now.number,
      base: now.base,
      stacked: now.stacked,
      layers: now.layers.map((pr, i) => ({
        number: pr.number,
        headRefName: pr.headRefName,
        headRefOid: heads[i] ?? pr.headRefOid,
        isCrossRepository: pr.isCrossRepository,
      })),
      ...task,
    };
    c.p.addJob({
      id,
      trunk: c.trunk,
      pr: c.run.unit.number,
      spec: job,
      startedAt: c.p.now,
      deadline: c.p.now + timeout,
    });
    return save(
      c,
      { jobs: c.run.jobs + 1, waiting: { kind: "sandbox", id, started: false } },
      c.p.now,
    );
  });

/**
 * What the Rust's `run_job` does with the event its sandbox call returned. The publish happened
 * when the job finished, `at`, not when its result is read.
 */
const afterSandbox = (
  c: Ctx,
  result: JobResult,
  at: number,
  judged: string,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    if (result.kind === "error") {
      const [only] = c.run.unit.layers;
      if (!c.run.unit.stacked && only !== undefined && only.isCrossRepository) {
        return yield* new ForkRefused({ reason: result.reason });
      }
      return yield* new JobFailed({
        reason: result.reason,
        agentUnavailable: result.agentUnavailable,
      });
    }
    const event = result.event;
    const phase = c.job.phase;
    if (phase.kind === "Fixing" || phase.kind === "Rechecking")
      return yield* afterFix(c, phase, event, at);
    if (phase.kind !== "Rebasing") {
      // A rerun asks GitHub, not the sandbox: no job of the run's answers it.
      return yield* new NotPorted({
        feature: "a sandbox result outside a rebase",
        where: "a sandbox result",
      });
    }
    // Getting ready resolves it off the lane: GitHub may not show the conflict yet.
    // The rebase is over, but for a start that found the branch pushed to: the next is new.
    if (event.kind !== "HeadMoved") c.run = { ...c.run, rebaseSaid: false };
    // Of the head the rebase read: a stack's run reads its branches as it begins, after the job
    // was saved; a sandbox that does not say read the job's.
    if (event.kind === "RebaseConflict")
      yield* (yield* Prep).conflicted(c.p, c.run.unit.number, event.heads?.at(-1) ?? judged);
    c.run = { ...c.run, publishedAt: at };
    // What the rebase judged, before any publish: not the refs as they are now.
    if (event.kind === "RebaseFailed") c.run = { ...c.run, heads: event.heads };
    const layers = c.run.unit.layers;
    if (event.kind === "Rebased") {
      // A fork PR may merge the head the queue published itself.
      const [only] = layers;
      if (!c.run.unit.stacked && only !== undefined && only.isCrossRepository) {
        c.lane = Lane.accept(c.lane, c.run.unit.number, event.head);
        c.p.saveLane(c.trunk, c.lane);
      }
      // A fork's is the head the job published: its pull ref may show it only seconds later, and
      // the checks that gate the merge are that commit's.
      const forked = !c.run.unit.stacked && only !== undefined && only.isCrossRepository;
      const heads = forked ? [event.head] : yield* branchHeads(c.repo, layers);
      c.run = { ...c.run, heads };
      const prs = layers.map((l) => l.number);
      recordAll(c.p, prs, "published", event.head);
      if (pushedSincePublish(c.run.unit, event, heads)) return yield* pushedAfterPublish(c);
      for (const n of prs) comment(c.p, n, `Rebased to ${event.head}. Waiting for checks.`);
    }
    return yield* step(c, Option.none(), event);
  });

/** Rust's `checks_verdict`. */
const checksVerdict = (
  c: Ctx,
  head: string,
  publishedAt: number,
  rechecking: ReadonlyArray<string>,
): Effect.Effect<
  {
    readonly verdict: readonly [Checks.CheckState, ReadonlyArray<string>];
    readonly unreported: ReadonlyArray<string>;
    readonly reruns: ReadonlyArray<number>;
  },
  GitHubError,
  GitHub
> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const required = [...(yield* gh.branchRules(c.repo, c.trunk)).checks];
    const noneRequired = required.length === 0;
    const checks = yield* gh.checks(c.repo, head);
    // A recheck counts only if what failed ran again: CI may skip a commit that changes nothing.
    if (rechecking.length > 0) {
      if (noneRequired) required.push(...checks.byName.keys());
      for (const name of rechecking) if (!required.includes(name)) required.push(name);
    }
    const skipped = rechecking.filter((n) => checks.skipped.has(n));
    let verdict: readonly [Checks.CheckState, ReadonlyArray<string>] = Checks.verdict(
      checks,
      required,
    );
    if (verdict[0] === "Passed" && noneRequired && c.p.now - publishedAt < ms(NO_CHECKS_GRACE)) {
      verdict = ["Pending", []];
    } else if (verdict[0] === "Passed" && skipped.length > 0) {
      verdict = ["Failed", skipped];
    }
    const judged =
      verdict[0] === "Failed"
        ? Option.some(verdict[1])
        : verdict[0] === "Passed"
          ? Option.some(required)
          : Option.none();
    if (Option.isSome(judged)) {
      const running = Option.isSome(checks.workflowsRunning)
        ? checks.workflowsRunning.value
        : yield* gh.workflowsRunning(c.repo, head);
      if (running && Checks.rerunning(yield* gh.checkListing(c.repo, head), judged.value)) {
        verdict = ["Pending", verdict[1]];
      }
    }
    let unreported = Checks.unreported(checks, required);
    // A workflow run queued behind its concurrency group has no check runs yet.
    if (
      unreported.length > 0 &&
      Option.isNone(checks.workflowsRunning) &&
      (yield* gh.workflowsRunning(c.repo, head))
    ) {
      unreported = [];
    }
    const reruns =
      verdict[0] === "Failed"
        ? [
            ...new Set(
              verdict[1].flatMap((n) => Option.toArray(Option.fromNullishOr(checks.reruns.get(n)))),
            ),
          ].sort((a, b) => a - b)
        : [];
    return { verdict, unreported, reruns };
  });

const awaitingChecks = (
  c: Ctx,
  now: Unit,
  base: string,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const prs = unitPrs(now);
    const trunk = yield* gh.branchSha(c.repo, c.trunk);
    // The refs, not `headRefOid`: the PR lags behind our own publish for a few seconds.
    const branch = yield* branchHeads(c.repo, now.layers);
    if (branch.join("\n") !== c.run.heads.join("\n")) {
      const behind = yield* forkBehind(c, now, branch);
      if (behind === "wait")
        return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(CHECKS_POLL));
      recordAll(c.p, prs, "head-moved", "the PR branch was pushed to");
      // The rebase that follows judges the author's head, not the one published.
      const heads = yield* branchHeads(c.repo, now.layers);
      c.run = { ...c.run, heads };
      return yield* step(c, Option.some(now), { kind: "HeadMoved" });
    }
    if (trunk !== base) {
      recordAll(c.p, prs, "base-moved", "the trunk moved outside the queue");
      return yield* step(c, Option.some(now), { kind: "BaseMoved" });
    }
    const heads = c.run.heads;
    // Runs waiting for approval can show as failed checks.
    if (isFork(now) && (yield* gh.awaitingApproval(c.repo, heads[0] ?? ""))) {
      return yield* step(c, Option.some(now), {
        kind: "OnHold",
        hold: { kind: "workflow_approval" },
      });
    }
    // GitHub merges a stack only when every layer's required checks passed.
    let state: Checks.CheckState = "Passed";
    let names: Array<string> = [];
    let reruns: ReadonlyArray<number> = [];
    let failing = c.run.failing;
    const silent: Array<readonly [string, string]> = [];
    const recheck = Lane.recheck(c.lane, now.number);
    for (const [i, head] of heads.entries()) {
      const again = Option.match(
        Option.filter(recheck, ([rechecked]) => rechecked === head),
        { onNone: () => [], onSome: ([, names]) => names },
      );
      const checks = yield* checksVerdict(c, head, c.run.publishedAt, again);
      for (const n of checks.unreported) silent.push([head, n]);
      const [s, ns] = checks.verdict;
      if (s === "Failed") {
        failing = i;
        const layer = now.layers[i]?.number ?? now.number;
        if (!(yield* Flakes.rerunRefused(c.p, layer, head))) reruns = checks.reruns;
        state = "Failed";
        names = [...ns];
        break;
      }
      if (s === "Pending") {
        state = "Pending";
        names.push(...ns);
      }
    }
    c.run = { ...c.run, failing };
    // Rust's `Unreported::missing`: each (head, check)'s clock, from no earlier than the publish.
    const clocks = c.run.unreported.filter(([h, n]) =>
      silent.some(([sh, sn]) => sh === h && sn === n),
    );
    const missing: Array<readonly [string, string]> = [];
    for (const [h, n] of silent) {
      let clock = clocks.find(([ch, cn]) => ch === h && cn === n);
      if (clock === undefined) {
        clock = [h, n, c.p.now];
        clocks.push(clock);
      }
      const since = Math.max(clock[2], c.run.publishedAt);
      if (
        c.p.now - since >= ms(Job.CHECKS_MISSING_FOR) &&
        !missing.some(([mh, mn]) => mh === h && mn === n)
      ) {
        missing.push([h, n]);
      }
    }
    c.run = { ...c.run, unreported: clocks };
    const missingOn = (head: string) => missing.some(([h]) => h === head);
    const missingNames = [...new Set(missing.map(([, n]) => n))];
    // Getting ready reads a skipped check as a pass, which a recheck's is not.
    const rechecking = Option.exists(recheck, ([head]) => heads.includes(head));
    if (rechecking) reruns = [];
    // The agent gave up on these very heads in a run that ended before its re-check was recorded:
    // the re-check is owed, not another fix. A moved head answers for nothing.
    const gave = Option.filter(
      Lane.gaveUp(c.lane, now.number),
      (g) => g.layer === failing && g.heads.join("\n") === heads.join("\n"),
    );
    if (state === "Failed" && Option.isSome(gave) && !c.job.rechecked) {
      const head = heads[failing] ?? "";
      c.job = {
        ...c.job,
        phase: { kind: "Rechecking", head, base, failed: gave.value.failed },
        rechecked: true,
      };
      return save(c, { waiting: { kind: "none" } }, c.p.now);
    }
    switch (state) {
      case "Passed":
        for (const head of heads) {
          const passed = yield* Flakes.reportPassed(c.p, prs, head);
          if (Option.isNone(passed)) continue;
          recordAll(c.p, passed.value.prs, "rerun-passed", passed.value.each);
        }
        return yield* step(c, Option.some(now), { kind: "ChecksPassed" });
      case "Failed":
        if (!c.run.agent && reruns.length > 0) {
          return yield* step(c, Option.some(now), {
            kind: "OnHold",
            hold: { kind: "prep_checks", waiting: names },
          });
        }
        if (!c.run.agent && !rechecking && Job.canFix(c.job)) {
          return yield* step(c, Option.some(now), {
            kind: "OnHold",
            hold: { kind: "prep_fixing" },
          });
        }
        if (reruns.length > 0) {
          return yield* step(c, Option.some(now), {
            kind: "ChecksRerunnable",
            failed: names,
            runs: reruns,
          });
        }
        return yield* step(c, Option.some(now), { kind: "ChecksFailed", failed: names });
      case "Pending": {
        if (missing.length > 0) {
          // Checks that never report on a head the PR does not show are not renamed: GitHub did
          // not follow the push. Only a layer missing its checks is asked.
          const behind = now.layers.findIndex(
            (pr, i) => pr.headRefOid !== heads[i] && missingOn(heads[i] ?? ""),
          );
          const pr = now.layers[behind];
          if (pr !== undefined) {
            const published = heads[behind] ?? "";
            const judged = now.layers.map((l, i) =>
              l.number === pr.number ? pr.headRefOid : (heads[i] ?? ""),
            );
            return yield* finish(c, Option.some(now), {
              kind: "ejected",
              reason: {
                kind: "HeadNotFollowed",
                number: pr.number,
                published,
                seen: pr.headRefOid,
              },
              heads: judged,
            });
          }
          // A layer GitHub moved to its published head, but started no pull_request run on.
          for (const [i, layer] of now.layers.entries()) {
            const head = heads[i] ?? "";
            const before = c.run.unit.layers[i]?.head ?? "";
            if (
              before === head ||
              !missingOn(head) ||
              Checks.pullRequestRun(yield* gh.checkListing(c.repo, head)) ||
              !Checks.pullRequestRun(yield* gh.checkListing(c.repo, before))
            ) {
              continue;
            }
            return yield* finish(c, Option.some(now), {
              kind: "ejected",
              reason: {
                kind: "NoRunStarted",
                number: layer.number,
                published: head,
                checks: missingNames,
              },
              heads,
            });
          }
          return yield* step(c, Option.some(now), { kind: "ChecksMissing", names: missingNames });
        }
        if (c.p.now - c.run.publishedAt >= ms(Job.CHECKS_TIMEOUT)) {
          return yield* step(c, Option.some(now), { kind: "ChecksTimedOut", names });
        }
        const more = yield* syncWhileRunning(c);
        return save(c, { waiting: { kind: "poll" } }, more ? c.p.now : c.p.now + ms(CHECKS_POLL));
      }
    }
  });

/**
 * Rust's `SyncWhileRunning::poll`: once a poll while the job waits for checks, the lane takes in
 * the PRs labeled, unlabeled, held or released meanwhile; the job's own entries stay. A sync that
 * fails leaves the lane as it was, as the Rust's warns. Only this lane: the others are their own
 * ticks' and runs' to sync, as the lanes are independent.
 */
const syncWhileRunning = (c: Ctx): Effect.Effect<boolean, GitHubRateLimited, LoopEnv> =>
  Effect.gen(function* () {
    const poll = ms((yield* QueueConfig).poll);
    if (c.p.now - c.run.syncedAt < poll) return false;
    c.run = { ...c.run, syncedAt: c.p.now };
    const sp = new Pending(`${c.p.key}/sync`, c.p.now);
    const synced = yield* bestEffort(
      Effect.gen(function* () {
        // An ending a cut step left marked: the lane step syncs nothing until a tick finished it.
        if (yield* endingsMarked) {
          return Option.none<readonly [Lane.Lane, boolean, ReadonlyArray<PrNumber>]>();
        }
        const found = yield* readRepo(c.repo, sp, false);
        // A plan it could not read changes no hold: this sync waits for the next.
        if (Option.exists(found, (r) => Option.isSome(r.planUnread))) {
          return Option.none<readonly [Lane.Lane, boolean, ReadonlyArray<PrNumber>]>();
        }
        if (Option.isNone(found)) {
          return Option.none<readonly [Lane.Lane, boolean, ReadonlyArray<PrNumber>]>();
        }
        const read = found.value;
        const lane = laneFor(read, c.trunk);
        const us = unitsInto(read, c.trunk);
        return Option.some(
          yield* syncLane(c.repo, read, c.trunk, lane, us, Lane.active(lane), sp, false),
        );
      }),
      Option.none(),
      "could not sync the lane while a job runs",
    );
    if (Option.isNone(synced)) return false;
    const [lane, more] = synced.value;
    c.p.absorb(sp);
    c.lane = lane;
    // PRs left to let go: the lane syncs again at its next step, not a poll later.
    if (more) c.run = { ...c.run, syncedAt: c.p.now - poll };
    return more;
  });

const merging = (c: Ctx, now: Unit, head: string): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const moved = yield* movedFromTested(c, now, head);
    if (Option.isSome(moved)) return moved.value;
    const held = yield* holdsBeforeMerge(c, now);
    if (Option.isSome(held)) return held.value;
    yield* carryClosingIssues(c, now);
    // Rust's `start_merge`: the intent is saved before GitHub is asked.
    c.lane = {
      ...c.lane,
      merging: Option.some({
        number: now.number,
        prs: unitPrs(now),
        top: top(now).number,
        head,
        ...(now.stacked ? { heads: c.run.heads } : {}),
      }),
    };
    c.p.saveLane(c.trunk, c.lane);
    return save(c, { waiting: { kind: "mergeAsk" } }, c.p.now);
  });

/** What holds a merge: GitHub's own holds, then the review's. Rust's `Phase::Merging` checks. */
const holdsBeforeMerge = (
  c: Ctx,
  now: Unit,
): Effect.Effect<Option.Option<StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const reviewed = now.layers.map(
      (pr, i) => [pr.number, c.run.heads[i] ?? "", pr.unresolvedThreads] as const,
    );
    const held = unitHold(now);
    if (Option.isSome(held)) {
      return Option.some(yield* step(c, Option.some(now), { kind: "OnHold", hold: held.value }));
    }
    const review = yield* (yield* ReviewGate).hold(
      c.settings,
      now.stacked,
      reviewed,
      c.trunk,
      c.p.gate,
      now.layers,
    );
    if (Option.isSome(review)) {
      return Option.some(yield* step(c, Option.some(now), { kind: "OnHold", hold: review.value }));
    }
    return Option.none();
  });

/**
 * Rust's `carry_closing_issues`, before the merge's intent as the Rust's before `start_merge`:
 * each layer's body names the issues its commits close, so the merge closes them. GitHub closes
 * them only for what a body says as it merges. It never holds up the merge: a failure leaves the
 * issues to close by hand. The body is read fresh, so an edit made while the PR waited stays.
 */
const carryClosingIssues = (c: Ctx, now: Unit): Effect.Effect<void, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    if (c.trunk !== c.run.snap.defaultBranch) return;
    const gh = yield* GitHub;
    for (const [i, pr] of now.layers.entries()) {
      const tested = c.run.heads[i];
      if (tested === undefined) break;
      yield* Effect.gen(function* () {
        const messages = yield* gh.commitMessages(c.repo, pr.number);
        if ((yield* prHead(c.repo, pr)) !== tested) return;
        const body = yield* gh.prBody(c.repo, pr.number);
        const carried = Closing.bodyClosingCommitIssues(body, messages, c.repo.toString());
        if (Option.isSome(carried)) yield* gh.setBody(c.repo, pr.number, carried.value);
      }).pipe((carried) =>
        bestEffort(carried, undefined, "could not name the issues its commits close"),
      );
    }
  });

/**
 * Asks GitHub for the merge whose intent the last step committed, once the PR is seen again just
 * before: a wait, as for a rate limit, may have let its label go, or a hold come.
 */
const mergeAsk = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const phase = c.job.phase;
    const merge = Option.getOrUndefined(c.lane.merging);
    if (phase.kind !== "Merging" || merge === undefined) {
      return yield* new QueueFailed({ reason: "a merge without its intent" });
    }
    const screened = yield* preMerge(c, phase.head);
    if (Result.isFailure(screened)) return screened.failure;
    const method = yield* mergeMethod(
      c.repo,
      c.trunk,
      c.run.snap.mergeMethod,
      c.run.snap.mergeMethods,
    );
    const asked = { ...merge, head: phase.head };
    const first = yield* askMerge(
      c.repo,
      c.trunk,
      c.settings,
      c.lane,
      asked,
      method,
      // The run's wait keeps the heads it waited at: any other wait it moved to forgot them.
      c.run.waiting.kind === "mergeAsk"
        ? Option.fromUndefinedOr(c.run.waiting.waited)
        : Option.none(),
      c.p,
      true,
    );
    const answered = yield* mergeAnswered(
      c.repo,
      c.trunk,
      c.settings,
      c.lane,
      asked,
      first,
      method,
      false,
      c.p,
    );
    return yield* mergeOutcome(c, answered, c.p.now);
  });

/**
 * What the job decides before it asks for its merge: the unit as GitHub shows it now (`screen`,
 * which ends the job as the PR's state calls for), its branches where the tested heads are, and
 * no hold. The unit, or the step that ended the job. The ask itself passes `mayMerge` too.
 */
const preMerge = (
  c: Ctx,
  head: string,
): Effect.Effect<Result.Result<Unit, StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const screened = yield* screen(c);
    if (Result.isFailure(screened)) return screened;
    const now = screened.success;
    const moved = yield* movedFromTested(c, now, head);
    if (Option.isSome(moved)) return Result.fail(moved.value);
    const held = yield* holdsBeforeMerge(c, now);
    if (Option.isSome(held)) return Result.fail(held.value);
    return Result.succeed(now);
  });

/**
 * Whether what would merge is no longer what was tested: the branches as the refs show them (not
 * the PR, which lags), the heads the job tested, and the head its merge is for must all be one.
 * Else the job goes back to its rebase, as a head move does anywhere in it, and never waits on a
 * head the PR left. The Rust asked GitHub, which refused, and ejected the PR: this differs on
 * purpose.
 */
const movedFromTested = (
  c: Ctx,
  now: Unit,
  head: string,
): Effect.Effect<Option.Option<StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const branch = yield* branchHeads(c.repo, now.layers);
    const tested = c.run.heads.join("\n");
    if (branch.join("\n") === tested && c.run.heads.at(-1) === head) return Option.none();
    if (branch.join("\n") !== tested) {
      const behind = yield* forkBehind(c, now, branch);
      if (behind === "wait") {
        return Option.some(save(c, { waiting: { kind: "poll" } }, c.p.now + ms(CHECKS_POLL)));
      }
    }
    recordAll(c.p, unitPrs(now), "head-moved", "the PR branch was pushed to");
    c.lane = { ...c.lane, merging: Option.none() };
    c.p.saveLane(c.trunk, c.lane);
    c.run = { ...c.run, heads: branch };
    return Option.some(yield* step(c, Option.some(now), { kind: "HeadMoved" }));
  });

/**
 * A fork whose pull ref shows a head other than the one the queue published, a head its entry had
 * already: the pull ref has yet to show the queue's push, or its author put back a head the queue
 * rebased. Rust's `publish_to_fork` waits `PULL_REF_WAIT` for the pull ref, then fails the job:
 * so does this, `wait` until then and a failed job after, which counts toward the fork's bound. A
 * head the entry never had is a push the next step's screen drops (`moved`).
 */
const forkBehind = (
  c: Ctx,
  now: Unit,
  branch: ReadonlyArray<string>,
): Effect.Effect<"wait" | "moved", ForkRefused> => {
  const queued = c.lane.entries.find((e) => e.number === now.number);
  const shown = branch[0] ?? "";
  if (!isFork(now) || queued === undefined || !queued.heads.includes(shown)) {
    return Effect.succeed("moved");
  }
  if (c.p.now - c.run.publishedAt < ms(PULL_REF_WAIT)) return Effect.succeed("wait");
  return Effect.fail(
    new ForkRefused({
      reason: `the PR did not show the push to its fork: its pull ref shows ${shown}, a head the queue had rebased`,
    }),
  );
};

const mergeOutcome = (
  c: Ctx,
  answered: Merging,
  since: number,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    switch (answered.kind) {
      case "merged":
        return yield* finish(c, Option.none(), { kind: "merged", sha: answered.sha });
      case "committing":
        // The review's rows and what GitHub is shown of them first: the intent stands, and the
        // next step asks again, at once, from what is committed, in a wait that keeps its heads.
        return save(c, { waiting: { kind: "mergeAsk", waited: answered.heads } }, c.p.now);
      case "screened":
        // The PR changed between the job's screening and the ask: GitHub was not asked. The
        // intent goes, and the job's next step screens the PR again and acts on what it finds.
        recordAll(
          c.p,
          c.run.unit.layers.map((l) => l.number),
          "merge-withheld",
          answered.why,
        );
        c.lane = { ...c.lane, merging: Option.none() };
        c.p.saveLane(c.trunk, c.lane);
        return save(c, { waiting: { kind: "poll" } }, c.p.now + ms(CHECKS_POLL));
      case "behind":
        recordAll(
          c.p,
          c.run.unit.layers.map((l) => l.number),
          "base-moved",
          TRUNK_MOVED,
        );
        c.lane = { ...c.lane, merging: Option.none() };
        c.p.saveLane(c.trunk, c.lane);
        // The job ends rather than take `BaseMoved`, whose second would eject the PR for what
        // others pushed: the next tick rebases it.
        return yield* finish(c, Option.none(), { kind: "restarted", why: TRUNK_MOVED });
      case "pending":
        return save(
          c,
          {
            waiting: {
              kind: "mergeStatus",
              uuid: answered.uuid,
              method: answered.method,
              retried: answered.retried,
              since,
            },
          },
          c.p.now + ms(MERGE_STATUS_POLL),
        );
      case "rejected": {
        const r = answered.reason;
        const prs = c.run.unit.layers.map((l) => l.number);
        c.lane = { ...c.lane, merging: Option.none() };
        c.p.saveLane(c.trunk, c.lane);
        const asIs = c.run.asIs;
        c.run = { ...c.run, asIs: false };
        // What GitHub refused was the head the rebase skipped.
        if (asIs) {
          recordAll(c.p, prs, "base-moved", r);
          return yield* step(c, Option.none(), { kind: "BaseMoved" });
        }
        // A second run of the head's workflows, not listed when its checks passed, makes GitHub
        // expect them again: it waits for it, a wait a webhook cuts short.
        if (yield* checksRunning(c)) {
          recordAll(c.p, prs, "checks-restarted", r);
          return yield* step(c, Option.none(), { kind: "ChecksRestarted" }, ms(CHECKS_POLL));
        }
        // GitHub behind its own state, on the heads the job tested, which are the PRs' still: a
        // required check it says it expects that reads passed on them, or a base or head it says
        // was modified, as it answers before it has worked out a merge against a trunk or a head
        // just pushed. The job waits on its checks and asks again, `CHECK_REFUSALS` times at
        // most, however its heads move; then, or on a read that disagrees, it ejects with
        // GitHub's sentence. A trunk or head that did move is the checks wait's to find. Differs
        // from the Rust on purpose, whose job ejected at once.
        const expected = /Required status check "([^"]+)" is expected/.exec(r)?.[1];
        const catchingUp =
          expected !== undefined
            ? yield* checkPassed(c, expected)
            : BRANCH_MODIFIED.test(r) && (yield* headsAsTested(c));
        if (catchingUp) {
          const count = (c.run.checkRefusals ?? 0) + 1;
          if (count <= CHECK_REFUSALS) {
            recordAll(c.p, prs, "merge-refused", r);
            c.run = { ...c.run, checkRefusals: count };
            return yield* step(c, Option.none(), { kind: "ChecksRestarted" }, ms(CHECKS_POLL));
          }
        }
        return yield* step(c, Option.none(), { kind: "MergeRejected", reason: r });
      }
    }
  });

/** GitHub's refusal of a merge it has yet to work out against a base or head that just moved. */
const BRANCH_MODIFIED = /^(Base|Head) branch was modified/;

/** Whether the branches still show the heads the job tested. */
const headsAsTested = (c: Ctx): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.map(
    branchHeads(c.repo, c.run.unit.layers),
    (branches) => branches.join("\n") === c.run.heads.join("\n"),
  );

/** Whether check `name` reads passed on every head the job tested, which the branches still show. */
const checkPassed = (c: Ctx, name: string): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    if (!(yield* headsAsTested(c))) return false;
    for (const head of c.run.heads) {
      const [state] = Checks.verdict(yield* gh.checks(c.repo, head), [name]);
      if (state !== "Passed") return false;
    }
    return true;
  });

/** Rust's `checks_running`. */
const checksRunning = (c: Ctx): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const required = (yield* gh.branchRules(c.repo, c.trunk)).checks;
    for (const head of c.run.heads) {
      if (Checks.rerunning(yield* gh.checkListing(c.repo, head), required)) return true;
    }
    return false;
  });

/**
 * `job.step(event)`, and what the Rust's loop does with the transition. `after` is how long the
 * next pass waits: none, as the Rust loops on at once, but for a wait the Rust made before, which
 * a webhook cuts short as a poll.
 */
const step = (
  c: Ctx,
  now: Option.Option<Unit>,
  event: Job.Event,
  after = 0,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const t = Job.step(c.job, event);
    switch (t.kind) {
      case "Continue": {
        c.job = t.job;
        return save(c, { waiting: { kind: after > 0 ? "poll" : "none" } }, c.p.now + after);
      }
      case "Merged":
        return yield* new QueueFailed({ reason: "merges return above" });
      case "Ejected":
        return yield* finish(c, now, { kind: "ejected", reason: t.reason, heads: c.run.heads });
      case "Held":
        return yield* finish(c, now, { kind: "held", hold: t.hold });
    }
  });

/**
 * Rust's `finish`, then the end of `tick_lane`: the job's run ends, and the tick goes on. The labels
 * its outcome calls for are written first, as the Rust writes them before it saves the lane: one
 * GitHub refuses fails the step, which commits nothing (`LabelsRefused`).
 */
const finish = (
  c: Ctx,
  now: Option.Option<Unit>,
  outcome: Outcome,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const { p, trunk, repo, settings } = c;
    if (outcome.kind === "ejected" && Option.isNone(now)) {
      // An ejection decided without a read of the PR, as after a sandbox's result, at the job's
      // error bound or on a rejected merge, and every such ejection tried again: the PR as GitHub
      // shows it now, as the Rust's next tick would read it. One a person took out, closed or
      // merged meanwhile, or retargeted, leaves so. A read that fails holds the ejection up no
      // more than the Rust's, which made none.
      const read = yield* bestEffort(
        Effect.map(readUnit(c), Option.some),
        Option.none<Unit>(),
        "could not read an ejected PR again",
      );
      if (Option.isSome(read)) {
        const judged = yield* judge(c, read.value, true);
        if (Result.isFailure(judged)) return judged.failure;
        return yield* finish(c, read, outcome);
      }
    }
    // A job the run still waits for ends with it, finished, so it is pruned with the rest.
    if (c.run.waiting.kind === "sandbox") {
      yield* p.endJob(c.run.waiting.id, {
        kind: "error",
        reason: `the job's run ended: ${outcome.kind}`,
        agentUnavailable: null,
      } satisfies JobResult);
    }
    const number = c.run.unit.number;
    const prs = c.run.unit.layers.map((l) => l.number);
    const summaries = yield* runSummaries(c, now);
    let lane: Lane.Lane = { ...c.lane, merging: Option.none() };
    switch (outcome.kind) {
      case "merged":
        lane = leaveLane(p, trunk, lane, number);
        yield* merged(repo, p, summaries, trunk, settings, prs, prs.at(-1) ?? number, outcome.sha);
        break;
      case "ejected": {
        if (Job.judgedChecks(outcome.reason)) yield* keepCheckListings(c, prs, outcome.heads);
        lane = leaveLane(p, trunk, lane, number, "ejected");
        // The trigger comes off the layers the read shows carrying it; without a read, off each.
        const carrying = (n: PrNumber) =>
          Option.match(now, {
            onNone: () => true,
            onSome: (u) =>
              u.layers.some((pr) => pr.number === n && PullRequest.hasLabel(pr, settings.label)),
          });
        const judged = prs.map(
          (n, i) => [n, Option.fromNullishOr(outcome.heads[i]), carrying(n)] as const,
        );
        // Kept before a label is written, on its own and on the run as the step found it, so a
        // step GitHub refuses still commits nothing else: see `JobRun.ejecting`.
        const stored = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
        if (stored?.kind === "job") {
          const writing = new Pending(`${p.key}/ejecting`, p.now);
          writing.saveRun(trunk, {
            ...stored,
            ejecting: { reason: encodeReason(outcome.reason), heads: outcome.heads },
          } satisfies JobRun);
          yield* writing.commit(Option.none());
        }
        yield* eject(
          repo,
          p,
          summaries,
          trunk,
          settings,
          judged,
          `Ejected: ${Job.display(outcome.reason)}.`,
          Job.reasonKind(outcome.reason),
          c.run.unit.layers.some((l) => l.isCrossRepository),
        );
        break;
      }
      case "held":
        lane = Lane.hold(lane, number, outcome.hold);
        recordAll(p, prs, "held", Hold.display(outcome.hold));
        for (const n of prs) comment(p, n, onHold(outcome.hold));
        break;
      case "cancelled": {
        // A person took the label off one layer: off the rest, or the next read would find a
        // labelled stack with no queue entry and queue it again. A layer without it needs no
        // write, which GitHub could only answer not found, or refuse and hold the lane: the
        // Rust's next tick dequeues a PR whose write failed so.
        const gh = yield* GitHub;
        const carrying = Option.match(now, {
          onNone: () => prs,
          onSome: (u) =>
            u.layers
              .filter((pr) => PullRequest.hasLabel(pr, settings.label))
              .map((pr) => pr.number),
        });
        yield* labelWrites(
          Effect.forEach(carrying, (n) => gh.removeLabel(repo, n, settings.label), {
            discard: true,
          }),
        );
        // Of the layers the read still lists: one another stack took is not of this one.
        const ended = Option.match(now, {
          onNone: () => prs,
          onSome: (u) => u.layers.map((pr) => pr.number),
        });
        for (const n of ended) p.clearLabelHead(n, settings.label);
        lane = leaveLane(p, trunk, lane, number);
        for (const n of ended) {
          exit(
            p,
            summaries,
            trunk,
            n,
            "cancelled",
            "the label was removed",
            Option.none(),
            Option.none(),
          );
        }
        yield* commentLeft(repo, p, settings.label, ended, ended);
        break;
      }
      case "left": {
        lane = leaveLane(p, trunk, lane, number);
        const left = yield* exitLeft(repo, p, summaries, trunk, prs);
        yield* commentLeft(repo, p, settings.label, left);
        break;
      }
      case "restarted": {
        lane = Lane.stop(lane);
        recordAll(p, prs, "restarted", outcome.why);
        break;
      }
      case "pushed":
        lane = leaveLane(p, trunk, lane, number);
        yield* dropFork(repo, p, settings, number, outcome.drop, outcome.why);
        exit(p, summaries, trunk, number, "dequeued", outcome.why, Option.none(), Option.none());
        break;
    }
    p.saveLane(trunk, lane);
    // A PR that leaves takes its flakes with it as its exit commits (`Pending`): a merge's layers
    // still settling, with no exit yet, keep theirs for the comment each merges with once confirmed.
    p.deleteRun(trunk);
    // The trunk's count of failures outside the job goes with any outcome, as the Rust's. A
    // fork's spend does not: however its job ended, the next start counts on.
    p.clearFailing(trunk, number);
    // Rust's `Ran::Job`: the lane may have a next PR, which the next tick starts at once.
    p.arm(TICK, p.now);
    return "finished" as const;
  });

/** Rust's `keep_check_listings`: a failed read does not stop the ejection. */
const keepCheckListings = (
  c: Ctx,
  prs: ReadonlyArray<PrNumber>,
  heads: ReadonlyArray<string>,
): Effect.Effect<void, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    for (const [i, n] of prs.entries()) {
      const head = heads[i];
      if (head === undefined) break;
      yield* bestEffort(
        Effect.map(gh.checkListing(c.repo, head), (listing) =>
          c.p.record(n, "checks-read", `${head}: ${Checks.displayCheckListing(listing)}`),
        ),
        undefined,
        "could not keep the check listing",
      );
    }
  });

/**
 * What MergeLoop cannot yet do, for a feature this port has yet to bring or this deployment
 * switched off.
 */
const cannotYet = (feature: string): string => {
  switch (feature) {
    case "fixes":
      return "fix a PR's failed checks with its agent";
    case "reruns":
      return "run a PR's failed jobs again";
    case "rechecks":
      return "run a PR's checks again on a new commit";
    case "sandbox":
      return "run a job here: this deployment has no sandbox for one";
    // Switched off on this deployment, not missing: "cannot yet" until it is switched on.
    case "sandbox switched off":
      return "run a job on this PR: this deployment's sandbox is switched off. Queue it again once it is back on";
    case "review":
      return "review this PR with its agent: this deployment runs no agent review now. Queue it again once it does, or have a maintainer turn the review off for this repo";
    case "billing":
      return "check this workspace's plan here";
    default:
      return `do this (${feature})`;
  }
};

/** A `resume` run: the pending merge of `resume_merge`, polled until GitHub finishes it. */
const resumeStep = (
  repo: RepoName,
  trunk: string,
  run: ResumeRun,
  p: Pending,
): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const settings = decodeSettings(run.settings);
    const merge = decodeMerge(run.merge);
    const bound = p.now - run.since >= ms(MERGE_PENDING_FOR);
    // Past the bound it may have landed as the bound passed: that is a merge, not a failure.
    const landed = bound ? yield* gh.mergedAs(repo, merge.top, merge.head) : Option.none();
    if (bound && Option.isNone(landed)) {
      return yield* new MergeTimedOut({ top: merge.top });
    }
    const answered = Option.isSome(landed)
      ? ({ kind: "merged", sha: landed.value } as const)
      : yield* mergeAnswered(
          repo,
          trunk,
          settings,
          yield* p.loadLane(trunk),
          merge,
          yield* gh.mergeStatus(repo, merge.top, merge.head, run.uuid),
          run.method,
          run.retried,
          p,
        );
    if (answered.kind === "pending") {
      p.saveRun(trunk, {
        ...run,
        uuid: answered.uuid,
        method: answered.method,
        retried: answered.retried,
      });
      p.arm(laneKey(trunk), p.now + ms(MERGE_STATUS_POLL));
      return "continue" as const;
    }
    // The review's rows commit first: the intent stands, waiting at these heads, and the next
    // tick merges from them.
    if (answered.kind === "committing") {
      const lane = yield* p.loadLane(trunk);
      p.saveLane(trunk, { ...lane, merging: Option.some({ ...merge, waited: answered.heads }) });
      p.deleteRun(trunk);
      p.arm(TICK, p.now);
      return "finished" as const;
    }
    const before = yield* p.loadLane(trunk);
    let lane: Lane.Lane = { ...before, merging: Option.none() };
    // Its job runs again, and rebases it.
    if (answered.kind === "behind") recordAll(p, merge.prs, "base-moved", TRUNK_MOVED);
    if (answered.kind === "merged") {
      const summaries = new Map<PrNumber, Lane.PrSummary>();
      yield* entrySummaries(lane.entries, summaries);
      lane = leaveLane(p, trunk, lane, merge.number);
      yield* merged(repo, p, summaries, trunk, settings, merge.prs, merge.top, answered.sha);
    }
    p.saveLane(trunk, lane);
    p.deleteRun(trunk);
    p.arm(TICK, p.now);
    return "finished" as const;
  });

/**
 * What a failed lane step leaves, as the Rust's `tick_lane` does with a failed job: within
 * `JOB_ERRORS_FOR` of its first failure the run goes, and the next tick runs the job again from
 * its start, as the Rust's does; past it, the PR is ejected for what failed. A sandbox job the
 * step waited for ends with the failure, so a late result of it is refused. Whether the failure
 * stands as the step's.
 */
export const laneFailed = (
  trunk: string,
  error: LoopError,
  p: Pending,
): Effect.Effect<boolean, StoreError, QueueStore | RepoStore | QueueConfig> =>
  Effect.gen(function* () {
    const found = yield* p.run(trunk);
    const poll = ms((yield* QueueConfig).poll);
    if (Option.isNone(found)) return true;
    const run = found.value as LaneRun;
    // The step tries again at the next poll, from what the last step committed: the job's result
    // is kept, and the step decides again from GitHub as it is then.
    if (error._tag === "LabelsRefused") {
      p.arm(laneKey(trunk), p.now + poll);
      return true;
    }
    // The plan could not be read at a merge's screening: nothing of the run is lost, failed or
    // done again, and the merge waits for the next poll. A job's count told as it runs fails the
    // job instead, as the Rust's (`counting`).
    if (error._tag === "BillingUnavailable") {
      p.arm(laneKey(trunk), p.now + poll);
      return true;
    }
    // Nor could the reviews: the same, as the Rust's review store and the queue's are one.
    if (error._tag === "ReviewUnavailable") {
      p.arm(laneKey(trunk), p.now + poll);
      return true;
    }
    // The sandbox has yet to say whether it takes the job: the same job, by the same id, is
    // started again at the next poll, until its deadline. Nothing of the run ends, and nothing is
    // asked to stop: a second job under a new id could run beside the first.
    if (error._tag === "SandboxNotYet") {
      // Remembered with the run: a start the sandbox may hold, to its deadline.
      if (run.kind !== "resume" && run.waiting.kind === "sandbox" && run.waiting.notYet !== true)
        p.saveRun(trunk, { ...run, waiting: { ...run.waiting, notYet: true } });
      p.arm(laneKey(trunk), p.now + poll);
      return true;
    }
    if (run.kind === "resume") {
      // Its merge is asked for no more: it is polled again, until GitHub answers at
      // `MERGE_PENDING_FOR` that it has not landed. Then the run goes, the failure counts toward
      // the PR's ejection, and the lane's tick sees the merge through as Rust's `resume_merge`.
      // Any other failure, a 502 at the bound among them, keeps the intent. A gate refusing drops
      // it: the tick's sync, at once, ejects the unit, saying why.
      if (error._tag === "NotPorted") {
        const lane = yield* p.loadLane(trunk);
        p.saveLane(trunk, { ...lane, merging: Option.none() });
        p.deleteRun(trunk);
        p.arm(TICK, p.now);
        return false;
      }
      if (error._tag !== "MergeTimedOut") p.arm(laneKey(trunk), p.now + poll);
      else {
        p.noteFailing(trunk, decodeMerge(run.merge).number);
        const lane = yield* p.loadLane(trunk);
        p.saveLane(trunk, { ...lane, merging: Option.none() });
        p.deleteRun(trunk);
        p.arm(TICK, p.now + poll);
      }
      return true;
    }
    // An ejection GitHub failed is tried again as one at the next poll: its run gave back what it
    // spent, if anything, when it came to eject, and gives back nothing more.
    if (run.waiting.kind === "eject") {
      p.arm(laneKey(trunk), p.now + poll);
      return true;
    }
    if (run.waiting.kind === "sandbox") {
      if (error._tag === "JobFailed" && error.deadline !== undefined)
        p.whileDue(run.waiting.id, error.deadline);
      yield* p.endJob(run.waiting.id, {
        kind: "error",
        reason: describe(error),
        agentUnavailable: null,
      } satisfies JobResult);
    }
    // A step this layer has yet to port ejects the PR at once, saying so: it is never run again
    // as a failure of GitHub's would be.
    if (error._tag === "NotPorted") {
      const reason: Job.EjectReason = { kind: "NotPorted", what: cannotYet(error.feature) };
      p.saveRun(trunk, { ...run, waiting: { kind: "eject", reason: encodeReason(reason) } });
      p.arm(laneKey(trunk), p.now);
      return false;
    }
    const number = run.unit.number;
    // A merge GitHub has pending is seen through by its uuid, never asked for again, until GitHub
    // answers at `MERGE_PENDING_FOR` that it has not landed: then its intent goes, and the job
    // fails as any other. A merge the step failed before asking GitHub has its intent go with it.
    const lane = yield* p.loadLane(trunk);
    const merge = Option.getOrUndefined(lane.merging);
    if (
      merge !== undefined &&
      (error._tag === "MergeNotAsked" ||
        (run.waiting.kind === "mergeStatus" && error._tag === "MergeTimedOut"))
    ) {
      p.saveLane(trunk, { ...lane, merging: Option.none() });
    } else if (run.waiting.kind === "mergeStatus" && merge !== undefined) {
      const resume: ResumeRun = {
        kind: "resume",
        merge: encodeMerge(merge),
        uuid: run.waiting.uuid,
        method: run.waiting.method,
        retried: run.waiting.retried,
        since: run.waiting.since,
        settings: run.settings,
      };
      p.noteFailing(trunk, number);
      p.saveRun(trunk, resume);
      p.arm(laneKey(trunk), p.now + poll);
      return true;
    }
    // A fork's job that failed on the fork's side runs again at the next poll: what it
    // spent stays spent, and `FORK_SPEND` bounds it. A failure outside it, as GitHub's 502 or a
    // job timing out, counts on the trunk's clock, as anyone's, and gives a fork's spend back.
    if (error._tag === "ForkRefused") {
      p.deleteRun(trunk);
      p.arm(TICK, p.now + poll);
      return true;
    }
    if (run.unit.layers.some((l) => l.isCrossRepository)) {
      p.spendFork(number, Option.none(), -(1 + run.jobs));
    }
    const since = Option.getOrElse(
      yield* (yield* QueueStore).failingSince(trunk, number),
      () => p.now,
    );
    p.noteFailing(trunk, number);
    // A job whose start was "not yet" to its deadline has waited its whole time already: ejected
    // now, not run again for another.
    const waitedOut = error._tag === "JobFailed" && error.neverStarted === true;
    if (p.now - since < ms(JOB_ERRORS_FOR) && !waitedOut) {
      p.deleteRun(trunk);
      p.arm(TICK, p.now + poll);
      return true;
    }
    const reason: Job.EjectReason =
      error._tag === "JobFailed" && error.agentUnavailable !== null
        ? { kind: "AgentUnavailable", reason: error.agentUnavailable }
        : { kind: "RebaseFailed", reason: describe(error) };
    p.saveRun(trunk, { ...run, waiting: { kind: "eject", reason: encodeReason(reason) } });
    p.arm(laneKey(trunk), p.now);
    return false;
  });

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
    // A job beside a lane that reported: the tick takes it.
    const beside = yield* q.jobsUnder(PREP_KEY);
    if (beside.some((j) => Option.isSome(j.result))) p.arm(TICK, p.now);
    for (const trunk of yield* q.runs) {
      const run = Option.getOrUndefined(yield* p.run(trunk)) as LaneRun | undefined;
      if (run?.kind !== "job") continue;
      const w = run.waiting;
      if (webhook && w.kind === "poll") p.arm(laneKey(trunk), p.now);
      // A job reports whether or not its start's step committed: its result wakes the lane.
      if (w.kind === "sandbox") {
        if (Option.exists(yield* q.job(w.id), (j) => Option.isSome(j.result))) {
          p.arm(laneKey(trunk), p.now);
        }
      }
    }
    return "idle" as const;
  });
